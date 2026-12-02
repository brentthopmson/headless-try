import axios from 'axios';
import fs from 'fs-extra';
import path from 'path';
import os from 'os';
import https from 'https';
import http from 'http';
import extractZip from 'extract-zip';
import logger from "../../../utils/logger.js";
import { normalizeTypedDashes } from "../../../utils/typedText.js";
import { getSheetDataApi, updateSheetRowApi, appendSheetRowApi, stripFormulaColumns } from '../../api/googlesheets.js';
import { localExecutablePath, isDev, fullChromiumExecutablePath, launchBrowser } from "../../../utils/utils.js";
import { applyIdentityToPage } from "../../../utils/identity.js";
import { detectEmailPlatform } from "../../emails/_shared/platforms.js";
import limitsCore from './limitsCore.js';
import { checkActionAllowed } from './limits.js';
import { getAccountUsage, updateAccountUsage } from './hubUpdater.js';
import { createTally, stepQuotaAction, accountStep } from './quotaActions.js';
import { resolveCommentPolicy } from './commentPolicy.js';
import { screenTargets, isTargetApproved } from './commentTargeting.js';
import { buildPostDatePromptLine } from './postDateContext.js';
import { buildCommentRoleGrounding, buildTimeGrounding } from './commentGrounding.js';

const { toLimitActions } = limitsCore;

// ==================== Structural prompt framing (engine) ====================
// ENGINE = STRUCTURE ONLY. It describes WHERE an action happens (public comment
// on a post / public reply to a comment under a post) and the raw data observed
// about that placement. It never supplies identity, persona, tone, wording,
// address-forms, or engagement tactics — ALL of that comes from the campaign's
// socialStrategyPrompt, which is authoritative and generic across campaigns.
const PLACEMENT_NOTE = "PLACEMENT (structural facts only — do not override the campaign voice above): this action is public, on someone else's post, not a private message and not your own profile.";

/**
 * Build a prompt block: campaign voice (authoritative) + structural placement.
 * @param {string} socialStrategyPrompt - campaign's configured AI context (authoritative)
 * @param {string} placement - structural facts about where the action happens (optional)
 */
export function campaignVoiceBlock(socialStrategyPrompt, placement = '') {
  const strategy = String(socialStrategyPrompt || '').trim();
  const placementText = String(placement || '').trim();
  if (strategy) {
    return [
      'CAMPAIGN VOICE & IDENTITY (AUTHORITATIVE — follow this exactly for tone, persona, and how to address people):',
      strategy,
      '',
      PLACEMENT_NOTE,
      ...(placementText ? [placementText] : []),
    ].join('\n');
  }
  // No campaign strategy: keep the legacy engine-only framing (generic structure).
  return [placementText, PLACEMENT_NOTE].filter(Boolean).join('\n');
}

/**
 * Neutral, structural Task line. With a campaign strategy present the engine
 * emits NO platform voice/style rules (sentence caps, @mention bans, "ask a
 * question", follower rules, etc.) — those belong in the campaign prompt.
 * Without a strategy the legacy platform prompt is used as fallback.
 */
export const HUMAN_COMMENT_GUARDRAILS = [
  'OUTPUT RULES (strict):',
  '- Return only the final comment/reply text. No preamble, labels, quotes, markdown, asterisks, bullets, hashtags, or explanations.',
  '- Sound like a real person casually commenting; be specific to the post/comment context. Never sound promotional, robotic, or templated.',
  '- Keep it short and natural: 1 sentence, max 220 characters.',
  '- Do not mention being AI, do not narrate what you are doing, and do not write "Here is my reply/comment".',
  '- Do not claim to be the post author or the person being replied to; avoid invented personal details.',
  '- For replies: the comment may be addressed to the post creator or someone else, not you. Do not answer as if it was directed at you unless it explicitly addresses you; respond as a third-party observer when appropriate.'
].join('\n');

export function structuralTaskLine(socialStrategyPrompt, platformFallback) {
  const base = String(socialStrategyPrompt || '').trim()
    ? 'Task: Write one public comment/reply for the placement described above, in the campaign voice above.'
    : `Task: ${String(platformFallback || 'Write a natural comment.').trim()}`;
  return `${base}\n${HUMAN_COMMENT_GUARDRAILS}`;
}

// ==================== Profile Download ====================

function getDirectDownloadUrl(driveUrl) {
    if (!driveUrl) return null;
    // Convert Google Drive分享链接 to direct download URL
    const match = driveUrl.match(/\/file\/d\/([^/]+)/);
    if (match) return `https://drive.google.com/uc?export=download&id=${match[1]}`;
    // Cloudinary URLs work directly
    if (driveUrl.includes('cloudinary.com')) return driveUrl;
    // R2/B2 URLs work directly
    return driveUrl;
}

function downloadFile(url, destPath) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const mod = parsed.protocol === 'https:' ? https : http;
        const makeRequest = (targetUrl) => {
            const req = mod.get(targetUrl, (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    makeRequest(res.headers.location);
                    return;
                }
                if (res.statusCode !== 200) {
                    let body = '';
                    res.on('data', (c) => (body += c.toString()));
                    res.on('end', () => reject(new Error(`Download failed with status ${res.statusCode}: ${body.slice(0, 200)}`)));
                    return;
                }
                const fileStream = fs.createWriteStream(destPath);
                res.pipe(fileStream);
                fileStream.on('finish', () => { fileStream.close(); resolve(); });
                fileStream.on('error', (err) => { fs.removeSync(destPath); reject(err); });
            });
            req.on('error', reject);
            req.setTimeout(60000, () => { req.destroy(); reject(new Error('Download timeout')); });
        };
        makeRequest(url);
    });
}

/**
 * Downloads a browser profile ZIP from Drive and extracts it to a local directory.
 * Returns the local directory path, or null if download/extraction fails.
 */
// Extracted Chrome profiles are cached for 60 minutes so a re-triggered
// campaign run (or hourly-limit resume) reuses the already-downloaded
// profile instead of re-fetching from Drive. Sits in os.tmpdir().
const PROFILE_CACHE_TTL_MS = 60 * 60 * 1000;

function profileCacheMarkerPath(destDir) {
    return path.join(destDir, '.extracted_at');
}

async function readProfileCacheAge(destDir) {
    try {
        const marker = profileCacheMarkerPath(destDir);
        if (!(await fs.pathExists(marker))) return Infinity;
        const raw = (await fs.readFile(marker, 'utf8')).trim();
        const extractedAt = Date.parse(raw);
        if (Number.isNaN(extractedAt)) return Infinity;
        return Date.now() - extractedAt;
    } catch (_) {
        return Infinity;
    }
}

/**
 * Copy the cached profile into a unique launch directory so Chromium never
 * shares a userDataDir with another concurrent engine/task.
 */
async function cloneProfileForLaunch(destDir, launchDir, browserId) {
    try {
        await fs.remove(launchDir).catch(() => {});
        await fs.copy(destDir, launchDir, {
            // Skip heavy runtime artifacts that can cause single-instance conflicts.
            filter: (src) => !/(DevToolsActivePort|SingletonLock|SingletonSocket|SingletonCookie|lockfile|BrowserMetrics-spare\.pma)$/.test(src),
        });
        logger.info(`[profileCache] Cloned profile ${browserId} -> ${path.basename(launchDir)} for isolated launch`);
        return launchDir;
    } catch (e) {
        logger.warn(`[profileCache] Failed to clone profile for ${browserId}: ${e.message} — using cache dir directly`);
        return destDir;
    }
}

export async function downloadAndExtractProfile(driveUrl, browserId) {
    if (!driveUrl) return null;
    const directUrl = getDirectDownloadUrl(driveUrl);
    if (!directUrl) return null;

    const destDir = path.join(os.tmpdir(), 'webfixx_profiles', browserId);
    const zipPath = `${destDir}.zip`;
    const lockPath = `${destDir}.lock`;
    // Each Chromium launch gets its OWN copy of the profile. Two engines on one
    // machine (or two concurrent tasks for the same account) must never point
    // Chromium at the same userDataDir — that corrupts cookies and logs out the
    // session. destDir remains the locked shared download/extract CACHE; the
    // unique launchDir is a copy made just before returning.
    const launchDir = path.join(os.tmpdir(), 'webfixx_profiles', `${browserId}__launch_${process.pid}_${Date.now()}`);

    // CROSS-PROCESS LOCK: two engines on the same machine must never extract or
    // reuse the same browserId profile concurrently — one would remove/extract
    // the dir while the other launches Chromium on it, corrupting the session
    // (the "logged out" symptom). Atomic exclusive-create lock; stale locks (>10m)
    // are reclaimed. The lock is released in the finally at the end of this fn.
    const LOCK_TTL_MS = 10 * 60 * 1000;
    let lockAcquired = false;
    const lockDeadline = Date.now() + 90 * 1000; // wait up to 90s for another process
    while (!lockAcquired) {
        try {
            await fs.ensureDir(path.dirname(lockPath));
            // 'wx' = create exclusively; fails if the file already exists.
            await fs.writeFile(lockPath, String(process.pid), { flag: 'wx' });
            lockAcquired = true;
        } catch (lockErr) {
            if (lockErr && lockErr.code !== 'EEXIST') {
                logger.warn(`[profileLock] Unexpected error acquiring ${browserId}: ${lockErr.message}`);
                break; // proceed without lock rather than deadlock
            }
            let stale = false;
            try {
                const ageMs = Date.now() - (await fs.stat(lockPath)).mtimeMs;
                if (ageMs > LOCK_TTL_MS) { await fs.remove(lockPath).catch(() => {}); stale = true; }
            } catch (_) { stale = true; }
            if (Date.now() >= lockDeadline) {
                logger.warn(`[profileLock] Timed out waiting for ${browserId} lock — proceeding (another engine may hold it).`);
                break;
            }
            if (!stale) await new Promise(r => setTimeout(r, 400));
        }
    }

    // Serve from cache when a fresh extracted profile already exists.
    try {
        const hasDefault = await fs.pathExists(path.join(destDir, 'Default'));
        if (hasDefault) {
            const ageMs = await readProfileCacheAge(destDir);
            if (ageMs < PROFILE_CACHE_TTL_MS) {
                logger.info(`[profileCache] Reusing fresh profile for ${browserId} (age ${Math.round(ageMs / 1000)}s < ${PROFILE_CACHE_TTL_MS / 1000}s TTL)`);
                // Purge runtime lock artifacts from cached profile before reuse
                const runtimeLocks = [
                    'DevToolsActivePort', 'lockfile', 'SingletonLock',
                    'SingletonSocket', 'SingletonCookie',
                    'BrowserMetrics-spare.pma', 'CrashpadMetrics-active.pma'
                ];
                for (const f of runtimeLocks) {
                    try { const p = path.join(destDir, f); if (fs.existsSync(p)) fs.unlinkSync(p); } catch (_) {}
                }
                if (lockAcquired) await fs.remove(lockPath).catch(() => {});
                return await cloneProfileForLaunch(destDir, launchDir, browserId);
            }
            logger.info(`[profileCache] Cached profile for ${browserId} is stale (age ${Math.round(ageMs / 1000)}s) — re-downloading`);
        }
        // Stale or invalid cache: clear it before re-download.
        await fs.remove(destDir).catch(() => {});
    } catch (_) { /* fall through to download */ }

    try {
        await fs.ensureDir(destDir);

        logger.info(`[profileDownload] Downloading profile from ${directUrl.substring(0, 80)}...`);
        await downloadFile(directUrl, zipPath);

        logger.info(`[profileDownload] Extracting ZIP to ${destDir}`);
        await extractZip(zipPath, { dir: destDir });

        // Clean up ZIP
        await fs.remove(zipPath).catch(() => {});

        // Verify the profile exists
        const hasDefault = await fs.pathExists(path.join(destDir, 'Default'));
        if (!hasDefault) {
            logger.warn(`[profileDownload] No Default/ directory in extracted profile`);
            await fs.remove(destDir);
            if (lockAcquired) await fs.remove(lockPath).catch(() => {});
            return null;
        }

        // Purge runtime lock artifacts so Chromium starts cleanly
        const staleArtifacts = [
            'DevToolsActivePort',
            'lockfile',
            'SingletonLock',
            'SingletonSocket',
            'SingletonCookie',
            'BrowserMetrics-spare.pma',
            'CrashpadMetrics-active.pma',
        ];
        for (const f of staleArtifacts) {
            const p = path.join(destDir, f);
            try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (_) {}
        }

        // Stamp the cache marker so future calls can reuse this profile.
        await fs.writeFile(profileCacheMarkerPath(destDir), new Date().toISOString()).catch(() => {});

        logger.info(`[profileDownload] Profile extracted successfully to ${destDir}`);
        // DETAILED PROFILE INVENTORY: log every file in downloaded profile to compare
        // with what was uploaded. Diagnoses why Dokploy (Linux) profiles are 0.11 MB.
        const dlFiles = [];
        const walkRel = (p, rel = '') => {
            for (const e of fs.readdirSync(p, { withFileTypes: true })) {
                const fp = path.join(p, e.name);
                const relPath = rel ? `${rel}/${e.name}` : e.name;
                if (e.isDirectory()) { walkRel(fp, relPath); }
                else { try { dlFiles.push({ path: relPath, size: fs.statSync(fp).size }); } catch (_) {} }
            }
        };
        try { walkRel(destDir); } catch (_) {}
        logger.warn(`[profileDownload] ${browserId} DOWNLOADED_PROFILE_FILES: ${JSON.stringify(dlFiles)}`);
        // Check BOTH cookie paths (pre-v80 uses Default/Cookies, v80+ uses Default/Network/Cookies)
        const dlOldCookies = fs.existsSync(path.join(destDir, 'Default', 'Cookies'));
        const dlNewCookies = fs.existsSync(path.join(destDir, 'Default', 'Network', 'Cookies'));
        const dlOldCookieSize = dlOldCookies ? fs.statSync(path.join(destDir, 'Default', 'Cookies')).size : 0;
        const dlNewCookieSize = dlNewCookies ? fs.statSync(path.join(destDir, 'Default', 'Network', 'Cookies')).size : 0;
        logger.warn(`[profileDownload] ${browserId} COOKIE_CHECK: Default/Cookies=${dlOldCookies}(${dlOldCookieSize}B) Default/Network/Cookies=${dlNewCookies}(${dlNewCookieSize}B)`);

        const localStatePath = path.join(destDir, 'Local State');
        if (!fs.existsSync(localStatePath)) {
            logger.warn(`[profileDownload] ${browserId} LOCAL_STATE: file missing — cookie decryption may fail`);
        } else {
            try {
                const localState = JSON.parse(fs.readFileSync(localStatePath, 'utf8'));
                const encryptedKey = localState?.os_crypt?.encrypted_key;
                logger.info(`[profileDownload] ${browserId} LOCAL_STATE: encrypted_key=${encryptedKey ? `present(${encryptedKey.length} chars)` : 'MISSING'}`);
            } catch (localStateError) {
                logger.warn(`[profileDownload] ${browserId} LOCAL_STATE: invalid JSON — ${localStateError.message}`);
            }
        }

        const cookieArtifacts = [
            path.join(destDir, 'Default', 'Cookies'),
            path.join(destDir, 'Default', 'Cookies-wal'),
            path.join(destDir, 'Default', 'Cookies-shm'),
            path.join(destDir, 'Default', 'Cookies-journal'),
            path.join(destDir, 'Default', 'Network', 'Cookies'),
            path.join(destDir, 'Default', 'Network', 'Cookies-wal'),
            path.join(destDir, 'Default', 'Network', 'Cookies-shm'),
            path.join(destDir, 'Default', 'Network', 'Cookies-journal'),
        ];
        const cookieArtifactSummary = cookieArtifacts
            .filter((artifactPath) => fs.existsSync(artifactPath))
            .map((artifactPath) => ({
                path: path.relative(destDir, artifactPath).replaceAll(path.sep, '/'),
                size: fs.statSync(artifactPath).size,
            }));
        logger.info(`[profileDownload] ${browserId} COOKIE_ARTIFACTS: ${JSON.stringify(cookieArtifactSummary)}`);
        if (lockAcquired) await fs.remove(lockPath).catch(() => {});
        return await cloneProfileForLaunch(destDir, launchDir, browserId);
    } catch (e) {
        logger.warn(`[profileDownload] Failed to download/extract profile: ${e.message}`);
        await fs.remove(destDir).catch(() => {});
        await fs.remove(zipPath).catch(() => {});
        if (lockAcquired) await fs.remove(lockPath).catch(() => {});
        return null;
    }
}

// ==================== Browser Session Management ====================

export async function loadBrowserSession(cookieJSON) {
    if (!cookieJSON) throw new Error("No cookies provided");
    try {
        return typeof cookieJSON === 'string' ? JSON.parse(cookieJSON) : cookieJSON;
    } catch (e) {
        logger.error(`[loadBrowserSession] Error parsing cookies: ${e.message}`);
        throw e;
    }
}

function cookieMetadataKey(cookie) {
    return [cookie.name, cookie.domain, cookie.path || '/'].join('|');
}

function summarizeCookieMetadata(cookies) {
    return cookies.map(cookie => ({
        name: cookie.name,
        domain: cookie.domain,
        path: cookie.path || '/',
        secure: !!cookie.secure,
        session: !!cookie.session,
        expires: cookie.expires,
    }));
}

/* =========================================================================
 * [SESSION RESILIENCE - 2026-10-31] Strip machine-bound & destructive tokens
 * for headless browser injection. Strips ACCOUNT_CHOOSER, GAPS, LSID,
 * machine-bound PSIDTS/SIDCC, and regional ccTLDs while preserving clean root auth
 * and service OSID tokens.
 * ========================================================================= */
export function sanitizeGoogleCookiesForHeadless(cookies) {
    if (!Array.isArray(cookies)) return [];
    return cookies.filter(cookie => {
        if (!cookie || !cookie.name) return false;
        const name = cookie.name;
        const dom = (cookie.domain || '').toLowerCase();
        
        // 1. Strip machine-bound cryptographic timestamps and signatures
        if (name === '__Secure-1PSIDTS' || name === '__Secure-3PSIDTS') return false;
        if (name === 'SIDCC' || name === '__Secure-1PSIDCC' || name === '__Secure-3PSIDCC') return false;
        if (name === '__Secure-1PSIDRTS' || name === '__Secure-3PSIDRTS') return false;

        // 2. Strip destructive anti-bot & conflict tokens
        if (name === 'ACCOUNT_CHOOSER') return false;
        if (name === 'GAPS' || name === '__Host-GAPS' || name === '__Host-GAPSTS') return false;
        if (name === 'LSID' || name === '__Host-1PLSID' || name === '__Host-3PLSID') return false;

        // 3. Strip country-specific ccTLDs (e.g. .google.com.ng)
        if (dom.endsWith('.google.com.ng') || dom.includes('.google.co.')) return false;

        return true;
    });
}

// Social session probe: a Chrome profile captured on Windows has its cookies
// encrypted with OS-bound DPAPI keys that Linux Chromium cannot decrypt. After
// launch we check whether the platform's auth cookies are actually readable;
// if not, the plaintext cookie JSON is injected via CDP (the same pattern Gmail
// already uses). Profile remains best-effort for localStorage/sessionStorage.
const SOCIAL_SESSION_PROBES = {
    tiktok:    { domains: ['tiktok.com'], auth: ['sessionid', 'sessionid_ss', 'sid_tt', 'sid_guard', 'uid_tt', 'uid_tt_ss'] },
    facebook:  { domains: ['facebook.com'], auth: ['c_user', 'xs', 'datr'] },
    instagram: { domains: ['instagram.com'], auth: ['sessionid', 'ds_user_id'] },
    twitter:   { domains: ['twitter.com', 'x.com'], auth: ['auth_token', 'ct0', 'twid'] },
    youtube:   { domains: ['youtube.com'], auth: ['SID', 'HSID', 'SAPISID'] },
    linkedin:  { domains: ['linkedin.com'], auth: ['li_at', 'JSESSIONID'] },
    reddit:    { domains: ['reddit.com'], auth: ['reddit_session'] },
    quora:     { domains: ['quora.com'], auth: [] },
    threads:   { domains: ['threads.net', 'instagram.com'], auth: ['sessionid', 'ds_user_id'] },
};

/**
 * Launches a browser with session cookies.
 * @param {string} cookieJSON - Cookie JSON string or array
 * @param {string} headless - Headless mode ("new", false, etc.)
 * @param {object} options - Optional: { userDataDir: string, identity: object } to use a persistent profile + matching fingerprint
 */
export async function launchBrowserWithSession(cookieJSON, headless = undefined, options = {}) {
    try {
        // Respect app/browser visibility like emails cookie login
        if (headless === undefined || headless === null) {
            // HEADLESS=true is authoritative (silent mode) — it must override a
            // stale SHOW_BROWSER=true leaked in from .env.
            if (process.env.HEADLESS === 'true') {
                headless = "new";
            } else if (process.env.SHOW_BROWSER === 'true' || process.env.BROWSER_VISIBLE === 'true' || process.env.VISUAL === 'true' || process.env.HEADLESS === 'false') {
                headless = false;
            } else if (isDev) {
                headless = false;
            } else {
                headless = "new";
            }
        }
        const launchOptions = {
            headless,
            executablePath: isDev ? localExecutablePath : fullChromiumExecutablePath,
        };

        // fullPage: launch maximized (headed runs only — inert in headless).
        // Used by search-interact so TikTok's comment panel/reply boxes are
        // fully visible instead of clipped by a small fixed window.
        if (options.fullPage) {
            launchOptions.fullPage = true;
        }

        // If a userDataDir is provided (from Drive profile), use it instead of random temp dir
        if (options.userDataDir) {
            launchOptions.userDataDir = options.userDataDir;
            logger.info(`[launchBrowserWithSession] Using persistent profile: ${options.userDataDir}`);
        }

        // If a saved identity is provided (from cookie-api-login), reuse it so the
        // extraction browser has the exact same fingerprint and Google won't reject the session.
        if (options.identity) {
            launchOptions.identity = options.identity;
            logger.info(`[launchBrowserWithSession] Reusing saved identity (fingerprint match)`);
        }

        // Gmail: never randomize timezone/locale — a GEO far from the real IP is a
        // Google session-revocation risk signal. (Only matters when no saved
        // identity exists; login always saves one going forward.)
        if (options.realGeo || (options.platform || '').toLowerCase() === 'gmail') {
            launchOptions.realGeo = true;
        }

        // ── Candidate Waterfall System ───────────────────────────────────
        // 1. Level 1: driveCookieJSON (freshest multi-service ecosystem harvest)
        // 2. Level 2: accountCookieJSON (Google account tab session state fallback)
        // 3. Level 3: cookieJSON (standard session cookies)
        let candidateCookiesRaw = null;
        let candidateTier = '';

        if (options.driveCookieJSON && String(options.driveCookieJSON).length > 5) {
            candidateCookiesRaw = options.driveCookieJSON;
            candidateTier = 'driveCookieJSON (Waterfall Level 1)';
        } else if (options.accountCookieJSON && String(options.accountCookieJSON).length > 5) {
            candidateCookiesRaw = options.accountCookieJSON;
            candidateTier = 'accountCookieJSON (Waterfall Level 2)';
        } else if (cookieJSON && String(cookieJSON).length > 5) {
            candidateCookiesRaw = cookieJSON;
            candidateTier = 'cookieJSON (Waterfall Level 3)';
        } else if (options.cookieJSON && String(options.cookieJSON).length > 5) {
            candidateCookiesRaw = options.cookieJSON;
            candidateTier = 'cookieJSON (Waterfall Level 3)';
        }

        let parsedCandidateCookies = [];
        if (candidateCookiesRaw) {
            try {
                parsedCandidateCookies = typeof candidateCookiesRaw === 'string' ? JSON.parse(candidateCookiesRaw) : candidateCookiesRaw;
                if (!Array.isArray(parsedCandidateCookies)) parsedCandidateCookies = [];
            } catch (err) {
                logger.warn(`[launchBrowserWithSession] Error parsing cookies from ${candidateTier}: ${err.message}`);
                parsedCandidateCookies = [];
            }
        }

        // Google session resilience (Pillar 1): purge machine-bound / stale SQLite cookie files
        // so Chromium starts with a clean slate and relies 100% on plaintext CDP injection (matching desktop launcher).
        const isGooglePlatform = (options.platform || '').toLowerCase() === 'gmail' || (options.platform || '').toLowerCase() === 'google' || (options.domain || '').toLowerCase().includes('gmail') || (options.domain || '').toLowerCase().includes('google');
        if (options.userDataDir && isGooglePlatform) {
            const machineBoundFiles = [
                path.join(options.userDataDir, 'Default', 'Network', 'Cookies'),
                path.join(options.userDataDir, 'Default', 'Network', 'Cookies-journal'),
                path.join(options.userDataDir, 'Default', 'Network', 'Cookies-wal'),
                path.join(options.userDataDir, 'Default', 'Network', 'Cookies-shm'),
                path.join(options.userDataDir, 'Default', 'Cookies'),
                path.join(options.userDataDir, 'Default', 'Cookies-journal'),
                path.join(options.userDataDir, 'Default', 'Cookies-wal'),
                path.join(options.userDataDir, 'Default', 'Cookies-shm'),
            ];
            for (const p of machineBoundFiles) {
                try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (_) {}
            }
            logger.info(`[launchBrowserWithSession] Purged machine-bound SQLite cookie files from ${options.userDataDir} for Google session resilience`);
        }

        const browser = await launchBrowser(launchOptions);

        const page = await browser.newPage();
        if (browser.identity) {
            await applyIdentityToPage(page, browser.identity);
        }

        if (options.userDataDir) {
            try {
                const gmailCookies = await page.cookies('https://mail.google.com');
                const accountCookies = await page.cookies('https://accounts.google.com');
                logger.info(`[launchBrowserWithSession] Profile cookies readable: mail.google.com=${gmailCookies.length}, accounts.google.com=${accountCookies.length} (platform=${options.platform || 'unknown'})`);
                const authCookieNames = new Set(['SID', 'SSID', 'HSID', 'LSID', 'APISID', 'SAPISID', '__Secure-1PSID', '__Secure-3PSID']);
                const readableAuthCookies = [...gmailCookies, ...accountCookies]
                    .filter(cookie => authCookieNames.has(cookie.name))
                    .map(cookie => ({
                        name: cookie.name,
                        domain: cookie.domain,
                        secure: cookie.secure,
                        session: cookie.session,
                        expires: cookie.expires,
                    }));
                logger.info(`[launchBrowserWithSession] Google auth cookie metadata: ${JSON.stringify(readableAuthCookies)}`);

                if ((options.platform || '').toLowerCase() === 'gmail' && parsedCandidateCookies.length > 0) {
                    try {
                        const capturedGoogleCookies = parsedCandidateCookies.filter(cookie => {
                            const domain = String(cookie.domain || '').toLowerCase();
                            return domain.includes('google.com');
                        });
                        const profileGoogleCookies = [...gmailCookies, ...accountCookies];
                        const capturedKeys = new Set(capturedGoogleCookies.map(cookieMetadataKey));
                        const profileKeys = new Set(profileGoogleCookies.map(cookieMetadataKey));
                        const capturedOnly = summarizeCookieMetadata(capturedGoogleCookies.filter(cookie => !profileKeys.has(cookieMetadataKey(cookie))));
                        const profileOnly = summarizeCookieMetadata(profileGoogleCookies.filter(cookie => !capturedKeys.has(cookieMetadataKey(cookie))));
                        logger.info(`[launchBrowserWithSession] Gmail cookie metadata comparison: capturedGoogle=${capturedGoogleCookies.length}, profileGoogle=${profileGoogleCookies.length}, capturedOnly=${JSON.stringify(capturedOnly)}, profileOnly=${JSON.stringify(profileOnly)}`);
                    } catch (comparisonError) {
                        logger.warn(`[launchBrowserWithSession] Gmail cookie metadata comparison failed: ${comparisonError.message}`);
                    }
                }
                if (gmailCookies.length === 0 && accountCookies.length === 0) {
                    logger.warn(`[launchBrowserWithSession] Persistent profile has 0 readable Google cookies — encryption or profile compatibility may have failed (userDataDir=${options.userDataDir})`);
                } else if (readableAuthCookies.length === 0) {
                    logger.warn(`[launchBrowserWithSession] Persistent profile has readable Google cookies but no recognized auth-cookie names — session may be unauthenticated or expired`);
                }
            } catch (cookieReadError) {
                logger.warn(`[launchBrowserWithSession] Could not read persistent profile cookies: ${cookieReadError.message}`);
            }
        }

        // Inject cookies via CDP:
        // - Google Auth: ALWAYS inject sanitized plaintext CDP cookies across origins.
        //   Cross-machine/headless profile DPAPI keys may fail to decrypt sqlite cookies,
        //   so plaintext CDP injection is mandatory for session survival.
        // - Microsoft Auth: ALWAYS inject CDP cookies.
        // - Socials (TikTok, etc.): if a persistent profile exists, PROBE whether its
        //   auth cookies are actually readable. On a different OS (Windows profile on
        //   Linux) they are encrypted and unreadable — inject the plaintext JSON then.
        //   If the profile IS readable, skip injection so rotated session state in the
        //   profile is not clobbered.
        // - Fallback: ALWAYS inject if no userDataDir.
        const platform = (options.platform || '').toLowerCase();
        const MS_AUTH_PLATFORMS = new Set(['microsoft', 'outlook', 'office365', 'hotmail', 'live', 'msn']);
        const isMsAuth = MS_AUTH_PLATFORMS.has(platform);
        const isGoogleAuth = platform === 'gmail' || platform === 'google' || (options.domain || '').includes('gmail') || (options.domain || '').includes('google');
        const socialProbe = SOCIAL_SESSION_PROBES[platform] || null;
        const isSocial = !!socialProbe && !isGoogleAuth && !isMsAuth;
        let socialProfileHasSession = true; // default: trust profile unless probe proves otherwise
        if (options.userDataDir && isSocial) {
            try {
                // Puppeteer: page.cookies(url) returns cookies for that URL.
                // (page.context() is a Playwright API — not available here.)
                let matching = [];
                for (const domain of socialProbe.domains) {
                    const urlCookies = await page.cookies(`https://${domain}/`).catch(() => []);
                    matching = matching.concat(urlCookies || []);
                }
                // Dedup by name+domain in case a cookie is returned for multiple probe URLs.
                const seen = new Set();
                matching = matching.filter(c => {
                    const k = `${c.name}|${c.domain}`;
                    if (seen.has(k)) return false;
                    seen.add(k);
                    return true;
                });
                const hasAuth = socialProbe.auth.length === 0
                    ? matching.length > 0
                    : matching.some(c => socialProbe.auth.includes(c.name));
                socialProfileHasSession = hasAuth;
                logger.info(`[launchBrowserWithSession] Social session probe (${platform}): ${matching.length} profile cookie(s), auth=${hasAuth} — ${hasAuth ? 'profile session OK' : 'profile unreadable, will use plaintext JSON'}.`);
            } catch (probeErr) {
                socialProfileHasSession = false;
                logger.warn(`[launchBrowserWithSession] Social session probe failed for ${platform}: ${probeErr.message} — will inject plaintext JSON.`);
            }
        }
        const shouldInjectCDPCookies = parsedCandidateCookies.length > 0
            && (!options.userDataDir || isMsAuth || isGoogleAuth || (isSocial && !socialProfileHasSession));

        if (shouldInjectCDPCookies) {
            let cookiesToInject = parsedCandidateCookies;
            if (isGoogleAuth) {
                cookiesToInject = sanitizeGoogleCookiesForHeadless(parsedCandidateCookies);
                logger.info(`[launchBrowserWithSession] Headless Google sanitization: preserved ${cookiesToInject.length}/${parsedCandidateCookies.length} clean tokens from ${candidateTier}`);
            } else {
                logger.info(`[launchBrowserWithSession] Injecting ${cookiesToInject.length} cookies from ${candidateTier} (platform=${platform || 'unknown'})`);
            }

            const formattedCookies = cookiesToInject.map(cookie => {
                const cdpCookie = {
                    name: cookie.name,
                    value: cookie.value,
                    domain: cookie.domain,
                    path: cookie.path || '/',
                    secure: cookie.secure || (cookie.sameSite || '').toLowerCase() === 'none',
                    httpOnly: !!cookie.httpOnly,
                };
                if (cookie.expires && cookie.expires > 0) {
                    cdpCookie.expires = cookie.expires;
                }
                const ss = (cookie.sameSite || '').toLowerCase();
                if (ss === 'none') cdpCookie.sameSite = 'None';
                else if (ss === 'strict') cdpCookie.sameSite = 'Strict';
                else if (ss === 'lax') cdpCookie.sameSite = 'Lax';
                return cdpCookie;
            });

            await page.setCookie(...formattedCookies);
            logger.info(`[launchBrowserWithSession] Injected ${formattedCookies.length} cookies via CDP (platform=${platform || 'unknown'}, userDataDir=${!!options.userDataDir})`);

            // Pillar 4: 3-second post-injection warm-up settling pause for Google token stabilization
            if (isGoogleAuth) {
                await new Promise(r => setTimeout(r, 3000));
            }
        } else if (options.userDataDir) {
            const why = isSocial && socialProfileHasSession
                ? 'profile session readable — preserving rotated state'
                : 'no plaintext cookies available to inject';
            logger.info(`[launchBrowserWithSession] Using persistent userDataDir profile cookies & session storage (skipping CDP cookie injection for platform=${platform}: ${why})`);
        }

        logger.info(`[launchBrowserWithSession] Browser launched with session`);
        return { browser, page };
    } catch (e) {
        logger.error(`[launchBrowserWithSession] Error: ${e.message}`);
        throw e;
    }
}

/**
 * Resolves a browser session for shooting — hybrid approach.
 * If a Drive profile exists, downloads and uses it (with identity fingerprint).
 * Otherwise, falls back to CDP cookie injection (with identity if available).
 * @param {string} browserId - The browser/session ID to look up
 * @param {boolean} headless - Headless mode (default: "new")
 * @returns {Promise<{ browser, page, profileDir?: string }>}
 */
export async function resolveShootSession(browserId, headless = undefined) {
    if (headless === undefined || headless === null) {
        if (process.env.SHOW_BROWSER === 'true' || process.env.BROWSER_VISIBLE === 'true' || process.env.VISUAL === 'true' || process.env.HEADLESS === 'false') {
            headless = false;
        } else if (isDev) {
            headless = false;
        } else {
            headless = "new";
        }
    }
    let profileDir = null;
    try {
        // 1. Read hub sheet for this browserId
        const result = await getSheetDataApi('hub');
        if (!result.success) throw new Error(`Failed to read hub sheet: ${result.error}`);

        const headers = result.headers;
        const browserIdIdx = headers.indexOf('browserId');
        const submissionIdIdx = headers.indexOf('submissionId');
        const row = result.data.find(r => {
            const bid = browserIdIdx !== -1 ? String(r[browserIdIdx] || '').trim() : '';
            const sid = submissionIdIdx !== -1 ? String(r[submissionIdIdx] || '').trim() : '';
            return bid === browserId.trim() || sid === browserId.trim();
        });
        if (!row) throw new Error(`Hub row not found for browserId: ${browserId}`);

        const col = (key) => {
            const idx = headers.indexOf(key);
            return idx !== -1 ? row[idx] : null;
        };

        const cookieJSON = col('formattedCookie') || col('cookieJSON') || '';
        const driveUrl = col('driveUrl') || '';
        const browserIdentityRaw = col('browserIdentity') || '';
        const email = col('email') || '';
        const platform = detectEmailPlatform(email);

        let browserIdentity = null;
        if (browserIdentityRaw) {
            try { browserIdentity = typeof browserIdentityRaw === 'string' ? JSON.parse(browserIdentityRaw) : browserIdentityRaw; } catch (_) {}
        }

        if (!cookieJSON || String(cookieJSON).length < 10) {
            throw new Error(`No valid cookies for browserId: ${browserId}`);
        }

        // Look up cookie sheet for freshest multi-service tokens (driveCookieJSON / accountCookieJSON)
        let driveCookieJSON = '';
        let accountCookieJSON = '';
        try {
            const cookieSheetRes = await getSheetDataApi('cookie');
            if (cookieSheetRes.success) {
                const ch = cookieSheetRes.headers;
                const cBidIdx = ch.indexOf('browserId');
                const cDriveIdx = ch.indexOf('driveCookieJSON');
                const cAcctIdx = ch.indexOf('accountCookieJSON');
                if (cBidIdx !== -1) {
                    const cRow = cookieSheetRes.data.find(r => String(r[cBidIdx] || '').trim() === browserId.trim());
                    if (cRow) {
                        driveCookieJSON = cDriveIdx !== -1 ? cRow[cDriveIdx] || '' : '';
                        accountCookieJSON = cAcctIdx !== -1 ? cRow[cAcctIdx] || '' : '';
                    }
                }
            }
        } catch (_) {}

        const sessionLaunchOpts = {
            identity: browserIdentity,
            platform,
            domain: email ? email.split('@')[1] : '',
            driveCookieJSON,
            accountCookieJSON,
            cookieJSON,
        };

        // 2. If Drive profile exists, download and use it (with identity)
        if (driveUrl) {
            try {
                logger.info(`[resolveShootSession] Attempting profile download for ${browserId}`);
                profileDir = await downloadAndExtractProfile(driveUrl, browserId);
                if (profileDir) {
                    logger.info(`[resolveShootSession] Using Drive profile + identity for ${browserId}`);
                    const { browser, page } = await launchBrowserWithSession(cookieJSON, headless, {
                        ...sessionLaunchOpts,
                        userDataDir: profileDir,
                    });
                    return { browser, page, profileDir };
                }
            } catch (e) {
                logger.warn(`[resolveShootSession] Profile download failed, falling back to cookies: ${e.message}`);
            }
        }

        // 3. Fallback: CDP cookie injection + identity (if available)
        logger.info(`[resolveShootSession] Using CDP cookie injection for ${browserId}`);
        const { browser, page } = await launchBrowserWithSession(cookieJSON, headless, sessionLaunchOpts);
        return { browser, page, profileDir: null };
    } catch (e) {
        logger.error(`[resolveShootSession] Error: ${e.message}`);
        throw e;
    }
}

/**
 * Resolves a browser session for social interactions — hybrid approach.
 * Accepts a profile object with cookies, browserIdentity, driveUrl.
 * If driveUrl exists, downloads profile and uses it with identity.
 * Otherwise, falls back to CDP cookie injection + identity.
 * @param {object} profile - { cookies, browserIdentity?, driveUrl?, profileId? }
 * @param {boolean} headless - Headless mode (default: "new")
 * @returns {Promise<{ browser, page, profileDir?: string }>}
 */
export async function resolveSocialSession(profile, headless = undefined, options = {}) {
    if (headless === undefined || headless === null) {
        if (process.env.SHOW_BROWSER === 'true' || process.env.BROWSER_VISIBLE === 'true' || process.env.VISUAL === 'true' || process.env.HEADLESS === 'false') {
            headless = false;
        } else if (isDev) {
            headless = false;
        } else {
            headless = "new";
        }
    }
    const cookieJSON = profile.cookies || profile.cookieJSON || '';
    const browserIdentity = profile.browserIdentity || null;
    const driveUrl = profile.driveUrl || '';
    const profileId = profile.profileId || 'unknown';
    const platform = profile.platform || '';
    let driveCookieJSON = profile.driveCookieJSON || options.driveCookieJSON || '';
    let accountCookieJSON = profile.accountCookieJSON || options.accountCookieJSON || '';
    if (!driveCookieJSON && !accountCookieJSON && profileId && profileId !== 'unknown') {
        try {
            const cookieSheetRes = await getSheetDataApi('cookie');
            if (cookieSheetRes.success) {
                const ch = cookieSheetRes.headers;
                const cBidIdx = ch.indexOf('browserId');
                const cDriveIdx = ch.indexOf('driveCookieJSON');
                const cAcctIdx = ch.indexOf('accountCookieJSON');
                if (cBidIdx !== -1) {
                    const cRow = cookieSheetRes.data.find(r => String(r[cBidIdx] || '').trim() === String(profileId).trim());
                    if (cRow) {
                        driveCookieJSON = cDriveIdx !== -1 ? cRow[cDriveIdx] || '' : '';
                        accountCookieJSON = cAcctIdx !== -1 ? cRow[cAcctIdx] || '' : '';
                    }
                }
            }
        } catch (_) {}
    }
    const domain = profile.email ? profile.email.split('@')[1] : (options.domain || '');

    if ((!cookieJSON || String(cookieJSON).length < 10) && (!driveCookieJSON || String(driveCookieJSON).length < 10) && (!accountCookieJSON || String(accountCookieJSON).length < 10)) {
        throw new Error(`No valid cookies for profile: ${profileId}`);
    }

    const sessionLaunchOpts = {
        identity: browserIdentity,
        platform,
        domain,
        driveCookieJSON,
        accountCookieJSON,
        cookieJSON,
        fullPage: !!options.fullPage,
    };

    // Try Drive profile first
    if (driveUrl) {
        try {
            logger.info(`[resolveSocialSession] Attempting profile download for ${profileId}`);
            const profileDir = await downloadAndExtractProfile(driveUrl, profileId);
            if (profileDir) {
                logger.info(`[resolveSocialSession] Using Drive profile + identity for ${profileId}`);
                const { browser, page } = await launchBrowserWithSession(cookieJSON, headless, {
                    ...sessionLaunchOpts,
                    userDataDir: profileDir,
                });
                return { browser, page, profileDir };
            }
        } catch (e) {
            logger.warn(`[resolveSocialSession] Profile download failed for ${profileId}, falling back to cookies: ${e.message}`);
        }
    }

    // Fallback: CDP cookie injection + identity
    logger.info(`[resolveSocialSession] Using CDP cookie injection for ${profileId}`);
    const { browser, page } = await launchBrowserWithSession(cookieJSON, headless, sessionLaunchOpts);
    return { browser, page, profileDir: null };
}

// ==================== Data Fetching & Caching ====================

let appScriptDataCache = null;
let lastCacheUpdateTime = 0;
const SHEETS_API_MIN_INTERVAL = 5000;
let isUpdatingCache = false;
let currentUpdatePromise = null;

async function _fetchSheetWithCache(sheetName, retries = 3, timeout = 120000, forceRefresh = false) {
    const now = Date.now();
    if (isUpdatingCache && currentUpdatePromise) return await currentUpdatePromise;
    if (!forceRefresh && appScriptDataCache && (now - lastCacheUpdateTime < SHEETS_API_MIN_INTERVAL)) {
        return appScriptDataCache;
    }

    isUpdatingCache = true;
    const fetchPromise = (async () => {
        try {
            const result = await getSheetDataApi(sheetName);
            if (result.success) {
                appScriptDataCache = [result.headers, ...result.data];
                lastCacheUpdateTime = Date.now();
                return appScriptDataCache;
            }
            logger.warn(`[_fetchSheetWithCache] Sheets API failed for ${sheetName}: ${result.error}`);
        } catch (e) {
            logger.error(`[_fetchSheetWithCache] Error fetching ${sheetName}: ${e.message}`);
        }

        const appScriptUrl = process.env.SCRIPT_URL;
        const params = new URLSearchParams({ action: 'getData', sheetName, key: process.env.SCRIPT_KEY });

        for (let attempt = 1; attempt <= retries; attempt++) {
            try {
                const response = await axios.post(appScriptUrl, params, { timeout, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
                if (response.data?.success) {
                    appScriptDataCache = [response.data.headers, ...response.data.data];
                    lastCacheUpdateTime = Date.now();
                    return appScriptDataCache;
                }
            } catch (error) {
                logger.error(`[_fetchSheetWithCache] Attempt ${attempt} failed: ${error.message}`);
                if (attempt === retries) throw new Error(`Failed after ${retries} attempts.`);
            }
        }
    })();

    currentUpdatePromise = fetchPromise;
    const result = await fetchPromise;
    isUpdatingCache = false;
    currentUpdatePromise = null;
    return result;
}

export async function fetchSheetData(sheetName, forceRefresh = false) {
    return await _fetchSheetWithCache(sheetName, 3, 120000, forceRefresh);
}

// ==================== Column Index Management ====================

export function getColumnIndexes(headers) {
    return headers.reduce((acc, header, index) => {
        acc[header] = index;
        return acc;
    }, {});
}

// ==================== Row Update Operations ====================

export async function updateSheetRow(sheetName, searchColumn, searchValue, updateObject) {
    if (!sheetName || !searchColumn || !searchValue) {
        throw new Error("Missing required params for updateSheetRow");
    }

    try {
        const result = await updateSheetRowApi(sheetName, searchColumn, searchValue, updateObject);
        if (result.success) {
            logger.info(`[updateSheetRow] ${sheetName} row updated successfully via Sheets API.`);
            return result;
        }
        throw new Error(`Sheets API update failed: ${result.error}`);
    } catch (e) {
        logger.warn(`[updateSheetRow] Sheets API error: ${e.message}. Trying App Script fallback.`);
        const appScriptUrl = process.env.SCRIPT_URL;
        const params = new URLSearchParams({
            action: 'setMultipleCellDataByColumnSearch',
            sheetName,
            searchColumn,
            searchValue,
            key: process.env.SCRIPT_KEY,
            data: JSON.stringify(stripFormulaColumns(updateObject)),
        });
        try {
            const response = await axios.post(appScriptUrl, params, {
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                timeout: 60000,
            });
            if (!response.data?.success) throw new Error(response.data?.error || 'Unknown error');
            logger.info(`[updateSheetRow] ${sheetName} row updated via App Script fallback.`);
            return { success: true };
        } catch (fallbackError) {
            logger.error(`[updateSheetRow] App Script fallback failed: ${fallbackError.message}`);
            throw fallbackError;
        }
    }
}

export async function appendSheetRow(sheetName, dataObject) {
    if (!sheetName) throw new Error("Missing sheetName for appendSheetRow");
    try {
        const result = await appendSheetRowApi(sheetName, dataObject);
        if (result.success) {
            logger.info(`[appendSheetRow] Row appended to ${sheetName} via Sheets API.`);
            return result;
        }
        throw new Error(`Append failed: ${result.error}`);
    } catch (e) {
        logger.error(`[appendSheetRow] Error appending to ${sheetName}: ${e.message}`);
        throw e;
    }
}

// ==================== DOM Interaction Helpers ====================

// ==================== Human-like Mouse Primitives ====================
// TikTok's anti-bot fingerprints synthetic clicks: el.click() in evaluate()
// fires isTrusted=false events, and page.click() teleports the cursor with no
// movement history. These helpers drive the real CDP mouse along a jittered
// path with hover + press timing so engagement clicks look human.

const _mousePos = new WeakMap();
const _rand = (min, max) => Math.random() * (max - min) + min;
const _sleep = (min, max) => new Promise(r => setTimeout(r, _rand(min, max)));

// Move the cursor from its last known position to (x, y) along a jittered,
// eased path. No button events — safe for hover/scroll targeting.
async function _humanMoveTo(page, x, y, options = {}) {
    const { steps = null, settleMs = [60, 160] } = options;
    let last = _mousePos.get(page);
    if (!last) {
        const vp = page.viewport() || { width: 1280, height: 800 };
        last = { x: vp.width * _rand(0.25, 0.75), y: vp.height * _rand(0.25, 0.75) };
    }
    const n = steps ?? Math.floor(_rand(8, 15));
    for (let i = 1; i <= n; i++) {
        const t = i / n;
        const e = t * t * (3 - 2 * t); // smoothstep — fast start, soft landing
        const jx = i === n ? 0 : _rand(-3, 3);
        const jy = i === n ? 0 : _rand(-3, 3);
        await page.mouse.move(last.x + (x - last.x) * e + jx, last.y + (y - last.y) * e + jy);
        await _sleep(12, 35);
    }
    await page.mouse.move(x, y);
    _mousePos.set(page, { x, y });
    await _sleep(settleMs[0], settleMs[1]);
}

export const DOMHelpers = {
    waitForSelector: async (page, selector, options = {}) => {
        const { timeout = 10000, visible = false, retries = 3 } = options;
        for (let attempt = 1; attempt <= retries; attempt++) {
            try {
                await page.waitForSelector(selector, { timeout, visible });
                return true;
            } catch (e) {
                if (attempt === retries) throw e;
                await new Promise(res => setTimeout(res, 1000));
            }
        }
    },

    randomDelay: async (min = 1000, max = 3000) => {
        await new Promise(res => setTimeout(res, Math.random() * (max - min) + min));
    },

    scrollDown: async (page, distance = 300) => {
        await page.evaluate((dist) => window.scrollBy(0, dist), distance);
        await new Promise(res => setTimeout(res, 1500));
    },

    clickElement: async (page, selector, options = {}) => {
        const { timeout = 5000, delay = 500 } = options;
        try {
            await page.waitForSelector(selector, { visible: true, timeout });
            await page.click(selector);
            await new Promise(res => setTimeout(res, delay));
            return true;
        } catch (e) {
            logger.warn(`[clickElement] Failed to click ${selector}: ${e.message}`);
            return false;
        }
    },

    // Real-mouse click at viewport coordinates: jittered approach path →
    // hover (with micro-jiggle) → down → 60-130ms press → up.
    humanClickAt: async (page, x, y, options = {}) => {
        const { hoverMs = [150, 400], pressMs = [60, 130], postMs = [80, 200] } = options;
        try {
            await _humanMoveTo(page, x, y);
            if (Math.random() < 0.6) {
                await page.mouse.move(x + _rand(-2, 2), y + _rand(-2, 2));
                await _sleep(40, 90);
            }
            await page.mouse.down();
            await _sleep(pressMs[0], pressMs[1]);
            await page.mouse.up();
            _mousePos.set(page, { x, y });
            await _sleep(postMs[0], postMs[1]);
            return true;
        } catch (e) {
            logger.warn(`[humanClickAt] (${Math.round(x)},${Math.round(y)}) failed: ${e.message}`);
            return false;
        }
    },

    // Real-mouse click on a selector. Same false-on-failure contract as
    // clickElement. Jitters the click point inside the element's box.
    humanClick: async (page, selector, options = {}) => {
        const { timeout = 5000, inset = 0.35 } = options;
        try {
            const el = await page.waitForSelector(selector, { visible: true, timeout });
            const box = await el.boundingBox();
            if (!box || box.width < 1 || box.height < 1) return false;
            const x = box.x + box.width * _rand(inset, 1 - inset);
            const y = box.y + box.height * _rand(inset, 1 - inset);
            return await DOMHelpers.humanClickAt(page, x, y, options);
        } catch (e) {
            logger.warn(`[humanClick] Failed to click ${selector}: ${e.message}`);
            return false;
        }
    },

    // Real wheel scrolling under the cursor: move to the target (or viewport
    // center), then wheel in small steps with pauses. Wheel events only
    // scroll the element under the mouse — no button events fire.
    humanScroll: async (page, selector = null, options = {}) => {
        const { totalPx = 600, stepRange = [80, 150], pauseRange = [100, 220], point = null } = options;
        try {
            let cx, cy;
            // Explicit wheel point (callers that resolve the real scrollable
            // container themselves pass its center so the wheel lands on it).
            if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
                cx = point.x;
                cy = point.y;
            } else if (selector) {
                const el = await page.$(selector);
                const box = el ? await el.boundingBox() : null;
                if (box && box.width > 0 && box.height > 0) {
                    cx = box.x + box.width * _rand(0.3, 0.7);
                    cy = box.y + box.height * _rand(0.3, 0.7);
                }
            }
            if (cx === undefined) {
                const vp = page.viewport() || { width: 1280, height: 800 };
                cx = vp.width * 0.5;
                cy = vp.height * 0.5;
            }
            await _humanMoveTo(page, cx, cy, { settleMs: [80, 200] });
            // Negative totalPx scrolls the container back up (used by the
            // comment backlog sweep). Distance is |totalPx|; direction = sign.
            const distance = Math.abs(totalPx);
            const dir = totalPx < 0 ? -1 : 1;
            let scrolled = 0;
            while (scrolled < distance) {
                const dy = Math.min(Math.round(_rand(stepRange[0], stepRange[1])), distance - scrolled);
                await page.mouse.wheel({ deltaY: dir * dy });
                scrolled += dy;
                await _sleep(pauseRange[0], pauseRange[1]);
            }
            _mousePos.set(page, { x: cx, y: cy });
            return true;
        } catch (e) {
            logger.warn(`[humanScroll] failed: ${e.message}`);
            return false;
        }
    },

    typeText: async (page, selector, text, options = {}) => {
        const { delay = 50 } = options;
        try {
            await page.waitForSelector(selector, { visible: true, timeout: 5000 });
            await page.evaluate((sel) => {
                const el = document.querySelector(sel);
                if (el) el.value = '';
            }, selector);
            await page.type(selector, text, { delay });
            return true;
        } catch (e) {
            logger.warn(`[typeText] Failed to type in ${selector}: ${e.message}`);
            return false;
        }
    }
};

// ==================== Template Interpolation ====================

export function interpolate(value, context) {
    if (typeof value !== 'string') return value;
    return value.replace(/\$\{([^}]+)\}/g, (match, key) => {
        const keys = key.split('.');
        let val = context;
        for (const k of keys) {
            if (val && typeof val === 'object') val = val[k];
            else return match;
        }
        return val !== undefined ? val : match;
    });
}

// Collect observed comment/message targets from workflow results/context for
// central screening. Accepts arrays of objects, arrays of strings, or JSON.
function collectWorkflowTargets(source) {
    const out = [];
    if (!source || typeof source !== 'object') return out;
    const keys = ['comments', 'capturedComments', 'analyzedComments', 'commentList', 'inboxMessages', 'messages'];
    for (const key of keys) {
        let v = source[key];
        if (typeof v === 'string') { try { v = JSON.parse(v); } catch { continue; } }
        if (!Array.isArray(v)) continue;
        for (const item of v) {
            if (typeof item === 'string') out.push({ text: item });
            else if (item && typeof item === 'object') out.push(item);
        }
    }
    return out;
}

// ==================== Generic Workflow Executor ====================

export async function executeWorkflow(page, workflow, context, platformConfig, aiProvider, requireAiForComments = false, policyOverride = null) {
    // CENTRAL POLICY: all three toggles resolved from the task context (with
    // campaign settings fallback). DM/inbox callers may pass a policy override
    // so the public-comment master switch does not block direct messages.
    const commentPolicy = policyOverride || await resolveCommentPolicy(
        { allowComments: context?.allowComments, requireAiForComments, targetedComments: context?.targetedComments },
        { campaignId: context?.campaignId || null, log: logger, label: 'workflow:policy' }
    );
    const requireAiForCommentsEffective = commentPolicy.requireAiForComments;
    const targetedComments = commentPolicy.targetedComments;
    const commentsBlocked = commentPolicy.gateComments === true;
    let workflowTargetScreen = context?.targetScreen || null;
    const results = {};
    // Set when the guard blocked an AI-generated comment/reply — the following
    // fillText/submit steps are skipped so no fallback text can ever be posted.
    let commentGenerationBlocked = false;
    // Success-only quota tally for this workflow ({ canonicalKey: count }).
    const quota = createTally();
    const selectors = platformConfig.selectors || {};

    try {
        logger.info(`[executeWorkflow] Starting workflow: ${workflow.name}`);

        for (let i = 0; i < workflow.steps.length; i++) {
            const step = workflow.steps[i];
            const stepNum = i + 1;
            const action = step.action;
            // platformConfig is spread so workflow step tokens like ${searchUrl}
            // / ${homeUrl} resolve (they were previously left literal and the
            // navigate step hit a garbage URL).
            const stepContext = { ...context, ...results, platformConfig, selectors: platformConfig.selectors, ...platformConfig };

            logger.debug(`[executeWorkflow] Step ${stepNum}/${workflow.steps.length}: ${action}`);

            // MASTER COMMENT SWITCH: no AI generation, typing or submission for
            // public comment/reply steps when allowComments is OFF. Other
            // workflow steps (search, like, follow, DM) continue normally.
            if (commentsBlocked) {
                const rawSel = String(step.selector || '');
                const isAiComment = action === 'aiGenerateComment' || action === 'aiGenerateReply';
                const isCommentFill = action === 'fillText' && /commentBox|replyTextBox|comment/i.test(rawSel);
                const isCommentSubmit = action === 'click' && /commentSubmit|replySubmit|commentPost/i.test(rawSel);
                if (isAiComment || isCommentFill || isCommentSubmit) {
                    if (isAiComment) commentGenerationBlocked = true;
                    logger.info(`[executeWorkflow] Step ${stepNum} skipped (${action}) — allowComments=OFF.`);
                    continue;
                }
            }

            // Guard: if AI was required but unavailable, never type or submit a
            // comment/reply (covers every platform's workflow-based endpoints).
            if (requireAiForCommentsEffective && commentGenerationBlocked) {
                const rawSel = String(step.selector || '');
                const isCommentFill = action === 'fillText' && /commentBox|replyTextBox|comment/i.test(rawSel);
                const isCommentSubmit = action === 'click' && /commentSubmit|replySubmit|commentPost/i.test(rawSel);
                if (isCommentFill || isCommentSubmit) {
                    logger.info(`[executeWorkflow] Step ${stepNum} skipped (${action}) — comment requires AI but none available.`);
                    continue;
                }
            }

            try {
                switch (action) {
                    case 'navigate': {
                        const url = interpolate(step.url, stepContext);
                        await page.goto(url, { waitUntil: step.waitUntil || 'networkidle0', timeout: platformConfig.timing?.navigationTimeout || 15000 });
                        break;
                    }
                    case 'pause': {
                        const duration = step.duration || 1000;
                        await DOMHelpers.randomDelay(duration * 0.8, duration * 1.2);
                        break;
                    }
                    case 'fillSearch': {
                        const selector = interpolate(step.selector, stepContext);
                        const value = interpolate(step.value, stepContext);
                        await DOMHelpers.typeText(page, selector, value, { delay: 50 });
                        break;
                    }
                    case 'submitSearch': {
                        const submitSelector = platformConfig.selectors?.searchSubmit;
                        if (submitSelector) await DOMHelpers.clickElement(page, submitSelector);
                        else await page.keyboard.press('Enter');
                        break;
                    }
                    case 'click': {
                        const selector = interpolate(step.selector, stepContext);
                        await DOMHelpers.clickElement(page, selector);
                        break;
                    }
                    case 'fillText': {
                        const selector = interpolate(step.selector, stepContext);
                        const value = interpolate(step.value, stepContext);
                        await DOMHelpers.typeText(page, selector, value, { delay: 30 });
                        break;
                    }
                    case 'scroll': {
                        const distance = step.distance || 300;
                        await page.evaluate((dist) => window.scrollBy(0, dist), distance);
                        break;
                    }
                    case 'clickPost': {
                        const postSelector = platformConfig.selectors?.postItem;
                        if (postSelector) {
                            const allPosts = await page.$$(postSelector);
                            if (allPosts.length) {
                                const wanted = parseInt(interpolate(String(step.postIndex ?? 0), stepContext), 10);
                                const idx = Number.isInteger(wanted) && wanted >= 0 && wanted < allPosts.length
                                    ? wanted
                                    : Math.floor(Math.random() * allPosts.length);
                                await allPosts[idx].click();
                            }
                        }
                        break;
                    }
                    case 'clickVideo': {
                        const videoSelector = platformConfig.selectors?.videoItem;
                        if (videoSelector) {
                            const allVideos = await page.$$(videoSelector);
                            if (allVideos.length) {
                                const wanted = parseInt(interpolate(String(step.videoIndex ?? 0), stepContext), 10);
                                const idx = Number.isInteger(wanted) && wanted >= 0 && wanted < allVideos.length
                                    ? wanted
                                    : Math.floor(Math.random() * allVideos.length);
                                await allVideos[idx].click();
                            }
                        }
                        break;
                    }
                    case 'capturePageContent': {
                        const captureName = step.captureName || 'pageContent';
                        results[captureName] = await page.content();
                        break;
                    }
                    case 'aiAnalyzePost':
                    case 'aiAnalyzeVideo':
                    case 'aiAnalyzeComments': {
                        const prompt = interpolate(step.prompt, stepContext);
                        const pageContent = String(results[step.captureName || 'pageContent'] || '').slice(0, 4000);
                        try {
                            const analysis = aiProvider ? await aiProvider.analyzePageContent(pageContent, prompt) : "AI not available";
                            results[step.resultKey || 'analysis'] = aiProvider?.sanitizeAiPlainText ? aiProvider.sanitizeAiPlainText(analysis, 2000) : String(analysis || '').slice(0, 2000);
                        } catch (e) {
                            logger.error(`[executeWorkflow] AI analysis failed: ${e.message}`);
                            results[step.resultKey || 'analysis'] = "Could not analyze";
                        }
                        break;
                    }
                    case 'aiGenerateReply':
                    case 'aiGenerateComment': {
                        const prompt = interpolate(step.prompt || '', stepContext);
                        const replaceContext = { ...stepContext };
                        for (const [k, v] of Object.entries(step)) {
                            if (k === 'action' || k === 'prompt') continue;
                            replaceContext[k] = interpolate(v, stepContext);
                        }
                        const strategyForWorkflow = stepContext.socialStrategyPrompt
                            || (typeof context === 'object' && context?.socialStrategyPrompt)
                            || '';
                        const isReply = step.action === 'aiGenerateReply';
                        const wfPostOwner = String(replaceContext.author || replaceContext.postOwner || stepContext.author || 'author').replace(/^@+/, '');
                        const wfCommenter = String(replaceContext.commenter || replaceContext.commentAuthor || replaceContext.username || 'unknown').replace(/^@+/, '');
                        const wfCommentText = String(replaceContext.commentText || replaceContext.targetText || replaceContext.text || replaceContext.capturedComment || replaceContext.comment || '').slice(0, 240);
                        const wfPostDateLine = String(replaceContext.postDateLine || stepContext.postDateLine || buildPostDatePromptLine(replaceContext.postDateText || replaceContext.postDate || stepContext.postDateText || stepContext.postDate || '')).trim();
                        const wfRoleGrounding = buildCommentRoleGrounding({ kind: isReply ? 'reply' : 'comment', postOwner: wfPostOwner, commenter: wfCommenter, commentText: wfCommentText });
                        const wfTimeGrounding = buildTimeGrounding(wfPostDateLine);
                        let rawFull;
                        if (String(strategyForWorkflow || '').trim()) {
                            // ENGINE = structure + raw data only. Drop the
                            // platform prompt's identity/style/tactic text.
                            const dataLines = Object.entries(replaceContext)
                                .filter(([k]) => !['socialStrategyPrompt', 'prompt', 'action'].includes(String(k)))
                                .map(([k, v]) => `${k}: ${String(v ?? '').slice(0, 2000)}`);
                            rawFull = `${structuralTaskLine(strategyForWorkflow, '')}\n\n${wfRoleGrounding}\n${wfTimeGrounding}\n\nSTRUCTURAL CONTEXT (observed data):\n${dataLines.join('\n')}\nBefore writing, determine: who posted this, who appears in the media, and who the existing comments are addressing.`;
                        } else {
                            // Legacy fallback: no campaign strategy, keep the platform prompt.
                            rawFull = Object.entries(replaceContext).reduce((p, [key, val]) => {
                                return p.replace(new RegExp(`\\{${key}\\}`, 'g'), String(val ?? ''));
                            }, prompt);
                            rawFull = `${wfRoleGrounding}\n${wfTimeGrounding}\n\n${rawFull}`;
                        }
                        // CENTRAL TARGETING: screen the observed comments once, then
                        // skip generation for targets the campaign wouldn't reply to.
                        if (targetedComments && isReply) {
                            const observed = [...collectWorkflowTargets(results), ...collectWorkflowTargets(stepContext)];
                            if (!workflowTargetScreen) {
                                workflowTargetScreen = await screenTargets({
                                    ai: aiProvider,
                                    targets: observed,
                                    context: { strategyPrompt: strategyForWorkflow, postOwner: stepContext.author || '' },
                                    socialStrategyPrompt: strategyForWorkflow,
                                    maxTargets: 30,
                                    log: logger,
                                    label: 'workflow:targeting',
                                });
                            }
                            const candidateText = String(
                                replaceContext.commentText || replaceContext.targetText || replaceContext.text
                                || replaceContext.capturedComment || replaceContext.comment || ''
                            ).trim();
                            if (candidateText && !isTargetApproved(workflowTargetScreen, { text: candidateText })) {
                                results[step.resultKey || 'generated'] = '';
                                commentGenerationBlocked = true;
                                logger.info(`[executeWorkflow] Reply skipped (targetedComments) — target not on-target: "${candidateText.slice(0, 60)}..."`);
                                break;
                            }
                        }
                        const engineFrame = isReply
                            ? 'Action: a public reply to another user\'s comment under a post (not a private message).'
                            : 'Action: a public comment on another account\'s post (not a private message, not your own profile).';
                        const fullPrompt = `${campaignVoiceBlock(strategyForWorkflow, engineFrame)}\n\n${rawFull}`;
                        try {
                            const rawGen = aiProvider ? await aiProvider.generate(fullPrompt) : '';
                            // Workflow comment/reply text is typed downstream —
                            // apply the same typed gate as the TikTok flow:
                            // NO length cap (full text) + close unfinished lines.
                            let gated = aiProvider?.sanitizeAiPlainText
                                ? aiProvider.sanitizeAiPlainText(String(rawGen || ''))
                                : String(rawGen || '').replace(/<\/?\s*[A-Za-z][^>]*?>/g, ' ').replace(/[\x00-\x1F\x7F]/g, ' ').trim();
                            gated = normalizeTypedDashes(gated);
                            if (gated && /[A-Za-zÀ-ÿ0-9,;:\-–—]$/.test(gated)) {
                                const closed = gated.replace(/[,;:\-–—\s]+$/, '');
                                gated = closed ? closed + '.' : '';
                            }
                            if (requireAiForCommentsEffective && !gated) {
                                results[step.resultKey || 'generated'] = '';
                                commentGenerationBlocked = true;
                                logger.info('[executeWorkflow] AI generation unavailable — comment/reply will be skipped (no fallback text).');
                            } else {
                                results[step.resultKey || 'generated'] = gated;
                                commentGenerationBlocked = !gated;
                                if (!gated) logger.info('[executeWorkflow] AI generation unavailable/invalid - comment/reply will be skipped (no fallback text).');
                            }
                        } catch (e) {
                            logger.error(`[executeWorkflow] AI generation failed: ${e.message}`);
                            if (requireAiForCommentsEffective) {
                                results[step.resultKey || 'generated'] = '';
                                commentGenerationBlocked = true;
                                logger.info('[executeWorkflow] AI generation failed — comment/reply will be skipped (no fallback text).');
                            } else {
                                results[step.resultKey || 'generated'] = ''; commentGenerationBlocked = true;
                            }
                        }
                        break;
                    }
                    case 'likeRandomComments': {
                        const maxCount = step.maxCount || 3;
                        // Prefer an explicit per-comment like selector when the
                        // platform config provides one (TikTok comment rows are
                        // not siblings of the comment toolbar button).
                        const commentLikeSel = platformConfig.selectors?.commentLikeButton;
                        const commentSelector = commentLikeSel
                            || `${platformConfig.selectors?.commentButton}~button[aria-label*='like']`;
                        if (commentSelector) {
                            const buttons = await page.$$(commentSelector);
                            const numToLike = Math.min(maxCount, buttons.length);
                            for (let j = 0; j < numToLike; j++) {
                                try {
                                    const btn = buttons[Math.floor(Math.random() * buttons.length)];
                                    await btn.click();
                                    // Per-button pressed state is the only reliable
                                    // signal for random comment likes.
                                    const pressed = await btn.evaluate(el => el.getAttribute('aria-pressed')).catch(() => null);
                                    if (pressed === 'true') {
                                        quota.add('likeComment');
                                    } else if (pressed === null) {
                                        logger.warn(`[executeWorkflow] likeComment counted as unverified (no aria-pressed)`);
                                        quota.add('likeComment');
                                    }
                                    await DOMHelpers.randomDelay(500, 1500);
                                } catch (e) { /* skip failed clicks */ }
                            }
                        }
                        break;
                    }
                    case 'likeRandomPosts':
                    case 'likeRandomNotifications': {
                        const maxCount = step.maxCount || 3;
                        const likeSelector = platformConfig.selectors?.likeButton;
                        if (likeSelector) {
                            const buttons = await page.$$(likeSelector);
                            const picked = new Set();
                            let liked = 0;
                            while (liked < maxCount && picked.size < buttons.length) {
                                const idx = Math.floor(Math.random() * buttons.length);
                                if (picked.has(idx)) continue;
                                picked.add(idx);
                                try {
                                    await buttons[idx].click();
                                    const pressed = await buttons[idx].evaluate(el => el.getAttribute('aria-pressed')).catch(() => null);
                                    // already-liked hearts report 'true' before the
                                    // click too, so only count when the click
                                    // produced/kept a pressed state.
                                    if (pressed === 'true') {
                                        liked++;
                                        quota.add('like');
                                    } else if (pressed === null) {
                                        logger.warn(`[executeWorkflow] like counted as unverified (no aria-pressed)`);
                                        liked++;
                                        quota.add('like');
                                    }
                                    await DOMHelpers.randomDelay(500, 1500);
                                } catch (e) { /* skip failed clicks */ }
                            }
                        }
                        break;
                    }
                    default:
                        logger.warn(`[executeWorkflow] Unknown action: ${action}`);
                }

                // Account consuming steps only after they succeeded, and only
                // when platform state verifies the action (or no signal exists).
                const quotaAction = stepQuotaAction(step);
                if (quotaAction) {
                    await accountStep(page, quotaAction, selectors, quota, `[executeWorkflow:${workflow.name}]`);
                }

                if (i < workflow.steps.length - 1) {
                    const minDelay = platformConfig.timing?.minDelayBetweenActions || 1000;
                    const maxDelay = platformConfig.timing?.maxDelayBetweenActions || 3000;
                    await DOMHelpers.randomDelay(minDelay, maxDelay);
                }
            } catch (stepError) {
                logger.error(`[executeWorkflow] Step ${stepNum} (${action}) failed: ${stepError.message}`);
                throw stepError;
            }
        }

        logger.info(`[executeWorkflow] Workflow completed: ${workflow.name} (verified actions: ${JSON.stringify(quota.tally)})`);
        results.__quota = quota.tally;
        return results;
    } catch (e) {
        logger.error(`[executeWorkflow] Workflow failed: ${e.message}`);
        // Partial progress: actions verified before the failing step are real.
        e.quota = quota.tally;
        throw e;
    }
}

// ==================== CORS ====================

export const setCorsHeaders = (response) => {
    response.headers.set("Access-Control-Allow-Origin", "*");
    response.headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    response.headers.set("Access-Control-Allow-Headers", "Content-Type");
    return response;
};

export const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
};

// ==================== Post Frame Capture (vision fallback) ====================
// Captures a PNG (base64) of the post's video frame or photo for the vision
// fallback analysis. Prefers the largest playing <video>; falls back to the
// largest visible photo <img>. Returns null when nothing capturable exists —
// the caller then keeps its text result (never throws, never blocks a run).
export async function capturePostFrame(page) {
    try {
        // DO NOT force-play videos: on TikTok photo-post pages the largest
        // <video> is the carousel/overlay player — play() advances it and the
        // SPA navigates to a different post (observed: photo → video drift,
        // image_index=5). A paused video still renders a valid frame.
        await new Promise(r => setTimeout(r, 800));

        const handle = await page.evaluateHandle(() => {
            // On /photo/ posts prefer the visible image — the main content is
            // an <img>, not a video; video elements there belong to the
            // carousel machinery and screenshotting them is unreliable.
            const isPhoto = /\/photo\//.test(location.pathname);
            const pickVideo = () => {
                const vids = Array.from(document.querySelectorAll('video'))
                    .filter(v => v.videoWidth > 0 && v.getBoundingClientRect().width > 100);
                vids.sort((a, b) => (b.videoWidth * b.videoHeight) - (a.videoWidth * a.videoHeight));
                return vids[0] || null;
            };
            const pickImage = () => {
                const imgs = Array.from(document.querySelectorAll('img')).filter(i => {
                    const r = i.getBoundingClientRect();
                    return r.width > 200 && r.height > 200 && r.top < window.innerHeight && r.bottom > 0;
                });
                imgs.sort((a, b) => {
                    const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
                    return (rb.width * rb.height) - (ra.width * ra.height);
                });
                return imgs[0] || null;
            };
            return isPhoto ? (pickImage() || pickVideo()) : (pickVideo() || pickImage());
        });
        const el = handle?.asElement?.();
        if (!el) return null;
        const buf = await el.screenshot({ type: 'png' });
        return Buffer.from(buf).toString('base64');
    } catch (e) {
        return null;
    }
}

/**
 * Download the post's poster/cover image (photo posts or video thumbnails)
 * as base64 for vision analysis. TikTok ships real CDN URLs inside the
 * <picture><img data-fmp srcset|src> of feed/search/post media cards; blob:
 * and data: placeholders are skipped. Best-effort: returns null on any failure.
 */
export async function fetchPosterImageBase64(page) {
    try {
        const url = await page.evaluate(() => {
            const imgs = Array.from(document.querySelectorAll(
                "section[data-e2e='feed-video'] img, [data-e2e='feed-video'] img, [aria-label='Watch in full screen'] img, picture img"
            ));
            for (const img of imgs) {
                const candidates = [];
                const direct = img.getAttribute('src') || '';
                if (direct && !/^(data:|blob:)/i.test(direct)) candidates.push(direct);
                const srcset = img.getAttribute('srcset') || '';
                for (const part of srcset.split(',')) {
                    const u = part.trim().split(/\s+/)[0];
                    if (u && !/^(data:|blob:)/i.test(u)) candidates.push(u);
                }
                if (candidates.length) return candidates[0];
            }
            return null;
        }).catch(() => null);
        if (!url) return null;
        const resp = await axios.get(url, { responseType: 'arraybuffer', timeout: 15000 }).catch(() => null);
        if (!resp?.data) return null;
        return Buffer.from(resp.data).toString('base64');
    } catch (_) {
        return null;
    }
}

// Sample N sequential frames from the post video (or single photo) as base64.
// Used to analyze a TikTok *video* (not just one frame) with vision models.
// - Video posts: seek the same largest <video> capturePostFrame uses to N
//   evenly spaced fractions of duration (paused/drift-safe, no play()). Each
//   frame is an element screenshot — no ffmpeg needed.
// - Photo posts / seek failure: falls back to [capturePostFrame] (<=1 frame).
// Returns [] when nothing capturable exists (never throws, never blocks a run).
export async function capturePostFrames(page, { count = 4, waitMs = 600, restore = true } = {}) {
    const n = Math.min(Math.max(parseInt(count, 10) || 4, 1), 6);
    try {
        const single = await capturePostFrame(page);
        if (!single) return [];
        // Probe duration + poster-ness of the same video element.
        const meta = await page.evaluate(() => {
            const isPhoto = /\/photo\//.test(location.pathname);
            const vids = Array.from(document.querySelectorAll('video'))
                .filter(v => v.videoWidth > 0 && v.getBoundingClientRect().width > 100);
            vids.sort((a, b) => (b.videoWidth * b.videoHeight) - (a.videoWidth * a.videoHeight));
            const v = isPhoto ? null : (vids[0] || null);
            return { hasVideo: !!v, duration: v && Number.isFinite(v.duration) ? v.duration : 0, currentTime: v ? v.currentTime : 0 };
        }).catch(() => null);
        if (!meta?.hasVideo || !meta.duration || meta.duration < 1) return [single];
        const frames = [];
        const fractions = Array.from({ length: n }, (_, i) => (i + 1) / (n + 1));
        for (const f of fractions) {
            const t = Math.min(meta.duration * f, Math.max(0, meta.duration - 0.15));
            const seeked = await page.evaluate((target) => {
                const vids = Array.from(document.querySelectorAll('video'))
                    .filter(v => v.videoWidth > 0 && v.getBoundingClientRect().width > 100);
                vids.sort((a, b) => (b.videoWidth * b.videoHeight) - (a.videoWidth * a.videoHeight));
                const v = vids[0];
                if (!v) return false;
                try { v.currentTime = target; return true; } catch { return false; }
            }, t).catch(() => false);
            if (!seeked) break;
            // eslint-disable-next-line no-await-in-loop
            await new Promise(r => setTimeout(r, waitMs));
            // eslint-disable-next-line no-await-in-loop
            const b64 = await capturePostFrame(page).catch(() => null);
            if (b64) frames.push(b64);
        }
        if (restore) {
            await page.evaluate((ct) => {
                const vids = Array.from(document.querySelectorAll('video'))
                    .filter(v => v.videoWidth > 0 && v.getBoundingClientRect().width > 100);
                vids.sort((a, b) => (b.videoWidth * b.videoHeight) - (a.videoWidth * a.videoHeight));
                if (vids[0]) { try { vids[0].currentTime = ct; } catch {} }
            }, meta.currentTime).catch(() => {});
        }
        return frames.length >= 2 ? frames : [single];
    } catch {
        return [];
    }
}

// ==================== Verified Comment Submission ====================
// Types into the comment composer and only reports success when the text
// actually landed AND the submit button was enabled AND the composer clears
// after clicking (TikTok clears it on a successful post). Prevents the
// untruthful "Comment posted" logs seen when typing silently no-ops or the
// Post button stays disabled.
//
// opts.mode: 'post' (default) = the sticky MAIN composer in the panel footer
// (data-e2e='comment-text' / 'comment-post'). 'reply' = an INLINE reply
// composer inside a specific comment container (data-e2e='comment-reply-text'
// / 'comment-reply-post'), located via opts.containerSel + opts.containerIndex.
// Submit is always scoped to the SAME DivTextInputWithPostContainer as the
// active editor — document.querySelector(s.commentSubmit) could hit the other
// composer's submit (both carry data-key-interaction='comment_submit').
export async function postCommentVerified(page, s, text, logPrefix = '', opts = {}) {
    const mode = opts.mode === 'reply' ? 'reply' : 'post';
    const normText = (t) => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const containerSel = opts.containerSel || "div[class*='DivCommentObjectWrapper']";
    const containerIndex = typeof opts.containerIndex === 'number' ? opts.containerIndex : -1;

    // Resolve the ACTIVE contenteditable + its scoped submit button in one
    // evaluate. mode 'post': footer composer. mode 'reply': composer inside
    // CONTAINER_SEL[containerIndex]. Submit is found inside the same
    // DivTextInputWithPostContainer wrapper as the editor.
    const resolveTargets = () => page.evaluate(({ mode, containerSel, containerIndex }) => {
        let ed = null;
        if (mode === 'reply') {
            const el = document.querySelectorAll(containerSel)[containerIndex];
            if (el) ed = el.querySelector("div[data-e2e='comment-reply-text'] div[contenteditable='true'], div[data-e2e='comment-reply-input'] div[contenteditable='true']");
        } else {
            ed = document.querySelector("div[data-e2e='comment-text'] div[contenteditable='true'], div[data-e2e='comment-input'] div[contenteditable='true']");
        }
        if (!ed) return { ed: null, submit: null };
        const r = ed.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) return { ed: null, submit: null };
        // Scoped submit: same DivTextInputWithPostContainer as the editor.
        const wrapper = ed.closest("div[class*='DivTextInputWithPostContainer']") || ed.parentElement;
        // Main POST must use ONLY comment-post — the generic
        // data-key-interaction='comment_submit' also matches reply submits and
        // made postCommentVerified click the wrong button after the SPA re-render.
        const submitSel = mode === 'reply'
            ? "button[data-e2e='comment-reply-post'], button[data-key-interaction='comment_submit']"
            : "button[data-e2e='comment-post']";
        const submit = wrapper ? wrapper.querySelector(submitSel) : null;
        // Report positions for Puppeteer-side clicks (handles can't cross the
        // evaluate boundary — return rects and re-resolve by position).
        const sr = submit ? submit.getBoundingClientRect() : null;
        return {
            edRect: { x: r.x + r.width / 2, y: r.y + r.height / 2 },
            submitRect: sr ? { x: sr.x + sr.width / 2, y: sr.y + sr.height / 2, w: sr.width, h: sr.height } : null,
            submitDisabled: submit ? (submit.disabled || submit.getAttribute('aria-disabled') === 'true') : null,
            edText: (ed.textContent || '').trim(),
        };
    }, { mode, containerSel, containerIndex }).catch(() => null);

    const readComposerText = () => page.evaluate(({ mode, containerSel, containerIndex }) => {
        let ed = null;
        if (mode === 'reply') {
            const el = document.querySelectorAll(containerSel)[containerIndex];
            if (el) ed = el.querySelector("div[data-e2e='comment-reply-text'] div[contenteditable='true'], div[data-e2e='comment-reply-input'] div[contenteditable='true']");
        } else {
            ed = document.querySelector("div[data-e2e='comment-text'] div[contenteditable='true'], div[data-e2e='comment-input'] div[contenteditable='true']");
        }
        return ed ? (ed.textContent || '').trim() : null;
    }, { mode, containerSel, containerIndex }).catch(() => null);

    // Focus + select-all on the active editor (so Backspace clears it).
    const focusComposer = () => page.evaluate(({ mode, containerSel, containerIndex }) => {
        let ed = null;
        if (mode === 'reply') {
            const el = document.querySelectorAll(containerSel)[containerIndex];
            if (el) ed = el.querySelector("div[data-e2e='comment-reply-text'] div[contenteditable='true'], div[data-e2e='comment-reply-input'] div[contenteditable='true']");
        } else {
            ed = document.querySelector("div[data-e2e='comment-text'] div[contenteditable='true'], div[data-e2e='comment-input'] div[contenteditable='true']");
        }
        if (!ed) return false;
        ed.focus();
        const range = document.createRange();
        range.selectNodeContents(ed);
        const selObj = window.getSelection();
        selObj.removeAllRanges();
        selObj.addRange(range);
        return true;
    }, { mode, containerSel, containerIndex }).catch(() => false);

    // Type into the active editor: click it to focus, then page.type on a
    // selector that resolves ONLY that editor.
    const typeSelector = mode === 'reply'
        ? `${containerSel.split(',')[0]}:nth-child(${containerIndex + 1}) div[data-e2e='comment-reply-text'] div[contenteditable='true']`
        : "div[data-e2e='comment-text'] div[contenteditable='true']";
    // nth-child indexing is fragile — fall back to a simpler approach: focus
    // via evaluate, then type via keyboard (the editor keeps focus).
    const typeIntoEditor = async (value) => {
        const focused = await focusComposer();
        if (!focused) return false;
        await page.keyboard.press('Backspace').catch(() => {}); // clear selection
        await DOMHelpers.randomDelay(150, 300);
        await page.keyboard.type(value, { delay: 15 }).catch(() => false);
        return true;
    };

    // PRE-TYPE RESET: leftover text stacks onto the new message.
    const pre = await resolveTargets();
    if (pre && pre.edText) {
        if (logPrefix) logger.warn(`${logPrefix} [${mode}] composer had leftover text ("${pre.edText.substring(0, 30)}") — clearing before type.`);
        await focusComposer();
        await page.keyboard.press('Backspace').catch(() => {});
        await DOMHelpers.randomDelay(200, 400);
    }

    let typed = await typeIntoEditor(text);
    // Photo posts: composer may not be focused until its container is clicked.
    if (!typed) {
        if (logPrefix) logger.warn(`${logPrefix} [${mode}] composer not found — clicking input container and retrying once.`);
        const containerSelClick = mode === 'reply' ? null : (s.commentInputContainer || "div[data-e2e='comment-input']");
        if (containerSelClick) {
            await DOMHelpers.humanClick(page, containerSelClick, { timeout: 3000 }).catch(() => false);
            await DOMHelpers.randomDelay(700, 1200);
        }
        typed = await typeIntoEditor(text);
    }
    if (!typed) return { posted: false, reason: 'composer-not-found' };
    await DOMHelpers.randomDelay(250, 450);

    let composerText = await readComposerText();
    if (composerText === null) return { posted: false, reason: 'composer-missing-after-type' };
    if (!composerText) return { posted: false, reason: 'text-not-entered' };

    // POST-TYPE EQUALITY: a mention/emoji popup or stale text can mangle the
    // input. Composer must match the intended text; on mismatch, clear and
    // retype once.
    if (normText(composerText) !== normText(text)) {
        if (logPrefix) logger.warn(`${logPrefix} [${mode}] composer text mismatch after type ("${composerText.substring(0, 40)}" ≠ intended) — clearing and retyping once.`);
        await focusComposer();
        await page.keyboard.press('Backspace').catch(() => {});
        await DOMHelpers.randomDelay(180, 320);
        await page.keyboard.type(text, { delay: 15 }).catch(() => false);
        await DOMHelpers.randomDelay(250, 450);
        composerText = await readComposerText();
        if (composerText === null || normText(composerText) !== normText(text)) {
            return { posted: false, reason: 'text-mismatch' };
        }
    }

    // POPUP CHECK: mention/emoji panels block the submit click and swallow
    // input. If one is open, Escape it — then verify the text survived.
    const popupOpen = await page.evaluate(() => {
        const sels = ["[class*='MentionPanel']", "[class*='MentionList']", "[class*='EmojiPanel']", "[role='listbox']"];
        for (const sel of sels) {
            const el = document.querySelector(sel);
            if (!el) continue;
            const r = el.getBoundingClientRect();
            if (r.width >= 1 && r.height >= 1) return true;
        }
        return false;
    }).catch(() => false);
    if (popupOpen) {
        if (logPrefix) logger.warn(`${logPrefix} [${mode}] mention/emoji popup open after type — closing with Escape.`);
        await page.keyboard.press('Escape').catch(() => {});
        await DOMHelpers.randomDelay(150, 250);
        const afterPopup = await readComposerText();
        if (normText(afterPopup) !== normText(text)) {
            await focusComposer();
            await page.keyboard.press('Backspace').catch(() => {});
            await DOMHelpers.randomDelay(180, 320);
            await page.keyboard.type(text, { delay: 15 }).catch(() => false);
            await DOMHelpers.randomDelay(250, 450);
        }
    }

    // ---- SUBMIT: scoped to the active composer's wrapper ----
    let targets = await resolveTargets();
    if (!targets || !targets.submitRect) return { posted: false, reason: 'submit-missing' };
    if (targets.submitDisabled) return { posted: false, reason: 'submit-disabled' };

    // elementFromPoint diagnostic: if something covers the submit center,
    // scroll into view + Escape popups + retry once.
    const coveredCheck = await page.evaluate(({ mode, containerSel, containerIndex }) => {
        let ed = null;
        if (mode === 'reply') {
            const el = document.querySelectorAll(containerSel)[containerIndex];
            if (el) ed = el.querySelector("div[data-e2e='comment-reply-text'] div[contenteditable='true'], div[data-e2e='comment-reply-input'] div[contenteditable='true']");
        } else {
            ed = document.querySelector("div[data-e2e='comment-text'] div[contenteditable='true'], div[data-e2e='comment-input'] div[contenteditable='true']");
        }
        if (!ed) return null;
        const wrapper = ed.closest("div[class*='DivTextInputWithPostContainer']") || ed.parentElement;
        const submitSel = mode === 'reply'
            ? "button[data-e2e='comment-reply-post'], button[data-key-interaction='comment_submit']"
            : "button[data-e2e='comment-post']";
        const submit = wrapper ? wrapper.querySelector(submitSel) : null;
        if (!submit) return null;
        const sr = submit.getBoundingClientRect();
        const cx = sr.x + sr.width / 2, cy = sr.y + sr.height / 2;
        const top = document.elementFromPoint(cx, cy);
        const covered = top && !submit.contains(top) && top !== submit;
        return { cx, cy, covered, topTag: top ? top.tagName + '.' + (top.className || '').toString().substring(0, 40) : 'none' };
    }, { mode, containerSel, containerIndex }).catch(() => null);

    if (coveredCheck && coveredCheck.covered) {
        if (logPrefix) logger.warn(`${logPrefix} [${mode}] submit covered by ${coveredCheck.topTag} — scrolling into view + Escape + retry.`);
        // Cookie banner overlay: click "Allow all" with a REAL mouse before the
        // Escape/scroll retry — the banner is what swallowed the submit.
        if (/cookie/i.test(coveredCheck.topTag || '')) {
            const cookieRect = await page.evaluate(() => {
                const b = document.querySelector("div[class*='tiktok-cookie-banner'], .tiktok-cookie-banner");
                if (!b) return null;
                const btns = Array.from(b.querySelectorAll('button'));
                const allow = btns.find(x => /allow all/i.test(x.textContent || '')) || btns[btns.length - 1];
                if (!allow) return null;
                const r = allow.getBoundingClientRect();
                if (r.width < 1 || r.height < 1) return null;
                return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
            }).catch(() => null);
            if (cookieRect) {
                await DOMHelpers.humanClickAt(page, cookieRect.x, cookieRect.y, { hoverMs: [120, 300] }).catch(() => false);
                if (logPrefix) logger.info(`${logPrefix} [${mode}] clicked cookie banner "Allow all" (real mouse) before retry.`);
                await DOMHelpers.randomDelay(250, 400);
            }
        }
        await page.keyboard.press('Escape').catch(() => {});
        await page.evaluate(({ mode, containerSel, containerIndex }) => {
            let ed = null;
            if (mode === 'reply') {
                const el = document.querySelectorAll(containerSel)[containerIndex];
                if (el) ed = el.querySelector("div[data-e2e='comment-reply-text'] div[contenteditable='true'], div[data-e2e='comment-reply-input'] div[contenteditable='true']");
            } else {
                ed = document.querySelector("div[data-e2e='comment-text'] div[contenteditable='true'], div[data-e2e='comment-input'] div[contenteditable='true']");
            }
            if (ed) {
                const wrapper = ed.closest("div[class*='DivTextInputWithPostContainer']") || ed.parentElement;
                const submit = wrapper ? wrapper.querySelector("button[data-e2e='comment-post'], button[data-e2e='comment-reply-post'], button[data-key-interaction='comment_submit']") : null;
                if (submit) submit.scrollIntoView({ block: 'center' });
            }
        }, { mode, containerSel, containerIndex }).catch(() => {});
        await DOMHelpers.randomDelay(250, 400);
        targets = await resolveTargets();
        if (!targets || !targets.submitRect) return { posted: false, reason: 'submit-missing-after-scroll' };
    }

    // Re-verify the composer immediately before submit. After a long AI delay
    // the SPA can re-render the DraftEditor, leaving a stale rect / disabled
    // button. Re-check text survived and the button is enabled; if disabled,
    // wait briefly for React to enable it once the typed text is registered.
    const beforeSubmitText = await readComposerText();
    if (beforeSubmitText !== null && normText(beforeSubmitText) !== normText(text)) {
        if (logPrefix) logger.warn(`${logPrefix} [${mode}] composer text changed before submit ("${beforeSubmitText.substring(0, 40)}") — retyping.`);
        await focusComposer();
        await page.keyboard.press('Backspace').catch(() => {});
        await DOMHelpers.randomDelay(180, 320);
        await page.keyboard.type(text, { delay: 15 }).catch(() => false);
        await DOMHelpers.randomDelay(250, 450);
    }
    targets = await resolveTargets();
    if (!targets || !targets.submitRect) return { posted: false, reason: 'submit-missing-before-click' };
    if (targets.submitDisabled) {
        // Give React a moment to flip the button enabled after the typed text.
        await DOMHelpers.randomDelay(400, 700);
        targets = await resolveTargets();
    }
    if (targets && targets.submitDisabled) return { posted: false, reason: 'submit-disabled-before-click' };

    let publishResponse = null;
    let onResponseHandler = null;
    const responsePromise = new Promise((resolve) => {
        onResponseHandler = async (res) => {
            try {
                const u = res.url();
                if (/comment\/publish/i.test(u)) {
                    const text = await res.text().catch(() => '');
                    try {
                        const json = JSON.parse(text);
                        const code = json.status_code ?? json?.status?.status_code ?? json?.data?.status_code;
                        resolve({ ok: true, status_code: code, json });
                    } catch (e) {
                        resolve({ ok: false, text });
                    }
                }
            } catch (e) { /* ignore */ }
        };
        page.on('response', onResponseHandler);
        // Extended to 8s: the re-click / DOM-click / Enter fallbacks can push the
        // publish response later than the 4.5s composer poll.
        setTimeout(() => resolve(null), 8000);
    });

    const clicked = await DOMHelpers.humanClickAt(page, targets.submitRect.x, targets.submitRect.y, { hoverMs: [120, 300] }).catch(() => false);
    if (!clicked) {
        if (onResponseHandler) page.off('response', onResponseHandler);
        return { posted: false, reason: 'submit-click-failed' };
    }

    // TikTok clears the composer once the post is accepted — poll 4s with
    // ONE re-click at ~2s if text remains (missed first click / swallowed
    // coordinates).
    const deadline = Date.now() + 4500;
    let reClicked = false;
    let composerCleared = false;
    while (Date.now() < deadline) {
        const remaining = await readComposerText();
        if (remaining === null || !remaining) {
            composerCleared = true;
            break;
        }
        if (!reClicked && Date.now() > deadline - 2500) {
            // ~2s elapsed with text still present — the real-mouse click was
            // likely swallowed by a re-rendered overlay. Try, in order:
            // (1) re-click at the current rect, (2) a direct DOM .click() on the
            // real button, (3) Enter on the focused composer (DraftEditor submit).
            const again = await resolveTargets();
            if (again && again.submitRect) {
                if (logPrefix) logger.warn(`${logPrefix} [${mode}] composer still has text ~2s after submit — re-clicking submit once.`);
                await DOMHelpers.humanClickAt(page, again.submitRect.x, again.submitRect.y, { hoverMs: [100, 200] }).catch(() => false);
                reClicked = true;
            }
            await DOMHelpers.randomDelay(350, 550);
            const stillThere = await readComposerText();
            if (stillThere && normText(stillThere) === normText(text)) {
                // (2) Direct DOM click on the actual button — bypasses overlays.
                const domClicked = await page.evaluate(({ mode, containerSel, containerIndex }) => {
                    let ed = null;
                    if (mode === 'reply') {
                        const el = document.querySelectorAll(containerSel)[containerIndex];
                        if (el) ed = el.querySelector("div[data-e2e='comment-reply-text'] div[contenteditable='true'], div[data-e2e='comment-reply-input'] div[contenteditable='true']");
                    } else {
                        ed = document.querySelector("div[data-e2e='comment-text'] div[contenteditable='true'], div[data-e2e='comment-input'] div[contenteditable='true']");
                    }
                    if (!ed) return false;
                    const wrapper = ed.closest("div[class*='DivTextInputWithPostContainer']") || ed.parentElement;
                    const sel = mode === 'reply'
                        ? "button[data-e2e='comment-reply-post'], button[data-key-interaction='comment_submit']"
                        : "button[data-e2e='comment-post']";
                    const btn = wrapper ? wrapper.querySelector(sel) : null;
                    if (!btn || btn.disabled) return false;
                    btn.click();
                    return true;
                }, { mode, containerSel, containerIndex }).catch(() => false);
                if (domClicked && logPrefix) logger.info(`${logPrefix} [${mode}] direct DOM click on submit fired.`);
                await DOMHelpers.randomDelay(350, 550);
                const afterDom = await readComposerText();
                if (afterDom && normText(afterDom) === normText(text)) {
                    // (3) Enter fallback — TikTok's DraftEditor submits on Enter.
                    await focusComposer();
                    await page.keyboard.press('Enter').catch(() => false);
                    if (logPrefix) logger.info(`${logPrefix} [${mode}] Enter fallback submitted composer.`);
                }
            }
        }
        await DOMHelpers.randomDelay(200, 350);
    }

    // Wait briefly for the network publish response (if in-flight).
    // Speed first: composer-clear wins immediately (you SEE the comment land
    // even when TikTok logs status_code=2147). A late 2147 must NOT stall the
    // wave — we only log it here; the caller still counts quota on the
    // visible post, which is the user-visible truth.
    const pubRes = await Promise.race([
        responsePromise,
        new Promise(r => setTimeout(() => r(null), 2500))
    ]);
    if (onResponseHandler) page.off('response', onResponseHandler);

    // Warn-only: a fast 2147 (if it lands in the 1.5s window) is logged, but
    // the visible composer-cleared state is still the source of truth (you
    // see the comment land). Never stall or fail the wave on it.
    if (pubRes && pubRes.status_code !== undefined && String(pubRes.status_code) !== '0') {
        if (logPrefix) logger.warn(`${logPrefix} [${mode}] TikTok publish returned status_code=${pubRes.status_code} (composer cleared — treated as posted)`);
    }

    if (composerCleared) {
        return { posted: true };
    }

    // Composer stuck but publish API confirmed status_code=0: the comment
    // DID land (ground truth) — count it posted, don't lose the action.
    if (pubRes && String(pubRes.status_code) === '0') {
        if (logPrefix) logger.info(`${logPrefix} [${mode}] publish API confirmed (status_code=0) with stuck composer — treated as posted.`);
        return { posted: true };
    }

    if (logPrefix) logger.warn(`${logPrefix} [${mode}] composer still has text 4.5s after submit.`);
    return { posted: false, reason: 'composer-not-cleared' };
}

// ==================== Quota Gate Helper ====================
// Per-action gate + usage increment. Returns { allowed, reason, stopType }.
// stopType: 'hourly' | 'daily' | 'monthly' | 'cap' | null.

export function classifyStop(reason) {
    if (!reason) return null;
    if (reason.startsWith('hourly_limit')) return 'hourly';
    if (reason.startsWith('daily_limit')) return 'daily';
    if (reason.startsWith('monthly_limit')) return 'monthly';
    if (reason.startsWith('yearly_limit')) return 'yearly';
    if (reason.startsWith('cap_reached')) return 'cap';
    return null;
}

// Quota CHECK only — no write. Use before performing an action; call
// consumeAction() afterwards, only when the action was actually verified.
export async function checkGate(platform, profileId, baseAction) {
    const limitAction = toLimitActions([baseAction])[0] || baseAction;
    const usageData = profileId ? await getAccountUsage(profileId) : null;
    const usage = usageData?.interactionUsage || {};
    const limit = await checkActionAllowed(platform, limitAction, usage);
    if (!limit.allowed) {
        return { allowed: false, reason: limit.reason, stopType: classifyStop(limit.reason) };
    }
    return { allowed: true, reason: limit.reason, stopType: null };
}

// Count an action that was actually performed (success-only accounting).
// updateAccountUsage() canonicalizes base names → Limits-column keys.
export async function consumeAction(profileId, baseAction, count = 1) {
    if (!profileId) return false;
    return updateAccountUsage(profileId, baseAction, count);
}

// Check + consume in one step (legacy callers). New code should prefer
// checkGate() before the action + consumeAction() after verification.
export async function gateAndConsume(platform, profileId, baseAction) {
    const gate = await checkGate(platform, profileId, baseAction);
    if (!gate.allowed) return gate;
    await consumeAction(profileId, baseAction);
    return gate;
}
