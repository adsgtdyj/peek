// Peek 端到端冒烟测试：通过 CDP 驱动 Electron renderer，通过 HTTP 注入事件。
// 用法：node scripts/smoke_test.cjs

const http = require('http');
const fs = require('fs');
const path = require('path');

const CDP_HOST = '127.0.0.1';
const CDP_PORT = 9222;
const APP_PORT = 47823;
const REPORT_DIR = path.resolve(__dirname, '..', 'smoke-shots-' + Date.now());
fs.mkdirSync(REPORT_DIR, { recursive: true });

let msgId = 0;
const pending = new Map();

function cdpSend(ws, method, params = {}) {
  const id = ++msgId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

function httpReq(method, pathStr, body) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request(
      {
        host: '127.0.0.1',
        port: APP_PORT,
        method,
        path: pathStr,
        headers: data
          ? { 'Content-Type': 'application/json', 'Content-Length': data.length }
          : {},
      },
      (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => resolve({ status: res.statusCode, body: buf }));
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function getWsUrl() {
  const res = await fetch(`http://${CDP_HOST}:${CDP_PORT}/json`);
  const targets = await res.json();
  const target = targets.find((t) => t.type === 'page');
  if (!target) throw new Error('no page target');
  return target.webSocketDebuggerUrl;
}

async function evaluate(ws, expression) {
  const r = await cdpSend(ws, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (r.error) throw new Error('CDP error: ' + JSON.stringify(r.error));
  return r.result?.value;
}

async function screenshot(ws, name) {
  const r = await cdpSend(ws, 'Page.captureScreenshot', { format: 'png' });
  if (r.error) throw new Error('screenshot failed: ' + JSON.stringify(r.error));
  const file = path.join(REPORT_DIR, name + '.png');
  fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  return file;
}

const results = [];
function record(name, verdict, detail) {
  results.push({ name, verdict, detail });
  console.log(`[${verdict}] ${name} - ${detail}`);
}

async function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const wsUrl = await getWsUrl();
  console.log('CDP target:', wsUrl);

  const ws = new WebSocket(wsUrl);
  await new Promise((r, s) => {
    ws.addEventListener('open', r);
    ws.addEventListener('error', s);
  });

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  });

  // 启用 Page 域以调用 captureScreenshot
  await cdpSend(ws, 'Page.enable');

  // === 场景 1: /ping 健康检查 ===
  try {
    const r = await httpReq('GET', '/ping');
    const ok = r.status === 200 && JSON.parse(r.body).ok === true;
    record('/ping 健康检查', ok ? 'PASS' : 'FAIL', `status=${r.status} body=${r.body}`);
  } catch (e) {
    record('/ping 健康检查', 'FAIL', e.message);
  }

  // === 场景 2: 404 未知路径 ===
  try {
    const r = await httpReq('GET', '/unknown');
    record('未知路径返回 404', r.status === 404 ? 'PASS' : 'FAIL', `status=${r.status}`);
  } catch (e) {
    record('未知路径返回 404', 'FAIL', e.message);
  }

  // === 场景 3: Claude 完成事件 -> 胶囊显示 ===
  try {
    const payload = {
      source: 'claude',
      task: 'SmokeTest: Claude 任务完成',
      status: 'completed',
      sourceApp: 'claude',
      message: 'fake completed event',
    };
    const r = await httpReq('POST', '/event', payload);
    const okResp = r.status === 200 && JSON.parse(r.body).ok === true;
    await wait(300);
    const task = await evaluate(
      ws,
      `document.querySelector('.capsule.status-completed .task')?.textContent || ''`,
    );
    const source = await evaluate(
      ws,
      `document.querySelector('.capsule.status-completed .source')?.textContent || ''`,
    );
    const tag = await evaluate(
      ws,
      `document.querySelector('.capsule.status-completed .status-tag')?.textContent || ''`,
    );
    const shot = await screenshot(ws, 'claude-completed');
    const ok =
      okResp &&
      task.includes('Claude 任务完成') &&
      source.toUpperCase().includes('CLAUDE') &&
      tag === '已完成';
    record(
      'Claude completed 事件渲染',
      ok ? 'PASS' : 'FAIL',
      `resp=${r.body} task="${task}" source="${source}" tag="${tag}" shot=${path.basename(shot)}`,
    );
  } catch (e) {
    record('Claude completed 事件渲染', 'FAIL', e.message);
  }

  // === 场景 4: 等待状态（waiting，黄色脉冲 + 15s 计时） ===
  try {
    const payload = {
      source: 'workbuddy',
      task: 'SmokeTest: 需要你确认操作',
      status: 'waiting',
      sourceApp: 'workbuddy',
    };
    await httpReq('POST', '/event', payload);
    await wait(300);
    const cls = await evaluate(
      ws,
      `document.querySelector('.capsule.status-waiting')?.className || ''`,
    );
    const tag = await evaluate(
      ws,
      `document.querySelector('.capsule.status-waiting .status-tag')?.textContent || ''`,
    );
    const duration = await evaluate(
      ws,
      `getComputedStyle(document.querySelector('.capsule.status-waiting .progress')).animationDuration`,
    );
    const shot = await screenshot(ws, 'waiting');
    const ok =
      cls.includes('status-waiting') &&
      cls.includes('visible') &&
      tag === '需操作' &&
      duration.includes('15s');
    record(
      'waiting 状态渲染',
      ok ? 'PASS' : 'FAIL',
      `cls="${cls}" tag="${tag}" duration="${duration}" shot=${path.basename(shot)}`,
    );
  } catch (e) {
    record('waiting 状态渲染', 'FAIL', e.message);
  }

  // === 场景 5: error 状态 ===
  try {
    await httpReq('POST', '/event', {
      source: 'claude',
      task: 'SmokeTest: 命令执行失败',
      status: 'error',
    });
    await wait(300);
    const tag = await evaluate(
      ws,
      `document.querySelector('.capsule.status-error .status-tag')?.textContent || ''`,
    );
    const accent = await evaluate(
      ws,
      `getComputedStyle(document.querySelector('.capsule.status-error')).getPropertyValue('--accent') || getComputedStyle(document.querySelector('.capsule.status-error .dot')).background`,
    );
    const shot = await screenshot(ws, 'error');
    const ok = tag === '出错';
    record('error 状态渲染', ok ? 'PASS' : 'FAIL', `tag="${tag}" accent="${accent}" shot=${path.basename(shot)}`);
  } catch (e) {
    record('error 状态渲染', 'FAIL', e.message);
  }

  // === 场景 6: info 状态 + 多胶囊共存 ===
  try {
    for (let i = 0; i < 3; i++) {
      await httpReq('POST', '/event', {
        source: 'test',
        task: `Info ${i}`,
        status: 'info',
      });
      await wait(80);
    }
    await wait(300);
    const count = await evaluate(ws, `document.querySelectorAll('.capsule').length`);
    const shot = await screenshot(ws, 'multi-capsules');
    const ok = count >= 3;
    record('多胶囊共存', ok ? 'PASS' : 'FAIL', `count=${count} shot=${path.basename(shot)}`);
  } catch (e) {
    record('多胶囊共存', 'FAIL', e.message);
  }

  // === 场景 7: 错误负载（非 JSON / 缺字段） ===
  try {
    const r1 = await httpReq('POST', '/event', null);
    // 直接发原始非 JSON
    const r2 = await new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: APP_PORT, method: 'POST', path: '/event', headers: { 'Content-Type': 'text/plain' } },
        (res) => {
          let b = '';
          res.on('data', (c) => (b += c));
          res.on('end', () => resolve({ status: res.statusCode, body: b }));
        },
      );
      req.on('error', reject);
      req.write('not-json');
      req.end();
    });
    const ok = r1.status === 400 && r2.status === 400;
    record('错误负载返回 400', ok ? 'PASS' : 'FAIL', `empty=${r1.status} nonjson=${r2.status}`);
  } catch (e) {
    record('错误负载返回 400', 'FAIL', e.message);
  }

  // === 场景 8: 胶囊自动消失（默认 6s） ===
  try {
    await evaluate(ws, `document.querySelectorAll('.capsule').forEach(el => el.remove())`);
    await wait(100);
    await httpReq('POST', '/event', {
      source: 'autoremove',
      task: 'Autoremove test',
      status: 'info',
    });
    await wait(300);
    const before = await evaluate(ws, `document.querySelectorAll('.capsule').length`);
    await wait(6500);
    const after = await evaluate(ws, `document.querySelectorAll('.capsule').length`);
    const ok = before === 1 && after === 0;
    record('胶囊 6s 自动消失', ok ? 'PASS' : 'FAIL', `before=${before} after=${after}`);
  } catch (e) {
    record('胶囊 6s 自动消失', 'FAIL', e.message);
  }

  // === 场景 9: 关闭按钮（点击 .close） ===
  try {
    await httpReq('POST', '/event', {
      source: 'close',
      task: 'Close button test',
      status: 'waiting', // 15s 不消失方便测
    });
    await wait(300);
    const before = await evaluate(ws, `document.querySelectorAll('.capsule').length`);
    // 模拟点击 close 按钮 - 通过 CDP dispatch mouse event
    await evaluate(ws, `
      const el = document.querySelector('.capsule .close');
      if (el) {
        const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'target', { value: el });
        el.dispatchEvent(ev);
        // 直接走 click handler 路径
        const capsule = el.closest('.capsule');
        if (capsule) capsule.querySelector('.close').click();
      }
    `);
    await wait(400);
    const after = await evaluate(ws, `document.querySelectorAll('.capsule').length`);
    const ok = before === 1 && after === 0;
    record('点击关闭按钮移除胶囊', ok ? 'PASS' : 'FAIL', `before=${before} after=${after}`);
  } catch (e) {
    record('点击关闭按钮移除胶囊', 'FAIL', e.message);
  }

  // === 场景 10: 控制台错误检查 ===
  try {
    // 启用 console 域
    await cdpSend(ws, 'Runtime.enable');
    // 等待 1s 收集
    await wait(500);
    const r = await evaluate(ws, `(window.__consoleErrors || []).length`);
    // 安装错误捕获
    await evaluate(ws, `
      window.__consoleErrors = window.__consoleErrors || [];
      if (!window.__errInstalled) {
        window.__errInstalled = true;
        window.addEventListener('error', (e) => window.__consoleErrors.push(e.message));
        const origErr = console.error;
        console.error = (...args) => { window.__consoleErrors.push(args.join(' ')); origErr.apply(console, args); };
      }
    `);
    // 触发一些操作
    await httpReq('POST', '/event', { source: 'final', task: 'Final check', status: 'info' });
    await wait(500);
    const errCount = await evaluate(ws, `(window.__consoleErrors || []).length`);
    const ok = errCount === 0;
    record('renderer 无 console 错误', ok ? 'PASS' : 'WARN', `errors=${errCount}`);
  } catch (e) {
    record('renderer 无 console 错误', 'WARN', e.message);
  }

  ws.close();

  // === 生成报告 ===
  const ts = new Date();
  const stamp = ts.toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const reportPath = path.resolve(__dirname, '..', `smoke-report-${stamp}.md`);
  const pass = results.filter((r) => r.verdict === 'PASS').length;
  const fail = results.filter((r) => r.verdict === 'FAIL').length;
  const warn = results.filter((r) => r.verdict === 'WARN').length;
  const lines = [
    `# Peek 自动化冒烟测试报告`,
    ``,
    `- 时间: ${ts.toISOString()}`,
    `- 目标: ai-task-notifier (Electron 31.7.7 / Chrome 126)`,
    `- CDP: ws://127.0.0.1:${CDP_PORT}`,
    `- HTTP: http://127.0.0.1:${APP_PORT}`,
    `- 截图目录: ${path.basename(REPORT_DIR)}/`,
    ``,
    `## 汇总`,
    ``,
    `| 结果 | 数量 |`,
    `|---|---|`,
    `| PASS | ${pass} |`,
    `| FAIL | ${fail} |`,
    `| WARN | ${warn} |`,
    `| 总计 | ${results.length} |`,
    ``,
    `## 详细用例`,
    ``,
    ...results.map(
      (r) => `### [${r.verdict}] ${r.name}\n\n${r.detail}\n`,
    ),
  ];
  fs.writeFileSync(reportPath, lines.join('\n'));
  console.log(`\n报告已生成: ${reportPath}`);
  console.log(`截图目录: ${REPORT_DIR}`);
  console.log(`PASS=${pass} FAIL=${fail} WARN=${warn}`);
}

main().catch((e) => {
  console.error('FATAL:', e);
  process.exit(1);
});
