#!/usr/bin/env node
/**
 * 交互测试脚本:慢节奏发各种事件,留时间让用户测悬停暂停 / 移开恢复 / 淡出后鼠标不卡。
 * 用法: node scripts/test_interactive.js
 */
const http = require('http');

const HOST = '127.0.0.1';
const PORT = 47823;

function send(evt) {
  return new Promise((resolve) => {
    const body = Buffer.from(JSON.stringify(evt));
    const req = http.request(
      { host: HOST, port: PORT, path: '/event', method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } },
      (res) => { res.on('data', () => {}); res.on('end', () => resolve()); },
    );
    req.on('error', (e) => { console.error('  发送失败:', e.message); resolve(); });
    req.write(body);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  console.log('=== 1/6 完成(绿,6 秒)===');
  console.log('  请把鼠标移到胶囊上验证:进度条暂停、移开后继续、淡出后鼠标不卡。');
  await send({ source: 'Claude Code', task: '修复登录 bug', status: 'completed', sourceApp: 'WindowsTerminal' });
  await sleep(9000);

  console.log('=== 2/6 需操作(黄,15 秒,带脉冲点)===');
  console.log('  请测:悬停暂停脉冲、移开恢复、淡出后鼠标不卡。');
  await send({ source: '周报机器人', task: '生成周报草稿', status: 'waiting', sourceApp: '周报机器人' });
  await sleep(16000);

  console.log('=== 3/6 出错(红,6 秒)===');
  await send({ source: 'Claude Code', task: '数据清洗脚本', status: 'error', sourceApp: 'WindowsTerminal' });
  await sleep(9000);

  console.log('=== 4/6 通知(蓝,6 秒)===');
  await send({ source: 'Peek', task: 'Peek 已就绪', status: 'info' });
  await sleep(9000);

  console.log('=== 5/6 长任务名(测试省略号)===');
  await send({
    source: 'Claude Code',
    task: '重构用户认证模块并迁移到新的 JWT 中间件,同时清理遗留的 session cookie 兼容代码',
    status: 'completed',
    sourceApp: 'WindowsTerminal',
  });
  await sleep(9000);

  console.log('=== 6/6 堆叠(4 条几乎同时)===');
  console.log('  请测:悬停其中一条,其他条应正常淡出,被悬停那条不应被吞点击。');
  await send({ source: 'Claude Code', task: '修复登录 bug', status: 'completed', sourceApp: 'WindowsTerminal' });
  await sleep(300);
  await send({ source: '周报机器人', task: '生成周报草稿', status: 'waiting', sourceApp: '周报机器人' });
  await sleep(300);
  await send({ source: 'Claude Code', task: '数据清洗脚本', status: 'error', sourceApp: 'WindowsTerminal' });
  await sleep(300);
  await send({ source: 'Peek', task: 'Peek 已就绪', status: 'info' });
  await sleep(2000);

  console.log('\n全部发送完毕。继续观察胶囊淡出后鼠标是否恢复正常。');
})();
