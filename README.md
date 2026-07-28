# AI Task Notifier

顶部胶囊状弱通知，汇总 Claude Code 和 WorkBuddy 的任务状态变化，避免频繁切窗漏消息。

## 效果

- 屏幕顶部居中，磨砂玻璃胶囊，从上滑入，6 秒后淡出
- 三种状态色带：完成（绿）/ 需操作（黄）/ 出错（红）
- 多条通知向下堆叠，悬停暂停淡出，点击直接切到对应应用
- 系统托盘常驻，右键或点击可查看最近 50 条历史

## 项目结构

```
ai-task-notifier/
├── package.json
├── main.js                     # Electron 主进程 + 本地 HTTP 服务
├── preload.js
├── renderer/
│   ├── index.html              # 胶囊通知窗口
│   └── history.html            # 历史窗口
├── assets/tray.png
├── workers/
│   └── workbuddy_watcher.py    # WorkBuddy UIA 轮询
└── scripts/
    ├── probe_workbuddy.py      # 首次运行：探测 WorkBuddy UI 结构
    ├── claude_hook.js          # Claude Code hook 接入
    └── test_notify.js          # 手动测试通知效果
```

## 首次安装

### 1. Node 依赖

```bash
cd D:/软件/cursor/任务文件/ai-task-notifier
npm install
```

### 2. Python 依赖（用于监听 WorkBuddy）

需要 Python 3.9+：

```bash
pip install uiautomation
```

如果本机没有独立 Python，可以直接用 WorkBuddy 自带的：

```
C:\Users\admin\.workbuddy\binaries\python\versions\3.13.12\python.exe -m pip install uiautomation
```

## 启动

### 启动通知服务本体

```bash
npm start
```

启动后：
- 系统托盘会出现一个圆点图标
- 本地 HTTP 服务监听 `http://127.0.0.1:47823`
- 命令行留窗即可（用来看日志），后续可做成开机自启

### 测试通知效果

```bash
node scripts/test_notify.js
```

会连续发 4 条测试通知，验证胶囊展示、堆叠、点击是否正常。

### 启动 WorkBuddy 监听（另开一个终端）

```bash
npm run watch:workbuddy
```

或直接：

```bash
python workers/workbuddy_watcher.py
```

**首次运行前先探测**：由于 WorkBuddy UI 结构未知，先跑一次探测：

```bash
python scripts/probe_workbuddy.py > probe_output.txt
```

打开 `probe_output.txt` 检查任务列表结构，必要时调整 `workers/workbuddy_watcher.py` 的启发式规则。

## Claude Code 接入

编辑 `~/.claude/settings.json`（Windows 上是 `C:\Users\admin\.claude\settings.json`），添加 hooks：

```json
{
  "hooks": {
    "Stop": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "node D:\\软件\\cursor\\任务文件\\ai-task-notifier\\scripts\\claude_hook.js"
          }
        ]
      }
    ],
    "Notification": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "node D:\\软件\\cursor\\任务文件\\ai-task-notifier\\scripts\\claude_hook.js"
          }
        ]
      }
    ]
  }
}
```

Claude Code 会在会话完成 / 需要授权时，把事件通过 stdin 传给 `claude_hook.js`，脚本把事件转成通知。

任务名默认取当前工作目录的目录名（如 `habit-cloud-pwa`），可以据此区分不同 Claude 会话。

## HTTP 事件接口

第三方工具也可以直接向 notifier 上报事件：

```
POST http://127.0.0.1:47823/event
Content-Type: application/json

{
  "source": "任意工具名",
  "task": "任务名称",
  "status": "completed" | "waiting" | "error" | "info",
  "sourceApp": "可选：进程名或窗口标题片段，用于点击切窗",
  "message": "可选：附加消息"
}
```

## 开机自启（Windows）

后续可以做，但当前先手动 `npm start`。

要开机自启的最简方案：把下面的 `start-notifier.vbs` 放进 `Win+R` → `shell:startup` 打开的启动文件夹：

```vbs
Set ws = CreateObject("WScript.Shell")
ws.CurrentDirectory = "D:\软件\cursor\任务文件\ai-task-notifier"
ws.Run "cmd /c npm start", 0, False
```

## 常见问题

- **托盘没有图标**：`assets/tray.png` 缺失时会用内置数据 URL 兜底。
- **胶囊不出现**：确认 notifier 已启动，然后 `curl http://127.0.0.1:47823/ping` 应返回 `{"ok":true}`。
- **WorkBuddy 探测不到任务列表**：把 `probe_output.txt` 内容发给我调整规则。
- **Claude hook 无反应**：检查 `~/.claude/settings.json` 语法，`claude_hook.js` 路径要用双反斜杠。
