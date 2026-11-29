// ==================== Human-sounding typed text normalization ====================
// AI models frequently produce em/en dashes as stylized connectors. In public
// comments/replies/DMs that becomes a repeated robotic tell. Normalize dashes
// to ordinary human punctuation at the TYPED-TEXT boundary (never in prompts or
// logs). Legitimate hyphens in words and numeric ranges are preserved.

/** Repair common Windows-1252 mojibake forms of em/en dashes. */
function repairDashMojibake(text) {
    return String(text || '')
        .replace(/â€”|â€“|â€‘/gi, '—');
}

/**
 * Normalize em/en dashes to natural punctuation.
 * Examples:
 *   "KatMc — you can DM me"  -> "KatMc, you can DM me"
 *   "— Great point"           -> "Great point"
 *   "word—word"              -> "word, word"
 *   "2026–2027"              -> "2026-2027"
 */
export function normalizeTypedDashes(text) {
    let s = repairDashMojibake(text);
    // A dash after terminal punctuation is just a new sentence.
    s = s.replace(/([.!?])\s+[\u2014\u2013]\s+/g, '$1 ');
    // Spaced connector dash -> comma.
    s = s.replace(/\s+[\u2014\u2013]\s+/g, ', ');
    // Leading bullet-style dash -> remove (per line).
    s = s.replace(/(^|\n)\s*[\u2014\u2013]\s+/g, '$1');
    // Unspaced dash between words -> comma.
    s = s.replace(/([A-Za-zÀ-ÿ])[\u2014\u2013](?=[A-Za-zÀ-ÿ])/g, '$1, ');
    // Numeric range -> ordinary hyphen.
    s = s.replace(/(\d)[\u2014\u2013](\d)/g, '$1-$2');
    // Any remaining dash characters are noise in typed prose.
    s = s.replace(/[\u2014\u2013]/g, '');
    s = s.replace(/,\s*,+/g, ', ');
    s = s.replace(/[ \t]+([,.!?;:])/g, '$1');
    s = s.replace(/[ \t]{2,}/g, ' ');
    return s.trim();
}

export default normalizeTypedDashes;
