const { app, BrowserWindow, Tray, Menu, screen, ipcMain, shell, nativeImage } = require('electron');
const path = require('path');
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const { exec, execFile, spawn } = require('child_process');

const PORT = 47823;
const MAX_HISTORY = 50;

const ARK_ENDPOINT = 'https://ark.cn-beijing.volces.com/api/v3/chat/completions';
const ARK_MODEL = 'ep-20260604101325-f2wcq';
const ARK_API_KEY = process.env.ARK_API_KEY || '';
const TRANSLATE_CACHE_FILE = path.join(os.homedir(), '.peek', 'title_translations.json');
const RELAY_CONFIG_FILE = path.join(os.homedir(), '.peek', 'relay_config.json');
const DEFAULT_RELAY_URL = 'http://127.0.0.1:8000';

function loadRelayConfig() {
  try {
    if (fs.existsSync(RELAY_CONFIG_FILE)) {
      return JSON.parse(fs.readFileSync(RELAY_CONFIG_FILE, 'utf8'));
    }
  } catch (e) {
    console.warn('[notifier] load relay config failed:', e.message);
  }
  return { relayUrl: DEFAULT_RELAY_URL, inviteCode: '' };
}

function saveRelayConfig(cfg) {
  try {
    const dir = path.dirname(RELAY_CONFIG_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(RELAY_CONFIG_FILE, JSON.stringify(cfg, null, 2));
    return true;
  } catch (e) {
    console.warn('[notifier] save relay config failed:', e.message);
    return false;
  }
}

let notifyWins = [];
let historyWin = null;
let settingsWin = null;
let tray = null;
const history = [];
let translationCache = loadTranslationCache();
const inflightTranslations = new Map();

function loadTranslationCache() {
  try {
    if (fs.existsSync(TRANSLATE_CACHE_FILE)) {
      return JSON.parse(fs.readFileSync(TRANSLATE_CACHE_FILE, 'utf8')) || {};
    }
  } catch (e) {
    console.warn('[notifier] load translation cache failed:', e.message);
  }
  return {};
}

function saveTranslationCache() {
  try {
    const dir = path.dirname(TRANSLATE_CACHE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(TRANSLATE_CACHE_FILE, JSON.stringify(translationCache, null, 2));
  } catch (e) {
    console.warn('[notifier] save translation cache failed:', e.message);
  }
}

function looksLikeChinese(s) {
  return /[一-鿿]/.test(s);
}

function translateTask(text) {
  if (inflightTranslations.has(text)) return inflightTranslations.get(text);

  const promise = new Promise((resolve) => {
    const cfg = loadRelayConfig();
    const hasRelay = cfg.inviteCode && cfg.relayUrl;

    // preferRelay 时优先走中转（即使有 ARK_API_KEY）
    if (cfg.preferRelay && hasRelay) {
      const base = cfg.relayUrl.replace(/\/+$/, '');
      doTranslate(text, `${base}/api/v3/chat/completions`, { 'X-Invite-Code': cfg.inviteCode }, resolve, 'deepseek-chat');
      return;
    }
    if (ARK_API_KEY) {
      doTranslate(text, ARK_ENDPOINT, { 'Authorization': `Bearer ${ARK_API_KEY}` }, resolve);
      return;
    }
    if (hasRelay) {
      const base = cfg.relayUrl.replace(/\/+$/, '');
      doTranslate(text, `${base}/api/v3/chat/completions`, { 'X-Invite-Code': cfg.inviteCode }, resolve, 'deepseek-chat');
      return;
    }
    resolve(null);
  });

  inflightTranslations.set(text, promise);
  promise.finally(() => inflightTranslations.delete(text));
  return promise;
}

// 最近一次翻译失败的具体原因（HTTP 状态码 / 网关原始报错 / 网络错误），供 relay:test 展示
let lastTranslateError = null;

function doTranslate(text, endpoint, extraHeaders, resolve, model) {
  // 中转模式必须传中转站支持的模型名（如 deepseek-chat，网关会映射）；
  // 方舟直连用 ep- 开头的 endpoint ID，中转站不认。
  const body = JSON.stringify({
    model: model || ARK_MODEL,
    messages: [
      {
        role: 'system',
        content: '你是任务标题翻译助手。将用户给的英文短语翻译为简洁、自然的中文（10 个汉字以内，尽量口语化，保留专有名词原文），只输出译文，不要引号、不要多余解释。',
      },
      { role: 'user', content: text },
    ],
    temperature: 0.2,
    max_tokens: 60,
  });

  const isHttps = endpoint.startsWith('https://');
  const mod = isHttps ? https : http;
  const req = mod.request(
    endpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        ...extraHeaders,
      },
      timeout: 5000,
    },
    (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const data = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode !== 200) {
          lastTranslateError = `HTTP ${res.statusCode}: ${data.slice(0, 200)}`;
          resolve(null);
          return;
        }
        try {
          const j = JSON.parse(data);
          const txt = j?.choices?.[0]?.message?.content?.trim() || '';
          if (!txt) lastTranslateError = 'HTTP 200 但响应缺少译文: ' + data.slice(0, 200);
          resolve(txt || null);
        } catch (e) {
          lastTranslateError = '响应不是合法 JSON: ' + data.slice(0, 200);
          resolve(null);
        }
      });
    },
  );
  req.on('error', (e) => {
    lastTranslateError = `网络错误: ${e.code || e.message}`;
    resolve(null);
  });
  req.on('timeout', () => {
    lastTranslateError = '请求超时（5s 无响应）';
    req.destroy();
    resolve(null);
  });
  req.write(body);
  req.end();
}

async function ensureTranslated(evt) {
  const original = evt.task;
  if (!original || looksLikeChinese(original)) return;

  const cached = translationCache[original];
  if (cached) {
    updateEventTask(evt.id, cached, original);
    return;
  }

  const translated = await translateTask(original);
  if (translated) {
    translationCache[original] = translated;
    saveTranslationCache();
    updateEventTask(evt.id, translated, original);
  }
}

function updateEventTask(id, newTask, originalTask) {
  const item = history.find((h) => h.id === id);
  if (item) {
    item.task = newTask;
    item.originalTask = originalTask;
  }
  for (const win of notifyWins) {
    if (!win || win.isDestroyed()) continue;
    win.webContents.send('event:update', { id, task: newTask, originalTask });
  }
  if (historyWin && !historyWin.isDestroyed()) {
    historyWin.webContents.send('history:update', { id, task: newTask, originalTask });
  }
}


function createNotifyWindowFor(display) {
  const { workArea } = display;
  const winWidth = 720;
  const winHeight = 600;

  const win = new BrowserWindow({
    width: winWidth,
    height: winHeight,
    x: Math.floor(workArea.x + (workArea.width - winWidth) / 2),
    y: workArea.y,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    skipTaskbar: true,
    focusable: false,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
    },
  });

  win.setAlwaysOnTop(true, 'screen-saver');
  win.setIgnoreMouseEvents(true, { forward: true });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  win.once('ready-to-show', () => {
    win.showInactive();
  });

  return win;
}

function rebuildNotifyWindows() {
  for (const win of notifyWins) {
    if (!win.isDestroyed()) {
      hoveringWins.delete(win.id);
      stopHoverWatchdog(win.id);
      try { win.close(); } catch (e) {}
    }
  }
  notifyWins = [];

  const displays = screen.getAllDisplays();
  console.log(`[notifier] displays count = ${displays.length}`);
  const primaryId = screen.getPrimaryDisplay().id;
  for (const display of displays) {
    try {
      const win = createNotifyWindowFor(display);
      notifyWins.push(win);
      console.log(`[notifier] window on display=${display.id} primary=${display.id === primaryId} x=${win.getBounds().x}`);
    } catch (e) {
      console.warn('[notifier] create window for display failed:', e.message);
    }
  }
}

function getNotifyWinByWebContents(webContents) {
  return BrowserWindow.fromWebContents(webContents);
}

function createHistoryWindow() {
  if (historyWin && !historyWin.isDestroyed()) {
    historyWin.show();
    historyWin.focus();
    return;
  }
  historyWin = new BrowserWindow({
    width: 520,
    height: 640,
    title: '任务通知历史',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
    },
  });
  historyWin.loadFile(path.join(__dirname, 'renderer', 'history.html'));
  historyWin.on('closed', () => (historyWin = null));

  historyWin.webContents.on('did-finish-load', () => {
    historyWin.webContents.send('history:init', history);
  });
}

function createSettingsWindow() {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.show();
    settingsWin.focus();
    return;
  }
  settingsWin = new BrowserWindow({
    width: 500,
    height: 480,
    title: '设置',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
    },
  });
  settingsWin.loadFile(path.join(__dirname, 'renderer', 'settings.html'));
  settingsWin.on('closed', () => (settingsWin = null));
}

function isAutoLaunchEnabled() {
  if (process.platform !== 'win32') return false;
  return app.getLoginItemSettings({ path: process.execPath, args: ['--autostart'] }).openAtLogin;
}

function setAutoLaunch(enabled) {
  if (process.platform !== 'win32') return;
  app.setLoginItemSettings({
    openAtLogin: enabled,
    path: process.execPath,
    args: ['--autostart'],
  });
}

function rebuildTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '设置', click: () => createSettingsWindow() },
      { label: '查看历史', click: () => createHistoryWindow() },
      { type: 'separator' },
      {
        label: '重启 Peek',
        click: () => {
          // 0.1.16：通知窗口偶尔卡死（托盘在但不弹胶囊）时的最可靠兜底——
          // relaunch + exit 整进程重启，自动开机启动/托盘/hook 都不受影响
          console.log('[notifier] manual restart requested');
          app.relaunch();
          app.exit(0);
        },
      },
      { type: 'separator' },
      { label: '退出', role: 'quit' },
    ]),
  );
}

function createTray() {
  const iconPath = path.join(__dirname, 'assets', 'tray.png');
  let image;
  try {
    image = nativeImage.createFromPath(iconPath);
    if (image.isEmpty()) throw new Error('empty tray image');
  } catch (e) {
    image = nativeImage.createFromDataURL(
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAQAAAC1+jfqAAAAY0lEQVR4nGNgGAWjYBSMglEwCkbBKBgFo2AUDBrACgIsDAxsDAwMLDA2CxwzGQMDIwMDMxwzM8AZTFAaLI4CmBiZ/9MYGRgYWKA0M4LNBLYFTLPAaSbG/wxMTNjMoBBAAA==',
    );
  }
  tray = new Tray(image);
  tray.setToolTip('AI 任务通知');
  rebuildTrayMenu();
  tray.on('click', () => createHistoryWindow());
}

function pushEvent(evt) {
  const enriched = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ts: Date.now(),
    source: evt.source || 'unknown',
    task: evt.task || '(未命名任务)',
    status: evt.status || 'info',
    sourceApp: evt.sourceApp || '',
    sourcePid: evt.sourcePid || null,
    sourceHwnd: evt.sourceHwnd || null,
    sourceSession: evt.sourceSession || null,
    message: evt.message || '',
  };
  history.unshift(enriched);
  if (history.length > MAX_HISTORY) history.length = MAX_HISTORY;

  console.log(`[notifier] event: ${enriched.source} / ${enriched.task} / ${enriched.status}`);

  for (const win of notifyWins) {
    if (!win || win.isDestroyed()) continue;
    try {
      if (!win.isVisible()) win.showInactive();
      win.setAlwaysOnTop(true, 'screen-saver');
      win.moveTop();
      win.webContents.send('event:new', enriched);
    } catch (e) {
      console.warn('[notifier] show/raise failed:', e.message);
    }
  }
  if (historyWin && !historyWin.isDestroyed()) {
    historyWin.webContents.send('history:add', enriched);
  }

  ensureTranslated(enriched).catch((e) => console.warn('[notifier] translate failed:', e.message));
}

function startHttpServer() {
  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    if (req.method === 'GET' && req.url === '/ping') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, version: app.getVersion() }));
    }

    if (req.method === 'POST' && req.url === '/event') {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        try {
          const body = Buffer.concat(chunks).toString('utf8');
          const payload = JSON.parse(body || '{}');
          pushEvent(payload);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
      });
      return;
    }

    if (req.method === 'POST' && (req.url === '/session-active' || req.url === '/session-ended')) {
      const route = req.url;
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        let sessionId = null;
        try {
          sessionId = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}').sessionId || null;
        } catch (e) {}
        if (route === '/session-active') {
          onSessionActive(sessionId);
        } else {
          onSessionEnded(sessionId);
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`[notifier] HTTP listening on http://127.0.0.1:${PORT}`);
  });
}

const hoverWatchdogs = new Map();
const hoveringWins = new Set();

function setPassthrough(win, passthrough) {
  win.setIgnoreMouseEvents(passthrough, { forward: true });
}

// 兜底:渲染层若漏发 mouseleave(胶囊在光标下被移除时浏览器不补发),
// 靠光标是否还在窗口内强制恢复穿透,避免整窗变成吞点击的遮罩。
function stopHoverWatchdog(winId) {
  const t = hoverWatchdogs.get(winId);
  if (t) {
    clearInterval(t);
    hoverWatchdogs.delete(winId);
  }
}

function startHoverWatchdog(win) {
  stopHoverWatchdog(win.id);
  const timer = setInterval(() => {
    if (win.isDestroyed()) {
      hoveringWins.delete(win.id);
      stopHoverWatchdog(win.id);
      return;
    }
    const p = screen.getCursorScreenPoint();
    const b = win.getBounds();
    const inside = p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;
    if (!inside) {
      hoveringWins.delete(win.id);
      setPassthrough(win, true);
      stopHoverWatchdog(win.id);
    }
  }, 400);
  hoverWatchdogs.set(win.id, timer);
}

ipcMain.on('capsule:hover', (e, hovering) => {
  const win = getNotifyWinByWebContents(e.sender);
  if (!win || win.isDestroyed()) return;
  if (hovering) {
    hoveringWins.add(win.id);
    setPassthrough(win, false);
    startHoverWatchdog(win);
  } else {
    hoveringWins.delete(win.id);
    setPassthrough(win, true);
    stopHoverWatchdog(win.id);
  }
});

ipcMain.on('capsule:mouse-region', (e, _hasCapsules) => {
  const win = getNotifyWinByWebContents(e.sender);
  if (!win || win.isDestroyed()) return;
  // 默认点击穿透;胶囊本身的 mouseenter 会切到不穿透让胶囊可点。
  // 不能因为有胶囊就把整窗设成不穿透,那会吞掉窗口区域内其他应用的点击。
  setPassthrough(win, !hoveringWins.has(win.id));
});

ipcMain.on('capsule:click', (_e, evt) => {
  if (!evt) return;
  if (evt.sourceHwnd) {
    focusWindow(evt.sourceHwnd);
    return;
  }
  if (evt.sourceApp) focusApp(evt.sourceApp);
});

ipcMain.on('history:request', (e) => {
  e.sender.send('history:init', history);
});

function focusApp(appHint) {
  if (!appHint) return;
  if (process.platform !== 'win32') {
    shell.openPath(appHint).catch(() => {});
    return;
  }
  const psScript = `
    $ErrorActionPreference='SilentlyContinue';
    Add-Type @"
      using System;
      using System.Runtime.InteropServices;
      public class Win32 {
        [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int n);
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
      }
"@;
    $hint = '${appHint.replace(/'/g, "''")}';
    $procs = Get-Process | Where-Object {
      $_.MainWindowHandle -ne 0 -and (
        $_.ProcessName -like "*$hint*" -or $_.MainWindowTitle -like "*$hint*"
      )
    };
    if ($procs) {
      $p = $procs | Select-Object -First 1;
      [Win32]::ShowWindowAsync($p.MainWindowHandle, 9) | Out-Null;
      [Win32]::SetForegroundWindow($p.MainWindowHandle) | Out-Null;
    }
  `;
  exec(
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "${psScript.replace(/"/g, '\\"').replace(/\n/g, ' ')}"`,
    (err) => {
      if (err) console.warn('[notifier] focus failed:', err.message);
    },
  );
}

function focusWindow(hwnd) {
  if (process.platform !== 'win32' || !hwnd) return;
  const ps = `
    $ErrorActionPreference='SilentlyContinue';
    Add-Type @"
      using System;
      using System.Runtime.InteropServices;
      public class Win32b {
        [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int n);
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
      }
"@;
    $h=[IntPtr]${Math.trunc(hwnd)};
    [Win32b]::ShowWindowAsync($h, 9) | Out-Null;
    [Win32b]::SetForegroundWindow($h) | Out-Null;
  `;
  execFile(
    'powershell',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePs(ps)],
    { windowsHide: true },
    (err) => {
      if (err) console.warn('[notifier] focus hwnd failed:', err.message);
    },
  );
}

// ===== 前台窗口监视：用户回到通知所属的窗口就收起胶囊 =====
// 一条常驻 PowerShell 只在前台窗口"发生变化"时输出一行，避免 Node 侧轮询和反复 spawn。
// 只在切换时上报是关键：胶囊弹出时目标窗口本来就在前台的情况不该立刻消失。
let fgWatcher = null;
let fgRestartTimer = null;

function startForegroundWatcher() {
  if (process.platform !== 'win32' || fgWatcher) return;
  const ps = `
    $ErrorActionPreference='SilentlyContinue';
    [Console]::OutputEncoding=[System.Text.Encoding]::UTF8;
    Add-Type @"
      using System;
      using System.Runtime.InteropServices;
      public class PeekFG {
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
      }
"@;
    $last='';
    while($true){
      $h=[PeekFG]::GetForegroundWindow(); $wpid=0;
      [PeekFG]::GetWindowThreadProcessId($h,[ref]$wpid) | Out-Null;
      $key=[string][int64]$h + '|' + $wpid;
      if($key -ne $last){
        $last=$key;
        $p=Get-Process -Id $wpid -ErrorAction SilentlyContinue;
        $name=''; if($p){ $name=$p.ProcessName }
        Write-Output ('FG|' + [int64]$h + '|' + $wpid + '|' + $name);
      }
      Start-Sleep -Milliseconds 600
    }
  `;
  try {
    fgWatcher = spawn(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePs(ps)],
      { windowsHide: true },
    );
  } catch (e) {
    console.warn('[notifier] foreground watcher spawn failed:', e.message);
    return;
  }

  let buf = '';
  fgWatcher.stdout.setEncoding('utf8');
  fgWatcher.stdout.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('FG|')) continue;
      const [, hwnd, pid, name] = line.trim().split('|');
      onForegroundChange({ hwnd: Number(hwnd), pid: Number(pid), process: name || '' });
    }
  });
  fgWatcher.on('exit', () => {
    fgWatcher = null;
    if (fgRestartTimer) return;
    fgRestartTimer = setTimeout(() => {
      fgRestartTimer = null;
      startForegroundWatcher();
    }, 5000);
  });
}

function stopForegroundWatcher() {
  if (fgRestartTimer) {
    clearTimeout(fgRestartTimer);
    fgRestartTimer = null;
  }
  if (fgWatcher) {
    try {
      fgWatcher.kill();
    } catch (e) {}
    fgWatcher = null;
  }
}

function onForegroundChange(fg) {
  for (const win of notifyWins) {
    if (!win || win.isDestroyed()) continue;
    try {
      win.webContents.send('foreground:change', fg);
    } catch (e) {}
  }
}

function encodePs(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

// ===== 按会话收起 + 全部会话关闭后自动退出 =====
// 前台窗口那套只能认到"顶层窗口"，同一个 Cursor 窗口里的多个终端标签各跑一个会话时无从区分。
// 这里靠 Claude 的 UserPromptSubmit：你在哪个会话里敲了回复，就收起那个会话的胶囊。
function onSessionActive(sessionId) {
  if (!sessionId) return;
  for (const win of notifyWins) {
    if (!win || win.isDestroyed()) continue;
    try {
      win.webContents.send('session:active', sessionId);
    } catch (e) {}
  }
}

const launchedByHook = process.argv.includes('--by-hook');
const IDLE_QUIT_DELAY_MS = 6000;
let idleQuitTimer = null;

function onSessionEnded(sessionId) {
  onSessionActive(sessionId);
  if (!launchedByHook) return;
  // SessionEnd 触发时退出中的那个 claude.exe 还活着（Claude 会等钩子跑完），延后再数。
  if (idleQuitTimer) clearTimeout(idleQuitTimer);
  idleQuitTimer = setTimeout(() => {
    idleQuitTimer = null;
    countClaudeProcesses((n) => {
      if (n === 0) {
        console.log('[notifier] no claude session left, quitting');
        app.quit();
      }
    });
  }, IDLE_QUIT_DELAY_MS);
}

function countClaudeProcesses(cb) {
  if (process.platform !== 'win32') return cb(null);
  const ps = `@(Get-Process -Name claude -ErrorAction SilentlyContinue).Count`;
  execFile(
    'powershell',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePs(ps)],
    { timeout: 8000, windowsHide: true },
    (err, stdout) => {
      if (err) return cb(null);
      const n = parseInt(String(stdout).trim(), 10);
      cb(Number.isFinite(n) ? n : null);
    },
  );
}

// ===== Claude Code 一键接入 =====
const CLAUDE_HOOK_BUNDLED = path.join(__dirname, 'scripts', 'claude_hook.js');
const CLAUDE_JUDGE_BUNDLED = path.join(__dirname, 'scripts', 'judge.js');
const CLAUDE_ENSURE_BUNDLED = path.join(__dirname, 'scripts', 'peek_ensure.js');
const CLAUDE_SESSION_BUNDLED = path.join(__dirname, 'scripts', 'peek_session.js');
const PEEK_DIR = path.join(os.homedir(), '.peek');
const CLAUDE_HOOK_INSTALLED = path.join(PEEK_DIR, 'claude_hook.js');
const CLAUDE_JUDGE_INSTALLED = path.join(PEEK_DIR, 'judge.js');
const CLAUDE_ENSURE_INSTALLED = path.join(PEEK_DIR, 'peek_ensure.js');
const CLAUDE_SESSION_INSTALLED = path.join(PEEK_DIR, 'peek_session.js');
const CLAUDE_SETTINGS_PATH = path.join(os.homedir(), '.claude', 'settings.json');
const CLAUDE_EVENTS = [
  'Stop',
  'Notification',
  'PermissionRequest',
  'SessionStart',
  'UserPromptSubmit',
  'SessionEnd',
];
// Claude Code 2.1.x 不再发 Notification/permission_prompt，授权弹窗改走 PermissionRequest 事件。
// 三个事件的 matcher 都用通配符：空串是旧写法，'*' 在 2.1.143 里明确等价于「全部匹配」。
// SessionStart 走 peek_ensure.js：拉起 Peek + 记录本会话的宿主窗口。
// UserPromptSubmit / SessionEnd 走 peek_session.js：按会话收起胶囊 + 全部关闭后自动退出。
const CLAUDE_EVENT_MATCHER = {
  Stop: '',
  Notification: '*',
  PermissionRequest: '*',
  SessionStart: '',
  UserPromptSubmit: '',
  SessionEnd: '',
};
const FIRST_RUN_FLAG = path.join(PEEK_DIR, 'first-run.done');
const EXE_PATH_FILE = path.join(PEEK_DIR, 'exe.txt');

function ensurePeekDir() {
  if (!fs.existsSync(PEEK_DIR)) fs.mkdirSync(PEEK_DIR, { recursive: true });
}

// 安装目录用户可改（本机就装在 D:\软件\peek），SessionStart 钩子没法猜，
// 所以每次启动把真实 exe 路径落盘给 peek_ensure.js 用。
function recordExePath() {
  if (!app.isPackaged) return;
  try {
    ensurePeekDir();
    fs.writeFileSync(EXE_PATH_FILE, app.getPath('exe'), 'utf8');
  } catch (e) {
    console.warn('[notifier] record exe path failed:', e.message);
  }
}

function extractClaudeHook() {
  ensurePeekDir();
  fs.writeFileSync(CLAUDE_HOOK_INSTALLED, fs.readFileSync(CLAUDE_HOOK_BUNDLED));
  // claude_hook.js require('./judge')，必须同目录释放，否则 hook 会挂
  fs.writeFileSync(CLAUDE_JUDGE_INSTALLED, fs.readFileSync(CLAUDE_JUDGE_BUNDLED));
  fs.writeFileSync(CLAUDE_ENSURE_INSTALLED, fs.readFileSync(CLAUDE_ENSURE_BUNDLED));
  fs.writeFileSync(CLAUDE_SESSION_INSTALLED, fs.readFileSync(CLAUDE_SESSION_BUNDLED));
}

function readClaudeSettings() {
  if (!fs.existsSync(CLAUDE_SETTINGS_PATH)) return {};
  const raw = fs.readFileSync(CLAUDE_SETTINGS_PATH, 'utf8');
  return JSON.parse(raw);
}

function writeClaudeSettingsWithBackup(obj) {
  const dir = path.dirname(CLAUDE_SETTINGS_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(CLAUDE_SETTINGS_PATH)) {
    fs.copyFileSync(CLAUDE_SETTINGS_PATH, `${CLAUDE_SETTINGS_PATH}.peek-backup-${Date.now()}`);
  }
  fs.writeFileSync(CLAUDE_SETTINGS_PATH, JSON.stringify(obj, null, 2));
}

function hookRefersPeek(h) {
  return (
    h &&
    typeof h.command === 'string' &&
    (h.command.includes('claude_hook.js') ||
      h.command.includes('peek_ensure.js') ||
      h.command.includes('peek_session.js'))
  );
}

function isClaudeConnected() {
  try {
    const obj = readClaudeSettings();
    const hooks = obj.hooks || {};
    for (const ev of CLAUDE_EVENTS) {
      for (const entry of hooks[ev] || []) {
        for (const h of entry.hooks || []) {
          if (hookRefersPeek(h)) return true;
        }
      }
    }
    return false;
  } catch (e) {
    return false;
  }
}

function isEventHooked(ev) {
  try {
    const hooks = readClaudeSettings().hooks || {};
    for (const entry of hooks[ev] || []) {
      for (const h of entry.hooks || []) {
        if (hookRefersPeek(h)) return true;
      }
    }
    return false;
  } catch (e) {
    return false;
  }
}

function claudeConnect() {
  extractClaudeHook();
  const obj = readClaudeSettings();
  if (!obj.hooks) obj.hooks = {};
  const hookCmd = `node "${CLAUDE_HOOK_INSTALLED}"`;
  const ensureCmd = `node "${CLAUDE_ENSURE_INSTALLED}"`;
  const sessionCmd = `node "${CLAUDE_SESSION_INSTALLED}"`;
  for (const ev of CLAUDE_EVENTS) {
    const matcher = CLAUDE_EVENT_MATCHER[ev] ?? '';
    const cmd =
      ev === 'SessionStart'
        ? ensureCmd
        : ev === 'UserPromptSubmit' || ev === 'SessionEnd'
          ? sessionCmd
          : hookCmd;
    if (!Array.isArray(obj.hooks[ev])) obj.hooks[ev] = [];

    // 先把 Peek 的 hook 从所有 entry 摘掉，避免换 matcher 后留下重复注册
    for (const e of obj.hooks[ev]) {
      if (e && Array.isArray(e.hooks)) e.hooks = e.hooks.filter((h) => !hookRefersPeek(h));
    }
    obj.hooks[ev] = obj.hooks[ev].filter((e) => e && Array.isArray(e.hooks) && e.hooks.length > 0);

    let entry = obj.hooks[ev].find((e) => e && e.matcher === matcher);
    if (!entry) {
      entry = { matcher, hooks: [] };
      obj.hooks[ev].push(entry);
    }
    if (!Array.isArray(entry.hooks)) entry.hooks = [];
    entry.hooks.push({ type: 'command', command: cmd });
  }
  writeClaudeSettingsWithBackup(obj);
  return { ok: true, hookPath: CLAUDE_HOOK_INSTALLED };
}

function claudeDisconnect() {
  const obj = readClaudeSettings();
  if (!obj.hooks) return { ok: true, removed: 0 };
  let removed = 0;
  for (const ev of CLAUDE_EVENTS) {
    if (!Array.isArray(obj.hooks[ev])) continue;
    for (const entry of obj.hooks[ev]) {
      if (!entry || !Array.isArray(entry.hooks)) continue;
      const before = entry.hooks.length;
      entry.hooks = entry.hooks.filter((h) => !hookRefersPeek(h));
      removed += before - entry.hooks.length;
    }
    obj.hooks[ev] = obj.hooks[ev].filter((e) => e && Array.isArray(e.hooks) && e.hooks.length > 0);
    if (obj.hooks[ev].length === 0) delete obj.hooks[ev];
  }
  writeClaudeSettingsWithBackup(obj);
  return { ok: true, removed };
}

ipcMain.handle('app:version', () => app.getVersion());

// 0.1.16：开机启动从托盘菜单迁到设置页
ipcMain.handle('autolaunch:status', () => isAutoLaunchEnabled());
ipcMain.handle('autolaunch:set', (_e, enabled) => {
  setAutoLaunch(!!enabled);
  return { ok: true, enabled: isAutoLaunchEnabled() };
});
// 0.1.16：HTTP 事件入口信息迁到设置页展示
ipcMain.handle('http:info', () => ({ port: PORT, url: `http://127.0.0.1:${PORT}` }));

ipcMain.handle('claude:status', () => ({
  connected: isClaudeConnected(),
  hookPath: fs.existsSync(CLAUDE_HOOK_INSTALLED) ? CLAUDE_HOOK_INSTALLED : null,
}));

ipcMain.handle('claude:connect', () => {
  try {
    const r = claudeConnect();
    pushEvent({ source: 'Peek', task: 'Claude Code 已接入', status: 'completed' });
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('claude:disconnect', () => {
  try {
    const r = claudeDisconnect();
    pushEvent({ source: 'Peek', task: 'Claude Code 已取消接入', status: 'info' });
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.on('claude:test', () => {
  pushEvent({
    source: 'Claude Code',
    task: '测试通知 · 接入已通',
    status: 'waiting',
    sourceApp: 'WindowsTerminal',
    message: '这是 Peek 发出的测试通知',
  });
});

ipcMain.handle('relay:test', async () => {
  const cfg = loadRelayConfig();
  const hasRelay = !!(cfg.inviteCode && cfg.relayUrl);
  const useRelay = (cfg.preferRelay && hasRelay) || (!ARK_API_KEY && hasRelay);
  if (!useRelay && !ARK_API_KEY) return { ok: false, mode: 'none', error: '未配置翻译方式' };

  const sample = `verify relay path ${Date.now()}`;
  const started = Date.now();
  const translated = await new Promise((resolve) => {
    if (useRelay) {
      const base = cfg.relayUrl.replace(/\/+$/, '');
      doTranslate(sample, `${base}/api/v3/chat/completions`, { 'X-Invite-Code': cfg.inviteCode }, resolve, 'deepseek-chat');
    } else {
      doTranslate(sample, ARK_ENDPOINT, { 'Authorization': `Bearer ${ARK_API_KEY}` }, resolve);
    }
  });
  return {
    ok: !!translated,
    mode: useRelay ? 'relay' : 'ark',
    sample,
    translated,
    ms: Date.now() - started,
    error: translated ? null : (lastTranslateError || '翻译请求失败或超时'),
  };
});

ipcMain.handle('relay:status', () => {
  const cfg = loadRelayConfig();
  const hasKey = !!ARK_API_KEY;
  const hasRelay = !!(cfg.inviteCode && cfg.relayUrl);
  let activeMode = 'none';
  if (cfg.preferRelay && hasRelay) {
    activeMode = 'relay';
  } else if (hasKey) {
    activeMode = 'ark';
  } else if (hasRelay) {
    activeMode = 'relay';
  }
  return {
    relayUrl: cfg.relayUrl || DEFAULT_RELAY_URL,
    inviteCode: cfg.inviteCode || '',
    hasKey,
    hasRelay,
    preferRelay: !!cfg.preferRelay,
    activeMode,
  };
});

ipcMain.handle('relay:save', (_e, { relayUrl, inviteCode, preferRelay }) => {
  const cfg = loadRelayConfig();
  if (relayUrl !== undefined) cfg.relayUrl = relayUrl;
  if (inviteCode !== undefined) cfg.inviteCode = inviteCode;
  if (preferRelay !== undefined) cfg.preferRelay = !!preferRelay;
  const ok = saveRelayConfig(cfg);
  return { ok };
});

app.whenReady().then(() => {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  Menu.setApplicationMenu(null);
  recordExePath();
  rebuildNotifyWindows();
  createTray();
  startHttpServer();
  startForegroundWatcher();

  if (!process.argv.includes('--autostart')) {
    setTimeout(() => {
      pushEvent({ source: 'Peek', task: 'Peek 已就绪', status: 'completed' });
    }, 1200);
  }

  if (isClaudeConnected()) {
    try {
      extractClaudeHook();
      // 老版本接入时还没有这些事件（拉起 Peek / 记录宿主窗口 / 按会话收起），升级后补齐
      if (!isEventHooked('SessionStart') || !isEventHooked('UserPromptSubmit') || !isEventHooked('SessionEnd')) {
        claudeConnect();
      }
    } catch (e) {
      console.warn('[notifier] refresh claude hook failed:', e.message);
    }
  }
  if (!fs.existsSync(FIRST_RUN_FLAG)) {
    const cfg = loadRelayConfig();
    if (!isClaudeConnected() || !cfg.inviteCode) {
      setTimeout(() => createSettingsWindow(), 1500);
    }
  }
  try {
    ensurePeekDir();
    fs.writeFileSync(FIRST_RUN_FLAG, String(Date.now()));
  } catch (e) {}

  screen.on('display-added', () => rebuildNotifyWindows());
  screen.on('display-removed', () => rebuildNotifyWindows());
  screen.on('display-metrics-changed', (_e, _display, changedMetrics) => {
    if (changedMetrics && (changedMetrics.bounds || changedMetrics.workArea)) {
      rebuildNotifyWindows();
    }
  });

  if (process.platform === 'darwin') app.dock.hide();
});

app.on('window-all-closed', (e) => {
  e.preventDefault();
});

app.on('before-quit', () => {
  stopForegroundWatcher();
});
