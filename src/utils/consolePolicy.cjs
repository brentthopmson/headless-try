// ==================== Silent console policy ====================
// Silent mode is for unattended long-running production servers. Routine
// console output is discarded; only serious operational errors are retained in
// a small capped file. Visible/dev mode keeps the normal console behavior.

const fs = require('fs');
const path = require('path');

const ERROR_FILE = path.join(process.cwd(), 'logs', 'silent-error.log');
const MAX_ERROR_BYTES = 2 * 1024 * 1024;

function isSilent() {
  const flag = String(process.env.WEBFIXX_SILENT || '').trim().toLowerCase();
  if (flag === 'true' || flag === '1') return true;
  if (flag === 'false' || flag === '0') return false;
  return String(process.env.HEADLESS || '').toLowerCase() === 'true'
    && String(process.env.SHOW_BROWSER || '').toLowerCase() === 'false';
}

// Known noise that intentionally falls back to another auth/data path. It must
// not fill a silent server's disk or hide real errors among thousands of lines.
function isBenignLogMessage(value) {
  const text = String(value || '').toLowerCase();
  return text.includes('invalid_grant')
    || text.includes('refresh token is past its expires')
    || text.includes('googleTokenSource refresh token source=sheet')
    || text.includes('failed to get sheets api authentication client')
    || text.includes('googledrive auth')
    || text.includes('[google drive] failed to initialize client')
    || text.includes('unauthorized_client')
    || text.includes('no sheets auth client available');
}

function safeText(args) {
  return args.map(a => {
    if (typeof a === 'string') return a;
    if (a instanceof Error) return a.stack || a.message;
    try { return JSON.stringify(a); } catch { return String(a); }
  }).join(' ');
}

function rotateErrorFileIfNeeded() {
  try {
    if (!fs.existsSync(ERROR_FILE)) return;
    const stat = fs.statSync(ERROR_FILE);
    if (stat.size <= MAX_ERROR_BYTES) return;
    try { fs.copyFileSync(ERROR_FILE, `${ERROR_FILE}.1`); } catch {}
    fs.writeFileSync(ERROR_FILE, `[silent error log rotated] ${new Date().toISOString()}\n`, 'utf8');
  } catch {}
}

function appendSeriousError(...args) {
  try {
    fs.mkdirSync(path.dirname(ERROR_FILE), { recursive: true });
    rotateErrorFileIfNeeded();
    fs.appendFileSync(ERROR_FILE, `[ERROR] ${new Date().toISOString()} - ${safeText(args)}\n`, 'utf8');
  } catch {}
}

function installSilentConsole() {
  if (globalThis.__webfixxSilentConsoleInstalled) return isSilent();
  globalThis.__webfixxSilentConsoleInstalled = true;
  if (!isSilent()) return false;

  const noop = () => {};
  console.log = noop;
  console.info = noop;
  console.debug = noop;
  console.warn = noop;
  console.assert = noop;
  console.error = (...args) => {
    const text = safeText(args);
    if (!isBenignLogMessage(text)) appendSeriousError('[console]', text);
  };

  // Do not swallow uncaught failures — only make them inspectable after the
  // fact without writing to a hidden console window.
  process.on('uncaughtExceptionMonitor', err => appendSeriousError('[uncaughtException]', err?.stack || err?.message || err));
  process.on('unhandledRejection', reason => appendSeriousError('[unhandledRejection]', reason?.stack || reason?.message || reason));
  return true;
}

module.exports = { isSilent, isBenignLogMessage, appendSeriousError, installSilentConsole };
