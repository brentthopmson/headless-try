// Generic (non-TikTok) engagement helpers for search-interact.
// Each platform differs in DOM/UI, but the *shape* is shared:
// navigate → like (verified) → open comments → extract → AI → post (verified).
// TikTok uses its own runner (platformHelper/TikTokHelpers.js + routeHelper.js).
// These helpers work off platformConfigs.selectors / extractors so YouTube/X/
// Instagram/Facebook/Quora share one implementation with per-platform config.

import logger from '../../../../utils/logger.js';

async function safe(fn, fallback) { try { return await fn(); } catch { return fallback; } }

export async function navigateAndWaitGeneric(page, url, { waitSelector = null, timeoutMs = 20000, label = 'page' } = {}) {
    // A failed goto is a settled failure — never report ok:true on a page
    // that never loaded (callers mark the keyword pending).
    const navErr = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch((e) => e);
    if (navErr && navErr instanceof Error) {
        logger.warn(`[genericNav] Navigation failed (${label}): ${navErr.message}`);
        return { ok: false, state: 'nav_failed', error: navErr.message, url: '' };
    }
    if (!waitSelector) {
        await page.waitForTimeout ? await new Promise(r => setTimeout(r, 1200)) : await new Promise(r => setTimeout(r, 1200));
        return { ok: true, state: 'loaded', url: page.url() };
    }
    const ok = await page.waitForSelector(waitSelector, { timeout: timeoutMs, visible: true }).then(() => true).catch(() => false);
    if (!ok) logger.warn(`[genericNav] waitSelector not found (${label}): ${waitSelector} @ ${page.url()}`);
    return { ok, state: ok ? 'ready' : 'unknown', url: page.url() };
}

export async function isPostLikedGeneric(page, likeSelector) {
    return safe(() => page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el) return { liked: false, why: 'no-like-btn', pressed: null };
        const pressed = el.getAttribute('aria-pressed');
        if (pressed === 'true') return { liked: true, why: 'aria-pressed=true', pressed };
        if (pressed === 'false') return { liked: false, why: 'aria-pressed=false', pressed };
        const label = (el.getAttribute('aria-label') || '').toLowerCase();
        if (/unlike|liked|remove this/i.test(label)) return { liked: true, why: `label:${label}` };
        const cls = (el.className || '').toString().toLowerCase();
        if (/liked|pressed|active|selected|reacted/.test(cls)) return { liked: true, why: `class:${cls.slice(0, 40)}` };
        const pressed2 = el.getAttribute('aria-selected');
        if (pressed2 === 'true') return { liked: true, why: 'aria-selected=true' };
        return { liked: false, why: 'no-pressed-signal', pressed: null };
    }, likeSelector), { liked: false, why: 'eval-failed' });
}

export function isConfidentlyUnlikedGeneric(sig) {
    // Only call it "unliked" when the signal is definitive (button exists and
    // pressed=false with no liked class). Never toggle when uncertain.
    return !sig?.liked && sig?.why === 'aria-pressed=false';
}

export async function genericLike(page, likeSelector, logPrefix = '[genericLike]') {
    const before = await isPostLikedGeneric(page, likeSelector);
    if (before.liked) { logger.info(`${logPrefix} already liked (${before.why})`); return { liked: true, already: true }; }
    const clicked = await page.click(likeSelector, { timeout: 5000 }).then(() => true).catch(() => false);
    if (!clicked) return { liked: false, reason: 'like-click-failed' };
    await new Promise(r => setTimeout(r, 1000));
    const after = await isPostLikedGeneric(page, likeSelector);
    // Fire-and-forget like (TikTok rule): if the toggle came back off, leave it.
    return { liked: after.liked, already: false, why: after.why || before.why };
}

export async function ensureCommentsVisibleGeneric(page, platformConfig) {
    const s = platformConfig.selectors || {};
    // 1) Probe with the platform's OWN comment box + comments extractor —
    // the generic TikTok/YT probe misses IG/FB/Quora/X comment surfaces.
    const probe = () => page.evaluate((args) => {
        const composer = args.commentBox ? !!document.querySelector(args.commentBox) : false;
        const items = args.commentItem ? document.querySelectorAll(args.commentItem).length : 0;
        return { composer, items };
    }, { commentBox: s.commentBox || s.replyTextBox || null, commentItem: s.commentItem || null }).catch(() => ({ composer: false, items: 0 }));
    let p = await probe();
    if (p.composer || p.items > 0) return { ok: true, state: p.items ? 'list' : 'composer' };

    // 2) Click the platform's comment entry (IG icon, FB Comment, Quora Add comment, X reply).
    const clickSels = [s.commentButton, s.commentItem && s.commentButton, "button[aria-label*='comment' i]"].filter(Boolean);
    for (const sel of clickSels) {
        const ok = await page.click(sel, { timeout: 2000 }).then(() => true).catch(() => false);
        if (ok) { await new Promise(r => setTimeout(r, 1500)); break; }
    }
    // 3) Scroll toward the comments area (YouTube/X comments live below the fold).
    await page.evaluate(() => { window.scrollBy(0, 800); }).catch(() => {});
    await new Promise(r => setTimeout(r, 1500));
    p = await probe();
    // Even if the probe missed (lazy render), main-comment posting below can
    // still succeed via the platform composer — report ok when composer exists.
    return { ok: !!(p.composer || p.items), state: p.items ? 'list' : 'composer' };
}

export async function extractCommentsGeneric(page, platformConfig) {
    const ext = platformConfig.extractors?.comments;
    if (!ext?.selector || !ext?.parseFunction) return [];
    try {
        const parseFunc = new Function('items', 'return (' + ext.parseFunction + '\n)(items);');
        const out = await page.$$eval(ext.selector, parseFunc);
        return Array.isArray(out) ? out.filter(c => c && c.text) : [];
    } catch (e) {
        logger.warn(`[genericExtract] comments extractor failed: ${e.message}`);
        return [];
    }
}

// Best-effort post date extraction for any platform. Returns raw date text or ''.
export async function extractPostDateGeneric(page) {
    return safe(() => page.evaluate(() => {
        const clean = (v) => String(v || '').replace(/\u00b7/g, ' ').replace(/\s+/g, ' ').trim();
        const isVisible = (el) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            const style = window.getComputedStyle(el);
            return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        };
        const dateLike = (t) => {
            const s = clean(t).replace(/^·\s*/, '').trim();
            if (!s || s.length > 60) return '';
            if (/^(just now|yesterday|today)$/i.test(s)) return s;
            if (/^\d+\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks|mo|mon|month|months|y|yr|yrs|year|years)(\s*ago)?$/i.test(s)) return s;
            if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(s)) return s;
            if (/^\d{1,2}[\/\-]\d{1,2}([\/\-]\d{2,4})?$/.test(s)) return s;
            if (/^(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(,\s*\d{4})?$/i.test(s)) return s;
            if (/^\d{1,2}\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?(,?\s*\d{4})?$/i.test(s)) return s;
            return '';
        };

        const candidates = [];
        const push = (txt, score) => { const v = dateLike(txt); if (v) candidates.push({ v, score }); };

        // Strong: <time datetime> or visible <time>
        for (const t of Array.from(document.querySelectorAll('time')).slice(0, 20)) {
            if (!isVisible(t)) continue;
            const dt = clean(t.getAttribute('datetime') || '');
            if (dt) candidates.push({ v: dt, score: 120 });
            push(t.textContent, 110);
        }

        // Common meta attributes
        for (const sel of ['meta[property="article:published_time"]','meta[name="date"]','meta[name="publish-date"]','meta[itemprop="datePublished"]']) {
            const el = document.querySelector(sel);
            const c = clean(el?.getAttribute('content') || '');
            if (c) candidates.push({ v: c, score: 115 });
        }

        // Aria-label/title hints
        for (const el of Array.from(document.querySelectorAll('[aria-label],[title]')).slice(0, 120)) {
            if (!isVisible(el)) continue;
            const label = clean(el.getAttribute('aria-label') || el.getAttribute('title') || '');
            const m = label.match(/(\d+\s*(?:s|sec|m|min|h|hr|d|day|w|wk|mo|month|y|yr|year)s?\s*ago|just now|yesterday|\d{4}-\d{1,2}-\d{1,2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:,\s*\d{4})?)/i);
            if (m) push(m[1], 80);
        }

        // Visible small text nodes near top/content
        const nodes = Array.from(document.querySelectorAll('header span, header a, main span, main a, article span, article a, [role="dialog"] span, [role="dialog"] a')).slice(0, 250);
        for (const el of nodes) {
            if (!isVisible(el)) continue;
            const txt = clean(el.textContent);
            if (txt.length > 60) continue;
            if (!/ago|just now|yesterday|today|\d{1,2}[\/\-]\d{1,2}|\d{4}-\d{1,2}-\d{1,2}|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec/i.test(txt)) continue;
            push(txt, 50);
        }

        candidates.sort((a, b) => b.score - a.score || a.v.length - b.v.length);
        return candidates[0]?.v || '';
    }), '');
}

export async function postCommentGeneric(page, { commentBox, commentSubmit, text }) {
    const value = String(text || '').trim();
    if (!value) return { posted: false, reason: 'empty-text' };
    // Focus + clear composer. IG is a plain <textarea> (Ctrl+A/Backspace still
    // works); others are contenteditable. Handle textareas via fill() first.
    const isTextarea = await page.evaluate((sel) => document.querySelector(sel)?.tagName === 'TEXTAREA', commentBox).catch(() => false);
    const box = await page.$(commentBox).catch(() => null);
    if (!box) return { posted: false, reason: 'composer-not-found' };
    await box.click({ timeout: 3000 }).catch(() => {});
    if (isTextarea) {
        await box.fill('').catch(() => {});
        await box.type(value, { delay: 8 }).catch(() => {});
    } else {
        const keys = process.platform === 'darwin' ? 'Meta' : 'Control';
        await page.keyboard.down(keys).catch(() => {});
        await page.keyboard.down('Control').catch(() => {});
        await page.keyboard.press('a').catch(() => {});
        await page.keyboard.up('Control').catch(() => {});
        await page.keyboard.up(keys).catch(() => {});
        await page.keyboard.press('Backspace').catch(() => {});
        await page.keyboard.type(value, { delay: 8 }).catch(() => {});
    }
    await new Promise(r => setTimeout(r, 600));
    const submit = commentSubmit ? await page.$(commentSubmit).catch(() => null) : null;
    if (!submit) return { posted: false, reason: 'submit-not-found' };
    // Prefer the platform's own click (it understands disabled states).
    const clicked = await submit.click({ timeout: 3000 }).then(() => true).catch(async () => pathClick(page, commentSubmit));
    if (!clicked) return { posted: false, reason: 'submit-click-failed' };
    await new Promise(r => setTimeout(r, 1500));
    const after = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        return el ? (el.innerText || el.textContent || el.value || '').trim() : '(gone)';
    }, commentBox).catch(() => '(gone)');
    const posted = after.length === 0 || after === '(gone)' || !after.includes(value.slice(0, 30));
    logger.info(`[genericPost] postCommentGeneric posted=${posted} after="${String(after).slice(0, 40)}"`);
    return { posted, reason: posted ? 'composer-cleared' : 'composer-not-cleared' };
}

async function pathClick(page, selector) {
    try {
        const bb = await page.evaluate((sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }, selector);
        if (!bb) return false;
        await page.mouse.click(bb.x, bb.y);
        return true;
    } catch { return false; }
}
