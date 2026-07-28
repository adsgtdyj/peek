#!/usr/bin/env node
/**
 * 手动测试脚本：往 notifier 发几条测试事件，验证胶囊展示效果
 * 用法: node scripts/test_notify.js
 */
const http = require('http');

const events = [
  { source: 'Claude Code', task: '修复登录 bug', status: 'completed', sourceApp: 'WindowsTerminal' },
  { source: 'WorkBuddy', task: '生成周报草稿', status: 'waiting', sourceApp: 'WorkBuddy' },
  { source: 'Claude Code', task: '数据清洗脚本', status: 'error', sourceApp: 'WindowsTerminal' },
  { source: 'WorkBuddy', task: '重构组件树', status: 'completed', sourceApp: 'WorkBuddy' },
];

async function send(evt, delay) {
  await new Promise((r) => setTimeout(r, delay));
  const body = Buffer.from(JSON.stringify(evt));
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: 47823,
        path: '/event',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': body.length },
      },
      (res) => {
        res.on('data', () => {});
        res.on('end', () => resolve());
      },
    );
    req.on('error', (e) => {
      console.error('发送失败：', e.message, '- 请确认 notifier 已启动（npm start）');
      resolve();
    });
    req.write(body);
    req.end();
  });
}

(async () => {
  for (let i = 0; i < events.length; i++) {
    await send(events[i], i === 0 ? 0 : 800);
    console.log(`已发送 [${i + 1}/${events.length}]`, events[i].task);
  }
})();
