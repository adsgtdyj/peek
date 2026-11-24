/**
 * 反问/等待判定 —— 纯函数模块（可单测）。
 *
 * 从 claude_hook.js 抽出（行为零变化迁移），后经 0.1.9 升级：
 *
 * judgeStop(transcriptPath):
 *   读 transcript JSONL，反向找到最后一条含文本的 assistant 消息，
 *   交给 isQuestion 判断是"完成"还是"在等用户回复"。
 *
 * isQuestion(text):
 *   判定顺序：
 *     E0 排除层：自决行动声明（"我先按方案 A 继续"）——R4 字面会误伤
 *     R1 末行问号 / R2 末行请求词（请/麻烦/要不要…）
 *     R3 尾部 4 行含 yes/no、y/n
 *     R4 尾部 4 行含 "选项 A/方案 1" 字面
 *     Q1 提问回溯：最近含提问信号的行（问号 / 行不行·要不要等 A-not-A 软问号）
 *                 ——同行"条件续述"或后无答句 -> 等回复；
 *                   同行/后续紧跟实质答句 -> 自问自答，不算
 *     G1 条件确认：(如果…没问题…就)、(确认后我再…)
 *     G2 等待陈述：(等你确认 / 需要你拍板 / 看你的)
 *     G3 枚举征询：≥2 枚举行 + 征询词（0.1.15 收紧为用户导向）；或"你选一个我就照做"式显式选择句
 *     G4 委婉请求：(方便…麻烦… / 麻烦你…回复…)
 *     G5 祈使请托：(告诉我X / 把X发我 / 拿X给我) —— 0.1.13 真实样本回灌新增
 *
 * 0.1.15 豁免层（第四轮 9 条误判回灌）：
 *     OFFER 开放邀请（"需要的话我可以…"）-> completed
 *     CLOSING_Q 客套收尾问句（"还有别的要问吗"）-> completed
 *     G5_CONTINGENCY 条件式未来指令（"训练中如果有感觉告诉我"）-> 跳过 G5
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// 真实样本回灌落盘点（v0.1.9 引入轻档采样）
// 每次 judgeStop 调用都 append 一行 JSON；用户后续手工筛出漏判/误报样本
// PEEK_SAMPLES_FILE 可在测试时重定向到临时目录，避免污染用户 HOME
const SAMPLES_FILE = process.env.PEEK_SAMPLES_FILE || path.join(os.homedir(), '.peek', 'samples.jsonl');

// 问号/A-not-A 后的内容若以这些开头，视为"条件续述"（等确认后再动），而非自答
const COND_CONTINUE = /^(如果|若|要是|只要|那样|这样的话|那(我|就|么|你)?|可以|行|没问题|不行|不可以|不合适|不好|ok|好|不?用|请)/i;
// 问号后的客套收尾：真提问 + 客套并存时仍按等回复处理
const COURTESY_AFTER_Q = /^(欢迎|有问题|有疑问|随时|有需要|如果|详情|更多)/;
// 排除层：自决行动声明（"我/已 + 按/用/选 + 方案/选项X"），R4 字面会误伤。
// 但征询句式不排除："要不要我先按方案 A 实现？" 也是"我+按+方案A"，却是让用户拍板。
function isSelfDecided(ln) {
  if (/[?？]/.test(ln)) return false;
  if (/^(要不要|要(不|不要)|是否|可以|能不能|可否|麻烦|请|你觉得|你认为)/.test(ln)) return false;
  return /(我(?:已|就|先|决定|打算|会|现在)?|已(?:经)?)(按|用|采用|选)(方案|选项)\s*[A-Za-z0-9一二三]/.test(ln);
}
// R2 行首请求词（原样保留）
const REQ_START = /^(请|麻烦|需要你|需要您|要不要|是否|确认一下|你想|您想|哪个|选哪|选择).{0,30}[?？：:]?$/;
// G1 条件确认
const G1_IF = /(如果|若|要是|只要).{0,20}(没问题|可以|同意|可行|OK|(?<!进)行|接受|认可|正常|成功|生效).{0,16}(就|再|才|请|继续|开始|动手)/;
const G1_AFTER = /(确认|回复|告诉我|验收|拍板).{0,8}(后|之后|完毕|完)[，,]?\s*(我|你|您)?(再|就|才|会|便)/;
// G2 等待陈述
const G2_WAIT = /(等|需要|由|靠)(你|您)的?(确认|回复|拍板|决定|来定|定夺|拿主意|选一下|选择)/;
const G2_KANYOU = /(看|取决于)(你|您)的(意思|意见|决定|选择|回复|反馈)/;
// G2 把决定权交给对方："你来定 / 你决定 / 你自己拍板 / 你说方向"（0.1.14 +说）
const G2_PICK = /(你|您)(来|自己|先)?(定|决定|拍板|说)(吧|，|,|。|$|就|我|方向|思路)/;
// G3 枚举征询
const ENUM_START = /^(\d+[.、)]|[-*•·]\s+|[①②③④⑤⑥])/;
const G3_PICK = /(你|您)(选|挑|定|拿主意).{0,10}(我就|我便|我再|我马上|我立刻|我这就)/;
// G4 委婉请求
const G4 = /((可以|能不能|方便|能否|可否|能).{0,14}(麻烦|帮我|帮您))|(麻烦(你|您).{0,10}(回复|确认|看一下|看下|评估|审核|帮忙|处理))/;
// G5 祈使请托（0.1.13，真实样本回灌 #4/#14/#16/#18/#11）：结尾直接要求用户回传信息。
// 0.1.14 扩词（第三轮 264 条样本）：回我 / 请反馈 / 反馈给我 / 报我。
// 刻意不含裸"给我"（误伤面大），也不匹配"给对方/下一个AI"（任务完结指令，非等待用户回复）。
const G5_IMPERATIVE = /(告诉我|发给我|发我|粘给我|贴给我|丢给我|发过来|拿.{0,12}给我|回我|请反馈|反馈.{0,4}给我|报我)/;
// G5 客套收尾豁免（0.1.14，第三轮 11 条误伤）："如果需要…请随时告诉我"是交付完成后的
// 开放邀请，不是等回复。豁免前提是行内不含具体信息要求词（要哪条/什么结果/数据…）。
const G5_COURTESY = /随时(告诉我|告知|联系)|(如需|如果您需要|如果你需要).{0,40}(请|可以|随时)?(告诉我|告知|联系)/;
const G5_SPECIFIC = /(哪条|哪个|哪些|什么内容|结果|数据|进度|token|链接|邮箱|截图|报错)/;
// 软问号（A-not-A 征询，无问号也是提问）：会不会 / 行不行 / 好不好 …
const ANA_RE = /行不行|好不好|可不可以|能不能|要不要|会不会|对不对|合不合适|怎么样|如何|可否|行吗/g;

// 0.1.15 开放邀请豁免（第四轮 5 条误判）：主任务交付完成后结尾的
// "需要的话我可以…" / "如果你把X给我，我可以…"是 Claude 主动提供的可选后续，
// 不是等回复。判据：末行无问号收尾 + "能力提供"句式（我可以/我能）。
// 真等待是"把X发我/告诉我"式请托，不含"我可以"。
// 刻意不含"我会"（"回来告诉我一声，我会继续"是真等待）。
const OFFER_RE = new RegExp(
  '((?:需要|有需要|如有需要|如果需要|如果你需要|如果您需要)的话?[^?？]{0,40}我(?:可以|能))|' +
  '((?:如果|若|要是)[^?？]{0,60}给我[^?？]{0,20}我(?:可以|能))'
);
// 0.1.15 客套收尾问句豁免（第四轮误判）："今天还有别的要问吗？"是交付后的
// 关门语，不是新问题。注意不含"还需要/还有什么需要"（那可能是真征询）。
const CLOSING_Q = /(还有(什么|别的|其他|其它)(要问|想问|要说的|要补充|问题)|还有什么(问题|要问|要补充)|还有别的要问|还有想问的)/;
// 0.1.15 G5 条件式未来指令豁免（第四轮误判）："训练中如果有感觉，告诉我"
// 是前瞻性叮咛，动作发生在未来，不是当下等回复。
// 刻意不含"问题/报错/错误"（"如果运行报错，把报错信息发我"是真等待）。
const G5_CONTINGENCY = /(如果|要是|若)[^?？。]{0,25}(有|出现)(任何|明显)?.{0,6}(感觉|异常|不适|疼痛|副作用|反应)/;

// 返回一行中"提问信号"（问号 / A-not-A 词）最后一个字符的下标；无则 -1
function askTailIndex(ln) {
  const q = Math.max(ln.lastIndexOf('？'), ln.lastIndexOf('?'));
  let a = -1;
  ANA_RE.lastIndex = 0;
  let m;
  while ((m = ANA_RE.exec(ln)) !== null) a = m.index + m[0].length - 1;
  return Math.max(q, a);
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
 * 反问/等待启发式。
 * 看消息文本末尾 ~400 字符窗口：排除层 -> 末行强信号 -> 选项字面 -> 提问回溯 -> 陈述式 G1-G5。
 */
function isQuestion(text) {
  const tail = text.slice(-400);
  const lines = tail.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return false;
  const last = lines[lines.length - 1];
  const joined = lines.join('\n');

  // E0 排除层：自决行动声明（如"我先按方案 A 继续"）——本身不是征询
  for (const ln of lines) {
    if (isSelfDecided(ln)) return false;
  }

  // 0.1.15 客套收尾问句：末行是关门语 -> 整条消息已完成
  if (CLOSING_Q.test(last)) return false;

  // 0.1.15 开放邀请豁免：末行无问号收尾且是"我可以…"能力提供句 -> 已完成
  if (!/[?？]\s*$/.test(last) && OFFER_RE.test(last)) return false;

  // R1/R2：末行强信号
  if (/[?？]$/.test(last)) return true;
  if (REQ_START.test(last)) return true;

  // R3/R4：尾部 4 行含 A/B 选项、yes/no、方案字面
  const tail4 = lines.slice(-4).join('\n');
  if (/\b([yY]es\s*\/\s*[nN]o|[yY]\/[nN])\b/.test(tail4)) return true;
  if (/(选项\s*[AB1]|方案\s*[AB1])/.test(tail4)) return true;

  // Q1 提问回溯：从后往前找最近含提问信号的行（问号 / A-not-A 软问号）
  // 0.1.13：自问自答豁免后不再 return false 短路整个函数（真实样本 #18：
  // "导入后告诉我…对不对，我把这次踩坑记进项目记忆" 被误判自问自答，
  // 导致后面的 G1-G5 全部没机会跑），改为 break 继续走陈述式规则。
  for (let i = lines.length - 1; i >= 0; i--) {
    const ln = lines[i];
    const qIdx = askTailIndex(ln);
    if (qIdx < 0) continue;
    const after = ln.slice(qIdx + 1).replace(/^[，,。！!？?\s]+/, '').trim();
    if (after) {
      // 同行后续：条件续述 / 客套 -> 真在等确认；实质陈述 -> 暂按自问自答，继续 G1-G5
      if (!COND_CONTINUE.test(after) && !COURTESY_AFTER_Q.test(after)) break;
      return true;
    }
    // 提问在行尾：后面若紧跟实质答句则算自问自答，否则等回复
    const next = lines[i + 1];
    if (next === undefined) return true;
    if (COND_CONTINUE.test(next) || COURTESY_AFTER_Q.test(next)) return true;
    if (next.length >= 6) break;
    return true;
  }

  // G1 条件确认
  for (const ln of lines) {
    if (G1_IF.test(ln) || G1_AFTER.test(ln)) return true;
  }
  // G2 等待陈述 / 决定权交给对方
  for (const ln of lines) {
    if (G2_WAIT.test(ln) || G2_KANYOU.test(ln) || G2_PICK.test(ln)) return true;
  }
  // G3 枚举征询
  let enumCount = 0;
  for (const ln of lines) {
    if (ENUM_START.test(ln)) enumCount++;
  }
  // 0.1.15：触发词收紧为"用户导向"——枚举+裸"建议/选/推荐"在纯建议句里
  // （"建议先让研发确认第1点"）会误伤，必须是"建议你/你选/拿个主意"式征询。
  if (enumCount >= 2 && /(你|您)(选|挑|来选|来挑|定一下|拍板)|选(哪个|哪一项|哪一种|哪个方案)|哪个(更好|更合适|更靠谱|好)|拿个主意|建议(你|您)|推荐(你|您)|帮我(选|挑|拿主意)/.test(joined)) return true;
  for (const ln of lines) {
    if (G3_PICK.test(ln)) return true;
  }
  // G4 委婉请求
  for (const ln of lines) {
    if (G4.test(ln)) return true;
  }
  // G5 祈使请托（0.1.13；0.1.14 扩词 + 客套豁免；0.1.15 条件式未来指令豁免）
  for (const ln of lines) {
    if (!G5_IMPERATIVE.test(ln)) continue;
    if (G5_COURTESY.test(ln) && !G5_SPECIFIC.test(ln)) continue;
    if (G5_CONTINGENCY.test(ln)) continue;
    return true;
  }

  return false;
}

/**
 * 读 transcript JSONL，找到最后一条含文本的 assistant 消息，
 * 判断是"完成"还是"在等用户回复"。
 */
function judgeStop(transcriptPath) {
  let lastText = '';
  let firstUserText = '';
  let readOk = false;
  if (transcriptPath && fs.existsSync(transcriptPath)) {
    try {
      const raw = fs.readFileSync(transcriptPath, 'utf8');
      const lines = raw.split(/\r?\n/).filter(Boolean);
      for (let i = 0; i < lines.length; i++) {
        let obj;
        try {
          obj = JSON.parse(lines[i]);
        } catch (e) {
          continue;
        }
        const role = obj.type || obj.role || obj.message?.role;
        const text = extractText(obj);
        if (role === 'user' && !firstUserText && text && text.trim()) {
          firstUserText = text.trim();
        } else if (role === 'assistant' && text && text.trim()) {
          lastText = text.trim();
        }
      }
      readOk = true;
    } catch (e) {
      // fallthrough: read failed -> lastText='', readOk=false
    }
  }

  let result;
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    result = { status: 'completed', reason: 'no transcript' };
  } else if (!readOk) {
    result = { status: 'completed', reason: 'read failed' };
  } else if (!lastText) {
    result = { status: 'completed', reason: 'empty text' };
  } else if (isQuestion(lastText)) {
    result = { status: 'waiting', reason: '等你回复' };
  } else {
    result = { status: 'completed' };
  }

  recordSample(transcriptPath, lastText, firstUserText, result);
  return result;
}

/**
 * 真实样本回灌落盘：每次 judgeStop 都 append 一行 JSON 到 ~/.peek/samples.jsonl。
 * 失败绝不影响判定结果；不传网络；纯本地。供用户后续手工筛漏判/误报。
 */
function recordSample(transcriptPath, lastText, firstUserText, result) {
  try {
    const dir = path.dirname(SAMPLES_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const id = crypto.createHash('sha1').update(String(transcriptPath || '')).digest('hex').slice(0, 8);
    const entry = {
      ts: new Date().toISOString(),
      id,
      verdict: result.status,
      reason: result.reason || '',
      last_text: String(lastText || '').slice(-400),
      last_text_len: String(lastText || '').length,
      first_user_text: String(firstUserText || '').slice(0, 80),
    };
    fs.appendFileSync(SAMPLES_FILE, JSON.stringify(entry) + '\n');
  } catch (e) {
    // 静默失败：采样是辅助通道，绝不阻塞主判定
  }
}

module.exports = { judgeStop, isQuestion, extractText };
