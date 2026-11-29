import { NextResponse } from "next/server";
import logger from "../../../utils/logger.js";
import {
    getPlatformConfig,
    getWorkflow,
    getAIPrompt,
    getExtractor,
    MultiProviderAI
} from "./platforms.js";
import {
    getColumnIndexes,
    DOMHelpers,
    setCorsHeaders,
    launchBrowserWithSession,
    resolveSocialSession,
    executeWorkflow
} from '../_shared/routeHelper.js';
import workflowOps from '../_shared/workflowOps.js';
import { resolveCommentPolicy } from '../_shared/commentPolicy.js';

const { normalizeWorkflowOp, resolveWorkflowOps, pickWorkflowKey } = workflowOps;
import limitsCore from '../_shared/limitsCore.js';
const { operationConsumes, baseActionsForOperation, actionsForExecutedKeys, toLimitActions } = limitsCore;
import { checkActionAllowed, getPlatformLimits } from '../_shared/limits.js';
import { resolveAccountGate, accountGateError } from '../_shared/accountGate.js';
import { getAccountUsage, consumeAccountActions, updateAccountStatus } from '../_shared/hubUpdater.js';
import { fetchTaskData, updateTaskRow, runSearchInteractEngagement } from './routeHelper.js';
import { runGenericEngagement } from './platformHelper/genericRunner.js';
import { requireFeature } from '../../../utils/featureGate.js';
import { markTagsDone } from '../../campaign/_shared/pipelineUtils.js';
import { getMaxConcurrentTasks, getMaxConcurrentTasksSync } from '../../../utils/campaignConcurrency.js';
import { captureFailureDebug } from '../_shared/debugCapture.js';

export const maxDuration = 60;
export const dynamic = "force-dynamic";
export const runtime = 'nodejs';

// Fallback only — the live ceiling is the SETTINGS key MAX_CONCURRENT_TASKS
// (see campaignConcurrency.js). The gate reads the settings value per request.
const MAX_CONCURRENT_TASKS = getMaxConcurrentTasksSync();
const activeTasks = new Map();
logger.info(`[Search Interact] Concurrency limit: ${MAX_CONCURRENT_TASKS} (settings-driven)`);

export { processTask as processSearchInteractTask };

const RAW_OP_ACTIONS = {
    followuser: ["follow"],
    followfromsuggested: ["follow"],
    unfollowuser: ["unfollow"],
    interactwithpost: ["like", "comment"],
    interactwithvideo: ["like", "comment"],
    interactwithprofile: ["like"],
    engagewithnotifications: ["like", "comment"],
    followback: ["follow"],
    sendmessage: ["message"],
};

function mapOperationToActions(operation) {
    const raw = String(operation == null ? '' : operation).trim();
    if (raw.includes(',')) {
        const union = [];
        for (const seg of raw.split(',')) {
            for (const a of mapOperationToActions(seg.trim())) {
                if (!union.includes(a)) union.push(a);
            }
        }
        return union;
    }
    const op = raw.toLowerCase();
    if (op === "search-interact") return ["like", "comment", "follow"];
    if (op === "page-interact") return ["like", "follow"];
    if (op === "inbox-interact") return ["message"];
    if (op === "activities-interact") return ["like", "comment"];
    if (RAW_OP_ACTIONS[op]) return [...RAW_OP_ACTIONS[op]];
    return ["like"];
}

// ==================== Task Processing ====================

async function processTask(taskRow, columnIndexes) {
    // The sheet scheduler calls processTask(row, columnIndexes); the campaign
    // executor calls handler(taskPayload) with a plain object. Normalize both
    // shapes to a field getter.
    const get = (columnIndexes && typeof columnIndexes === 'object')
        ? (key => taskRow[columnIndexes[key]])
        : (key => (taskRow ? taskRow[key] : undefined));
        const taskId = get('taskId');
        const campaignId = get('campaignId') || null;
        const commentPolicy = await resolveCommentPolicy(
            { allowComments: get('allowComments'), requireAiForComments: get('requireAiForComments'), targetedComments: get('targetedComments') },
            { campaignId, log: logger, label: `search:${taskId}:policy` }
        );
        const allowComments = commentPolicy.allowComments;
        const requireAiForComments = commentPolicy.requireAiForComments;
        const targetedComments = commentPolicy.targetedComments;
        let browser = null;
    let page = null;
    let finalStatus = "FAILED";
    let results = [];
    let profileDir = null;
    let engagementSummary = null;
    // Success-only quota tally for this task ({ canonicalKey: count, total }).
    let quotaSummary = {};
    // Whether the TikTok engagement runner handled accounting (declared here so
    // the catch block can avoid double-consuming).
    let useEngagementRunner = false;

    try {
        logger.info(`[processTask] Starting task: ${taskId}`);

        const platform = get('platform')?.toLowerCase();
        const operationRaw = get('operation') || "";
        const operation = operationRaw.toLowerCase();
        const keyword = get('searchQuery');
        const cookieJSON = get('cookieJSON');
        const profileId = get('profileId') || get('accountId') || null;
        const socialStrategyPrompt = get('socialStrategyPrompt') || null;
        const maxRepliesPerPost = Math.max(1, parseInt(get('maxRepliesPerPost'), 10) || 30);

        // Batch mode: searchQueries array carries ALL keywords for this profile.
        // Falls back to the legacy single searchQuery.
        let searchQueries = [];
        const rawQueries = get('searchQueries');
        if (Array.isArray(rawQueries) && rawQueries.length > 0) {
            searchQueries = rawQueries.map(q => String(q || '').trim()).filter(Boolean);
        } else if (keyword) {
            searchQueries = [String(keyword).trim()].filter(Boolean);
        }

        if (!platform) throw new Error("Platform not specified");
        if (!operation) throw new Error("Operation not specified");
        if (!cookieJSON) throw new Error("No cookies found. Must login first via social/cookie/cookie-api-login");
        if (searchQueries.length === 0) throw new Error("No search queries provided");

        const engagementMode = get('engagementMode') === true || String(get('engagementMode') || '').toLowerCase() === 'true';
        const platformConfig = getPlatformConfig(platform);

        // Batch settings (campaign settings JSON keys, with safe defaults).
        const maxResultsPerKeyword = Math.max(1, parseInt(get('maxResultsPerKeyword'), 10) || 5);
        const interactionStopAfterHours = Math.max(0, parseFloat(get('interactionStopAfterHours')) || 0);

        // ACCOUNT-tier status gate — RATE_LIMITED blocks until windows roll
        // (auto-recover), CANCELLED always blocks. Runs before any launch.
        const statusGate = await resolveAccountGate(profileId, platform);
        if (statusGate.blocked) throw accountGateError(profileId, statusGate);

        // PLATFORM×ACCOUNT quota gate — only when this task actually performs
        // consuming actions (read/scrape runs never touch quota).
        // In batch/engagement mode the per-action gate lives INSIDE the runner
        // (checked before every like/comment/reply), so a pre-flight block on
        // 'like' alone would wrongly kill a run that could still comment.
        // --- Keith wiring (all non-TikTok platforms now verified-runner) ---
        // YouTube + X/Twitter + Facebook + Instagram + Quora + Reddit + Threads:
        // config-driven generic runner. TikTok keeps its custom runner.
        const GENERIC_PLATFORMS = ['youtube', 'twitter', 'facebook', 'instagram', 'quora', 'reddit', 'threads'];
        const consumes = operationConsumes(operationRaw, engagementMode);
        const useGenericRunner = consumes && engagementMode && GENERIC_PLATFORMS.includes(platform);
        useEngagementRunner = consumes && engagementMode && (platform === 'tiktok');
        if (consumes && !useEngagementRunner && !useGenericRunner) {
            const baseActions = engagementMode
                ? actionsForExecutedKeys([pickWorkflowKey(['interactWithVideo', 'interactWithPost'], platformConfig.workflows)].filter(Boolean), operationRaw)
                : baseActionsForOperation(operationRaw);
            const gateActions = toLimitActions(baseActions);
            const accountUsageData = profileId ? await getAccountUsage(profileId) : null;
            const accountUsage = accountUsageData?.interactionUsage || {};
            for (const action of gateActions) {
                const limit = await checkActionAllowed(platform, action, accountUsage);
                if (!limit.allowed) {
                    throw new Error(`Action '${action}' blocked by platform limits: ${limit.reason}`);
                }
            }
        }

        // Hybrid session: use Drive profile + identity if available
        try {
            let browserIdentity = null;
            let driveUrl = '';
            let resolvedProfileId = profileId;
            try { browserIdentity = get('browserIdentity') || null; } catch (_) {}
            try { driveUrl = get('driveUrl') || ''; } catch (_) {}
            try { resolvedProfileId = get('profileId') || get('accountId') || profileId; } catch (_) {}

            const sessionResult = await resolveSocialSession({
                cookies: cookieJSON,
                browserIdentity,
                driveUrl,
                profileId: resolvedProfileId,
                platform,
            }, undefined, { fullPage: true });
            browser = sessionResult.browser;
            page = sessionResult.page;
            profileDir = sessionResult.profileDir;
        } catch (e) {
            // Fallback to cookie-only if resolveSocialSession fails
            ({ browser, page } = await launchBrowserWithSession(cookieJSON, undefined, { fullPage: true }));
        }

        // ---- Engagement runner path (TikTok consuming batch) ----
        // Opens ONE session, loops ALL keywords × results with per-action
        // quota checks, closes once in finally. Replaces the per-keyword
        // task fan-out.
        if (useEngagementRunner) {
            logger.info(`[processTask] ${taskId}: engagement batch mode — ${searchQueries.length} keyword(s), cap=${maxResultsPerKeyword}/kw`);
            engagementSummary = await runSearchInteractEngagement(page, {
                platform,
                platformConfig,
                ai: MultiProviderAI,
                profileId,
                campaignId,
                keywords: searchQueries,
                maxResultsPerKeyword,
                maxRepliesPerPost,
                stopAfterHours: interactionStopAfterHours,
                socialStrategyPrompt,
                allowComments,
                allowComments,
                requireAiForComments,
                targetedComments,
                taskId,
            });
            results = engagementSummary.results || [];
            quotaSummary = engagementSummary.quota || {};

            // Persist per-account tag progress so a resumed run (next hourly
            // cycle) only processes tags that are still pending.
            try {
                await markTagsDone(campaignId, profileId, engagementSummary.completedKeywords || []);
            } catch (tagErr) {
                logger.warn(`[processTask] ${taskId}: tag status persist failed: ${tagErr.message}`);
            }

            // Rate-limited: account already marked RATE_LIMITED inside runner.
            // Treat as COMPLETED-with-stop so the campaign moves to the next
            // account (the hourly window rolls and the account auto-recovers).
            // USER PAUSE wins over every other classification. The runner stops
            // cleanly and sets pausedByUser; reporting COMPLETED here let the
            // orchestrator overwrite the sheet's `paused` status with completed.
            if (engagementSummary.pauseForAccountIssue || engagementSummary.stopType === 'logged_out') {
                // Account session is dead — pause the campaign so the user can
                // replace that account and resume. Never COMPLETED, never rest.
                finalStatus = "PAUSED";
                results.push({ status: 'paused', reason: 'account_logged_out', detail: engagementSummary.stopReason || 'logged_out' });
                logger.info(`[processTask] ${taskId}: ACCOUNT_LOGGED_OUT — campaign PAUSED for account replacement.`);
            } else if (engagementSummary.pausedByUser || engagementSummary.stopType === 'paused') {
                finalStatus = "PAUSED";
                results.push({ status: 'paused', reason: engagementSummary.stopReason || 'paused_by_user' });
                logger.info(`[processTask] ${taskId}: user pause — task PAUSED (progress saved, resources closed).`);
            } else if (engagementSummary.restDetected || engagementSummary.stopType === 'resting') {
                // A timed rest was written mid-run (network blip / orchestrator /
                // GAS). Stop as RESTING, never COMPLETED — preserve the existing
                // restUntil so GAS resumes on schedule.
                finalStatus = "RESTING";
                results.push({ status: 'resting', reason: engagementSummary.stopReason || 'engine_rest_detected' });
                logger.info(`[processTask] ${taskId}: REST_DETECTED — task RESTING (progress saved, resources closed, restUntil preserved).`);
            } else if (engagementSummary.stopType === 'hourly') {
                finalStatus = "COMPLETED";
                results.push({ status: 'rate_limited', reason: engagementSummary.stopReason, resumedNextCycle: true });
                logger.info(`[processTask] ${taskId}: hourly limit — stopping this run, account resumes next hour-cycle.`);
            } else if (engagementSummary.stopType === 'daily' || engagementSummary.stopType === 'monthly' || engagementSummary.stopType === 'yearly' || engagementSummary.stopType === 'cap') {
                finalStatus = "COMPLETED";
                results.push({ status: 'limit_reached', reason: engagementSummary.stopReason });
            } else if (engagementSummary.captchaFailed) {
                finalStatus = "FAILED";
                results.push({ status: 'captcha_failed' });
            } else if (engagementSummary.stopType === 'network_error' || (engagementSummary.engaged === 0 && engagementSummary.isNetworkError)) {
                finalStatus = "NETWORK_ERROR";
                results.push({ status: 'network_error', reason: engagementSummary.stopReason || 'network_navigation_failed', resumedNextCycle: true });
                logger.warn(`[processTask] ${taskId}: network error encountered — marked NETWORK_ERROR for cooldown rest.`);
            } else if ((engagementSummary.unresolvedKeywords || []).length > 0) {
                // Partial task: some keywords never settled. The task itself is
                // COMPLETED, but unresolved tags stay pending — surface a
                // network subresult so execute rests instead of completing.
                finalStatus = "COMPLETED";
                results.push({ status: 'network_error', reason: 'partial_unresolved_keywords', unresolvedKeywords: engagementSummary.unresolvedKeywords, resumedNextCycle: true });
                logger.warn(`[processTask] ${taskId}: ${(engagementSummary.unresolvedKeywords || []).length} keyword(s) unresolved — tags left pending, campaign will rest.`);
            } else if (engagementSummary.engaged === 0 && (engagementSummary.completedKeywords || []).length === 0 && engagementSummary.failed > 0) {
                finalStatus = "FAILED";
                results.push({ status: 'failed', reason: 'all_interactions_failed' });
                logger.warn(`[processTask] ${taskId}: 0 engagements achieved and interactions failed — marked FAILED.`);
            } else {
                finalStatus = "COMPLETED";
            }

            logger.info(`[processTask] Task ${taskId} completed: engaged=${engagementSummary.engaged}, failed=${engagementSummary.failed}, stop=${engagementSummary.stopType || 'none'}`);
        } else if (useGenericRunner) {
            // ---- Generic engagement path (YouTube/X) — config-driven, verified ----
            logger.info(`[processTask] ${taskId}: generic engagement batch (${platform}) — ${searchQueries.length} keyword(s), cap=${maxResultsPerKeyword}/kw`);
            engagementSummary = await runGenericEngagement(page, {
                platform, platformConfig, ai: MultiProviderAI, profileId, campaignId,
                keywords: searchQueries, maxResultsPerKeyword, maxRepliesPerPost,
                stopAfterHours: interactionStopAfterHours, socialStrategyPrompt, taskId,
                allowComments,
                requireAiForComments,
                targetedComments,
            });
            results = engagementSummary.results || [];
            quotaSummary = engagementSummary.quota || {};
            try { await markTagsDone(campaignId, profileId, engagementSummary.completedKeywords || []); } catch (e) { logger.warn(`[processTask] ${taskId}: tag status persist failed: ${e.message}`); }
            if (engagementSummary.pauseForAccountIssue || engagementSummary.stopType === 'logged_out') { finalStatus = "PAUSED"; results.push({ status: 'paused', reason: 'account_logged_out' }); }
            else if (engagementSummary.pausedByUser || engagementSummary.stopType === 'paused') { finalStatus = "PAUSED"; results.push({ status: 'paused', reason: engagementSummary.stopReason || 'paused_by_user' }); }
            else if (engagementSummary.restDetected || engagementSummary.stopType === 'resting') { finalStatus = "RESTING"; results.push({ status: 'resting', reason: engagementSummary.stopReason || 'engine_rest_detected' }); }
            else if (engagementSummary.stopType === 'daily' || engagementSummary.stopType === 'monthly' || engagementSummary.stopType === 'yearly' || engagementSummary.stopType === 'cap') finalStatus = "COMPLETED";
            else if (engagementSummary.stopType === 'network_error' || engagementSummary.isNetworkError) { finalStatus = "NETWORK_ERROR"; results.push({ status: 'network_error', reason: engagementSummary.stopReason || 'network_navigation_failed', resumedNextCycle: true }); }
            else if ((engagementSummary.unresolvedKeywords || []).length > 0) { finalStatus = "COMPLETED"; results.push({ status: 'network_error', reason: 'partial_unresolved_keywords', unresolvedKeywords: engagementSummary.unresolvedKeywords, resumedNextCycle: true }); }
            else if (engagementSummary.engaged === 0 && engagementSummary.failed > 0 && (engagementSummary.completedKeywords || []).length === 0) { finalStatus = "FAILED"; results.push({ status: 'failed', reason: 'all_interactions_failed' }); }
            else finalStatus = "COMPLETED";
            logger.info(`[processTask] Task ${taskId} completed: engaged=${engagementSummary.engaged}, failed=${engagementSummary.failed}, stop=${engagementSummary.stopType || 'none'}`);
        } else {
            // ---- Legacy linear workflow path (non-consuming or non-TikTok) ----
            // Still runs ALL keywords in ONE session (no browser reopen per keyword).
            let workflowKeys;
            if (engagementMode) {
                const base = pickWorkflowKey(['search'], platformConfig.workflows);
                const engage = pickWorkflowKey(['interactWithVideo', 'interactWithPost'], platformConfig.workflows);
                workflowKeys = [base, engage].filter(Boolean);
                logger.info(`[processTask] ${taskId}: engagement chain candidates resolved to [${workflowKeys.join(', ')}]`);
            }
            if (!workflowKeys || workflowKeys.length === 0) {
                workflowKeys = resolveWorkflowOps(operationRaw, platformConfig.workflows);
            }
            if (workflowKeys.length === 0) throw new Error(`No workflow resolved for operation: ${operationRaw}`);
            const workflows = workflowKeys.map(key => getWorkflow(platform, key));

            for (const kw of searchQueries) {
                const context = {
                    platform,
                    operation,
                    keyword: kw,
                    campaignId,
                    platformConfig,
                    socialStrategyPrompt,
                    allowComments,
                    requireAiForComments,
                    targetedComments,
                };

                let workflowResults = {};
                for (const workflow of workflows) {
                    const wfResult = await executeWorkflow(page, workflow, context, platformConfig, MultiProviderAI, requireAiForComments === true || String(requireAiForComments || '').toLowerCase() === 'true');
                    for (const [k, v] of Object.entries(wfResult.__quota || {})) {
                        quotaSummary[k] = (quotaSummary[k] || 0) + (Number(v) || 0);
                    }
                    Object.assign(workflowResults, wfResult);
                    if (workflow.extract) {
                        const extractor = getExtractor(platform, workflow.extract);
                        if (extractor && extractor.parseFunction) {
                            try {
                                const parseFunc = new Function('items', 'return (' + extractor.parseFunction + '\n)(items);');
                                const extracted = await page.$$eval(extractor.selector, parseFunc);
                                if (Array.isArray(extracted)) results.push(...extracted.map(e => ({ ...e, keyword: kw })));
                                logger.info(`[processTask] Extracted ${Array.isArray(extracted) ? extracted.length : 0} items after '${workflow.name}' for "${kw}"`);
                            } catch (e) {
                                logger.error(`[processTask] Extraction failed: ${e.message}`);
                            }
                        }
                    }
                }
            }

            finalStatus = "COMPLETED";

            // The engagement runner does its own success-only accounting; the
            // generic path consumes only actions VERIFIED by executeWorkflow.
            if (profileId && finalStatus === "COMPLETED" && !useEngagementRunner) {
                const counted = consumes ? await consumeAccountActions(profileId, quotaSummary) : {};
                if (Object.keys(counted).length) {
                    logger.info(`[processTask] ${taskId}: counted verified actions ${JSON.stringify(counted)}`);
                }
            }

            logger.info(`[processTask] Task ${taskId} completed successfully`);
        }

    } catch (error) {
        logger.error(`[processTask] Task ${taskId} failed: ${error.message}`);
        finalStatus = "FAILED";
        results = [{ error: error.message, timestamp: new Date().toISOString() }];
        // Partial-failure tasks still performed real actions before the error —
        // count and consume them (the runner already counted its own).
        for (const [k, v] of Object.entries(error.quota || {})) {
            quotaSummary[k] = (quotaSummary[k] || 0) + (Number(v) || 0);
        }
        const failedPid = get('profileId') || get('accountId');
        if (!useEngagementRunner && failedPid && Object.keys(quotaSummary).length) {
            await consumeAccountActions(failedPid, quotaSummary).catch((qErr) => {
                logger.warn(`[processTask] ${taskId}: partial quota write failed: ${qErr.message}`);
            });
        }

        // Mark account as rate limited if limits were hit
        if (error.message.includes("blocked by platform limits") && get('profileId')) {
            await updateAccountStatus(get('profileId'), "RATE_LIMITED");
        }
    } finally {
        // Centralized, failure-agnostic debug capture — runs while the page is
        // still open, best-effort, for any non-success outcome. Mirrors the
        // cookie-login debug behavior (sheet row + Drive HTML/screenshot + AI).
        if (finalStatus && finalStatus !== "COMPLETED" && finalStatus !== "PAUSED" && finalStatus !== "RESTING" && page) {
            try {
                await captureFailureDebug({
                    page,
                    identifier: taskId || get('profileId') || 'social-task',
                    taskId,
                    profileId: get('profileId') || get('accountId') || '',
                    platform: get('platform') || '',
                    operation: get('operation') || '',
                    stage: 'social-interact',
                    campaignId: get('campaignId') || '',
                    reason: (() => {
                        // Surface captcha explicitly — the solver left the TUX
                        // modal on-screen, so the HTML/screenshot + AI analysis
                        // capture the exact challenge (like the TikTok login debug).
                        const cr = (results || []).find(r => r && (r.status === 'captcha_failed' || r.reason === 'captcha_failed'));
                        if (cr) return 'captcha_failed';
                        return (results[0] && (results[0].error || results[0].reason)) || finalStatus;
                    })(),
                    error: results[0]?.error,
                    details: { results: results.slice(0, 5), status: finalStatus },
                    aiTimeoutMs: 12000,
                });
            } catch (dbgErr) {
                logger.warn(`[processTask] ${taskId}: failure debug capture failed: ${dbgErr.message}`);
            }
        }
        if (page) {
            try { await page.close(); } catch (e) { logger.warn(`[processTask] Error closing page: ${e.message}`); }
        }
        if (browser) {
            try { await browser.close(); } catch (e) { logger.warn(`[processTask] Error closing browser: ${e.message}`); }
        }
        // Delete only the unique per-launch profile copy (safe — the shared cache
        // in webfixx_profiles/<browserId> is kept for reuse). Chromium is already
        // closed, so no lock is held on this dir.
        if (profileDir && /__launch_\d+_\d+$/.test(profileDir)) {
            try { const fse = await import('fs-extra'); await fse.remove(profileDir); } catch (_) {}
        }

        // Campaign direct-execute tasks have no social-tasks sheet row —
        // updateTaskRow would fail with "Unable to parse range:
        // social-tasks!1:1" and a GAS "Invalid action" fallback. Skip it.
        if (get('directExecute')) {
            logger.info(`[processTask] directExecute task ${taskId} — skipping social-tasks row update`);
        } else {
            try {
                await updateTaskRow(taskId, {
                    status: finalStatus,
                    resultCount: results.length,
                    lastResult: JSON.stringify(results[results.length - 1] || { status: finalStatus }),
                    completedAt: new Date().toISOString()
                });
                logger.info(`[processTask] Updated task: ${taskId} -> ${finalStatus}`);
            } catch (updateError) {
                logger.error(`[processTask] Error updating task row: ${updateError.message}`);
            }
        }

        activeTasks.delete(taskId);
    }

    const quotaTotal = Object.entries(quotaSummary)
        .filter(([k]) => k !== 'total')
        .reduce((a, [, v]) => a + (Number(v) || 0), 0);
    return {
        taskId,
        status: finalStatus,
        resultCount: results.length,
        results,
        quota: { ...quotaSummary, total: quotaTotal },
        // execute-campaign's social dispatch checks these to stop the whole
        // campaign on a user pause. Without them the pause was invisible here.
        pausedByUser: finalStatus === "PAUSED",
        pauseForAccountIssue: !!(results || []).some(r => r && r.reason === 'account_logged_out'),
        restDetected: finalStatus === "RESTING",
        stopType: finalStatus === "PAUSED" ? 'paused' : (finalStatus === "RESTING" ? 'resting' : null),
    };
}

// ==================== API Handlers ====================

export async function POST(request) {
    try {
        const gate = await requireFeature('allowInteraction', 'social interaction');
        if (gate) return gate;
        const body = await request.json();
        const { action, taskId } = body;
        const maxConcurrent = await getMaxConcurrentTasks();

        logger.info(`[POST] Received: action=${action}`);

        // Status check (from social-tasks sheet)
        if (action === 'status' && taskId) {
            const taskData = await fetchTaskData(true);
            const headers = taskData[0];
            const columnIndexes = getColumnIndexes(headers);
            const row = taskData.slice(1).find(r => r[columnIndexes['taskId']] === taskId);

            if (row) {
                return setCorsHeaders(NextResponse.json({
                    taskId,
                    status: row[columnIndexes['status']],
                    lastResult: row[columnIndexes['lastResult']],
                    completedAt: row[columnIndexes['completedAt']],
                    resultCount: row[columnIndexes['resultCount']]
                }));
            }
            return setCorsHeaders(NextResponse.json({ error: "Task not found" }, { status: 404 }));
        }

        // Batch process pending tasks from social-tasks sheet (legacy)
        if (action === 'process') {
            const taskData = await fetchTaskData(true);
            const headers = taskData[0];
            const columnIndexes = getColumnIndexes(headers);
            const pendingTasks = taskData.slice(1).filter(r => r[columnIndexes['status']] === 'PENDING');

            logger.info(`[POST] Found ${pendingTasks.length} pending tasks`);

            const results = [];
            for (const taskRow of pendingTasks) {
                if (activeTasks.size >= maxConcurrent) {
                    logger.warn(`[POST] Reached concurrency limit`);
                    break;
                }

                const tid = taskRow[columnIndexes['taskId']];
                activeTasks.set(tid, true);

                processTask(taskRow, columnIndexes).catch(e => {
                    logger.error(`[POST] Uncaught error in task ${tid}: ${e.message}`);
                });

                results.push({ taskId: tid, status: "PROCESSING" });
            }

            return setCorsHeaders(NextResponse.json({
                message: "Tasks queued for processing",
                tasksQueued: results.length,
                tasks: results
            }));
        }

        // Direct execution (new - called from execute-campaign, no social-tasks sheet)
        if (action === 'execute') {
            const { task } = body;
            if (!task) {
                return setCorsHeaders(NextResponse.json({ error: "Missing task payload" }, { status: 400 }));
            }

            const taskId = task.taskId || ("direct-" + Math.random().toString(36).substring(2, 11));
            const headers = Object.keys(task);
            const columnIndexes = getColumnIndexes(headers);
            const taskRow = headers.map(h => task[h] !== undefined ? task[h] : '');

            // Enrich the task row with headers for processTask compatibility
            const enrichedTaskRow = [];
            for (const h of headers) {
                enrichedTaskRow[columnIndexes[h]] = task[h];
            }

            if (activeTasks.size >= maxConcurrent) {
                return setCorsHeaders(NextResponse.json({ error: "Concurrency limit reached" }, { status: 429 }));
            }

            activeTasks.set(taskId, true);
            const result = await processTask(enrichedTaskRow, columnIndexes);

            return setCorsHeaders(NextResponse.json({
                message: "Task executed",
                task: result
            }));
        }

        return setCorsHeaders(NextResponse.json({ error: "Invalid action" }, { status: 400 }));

    } catch (e) {
        logger.error(`[POST] Error: ${e.message}`);
        return setCorsHeaders(NextResponse.json({ error: e.message }, { status: 500 }));
    }
}

export async function OPTIONS(request) {
    return new Response(null, {
        status: 200,
        headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
        },
    });
}
