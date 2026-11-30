import { NextResponse } from "next/server";
import { CANONICAL_CSV_COLUMNS } from "../_shared/campaignCsvSchema.js";
import { DEFAULT_SOCIAL_STRATEGY_PROMPT } from "../_shared/campaignDefaults.js";
import { formatCampaignDate, formatCampaignTime, applyRowStatuses } from "../_shared/campaignFields.js";
import { downloadCsvText, uploadCsvText, updateSheetRowApi, getSheetDataApi } from "../../api/googlesheets.js";
import logger from "../../../utils/logger.js";
import { detectProvider } from "../../emails/_shared/wireSender.js";
import { validateSmtpConfigs, createSmtpSendCap, sendWarmupEmail, sendCampaignEmail, resolveWireProvider, smtpAccountKey } from "../../shooting/email/campaignSender.js";
import { resolveSocialSession } from "../../socials/_shared/routeHelper.js";
import { ensureReplyFilter } from "../../emails/_shared/replyFilter.js";
import { processSearchInteractTask } from "../../socials/search-interact/route.js";
import { processPageInteractTask } from "../../socials/page-interact/route.js";
import { processInboxInteractTask } from "../../socials/inbox-interact/route.js";
import { processActivitiesInteractTask } from "../../socials/activities-interact/route.js";
import { processSocialChainTask } from "../../socials/social-chain/route.js";
import { processSendMessages } from "../../shooting/social/dm.js";
import { platformConfigs as sendPlatformConfigs } from "../../shooting/social/platforms.js";
import { getCampaignLimits, checkUserQuota } from "../../socials/_shared/limits.js";
import { updateUserUsage, setActiveCampaignForAccount, clearActiveCampaignForAccount, seedCampaignAccountsInStats, updateCampaignStatsUsage, flushAllAccountUsage } from "../../socials/_shared/hubUpdater.js";
import { resolveAccountGate, isLimitSkipError } from "../../socials/_shared/accountGate.js";
import workflowOps from "../../socials/_shared/workflowOps.js";
import { resolveCommentPolicy } from "../../socials/_shared/commentPolicy.js";

const { resolveSocialMessage } = workflowOps;

/**
 * Write a FULL settings JSON safely: re-read the sheet, apply only the supplied
 * delta, then write. Prevents stale in-memory `settings` snapshots from
 * clobbering independently-written flags such as replyFilterInstalled.
 */
async function writeFullCampaignSettings(campaignId, patch = {}, status = null, deleteKeys = []) {
  const fresh = await getCampaignSettings(campaignId);
  const merged = { ...(fresh?.settings || {}) };
  for (const key of deleteKeys) delete merged[key];
  Object.assign(merged, patch);
  const rowUpdate = { settings: JSON.stringify(merged), updatedOn: new Date().toISOString() };
  if (typeof status === "string") rowUpdate.status = status;
  await updateSheetRowApi("campaigns", "campaignId", campaignId, rowUpdate);
  return merged;
}

import { requireFeature } from "../../../utils/featureGate.js";
import { getSetting } from "../../../utils/settingsCache.js";
import { getMaxConcurrentTasks, getMaxRepliesPerPost, checkUserConcurrentCampaigns, registerActiveCampaignRun, unregisterActiveCampaignRun } from "../../../utils/campaignConcurrency.js";
import { getSelfUrl, getSelfUrlWithFallback, identifySelfFromHost } from "../../../utils/serverlessTracker.js";
import { dispatchToServers } from "../../../utils/multiServerDispatcher.js";
import { extractFileId, parseCSV, stringifyCSV, isCampaignPaused, getCampaignStopState, getFirestickEmails, getPerformancePresets, updateCampaignSettings, getCampaignSettings, getAccountTagStatuses, buildPersonalizedLink, isRestCooldownActive, setEngineRest, getRestDurations } from "../_shared/pipelineUtils.js";
import { getAccountUsage } from "../../socials/_shared/hubUpdater.js";
import { notifyCampaignFailure } from "../../../utils/notifyCampaignFailure.js";

// Throttled mid-run stop check (1s). A timed REST written while this run is
// already executing (network blip / orchestrator / GAS) must stop the loops;
// isCampaignPaused stays pause-only. A transient Sheets failure returns null.
let _midRunStop = { at: 0, value: null, inFlight: null };
// Rest marker captured at the first checkpoint of each run. A RESTING whose
// marker is unchanged is stale (left by a prior cycle GAS resumed) and must
// not kill a fresh run before it does any work.
const _runRestMarkers = new Map();
function resetMidRunStopTracking(campaignId) {
  if (campaignId) { _runRestMarkers.delete(campaignId); _midRunStop = { at: 0, value: null, inFlight: null }; }
  else { _runRestMarkers.clear(); _midRunStop = { at: 0, value: null, inFlight: null }; }
}
async function midRunStopReason(campaignId) {
  const now = Date.now();
  let st;
  if (now - _midRunStop.at < 1000 && _midRunStop.state) {
    st = _midRunStop.state;
  } else if (_midRunStop.inFlight) {
    st = await _midRunStop.inFlight;
  } else {
    _midRunStop.inFlight = (async () => {
      try { _midRunStop.state = await getCampaignStopState(campaignId); }
      catch (_) { _midRunStop.state = { reason: null, restUntil: null, restSetAt: null }; }
      _midRunStop.at = Date.now();
      return _midRunStop.state;
    })();
    try { st = await _midRunStop.inFlight; }
    finally { _midRunStop.inFlight = null; }
  }
  if (!st) return null;
  const reason = st.reason || null;
  if (reason === 'resting') {
    const marker = `${st.restUntil || ''}|${st.restSetAt || ''}`;
    if (!_runRestMarkers.has(campaignId)) _runRestMarkers.set(campaignId, marker);
    if (marker === _runRestMarkers.get(campaignId)) {
      // Stale rest present since this run began — ignore it.
      return null;
    }
  }
  return reason;
}

import { calculateScheduleTimes } from "../../../utils/scheduleCalculator.js";
import { detectEmailProvider } from "../../../utils/sendRateLimiter.js";

// Ã¢â€â‚¬Ã¢â€â‚¬ Re-entrancy guard Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬
// The orchestrator retries a timed-out execute POST (~300s undici
// headersTimeout). Without this guard the retry re-runs the whole campaign
// (duplicate queueSocialTask Ã¢â€ â€™ duplicate profile downloads). A second POST
// for a campaignId that is already executing short-circuits to skipped.
const _executingCampaigns = new Set();

// No campaign identifier is appended to outgoing mail. Reply detection uses
// the HELPERKEYWORD stamped on each CSV row and the inbox watcher.

function isRestingLikeStatus(status) {
  const s = String(status || "").trim().toLowerCase();
  return s === "resting" || s === "limit reached";
}

function normalizeRestingState(settings, finalStatus, { defaultMs, reason } = {}) {
    // Caller supplies the SETTINGS-driven duration; keep a safe fallback only.
    const effectiveDefaultMs = Number(defaultMs) > 0 ? Number(defaultMs) : 15 * 60 * 1000;
  if (!settings || typeof settings !== "object") return { restUntil: null, changed: false };
  if (isRestingLikeStatus(finalStatus)) {
    const now = Date.now();
    let restUntil = Number(settings.restUntil);
    let changed = false;
    if (!Number.isFinite(restUntil) || restUntil <= now) {
      restUntil = now + effectiveDefaultMs;
      settings.restUntil = restUntil;
      changed = true;
    }
    if (reason && !settings.restReason) { settings.restReason = reason; changed = true; }
    if (!settings.restSetAt) { settings.restSetAt = new Date().toISOString(); changed = true; }
    return { restUntil, changed };
  }
  // Clear stale rest markers on terminal/non-rest transitions
  if (settings.restUntil != null || settings.restReason != null || settings.restSetAt != null) {
    delete settings.restUntil;
    delete settings.restReason;
    delete settings.restSetAt;
    return { restUntil: null, changed: true };
  }
  return { restUntil: null, changed: false };
}

/**
 * Per-server fan-out completion bookkeeping. Each scoped run registers its
 * finished accounts under its serverScope; the campaign-level `status` column
 * flips only once every account in the FULL list has been covered by some
 * scope Ã¢â‚¬â€ no premature "completed" while sibling servers still run.
 * @returns {Promise<{ allDone: boolean }>}
 */
async function finalizeScopedRun(campaignId, serverScope, scopedAccounts, finalStatus, restMeta = {}) {
  try {
    const fresh = await getCampaignSettings(campaignId);
    if (!fresh) return { allDone: false };
    const s = fresh.settings || {};
    const done = s._scopedCompleted || {};
    done[serverScope || "unknown"] = {
      accounts: (scopedAccounts || []).map(String),
      status: finalStatus || "completed",
      at: new Date().toISOString(),
    };
    const covered = new Set();
    Object.values(done).forEach(e => (e.accounts || []).forEach(id => covered.add(String(id))));
    const full = (s._fullAccounts || s.accounts || []).map(String);
    const allDone = full.length > 0 && full.every(id => covered.has(id));
    const restUntil = Number(restMeta?.restUntil || s.restUntil);
    const resting = isRestingLikeStatus(finalStatus) || (Number.isFinite(restUntil) && restUntil > Date.now());
    await updateCampaignSettings(campaignId, {
      _scopedCompleted: done,
      ...(resting && Number.isFinite(restUntil) ? { restUntil, restReason: restMeta?.restReason || s.restReason || "scoped_rest" } : {})
    });
    if (allDone && finalStatus) {
      await updateSheetRowApi("campaigns", "campaignId", campaignId, {
        status: finalStatus,
        updatedOn: new Date().toISOString(),
      });
      // Clear transient scope bookkeeping and stale rest markers on completion
      if (resting && Number.isFinite(restUntil)) {
        await updateCampaignSettings(campaignId, { _scopedCompleted: {}, _fullAccounts: [], restUntil, restReason: restMeta?.restReason || s.restReason || "scoped_rest" });
      } else {
        await updateCampaignSettings(campaignId, { _scopedCompleted: {}, _fullAccounts: [], restUntil: null, restReason: null, restSetAt: null });
      }
    }
    return { allDone };
  } catch (err) {
    logger.warn(`[execute-campaign] finalizeScopedRun failed for ${campaignId}: ${err.message}`);
    return { allDone: false };
  }
}

// Canonical schema shared with validation/enrichment. Never insert columns in
// the middle of the file - engine-owned columns are appended at the end.
const STANDARD_88_COLUMNS = CANONICAL_CSV_COLUMNS;

const FUZZY_MAP = {
  EMAIL: ['EMAIL', 'MAIL', 'E-MAIL', 'LEAD'],
  FIRSTNAME: ['FIRST', 'FIRST NAME', 'FNAME', 'GIVEN'],
  LASTNAME: ['LAST', 'LAST NAME', 'LNAME', 'SURNAME', 'FAMILY'],
  ADDRESS: ['ADDRESS', 'STREET'],
  CITY: ['CITY', 'TOWN'],
  STATE: ['STATE', 'PROVINCE', 'REGION'],
  COUNTRY: ['COUNTRY', 'NATION'],
  ZIPCODE: ['ZIP', 'ZIPCODE', 'ZIP CODE', 'POSTAL', 'POSTCODE'],
  PHONE: ['PHONE', 'PHONENUMBER', 'PHONE NUMBER', 'TELEPHONE', 'TEL', 'MOBILE', 'CELL'],
  SEX: ['SEX', 'GENDER'],
  JOBTITLE: ['JOBTITLE', 'JOB TITLE', 'TITLE', 'POSITION', 'ROLE'],
  BUSINESSNAME: ['BUSINESS', 'BUSINESS NAME', 'COMPANY', 'ORGANIZATION', 'ORG'],
  BUSINESSADDRESS: ['BUSINESS ADDRESS', 'COMPANY ADDRESS'],
  BUSINESSCITY: ['BUSINESS CITY', 'COMPANY CITY'],
  BUSINESSSTATE: ['BUSINESS STATE', 'COMPANY STATE'],
  BUSINESSCOUNTRY: ['BUSINESS COUNTRY', 'COMPANY COUNTRY'],
  BUSINESSZIPCODE: ['BUSINESS ZIP', 'BUSINESS POSTAL', 'COMPANY ZIP'],
  BUSINESSPHONE: ['BUSINESS PHONE', 'COMPANY PHONE'],
  BUSINESSEMAIL: ['BUSINESS EMAIL', 'COMPANY EMAIL'],
  SOCIALPLATFORM: ['SOCIAL', 'SOCIAL PLATFORM', 'PLATFORM'],
  SOCIALUSERNAME: ['SOCIAL USERNAME', 'USERNAME', 'HANDLE', 'SOCIAL HANDLE'],
  SOCIALPHONE: ['SOCIAL PHONE'],
  URL: ['URL', 'WEBSITE', 'WEB', 'REFERENCE'],
  // LINK is its own baked-send-URL column (never the enrichment reference).
  LINK: ['LINK'],
  HELPERKEYWORD: ['HELPERKEYWORD', 'HELPER KEYWORD', 'HELPERKEY', 'HELPER KEY', 'WATCH KEYWORD']
};

function normalizeAndMapCSV(rawCsvContent, targetSchema) {
  const parsedRows = parseCSV(rawCsvContent);
  if (parsedRows.length === 0) return [];

  const rawHeaders = parsedRows[0].map(h => h.trim().toUpperCase());
  const dataRows = parsedRows.slice(1);

  const normalizedRows = [];
  const headerMap = new Map();
  const unmappedImportantColumns = [];

  const IMPORTANT_COLUMNS = ['EMAIL', 'FIRSTNAME', 'LASTNAME', 'PHONE'];

  targetSchema.forEach((stdHeader, index) => {
    if (!stdHeader) return;

    const upperStd = stdHeader.toUpperCase();
    const exactIdx = rawHeaders.indexOf(upperStd);
    if (exactIdx !== -1) {
      headerMap.set(index, exactIdx);
      return;
    }

    const fuzzyKeys = FUZZY_MAP[upperStd];
    if (fuzzyKeys) {
      for (const alias of fuzzyKeys) {
        const aliasIdx = rawHeaders.findIndex(rh => rh === alias || rh.includes(alias));
        if (aliasIdx !== -1) {
          headerMap.set(index, aliasIdx);
          return;
        }
      }
    }

    if (IMPORTANT_COLUMNS.includes(upperStd)) {
      unmappedImportantColumns.push(upperStd);
    }
  });

  if (unmappedImportantColumns.length > 0) {
    logger.warn(`[CSV Mapping] Important columns not found in CSV headers: ${unmappedImportantColumns.join(', ')}. Raw headers: [${rawHeaders.join(', ')}]`);
  }

  normalizedRows.push(targetSchema);

  dataRows.forEach((row, idx) => {
    const newRow = new Array(targetSchema.length).fill('');
    targetSchema.forEach((_, stdIndex) => {
      if (headerMap.has(stdIndex)) {
        const rawIndex = headerMap.get(stdIndex);
        newRow[stdIndex] = row[rawIndex] !== undefined && row[rawIndex] !== null ? String(row[rawIndex]) : '';
      }
    });
    // SN: preserve a raw SN value when present, otherwise number the row so the
    // flushed CSV stays aligned with the frontend's 88-column schema.
    if (!headerMap.has(0) && targetSchema[0] && String(targetSchema[0]).toUpperCase() === 'SN') {
      newRow[0] = String(idx + 1);
    }
    normalizedRows.push(newRow);
  });

  return normalizedRows;
}

export const maxDuration = 60; // Up to 60 seconds
export const dynamic = "force-dynamic";

function columnIndexToLetter(index) {
  let result = "";
  while (index >= 0) {
    result = String.fromCharCode(65 + (index % 26)) + result;
    index = Math.floor(index / 26) - 1;
  }
  return result;
}

const KNOWN_SOCIAL_PLATFORMS = ['tiktok', 'twitter', 'instagram', 'facebook', 'whatsapp', 'discord', 'linkedin'];

// Normalize free-form sheet values (type/platform/category) to a social
// platform token. Non-platform values (WIRE/SOCIAL/BANK, gmail/outlook, Ã¢â‚¬Â¦)
// normalize to "" so callers can fall through the resolution chain.
function normalizeSocialPlatform(value) {
  const p = String(value || '').toLowerCase().trim();
  if (!p) return '';
  if (p.includes('tiktok')) return 'tiktok';
  if (p.includes('twitter')) return 'twitter';
  if (p.includes('instagram')) return 'instagram';
  if (p.includes('facebook')) return 'facebook';
  if (p.includes('whatsapp')) return 'whatsapp';
  if (p.includes('discord')) return 'discord';
  if (p.includes('linkedin')) return 'linkedin';
  if (p === 'x') return 'twitter';
  return KNOWN_SOCIAL_PLATFORMS.includes(p) ? p : '';
}

// Verified actions that count toward the user-level interactionUsage quota.
// DMs (coldMessage/message) are tracked separately by senderUsage.
const DM_QUOTA_KEYS = new Set(["coldMessage", "message"]);
function interactionActionsFromQuota(quota) {
  if (!quota || typeof quota !== "object") return 1; // legacy handler, no tally
  return Object.entries(quota)
    .filter(([k]) => k !== "total" && !DM_QUOTA_KEYS.has(k))
    .reduce((a, [, v]) => a + (Number(v) || 0), 0);
}

async function getSocialProfileCookies(profileId) {
  const sid = String(profileId).trim();
  let cookies = "";
  let platform = "";
  let browserIdentity = null;
  let driveUrl = "";
  let identifier = "";
  let driveCookieJSON = "";
  let accountCookieJSON = "";

  // Cookie sheet (legacy capture table) Ã¢â‚¬â€ first choice when it has data.
  const cookieResult = await getSheetDataApi("cookie");
  if (cookieResult.success) {
    const headers = cookieResult.headers;
    const browserIdIdx = headers.indexOf("browserId");
    const cookieIdx = headers.indexOf("formattedCookie") !== -1 ? headers.indexOf("formattedCookie") : headers.indexOf("cookieJSON");
    const platformIdx = headers.indexOf("platform");
    const categoryIdx = headers.indexOf("category");
    const identityIdx = headers.indexOf("browserIdentity");
    const driveUrlIdx = headers.indexOf("driveUrl");
    const emailIdx = headers.indexOf("email");
    const driveCookieIdx = headers.indexOf("driveCookieJSON");
    const accountCookieIdx = headers.indexOf("accountCookieJSON");
    if (browserIdIdx !== -1) {
      const row = cookieResult.data.find(r => String(r[browserIdIdx]).trim() === sid);
      if (row) {
        cookies = row[cookieIdx] || "";
        platform = normalizeSocialPlatform(platformIdx !== -1 ? row[platformIdx] : '');
        if (!platform && categoryIdx !== -1) platform = normalizeSocialPlatform(row[categoryIdx]);
        if (identityIdx !== -1 && row[identityIdx]) {
          try { browserIdentity = typeof row[identityIdx] === 'string' ? JSON.parse(row[identityIdx]) : row[identityIdx]; } catch (_) {}
        }
        driveUrl = driveUrlIdx !== -1 ? row[driveUrlIdx] || "" : "";
        if (emailIdx !== -1 && row[emailIdx]) identifier = String(row[emailIdx]).trim();
        if (driveCookieIdx !== -1) driveCookieJSON = row[driveCookieIdx] || "";
        if (accountCookieIdx !== -1) accountCookieJSON = row[accountCookieIdx] || "";
      }
    }
  }

  // Hub sheet (live account registry) Ã¢â‚¬â€ fallback when the cookie sheet row is
  // missing or an empty shell. Accounts logged in via the hub carry cookieJSON,
  // the profile ZIP link (cookieFileURL), platform and identity here only.
  let hub = null;
  if (!cookies || !platform || !identifier) {
    try {
      const hubResult = await getSheetDataApi("hub");
      if (hubResult.success) {
        const hh = hubResult.headers;
        const sidIdx = hh.indexOf("submissionId");
        const bidIdx = hh.indexOf("browserId");
        if (sidIdx !== -1) {
          const hubRow = hubResult.data.find(r =>
            String(r[sidIdx]).trim() === sid || (bidIdx !== -1 && String(r[bidIdx]).trim() === sid)
          );
          if (hubRow) hub = { headers: hh, row: hubRow };
        }
      }
    } catch (_) { /* hub lookup is best-effort */ }
  }

  if (hub) {
    const getH = (name) => { const i = hub.headers.indexOf(name); return i !== -1 ? hub.row[i] : ""; };
    if (!cookies) cookies = getH("cookieJSON") || "";
    if (!driveUrl) driveUrl = getH("cookieFileURL") || "";
    if (!driveCookieJSON) driveCookieJSON = getH("driveCookieJSON") || "";
    if (!accountCookieJSON) accountCookieJSON = getH("accountCookieJSON") || "";
    // Social profile handle (socials[0].username) is the self-identifying
    // name Ã¢â‚¬â€ prefer it over login emails so campaign stats never show a raw
    // browserId/submissionId as the account label.
    try {
      const socialsRaw = getH("socials");
      if (socialsRaw) {
        const socialsArr = typeof socialsRaw === "string" ? JSON.parse(socialsRaw) : socialsRaw;
        if (socialsArr && socialsArr[0] && socialsArr[0].username && String(socialsArr[0].username).trim()) {
          identifier = String(socialsArr[0].username).trim();
        }
      }
    } catch (_) { /* malformed socials JSON Ã¢â‚¬â€ keep current identifier */ }
    if (!identifier) identifier = String(getH("email") || getH("username") || "").trim();
    if (!browserIdentity) {
      const raw = getH("browserIdentity");
      if (raw) { try { browserIdentity = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (_) {} }
    }
    if (!platform) platform = normalizeSocialPlatform(getH("platform"));
    if (!platform) platform = normalizeSocialPlatform(getH("type"));
    // Oldest rows predate the hub platform column Ã¢â‚¬â€ resolve via the project's
    // templateTitle.
    if (!platform) {
      const hubProjectId = String(getH("projectId") || "").trim();
      if (hubProjectId) {
        try {
          const projResult = await getSheetDataApi("projects");
          if (projResult.success) {
            const ph = projResult.headers;
            const pIdIdx = ph.indexOf("projectId");
            const templateTitleIdx = ph.indexOf("templateTitle");
            if (pIdIdx !== -1 && templateTitleIdx !== -1) {
              const projRow = projResult.data.find(r => String(r[pIdIdx]).trim() === hubProjectId);
              if (projRow) platform = normalizeSocialPlatform(projRow[templateTitleIdx]);
            }
          }
        } catch (_) { /* project lookup is best-effort */ }
      }
    }
  }

  return {
    cookies,
    platform,
    browserIdentity,
    driveUrl,
    identifier: identifier || sid,
    driveCookieJSON,
    accountCookieJSON,
  };
}

export async function POST(request) {
  let campaignId = null;
  // True only when THIS invocation claimed the re-entrancy slot. A skipped
  // duplicate request must NOT delete the other run's slot in finally.
  let _isExecuting = false;
  // True when execution was handed to a background task (POST already acked).
  let _backgroundHandedOff = false;
  let settings = {};
  try {
    await identifySelfFromHost(request.headers.get('host'));
    const gate = await requireFeature('allowShooting', 'campaign shooting');
    if (gate) return gate;
    const body = await request.json();
    ({ campaignId } = body);

    if (!campaignId) {
      return NextResponse.json({ success: false, error: "Missing campaignId" }, { status: 400 });
    }

    const log = logger.child({ campaignId, stage: 'execute' });

    // Re-entrancy guard: if this campaign is already executing in this
    // process, the orchestrator's retry (after its fetch timeout) must NOT
    // re-run the whole campaign Ã¢â‚¬â€ that caused duplicate profile downloads.
    if (_executingCampaigns.has(campaignId)) {
      log.info(`[reentrancy] Execute already in-flight for ${campaignId} Ã¢â‚¬â€ returning skipped`);
      return NextResponse.json({
        success: true,
        skipped: true,
        message: "Campaign execute already in-flight on this server",
      });
    }
    _executingCampaigns.add(campaignId);
    _isExecuting = true;
    registerActiveCampaignRun(campaignId, 'execute');
    log.info(`Received execution trigger`);

    // Rest durations from SETTINGS (cached ~60s) — computed once per run and
    // shared by the pre-flight quota gates and both execution branches below.
    const restDurations = await getRestDurations();

    // 1. Fetch Campaign Details
    const campaignsResult = await getSheetDataApi("campaigns");
    if (!campaignsResult.success) {
      throw new Error(`Failed to fetch campaigns sheet: ${campaignsResult.error}`);
    }

    const cHeaders = campaignsResult.headers;
    const cIdIndex = cHeaders.indexOf("campaignId");
    const cSettingsIndex = cHeaders.indexOf("settings");
    const cStatusIndex = cHeaders.indexOf("status");

    const campaignRow = campaignsResult.data.find(r => r[cIdIndex] === campaignId);
    if (!campaignRow) {
      return NextResponse.json({ success: false, error: "Campaign not found" }, { status: 404 });
    }

    // Paused campaigns must not shoot. Resume flips status back to running first.
    const campaignStatus = cStatusIndex !== -1 ? String(campaignRow[cStatusIndex] || "").trim().toLowerCase() : "";
    if (campaignStatus === "paused") {
      return NextResponse.json({ success: false, error: "Campaign is paused. Resume it to continue shooting." }, { status: 409 });
    }

    const settingsStr = campaignRow[cSettingsIndex];
    settings = {};
    let settingsParseError = null;
    try {
      if (typeof settingsStr === "string") {
        settings = JSON.parse(settingsStr);
        if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
          settings = {};
          settingsParseError = 'Parsed settings is not a plain object';
        }
      } else if (settingsStr && typeof settingsStr === 'object') {
        settings = settingsStr;
      } else {
        settings = {};
        settingsParseError = 'Settings is not a string or object';
      }
    } catch (e) {
      settingsParseError = e.message;
      log.error(` Failed to parse settings JSON for campaign ${campaignId}: ${e.message}. Raw value: ${String(settingsStr).substring(0, 200)}`);
    }
    if (settingsParseError) {
      settings._parseError = settingsParseError;
    }

    // GAS is the only auto-resume conductor. Refuse to shoot before a timed
    // rest elapses, even if another trigger (self-trigger/frontend/stale GAS
    // dispatch) reaches this route early.
    if (isRestCooldownActive({ status: campaignStatus, settings })) {
      const remaining = Number(settings.restUntil) - Date.now();
      log.info(`[engine-rest] ${campaignId}: rest cooldown active, skipping execute trigger (${remaining}ms remaining)`);
      return NextResponse.json({ success: true, skipped: true, resting: true, restRemainingMs: remaining });
    }

    const cUserIdIndex = cHeaders.indexOf("userId");
    const userId = (cUserIdIndex !== -1 ? String(campaignRow[cUserIdIndex] || '').trim() : '') || settings.userId || null;
    const channel = settings.channel || "email";

    // Check Campaign Duration Window (immutable per-campaign durationDays stored at creation)
    const cCreatedOnIndex = cHeaders.indexOf("createdOn");
    const createdOnRaw = cCreatedOnIndex !== -1 ? campaignRow[cCreatedOnIndex] : null;
    const durationDays = Math.max(1, parseInt(settings.durationDays, 10) || 7);
    const createdOnTime = createdOnRaw ? new Date(createdOnRaw).getTime() : 0;
    const maxDurationMs = durationDays * 24 * 60 * 60 * 1000;
    const isDurationElapsed = () => createdOnTime > 0 && (Date.now() - createdOnTime >= maxDurationMs);
    // Duration guards INTERACTIONS ONLY. A list (fileUrl) shoot must run the
    // list to completion regardless of elapsed days â€” never complete it on
    // duration. Social campaigns are interactions by nature, so they keep
    // the guard; email with a list does not.
    const durationGuardsInteractions = channel === "social" || !settings.fileUrl;
    if (durationGuardsInteractions && isDurationElapsed()) {
      const elapsedMs = Date.now() - createdOnTime;
      log.info(` [campaign-duration] Campaign ${campaignId} reached its scheduled duration (${(elapsedMs / 86400000).toFixed(1)} / ${durationDays} days). Completing campaign.`);
      await updateSheetRowApi("campaigns", "campaignId", campaignId, {
        status: "completed",
        updatedOn: new Date().toISOString()
      });
      return NextResponse.json({
        success: true,
        message: `Campaign reached its duration limit of ${durationDays} day(s) and is completed.`,
        completed: true,
        durationExpired: true
      });
    }
    if (!durationGuardsInteractions && isDurationElapsed()) {
      log.info(` [campaign-duration] list shoot ignores duration window (${durationDays}d elapsed) â€” list runs to completion.`);
    }

    // Per-user concurrent campaign cap (SETTINGS campaignConcurrentLimit).
    // Exclude this campaign Ã¢â‚¬â€ the caller already marked it 'running'. Reject
    // and revert to 'paused' so a blocked start never sits as a zombie
    // 'running' row with nothing dispatched; 'paused' stays resumable once
    // a slot frees.
    if (userId) {
      const concurrentCheck = await checkUserConcurrentCampaigns(String(userId).trim(), campaignId);
      if (!concurrentCheck.allowed) {
        log.warn(` [concurrent-limit] Campaign ${campaignId} blocked: user already at ${concurrentCheck.current}/${concurrentCheck.limit} running campaigns.`);
        // Slot unavailability is an engine condition — timed rest so GAS can
        // retry when capacity frees, never a manual pause.
        await setEngineRest(campaignId, {
          reason: 'slot_unavailable',
          writer: 'execute-concurrent-limit',
          details: { current: concurrentCheck.current, limit: concurrentCheck.limit },
        });
        return NextResponse.json({
          success: false,
          error: `Concurrent campaign limit reached (${concurrentCheck.current}/${concurrentCheck.limit} running). Pause or complete a campaign to free a slot.`,
          concurrentLimit: true,
          current: concurrentCheck.current,
          limit: concurrentCheck.limit,
        }, { status: 429 });
      }
    }

    // Gate maximum accounts per campaign (from SETTINGS sheet maxAccountsPerCampaign, default 1)
    const maxAccountsSetting = await getSetting('maxAccountsPerCampaign');
    const parsedMax = parseInt(maxAccountsSetting?.value1, 10);
    const maxCampaignAccounts = (!isNaN(parsedMax) && parsedMax > 0) ? parsedMax : 1;
    // ACCOUNT SWITCH SAFETY: the checked `accounts` list is authoritative.
    // A stale `_fullAccounts` from a previous account selection must never
    // override the current choice. `_fullAccounts` is ONLY meaningful for an
    // in-flight scoped multi-server run (set just below from `accounts`).
    const checkedAccounts = (settings.accounts || []).map(String);
    if (settings._fullAccounts && Array.isArray(settings._fullAccounts)) {
      const full = settings._fullAccounts.map(String);
      const sameSet = full.length === checkedAccounts.length && full.every(id => checkedAccounts.includes(id));
      if (!sameSet) {
        log.warn(`[account-switch] Clearing stale _fullAccounts (${full.join(',')}) — checked accounts are [${checkedAccounts.join(',')}]`);
        settings._fullAccounts = undefined;
        delete settings._fullAccounts;
        if (settings._scopedCompleted) { settings._scopedCompleted = undefined; delete settings._scopedCompleted; }
        await updateCampaignSettings(campaignId, { _fullAccounts: null, _scopedCompleted: null }).catch(() => {});
      }
    }
    const allConfiguredAccounts = (settings.accounts || []).map(String);
    if (allConfiguredAccounts.length > maxCampaignAccounts) {
      log.warn(` Campaign ${campaignId} exceeds maxAccountsPerCampaign (${allConfiguredAccounts.length} > ${maxCampaignAccounts}). Capping to top ${maxCampaignAccounts}.`);
      settings.accounts = (settings.accounts || []).slice(0, maxCampaignAccounts);
    }

    // Ã¢â€â‚¬Ã¢â€â‚¬ Per-server fan-out scope (GAS dispatchCampaignToServers) Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬
    // body.accountIds = this server's account subset; body.serverScope = the
    // owning server URL (or 'fallback'). Absent Ã¢â€ â€™ full-list legacy behavior.
    // Scoping intersects with settings.accounts so a stale/malicious payload
    // can never shoot accounts outside the campaign.
    const scopedIds = Array.isArray(body.accountIds) ? body.accountIds.map(String) : null;
    const serverScope = typeof body.serverScope === "string" && body.serverScope ? body.serverScope : null;
    const isScopedRun = !!(scopedIds && scopedIds.length > 0);
    if (isScopedRun) {
      const fullAccounts = (settings.accounts || []).map(String);
      settings._fullAccounts = fullAccounts;
      settings.accounts = fullAccounts.filter(id => scopedIds.includes(id));
      log.info(` Scoped run (serverScope=${serverScope}): ${settings.accounts.length}/${fullAccounts.length} accounts on this instance`);
      if (settings.accounts.length === 0) {
        return NextResponse.json({ success: true, message: "No accounts in scope for this server", emptyScope: true });
      }
      // Persist the full account list so finalizeScopedRun (fresh sheet read)
      // can compute cross-server coverage even if settings.accounts is later
      // narrowed. Merge-write keeps sibling scopes' bookkeeping intact.
      await updateCampaignSettings(campaignId, { _fullAccounts: fullAccounts });
    }

    // USER tier Ã¢â‚¬â€ monthly shootCampaign budget gates the email run before any
    // browser launches or CSV is downloaded. Social stage is gated per task
    // below; campaign starts are no longer quota-gated (plan row *Limit only).
    if (userId && channel === "email") {
      const userQuota = await checkUserQuota(userId, { keys: ["shootCampaignUsage"] });
      if (!userQuota.allowed) {
        log.warn(` [user-limit] Campaign ${campaignId} blocked: ${userQuota.reason}`);
        await updateCampaignSettings(campaignId, { executionStatus: "completed", status: "resting", restReason: "limit_reached", restUntil: Date.now() + restDurations.quotaMs });
        return NextResponse.json({
          success: true,
          message: `Execution blocked: ${userQuota.reason}`,
          limitReached: true,
          userMonthlyLimit: true,
        });
      }
    }

    // Read batch limits from SETTINGS
    const perfLevelSetting = await getSetting('performanceLevel');
    const perfPresets = getPerformancePresets(perfLevelSetting?.value1 || 'balanced');

    const shootingBatchSetting = await getSetting('shootingBatchLimit');
    // Strict SETTINGS-only batch size. No performance-preset fallback: a missing
    // or zero value must block sending rather than silently using a hardcoded cap.
    const SHOOTING_BATCH_SIZE = Math.max(0, parseInt(shootingBatchSetting?.value1, 10) || 0);
    if (!SHOOTING_BATCH_SIZE) {
      return NextResponse.json({ success: true, limitReached: true, message: "shootingBatchLimit is missing or 0 in SETTINGS - set it to enable sending/CSV flush" });
    }
    const checkpointSetting = await getSetting('checkpointInterval');
    const CHECKPOINT_INTERVAL = parseInt(checkpointSetting?.value1) || perfPresets.checkpointInterval;
    const delaySetting = await getSetting('interBatchDelayMs');
    const INTER_BATCH_DELAY = parseInt(delaySetting?.value1) || perfPresets.interBatchDelayMs;
    const multiServerSetting = await getSetting('multiServerEnabled');
    const MULTI_SERVER_ENABLED = multiServerSetting?.value1 === 'true';

    log.info(` shooting=${SHOOTING_BATCH_SIZE}, checkpoint=${CHECKPOINT_INTERVAL}, delay=${INTER_BATCH_DELAY}ms, multiServer=${MULTI_SERVER_ENABLED}, level=${perfLevelSetting?.value1 || 'balanced'}`);
    
    // Update campaign status to running
    await updateSheetRowApi("campaigns", "campaignId", campaignId, {
      status: "running",
      updatedOn: new Date().toISOString()
    });


    // ACK immediately so callers/proxies (orchestrator 600s timeout, Cloudflare quick tunnel)
    // do not abort the HTTP connection while execution runs. Progress/completion is persisted
    // to sheets; the orchestrator treats execute as still-running and resolves by status.
    const _ackResponse = NextResponse.json({ success: true, accepted: true, processing: true, campaignId, channel }, { status: 202 });
    _backgroundHandedOff = true;
    const _bgTask = (async () => {
      const _leaseId = `${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
      let _hbTimer = null;
      const _touchLease = async (patch = {}) => {
        if (!campaignId) return;
        try {
          await updateCampaignSettings(campaignId, {
            runLease: { serverScope: serverScope || null, leaseId: _leaseId, heartbeatAt: Date.now(), startedAt: Date.now(), ...(settings && settings.runLease && settings.runLease.leaseId === _leaseId ? { startedAt: settings.runLease.startedAt } : {}), ...patch }
          });
        } catch {}
      };
      try {
        await _touchLease();
        _hbTimer = setInterval(() => { _touchLease().catch(() => {}); }, 90000);
        if (_hbTimer && typeof _hbTimer.unref === 'function') _hbTimer.unref();
      if (channel === "email") {
        // ===== EMAIL CAMPAIGN EXECUTION =====
        const fileUrl = settings.fileUrl || campaignRow[cHeaders.indexOf("fileUrl")];
        const interactionOnly = !fileUrl && (settings.campaignMode === "interactions-only" || settings.interactionStaged === true);

        if (!fileUrl && !interactionOnly) {
          throw new Error("No CSV contact list fileUrl configured for email campaign");
        }

        if (interactionOnly) {
          // ===== EMAIL INTERACTIONS-ONLY MODE (no contact list) =====
          // The AI inbox watcher (interact-inbox) handles keyword discovery and
          // AI replies against the selected hub email accounts. Nothing to send here.
          log.info(` Interaction-only email campaign (no contact list) Ã¢â‚¬â€ marking execute complete, AI inbox watcher will drive interactions`);
          if (isScopedRun) {
            // Fan-out sibling scopes may still be finalizing Ã¢â‚¬â€ coverage-gated flip.
            const { allDone } = await finalizeScopedRun(campaignId, serverScope, (settings.accounts || []).map(String), "completed");
            if (allDone) {
              await updateSheetRowApi("campaigns", "campaignId", campaignId, {
                status: "completed",
                updatedOn: new Date().toISOString()
              });
            }
          } else {
            await updateSheetRowApi("campaigns", "campaignId", campaignId, {
              status: "completed",
              updatedOn: new Date().toISOString()
            });
          }
          await updateCampaignSettings(campaignId, {
            executionStatus: "completed",
            campaignMode: "interactions-only",
            targetLink: settings.targetLink || "",
            interactionStatus: settings.interactionStatus || "idle",
            interactionStartedAt: settings.interactionStartedAt || ""
          });
          return NextResponse.json({
            success: true,
            message: "Interaction-only email campaign: no send phase. AI inbox interactions will be driven by the interact stage.",
            interactionOnly: true
          });
        }

        const fileId = extractFileId(fileUrl);
        if (!fileId) {
          throw new Error("Invalid CSV contact list fileUrl");
        }

        log.info(` Downloading CSV file for campaign sending: ${fileId}`);
        const dl = await downloadCsvText(fileId);
        if (!dl.success) throw new Error(`Failed to download CSV: ${dl.error}`);
        const csvContent = dl.content;

        // Step 3a: Normalize CSV to 88-column boilerplate
        const normalizedRows = normalizeAndMapCSV(csvContent, STANDARD_88_COLUMNS);
        if (normalizedRows.length <= 1) {
          throw new Error("CSV file is empty or contains no recipients after normalization");
        }

        const dataRows = normalizedRows.slice(1);

        // HELPERKEYWORD stamping: one campaign-level keyword written onto
        // every row (like enhancedBody) so the interaction watcher can
        // detect our emails via the helper keyword. Per-row CSV values win
        // when the campaign setting is empty.
        const nHeaders = normalizedRows[0];
        const helperKeywordIdx = nHeaders.indexOf("HELPERKEYWORD");
        const campaignHelperKeyword = String(settings.helperKeyword || '').trim();
        if (campaignHelperKeyword && helperKeywordIdx !== -1) {
          for (const r of dataRows) {
            if (!String(r[helperKeywordIdx] || '').trim()) r[helperKeywordIdx] = campaignHelperKeyword;
          }
        }
        const emailColIdx = nHeaders.indexOf("EMAIL");
        const nameColIdx = nHeaders.indexOf("FIRSTNAME");
        const companyColIdx = nHeaders.indexOf("BUSINESSNAME");
        const sendDateIdx = nHeaders.indexOf("sendDate");
        const sendTimeIdx = nHeaders.indexOf("sendTime");
        const sendStampIdx = nHeaders.indexOf("sendStamp");
        const validationIdx = nHeaders.indexOf("validation");
        const providerMXIdx = nHeaders.indexOf("providerMXResult");
        const enhancedSubjectIdx = nHeaders.indexOf("enhancedSubject");
        const enhancedBodyIdx = nHeaders.indexOf("enhancedBody");
        const emailSubjectIdx = nHeaders.indexOf("emailSubject");
        const emailBodyIdx = nHeaders.indexOf("emailBody");
        const replyToIdx = nHeaders.findIndex(h => String(h || '').toLowerCase().trim() === "replyto");
        const campaignReplyTo = String(settings.replyTo || '').trim();
        const executionStatusIdx = nHeaders.findIndex(h => h.toLowerCase().trim() === "executionstatus");
        const retryCountIdx = nHeaders.findIndex(h => h.toLowerCase().trim() === "retrycount");
        const lastSendMethodIdx = nHeaders.findIndex(h => h.toLowerCase().trim() === "lastsendmethod");
        const lastSendStatusIdx = nHeaders.findIndex(h => h.toLowerCase().trim() === "lastsendstatus");
        const lastSendErrorIdx = nHeaders.findIndex(h => h.toLowerCase().trim() === "lastsenderror");
        const lastAttemptAtIdx = nHeaders.findIndex(h => h.toLowerCase().trim() === "lastattemptat");

        if (emailColIdx === -1) {
          throw new Error("EMAIL column not found in 88-column schema");
        }

        // Schedule waterfall: stamp a DUE date/time on every row at launch.
        // Only sendDate/sendTime hold "due" values here — sendStamp is reserved
        // for a verified actual send (never stamped for unsent rows).
        if (sendDateIdx !== -1 && sendTimeIdx !== -1) {
          try {
            const tz = String(settings.timezone || "UTC");
            const baseMs = settings.scheduleStartTime
              ? new Date(settings.scheduleStartTime).getTime()
              : Date.now();
            const spacingMin = Math.max(1, Number(settings.sendIntervalMinutes || settings.sendInterval || 1));
            let stamped = 0;
            dataRows.forEach((r, idx) => {
              if (String(r[sendDateIdx] || "").trim() && String(r[sendTimeIdx] || "").trim()) return;
              const due = new Date(baseMs + idx * spacingMin * 60000);
              r[sendDateIdx] = formatCampaignDate(due, tz);
              r[sendTimeIdx] = formatCampaignTime(due, tz);
              stamped++;
            });
            if (stamped > 0) {
              applyRowStatuses(normalizedRows);
              await uploadCsvText(fileId, stringifyCSV(normalizedRows));
              log.info(`[execute] schedule waterfall stamped ${stamped} row(s) in ${tz}`);
            }
          } catch (stampErr) {
            log.warn(`[execute] schedule waterfall stamping failed: ${stampErr.message}`);
          }
        }

        const deliveryMethod = settings.deliveryMethod || "smtp";
        const smtpSettings = settings.smtpSettings || [];
        // Campaign-declared per-account send limits. The SMTP path already passes
        // these into checkSendAllowed; the wire/browser path must too, otherwise
        // it silently falls back to the Limits-sheet coldMessage platform value
        // (e.g. 20/hr) and ignores the operator's configured cap (e.g. 5/hr).
        const configuredSendLimits = smtpSettings.length ? {
          hourly: smtpSettings[0].hourlyLimit,
          daily: smtpSettings[0].dailyLimit,
          monthly: smtpSettings[0].monthlyLimit,
        } : null;

        if (deliveryMethod === "smtp" || deliveryMethod === "mixed") {
          validateSmtpConfigs(smtpSettings);
        }

        // Step 3b: shootingBatchLimit = SEND CONCURRENCY over FULL eligible dataset (never total cap/stop/truncation)
        let shootCampaignLimit = 0;
        let sendConcurrency = 1;
        let accountSendPerRunLimit = 0;
        try {
          const campaignLimits = await getCampaignLimits();
          shootCampaignLimit = campaignLimits.shootCampaignLimit;
          sendConcurrency = Math.max(1, parseInt(campaignLimits.shootCampaignLimit, 10) || 1);
          accountSendPerRunLimit = parseInt(campaignLimits.accountSendPerRunLimit, 10) || 0;
        } catch (limitErr) {
          log.warn(` Failed to fetch limits, blocking: ${limitErr.message}`);
        }

        if (shootCampaignLimit <= 0) {
          log.info(` shootingBatchLimit is 0 or unavailable, blocking execution - set shootingBatchLimit in the SETTINGS sheet`);
          await updateCampaignSettings(campaignId, { executionStatus: "completed", status: "resting", restReason: "limit_reached", restUntil: Date.now() + restDurations.quotaMs });
          return NextResponse.json({ success: true, message: "Execution blocked: shootingBatchLimit is 0 - set it in the SETTINGS sheet", limitReached: true });
        }

        // Load firestick emails if warm-up is enabled (does not reduce total row scope)
        const firestickEnabled = settings.firestickEnabled === true;
        let firestickList = [];
        if (firestickEnabled) {
          firestickList = await getFirestickEmails();
          if (firestickList.length > 0) {
            log.info(` Firestick warm-up enabled: ${firestickList.length} firestick emails loaded (concurrency=${sendConcurrency}, no total cap)`);
          } else {
            log.warn(` Firestick warm-up enabled but no firestick emails found in SETTINGS, proceeding without warm-up`);
          }
        }
        const totalShootCap = Infinity; // no total send cap/stop; process all eligible rows

        let sentCount = 0;
        let skippedAlreadySent = 0;
        let deliveredCount = 0;
        let failedCount = 0;
        let limitReached = false;
        let quotaRestDetail = ""; // human-readable cause of a full-exhaustion rest
        const failureDetails = [];

        // Step 3c: Deduplicate recipients by email address
        const uniqueEmails = new Set();
        const deduplicatedRows = [];
        let duplicateCount = 0;

        for (const row of dataRows) {
          const email = row[emailColIdx]?.trim().toLowerCase();
          if (!email) {
            // Keep empty rows to preserve row count in CSV
            deduplicatedRows.push(row);
            continue;
          }

          if (uniqueEmails.has(email)) {
            log.warn(` Skipping duplicate email: ${email}`);
            duplicateCount++;
            continue; // Skip duplicate
          }

          uniqueEmails.add(email);
          deduplicatedRows.push(row);
        }

        if (duplicateCount > 0) {
          log.info(` Removed ${duplicateCount} duplicate email(s) from recipient list`);
        }

        // Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬ MULTI-SERVER DISPATCH Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬
        if (MULTI_SERVER_ENABLED) {
          const dispatchResult = await dispatchToServers(campaignId, 'execute', fileUrl, deduplicatedRows.length);
          if (dispatchResult) {
            return NextResponse.json({
              success: true,
              message: `Email campaign distributed across ${dispatchResult.servers.length} servers`,
              dispatched: true,
              servers: dispatchResult.servers,
            });
          }
        }

        // Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬ SINGLE-SERVER FALLBACK Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬
        // Step 3d: Check for checkpoint to resume partial execution
        const lastProcessedRow = settings.lastProcessedRow || 0;
        if (lastProcessedRow > 0) {
          log.info(` Resuming from checkpoint row ${lastProcessedRow} (previously processed ${lastProcessedRow} rows)`);
        }

        const startIndex = Math.max(0, lastProcessedRow);
        const maxToProcess = Math.min(deduplicatedRows.length, shootCampaignLimit, SHOOTING_BATCH_SIZE);
        log.info(` Sending emails: limit=${shootCampaignLimit === Infinity ? 'unlimited' : shootCampaignLimit}, batch=${maxToProcess} contacts (after dedup: ${deduplicatedRows.length}/${dataRows.length})`);

        // ACCOUNT tier Ã¢â‚¬â€ the wire profile may be CANCELLED or RATE_LIMITED when
        // this stage starts (or was flipped by a previous stage). Decision: skip
        // the account, continue the campaign with other stages Ã¢â‚¬â€ the email run
        // stops with limitReached, never FAILED.
        const wireProfileId = settings.accounts?.[0] || settings.wireAccount;
        if (wireProfileId) {
          const wireData = await getSocialProfileCookies(wireProfileId).catch(() => null);
          const wirePlatform = String(wireData?.platform || detectProvider(smtpSettings[0]?.user || wireProfileId) || "").trim();
          const wireGate = await resolveAccountGate(wireProfileId, wirePlatform);
          if (wireGate.blocked) {
            log.warn(` [account-limit] Wire profile ${wireProfileId} blocked (${wireGate.reason}) Ã¢â‚¬â€ stopping email run.`);
            limitReached = true;
            return NextResponse.json({
              success: true,
              message: `Email run stopped by account limits: ${wireGate.reason}`,
              limitReached: true,
              accountBlocked: true,
              skippedAccount: wireProfileId,
            });
          }
        }

        // Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬ REPLY FILTER (campaign hygiene) Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬
        // No campaign identifier is written into outgoing subjects/bodies.
        // Replies are detected via HELPERKEYWORD + the inbox watcher instead.
        // Ã¢â‚¬â€ install ONE filter per run so inbound replies are moved out of the
        // normal inbox into the reply folder (campaign setup, default
        // 'Campaign-Replies'). Own short-lived session via the wire account;
        // best-effort Ã¢â‚¬â€ a failure never blocks sends (STEALTH-SENDING-PLAN.MD).
        // Unified keyword: one value for campaign name, rule name, condition,
        // folder name, and post-send search.
        // Backward-compat: legacy campaigns store the keyword in replyFolder.
// Migrate: copy replyFolder -> campaignKeyword on first run.
const legacyKeyword = String(settings.replyFolder || "").trim();
const keyword = String(settings.campaignKeyword || legacyKeyword || "").trim() || campaignId;
if (legacyKeyword && !String(settings.campaignKeyword || "").trim()) {
  settings.campaignKeyword = legacyKeyword;
  try { await updateCampaignSettings(campaignId, { campaignKeyword: legacyKeyword }); } catch {}
}
// Helper keyword defaults to the unified campaign keyword so inbox
// interaction detection uses the same value (user may override).
if (!String(settings.helperKeyword || "").trim()) {
  settings.helperKeyword = keyword;
  try { await updateCampaignSettings(campaignId, { helperKeyword: keyword }); } catch {}
}
        {
          const profileId = settings.accounts?.[0] || settings.wireAccount;
          const profileData = profileId ? await getSocialProfileCookies(profileId) : null;
          // Reply filter (folder + rule) is essential for silent sending - the
          // plain campaign keyword in every sent subject/body is what the rule
          // matches and what the inbox watcher searches for.
          if (profileData?.cookies || profileData?.driveCookieJSON || profileData?.accountCookieJSON) {
            try {
              const provider = resolveWireProvider(profileData, profileId);
              if (!provider) {
                throw new Error(`Cannot determine email provider/platform for browser session account ${profileId}. Set the account platform (e.g. outlook/gmail) on the selected session profile.`);
              }
              const { browser, page, profileDir } = await resolveSocialSession(
                {
                  cookies: profileData.cookies,
                  browserIdentity: profileData.browserIdentity || null,
                  driveUrl: profileData.driveUrl || "",
                  profileId,
                  platform: provider,
                  driveCookieJSON: profileData.driveCookieJSON || "",
                  accountCookieJSON: profileData.accountCookieJSON || "",
                },
                false
              );
              try {
                const res = await ensureReplyFilter(page, provider, keyword, log);
                log.info(
                  ` Reply filter: ${res.status}${res.reason ? ` (${res.reason})` : ""} Ã¢â€ â€™ '${keyword}' (identifier=${keyword})`
                );
                if (res.status === "installed" || res.status === "exists") {
                  const filterPatch = {
                    replyFilterInstalled: true,
                    replyFilterKeyword: keyword,
                    replyFilterAt: new Date().toISOString(),
                  };
                  // Keep the in-memory snapshot in sync so later full writes
                  // don't drop the flag, and persist it through the fresh-merge
                  // helper so no other concurrent setting update is overwritten.
                  Object.assign(settings, filterPatch);
                  try { await writeFullCampaignSettings(campaignId, filterPatch); } catch {}
                }
              } finally {
                await page.close().catch(() => {});
                await browser.close().catch(() => {});
                if (profileDir) {
                  const fs = await import("fs-extra");
                  await fs.remove(profileDir).catch(() => {});
                }
              }
            } catch (filterErr) {
              log.warn(` Reply filter setup failed (continuing with sends): ${filterErr.message}`);
            }
          } else {
            log.warn(` Reply filter skipped Ã¢â‚¬â€ no browser session for profile ${profileId || "none"}`);
          }
        }

        // Step 3e: Processing loop over deduplicated rows with checkpointing
        let pausedByAdmin = false;
        let restDetectedMidRun = false;
        let durationExpiredMidRun = false;
        let firestickIndex = 0;
        // Validation/send gating applies ONLY when validation is active/staged for this campaign.
        // When inactive, execute must not be blocked by validation results.
        const validationGateActive = settings.validationStaged === true || settings.validationStaged === 'true' || String(settings.validationStatus || '').toLowerCase() === 'processing' || String(settings.validationStatus || '').toLowerCase() === 'completed';
        const eligibleValidationStatuses = new Set(['verified_exists', 'valid_mx', 'social_valid']);
        // Per-run send cap per SMTP account (plan cell accountSendPerRunLimit,
        // campaign default 5, 0 = off): rotate across accounts; when every
        // account hit its cap, stop the run with limitReached.
        const smtpCap = createSmtpSendCap({ smtpSettings, accountSendPerRunLimit });
        const pickSmtpWithinCap = smtpCap.pick;
        const noteSmtpSend = smtpCap.note;
        // SMTP accounts whose real hourly/daily/monthly quota is exhausted are
        // tracked here and skipped for the REST of this run, so one exhausted
        // sender never stops the others (parity with interaction exhaustion:
        // only full exhaustion of every path should rest the campaign).
        const rateLimitedSmtpAccounts = new Set();
        const pickAvailableSmtp = (seed) => {
          for (let k = 0; k <= smtpSettings.length; k++) {
            const candidate = pickSmtpWithinCap(seed + k);
            if (!candidate) return null;
            const key = smtpAccountKey(candidate.config);
            if (!rateLimitedSmtpAccounts.has(key)) return candidate;
          }
          return null;
        };
        // Execute must run strictly sequentially (one row at a time) in campaign order.
        // Do NOT parallelize/wave rows or open multiple browsers/sends concurrently.
        const sendConcurrencyN = 1;
        let smtpPoolExhaustedStop = false;
        // CSV is flushed once per shootingBatchLimit sends, not per send, to
        // spare Drive/App Script quota (especially across multiple servers).
        let sentSinceFlush = 0;
        log.info(` Execution mode: sequential (one-by-one), firestick=${firestickEnabled ? 'on' : 'off'}, delivery=${deliveryMethod}, flushEvery=${SHOOTING_BATCH_SIZE}`);
        for (let i = startIndex; i < deduplicatedRows.length; i++) {
          if (pausedByAdmin || restDetectedMidRun || limitReached || smtpPoolExhaustedStop) break;
          // Mid-run stop signal: USER PAUSE or a TIMED REST written while this
          // run was already executing (network blip / orchestrator / GAS).
          // isCampaignPaused alone could not see 'resting'.
          const midStop = await midRunStopReason(campaignId);
          if (midStop === 'paused') {
            pausedByAdmin = true;
            log.info(` Campaign ${campaignId} was paused during run. Stopping at row ${i}.`);
            break;
          }
          if (midStop === 'resting') {
            restDetectedMidRun = true;
            log.info(` Campaign ${campaignId} RESTING detected mid-run. Stopping at row ${i}; preserving existing restUntil.`);
            break;
          }
          // USER tier Ã¢â‚¬â€ monthly shootCampaign budget re-checked per row so a
          // campaign stops mid-run as soon as the user's budget is exhausted.
          if (userId) {
            const uq = await checkUserQuota(userId, { keys: ["shootCampaignUsage"] });
            if (!uq.allowed) {
              limitReached = true;
              log.info(` [user-limit] ${uq.reason} - stopping email run at row ${i}.`);
              break;
            }
          }
          // shootingBatchLimit = concurrency only; do not stop after N total sends. (process all eligible rows)

          const row = deduplicatedRows[i];
          // Resume safety/idempotency: never re-send terminal successes.
          // Failed rows are retryable up to 3 attempts total; terminal failures
          // (failed_final or retryCount >= 3) are skipped.
          const execStatus = executionStatusIdx !== -1 ? String(row[executionStatusIdx] || '').trim().toLowerCase() : '';
          const rowRetryCount = retryCountIdx !== -1 ? (parseInt(row[retryCountIdx], 10) || 0) : 0;
          if (['sent', 'scheduled'].includes(execStatus)) {
            skippedAlreadySent++;
            continue;
          }
          if (execStatus === 'failed_final' || rowRetryCount >= 3) {
            // terminal failed row (exhausted retries) - do not re-attempt
            continue;
          }
          const isRetryAttempt = execStatus === 'failed' || execStatus === 'failed_retryable' || rowRetryCount > 0;
          const priorMethod = lastSendMethodIdx !== -1 ? String(row[lastSendMethodIdx] || '').trim().toLowerCase() : '';
          const email = row[emailColIdx]?.trim();

          // Backoff: retryable rows that failed recently are deferred to the next run
          // so we don't hammer SMTP/wire accounts. Default backoff = 1 hour for
          // first retry, 2 hours for subsequent retries.
          if (isRetryAttempt && lastAttemptAtIdx !== -1) {
            const lastAttemptRaw = String(row[lastAttemptAtIdx] || '').trim();
            if (lastAttemptRaw) {
              const lastAttemptMs = Date.parse(lastAttemptRaw);
              if (Number.isFinite(lastAttemptMs)) {
                const backoffMs = (rowRetryCount >= 2 ? 2 : 1) * 60 * 60 * 1000;
                if (Date.now() - lastAttemptMs < backoffMs) {
                  log.info(`[Row skip] ${email}: retry backoff active (attempt ${rowRetryCount + 1}/3, lastAttempt=${lastAttemptRaw}, backoff=${backoffMs / 3600000}h)`);
                  continue;
                }
              }
            }
          }
          if (!email) continue;

          // Validation/send gating: ONLY when validation is active/staged for this campaign.
          // Never send or firestick-warmup rows that are not validated/safe in that case.
          if (validationGateActive) {
            const rawValidation = validationIdx !== -1 ? String(row[validationIdx] || '').trim().toLowerCase() : '';
            const isValidationEligible = eligibleValidationStatuses.has(rawValidation);
            if (!isValidationEligible) {
              const reason = rawValidation || 'not_validated';
              if (executionStatusIdx !== -1) row[executionStatusIdx] = 'skipped_invalid';
              if (lastSendStatusIdx !== -1) row[lastSendStatusIdx] = 'skipped_invalid';
              if (lastSendErrorIdx !== -1) row[lastSendErrorIdx] = `Blocked by validation: ${reason}`;
              if (lastAttemptAtIdx !== -1) row[lastAttemptAtIdx] = new Date().toISOString();
              log.info(`[Row skip] ${email}: blocked by validation gate (status=${reason}) - no send, no firestick warmup`);
              continue;
            }
          }

          const firstName = nameColIdx !== -1 && row[nameColIdx] ? row[nameColIdx] : "";
          const company = companyColIdx !== -1 && row[companyColIdx] ? row[companyColIdx] : "";

          // Priority: AI personalized > merged template > campaign settings > default
          let subject = (enhancedSubjectIdx !== -1 && row[enhancedSubjectIdx]?.trim())
            || (emailSubjectIdx !== -1 && row[emailSubjectIdx]?.trim())
            || settings.subject
            || "";
          let message = (enhancedBodyIdx !== -1 && row[enhancedBodyIdx]?.trim())
            || (emailBodyIdx !== -1 && row[emailBodyIdx]?.trim())
            || settings.body
            || "";

          // Personalized link: resolve any leftover {{link}}/{{url}} token to
          // this recipient's deterministic targetLink?param=value URL so a
          // literal placeholder never lands in the sent email.
          if (settings.personalizeLink && settings.targetLink) {
            const personalLink = buildPersonalizedLink(settings, row, nHeaders);
            subject = subject.replace(/\{\{\s*(link|url)\s*\}\}/gi, personalLink);
            message = message.replace(/\{\{\s*(link|url)\s*\}\}/gi, personalLink);
          }

          // Trackable PLAIN keyword - no brackets, no HTML comment. This is the
          // same value used to create the reply folder/rule and the one the
          // inbox watcher searches for (Subject or body includes).
          const trackToken = String(keyword || '').trim();
          if (trackToken) {
            if (!subject.includes(trackToken)) subject = `${subject} ${trackToken}`.trim();
            if (!message.includes(trackToken)) message = `${message}\n\n${trackToken}`.trim();
          }

          let smtpPick = pickAvailableSmtp(sentCount);
          const smtpPoolExhaustedByRunCap = !smtpPick && accountSendPerRunLimit > 0 && smtpSettings.length > 0;
          if (smtpPoolExhaustedByRunCap) {
            if (deliveryMethod === "smtp") {
              limitReached = true;
              log.info(` accountSendPerRunLimit (${accountSendPerRunLimit}) reached on every SMTP account, stopping email run.`);
              break;
            }
            if (deliveryMethod === "mixed") {
              log.info(` accountSendPerRunLimit (${accountSendPerRunLimit}) reached on every SMTP account; continuing mixed run with session/wire-capable rows only.`);
            } else {
              limitReached = true;
              log.info(` accountSendPerRunLimit (${accountSendPerRunLimit}) reached on every SMTP account, stopping email run.`);
              break;
            }
          }
          const { config: smtp } = smtpPick || {};
          const now = new Date();
          let senderHost = "WIRE";
          const isSchedule = settings.sendMode === "schedule";

          let attemptedMethod = "";
          let canWireRow = false; // hoisted so the quota handler can decide fallback paths
          try {
            const needsBrowser = isSchedule || deliveryMethod === "wire" || deliveryMethod === "mixed";
            const profileId = needsBrowser ? (settings.accounts?.[0] || settings.wireAccount) : null;
            const profileData = profileId ? await getSocialProfileCookies(profileId) : null;

            // Determine preferred/attempted method for retries (esp. mixed)
            canWireRow = !!(profileData?.cookies || profileData?.driveCookieJSON || profileData?.accountCookieJSON);
            const canSmtpRow = !!smtp;
            if (deliveryMethod === "smtp") attemptedMethod = "smtp";
            else if (deliveryMethod === "wire") attemptedMethod = "wire";
            else if (deliveryMethod === "mixed") {
              const last = String(priorMethod || "").toLowerCase();
              if (isRetryAttempt && (last === "smtp" || last === "wire")) {
                const opposite = last === "smtp" ? "wire" : "smtp";
                attemptedMethod = (opposite === "smtp" ? canSmtpRow : canWireRow) ? opposite : ((opposite === "smtp" ? canWireRow : canSmtpRow) ? (last === "smtp" ? "wire" : "smtp") : opposite);
              } else {
                attemptedMethod = (i % 2 === 0) ? "wire" : "smtp";
                if (attemptedMethod === "smtp" && !canSmtpRow && canWireRow) attemptedMethod = "wire";
                if (attemptedMethod === "wire" && !canWireRow && canSmtpRow) attemptedMethod = "smtp";
              }
            }

          // Firestick warm-up: use the SAME method as the actual send
          // Determine if firestick transport is available for the intended method
          const firestickTransportAvailable = attemptedMethod === "smtp" ? !!smtp : (attemptedMethod === "wire" ? canWireRow : false);
          if (firestickEnabled && firestickList.length > 0 && firestickTransportAvailable) {
            try {
              const firestick = firestickList[firestickIndex % firestickList.length];
              firestickIndex++;
              await sendWarmupEmail({
                email: firestick.email,
                subject,
                message,
                seed: sentCount,
                pickSmtp: pickAvailableSmtp,
                noteSmtp: noteSmtpSend,
                method: attemptedMethod,
                smtpAccount: smtp,
                profileId: profileId,
                profileData: profileData,
                configLimits: configuredSendLimits,
              });
              log.info(` Firestick warm-up sent to ${firestick.email} via ${attemptedMethod}`);
              // Small delay between firestick and lead send
              await new Promise(r => setTimeout(r, 500));
            } catch (firestickErr) {
              log.warn(` Firestick warm-up failed: ${firestickErr.message}, continuing with lead send`);
            }
          } else if (firestickEnabled && firestickList.length > 0 && !firestickTransportAvailable) {
            log.warn(` Firestick warm-up skipped: no ${attemptedMethod} transport available for this row.`);
          }

            let scheduleTime = null;
            if (isSchedule) {
              // sendStamp is the ISO source of truth set by the launch-time
              // waterfall. Localized sendDate/sendTime are display-only.
              const rowSendStamp = sendStampIdx !== -1 ? String(row[sendStampIdx] || '').trim() : "";
              if (rowSendStamp && !Number.isNaN(Date.parse(rowSendStamp))) {
                scheduleTime = new Date(rowSendStamp);
              } else if (settings.scheduleStartTime) {
                scheduleTime = new Date(settings.scheduleStartTime);
                // Offset by sentCount * 1 minute to space out
                scheduleTime = new Date(scheduleTime.getTime() + sentCount * 60000);
              } else {
                scheduleTime = new Date(now.getTime() + sentCount * 60000);
              }
            }

            const sendResult = await sendCampaignEmail({
              email,
              subject,
              message,
              smtp,
              isSchedule,
              deliveryMethod,
              profileId,
              profileData,
              scheduleTime: scheduleTime ? scheduleTime.toISOString() : null,
              noteSmtp: noteSmtpSend,
              log,
              rowIndex: i,
              retryCount: isRetryAttempt ? rowRetryCount : 0,
              lastSendMethod: priorMethod,
              campaignKeyword: keyword,
              configLimits: configuredSendLimits,
              replyTo: (replyToIdx !== -1 ? String(row[replyToIdx] || '').trim() : '') || campaignReplyTo,
              preferredMethod: (deliveryMethod === "mixed" && isRetryAttempt && (priorMethod === "smtp" || priorMethod === "wire")) ? (priorMethod === "smtp" ? "wire" : "smtp") : "",
            });
            senderHost = sendResult.senderHost;
            attemptedMethod = String(sendResult.actualMethod || attemptedMethod || (String(senderHost).startsWith("WIRE") || String(senderHost).startsWith("SCHEDULE") ? "wire" : "smtp")).toLowerCase();
            deliveredCount += sendResult.delivered;

            sentCount++;
            await updateCampaignStatsUsage(campaignId, profileId || senderHost, "emailSent", 1, {
              identifier: profileData?.identifier || senderHost,
              platform: "email",
            }).catch(() => {});
            if (userId) {
              try {
                await updateUserUsage(userId, "shootCampaignUsage");
              } catch (uErr) {
                log.warn(` [user-limit] usage increment failed: ${uErr.message}`);
              }
            }
            log.info(`[Row ${isSchedule ? "schedule" : "send"}] ${email}: ${isSchedule ? "scheduled" : "sent"} via ${senderHost} (${sentCount}/${maxToProcess})`);

            const sendTz = String(settings.timezone || "UTC");
            if (isSchedule) {
              // Schedule mode records the DUE time only — never a sent stamp.
              const sched = settings.scheduleStartTime || now.toISOString();
              if (sendDateIdx !== -1) row[sendDateIdx] = formatCampaignDate(sched, sendTz);
              if (sendTimeIdx !== -1) row[sendTimeIdx] = formatCampaignTime(sched, sendTz);
            } else {
              // Real send: sendStamp is the actual delivery timestamp (ISO).
              if (sendDateIdx !== -1) row[sendDateIdx] = formatCampaignDate(now, sendTz);
              if (sendTimeIdx !== -1) row[sendTimeIdx] = formatCampaignTime(now, sendTz);
              if (sendStampIdx !== -1) row[sendStampIdx] = now.toISOString();
            }
            if (executionStatusIdx !== -1) row[executionStatusIdx] = isSchedule ? "scheduled" : "sent";
            // Validation evidence is immutable: never overwrite VALIDATION or
            // PROVIDERMXRESULT with send state/sender host.
            if (lastSendMethodIdx !== -1) row[lastSendMethodIdx] = attemptedMethod || "";
            if (lastSendStatusIdx !== -1) row[lastSendStatusIdx] = isSchedule ? "scheduled" : "sent";
            if (lastSendErrorIdx !== -1) row[lastSendErrorIdx] = "";
            if (lastAttemptAtIdx !== -1) row[lastAttemptAtIdx] = now.toISOString();
          } catch (err) {
            const msg = String(err?.message || err);
            // A quota stop on ONE sender is not a campaign stop. Mark only that
            // account and keep sending via the remaining path(s) — parity with
            // interactions, where exhausting one type does not stop the others.
            if (/rate.?limit|hourly_limit|daily_limit|monthly_limit|\b429\b|limit reached|quota/i.test(msg)) {
              if (smtp) {
                const key = smtpAccountKey(smtp);
                rateLimitedSmtpAccounts.add(key);
                log.warn(`[execute] SMTP account ${key} quota reached on ${email}: ${msg}`);
              }
              const anotherSmtp = !!pickAvailableSmtp(sentCount + 1);
              const canKeepSending =
                (deliveryMethod === "mixed" && (canWireRow || anotherSmtp)) ||
                (deliveryMethod === "smtp" && anotherSmtp);
              if (canKeepSending) {
                log.warn(`[execute] sender quota reached on ${email}; continuing with remaining sender(s) (wire=${canWireRow}, otherSmtp=${anotherSmtp}). Row left unattempted for a later retry.`);
                // Leave this row retryable; it was not delivered and must not burn the batch cap.
                if (executionStatusIdx !== -1) row[executionStatusIdx] = "failed_retryable";
                if (lastSendStatusIdx !== -1) row[lastSendStatusIdx] = "failed_retryable";
                if (lastSendErrorIdx !== -1) row[lastSendErrorIdx] = msg.slice(0, 500);
                if (retryCountIdx !== -1) row[retryCountIdx] = String(Math.min(3, (Number(rowRetryCount) || 0) + 1));
                if (lastAttemptAtIdx !== -1) row[lastAttemptAtIdx] = new Date().toISOString();
                if (lastSendMethodIdx !== -1 && attemptedMethod) row[lastSendMethodIdx] = attemptedMethod;
              } else {
                // No path left: this is a genuine full exhaustion → rest.
                log.warn(`[execute] all senders exhausted at ${email}; resting campaign, remaining rows left unattempted: ${msg}`);
                quotaRestDetail = msg;
                limitReached = true;
                break;
              }
            } else {
              const nextRetryCount = (Number(rowRetryCount) || 0) + 1;
              const terminal = nextRetryCount >= 3;
              attemptedMethod = attemptedMethod || (String(senderHost).startsWith("WIRE") || String(senderHost).startsWith("SCHEDULE") ? "wire" : (deliveryMethod === "smtp" ? "smtp" : ""));
              log.error(` Failed to send to ${email} via ${senderHost || attemptedMethod || "unknown"} (attempt ${nextRetryCount}/3): ${msg}`);
              failedCount++;
              // Failures do NOT burn the batch cap (only delivered sends do).
              failureDetails.push({ email, error: msg, host: senderHost || attemptedMethod || "unknown", attempt: nextRetryCount, terminal });

              if (executionStatusIdx !== -1) row[executionStatusIdx] = terminal ? "failed_final" : "failed_retryable";
              // Validation evidence is immutable - the error belongs only in the
              // delivery columns (lastSendError / lastAttemptAt).
              if (retryCountIdx !== -1) row[retryCountIdx] = String(nextRetryCount);
              if (lastSendMethodIdx !== -1 && attemptedMethod) row[lastSendMethodIdx] = attemptedMethod;
              if (lastSendStatusIdx !== -1) row[lastSendStatusIdx] = terminal ? "failed_final" : "failed_retryable";
              if (lastSendErrorIdx !== -1) row[lastSendErrorIdx] = msg.slice(0, 500);
              if (lastAttemptAtIdx !== -1) row[lastAttemptAtIdx] = new Date().toISOString();
            }
          }

          // Flush the CSV only once per shootingBatchLimit send attempts.
          // shootingBatchLimit is the engine-side flush cadence; sending itself
          // stays strictly sequential (one row at a time).
          sentSinceFlush++;
          if (sentSinceFlush >= SHOOTING_BATCH_SIZE) {
            log.info(`[Row ${i + 1}] batch flush after ${sentSinceFlush} sends (limit=${SHOOTING_BATCH_SIZE})`);
            applyRowStatuses(normalizedRows);
            try {
              await uploadCsvText(fileId, stringifyCSV(normalizedRows));
              sentSinceFlush = 0;
            } catch (flushErr) {
              log.warn(`[Row ${i + 1}] batch CSV flush failed: ${flushErr.message}`);
            }
          }

  // Inter-email delay to prevent SMTP rate limiting
          if (INTER_BATCH_DELAY > 0) {
            await new Promise(r => setTimeout(r, INTER_BATCH_DELAY));
          }

          // Checkpoint: persist only the cursor/status. CSV upload is handled by
          // the batch flush above to avoid double-hitting Drive/App Script.
          if ((i + 1) % CHECKPOINT_INTERVAL === 0) {
            log.info(` Checkpoint at row ${i + 1}/${deduplicatedRows.length}`);
            try {
              settings.lastProcessedRow = i + 1;
              await writeFullCampaignSettings(campaignId, { lastProcessedRow: i + 1 });
            } catch (cpErr) {
              log.warn(` Checkpoint save failed at row ${i + 1}: ${cpErr.message}`);
            }
          }
          // Final progress checkpoint/flush after sequential run
          if (!pausedByAdmin) {
            try {
              settings.lastProcessedRow = deduplicatedRows.length;
              await writeFullCampaignSettings(campaignId, { lastProcessedRow: deduplicatedRows.length });
            } catch (cpErr) { log.warn(` Final checkpoint save failed: ${cpErr.message}`); }
            applyRowStatuses(normalizedRows);
            try { await uploadCsvText(fileId, stringifyCSV(normalizedRows)); } catch (flushErr) { log.warn(` Final CSV flush failed: ${flushErr.message}`); }
          }
        }
        // Step 3d: Single-flush Drive save Ã¢â‚¬â€ rebuild CSV and overwrite file
        log.info(` Flushing updated CSV back to Drive: ${fileId}`);
        applyRowStatuses(normalizedRows);
        const updatedCSVContent = stringifyCSV(normalizedRows);
        try {
          await uploadCsvText(fileId, updatedCSVContent);
        } catch (flushErr) {
          log.warn(` Final CSV flush failed: ${flushErr.message}`);
        }

        // Recompute retry/terminal state from CSV rows so final status is accurate
        let retryablePendingCount = 0;
        let terminalFailedCount = 0;
        let sentOrScheduledCount = 0;
        for (const r of deduplicatedRows) {
          const st = executionStatusIdx !== -1 ? String(r[executionStatusIdx] || '').trim().toLowerCase() : '';
          const rc = retryCountIdx !== -1 ? (parseInt(r[retryCountIdx], 10) || 0) : 0;
          if (st === 'sent' || st === 'scheduled') sentOrScheduledCount++;
          else if (st === 'failed_final' || rc >= 3) terminalFailedCount++;
          else if (st === 'failed' || st === 'failed_retryable' || (rc > 0 && rc < 3)) retryablePendingCount++;
        }

        // Step 3e: Single campaign status update. Email list shooting is
        // never duration-completed: completed = loop finished the list.
        // If retryable failures remain, keep campaign resumable (paused) instead of completing.
        // A quota/limit pause is a REST, not a user pause. GAS auto-resumes rows
        // whose status is 'resting' once restUntil elapses; 'paused' never wakes.
        let finalStatus = pausedByAdmin ? "paused" : (restDetectedMidRun ? "resting" : (limitReached ? "resting" : "completed"));
        if (restDetectedMidRun) {
          // Preserve the timed rest written mid-run by another actor — our
          // in-memory snapshot predates it.
          const freshRest = await getCampaignSettings(campaignId);
          if (freshRest?.settings?.restUntil) {
            settings.restUntil = freshRest.settings.restUntil;
            settings.restReason = freshRest.settings.restReason || settings.restReason || "engine_rest_detected";
            settings.restSetAt = freshRest.settings.restSetAt || settings.restSetAt;
          }
          log.info(` [campaign-rest] Email run preserving mid-run restUntil=${settings.restUntil || 'none'} for ${campaignId}`);
        }
        if (!pausedByAdmin && !restDetectedMidRun && !limitReached && retryablePendingCount > 0) {
          // Retryable e-mail failures are an engine condition, not a user pause.
          // Rest with a cooldown so GAS auto-resumes; 'paused' never wakes.
          finalStatus = "resting";
          settings.restReason = settings.restReason || "retry_pending";
          if (!Number(settings.restUntil) || Number(settings.restUntil) <= Date.now()) {
            settings.restUntil = Date.now() + restDurations.errorMs;
          }
        }
        if (pausedByAdmin) {
          settings.restReason = settings.restReason || "paused_by_admin";
        } else if (restDetectedMidRun) {
          // Leave the preserved rest reason untouched.
        } else if (limitReached) {
          settings.restReason = settings.restReason || "limit_reached";
          settings.pauseReason = settings.pauseReason || settings.restReason;
          if (quotaRestDetail) settings.restDetail = quotaRestDetail.slice(0, 500);
        }
        if (isRestingLikeStatus(finalStatus) && !Number(settings.restUntil)) {
          settings.restUntil = Date.now() + restDurations.quotaMs;
          settings.restReason = settings.restReason || (limitReached ? "limit_reached" : "resting");
        }
        normalizeRestingState(settings, finalStatus, {
          reason: settings.restReason,
          defaultMs: /limit_reached|limit reached|quota|hourly/i.test(String(settings.restReason || ''))
            ? restDurations.quotaMs : restDurations.errorMs,
        });
        if (finalStatus === "completed") {
          delete settings.restUntil; delete settings.restReason; delete settings.restSetAt; delete settings.pauseReason; delete settings.restDetail;
        } else if (finalStatus === "paused") {
          // Preserve resumable pause reason/checkpoint context; clear timed-rest fields unless explicitly resting.
          delete settings.restUntil; delete settings.restSetAt;
          if (pausedByAdmin) delete settings.pauseReason;
        }
        log.info(`[execute-email] Run summary: sent=${sentCount} delivered=${deliveredCount} failedAttempts=${failedCount} terminalFailed=${terminalFailedCount} retryPending=${retryablePendingCount} sentOrScheduled=${sentOrScheduledCount} skippedAlreadySent=${skippedAlreadySent} limitReached=${limitReached} paused=${pausedByAdmin}`);
        const analytics = {
          totalRows: dataRows.length,
          sent: sentCount,
          delivered: deliveredCount,
          failed: failedCount,
          terminalFailed: terminalFailedCount,
          retryPending: retryablePendingCount,
          sentOrScheduled: sentOrScheduledCount,
          skippedAlreadySent,
          limitReached,
          paused: pausedByAdmin || (finalStatus === "paused" && !limitReached),
          failureDetails: failureDetails.slice(0, 20),
          server: getSelfUrl(),
          batchConfig: { shootingBatchSize: SHOOTING_BATCH_SIZE, checkpointInterval: CHECKPOINT_INTERVAL }
        };

        settings.analytics = analytics;
        const scopedRunAccounts = isScopedRun ? (settings.accounts || []).map(String) : null;
        if (isScopedRun && settings._fullAccounts) { settings.accounts = settings._fullAccounts; }
        const restMeta = Number(settings.restUntil) ? { restUntil: Number(settings.restUntil), restReason: settings.restReason } : {};
        if (isScopedRun) {
          const scopedUpdate = {
            analytics,
            accounts: settings.accounts,
            ...(isRestingLikeStatus(finalStatus) && restMeta.restUntil ? { restUntil: restMeta.restUntil, restReason: restMeta.restReason || "limit_reached" } : (!isRestingLikeStatus(finalStatus) ? { restUntil: null, restReason: null, restSetAt: null } : {})),
          };
          if (pausedByAdmin) {
            scopedUpdate.lastProcessedRow = startIndex + sentCount;
            delete scopedUpdate.restUntil; delete scopedUpdate.restReason; delete scopedUpdate.restSetAt;
            await updateCampaignSettings(campaignId, scopedUpdate);
            await updateSheetRowApi("campaigns", "campaignId", campaignId, { status: "paused", updatedOn: new Date().toISOString() });
          } else {
            scopedUpdate.lastProcessedRow = undefined;
            await updateCampaignSettings(campaignId, scopedUpdate);
            await finalizeScopedRun(campaignId, serverScope, scopedRunAccounts, finalStatus, restMeta);
          }
        } else {
          if (!pausedByAdmin) {
            delete settings.lastProcessedRow;
            await writeFullCampaignSettings(campaignId, {}, finalStatus, ["lastProcessedRow"]);
          } else {
            // Preserve checkpoint so resume continues from where the pause interrupted.
            settings.lastProcessedRow = startIndex + sentCount;
            await writeFullCampaignSettings(campaignId, { lastProcessedRow: startIndex + sentCount }, "paused");
          }
        }

          log.info("Email campaign execution completed (background)");
          return;

      } else if (channel === "social") {
        // ===== SOCIAL CAMPAIGN EXECUTION =====
        const activeProfiles = settings.accounts || [];
        const interactionTypes = settings.socialInteractionTypes || ["search"];
        const keywords = settings.socialKeywords || [];
        const engagementMode = settings.engagementMode === true || String(settings.engagementMode || "").toLowerCase() === "true";
        if (engagementMode) log.info(" engagementMode enabled Ã¢â‚¬â€ tasks will run engagement workflows instead of read/scrape only.");

        if (activeProfiles.length === 0) {
          throw new Error("No active SOCIAL profiles selected for social campaign");
        }
        // Target validation happens AFTER the CSV load below: campaigns driven
        // purely by an uploaded CSV (SOCIALUSERNAME column) or inbox-only
        // campaigns (no list required) are valid and must not be rejected here.

        // Step 4a: Optionally normalize CSV if fileUrl is present
        const socialFileUrl = settings.fileUrl || settings.csvFileUrl;
        let socialCsvRows = null;
        let drive = null;
        let socialFileId = null;
        if (socialFileUrl) {
          socialFileId = extractFileId(socialFileUrl);
          if (socialFileId) {
            log.info(` Downloading social CSV file: ${socialFileId}`);
            const sdl = await downloadCsvText(socialFileId);
            if (sdl.success && typeof sdl.content === "string") {
              const normalized = normalizeAndMapCSV(sdl.content, STANDARD_88_COLUMNS);
              if (normalized.length > 1) socialCsvRows = normalized;
            }
          }
        }

        // Step 4a2: Resolve campaign-wide targets. CSV handles (SOCIALUSERNAME)
        // override the campaign-level keyword chips when a CSV is present.
        const csvHandleIdx = socialCsvRows ? socialCsvRows[0].indexOf("SOCIALUSERNAME") : -1;
        const csvPlatformIdx = socialCsvRows ? socialCsvRows[0].indexOf("SOCIALPLATFORM") : -1;
        let csvHandles = [];
        if (socialCsvRows && csvHandleIdx !== -1) {
          csvHandles = socialCsvRows.slice(1).map(r => String(r[csvHandleIdx] || "").trim()).filter(Boolean);
        }
        const effectiveKeywords = csvHandles.length > 0 ? csvHandles : keywords;
        const inboxHookEnabled = interactionTypes.includes("inbox");
        const isEmailChannel = settings.channel === 'email';
        if (isEmailChannel && effectiveKeywords.length === 0 && !inboxHookEnabled) {
          throw new Error("No targets configured for email: add targeting keywords or upload a CSV with a SOCIALUSERNAME column (social campaigns may use tags/discovery without a CSV)");
        }

        // Step 4b: Fetch interactionLimit (the social per-run cap) from the
        // SETTINGS sheet (interactionBatchLimit). Strict fail-closed: unset/empty/
        // 0 blocks Ã¢â‚¬â€ the admin must set interactionBatchLimit in the SETTINGS
        // sheet. shootCampaignLimit/shootingBatchLimit is email-only ("Campaign
        // sends") and must never gate social runs. Monthly spend stays gated by
        // checkUserQuota(interactionUsage) per task; platform actions stay gated
        // by the Limits platform rows vs per-account hub usage.
        // Step 4b: interactionLimit from SETTINGS (interactionBatchLimit)
        // Removed fail-closed blocking: social interaction tasks run without artificial batch gates;
        // quotas are strictly governed by platform limits and user monthly quota.
        let interactionLimit = Infinity;
        try {
          const campaignLimits = await getCampaignLimits();
          if (campaignLimits.interactionLimit > 0) {
            interactionLimit = campaignLimits.interactionLimit;
          }
        } catch (limitErr) {
          log.warn(` Failed to fetch social limits (using unlimited batch): ${limitErr.message}`);
        }

        log.info(` Queueing social tasks for ${activeProfiles.length} profiles (interactionLimit=${interactionLimit})...`);

        // Step 4c: Accumulate all tasks in-memory with priority ordering
        const PRIORITY_MAP = { "inbox-interact": 0, "social-chain": 1, "page-interact": 2, "search-interact": 3, "activities-interact": 4 };
        const pendingSocialTasks = [];
        const profilePlatforms = {};
        // Batch engagement settings from campaign settings JSON (safe defaults).
        const maxResultsPerKeyword = Math.max(1, parseInt(settings.maxResultsPerKeyword, 10) || 5);
        // Per-post reply cap from SETTINGS.interactionMaxRepliesPerPost (default 30).
        const maxRepliesPerPost = await getMaxRepliesPerPost();
        logger.info(`[execute] maxRepliesPerPost=${maxRepliesPerPost} (SETTINGS.interactionMaxRepliesPerPost; per-post reply cap).`);
        // Resolve ALL comment-policy toggles once, centrally — every queued
        // interaction task inherits them (older/sheet-driven tasks fall back
        // to campaign settings in the resolver).
        const commentPolicy = await resolveCommentPolicy(settings, { campaignId, log: logger, label: 'execute:policy' });

        // One batch task per profile per operation, carrying ALL target
        // keywords/queries in searchQueries[]. `extra` carries discovery info for
        // profile-interact: targets = CSV handles, tags/discoveryTags = search tags
        // for People Search. This is how a no-CSV profile campaign still runs:
        // list (targets) â†’ discovery (tags) â†’ activities fallback.
        const queueSocialTask = (operation, queries, platform, profileData, profileId, extra = {}) => {
          if (pendingSocialTasks.some(t => t.profileId === profileId && t.operation === operation)) return;
          const queryList = Array.isArray(queries) ? queries : [queries];
          pendingSocialTasks.push({
            taskId: "task-" + Math.random().toString(36).substring(2, 11),
            campaignId,
            platform,
            operation,
            priority: PRIORITY_MAP[operation] !== undefined ? PRIORITY_MAP[operation] : 99,
            engagementMode,
            searchQuery: queryList[0] || "",
            searchQueries: queryList,
            maxResultsPerKeyword,
            maxRepliesPerPost,
            // Parse properly — the old `!!` read a stored string "false" as true.
            // Keep this identical to line 2061 and every social route.
            allowComments: commentPolicy.allowComments,
            requireAiForComments: commentPolicy.requireAiForComments,
            targetedComments: commentPolicy.targetedComments,
            fallbackToActivities: true,
            fallbackToDiscovery: true,
            ...extra,
            cookieJSON: typeof profileData.cookies === "string" ? profileData.cookies : JSON.stringify(profileData.cookies),
            browserIdentity: profileData.browserIdentity || null,
            driveUrl: profileData.driveUrl || "",
            profileId,
            // AI context: strategy + target link so messages are crafted with the destination in mind
            targetLink: settings.targetLink || "",
            socialStrategyPrompt: settings.socialStrategyPrompt || DEFAULT_SOCIAL_STRATEGY_PROMPT,
            campaignMode: settings.campaignMode || "",
            // Campaign direct-execute tasks have no row in the social-tasks
            // sheet Ã¢â‚¬â€ the route skips updateTaskRow for these (avoids
            // "Unable to parse range: social-tasks!1:1" + GAS Invalid action).
            directExecute: true,
            status: "PENDING",
            createdAt: new Date().toISOString()
          });
        };

        const seededAccounts = [];
        for (const profileId of activeProfiles) {
          const profileData = await getSocialProfileCookies(profileId);
          if (!profileData || !profileData.cookies) {
            log.warn(` No cookies found for active profile: ${profileId}`);
            continue;
          }

          const platform = profileData.platform || normalizeSocialPlatform(settings.platform) || "twitter";
          profilePlatforms[profileId] = platform;
          setActiveCampaignForAccount(profileId, {
            campaignId,
            userId,
            identifier: profileData.identifier || profileId,
            platform,
          });
          seededAccounts.push({
            accountId: profileId,
            identifier: profileData.identifier || profileId,
            platform,
          });

          // ACCOUNT-tier status gate Ã¢â‚¬â€ skip blocked profiles entirely (no tasks
          // queued for them); the rest of the campaign continues normally.
          try {
            const profileGate = await resolveAccountGate(profileId, platform);
            if (profileGate.blocked) {
              log.warn(` [account-limit] skipped profile ${profileId}: ${profileGate.reason}`);
              continue;
            }
          } catch (gateErr) {
            log.warn(` Account gate check failed for ${profileId} (continuing): ${gateErr.message}`);
          }

          // Per-profile targets. CSV rows carrying a SOCIALPLATFORM value only
          // feed accounts of that platform (rows without a platform match every
          // account); campaign keywords are the fallback when no CSV handles exist.
          let profileKeywords;
          if (csvHandles.length > 0 && socialCsvRows && csvPlatformIdx !== -1) {
            profileKeywords = socialCsvRows.slice(1)
              .filter(r => {
                const handle = String(r[csvHandleIdx] || "").trim();
                if (!handle) return false;
                const rowPlatform = normalizeSocialPlatform(String(r[csvPlatformIdx] || ""));
                return !rowPlatform || rowPlatform === platform;
              })
              .map(r => String(r[csvHandleIdx] || "").trim());
          } else {
            profileKeywords = effectiveKeywords;
          }

          // Inbox hook: exactly ONE task per profile Ã¢â‚¬â€ it monitors/answers DMs
          // and needs no per-keyword fan-out (previously it was duplicated once
          // per keyword, and queued zero tasks when no keywords existed).
          if (inboxHookEnabled && pendingSocialTasks.length < interactionLimit) {
            queueSocialTask("inbox-interact", [""], platform, profileData, profileId);
          }

          // ONE batch task per profile per operation Ã¢â‚¬â€ searchQueries carries
          // ALL keywords. The route opens the browser once and loops inside a
          // single session (no per-keyword browser reopen). interactionLimit
          // now caps task count = profileÃƒâ€”operation combos (not keyword count).
          // Split page-interact keywords into handles (CSV list) and tags
          // (People Search discovery). Tags like "#hello" / "hello world" are
          // NOT broken handles â€” they are discovery queries, not URLs. The old
          // filter dropped them so profile-interact silently queued nothing.
          const splitPageKeywords = (kws) => {
            const handles = []; const tags = [];
            for (const raw of (kws || [])) {
              const kw = String(raw || '').trim(); if (!kw) continue;
              const handle = kw.replace(/^@+/, '');
              if (/^[A-Za-z0-9._-]+$/.test(handle) && !handle.startsWith('#')) handles.push(handle);
              else tags.push(kw);
            }
            return { handles, tags };
          };

          // Build this account's hook list in the canonical hierarchy order:
          // search (top priority) -> profile-interact (People Search when no
          // CSV) -> activities (normal feed/notifications final sweep).
          const HOOK_ORDER = { "search-interact": 0, "page-interact": 1, "activities-interact": 2 };
          const profileOps = [];
          for (const op of interactionTypes) {
            if (op === "inbox") continue; // queued once per profile above
            const operation = op === "search" ? "search-interact"
              : op === "activities" ? "activities-interact"
              : "page-interact";
            if (!profileOps.includes(operation)) profileOps.push(operation);
          }
          profileOps.sort((a, b) => HOOK_ORDER[a] - HOOK_ORDER[b]);

          let queuedForProfile = 0;

          if (profileOps.length > 1 && pendingSocialTasks.length < interactionLimit) {
            // MULTI-HOOK: one composite task -> ONE browser/tab for the whole chain.
            let chainQueries = profileKeywords.slice();

            // Tag resume — same semantics as the single-hook search path.
            if (profileOps.includes("search-interact")) {
              const doneTags = getAccountTagStatuses(settings, profileId);
              const accountPosts = (settings.postStatus && settings.postStatus[String(profileId)]) || {};
              const totalEngagedPosts = Object.keys(accountPosts).length;

              if (totalEngagedPosts === 0 && Object.keys(doneTags).length > 0) {
                log.info(` [tag-resume] profile ${profileId}: 0 posts ever engaged for this profile — clearing stale done tags to allow clean run.`);
              } else {
                chainQueries = chainQueries.filter(k => doneTags[String(k).trim()] !== "done");
              }
              if (chainQueries.length === 0) {
                // Nothing left to search — drop only the search stage; profile +
                // activities still run in the same tab.
                profileOps.splice(profileOps.indexOf("search-interact"), 1);
                chainQueries = profileKeywords.slice();
              }
            }

            const { handles, tags } = splitPageKeywords(profileKeywords);
            const operations = profileOps.slice();
            if (!operations.includes("activities-interact")) operations.push("activities-interact");
            const effectiveQueries = chainQueries.length ? chainQueries : profileKeywords;

            queueSocialTask("social-chain", effectiveQueries, platform, profileData, profileId, {
              operations,
              targets: handles,
              discoveryTags: tags.length ? tags : profileKeywords,
              discoveryMode: true,
              includesActivities: operations.includes("activities-interact"),
              interactionStopAfterHours: settings.interactionStopAfterHours || 0,
            });
            queuedForProfile++;
            log.info(` [social-chain] profile ${profileId}: queued ONE sequential task ${operations.join(" -> ")} (${effectiveQueries.length} keyword(s), ${handles.length} handle(s), ${tags.length} tag(s))`);
          } else {
            // SINGLE-HOOK: keep the established per-operation behaviour.
            for (const op of interactionTypes) {
              if (pendingSocialTasks.length >= interactionLimit) break;
              if (op === "inbox") continue; // queued once per profile above

              const operation = op === "search" ? "search-interact"
                : op === "activities" ? "activities-interact"
                : "page-interact";
              let opExtra = {};
              let opQueries = profileKeywords;
              if (operation === "page-interact") {
                const { handles, tags } = splitPageKeywords(profileKeywords);
                opQueries = handles;
                opExtra = { targets: handles, tags: tags.length ? tags : undefined, discoveryTags: tags.length ? tags : undefined, discoveryMode: tags.length > 0 };
              }
              if (operation === "search-interact") {
                const doneTags = getAccountTagStatuses(settings, profileId);
                const accountPosts = (settings.postStatus && settings.postStatus[String(profileId)]) || {};
                const totalEngagedPosts = Object.keys(accountPosts).length;

                if (totalEngagedPosts === 0 && Object.keys(doneTags).length > 0) {
                  log.info(` [tag-resume] profile ${profileId}: 0 posts ever engaged for this profile — clearing stale done tags to allow clean run.`);
                  opQueries = profileKeywords;
                } else {
                  opQueries = opQueries.filter(k => doneTags[String(k).trim()] !== "done");
                }

                if (opQueries.length === 0) {
                  log.info(` [tag-resume] profile ${profileId}: all search tags already done — queueing activities-interact fallback`);
                  queueSocialTask("activities-interact", [""], platform, profileData, profileId);
                  queuedForProfile++;
                  continue;
                }
              }
              if (opQueries.length === 0 && !opExtra.discoveryTags?.length) continue;
              queueSocialTask(operation, opQueries, platform, profileData, profileId, opExtra);
              queuedForProfile++;
            }
          }

          // Automatic fallback: if no tasks were queued for this active profile (e.g. all search tags completed),
          // trigger activities-interact so the profile continues engaging (notifications, follower interactions, FYP)
          if (queuedForProfile === 0 && pendingSocialTasks.length < interactionLimit) {
            log.info(` [activities-fallback] profile ${profileId}: no pending tag tasks — queueing activities-interact`);
            queueSocialTask("activities-interact", [""], platform, profileData, profileId);
          }
          if (pendingSocialTasks.length >= interactionLimit) break;
        }

        // Step 4d: Sort tasks by priority (inbox > activities > page > search)
        pendingSocialTasks.sort((a, b) => a.priority - b.priority);

        // Step 4e: Execute tasks directly via social route handlers.
        // pendingSocialTasks is already capped at interactionLimit during
        // queueing (Step 4c) Ã¢â‚¬â€ no second cap.
        const tasksToExecute = pendingSocialTasks;
        const executionResults = [];
        let executedCount = 0;
        let failedCount = 0;

        const ROUTE_MAP = {
          "social-chain": processSocialChainTask,
          "search-interact": processSearchInteractTask,
          "page-interact": processPageInteractTask,
          "inbox-interact": processInboxInteractTask,
          "activities-interact": processActivitiesInteractTask,
        };

        // Build SOCIALUSERNAME -> message lookup for per-row DM personalization.
        // AI-generated enhancedSocialMessage is top priority; the plain
        // socialMessage column (written by mail-merge) is the fallback.
        const socialMessageMap = {};
        if (socialCsvRows) {
          const h = socialCsvRows[0];
          const findIdx = (name) => h.findIndex(x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '') === name.toLowerCase().replace(/[^a-z0-9]/g, ''));
          const uidIdx = findIdx("SOCIALUSERNAME");
          const msgIdx = findIdx("enhancedSocialMessage");
          const fallbackMsgIdx = findIdx("socialMessage");
          if (uidIdx !== -1 && (msgIdx !== -1 || fallbackMsgIdx !== -1)) {
            for (let r = 1; r < socialCsvRows.length; r++) {
              const uid = String(socialCsvRows[r][uidIdx] || "").trim();
              const aiMsg = msgIdx !== -1 ? String(socialCsvRows[r][msgIdx] || "").trim() : "";
              const fallbackMsg = fallbackMsgIdx !== -1 ? String(socialCsvRows[r][fallbackMsgIdx] || "").trim() : "";
              const msg = aiMsg || fallbackMsg;
              if (uid && msg) socialMessageMap[uid] = msg;
            }
          }
        }

        // Live-progress CSV flush: writes per-row interaction outcomes back to Drive
        // (Drive API only, no Apps Script) so the file view updates mid-run.
        let csvUpdated = false;
        const flushSocialCsv = async () => {
          if (!socialCsvRows || !socialFileId) return;
          const nHeaders = socialCsvRows[0];
          for (let i = 1; i < socialCsvRows.length; i++) {
            const row = socialCsvRows[i];
            const username = row[nHeaders.indexOf("SOCIALUSERNAME")] || "";
            // Batch tasks carry searchQueries[] Ã¢â‚¬â€ match when username is in the
            // array OR equals the legacy single searchQuery field.
            const relatedResults = executionResults.filter(r => r.taskId && tasksToExecute.find(t => {
              if (t.taskId !== r.taskId) return false;
              if (Array.isArray(t.searchQueries) && t.searchQueries.includes(username)) return true;
              return t.searchQuery === username;
            }));
            if (relatedResults.length > 0) {
              const searchKeysIdx = nHeaders.indexOf("searchKeys");
              const searchStatusIdx = nHeaders.indexOf("searchStatus");
              const searchStampIdx = nHeaders.indexOf("searchStamp");
              const interactStatusIdx = nHeaders.indexOf("interactStatus");
              const interactStampIdx = nHeaders.indexOf("interactStamp");
            const anyFailed = relatedResults.some(r => r.status === "FAILED");
            const anySkipped = relatedResults.some(r => r.status === "SKIPPED");
            const outcome = anyFailed ? "failed" : (anySkipped ? "skipped" : "executed");
              if (searchKeysIdx !== -1) row[searchKeysIdx] = relatedResults.map(r => r.status).join("; ");
              if (searchStatusIdx !== -1) row[searchStatusIdx] = outcome;
              if (searchStampIdx !== -1) row[searchStampIdx] = new Date().toISOString();
              if (interactStatusIdx !== -1) row[interactStatusIdx] = outcome;
              if (interactStampIdx !== -1) row[interactStampIdx] = new Date().toISOString();
            }
          }
          const updatedCSV = stringifyCSV(socialCsvRows);
          try {
            await uploadCsvText(socialFileId, updatedCSV);
          } catch (flushErr) {
            log.warn(` Social CSV flush failed: ${flushErr.message}`);
          }
          csvUpdated = true;
        };

        if (seededAccounts.length > 0) {
          await seedCampaignAccountsInStats(campaignId, seededAccounts).catch(() => {});
        }

        let pausedByAdmin = false;
        let socialAccountPause = false;
        const loggedOutAccounts = new Set(); // accounts whose session died this run
        let allAccountsLoggedOut = false;
        let restDetectedMidRun = false;
        let durationExpiredMidRun = false;
        let skippedLimitCount = 0;
        let quotaStopped = false;

        // Concurrency governor: run up to MAX_CONCURRENT_TASKS social tasks in
        // parallel (SETTINGS key, read via campaignConcurrency). Previously this
        // loop was serial, so N accounts never overlapped.
        const maxConcurrentSocial = Math.max(1, await getMaxConcurrentTasks());

        // updateUserUsage is an unguarded read-modify-write and flushSocialCsv
        // rewrites the whole Drive CSV Ã¢â‚¬â€ serialize both so parallel tasks can't
        // clobber each other.
        let usageChain = Promise.resolve();
        // `count` = number of ACTIONS the task actually verified (success-only).
        const incrementInteractionUsage = (uid, count = 1) => {
          const n = Number(count) || 0;
          if (n <= 0) return usageChain;
          usageChain = usageChain
            .then(() => updateUserUsage(uid, "interactionUsage", n))
            .catch((uErr) => { log.warn(` [user-limit] usage increment failed: ${uErr.message}`); });
          return usageChain;
        };
        let flushChain = Promise.resolve();
        const flushSocialCsvSafe = (label) => {
          flushChain = flushChain
            .then(() => flushSocialCsv())
            .catch((flushErr) => { log.warn(` Social CSV flush failed after ${label}: ${flushErr.message}`); });
          return flushChain;
        };

        const runSocialTask = async (task) => {
          if (isDurationElapsed()) {
            durationExpiredMidRun = true;
            log.info(` [campaign-duration] Campaign ${campaignId} duration elapsed mid-run. Stopping social tasks.`);
            return;
          }
          if (await isCampaignPaused(campaignId)) {
            pausedByAdmin = true;
            log.info(` Campaign ${campaignId} was paused during social run. Stopping.`);
            return;
          }
          // USER tier Ã¢â‚¬â€ daily action quota re-checked before every task
          if (userId) {
            const uq = await checkUserQuota(userId, { keys: ["interactionUsage"] });
            if (!uq.allowed) {
              log.info(` [user-limit] ${uq.reason} Ã¢â‚¬â€ stopping social run.`);
              quotaStopped = true;
              return;
            }
          }
          const handler = ROUTE_MAP[task.operation];
          if (!handler) {
            log.warn(` No handler for operation: ${task.operation}`);
            failedCount++;
            return;
          }

          try {
            log.info(` Executing ${task.operation} task: ${task.taskId}`);

            // Enrich task payload with campaign context
            const perRowMessage = socialMessageMap[task.searchQuery] || "";
            const taskPayload = {
              ...task,
              targetProfileId: task.searchQuery || null,
              socialStrategyPrompt: settings.socialStrategyPrompt || DEFAULT_SOCIAL_STRATEGY_PROMPT,
              projectId: settings.projectId || null,
              messageText: resolveSocialMessage(perRowMessage, settings),
            };

            const result = await handler(taskPayload);
            executionResults.push(result);
            executedCount++;
            // Verified action count from the handler. DMs (coldMessage/message)
            // stay on senderUsage, so they are excluded from the user-level
            // interaction usage. Legacy handlers with no tally keep the previous
            // 1-per-task behaviour.
            const actionCount = interactionActionsFromQuota(result?.quota);
            if (userId) await incrementInteractionUsage(userId, actionCount);
            log.info(` Task ${task.taskId} completed: ${result.status} (actions=${actionCount})`);

            // A logged-out account is an ACCOUNT-level failure, not necessarily
            // a campaign-level one. Mark it and let the dispatch loop continue
            // with the remaining accounts. Only when NO active accounts remain
            // do we pause the campaign (see final-status block below).
            if (result.pauseForAccountIssue || result.stopType === 'logged_out') {
                loggedOutAccounts.add(String(task.profileId || task.payload?.profileId || 'unknown'));
                socialAccountPause = true;
                log.info(` [execute] Task ${task.taskId}: account logged out — skipped (marked WAITING). Continuing other accounts.`);
            }
            // USER pause (or an explicit campaign pause) stops the whole dispatch loop.
            if (result.pausedByUser || result.stopType === 'paused') {
                pausedByAdmin = true;
                log.info(` [execute] Task ${task.taskId} detected user pause — stopping social dispatch (resources closed by task finally).`);
            }
            // A task that detected a timed rest mid-run must stop dispatch too.
            // Do NOT mark the account WAITING — it resumes after the rest.
            if (result.restDetected || result.stopType === 'resting') {
                restDetectedMidRun = true;
                log.info(` [execute] Task ${task.taskId} detected RESTING — stopping social dispatch, preserving restUntil.`);
            }

            // Live-progress CSV flush after each task so the file view advances mid-run
            await flushSocialCsvSafe(`task ${task.taskId}`);
          } catch (taskError) {
            // Actions performed before the error are still real spend.
            const partial = taskError?.quota?.total;
            if (userId && Number.isFinite(partial) && partial > 0) {
              await incrementInteractionUsage(userId, partial);
              log.info(` Task ${task.taskId} failed after ${partial} actions Ã¢â‚¬â€ counted.`);
            }
            // Limit-type errors are SKIPS (account over quota / account blocked),
            // not failures Ã¢â‚¬â€ the campaign moves on to the next account/task.
            if (isLimitSkipError(taskError.message)) {
              skippedLimitCount++;
              executionResults.push({ taskId: task.taskId, status: "SKIPPED", error: taskError.message });
              log.warn(` [account-limit] Task ${task.taskId} skipped: ${taskError.message}`);
            } else {
              log.error(` Task ${task.taskId} failed: ${taskError.message}`);
              executionResults.push({ taskId: task.taskId, status: "FAILED", error: taskError.message });
              failedCount++;
            }

            // Live-progress CSV flush after a failure so the row is marked failed
            await flushSocialCsvSafe(`failed task ${task.taskId}`);
          }

          // Inter-task delay for rate limiting
          await new Promise(res => setTimeout(res, 500));
        };

        const socialQueue = tasksToExecute.slice();
        log.info(` Social dispatch: ${socialQueue.length} task(s), concurrency ${maxConcurrentSocial}`);
        const socialRunners = Array.from(
          { length: Math.min(maxConcurrentSocial, socialQueue.length) },
          async () => {
            while (!pausedByAdmin && !restDetectedMidRun && !quotaStopped && !durationExpiredMidRun) {
              if (isDurationElapsed()) {
                durationExpiredMidRun = true;
                break;
              }
              // A RESTING written mid-run must stop dispatch of remaining tasks.
              const midStop = await midRunStopReason(campaignId);
              if (midStop === 'paused') {
                pausedByAdmin = true;
                log.info(` [execute] User pause detected mid-dispatch — stopping (resources closed by task finally).`);
                break;
              }
              if (midStop === 'resting') {
                restDetectedMidRun = true;
                log.info(` [execute] RESTING detected mid-dispatch — stopping, preserving existing restUntil.`);
                break;
              }
              const task = socialQueue.shift();
              if (!task) break;
              await runSocialTask(task);
            }
          }
        );
        await Promise.all(socialRunners);

        // Step 4e2: In-run activities fallback. If search produced unresolved
        // keywords (network/transient failures) or zero engagement, the
        // campaign must NOT complete â€” run the activities feed sweep now
        // (notifications + feed) so the profile keeps engaging, then rest.
        // Skipped when duration expired, paused, or quota stopped.
        {
          const unresolvedProfileIds = new Set();
          let fbDebug = [];
          for (const r of executionResults) {
            const subs = r.results || [];
            const hadUnresolved = subs.some(sub => {
              if (!sub) return false;
              const st = String(sub.status || '').toLowerCase();
              return st === 'network_error' || st === 'nav_failed' || st === 'page_unsettled' || (Array.isArray(sub.unresolvedKeywords) && sub.unresolvedKeywords.length > 0) || (st === 'failed' && /open-failed/i.test(String(sub.reason || sub.error || '')));
            });
            const searched = tasksToExecute.find(t => t.taskId === r.taskId && ['social-chain', 'search-interact', 'page-interact', 'inbox-interact'].includes(t.operation));
            fbDebug.push(`${r.taskId}:${r.status}:subs=${subs.length}:unresolved=${hadUnresolved}:taskFound=${!!searched}`);
            if (hadUnresolved && searched) unresolvedProfileIds.add(searched.profileId);
          }
          log.info(` [activities-fallback] check: ${fbDebug.join(' | ')}`);
          // A composite social-chain task already ran activities in the same tab —
          // don't launch a second activities session for that account.
          const alreadyRanActivities = new Set(
            tasksToExecute
              .filter(t => t.operation === 'activities-interact' || (t.operation === 'social-chain' && t.operations && t.operations.includes('activities-interact')))
              .map(t => t.profileId)
          );
          const fallbackIds = [...unresolvedProfileIds].filter(pid => !alreadyRanActivities.has(pid) && !isDurationElapsed() && !pausedByAdmin && !quotaStopped);
          log.info(` [activities-fallback] unresolvedProfiles=${[...unresolvedProfileIds].join(',') || 'none'} fallbackIds=${fallbackIds.join(',') || 'none'} (expired=${isDurationElapsed()} paused=${pausedByAdmin} quotaStopped=${quotaStopped} limit=${pendingSocialTasks.length}/${interactionLimit})`);
          if (fallbackIds.length > 0 && pendingSocialTasks.length < interactionLimit) {
            log.info(` [activities-fallback] search unresolved for ${fallbackIds.length} profile(s) â€” running activities-interact now (campaign stays open).`);
            for (const pid of fallbackIds) {
              const pData = await getSocialProfileCookies(pid).catch(() => null);
              if (!pData || !pData.cookies) continue;
              const fbTask = {
                taskId: "task-" + Math.random().toString(36).substring(2, 11),
                campaignId,
                platform: profilePlatforms[pid] || "twitter",
                operation: "activities-interact",
                priority: PRIORITY_MAP["activities-interact"],
                engagementMode,
                searchQuery: "",
                searchQueries: [""],
                maxResultsPerKeyword,
                maxRepliesPerPost: getMaxRepliesPerPost(),
                allowComments: commentPolicy.allowComments,
                requireAiForComments: commentPolicy.requireAiForComments,
                targetedComments: commentPolicy.targetedComments,
                fallbackToActivities: true,
                fallbackToDiscovery: true,
                cookieJSON: typeof pData.cookies === "string" ? pData.cookies : JSON.stringify(pData.cookies),
                browserIdentity: pData.browserIdentity || null,
                driveUrl: pData.driveUrl || "",
                profileId: pid,
                targetLink: settings.targetLink || "",
                socialStrategyPrompt: settings.socialStrategyPrompt || DEFAULT_SOCIAL_STRATEGY_PROMPT,
                campaignMode: settings.campaignMode || "",
                directExecute: true,
                status: "PENDING",
                createdAt: new Date().toISOString(),
              };
              tasksToExecute.push(fbTask);
              await runSocialTask(fbTask);
            }
          }
        }

        // Step 4f: Send direct messages to all social profiles in CSV if enabled
        const shouldSendMessage = settings.shouldSendMessage === true || settings.shouldSendMessage === "true" || settings.sendToAll === true;
        if (shouldSendMessage && socialFileUrl && !durationExpiredMidRun && !isDurationElapsed() && !pausedByAdmin) {
          const dmAccounts = activeProfiles.filter(id => {
            const p = profilePlatforms[id];
            return p && sendPlatformConfigs[p];
          });
          if (dmAccounts.length < activeProfiles.length) {
            log.warn(` Skipping DM step for ${activeProfiles.length - dmAccounts.length} account(s) whose platform has no send-message support.`);
          }
          if (dmAccounts.length > 0) {
            log.info(` sendToAll enabled Ã¢â‚¬â€ sending DMs to ${dmAccounts.length} CSV social profile(s)`);
            try {
              const dmResponse = await processSendMessages({
                campaignId,
                userId: userId || null,
                platform: "",
                messageText: resolveSocialMessage(null, settings),
                sendToAll: true,
                accountIds: dmAccounts,
              });
              const dmResult = await dmResponse.json();
              log.info(` send-message result: ${dmResult.message}`);
              settings.dmResults = dmResult;
            } catch (dmErr) {
              log.error(` send-message failed: ${dmErr.message}`);
              settings.dmResults = { error: dmErr.message };
            }
          } else {
            log.warn(" sendToAll enabled but no account supports send-message Ã¢â‚¬â€ skipping DM step.");
          }
        }

        // Step 4g: Single campaign status update
        // Hourly only when a subresult is explicitly rate_limited â€” our
        // network_error subresults also carry resumedNextCycle:true and must
        // NOT be misclassified as hourly (they rest 15m, not 1h).
        const hasHourlyRateLimits = executionResults.some(r => r.status === 'COMPLETED' && (r.results || []).some(sub => String(sub.status || '').toLowerCase() === 'rate_limited'));
        const hasNetworkErrors = executionResults.some(r =>
          r.status === 'NETWORK_ERROR' ||
          (r.results || []).some(sub => {
            const st = String(sub.status || '').toLowerCase();
            return st === 'network_error' || st === 'nav_failed' || st === 'page_unsettled' || (sub.keyword && st === 'failed') || (st === 'failed' && /open-failed/i.test(String(sub.reason || sub.error || '')));
          })
        );
        // A rate-limited account is an ACCOUNT condition. The campaign should
        // only rest when NO configured account remains usable; otherwise the
        // other accounts keep running and the blocked one is skipped by its
        // account gate next cycle.
        let anyUsableAccount = false;
        if (hasHourlyRateLimits) {
            for (const pid of activeProfiles) {
                try {
                    const usage = await getAccountUsage(pid);
                    const st = String(usage?.interactionStatus || '').trim().toUpperCase();
                    if (st !== 'CANCELLED' && st !== 'WAITING' && st !== 'RATE_LIMITED') { anyUsableAccount = true; break; }
                } catch { anyUsableAccount = true; break; } // unknown status → assume usable
            }
            log.info(` [campaign-rest] Rate-limit scope: usable accounts remaining=${anyUsableAccount ? 'yes' : 'no'} (${activeProfiles.length} configured)`);
        }
        const allAccountsRateLimited = hasHourlyRateLimits && !anyUsableAccount;

        // Pending-tag guard: tags never marked done (network/transient
        // failures) mean work remains. Never complete while pending tags
        // exist and time is left â€” rest and resume instead.
        let pendingTagCount = 0;
        try {
          // Only the search hook owns tagStatus â€” campaigns running only
          // page/inbox/activities hooks must not be held open by tags they
          // never attempted.
          const searchHookOn = (interactionTypes || []).includes('search');
          if (searchHookOn) {
            const fresh = await getCampaignSettings(campaignId);
            const freshTagStatus = (fresh && fresh.settings && fresh.settings.tagStatus) || {};
            for (const pid of activeProfiles) {
              const done = freshTagStatus[String(pid)] || {};
              for (const kw of (effectiveKeywords || [])) {
                if (done[String(kw).trim()] !== 'done') pendingTagCount++;
              }
            }
          }
        } catch (tagErr) {
          log.warn(` Pending-tag check failed (treating as pending): ${tagErr.message}`);
          pendingTagCount = 1;
        }
        if (pendingTagCount > 0 && !pausedByAdmin) {
          log.warn(` [campaign-rest] ${pendingTagCount} tag(s) still pending for ${campaignId} â€” campaign will rest, not complete.`);
        }
        // Skip all rest wiring when pausing — a paused campaign must not emit
        // "resting for 15m" logs (GAS never auto-resumes a pause, and restUntil
        // is deleted from settings below for paused runs anyway).
        if (pausedByAdmin) {
          log.info(` [campaign-pause] Campaign ${campaignId} paused (${socialAccountPause ? 'account logged out — needs replacement' : 'by user'}) — no timed rest; resume to continue.`);
        }
        if (!pausedByAdmin && hasHourlyRateLimits) {
          settings.restUntil = Date.now() + restDurations.quotaMs; // quota window rest before auto-resume
          settings.restReason = "hourly_rate_limit";
          log.info(` [campaign-rest] Hourly rate limit hit Ã¢â‚¬â€ resting campaign ${campaignId} until ${new Date(settings.restUntil).toISOString()}`);
        } else if (!pausedByAdmin && hasNetworkErrors) {
          settings.restUntil = Date.now() + restDurations.errorMs; // network cooldown rest
          settings.restReason = settings.restReason || "network_error";
          log.warn(` [campaign-rest] Network/navigation error detected Ã¢â‚¬â€ resting campaign ${campaignId} for 15m until ${new Date(settings.restUntil).toISOString()}`);
        }

        const totalActions = executionResults.reduce((acc, r) => acc + interactionActionsFromQuota(r?.quota), 0);
        const isZeroActionTransientFailure = totalActions === 0 && (hasNetworkErrors || failedCount > 0);
        // Rate-limit-only stops rest the campaign only when every configured
        // account is unavailable. Mixed/network/pending-tag stops still rest
        // the whole campaign as before.
        const rateLimitOnly = hasHourlyRateLimits && !hasNetworkErrors && !isZeroActionTransientFailure && pendingTagCount === 0;
        const shouldRest = (rateLimitOnly ? allAccountsRateLimited : hasHourlyRateLimits)
            || hasNetworkErrors || isZeroActionTransientFailure || pendingTagCount > 0;

        if (!pausedByAdmin && pendingTagCount > 0 && !settings.restUntil) {
          settings.restUntil = Date.now() + restDurations.errorMs;
          settings.restReason = "pending_tags";
        }

        if (!pausedByAdmin && isZeroActionTransientFailure && !settings.restUntil) {
          settings.restUntil = Date.now() + restDurations.errorMs;
          settings.restReason = settings.restReason || "zero_action_transient_failure";
          log.warn(` [campaign-rest] Zero actions completed with errors Ã¢â‚¬â€ resting campaign ${campaignId} for 15m cooldown`);
        }

        for (const pid of activeProfiles) {
          clearActiveCampaignForAccount(pid, campaignId);
        }

        // PAUSE only if EVERY account in this campaign is logged out / not
        // ACTIVE. If at least one account is still usable, the campaign carries
        // on normally (the dead accounts were skipped and marked WAITING above).
        if (loggedOutAccounts.size > 0 && activeProfiles.length > 0) {
          let activeRemaining = 0;
          for (const pid of activeProfiles) {
            if (loggedOutAccounts.has(String(pid))) continue;
            try {
              const usage = await getAccountUsage(pid);
              const st = String(usage?.interactionStatus || '').trim().toUpperCase();
              if (st !== 'CANCELLED' && st !== 'WAITING' && st !== 'RATE_LIMITED') activeRemaining++;
            } catch (_) { activeRemaining++; } // unknown status → assume usable
          }
          allAccountsLoggedOut = activeRemaining === 0;
          log.info(` [execute] Logged-out accounts: ${loggedOutAccounts.size}/${activeProfiles.length}; active remaining: ${activeRemaining} — ${allAccountsLoggedOut ? 'PAUSING campaign' : 'continuing'}.`);
        }

        const isNowExpired = durationExpiredMidRun || isDurationElapsed();

        const limitReached = executedCount < pendingSocialTasks.length
            || (interactionLimit !== Infinity && executedCount >= interactionLimit)
            || (hasHourlyRateLimits && allAccountsRateLimited);
        let finalStatus = isNowExpired
          ? "completed"
          : (pausedByAdmin || allAccountsLoggedOut
            ? "paused"
            : (restDetectedMidRun ? "resting" : (shouldRest ? "resting" : (limitReached ? "resting" : "completed"))));
if (limitReached && !restDetectedMidRun) settings.restReason = "limit_reached";
        // Make the pause self-explanatory in the UI so the user knows to replace
        // the affected account before resuming.
        if (pausedByAdmin || allAccountsLoggedOut) {
            settings.pauseReason = settings.pauseReason || (allAccountsLoggedOut ? "all_accounts_logged_out" : (socialAccountPause ? "account_logged_out" : "paused_by_admin"));
        }

        if (restDetectedMidRun) {
          // A timed rest was written by ANOTHER actor while this run was live.
          // Our in-memory settings snapshot is stale — re-read and preserve its
          // restUntil so the final write cannot clobber the active cooldown.
          const freshRest = await getCampaignSettings(campaignId);
          if (freshRest?.settings?.restUntil) {
            settings.restUntil = freshRest.settings.restUntil;
            settings.restReason = freshRest.settings.restReason || settings.restReason || "engine_rest_detected";
            settings.restSetAt = freshRest.settings.restSetAt || settings.restSetAt;
          }
          log.info(` [campaign-rest] Preserving mid-run restUntil=${settings.restUntil || 'none'} for ${campaignId}`);
        }

        // Auto-resumable statuses require restUntil (GAS trigger). Ensure it's always set.
        // Skip redefaulting when we just preserved a live rest from another actor.
        if (isRestingLikeStatus(finalStatus) && !restDetectedMidRun) {
          if (!Number(settings.restUntil) || Number(settings.restUntil) <= Date.now()) {
            settings.restUntil = Date.now() + (finalStatus.toLowerCase() === "limit reached" ? restDurations.quotaMs : restDurations.errorMs);
            settings.restReason = settings.restReason || String(finalStatus).toLowerCase().replace(/\s+/g, "_");
            log.info(` [campaign-rest] ${finalStatus} Ã¢â‚¬â€ defaulted restUntil for ${campaignId} to ${new Date(settings.restUntil).toISOString()}`);
          }
        }
        normalizeRestingState(settings, finalStatus, {
          reason: settings.restReason,
          defaultMs: /limit_reached|limit reached|quota|hourly/i.test(String(settings.restReason || ''))
            ? restDurations.quotaMs : restDurations.errorMs,
        });
        if (isNowExpired || finalStatus === "completed" || finalStatus === "paused") {
          delete settings.restUntil; delete settings.restReason; delete settings.restSetAt;
        }
        const analytics = {
          totalRows: tasksToExecute.length,
          sent: executedCount,
          delivered: executedCount - failedCount,
          failed: failedCount,
          skippedLimit: skippedLimitCount,
          limitReached,
          paused: pausedByAdmin,
          csvUpdated,
          executionResults,
        };

        // Alert the admin when the campaign run had any failed tasks (debug sheet + Telegram).
        if (failedCount > 0) {
          await notifyCampaignFailure({
            campaignId,
            stage: 'execute',
            channelType: 'social',
            failedCount,
            reason: analytics.limitReached ? 'Some social tasks failed during run' : `${failedCount} social task(s) failed during run`,
            details: { status: finalStatus, executedCount, totalRows: tasksToExecute.length, executionResults },
          });
        }

        settings.analytics = analytics;
        // Scoped runs: capture this server's subset, restore the full account
        // list before persisting (same pattern as the email path above).
        const scopedRunAccounts = isScopedRun ? (settings.accounts || []).map(String) : null;
        if (isScopedRun && settings._fullAccounts) {
          settings.accounts = settings._fullAccounts;
        }
        if (isScopedRun && !pausedByAdmin) {
          // Merge-write (preserves sibling scopes' _scopedCompleted records). Status flips only
          // once every account in the full list is covered. Persist restUntil so GAS can auto-resume.
          const restMeta = Number(settings.restUntil) ? { restUntil: Number(settings.restUntil), restReason: settings.restReason } : {};
          await updateCampaignSettings(campaignId, {
            analytics,
            accounts: settings.accounts,
            ...(isRestingLikeStatus(finalStatus) && restMeta.restUntil ? { restUntil: restMeta.restUntil, restReason: restMeta.restReason || "scoped_rest" } : (!isRestingLikeStatus(finalStatus) ? { restUntil: null, restReason: null, restSetAt: null } : {})),
          });
          await finalizeScopedRun(campaignId, serverScope, scopedRunAccounts, finalStatus, restMeta);
        } else {
          await writeFullCampaignSettings(campaignId, {}, finalStatus);
        }

          log.info("Social campaign execution completed (background)");
          return;
      }

          log.warn("Invalid channel type in background execution");
          return;

      } catch (error) {
        const _aborted = !!(error && (error.message === "aborted" || error.name === "AbortError" || error.code === "ECONNRESET"));
        logger.error(` Error executing campaign (background): ${error && error.message}`, { stack: error && error.stack, campaignId, aborted: _aborted });
        if (campaignId && !_aborted) {
          try { await notifyCampaignFailure({ campaignId, stage: "execute", channelType: "campaign", failedCount: 1, error: error.message, details: { stack: error.stack } }); } catch {}
          try {
            // An unexpected engine error is a TIMED REST, not a user pause.
            // GAS auto-resumes resting campaigns once restUntil elapses.
            await setEngineRest(campaignId, {
              reason: 'engine_error',
              writer: 'execute-catch',
              details: {
                message: String((error && error.message) || error).slice(0, 500),
                stack: String((error && error.stack) || '').slice(0, 1500),
              },
            });
            await updateCampaignSettings(campaignId, {
              lastError: {
                stage: 'execute',
                reason: String((error && error.message) || error).slice(0, 500),
                kind: 'transient',
                at: new Date().toISOString(),
              },
            }).catch(() => {});
          } catch (statusError) { logger.error(` Failed to update campaign status after background error: ${statusError.message}`); }
        }
      } finally {
        try { if (_hbTimer) clearInterval(_hbTimer); } catch (e) {}
        try { await flushAllAccountUsage(); } catch (e) {}
        try { const { flushAllCampaignStats } = await import("../../socials/_shared/hubUpdater.js"); await flushAllCampaignStats(); } catch (e) {}
        try { if (campaignId) await updateCampaignSettings(campaignId, { runLease: null }); } catch (e) {}
        if (campaignId) {
          try { resetMidRunStopTracking(campaignId); } catch (e) {}
          _executingCampaigns.delete(campaignId);
          unregisterActiveCampaignRun(campaignId, "execute");
        }
      }
    })();
    _bgTask.catch(e => { try { logger.error(`[execute-bg] unhandled: ${e && e.message}`, { campaignId }); } catch {} });
    return _ackResponse;
  } catch (error) {
    const _aborted = !!(error && (error.message === "aborted" || error.name === "AbortError" || error.code === "ECONNRESET" || error.code === "ERR_STREAM_PREMATURE_CLOSE"));
    if (_aborted) {
      // Client/proxy disconnected before execution started (often during body read over a flaky tunnel).
      // No state was persisted and the caller is gone, so don't treat this as a campaign failure.
      logger.warn(`[execute-campaign] preflight aborted (client disconnected): ${error && error.message}`, { campaignId });
      return new Response(null, { status: 499 });
    }
    logger.error(` Error executing campaign (preflight): ${error && error.message}`, { stack: error && error.stack, campaignId });
    return NextResponse.json({ success: false, error: (error && error.message) || "Execution failed" }, { status: 500 });
  } finally {
    // Release lock only if execution was NOT handed to background (background owns it).
    if (_isExecuting && campaignId && !_backgroundHandedOff) {
      _executingCampaigns.delete(campaignId);
      unregisterActiveCampaignRun(campaignId, "execute");
    }
  }
}

export async function OPTIONS() {
  return new Response(null, {
    status: 200,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    }
  });
}
