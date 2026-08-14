#!/usr/bin/env node
/**
 * Claude Code hook -> Peek 会话状态
 *
 *   UserPromptSubmit -> POST /session-active   你在这个会话里敲了回复 = 已经处理了它的胶囊
 *   SessionEnd       -> POST /session-ended    会话关了，顺手清掉 sessions.json 里的记录
 *
 * 为什么需要它：Windows 只能看到前台"顶层窗口"，多个会话跑在同一个窗口的不同终端标签里时，
 * 切标签不产生任何系统事件。"用户敲了输入"是唯一能区分到具体会话的可靠信号。
 *
 * 注意：UserPromptSubmit 的 stdout 会被注入 Claude 的上下文，本脚本严禁往 stdout 写任何东西。
 */
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');

const HOST = process.env.NOTIFIER_HOST || '127.0.0.1';
const PORT = Number(process.env.NOTIFIER_PORT || 47823);
const PEEK_DIR = path.join(os.homedir(), '.peek');
const LOG_FILE = path.join(PEEK_DIR, 'hook.log');
const SESSIONS_FILE = path.join(PEEK_DIR, 'sessions.json');

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => handle(raw));
setTimeout(() => handle(raw), 1500).unref();
setTimeout(() => process.exit(0), 5000).unref();

let started = false;
function handle(input) {
  if (started) return;
  started = true;

  let payload = {};
  try {
    payload = JSON.parse(input || '{}');
  } catch (e) {}

  const eventName = payload.hook_event_name || payload.event || process.argv[2] || '';
  const sessionId = payload.session_id || null;

  if (eventName === 'SessionEnd') {
    dropSession(sessionId);
    post('/session-ended', { sessionId, reason: payload.reason || '' }, `end ${short(sessionId)} ${payload.reason || ''}`);
    return;
  }

  // 其余（UserPromptSubmit）都当作"用户在这个会话里动了"
  if (!sessionId) return process.exit(0);
  post('/session-active', { sessionId }, `active ${short(sessionId)}`);
}

function short(id) {
  return id ? String(id).slice(0, 6) : '-';
}

function dropSession(sessionId) {
  if (!sessionId) return;
  try {
    const all = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8')) || {};
    if (all[sessionId]) {
      delete all[sessionId];
      fs.writeFileSync(SESSIONS_FILE, JSON.stringify(all, null, 2));
    }
  } catch (e) {}
}

function post(route, body, detail) {
  const buf = Buffer.from(JSON.stringify(body), 'utf8');
  const req = http.request(
    {
      host: HOST,
      port: PORT,
      path: route,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': buf.length },
      timeout: 1500,
    },
    (res) => {
      res.on('data', () => {});
      res.on('end', () => {
        log('ok', `${detail} -> ${res.statusCode}`);
        process.exit(0);
      });
    },
  );
  req.on('error', (err) => {
    log('post-failed', `${detail} ${err.code || err.message}`);
    process.exit(0);
  });
  req.on('timeout', () => {
    req.destroy();
    log('post-timeout', detail);
    process.exit(0);
  });
  req.write(buf);
  req.end();
}

function log(outcome, detail) {
  try {
    if (!fs.existsSync(PEEK_DIR)) fs.mkdirSync(PEEK_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} | session-${outcome} | ${detail}\n`);
  } catch (e) {}
}
