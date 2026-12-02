const MONTH_DAY_RE = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/;
const MD_RE = /^(\d{1,2})[-/](\d{1,2})$/;
const REL_RE = /^(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks|mo|mon|month|months|y|yr|yrs|year|years)\s*(ago)?$/i;

function pad(n) { return String(n).padStart(2, '0'); }
function toIsoDate(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function daysBetween(a, b) {
  const ms = 24 * 60 * 60 * 1000;
  const da = new Date(a.getFullYear(), a.getMonth(), a.getDate());
  const db = new Date(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((db - da) / ms);
}
function ageTextFromDays(days) {
  if (days <= 0) return 'today';
  if (days === 1) return '1 day ago';
  if (days < 7) return `${days} days ago`;
  if (days < 14) return '1 week ago';
  if (days < 30) return `${Math.floor(days / 7)} weeks ago`;
  if (days < 60) return 'about 1 month ago';
  if (days < 365) return `about ${Math.floor(days / 30)} months ago`;
  if (days < 730) return 'about 1 year ago';
  return `about ${Math.floor(days / 365)} years ago`;
}

function parseRelative(raw, now) {
  const m = String(raw || '').trim().toLowerCase().match(REL_RE);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2];
  if (!Number.isFinite(n) || n < 0) return null;
  const d = new Date(now);
  if (/^s/.test(unit)) d.setSeconds(d.getSeconds() - n);
  else if (/^m(in)?/.test(unit)) d.setMinutes(d.getMinutes() - n);
  else if (/^h/.test(unit)) d.setHours(d.getHours() - n);
  else if (/^d/.test(unit)) d.setDate(d.getDate() - n);
  else if (/^w/.test(unit)) d.setDate(d.getDate() - n * 7);
  else if (/^mo/.test(unit)) d.setMonth(d.getMonth() - n);
  else if (/^y/.test(unit)) d.setFullYear(d.getFullYear() - n);
  else return null;
  return d;
}

export function normalizePostDate(rawInput, nowInput = new Date()) {
  const raw = String(rawInput || '').replace(/\u00b7/g, ' ').replace(/\s+/g, ' ').trim();
  const now = nowInput instanceof Date ? nowInput : new Date(nowInput);
  const safeNow = Number.isNaN(now.getTime()) ? new Date() : now;
  if (!raw) {
    return { raw: '', isoDate: '', ageText: 'unknown', isRecent: null, confidence: 'none' };
  }

  const cleaned = raw.replace(/^·\s*/, '').trim();
  let date = null;
  let confidence = 'low';

  if (/^just now$/i.test(cleaned)) { date = new Date(safeNow); confidence = 'high'; }
  if (!date && /^yesterday$/i.test(cleaned)) { date = new Date(safeNow); date.setDate(date.getDate() - 1); confidence = 'high'; }

  if (!date) {
    const rel = parseRelative(cleaned, safeNow);
    if (rel) { date = rel; confidence = 'high'; }
  }

  if (!date) {
    const ymd = cleaned.match(MONTH_DAY_RE);
    if (ymd) {
      const y = Number(ymd[1]), mo = Number(ymd[2]) - 1, da = Number(ymd[3]);
      const d = new Date(y, mo, da);
      if (d.getFullYear() === y && d.getMonth() === mo && d.getDate() === da) { date = d; confidence = 'high'; }
    }
  }

  if (!date) {
    const md = cleaned.match(MD_RE);
    if (md) {
      const mo = Number(md[1]) - 1, da = Number(md[2]);
      let y = safeNow.getFullYear();
      let d = new Date(y, mo, da);
      // If date is in the future by more than a day, assume previous year.
      if (d.getTime() - safeNow.getTime() > 24 * 60 * 60 * 1000) d = new Date(y - 1, mo, da);
      if (d.getMonth() === mo && d.getDate() === da) { date = d; confidence = 'medium'; }
    }
  }

  if (!date) {
    const parsed = Date.parse(cleaned);
    if (Number.isFinite(parsed)) {
      const d = new Date(parsed);
      if (!Number.isNaN(d.getTime()) && d.getFullYear() > 2000) { date = d; confidence = 'medium'; }
    }
  }

  if (!date) {
    return { raw: cleaned, isoDate: '', ageText: 'unknown', isRecent: null, confidence: 'none' };
  }

  const days = Math.max(0, daysBetween(date, safeNow));
  const ageText = ageTextFromDays(days);
  return {
    raw: cleaned,
    isoDate: toIsoDate(date),
    ageText,
    isRecent: days <= 2,
    confidence,
  };
}

export function buildPostDatePromptLine(rawInput, nowInput = new Date()) {
  const now = nowInput instanceof Date ? nowInput : new Date(nowInput);
  const safeNow = Number.isNaN(now.getTime()) ? new Date() : now;
  const n = normalizePostDate(rawInput, safeNow);
  const currentDate = toIsoDate(safeNow);
  if (!n.raw || n.ageText === 'unknown') {
    return `Post date: unknown (raw="${n.raw || 'n/a'}"; do not assume recency). Current date: ${currentDate}.`;
  }
  const recency = n.isRecent ? 'recent' : 'not recent';
  return `Post date: ${n.isoDate || n.raw} (${n.ageText}; ${recency}). Current date: ${currentDate}.`;
}
