"""
WorkBuddy UI 探测脚本 (v2)
-------------------------
用途：找到 WorkBuddy.exe 的主窗口，把 UIA 控件树 dump 成文本。

改动：v1 版本按窗口标题里含 "workbuddy" 字样匹配，会误抓终端窗口。
     v2 版本改为按进程名 WorkBuddy.exe 匹配，可靠得多。

用法：
  1. 启动 WorkBuddy 到有任务列表的界面
  2. 运行:
     "C:\\Users\\admin\\.workbuddy\\binaries\\python\\versions\\3.13.12\\python.exe" ^
       "D:\\软件\\cursor\\任务文件\\ai-task-notifier\\scripts\\probe_workbuddy.py" > probe_output.txt
  3. 把 probe_output.txt 发给我

依赖: pip install uiautomation psutil
"""
import sys
import io
import os

try:
    import uiautomation as auto
except ImportError:
    print("请先安装依赖: pip install uiautomation", file=sys.stderr)
    sys.exit(1)

try:
    import psutil
except ImportError:
    print("请先安装依赖: pip install psutil", file=sys.stderr)
    sys.exit(1)

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')

MAX_DEPTH = 30
MAX_CHILDREN_PER_NODE = 300

TARGET_PROCESS_NAMES = {'workbuddy.exe'}


def find_workbuddy_pids():
    pids = set()
    for p in psutil.process_iter(['pid', 'name', 'exe']):
        try:
            name = (p.info['name'] or '').lower()
            if name in TARGET_PROCESS_NAMES:
                pids.add(p.info['pid'])
        except Exception:
            continue
    return pids


def find_workbuddy_windows(pids):
    """在所有顶层窗口里筛出属于 WorkBuddy 进程 且 有实际大小 的窗口。"""
    root = auto.GetRootControl()
    wins = []
    for w in root.GetChildren():
        try:
            pid = getattr(w, 'ProcessId', None)
            if pid in pids:
                r = w.BoundingRectangle
                area = max(0, r.right - r.left) * max(0, r.bottom - r.top)
                if area > 100:
                    wins.append((w, area))
        except Exception:
            continue
    wins.sort(key=lambda x: -x[1])
    return [w for w, _ in wins]


def dump(node, depth=0):
    if depth > MAX_DEPTH:
        return
    try:
        indent = '  ' * depth
        ctrl_type = node.ControlTypeName
        name = (node.Name or '').replace('\n', ' ')[:160]
        automation_id = node.AutomationId or ''
        class_name = node.ClassName or ''
        rect = ''
        try:
            r = node.BoundingRectangle
            rect = f'[{r.left},{r.top},{r.right},{r.bottom}]'
        except Exception:
            pass

        parts = [ctrl_type]
        if name:
            parts.append(f'name="{name}"')
        if automation_id:
            parts.append(f'id="{automation_id}"')
        if class_name:
            parts.append(f'cls="{class_name}"')
        if rect:
            parts.append(rect)

        print(indent + ' | '.join(parts))

        children = node.GetChildren()
        for i, c in enumerate(children):
            if i >= MAX_CHILDREN_PER_NODE:
                print(indent + f'  ... ({len(children) - i} more children truncated)')
                break
            dump(c, depth + 1)
    except Exception as e:
        print('  ' * depth + f'<error: {e}>')


def dump_top_level_summary():
    print('=== 所有顶层窗口一览（供人工识别） ===')
    root = auto.GetRootControl()
    for w in root.GetChildren():
        try:
            pid = getattr(w, 'ProcessId', 0)
            pname = ''
            try:
                pname = psutil.Process(pid).name()
            except Exception:
                pass
            name = (w.Name or '').replace('\n', ' ')[:80]
            print(f'  pid={pid:>6} proc={pname:<25} class={w.ClassName!r:<40} name={name!r}')
        except Exception:
            pass


def main():
    pids = find_workbuddy_pids()
    print(f'=== WorkBuddy 进程 PID: {sorted(pids) if pids else "未找到"} ===')

    if not pids:
        print('未找到 WorkBuddy.exe 进程。请确认 WorkBuddy 已启动。')
        print()
        dump_top_level_summary()
        sys.exit(2)

    wins = find_workbuddy_windows(pids)
    if not wins:
        print('找到了 WorkBuddy 进程，但没有匹配的顶层窗口。')
        print('可能是隐藏窗口，或窗口没有可访问性支持。')
        print()
        dump_top_level_summary()
        sys.exit(3)

    for idx, w in enumerate(wins):
        print(f'\n=== WorkBuddy 窗口 #{idx + 1} ===')
        try:
            print(f'Name: {w.Name}')
            print(f'ClassName: {w.ClassName}')
            print(f'ProcessId: {w.ProcessId}')
            r = w.BoundingRectangle
            print(f'BoundingRectangle: [{r.left},{r.top},{r.right},{r.bottom}]  ({r.right-r.left}x{r.bottom-r.top})')
        except Exception as e:
            print(f'<meta error: {e}>')
        print('--- Control Tree ---')
        dump(w)

    print('\n')
    dump_top_level_summary()


if __name__ == '__main__':
    main()
