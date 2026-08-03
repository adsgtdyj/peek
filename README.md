# Peek

顶部磨砂玻璃胶囊通知,把 Claude Code 的任务状态变化(完成 / 需操作)以不打断的方式呈现。多会话、多项目并行时不用切窗看进度。

## 效果

- 屏幕顶部居中磨砂胶囊,滑入 -> 6 秒淡出(需操作状态 15 秒,可悬停暂停)
- 三种状态色带:完成(绿)/ 需操作(黄)/ 出错(红)/ 通知(蓝)
- 多条堆叠、悬停暂停、点击切到对应窗口
- 多显示器:每个屏顶部各开一个胶囊窗口
- 系统托盘常驻,查看最近 50 条历史

完成(绿):

![完成](assets/screenshots/01-completed.png)

需操作(黄,15 秒,带脉冲点):

![需操作](assets/screenshots/02-waiting.png)

出错(红):

![出错](assets/screenshots/03-error.png)

通知(蓝):

![通知](assets/screenshots/04-info.png)

多条堆叠:

![堆叠](assets/screenshots/05-stack.png)

## 下载安装

去 [Releases](https://github.com/adsgtdyj/peek/releases) 下载最新 `Peek-Setup-x.x.x.exe`,双击安装。

- perUser 安装(免 UAC 管理员权限)
- 可选安装目录
- 自动创建桌面 + 开始菜单快捷方式

## 接入 Claude Code

1. 启动 Peek(托盘出现图标,顶部弹「Peek 已就绪」胶囊)。
2. 右键托盘 -> 「接入claude」。
3. 点「接入 Claude Code」按钮。
4. 点「发送测试通知」验证。

接入会自动:
- 释放 hook 副本到 `~/.peek/claude_hook.js`(绕开 asar 限制,不依赖安装路径)
- 安全合并 `~/.claude/settings.json` 的 Stop / Notification hook(写入前自动备份,幂等,JSON 损坏时拒绝覆盖不破坏原文件)
- 旧版本 dev 路径 hook 会自动迁移到新路径

取消接入会精确移除 Peek 注册的 hook,其他 hook(如提示音)原样保留。

## 依赖

- 已安装 [Claude Code](https://claude.com/claude-code)
- 机器有 `node` 在 PATH(hook 脚本用 node 跑,外部进程读不进 asar)

## 自启与托盘

- 右键托盘 -> 「开机启动」可切换是否开机自启(切换后有胶囊即时确认)
- 点击托盘图标打开通知历史
- 右键 -> 「接入claude」打开设置窗
- 右键 -> 「退出」完全退出

## HTTP 事件接口(给第三方工具用)

任意脚本 / 工具都可以 POST 到本地端口上报事件:

```
POST http://127.0.0.1:47823/event
Content-Type: application/json

{
  "source": "工具名",
  "task": "任务名称",
  "status": "completed" | "waiting" | "error" | "info",
  "sourceApp": "可选:进程名或窗口标题片段,点击胶囊时切到该窗口",
  "message": "可选:附加消息"
}
```

健康检查:`GET http://127.0.0.1:47823/ping` 返回 `{"ok":true,"version":"0.1.0"}`。

## 已知限制

- **Stop 被打断不发**:Claude Code 会话被 ESC 或崩溃打断时 Stop hook 不触发(hook 层兜不住),可在 `~/.peek/hook.log` 事后查漏。
- **反问检测是启发式**:靠末尾问号 / "请X" 语气判断,陈述式提问可能漏判。
- **英文任务名翻译**:当前依赖作者 ARK key,后续会改为用户自填邀请码走中转。
- **仅 Windows**:暂无 macOS / Linux 版本。

## 项目结构

```
ai-task-notifier/
├── main.js                # Electron 主进程 + HTTP 服务 + Claude 接入逻辑
├── preload.js
├── renderer/
│   ├── index.html         # 胶囊通知窗口(顶部)
│   ├── history.html       # 历史窗口
│   └── settings.html      # 接入/设置窗
├── scripts/
│   ├── claude_hook.js      # Claude Code hook(会被释放到 ~/.peek/)
│   └── test_notify.js     # 手动发测试通知
└── assets/                # 图标
```

## 从源码构建

```bash
npm install
npm start              # 开发模式
npm run dist           # 出 NSIS 安装包到 dist/Peek-Setup-x.x.x.exe
```

## License

MIT
