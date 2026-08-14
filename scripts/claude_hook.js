#!/usr/bin/env node
/**
 * Claude Code hook -> Peek 通知
 *
 * 事件判定：
 *   PermissionRequest         -> status=permission (Claude 需要你授权某个工具调用)
 *   Notification              -> status=waiting  (Claude 主动请求用户注意)
 *   Stop / SubagentStop       -> 读 transcript 最后一条 assistant 消息判断：
 *                                  末尾是问号 / "请X" 语气 -> waiting (等回复)
 *                                  否则 -> completed (真结束)
 *
 * 兜底：POST 到 127.0.0.1:47823 失败时把事件写到 ~/.peek/hook.log 便于事后查漏。
 */
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');

const NOTIFIER_HOST = process.env.NOTIFIER_HOST || '127.0.0.1';
const NOTIFIER_PORT = Number(process.env.NOTIFIER_PORT || 47823);
const LOG_DIR = path.join(os.homedir(), '.peek');
const LOG_FILE = path.join(LOG_DIR, 'hook.log');
const SESSIONS_FILE = path.join(LOG_DIR, 'sessions.json');

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => handle(raw));

// stdin 无输入的兜底
setTimeout(() => process.exit(0), 3000).unref();

function handle(raw) {
  let payload = {};
  try {
    payload = JSON.parse(raw || '{}');
  } catch (e) {}

  const eventName = payload.hook_event_name || payload.event || process.argv[2] || '';
  const cwd = payload.cwd || process.cwd();
  const { taskName, nameSource } = deriveTaskName(cwd, payload.session_id, payload.transcript_path);

  let status = 'info';
  let message = '';

  if (eventName === 'Notification') {
    const msg = (payload.message || '').trim();
    // 忽略空闲信号(idle_prompt) -- 不是真正需要用户操作
    if (/^(claude is )?waiting for (your )?input[.\s]*$/i.test(msg)) {
      return;
    }
    if (/^permission required/i.test(msg)) {
      status = 'permission';
      message = msg.replace(/^permission required:?\s*/i, '');
    } else {
      status = 'waiting';
      message = msg || '等待响应';
    }
  } else if (eventName === 'PermissionRequest') {
    // Claude Code 2.1.x 起权限弹窗走这个事件，Notification 不再发 permission_prompt。
    status = 'permission';
    message = describeTool(payload.tool_name, payload.tool_input);
  } else if (eventName === 'Stop' || eventName === 'SubagentStop') {
    const verdict = judgeStop(payload.transcript_path);
    status = verdict.status;
    message =
      verdict.status === 'waiting'
        ? verdict.reason || '等待你回复'
        : eventName === 'SubagentStop'
          ? '子任务完成'
          : '会话完成';
  } else if (eventName === 'PreToolUse' || eventName === 'PostToolUse') {
    return;
  } else {
    status = 'info';
    message = eventName || '';
  }

  const host = lookupHost(payload.session_id);

  const evt = {
    source: 'Claude Code',
    task: taskName,
    status,
    message,
    sourceApp: host.process || 'WindowsTerminal',
    sourcePid: host.pid || null,
    sourceHwnd: host.hwnd || null,
    // 同一个窗口里可能并行跑多个会话（终端标签），收起胶囊要认会话不是认窗口
    sourceSession: payload.session_id || null,
    _meta: { event: eventName, session: payload.session_id || null, nameSource },
  };

  post(evt);
}

/**
 * SessionStart 时 peek_ensure.js 记下的宿主窗口（哪个终端/编辑器窗口在跑这个会话）。
 * 没有记录时返回空对象，走 sourceApp 的旧兜底。
 */
function lookupHost(sessionId) {
  if (!sessionId) return {};
  try {
    const all = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8')) || {};
    return all[sessionId] || {};
  } catch (e) {
    return {};
  }
}

/**
 * 权限请求的可读描述，只进日志和历史（胶囊本体只显示标签+任务名）。
 */
function describeTool(toolName, toolInput) {
  const name = toolName || '工具调用';
  if (!toolInput || typeof toolInput !== 'object') return name;
  const detail =
    toolInput.command || toolInput.file_path || toolInput.path || toolInput.url || toolInput.pattern || '';
  if (!detail) return name;
  return `${name}: ${String(detail).replace(/\s+/g, ' ').slice(0, 80)}`;
}

/**
 * 任务名优先级：
 *   1. transcript 里最新一条 ai-title 的 aiTitle（Claude Code TUI 顶部显示的会话名）
 *   2. transcript 里最新一条 last-prompt 的 lastPrompt 截断 30 字符
 *   3. cwd basename + session_id 前 6 位
 */
function deriveTaskName(cwd, sessionId, transcriptPath) {
  const fallback = (() => {
    try {
      const base = path.basename(cwd || '') || 'Claude Code 会话';
      if (sessionId) return `${base}·${sessionId.slice(0, 6)}`;
      return base;
    } catch (e) {
      return 'Claude Code 会话';
    }
  })();

  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { taskName: fallback, nameSource: 'cwd' };
  }
  try {
    const raw = fs.readFileSync(transcriptPath, 'utf8');
    const lines = raw.split(/\r?\n/).filter(Boolean);
    let aiTitle = '';
    let lastPrompt = '';
    for (const line of lines) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch (e) {
        continue;
      }
      if (obj.type === 'ai-title' && obj.aiTitle) aiTitle = obj.aiTitle;
      if (obj.type === 'last-prompt' && obj.lastPrompt) lastPrompt = obj.lastPrompt;
    }
    if (aiTitle) return { taskName: aiTitle, nameSource: 'ai-title' };
    if (lastPrompt) {
      const t = lastPrompt.replace(/\s+/g, ' ').trim().slice(0, 30);
      return { taskName: t || fallback, nameSource: 'last-prompt' };
    }
  } catch (e) {}
  return { taskName: fallback, nameSource: 'cwd' };
}

/**
 * 读 transcript JSONL，找到最后一条含文本的 assistant 消息，
 * 判断是"完成"还是"在等用户回复"。
 */
function judgeStop(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { status: 'completed', reason: 'no transcript' };
  }
  let lastText = '';
  try {
    const raw = fs.readFileSync(transcriptPath, 'utf8');
    const lines = raw.split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      let obj;
      try {
        obj = JSON.parse(lines[i]);
      } catch (e) {
        continue;
      }
      const role = obj.type || obj.role || obj.message?.role;
      if (role !== 'assistant') continue;
      const text = extractText(obj);
      if (text && text.trim()) {
        lastText = text.trim();
        break;
      }
    }
  } catch (e) {
    return { status: 'completed', reason: 'read failed' };
  }

  if (!lastText) return { status: 'completed', reason: 'empty text' };
  if (isQuestion(lastText)) {
    return { status: 'waiting', reason: '等你回复' };
  }
  return { status: 'completed' };
}

function extractText(obj) {
  const content = obj.message?.content ?? obj.content;
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && (b.type === 'text' || typeof b.text === 'string'))
      .map((b) => b.text || '')
      .join('\n');
  }
  return '';
}

/**
 * 反问/等待启发式：只看最后 ~200 字符里的最后一个非空行。
 * 命中任一：末尾问号、末尾冒号后跟选项列表、显式请求语气。
 */
function isQuestion(text) {
  const tail = text.slice(-400);
  const lines = tail.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return false;
  const last = lines[lines.length - 1];

  if (/[?？]$/.test(last)) return true;
  // 尾行是明确的请求/选择语气
  if (/^(请|麻烦|需要你|需要您|要不要|是否|确认一下|你想|您想|哪个|选哪|选择).{0,30}[?？：:]?$/.test(last)) return true;
  // 尾部几行含 A/B 选项、yes/no
  const joined = lines.slice(-4).join('\n');
  if (/\b([yY]es\s*\/\s*[nN]o|[yY]\/[nN])\b/.test(joined)) return true;
  if (/(选项\s*[AB1]|方案\s*[AB1])/.test(joined)) return true;

  return false;
}

function post(evt) {
  const body = Buffer.from(JSON.stringify(evt), 'utf8');
  const req = http.request(
    {
      host: NOTIFIER_HOST,
      port: NOTIFIER_PORT,
      path: '/event',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': body.length,
      },
      timeout: 1500,
    },
    (res) => {
      res.on('data', () => {});
      res.on('end', () => {
        logHook(evt, 'ok', res.statusCode);
        process.exit(0);
      });
    },
  );
  req.on('error', (err) => {
    logHook(evt, 'post-failed', err.code || err.message);
    process.exit(0);
  });
  req.on('timeout', () => {
    req.destroy();
    logHook(evt, 'post-timeout', '');
    process.exit(0);
  });
  req.write(body);
  req.end();
}

function logHook(evt, outcome, detail) {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const line =
      [
        new Date().toISOString(),
        outcome,
        String(detail || ''),
        evt._meta?.event || '-',
        evt.status,
        evt._meta?.nameSource || '-',
        (evt.task || '').replace(/\s+/g, ' '),
        (evt.message || '').replace(/\s+/g, ' ').slice(0, 120),
      ].join(' | ') + '\n';
    fs.appendFileSync(LOG_FILE, line);
    // 简单裁切：超过 200KB 只保留末尾一半
    const st = fs.statSync(LOG_FILE);
    if (st.size > 200 * 1024) {
      const buf = fs.readFileSync(LOG_FILE, 'utf8');
      fs.writeFileSync(LOG_FILE, buf.slice(buf.length / 2));
    }
  } catch (e) {}
}
