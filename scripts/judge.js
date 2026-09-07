/**
 * 反问/等待判定 —— 纯函数模块（可单测）。
 *
 * 从 claude_hook.js 抽出，行为与原内嵌实现完全一致：
 *
 * judgeStop(transcriptPath):
 *   读 transcript JSONL，反向找到最后一条含文本的 assistant 消息，
 *   交给 isQuestion 判断是"完成"还是"在等用户回复"。
 *
 * isQuestion(text):
 *   启发式：只看消息文本末尾 ~400 字符窗口内的最后一个非空行。
 *   命中任一即视为反问/等待：
 *     R1 末尾是问号
 *     R2 尾行是明确请求/选择语气（请/麻烦/要不要/是否… 限 30 字）
 *     R3 尾部 4 行含 yes/no、y/n
 *     R4 尾部 4 行含 "选项 A/方案 1" 等字面
 */
const fs = require('fs');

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
 * 反问/等待启发式：只看最后 ~400 字符里的最后一个非空行。
 * 命中任一：末尾问号、显式请求语气、尾部含 yes/no 或选项字面。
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

module.exports = { judgeStop, isQuestion, extractText };
