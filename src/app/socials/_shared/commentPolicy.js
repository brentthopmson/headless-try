// ==================== CENTRAL COMMENT POLICY ====================
// Single source of truth for the campaign comment toggles:
//   allowComments         — master switch; false disables every comment/reply action
//   requireAiForComments  — never post non-AI comment/reply/DM text
//   targetedComments      — AI screens targets before replying/messaging
//
// Every interaction entry point (search/page/activities/inbox/social-chain/
// workflow) resolves its policy through this module. Tasks created by
// execute-campaign carry the flags; older or sheet-driven tasks do not —
// for those we fall back to the campaign's SETTINGS row.

import logger from '../../../utils/logger.js';
import { getCampaignSettings } from '../../campaign/_shared/pipelineUtils.js';

const POLICY_CACHE_MS = 60 * 1000;
const policyCache = new Map();

/** Boolean-tolerant parse: true only for real true / "true" (case-insensitive). */
export function parseFlag(value) {
    return value === true || String(value ?? '').trim().toLowerCase() === 'true';
}

/**
 * Resolve both comment-policy flags for a task.
 * Explicit task values win (including an explicit false). Missing values fall
 * back to the campaign settings row, then to OFF/default.
 *
 * @param {object} source - task payload / opts
 * @param {object} options - { campaignId, log, label, applyAllowComments }
 *   applyAllowComments=false is used by DM/inbox flows: comments master OFF
 *   must not disable direct-message behavior.
 * @returns {Promise<{allowComments:boolean, gateComments:boolean, requireAiForComments:boolean, targetedComments:boolean, source:string}>}
 */
export async function resolveCommentPolicy(source = {}, options = {}) {
    const { campaignId = null, log = null, label = 'policy', applyAllowComments = true } = options;
    const has = (k) => Object.prototype.hasOwnProperty.call(source || {}, k) && source[k] !== undefined && source[k] !== null && String(source[k]).trim() !== '';
    const hasAllow = has('allowComments');
    const hasRequire = has('requireAiForComments');
    const hasTargeted = has('targetedComments');

    let settings = null;
    if ((!hasAllow || !hasRequire || !hasTargeted) && campaignId) {
        try {
            const cached = policyCache.get(campaignId);
            if (cached && (Date.now() - cached.at) < POLICY_CACHE_MS) {
                settings = cached.settings;
            } else {
                const result = await getCampaignSettings(campaignId);
                settings = result?.settings || null;
                // Legacy rows kept these toggles in the context column only.
                // Fall back there so an old campaign still honors its choices.
                if (settings) {
                    for (const key of ['allowComments', 'requireAiForComments', 'targetedComments']) {
                        if (settings[key] !== undefined) continue;
                        try {
                            const rawContext = result?.campaignRow?.[String(result.headers || []).findIndex(h => String(h).trim().toLowerCase() === 'context')];
                            const legacy = typeof rawContext === 'string' ? JSON.parse(rawContext) : rawContext;
                            if (legacy && legacy[key] !== undefined) settings[key] = legacy[key];
                        } catch {}
                    }
                }
                policyCache.set(campaignId, { at: Date.now(), settings });
            }
        } catch (e) {
            log?.warn?.(`[${label}] campaign settings fallback failed: ${e.message}`);
        }
    }

    // Existing campaigns have no allowComments key. Default ON so the master
    // switch is additive and never silently stops a currently-working campaign.
    const allowComments = hasAllow
        ? parseFlag(source.allowComments)
        : (settings && settings.allowComments !== undefined ? parseFlag(settings.allowComments) : true);
    const requireStored = hasRequire
        ? parseFlag(source.requireAiForComments)
        : parseFlag(settings?.requireAiForComments);
    const targetedStored = hasTargeted
        ? parseFlag(source.targetedComments)
        : parseFlag(settings?.targetedComments);
    const gateComments = applyAllowComments && !allowComments;
    const requireAiForComments = gateComments ? false : requireStored;
    const targetedComments = gateComments ? false : targetedStored;

    const sourceName = (hasAllow && hasRequire && hasTargeted) ? 'task' : (settings ? 'sheet' : 'default');
    log?.info?.(`[${label}] allowComments=${allowComments ? 'ON' : 'OFF'} requireAiForComments=${requireAiForComments ? 'ON' : 'OFF'} targetedComments=${targetedComments ? 'ON' : 'OFF'}${gateComments ? ' (comments disabled by master)' : ''} source=${sourceName}${campaignId ? ` campaign=${campaignId}` : ''}`);
    return { allowComments, gateComments, requireAiForComments, targetedComments, source: sourceName };
}

/** Synchronous convenience for places that already carry explicit flags. */
export function policyFromFlags(source = {}) {
    const allowComments = source.allowComments === undefined || source.allowComments === null || String(source.allowComments).trim() === ''
        ? true
        : parseFlag(source.allowComments);
    const gateComments = !allowComments;
    return {
        allowComments,
        gateComments,
        requireAiForComments: gateComments ? false : parseFlag(source.requireAiForComments),
        targetedComments: gateComments ? false : parseFlag(source.targetedComments),
        source: 'task',
    };
}

/** Base action names that produce public comments/replies (DMs excluded). */
export function isCommentAction(action) {
    const a = String(action || '').toLowerCase();
    return a === 'comment' || a === 'commentcomment' || a === 'commentstory';
}

export function canComment(policy, action = 'comment') {
    return !policy?.gateComments && !!policy?.allowComments && isCommentAction(action);
}

export default { resolveCommentPolicy, policyFromFlags, parseFlag, isCommentAction, canComment };
