#!/usr/bin/env node
/**
 * isQuestion / judgeStop 回归集
 *
 * 分组：
 *   waiting   现有 R1-R4 规则应命中的正例（阶段1 就必须全绿）
 *   statement 陈述式提问漏判矩阵 —— 目标语义 waiting（阶段2 后全绿；
 *             当前仅报告命中率，不阻塞 exit code）
 *   completed 反例：问候/自问自答/纯陈述收尾，必须 completed
 *   judgeStop JSONL 全链路边界：tool_use 垫底、坏行、无 transcript 等
 *
 * 用法：
 *   node scripts/test_question.js         # 常规回归（statement 只报告）
 *   node scripts/test_question.js --all   # 全部硬断言（阶段2 验收用）
 */
const os = require('os');
const fs = require('fs');
const path = require('path');

// judgeStop 会把样本追加到 ~/.peek/samples.jsonl；测试必须重定向到临时目录，
// 否则 JUDGE_CASES 会污染用户真实采样文件。SAMPLES_FILE 是模块加载时常量，
// 必须在 require 之前设置。
const SAMPLES_TMP = path.join(
  os.tmpdir(),
  `peek-samples-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`,
);
process.env.PEEK_SAMPLES_FILE = SAMPLES_TMP;

const { judgeStop, isQuestion } = require('./judge');

const STRICT_ALL = process.argv.includes('--all');

// ============ 正例：现有规则应命中 -> waiting ============
const WAITING_CASES = [
  { name: 'R1 中文问号', text: '还有什么需要我调整的吗？' },
  { name: 'R1 英文问号', text: 'Which option do you prefer?' },
  { name: 'R2 请开头', text: '请确认一下这个方案是否可以。' },
  { name: 'R2 要不要', text: '要不要我先按方案 A 实现？' },
  { name: 'R2 你想', text: '你想先看哪个模块的改动？' },
  { name: 'R2 确认一下', text: '确认一下：按 A 还是按 B？' },
  { name: 'R2 选择', text: '选择继续还是回滚？' },
  { name: 'R3 yes/no', text: '如果没问题请回复 yes/no。' },
  { name: 'R3 y/n', text: '回我 y/n 就行。' },
  { name: 'R4 选项字面', text: '选项 A：沿用旧逻辑\n选项 B：重写一遍' },
  { name: 'R4 方案字面', text: '方案 1：先部署\n方案 2：先测试\n你定。' },
  { name: 'R2 多行收尾-麻烦', text: '改动已完成：\n- 登录页\n- 权限配置\n麻烦你验收一下。' },
  { name: 'R2 需要你-陈述等待', text: '需要你拍板后我再继续。' },
  { name: 'Q1 软问号 A-not-A', text: '你看看这样行不行，不行我再换。' },
  { name: 'Q1 A-not-A 带问号', text: '这个方案会不会有问题？没问题我就部署了。' },
  { name: 'G2 你来自定', text: '两个方案都行，你来定。' },
  { name: 'G2 等你的确认', text: '我在等你的确认，你确认后我继续。' },
  { name: 'R2 请+真征询保护', text: '请你确认一下方案 A 和方案 B 哪个更合适？' },
];

// ============ 目标组：陈述式提问漏判矩阵 -> 目标 waiting ============
// 阶段2 前这些必须全部 false（证明是真漏判），阶段2 后必须全部 true。
const STATEMENT_CASES = [
  { name: 'G1 如果…没问题…就', text: '如果这个方案没问题，我就按这个继续推进了。' },
  { name: 'G1 确认后我再', text: '你确认后，我再执行下一步。' },
  { name: 'G2 等你确认', text: '我已经改好了，等你确认一下。' },
  { name: 'G2 等你回复再走', text: '我先停在这里，等你回复再往下走。' },
  { name: 'G3 枚举征询', text: '这里有两个选择：\n1. 先做 A\n2. 先做 B\n你帮我拿个主意' },
  { name: 'G3 两条路选一', text: 'A 和 B 两条路都可行，你选一个我就照做。' },
  { name: 'G4 方便的话麻烦你', text: '方便的话，麻烦你回复一下确认。' },
  { name: '滑窗 句中问号', text: '这个方法可以吗？如果可以我就继续了。' },
  // ---- 0.1.13 真实样本回灌（samples.jsonl 第一轮分析确认的漏判）----
  { name: 'G5 发我-真实#4', text: '两个提醒：一是取消条件，二是明天不排髋主导动作。练完把实际组次重量和你自己的感受发我，我补进日志。' },
  { name: 'G5 告诉我-真实#14', text: '如果第 5 步显示的不是 163 条，先别点导入，把提示内容告诉我。另外如果挂着代理导致调用失败，先关代理再试。' },
  { name: 'G5 双请托-真实#16', text: '那就别在模拟器折腾了，改走手机真机的 6 块粘贴，路径我已经给你了。\n\n告诉我结果，或者把新的报错文案发我。' },
  { name: 'Q1+G5 请托+承诺复合-真实#18', text: '导入后告诉我日历里 9 月的记录对不对，我把这次踩坑记进项目记忆。' },
  { name: 'G5 拿X给我-真实#11', text: '先在你要导入的那个账号的「我的 → 导出数据」拿一份当前 JSON 给我当基底会更稳；直接粘这 6 块就行。' },
  // ---- 0.1.14 真实样本回灌（第三轮 264 条分析）----
  { name: 'G5 回我-真实', text: '这个首页工作台。你方便点【首页】图标就点一下，回我"好"我抓。' },
  { name: 'G5 请反馈-真实', text: '激素波动是主因，不影响今日计划，按既定方案执行即可。练完请反馈实际重量、组次和感受。' },
  { name: 'G2 你说方向-真实', text: '要不要按"源头按用户限流、出口平滑需配合网关"更新应答文档里的表述？你说方向，我接着往下做。' },
  { name: 'G1 条件等待-正常-真实', text: '下拉到"半小时"，柱子是否变成当日 48 根。如果这次能正常切换了，我就继续做第四步：开通邮箱分布。' },
];

// ============ 反例：必须 completed ============
const COMPLETED_CASES = [
  { name: '问候收尾', text: '祝您周末愉快！' },
  { name: '纯陈述', text: '全部测试通过，功能已完成。' },
  { name: '好的收尾', text: '好的，那我开始动手改了。' },
  { name: '感谢收尾', text: '改动都完成了，谢谢。' },
  { name: '自问自答-单行', text: '会不会影响性能？实测没有影响，可以放心使用。' },
  { name: '自问自答-多行', text: '为什么这么做？因为这样可以兼容旧数据。' },
  { name: '已完成声明', text: '完成。' },
  { name: '工具后收尾', text: '已执行完毕。' },
  { name: '语气词+自决行动', text: '好的，我按方案 B 继续做了，做完再同步你。' },
  { name: '语气词+自决决定', text: '明白了，我决定用方案 A，先实现看看。' },
  { name: '指导用户实操', text: '你先跑一下看看效果，有问题再喊我。' },
  { name: '真-多行自问自答', text: '这样做会不会有兼容问题？\n不会有，新接口完全兼容旧数据。' },
  // ---- 0.1.13 真实样本回灌（completed 反例）----
  { name: '真实样本-发给对方#9', text: '把 `WorkTrace-交接文档.md` 和 `WorkTrace-记忆文件/` 文件夹整体打包给对方即可。' },
  { name: '真实样本-操作指引#19', text: '去模拟器：点一下页面空白 → 从剪贴板导入，弹窗显示 163 就点导入，显示 117 就取消。' },
  // ---- 0.1.14 真实样本回灌（客套收尾反例，第三轮 11 条误伤模式）----
  { name: '真实样本-客套收尾A', text: '描述遵循了官方手册中的功能描述。如果需要对某个功能进行调整，或者补充其他细节，请随时告诉我。' },
  { name: '真实样本-客套收尾B', text: '如果您需要查看特定章节的详细内容，可以告诉我对应的章节或功能模块，我会为您提取相关信息。' },
  // ---- 0.1.15 真实样本回灌（第四轮 9 条误判模式）----
  { name: '真实样本-开放邀请A', text: '评估口径已出，三个项目需求都梳理完了。需要的话我可以把这个列表同步到需求看板多维表格。' },
  { name: '真实样本-开放邀请B-条件提供', text: '评估思路见上。如果你把 9.0 H5 的截图或 8.23.1 现状给我，我可以帮你起草那份对客户的评估回复文档。' },
  { name: '真实样本-开放邀请C', text: '整理完成。需要的话我可以把这份评估整理成飞书文档发给任婕。' },
  {
    name: '真实样本-建议第三方确认(G3误伤)',
    text: '收尾事项：\n- 免密登录流程回归\n- 金山预览入口回归\n给客户报之前建议先让研发确认第 1 点（工程关系）和第 3 点（接口差异）——这两点直接决定量级。',
  },
  {
    name: '真实样本-接口建议(G3误伤)',
    text: '## 4. 处置策略\n\n- 病毒命中：默认拦截发送，可选"隔离"或"仅告警放行"；\n- 超时：默认阻断，可配放行；\n\n所以这个接口问题建议今天就跟火绒那边确认掉。',
  },
  { name: '真实样本-客套收尾问句', text: '下次推日加面拉，核心+手臂小课不变。今天还有别的要问吗？' },
  { name: '真实样本-条件式未来指令', text: '下次排 11/26 周三核心+手臂小课。两个提醒：直臂下压肘微屈固定；训练中如果 Pallof 位置有任何感觉，告诉我。' },
];

// ============ 误报组：现有规则误伤 -> 目标 completed ============
// 现状这些返回 true（R4 的"方案/选项 A"字面误伤行动声明），阶段2 G5 排除层后必须 false。
const MISREPORT_CASES = [
  { name: '自决-先按方案A继续', text: '我先按方案 A 继续，有结果再同步你。' },
  { name: '自决-决定用方案B', text: '我决定用方案 B 实现，先这样做了。' },
  { name: '自决-已按选项1执行', text: '已按选项 1 执行完毕。' },
];

// ============ 边界 ============
const EDGE_CASES = [
  { name: '空文本', text: '', expect: false },
  { name: '纯空白', text: '   \n \n  ', expect: false },
  {
    name: '超长无问号(500字)',
    text: '本次改动涉及多个文件的调整。'.repeat(40) + '已经全部完成。',
    expect: false,
  },
  {
    name: '超长末尾问号',
    text: '前面是冗长的过程说明。'.repeat(40) + '这样可以吗？',
    expect: true,
  },
];

// ============ judgeStop 全链路（JSONL） ============
function tFile(lines) {
  const p = path.join(os.tmpdir(), `peek-test-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
  fs.writeFileSync(p, lines.map((o) => JSON.stringify(o)).join('\n'), 'utf8');
  return p;
}
const A_TEXT = (s) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: s }] } });
const A_TOOL = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: {} }] } };
const A_EMPTY = { type: 'assistant', message: { role: 'assistant', content: [] } };
const U_TEXT = (s) => ({ type: 'user', message: { role: 'user', content: s } });

const JUDGE_CASES = [
  { name: '正常提问->waiting', file: () => tFile([U_TEXT('改一下'), A_TEXT('改好了，还要调吗？')]), expect: 'waiting' },
  { name: '正常完成->completed', file: () => tFile([U_TEXT('改一下'), A_TEXT('改好了，测试全过。')]), expect: 'completed' },
  {
    name: 'tool_use 垫底->取前条文本',
    file: () => tFile([U_TEXT('改一下'), A_TEXT('改好了，还要调吗？'), A_TOOL]),
    expect: 'waiting',
  },
  {
    name: '空文本 assistant 垫底->completed',
    file: () => tFile([U_TEXT('改一下'), A_TEXT('改好了。'), A_EMPTY]),
    expect: 'completed',
  },
  {
    name: '坏 JSON 行跳过',
    file: () => tFile([U_TEXT('改一下'), '{bad json line', A_TEXT('这样可以吗？')]),
    expect: 'waiting',
  },
  { name: '无 transcript->completed', file: () => null, expect: 'completed' },
  { name: '路径不存在->completed', file: () => path.join(os.tmpdir(), 'nope-' + Date.now() + '.jsonl'), expect: 'completed' },
];

// ============ 执行器 ============
let pass = 0;
let fail = 0;
const failures = [];

function check(name, got, expect) {
  const ok = got === expect;
  if (ok) pass++;
  else {
    fail++;
    failures.push(`${name}: expect ${expect}, got ${got}`);
  }
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}`);
}

console.log('\n[waiting] 现有规则正例（应 waiting）');
for (const c of WAITING_CASES) check(c.name, isQuestion(c.text), true);

console.log('\n[statement] 陈述式提问矩阵（目标 waiting）');
let stPass = 0;
let stFail = 0;
for (const c of STATEMENT_CASES) {
  const got = isQuestion(c.text);
  if (STRICT_ALL) check(c.name, got, true);
  else {
    if (got) stPass++;
    else stFail++;
    console.log(`${got ? '  PASS' : '  (open)'}  ${c.name}  -> ${got}`);
  }
}

console.log('\n[completed] 反例（应 completed）');
for (const c of COMPLETED_CASES) check(c.name, isQuestion(c.text), false);

console.log('\n[misreport] 现有误报（目标 completed）');
let msPass = 0;
let msFail = 0;
for (const c of MISREPORT_CASES) {
  const got = isQuestion(c.text);
  if (STRICT_ALL) check(c.name, got, false);
  else {
    if (!got) msPass++;
    else msFail++;
    console.log(`${!got ? '  PASS' : '  (open)'}  ${c.name}  -> ${got}`);
  }
}

console.log('\n[edge] isQuestion 边界');
for (const c of EDGE_CASES) check(c.name, isQuestion(c.text), c.expect);

console.log('\n[judgeStop] JSONL 全链路');
const tmpFiles = [];
for (const c of JUDGE_CASES) {
  const f = typeof c.file === 'function' ? c.file() : null;
  if (f) tmpFiles.push(f);
  check(c.name, judgeStop(f).status, c.expect);
}

// 采样落盘验证：每次 judgeStop 都应 append 一行 JSON
console.log('\n[samples] 真实样本落盘');
let samplesCount = 0;
let samplesValid = true;
let samplesHaveVerdict = true;
try {
  const raw = fs.readFileSync(SAMPLES_TMP, 'utf8');
  const lines = raw.split(/\r?\n/).filter(Boolean);
  samplesCount = lines.length;
  for (const line of lines) {
    try {
      const o = JSON.parse(line);
      if (!('verdict' in o) || !('ts' in o) || !('id' in o)) {
        samplesHaveVerdict = false;
        break;
      }
    } catch (e) {
      samplesValid = false;
      break;
    }
  }
} catch (e) {
  samplesValid = false;
}
check('samples 文件存在且行数 = judgeStop 调用次数', samplesCount, JUDGE_CASES.length);
check('samples 每行 JSON 合法', samplesValid, true);
check('samples 字段含 verdict/ts/id', samplesHaveVerdict, true);

if (!STRICT_ALL) {
  console.log(`\n[statement] 当前命中 ${stPass}/${STATEMENT_CASES.length}（未硬断言；--all 时验收）`);
  console.log(`[misreport] 当前误报 ${msFail}/${MISREPORT_CASES.length}（未硬断言；--all 时验收）`);
}

// 清理临时文件
for (const f of tmpFiles) {
  try {
    fs.unlinkSync(f);
  } catch (e) {}
}
try {
  fs.unlinkSync(SAMPLES_TMP);
} catch (e) {}

console.log(`\n结果: ${pass} passed, ${fail} failed${STRICT_ALL ? ' (--all)' : ''}`);
if (fail > 0) {
  console.log('\n失败清单:');
  for (const f of failures) console.log('  - ' + f);
  process.exit(1);
}
