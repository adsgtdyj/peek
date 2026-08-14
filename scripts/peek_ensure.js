#!/usr/bin/env node
/**
 * Claude Code SessionStart hook
 *   1. 确保 Peek 在跑：先 GET /ping，没通就 detached 启动 Peek.exe（Peek 有单实例锁，重复启动无害）
 *   2. 记录本会话的宿主窗口（往上找第一个有主窗口的祖先进程）到 ~/.peek/sessions.json，
 *      供 claude_hook.js 标注事件来源、供 Peek 判断"用户已回到那个窗口"
 */
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFile } = require('child_process');

const HOST = process.env.NOTIFIER_HOST || '127.0.0.1';
const PORT = Number(process.env.NOTIFIER_PORT || 47823);
const LOG_FILE = path.join(os.homedir(), '.peek', 'hook.log');
const SESSIONS_FILE = path.join(os.homedir(), '.peek', 'sessions.json');
const EXE_PATH_FILE = path.join(os.homedir(), '.peek', 'exe.txt');
const SESSION_TTL_MS = 3 * 24 * 60 * 60 * 1000;

// exe.txt 由 Peek 自己每次启动写入，是唯一可靠的来源：安装目录用户可改。
// 后面两条只是没跑过新版 Peek 时的默认位置兜底。
const EXE_CANDIDATES = [
  process.env.PEEK_EXE,
  readExePathFile(),
  path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Peek', 'Peek.exe'),
  path.join(process.env.PROGRAMFILES || '', 'Peek', 'Peek.exe'),
].filter(Boolean);

function readExePathFile() {
  try {
    return fs.readFileSync(EXE_PATH_FILE, 'utf8').trim();
  } catch (e) {
    return '';
  }
}

process.stdin.setEncoding('utf8');
let raw = '';
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => start(raw));
// stdin 没有输入时的兜底
setTimeout(() => start(raw), 1500).unref();
setTimeout(() => process.exit(0), 15000).unref();

let started = false;
function start(input) {
  if (started) return;
  started = true;

  let payload = {};
  try {
    payload = JSON.parse(input || '{}');
  } catch (e) {}

  let pending = 2;
  const done = () => {
    if (--pending === 0) process.exit(0);
  };

  ping((alive) => {
    if (alive) {
      log('ensure', 'already-running');
      return done();
    }
    launch();
    done();
  });

  recordHost(payload.session_id, done);
}

function ping(cb) {
  const req = http.request({ host: HOST, port: PORT, path: '/ping', method: 'GET', timeout: 800 }, (res) => {
    res.on('data', () => {});
    res.on('end', () => cb(res.statusCode === 200));
  });
  req.on('error', () => cb(false));
  req.on('timeout', () => {
    req.destroy();
    cb(false);
  });
  req.end();
}

function launch() {
  const exe = EXE_CANDIDATES.find((p) => {
    try {
      return fs.existsSync(p);
    } catch (e) {
      return false;
    }
  });
  if (!exe) {
    log('ensure', 'exe-not-found');
    return;
  }
  try {
    const child = spawn(exe, ['--autostart', '--by-hook'], { detached: true, stdio: 'ignore' });
    child.unref();
    log('ensure', `launched ${exe}`);
  } catch (e) {
    log('ensure', `launch-failed ${e.message}`);
  }
}

/**
 * 往上遍历进程链（node -> claude -> shell -> 终端宿主），找到第一个有主窗口的祖先。
 * 结果按 session_id 存盘：胶囊靠它知道"这条通知属于哪个窗口"。
 */
function recordHost(sessionId, done) {
  if (process.platform !== 'win32' || !sessionId) return done();

  const ps = `
    $ErrorActionPreference='SilentlyContinue';
    [Console]::OutputEncoding=[System.Text.Encoding]::UTF8;
    $procs=@{}; Get-CimInstance Win32_Process | ForEach-Object { $procs[[int]$_.ProcessId]=[int]$_.ParentProcessId };
    $wins=@{}; Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { $wins[[int]$_.Id]=$_ };
    $cur=${process.pid};
    for($i=0;$i -lt 15;$i++){
      if($wins.ContainsKey($cur)){ $w=$wins[$cur];
        Write-Output ('HOST|'+$cur+'|'+$w.ProcessName+'|'+[int64]$w.MainWindowHandle+'|'+$w.MainWindowTitle); break }
      if(-not $procs.ContainsKey($cur)){ break }
      $cur=$procs[$cur]; if(-not $cur){ break }
    }
  `;
  execFile(
    'powershell',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePs(ps)],
    { timeout: 10000, windowsHide: true },
    (err, stdout) => {
      if (err) {
        log('host', `resolve-failed ${err.message}`);
        return done();
      }
      const line = String(stdout || '')
        .split(/\r?\n/)
        .find((l) => l.startsWith('HOST|'));
      if (!line) {
        log('host', 'no-window-ancestor');
        return done();
      }
      const [, pid, proc, hwnd, ...rest] = line.trim().split('|');
      saveSession(sessionId, {
        pid: Number(pid),
        process: proc,
        hwnd: Number(hwnd),
        title: rest.join('|'),
        ts: Date.now(),
      });
      log('host', `${sessionId.slice(0, 6)} -> ${proc}#${pid}`);
      done();
    },
  );
}

function encodePs(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function saveSession(sessionId, info) {
  try {
    fs.mkdirSync(path.dirname(SESSIONS_FILE), { recursive: true });
    let all = {};
    try {
      all = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8')) || {};
    } catch (e) {}
    all[sessionId] = info;
    for (const [k, v] of Object.entries(all)) {
      if (!v || !v.ts || Date.now() - v.ts > SESSION_TTL_MS) delete all[k];
    }
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(all, null, 2));
  } catch (e) {
    log('host', `save-failed ${e.message}`);
  }
}

function log(outcome, detail) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} | ${outcome} | ${detail}\n`);
  } catch (e) {}
}
