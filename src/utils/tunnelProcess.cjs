// ==================== Managed tunnel process utilities ====================
// Shared by the Node tunnel starters and tunnel-healer. Keeps exactly one
// cloudflared per local port, prevents spawn races, and provides health
// diagnostics for hung local listeners.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

function logTo(logger, level, message) {
  try { logger?.[level]?.(message); } catch { console.log(`[tunnel-process] ${message}`); }
}

function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

/** Return [{pid, creationDate, commandLine}] for cloudflared tunnels to a port. */
function listTunnelProcesses(port) {
  const p = Number(port);
  if (!Number.isInteger(p) || p <= 0) return [];
  try {
    if (process.platform === 'win32') {
      const script = [
        "$ErrorActionPreference='SilentlyContinue'",
        `$pattern = 'http://(127\\.0\\.0\\.1|localhost):${p}(\\s|$)'`,
        "Get-CimInstance Win32_Process | Where-Object { $_.Name -ieq 'cloudflared.exe' -and $_.CommandLine -match 'tunnel' -and $_.CommandLine -match $pattern } | Select-Object ProcessId,CreationDate,CommandLine | ConvertTo-Json -Compress",
      ].join('; ');
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (!out) return [];
      const parsed = JSON.parse(out);
      return (Array.isArray(parsed) ? parsed : [parsed]).map(x => ({
        pid: Number(x.ProcessId || x.pid),
        creationDate: x.CreationDate || x.creationDate || '',
        commandLine: String(x.CommandLine || x.commandLine || ''),
      })).filter(x => Number.isInteger(x.pid) && x.pid > 0);
    }
    const out = execFileSync('pgrep', ['-af', `cloudflared.*http://(127\\.0\\.0\\.1|localhost):${p}(\\s|$)`], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out.split(/\r?\n/).filter(Boolean).map(line => {
      const m = line.match(/^(\d+)\s+(.*)$/);
      return m ? { pid: Number(m[1]), creationDate: '', commandLine: m[2] } : null;
    }).filter(Boolean);
  } catch {
    return [];
  }
}

function listTunnelPids(port) {
  return listTunnelProcesses(port).map(x => x.pid);
}

function killPid(pid, logger = console) {
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore', timeout: 10000 });
    else process.kill(pid, 'SIGTERM');
    logTo(logger, 'warn', `[tunnel-process] Stopped duplicate cloudflared PID ${pid}`);
    return true;
  } catch (e) {
    logTo(logger, 'warn', `[tunnel-process] Failed to stop cloudflared PID ${pid}: ${e.message}`);
    return false;
  }
}

/** Kill duplicate cloudflared processes for a port, keeping the oldest. */
function cleanDuplicateTunnels(port, logger = console) {
  const processes = listTunnelProcesses(port)
    .filter(x => isProcessAlive(x.pid))
    .sort((a, b) => String(a.creationDate).localeCompare(String(b.creationDate)) || a.pid - b.pid);
  for (const extra of processes.slice(1)) killPid(extra.pid, logger);
  return processes[0] || null;
}

function lockPath(key) {
  const safe = String(key || 'global').replace(/[^a-z0-9_.-]+/gi, '_');
  return path.join(os.tmpdir(), `webfixx-${safe}.lock`);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** Read only the tail of a potentially huge text log. */
function readTextTail(file, maxBytes = 1024 * 1024) {
  try {
    const fd = fs.openSync(file, 'r');
    const stat = fs.fstatSync(fd);
    const size = Math.min(stat.size, Math.max(1024, Number(maxBytes) || 1024 * 1024));
    const start = stat.size - size;
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, start);
    fs.closeSync(fd);
    return buf.toString('utf8');
  } catch { return ''; }
}

/**
 * Cap a stopped tunnel's log before restart. Preserve recent trycloudflare URL
 * lines so URL discovery still works. Call only while the writer is stopped.
 */
function trimStoppedTunnelLog(file, { maxBytes = 1024 * 1024, maxLines = 3000 } = {}) {
  try {
    if (!fs.existsSync(file) || fs.statSync(file).size <= maxBytes) return false;
    const tail = readTextTail(file, Math.max(maxBytes * 2, 2 * 1024 * 1024));
    const lines = tail.split(/\r?\n/).filter(Boolean);
    const urlLines = lines.filter(l => /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.test(l)).slice(-20);
    const kept = lines.slice(-maxLines);
    const merged = [...new Set([...urlLines, ...kept])];
    fs.writeFileSync(file, merged.slice(-maxLines).join('\n') + '\n', 'utf8');
    return true;
  } catch { return false; }
}

/** Synchronous short lock used while cleaning/spawning a tunnel for one port. */
function acquirePortLock(port, { staleMs = 15000, waitMs = 5000 } = {}) {
  const file = lockPath(`cloudflared-${port}`);
  const end = Date.now() + waitMs;
  while (Date.now() < end) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), port }));
      fs.closeSync(fd);
      return { file, release() { try { fs.unlinkSync(file); } catch {} } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const old = readJson(file);
      if (!old || !isProcessAlive(old.pid) || Date.now() - Number(old.at || 0) > staleMs) {
        try { fs.unlinkSync(file); } catch {}
        continue;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
  throw new Error(`Timed out acquiring cloudflared lock for port ${port}`);
}

function hasBinary(bin) {
  try {
    if (process.platform === 'win32') execFileSync('where', [bin], { stdio: 'ignore', timeout: 5000 });
    else execFileSync('which', [bin], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch { return false; }
}

/**
 * Ensure exactly one cloudflared process targets this local port.
 * Returns { pid, started, processes }.
 */
function ensureSingleTunnel(port, { bin = 'cloudflared', logFile = null, logger = console } = {}) {
  const lock = acquirePortLock(port);
  try {
    const existing = cleanDuplicateTunnels(port, logger);
    if (existing) {
      logTo(logger, 'info', `[tunnel-process] Reusing cloudflared PID ${existing.pid} for port ${port}`);
      return { pid: existing.pid, started: false, processes: listTunnelProcesses(port) };
    }
    if (!hasBinary(bin)) throw new Error(`cloudflared binary not found: ${bin}`);
    const args = ['tunnel', '--url', `http://127.0.0.1:${port}`];
    if (logFile) {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      args.push('--logfile', logFile);
    }
    args.push('--loglevel', 'info');
    const proc = spawn(bin, args, { detached: true, stdio: 'ignore', windowsHide: true });
    proc.on('error', e => logTo(logger, 'warn', `[tunnel-process] cloudflared spawn error for port ${port}: ${e.message}`));
    try { proc.unref(); } catch {}
    logTo(logger, 'info', `[tunnel-process] Started cloudflared PID ${proc.pid} for port ${port}`);
    return { pid: proc.pid, started: true, processes: listTunnelProcesses(port) };
  } finally {
    lock.release();
  }
}

/** Stop all cloudflared processes for one port. Returns killed PIDs. */
function stopTunnelProcesses(port, logger = console) {
  const lock = acquirePortLock(port);
  const killed = [];
  try {
    for (const p of listTunnelProcesses(port)) if (isProcessAlive(p.pid) && killPid(p.pid, logger)) killed.push(p.pid);
    return killed;
  } finally { lock.release(); }
}

/** Listener PID + command line for a hung local service (diagnostics). */
function getListenerInfo(port) {
  try {
    if (process.platform === 'win32') {
      const script = [
        "$ErrorActionPreference='SilentlyContinue'",
        `$conn = Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen | Select-Object -First 1`,
        "if ($conn) { $p = Get-CimInstance Win32_Process -Filter \"ProcessId=$($conn.OwningProcess)\"; @{pid=$conn.OwningProcess; command=$p.CommandLine} | ConvertTo-Json -Compress }",
      ].join('; ');
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      return out ? JSON.parse(out) : null;
    }
    const out = execFileSync('sh', ['-c', `lsof -nP -iTCP:${Number(port)} -sTCP:LISTEN | awk 'NR>1 {print $2}' | head -1`], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out ? { pid: Number(out), command: '' } : null;
  } catch { return null; }
}

/**
 * Process-wide singleton lock with heartbeat. Returns null when another live
 * instance owns the lock; otherwise returns { pid, release, lockPath }.
 */
function acquireSingletonLock(name, { staleMs = 45000, heartbeatMs = 15000 } = {}) {
  const file = lockPath(name);
  const existing = readJson(file);
  if (existing && existing.pid !== process.pid && isProcessAlive(existing.pid)
      && Date.now() - Number(existing.at || 0) < staleMs) {
    return { acquired: false, pid: existing.pid, lockPath: file, startedAt: existing.startedAt || existing.at };
  }
  try {
    const payload = { pid: process.pid, at: Date.now(), startedAt: new Date().toISOString() };
    fs.writeFileSync(file, JSON.stringify(payload), { flag: 'wx' });
  } catch (e) {
    if (e.code === 'EEXIST') {
      const owner = readJson(file);
      if (owner && owner.pid !== process.pid && isProcessAlive(owner.pid)) {
        return { acquired: false, pid: owner.pid, lockPath: file, startedAt: owner.startedAt || owner.at };
      }
      try { fs.unlinkSync(file); } catch {}
      const payload = { pid: process.pid, at: Date.now(), startedAt: new Date().toISOString() };
      fs.writeFileSync(file, JSON.stringify(payload), { flag: 'wx' });
    } else throw e;
  }
  const heartbeat = () => {
    try {
      const tmp = `${file}.${process.pid}.tmp`;
      const current = readJson(file);
      if (current && current.pid !== process.pid) return;
      fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: Date.now(), startedAt: new Date().toISOString() }));
      fs.renameSync(tmp, file);
    } catch {}
  };
  const timer = setInterval(heartbeat, heartbeatMs);
  try { timer.unref(); } catch {}
  return {
    acquired: true,
    pid: process.pid,
    lockPath: file,
    release() {
      clearInterval(timer);
      try { const current = readJson(file); if (!current || current.pid === process.pid) fs.unlinkSync(file); } catch {}
    },
  };
}

module.exports = {
  listTunnelProcesses,
  listTunnelPids,
  cleanDuplicateTunnels,
  ensureSingleTunnel,
  stopTunnelProcesses,
  getListenerInfo,
  acquireSingletonLock,
  isProcessAlive,
  readTextTail,
  trimStoppedTunnelLog,
};
