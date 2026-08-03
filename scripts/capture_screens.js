#!/usr/bin/env node
/**
 * 截图脚本：触发不同状态通知,调 PowerShell 截屏。
 * 用法: node scripts/capture_screens.js
 */
const http = require('http');
const { execSync } = require('child_process');
const path = require('path');

const HOST = '127.0.0.1';
const PORT = 47823;
const OUT_DIR = path.join(__dirname, '..', 'assets', 'screenshots');
const PS_SCRIPT = path.join(__dirname, 'screenshot.ps1');

function sendEvent(evt) {
  const body = Buffer.from(JSON.stringify(evt));
  return new Promise((resolve) => {
    const req = http.request(
      { host: HOST, port: PORT, path: '/event', method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } },
      (res) => { res.on('data', () => {}); res.on('end', () => resolve()); },
    );
    req.on('error', (e) => { console.error('发送失败:', e.message); resolve(); });
    req.write(body);
    req.end();
  });
}

function capture(name, w = 0, h = 0, ox = 0, oy = 0) {
  const out = path.join(OUT_DIR, name);
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS_SCRIPT, '-OutPath', out];
  if (w) args.push('-Width', w);
  if (h) args.push('-Height', h);
  if (ox) args.push('-OffsetX', ox);
  if (oy) args.push('-OffsetY', oy);
  execSync(`powershell ${args.map((a) => `"${a}"`).join(' ')}`, { stdio: 'inherit' });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 只截顶部窄条:胶囊在屏幕顶部,全屏截图会把桌面内容一起带进公开仓库。
const BAND = 150;
const STACK_BAND = 320;

(async () => {
  // 1. 单个完成状态
  await sendEvent({ source: 'Claude Code', task: '修复登录 bug', status: 'completed', sourceApp: 'WindowsTerminal' });
  await sleep(1500);
  capture('01-completed.png', 0, BAND);

  await sleep(7000); // 等淡出

  // 2. 需操作状态(黄色,15 秒)
  await sendEvent({ source: 'WorkBuddy', task: '生成周报草稿', status: 'waiting', sourceApp: 'WorkBuddy' });
  await sleep(1500);
  capture('02-waiting.png', 0, BAND);

  await sleep(2000);

  // 3. 出错状态
  await sendEvent({ source: 'Claude Code', task: '数据清洗脚本', status: 'error', sourceApp: 'WindowsTerminal' });
  await sleep(1500);
  capture('03-error.png', 0, BAND);

  await sleep(7000);

  // 4. 通知状态(蓝色)
  await sendEvent({ source: 'Peek', task: 'Peek 已就绪', status: 'info' });
  await sleep(1500);
  capture('04-info.png', 0, BAND);

  await sleep(7000);

  // 5. 多条堆叠(几乎同时)
  await sendEvent({ source: 'Claude Code', task: '修复登录 bug', status: 'completed', sourceApp: 'WindowsTerminal' });
  await sleep(300);
  await sendEvent({ source: 'WorkBuddy', task: '生成周报草稿', status: 'waiting', sourceApp: 'WorkBuddy' });
  await sleep(300);
  await sendEvent({ source: 'Claude Code', task: '数据清洗脚本', status: 'error', sourceApp: 'WindowsTerminal' });
  await sleep(300);
  await sendEvent({ source: 'Peek', task: 'Peek 已就绪', status: 'info' });
  await sleep(1800);
  capture('05-stack.png', 0, STACK_BAND);

  console.log('All captures done.');
})();
