#!/usr/bin/env node
/**
 * WorkBuddy ACP 事件监听 watcher
 * ------------------------------
 * 用 WorkBuddy 内部暴露的 ACP (Agent Client Protocol) 事件流做实时监控，
 * 替代之前的 UIA 轮询。
 *
 * WorkBuddy 内部架构（探测得知）：
 *   - 主守护进程监听 http://127.0.0.1:50913（可能变化），提供 /api/v1/workers
 *     和 /api/v1/sessions
 *   - 每个活跃 session 有独立 worker 进程和端口（例如 55606），
 *     暴露 /api/v1/acp SSE 端点
 *   - authEnabled: false，本机免鉴权
 *
 * 事件识别：
 *   - `session/request_permission` 请求 -> waiting（等待授权）
 *   - `session/update` + sessionUpdate="tool_call_update" + status="completed" 表示单个工具调用完成
 *   - `session/update` 中出现 stopReason 或最终 chunk -> completed（任务结束）
 *   - status="failed" / "error" -> error
 *
 * 由于 ACP 事件的确切载荷需实测确认，脚本内置 --capture 模式将原始事件
 * 追加到日志文件，供后续校准。
 *
 * 用法:
 *   node workers/workbuddy_acp_watcher.js
 *   node workers/workbuddy_acp_watcher.js --capture=D:\path\to\acp_capture.log
 *
 * 环境变量:
 *   NOTIFIER_URL          默认 http://127.0.0.1:47823/event
 *   WORKBUDDY_DAEMON_URL  默认 http://127.0.0.1:50913（自动发现，一般不用改）
 *   DEBUG=1               打印详细日志
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const NOTIFIER_URL = process.env.NOTIFIER_URL || 'http://127.0.0.1:47823/event';
const DEBUG = process.env.DEBUG === '1';
const REFRESH_INTERVAL_MS = 20000;
const RECONNECT_BACKOFF_MS = 3000;

const args = process.argv.slice(2);
const captureArg = args.find((a) => a.startsWith('--capture'));
const CAPTURE_PATH = captureArg
  ? (captureArg.split('=')[1] || path.join(__dirname, '..', 'acp_capture.log'))
  : null;

let daemonUrl = process.env.WORKBUDDY_DAEMON_URL || null;

/** sessionId -> { url, name, req, sessionId, retryCount } */
const subscribed = new Map();
/** For dedup: `${sessionId}:${status}` -> last ts */
const lastEmit = new Map();

function log(...args) {
  const ts = new Date().toISOString().slice(11, 19);
  console.log(`[${ts}]`, ...args);
}
function dbg(...args) {
  if (DEBUG) log('[dbg]', ...args);
}

function captureRaw(session, raw) {
  if (!CAPTURE_PATH) return;
  try {
    fs.appendFileSync(
      CAPTURE_PATH,
      `[${new Date().toISOString()}] session=${session.sessionId} name=${(session.name || '').slice(0, 40)}\n${raw}\n---\n`,
    );
  } catch (e) {}
}

function fetchJson(url, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(new Error(`bad json from ${url}: ${e.message}`));
        }
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', reject);
  });
}

// 自动发现 daemon 端口：从 WorkBuddy.exe 进程命令行里找 `--port <n>`
function discoverDaemonUrl() {
  return new Promise((resolve) => {
    const ps = spawn('powershell', [
      '-NoProfile',
      '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='WorkBuddy.exe'\" | Select-Object CommandLine | Format-List | Out-String",
    ]);
    let out = '';
    ps.stdout.on('data', (c) => (out += c.toString('utf8')));
    ps.on('close', () => {
      const m = out.match(/--serve\s+--port\s+(\d+)/);
      if (m) {
        resolve(`http://127.0.0.1:${m[1]}`);
      } else {
        resolve(null);
      }
    });
    ps.on('error', () => resolve(null));
  });
}

async function ensureDaemon() {
  if (daemonUrl) {
    try {
      await fetchJson(`${daemonUrl}/api/v1/info`, 1500);
      return true;
    } catch (e) {
      dbg('daemon check failed:', e.message);
      daemonUrl = null;
    }
  }
  const found = await discoverDaemonUrl();
  if (found) {
    daemonUrl = found;
    log('discovered WorkBuddy daemon at', daemonUrl);
    return true;
  }
  return false;
}

async function refreshSubscriptions() {
  if (!(await ensureDaemon())) {
    dbg('WorkBuddy daemon not found, will retry');
    return;
  }
  let workers, sessions;
  try {
    workers = (await fetchJson(`${daemonUrl}/api/v1/workers`)).data || [];
    sessions = (await fetchJson(`${daemonUrl}/api/v1/sessions`)).data?.sessions || [];
  } catch (e) {
    dbg('workers/sessions fetch failed:', e.message);
    return;
  }
  const sessionsById = new Map(sessions.map((s) => [s.id, s]));

  const activeIds = new Set();
  for (const w of workers) {
    if (!w.url || w.kind !== 'interactive') continue;
    if (String(w.sessionId).startsWith('interactive-')) continue;
    const sess = sessionsById.get(w.sessionId);
    if (!sess) continue;
    activeIds.add(w.sessionId);

    if (!subscribed.has(w.sessionId)) {
      subscribeSession({
        sessionId: w.sessionId,
        url: w.url,
        name: sess.name,
      });
    } else {
      // 更新可能变化的 name
      subscribed.get(w.sessionId).name = sess.name;
    }
  }

  for (const [sid, s] of subscribed) {
    if (!activeIds.has(sid)) {
      log('worker gone, unsubscribing', sid);
      try {
        s.req?.destroy();
      } catch (e) {}
      subscribed.delete(sid);
    }
  }
}

function subscribeSession(session) {
  const url = new URL(`${session.url}/api/v1/acp`);
  log(`subscribing session=${session.sessionId} url=${url.href} name=${(session.name || '').slice(0, 40)}`);

  const req = http.request(
    {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        'Cache-Control': 'no-cache',
      },
    },
    (res) => {
      if (res.statusCode !== 200) {
        log(`SSE non-200 for ${session.sessionId}: ${res.statusCode}`);
        res.resume();
        scheduleReconnect(session);
        return;
      }
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          processSseBlock(session, block);
        }
      });
      res.on('end', () => {
        dbg(`SSE ended: ${session.sessionId}`);
        scheduleReconnect(session);
      });
      res.on('error', (e) => {
        dbg(`SSE error: ${session.sessionId}: ${e.message}`);
        scheduleReconnect(session);
      });
    },
  );
  req.on('error', (e) => {
    dbg(`SSE req error: ${session.sessionId}: ${e.message}`);
    scheduleReconnect(session);
  });
  req.end();

  session.req = req;
  subscribed.set(session.sessionId, session);
}

function scheduleReconnect(session) {
  if (!subscribed.has(session.sessionId)) return;
  setTimeout(() => {
    if (!subscribed.has(session.sessionId)) return;
    subscribed.delete(session.sessionId);
    subscribeSession(session);
  }, RECONNECT_BACKOFF_MS).unref();
}

function processSseBlock(session, block) {
  const dataLines = [];
  for (const line of block.split('\n')) {
    if (line.startsWith(':')) continue;
    if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
  }
  if (!dataLines.length) return;
  const data = dataLines.join('\n');
  captureRaw(session, data);

  let msg;
  try {
    msg = JSON.parse(data);
  } catch (e) {
    dbg('bad JSON:', data.slice(0, 100));
    return;
  }
  handleMessage(session, msg);
}

function handleMessage(session, msg) {
  const method = msg.method;
  const params = msg.params || {};

  if (method === 'session/request_permission') {
    dbg('permission request:', session.sessionId);
    emit(session, 'waiting', '需要授权');
    return;
  }

  if (method === 'session/update' && params.update) {
    const upd = params.update;
    const t = upd.sessionUpdate;

    // 单个工具调用状态
    if (t === 'tool_call' || t === 'tool_call_update') {
      const status = upd.status || upd.toolStatus;
      if (status === 'failed' || status === 'error') {
        emit(session, 'error', `工具调用失败: ${upd.toolName || upd.name || ''}`);
      }
      // completed 状态在每个工具调用后都会触发，不上报，等整轮结束再报
    }

    // stopReason 或 done 标志：表示 AI 回合结束
    if (upd.stopReason || upd.stop_reason || upd.done === true) {
      emit(session, 'completed', 'AI 回合结束');
    }

    // 有些实现用 phase 表示阶段
    if (upd.phase === 'modelDone' || upd.phase === 'model_done') {
      emit(session, 'completed', '模型完成');
    }

    return;
  }

  dbg('unhandled msg:', method || (msg.result !== undefined ? 'result' : ''), 'sess=', session.sessionId);
}

function emit(session, status, message) {
  const dedupeKey = `${session.sessionId}:${status}`;
  const now = Date.now();
  const last = lastEmit.get(dedupeKey) || 0;
  if (now - last < 5000) return;
  lastEmit.set(dedupeKey, now);

  const task = (session.name || 'WorkBuddy 会话').replace(/\s+/g, ' ').trim();
  const evt = {
    source: 'WorkBuddy',
    task: task.slice(0, 60) + (task.length > 60 ? '…' : ''),
    status,
    sourceApp: 'WorkBuddy',
    message: message || '',
  };

  const body = Buffer.from(JSON.stringify(evt), 'utf8');
  const u = new URL(NOTIFIER_URL);
  const req = http.request(
    {
      hostname: u.hostname,
      port: u.port,
      path: u.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': body.length,
      },
    },
    (res) => res.resume(),
  );
  req.on('error', () => {});
  req.write(body);
  req.end();

  log(`emit ${status}: ${evt.task}`);
}

async function main() {
  log(`ACP watcher started -> ${NOTIFIER_URL}`);
  if (CAPTURE_PATH) log(`capture mode ON, writing to ${CAPTURE_PATH}`);

  await refreshSubscriptions();
  setInterval(refreshSubscriptions, REFRESH_INTERVAL_MS).unref();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
