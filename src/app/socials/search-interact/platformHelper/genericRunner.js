// Generic engagement runner for non-TikTok search-interact platforms
// (YouTube, X/Twitter, Instagram, Facebook, Quora).
// Mirrors the TikTok runner's *shape* — search → open post → verified like →
// open comments → extract → analyze (media prioritized, text fallback) →
// voice-framed main comment → verified post → quota — but every DOM step is
// driven by platformConfigs.selectors / extractors so each platform's UI/UX
// differs only in config, not in duplicated logic.
// Per-comment like/reply waves are intentionally NOT duplicated here yet;
// they stay on the workflow path until per-platform comment DOM is proven.

import logger from '../../../../utils/logger.js';
import { normalizeTypedDashes } from '../../../../utils/typedText.js';
import { DOMHelpers, checkGate, consumeAction, campaignVoiceBlock, structuralTaskLine } from '../../_shared/routeHelper.js';
import { getPlatformLimits } from '../../_shared/limits.js';
import { capturePostFrames, fetchPosterImageBase64 } from '../../_shared/routeHelper.js';
import limitsCore from '../../_shared/limitsCore.js';
import { buildPostDatePromptLine } from '../../_shared/postDateContext.js';
import { buildCommentRoleGrounding, buildTimeGrounding } from '../../_shared/commentGrounding.js';
import { navigateAndWaitGeneric, isPostLikedGeneric, isConfidentlyUnlikedGeneric, genericLike, ensureCommentsVisibleGeneric, extractCommentsGeneric, postCommentGeneric, extractPostDateGeneric } from './GenericHelpers.js';
import { runCommentWaves } from '../../_shared/commentWaveEngine.js';
import { isSocialCampaignPaused, getSocialStopState } from '../../_shared/pauseCheck.js';
import { resolveCommentPolicy } from '../../_shared/commentPolicy.js';
import { screenTargets, isTargetApproved } from '../../_shared/commentTargeting.js';
import { isLoggedOut } from '../../_shared/socialDom.js';

function stripMentions(text) {
    return String(text || '').replace(/@[A-Za-z0-9._-]+/g, ' ').replace(/@+/g, ' ').replace(/\s+/g, ' ').trim();
}
function sanitizeTypedText(text, maxChars = 0, keepMentions = true) {
    let t = normalizeTypedDashes(String(text ?? '')).replace(/<(script|style|iframe|object|embed)[^>]*>[\s\S]*?<\/\1>/gi, ' ');
    t = t.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/[\x00-\x1F\x7F]/g, ' ');
    t = t.replace(/<\/?\s*[A-Za-z][^>]*?>/g, ' ');
    if (/^<!doctype|^<html/i.test(t.trimStart().slice(0, 40))) return '';
    const f = t.trim().match(/^```(?:json|text|markdown)?\s*\n([\s\S]*?)\n\s*```\s*$/i);
    if (f) t = f[1];
    t = t.replace(/```[\s\S]*?```/g, ' ').replace(/```/g, ' ');
    t = t.replace(/^\s*(?:here(?:'s| is)\s+(?:my|a|the)\s+(?:public\s+)?(?:reply|comment|response)[^:\n]*[:\-\u2014]\s*)/i, '');
    t = t.replace(/^\s*(?:reply|comment|response|answer|output)\s*[:\-\u2014]\s*/i, '');
    t = t.replace(/^\s*(?:sure[,!. ]+|of course[,!. ]+|absolutely[,!. ]+|certainly[,!. ]+)/i, '');
    t = t.replace(/^\s*as an ai(?: language model)?[^.!\n]*[.!\n]\s*/i, '');
    t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1');
    t = t.replace(/^#{1,6}\s+/gm, '').replace(/^\s*[-*+]\s+/gm, '').replace(/^\s*\d+[.)]\s+/gm, '').replace(/^>\s?/gm, '');
    t = t.replace(/[*_~`]+/g, '').replace(/\|/g, ' ').replace(/^\s*[-=]{3,}\s*$/gm, ' ');
    t = t.replace(/^["'\u201C\u201D\u2018\u2019]+|["'\u201C\u201D\u2018\u2019]+$/g, '').trim();
    t = t.replace(/\r\n?/g, '\n').replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!keepMentions) t = stripMentions(t);
    t = t.replace(/\s+/g, ' ').trim();
    const hardMax = maxChars && maxChars > 0 ? maxChars : 280;
    if (t.length > hardMax) { const cut = t.slice(0, hardMax); const sp = cut.lastIndexOf(' '); t = (sp > hardMax * 0.6 ? cut.slice(0, sp) : cut).trim(); }
    if (t && /[A-Za-z0-9,;:\-]$/.test(t)) t = t.replace(/[,;:\-\s]+$/, '') + '.';
    if (!t || /as an ai/i.test(t)) return '';
    if (t.replace(/[^A-Za-z0-9]/g, '').length < 2) return '';
    return t;
}

// STRUCTURAL placement only — identity, tone and wording belong to the campaign.
function placementMain(platformLabel, author) {
    return [
        `Action: a public comment posted on another account's ${platformLabel} post.`,
        `Post owner: @${author || 'author'}.`,
        'Setting: the comments section of that post; not a private message, not your own profile.',
    ].join('\n');
}

function placementReply(commenter, author) {
    return [
        'Action: a public reply to another user\'s comment under a post.',
        `Post owner: @${author || 'author'}.`,
        `Author of the comment being replied to: @${commenter || 'unknown'}.`,
        'Setting: that comment thread under the post; not a private message.',
    ].join('\n');
}

export async function runGenericEngagement(page, opts) {
    const { platform, platformConfig, ai, profileId, campaignId, keywords, maxResultsPerKeyword = 5, maxRepliesPerPost = 30, stopAfterHours = 0, socialStrategyPrompt, allowComments: _allowCommentsRaw, requireAiForComments: _requireAiForCommentsRaw = false, targetedComments: _targetedCommentsRaw, taskId = 'session' } = opts;
    const commentPolicy = await resolveCommentPolicy(
        { allowComments: _allowCommentsRaw, requireAiForComments: _requireAiForCommentsRaw, targetedComments: _targetedCommentsRaw },
        { campaignId, log: logger, label: `generic:${taskId}:policy` }
    );
    const allowComments = commentPolicy.allowComments;
    const requireAiForComments = commentPolicy.requireAiForComments;
    const targetedComments = commentPolicy.targetedComments;
    logger.info(`[generic:${taskId}] maxRepliesPerPost=${maxRepliesPerPost} (per-post reply cap).`);
    const { canonicalAction } = limitsCore;
    const s = platformConfig.selectors || {};
    const likeSel = s.likeButton || s.upvoteButton || "button[aria-label*='Like']";
    const results = [];
    const quotaTally = {};
    const runLimits = await getPlatformLimits(platform).catch(() => null);
    const actionExhausted = { like: null, comment: null, likeComment: null, commentComment: null };
    const actionPolicyPermitted = { like: true, comment: !!allowComments, likeComment: true, commentComment: !!allowComments };
    const isActionPermitted = (action) => !!actionPolicyPermitted[action] && !actionExhausted[action];
    const markExhausted = (baseAction, reason, type = 'hourly') => {
        if (!actionExhausted[baseAction]) {
            actionExhausted[baseAction] = { type, reason: String(reason || 'run_cap') };
            logger.info(`[generic:${taskId}] Action '${baseAction}' exhausted (${type}: ${actionExhausted[baseAction].reason}) - skipping.`);
        }
    };
    const anyPermittedActionRemains = () => isActionPermitted('like') || isActionPermitted('comment') || isActionPermitted('likeComment') || isActionPermitted('commentComment');
    const stopIfNoPermittedActionsRemain = () => {
        if (stopType || anyPermittedActionRemains()) return false;
        const tiers = Object.values(actionExhausted).filter(Boolean).map(x => x.type);
        stopType = tiers.includes('hourly') ? 'hourly' : (tiers.includes('daily') ? 'daily' : (tiers.includes('monthly') ? 'monthly' : (tiers.includes('yearly') ? 'yearly' : 'cap')));
        stopReason = 'all_actions_hourly_exhausted';
        logger.info(`[generic:${taskId}] No permitted actions remain - stopping run (rest: ${stopType}).`);
        return true;
    };
    for (const [action, permitted] of Object.entries(actionPolicyPermitted)) {
        if (!permitted) markExhausted(action, 'disabled_by_policy', 'policy');
    }
    const countAction = async (baseAction, count = 1) => {
        const key = canonicalAction(baseAction);
        const hourly = Number(runLimits?.[key]?.hourly ?? 0) || 0;
        const current = Number(quotaTally[key] || 0);
        if (hourly > 0 && current >= hourly) {
            logger.warn(`[generic:${taskId}] cap_blocked action=${baseAction} key=${key} total=${current} cap=${hourly} (sheet limit)`);
            markExhausted(baseAction, `run_cap ${current}/${hourly}`, 'hourly');
            stopIfNoPermittedActionsRemain();
            return false;
        }
        const ok = await consumeAction(profileId, baseAction, count).catch(() => false);
        if (ok) {
            quotaTally[key] = current + count;
            logger.info(`[generic:${taskId}] quota: ${key} +${count} (run total ${quotaTally[key]}${hourly > 0 ? `/${hourly}` : ''})`);
            if (hourly > 0 && quotaTally[key] >= hourly) { markExhausted(baseAction, `run_cap ${quotaTally[key]}/${hourly}`, 'hourly'); stopIfNoPermittedActionsRemain(); }
        }
        return ok;
    };
    let stopType = null; let stopReason = null; let engaged = 0; let failed = 0; let completedKeywords = [];
    let unresolvedKeywords = [];
    const startedAt = Date.now();
    const pause = (a, b) => DOMHelpers.randomDelay(a, b);

    // Returns null when the search page never settled (navigation/load
    // failure) so the keyword is left pending instead of marked done.
    const searchResults = async (kw) => {
        const searchUrl = platformConfig.searchUrl || platformConfig.homeUrl;
        const nav = await navigateAndWaitGeneric(page, searchUrl, { timeoutMs: 20000, label: 'search' });
        if (!nav || nav.ok === false || nav.state === 'nav_failed' || nav.state === 'unknown') {
            logger.warn(`[generic:${taskId}] search navigation did not settle for "${kw}" (${(nav && (nav.error || nav.state)) || 'unknown'})`);
            return null;
        }
        // Logged-out detection for non-TikTok platforms (TikTok has its own in
        // the search runner). Reuse the platform's configured loggedOut selectors.
        const loggedOut = await isLoggedOut(page, platformConfig.selectors?.loggedOut || []).catch(() => false);
        if (loggedOut) {
            logger.warn(`[generic:${taskId}] ACCOUNT_LOGGED_OUT for ${platform} at search "${kw}" — stopping task.`);
            stopType = 'logged_out'; stopReason = 'logged_out_at_search'; pauseForAccountIssue = true;
            return null;
        }
        if (s.searchBox) {
            await page.click(s.searchBox, { timeout: 4000 }).catch(() => {});
            await page.keyboard.down('Control').catch(() => {});
            const keys = process.platform === 'darwin' ? 'Meta' : 'Control';
            await page.keyboard.down(keys).catch(() => {});
            await page.keyboard.press('a').catch(() => {});
            await page.keyboard.up(keys).catch(() => {});
            await page.keyboard.up('Control').catch(() => {});
            await page.keyboard.type(kw, { delay: 10 }).catch(() => {});
        }
        if (s.searchSubmit) await page.click(s.searchSubmit, { timeout: 2000 }).catch(() => {});
        // Instagram search needs a suggestion pick; others submit on Enter.
        if (platform === 'instagram' && s.searchBox) {
            await pause(800, 1500);
            const sugg = await page.$("a[href*='/p/'], a[href*='/reel/'], div[role='option']").catch(() => null);
            if (sugg) await sugg.click({ timeout: 2000 }).catch(() => {});
        } else {
            await page.keyboard.press('Enter').catch(() => {});
        }
        await pause(2000, 3500);
        const ext = platformConfig.extractors?.videos || platformConfig.extractors?.posts;
        if (!ext) return [];
        try {
            const parseFunc = new Function('items', 'return (' + ext.parseFunction + '\n)(items);');
            const out = await page.$$eval(ext.selector, parseFunc);
            return Array.isArray(out) ? out.filter(v => v.url) : [];
        } catch (e) { logger.warn(`[generic:${taskId}] extractor failed (${platform} ${kw}): ${e.message}`); return []; }
    };

    let pausedByUser = false;
    let restDetected = false;
    // Ignore a rest that was already in the sheet when this task started.
    const startStop = await getSocialStopState(campaignId).catch(() => ({ restUntil: null, restSetAt: null }));
    const startRestMarker = `${startStop?.restUntil || ''}|${startStop?.restSetAt || ''}`;
    for (const kw of keywords) {
        if (stopType) break;
        const stopStateNow = await getSocialStopState(campaignId);
        const reasonNow = stopStateNow?.reason || null;
        if (reasonNow === 'paused' || await isSocialCampaignPaused(campaignId)) {
            stopType = 'paused'; stopReason = `paused_by_user_at_${kw}`; pausedByUser = true;
            logger.info(`[generic:${taskId}] PAUSE_DETECTED at keyword "${kw}" — stopping task cleanly.`);
            break;
        }
        if (reasonNow === 'resting') {
            const markerNow = `${stopStateNow.restUntil || ''}|${stopStateNow.restSetAt || ''}`;
            if (markerNow !== startRestMarker) {
                stopType = 'resting'; stopReason = `engine_rest_detected_at_${kw}`; restDetected = true;
                logger.info(`[generic:${taskId}] REST_DETECTED at keyword "${kw}" — stopping cleanly (account stays ACTIVE for resume).`);
                break;
            }
            logger.info(`[generic:${taskId}] Stale RESTING at keyword "${kw}" (present since task start) — ignoring, continuing.`);
        }
        if (stopAfterHours > 0 && (Date.now() - startedAt) / 3600000 >= stopAfterHours) { stopType = 'time'; stopReason = 'interaction_stop_after_hours'; break; }
        try {
            const videos = await searchResults(kw);
            if (videos === null) {
                if (stopType === 'logged_out') {
                    // Account session dead — don't claim "unsettled"; the loop
                    // will break at the next iteration and report logged_out.
                    break;
                }
                // Navigation/load failure: keyword stays pending, never done.
                unresolvedKeywords.push(kw);
                results.push({ keyword: kw, status: 'page_unsettled' });
                continue;
            }
            logger.info(`[generic:${taskId}] "${kw}": ${videos.length} result(s), cap=${maxResultsPerKeyword}`);
            const slice = videos.slice(0, maxResultsPerKeyword);
            // A keyword is done ONLY with real evidence: at least one verified
            // engagement on a post, or a genuinely settled empty-search signal.
            // An empty extractor result (failed/unsettled page) must NOT mark the
            // tag done — that was the false "all tags complete" bug.
            let kwEngaged = 0;
            let kwStopped = false;
            for (let i = 0; i < slice.length; i++) {
                const v = slice[i];
                const st = await engageOne(page, v, i, kw);
                if (st === 'stop') { kwStopped = true; break; }
                if (st === 'ok') { engaged++; kwEngaged++; } else failed++;
            }
            if (kwEngaged > 0) {
                completedKeywords.push(kw);
                results.push({ keyword: kw, status: 'engaged', count: kwEngaged });
                logger.info(`[generic:${taskId}] Keyword "${kw}" completed (${kwEngaged} post(s) engaged).`);
            } else if (videos.length === 0) {
                // Extractor returned zero posts — cannot confirm this was a real
                // empty result vs a failed page. Leave pending.
                unresolvedKeywords.push(kw);
                results.push({ keyword: kw, status: 'page_unsettled', reason: 'zero_results_unconfirmed' });
                logger.warn(`[generic:${taskId}] Keyword "${kw}" NOT completed — zero results could not be confirmed as a genuine empty search.`);
            } else {
                logger.warn(`[generic:${taskId}] Keyword "${kw}" NOT completed — ${videos.length} post(s) but none engaged${kwStopped ? ' (stopped)' : ''}.`);
            }
        } catch (e) {
            logger.warn(`[generic:${taskId}] keyword "${kw}" failed: ${e.message} — stays pending.`);
            unresolvedKeywords.push(kw);
            results.push({ keyword: kw, status: 'failed', error: e.message });
        }
    }
    const isNetworkError = unresolvedKeywords.length > 0 && unresolvedKeywords.length === keywords.length && engaged === 0;
    return { results, quota: quotaTally, engaged, failed: failed + unresolvedKeywords.length, stopType: isNetworkError ? 'network_error' : stopType, stopReason: isNetworkError ? 'all_keywords_unsettled' : stopReason, completedKeywords, unresolvedKeywords: [...new Set(unresolvedKeywords)], captchaFailed: false, isNetworkError, pausedByUser, restDetected };

    async function engageOne(page, v, idx, kw) {
        const label = `[generic:${taskId}] ${platform} ${idx + 1}: ${String(v.url || '').slice(0, 80)}`;
        if (stopAfterHours > 0 && (Date.now() - startedAt) / 3600000 >= stopAfterHours) { stopType = 'time'; return 'stop'; }

        // Dedup is handled by the caller/ledger; here just open the post.
        const opened = await navigateAndWaitGeneric(page, v.url, { waitSelector: likeSel, timeoutMs: 20000, label: 'post' });
        if (!opened.ok) { logger.warn(`${label} open failed (${opened.state})`); return 'fail'; }
        await pause(800, 1500);

        // --- like/upvote (verified, fire-and-forget) ---
        let likeDone = false;
        let alreadyLiked = false;
        if (actionExhausted.like) { logger.info(`${label} like per-run cap hit - commenting only`); }
        else {
        const likeGate = await checkGate(platform, profileId, 'like');
        if (!likeGate.allowed) { logger.info(`${label} like quota exhausted (${likeGate.reason}) - commenting only`); markExhausted('like', likeGate.reason || 'quota'); }
        else {
            const r = await genericLike(page, likeSel, `[generic:${taskId}]`);
            alreadyLiked = !!r.already;
            likeDone = !!(r.liked || r.already);
            if (r.liked) await countAction('like');
            else if (r.already) logger.info(`${label} already liked/interacted - skipping comment/AI for this post.`);
            else logger.warn(`${label} like click failed (${r.reason || r.why}) - continuing to comment`);
            await pause(600, 1200);
        }
        }

        // Never comment on posts already liked/interacted by this account.
        if (alreadyLiked) {
            results.push({ keyword: kw, url: v.url, author: v.author, status: 'already_liked', reason: 'main_post_already_liked' });
            return 'ok';
        }

        // --- comments context (best-effort extract) ---
        await ensureCommentsVisibleGeneric(page, platformConfig, `[generic:${taskId}]`);
        const comments = await extractCommentsGeneric(page, platformConfig);
        if (!allowComments) {
            logger.info(`${label} allowComments=OFF - like-only mode, skipping comments analysis and reply waves.`);
            results.push({ keyword: kw, url: v.url, author: v.author, status: 'comment_skipped_master_off', comment: '' });
            return likeDone ? 'ok' : 'fail';
        }
        let postDateRaw = v.dateText || v.postDateText || v.postDate || '';
        if (!postDateRaw) postDateRaw = await extractPostDateGeneric(page).catch(() => '');
        const postDateLine = buildPostDatePromptLine(postDateRaw);
        v.postDateText = v.postDateText || postDateRaw || '';
        v.postDateLine = postDateLine;
        const commentLines = comments.filter(c => c.text).slice(0, 30).map(c => `- ${c.username ? c.username + ': ' : ''}${String(c.text).replace(/\s+/g,' ').trim().slice(0, 200)}`).join('\n');

        // --- analyze: MEDIA first (prioritized), text (caption + comments) always kept ---
        // If media is missing / can't be downloaded / AI can't analyze it, the
        // text-only analysis remains the graceful fallback (never removed).
        let analyzed = '';
        let textAnalysis = '';
        let mediaAnalysis = '';
        let analysisMode = 'text';
        try {
            const caption = String(v.caption || v.title || '').slice(0, 600);
            const context = [
                `Caption/title: ${caption || 'n/a'}`,
                `Author: ${v.author || 'unknown'}`,
                postDateLine,
                commentLines ? `Existing comments (up to 30):\n${commentLines}` : 'Existing comments: none visible',
            ].join('\n');
            const basePrompt = platformConfig.aiPrompts?.analyzePost || platformConfig.aiPrompts?.analyzeVideo || 'Summarize this post.';
            const analyzePrompt = `${basePrompt}\n\n${buildTimeGrounding(postDateLine)}\nDescribe this post neutrally from a viewer's perspective (it was NOT made for you).\n\nPost:\n${context}`;
            textAnalysis = ai ? String(await ai.generate(analyzePrompt) || '') : context;

            if (ai) {
                const mediaImages = [];
                const poster = await fetchPosterImageBase64(page).catch(() => null);
                if (poster) mediaImages.push(poster);
                // 3 frames + 1 poster = 4 = the service's MAX_CHAT_IMAGES cap.
                const frames = (await capturePostFrames(page, { count: 3 }).catch(() => [])) || [];
                for (const f of frames) if (f && !mediaImages.includes(f)) mediaImages.push(f);
                if (mediaImages.length) {
                    try {
                        const multi = mediaImages.length > 1;
                        const mediaPrompt = `${basePrompt}\n\n${buildTimeGrounding(postDateLine)}\n${multi ? `These are ${mediaImages.length} images from the post (cover first, then sequential frames). Describe what is ACTUALLY shown - people, actions, objects, on-screen text, overall topic.` : 'This image shows the post itself (a photo or video frame). Describe what is actually shown.'} Use the caption/comments below for context, but PRIORITIZE the media.\n\n${postDateLine}\nCaption: ${caption || 'n/a'}\nAuthor: ${v.author || 'unknown'}\nExisting comments (up to 30):\n${commentLines || 'none yet'}`;
                        const visionResult = String(await ai.generate(mediaPrompt, { frameBase64s: mediaImages, timeoutMs: 90000 }) || '').trim();
                        const weakMedia = !visionResult || visionResult.length < 30 || /^(could not analyze|ai not available|no ai providers)/i.test(visionResult);
                        if (!weakMedia) {
                            mediaAnalysis = visionResult;
                            analysisMode = multi ? 'vision_multiframe+text' : 'vision+text';
                        } else {
                            logger.warn(`${label} media analysis weak — using text-only fallback.`);
                        }
                    } catch (ve) {
                        logger.warn(`${label} media analysis failed (${ve.message}) — using text-only fallback.`);
                    }
                } else {
                    logger.info(`${label} no media images available — using text-only analysis.`);
                }
            }
            const t = String(textAnalysis || '').trim();
            const m = String(mediaAnalysis || '').trim();
            analyzed = (m && t && m !== t) ? `What the media shows: ${m}\n\nCaption & comments context: ${t}` : (m || t || String(v.caption || v.title || ''));
        } catch (e) {
            logger.warn(`${label} analyze failed: ${e.message}`);
            analyzed = String(v.caption || v.title || '');
            analysisMode = 'text_failed';
        }
        if (analyzed.length > 2000) analyzed = analyzed.slice(0, 2000);
        logger.info(`${label} analysis ready (mode=${analysisMode}).`);

        // --- central target screening (targetedComments toggle) ---
        let targetScreen = null;
        if (targetedComments) {
            targetScreen = await screenTargets({
                ai,
                targets: comments,
                context: { postOwner: v.author || 'author', caption: String(v.caption || v.title || '').slice(0, 600), mediaAnalysis: analyzed.slice(0, 1200) },
                socialStrategyPrompt,
                maxTargets: maxRepliesPerPost,
                log: logger,
                label: `generic:${taskId}:targeting`,
            });
        }

        // --- master comment switch ---
        if (!allowComments) {
            logger.info(`${label} allowComments=OFF — skipping main comment and reply waves (likes still run).`);
            results.push({ keyword: kw, url: v.url, author: v.author, status: 'comment_skipped_master_off', comment: '' });
            return likeDone ? 'ok' : 'fail';
        }

        // --- main comment (voice-framed, verified post) ---
        if (actionExhausted.comment) { logger.info(`${label} comment per-run cap hit — skipping comment`); results.push({ keyword: kw, url: v.url, author: v.author, status: 'comment_cap_skip', comment: '' }); return likeDone ? 'ok' : 'fail'; }
        const commentGate = await checkGate(platform, profileId, 'comment');
        if (!commentGate.allowed) { logger.info(`${label} comment quota exhausted — skipping comment`); markExhausted('comment', commentGate.reason || 'quota'); results.push({ keyword: kw, url: v.url, author: v.author, status: 'comment_quota_skip', comment: '' }); return likeDone ? 'ok' : 'fail'; }
        let posted = false; let commentText = '';
        try {
            // ENGINE = structure + raw observations; no voice/tone/tactics here.
            const postContext = [
                'POST CONTEXT (observed data):',
                buildCommentRoleGrounding({ kind: 'comment', postOwner: v.author || 'author' }),
                buildTimeGrounding(postDateLine),
                `Post owner: @${v.author || 'author'}`,
                `Caption/title: ${String(v.caption || v.title || '').slice(0, 600) || '(none observed)'}`,
                `Media analysis: ${String(analyzed || '').slice(0, 2000) || '(none observed)'}`,
                commentLines ? `Existing comments (up to 30):\n${commentLines}` : 'Existing comments: (none observed)',
                'Before writing, determine: who posted this, who appears in the media, and who the existing comments are addressing. Do not assume recency when post date is old/unknown.',
            ].join('\n');
            const voiceBlock = campaignVoiceBlock(socialStrategyPrompt, placementMain(platform, v.author || 'author'));
            const genPrompt = `${voiceBlock}\n\n${structuralTaskLine(socialStrategyPrompt, platformConfig.aiPrompts?.generateReply || platformConfig.aiPrompts?.generateComment)}\n\n${postContext}`;
            const raw = ai ? await ai.generate(genPrompt) : '';
            commentText = sanitizeTypedText(raw, 0, false);
        } catch (e) { logger.warn(`${label} comment gen failed: ${e.message}`); }
        if (commentText) {
            const boxSel = s.commentBox || s.replyTextBox || "div[contenteditable='true']";
            const submitSel = s.commentSubmit || s.replySubmit || "button:has-text('Post')";
            const res = await postCommentGeneric(page, {
                commentBox: boxSel,
                commentSubmit: submitSel,
                text: commentText,
            }, `[generic:${taskId}]`);
            posted = !!res.posted;
            if (posted) await countAction('comment'); else logger.warn(`${label} comment NOT posted (${res.reason})`);
            await pause(800, 1500);
        }
        // --- per-comment waves via shared engine (TikTok-solid, all platforms) ---
        let wavesDone = 0;
        if (s.commentItem && s.commentReplyButton) {
            const wave = await runCommentWaves(page, {
                platform, platformConfig, profileId, campaignId, taskId,
                maxRepliesPerPost, allowComments, requireAiForComments, targetedComments, targetScreen,
                author: v.author || 'author', socialStrategyPrompt,
                analysisText: analyzed, aiOverride: ai, log: logger,
                postDateLine,
                commentContext: commentLines,
            });
            wavesDone = wave.replies || 0;
            for (const [k, n] of Object.entries(wave.quota || {})) quotaTally[k] = (quotaTally[k] || 0) + n;
        }
        results.push({ keyword: kw, url: v.url, author: v.author, caption: String(v.caption || v.title || '').slice(0, 120), comment: commentText, status: posted ? 'commented' : (likeDone ? 'liked_only' : 'skipped'), commentsInContext: comments.length, commentReplies: wavesDone });
        return (likeDone || posted) ? 'ok' : 'fail';
    }
}
