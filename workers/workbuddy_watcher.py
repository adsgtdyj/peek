"""
WorkBuddy 任务状态监听 (v2)
--------------------------
基于 v1 探测得到的真实 UI 结构，调整为如下策略：

  - WorkBuddy 是 Electron/Chromium 应用，无障碍树里能读到文本
  - 每个 WorkBuddy 窗口对应一个当前活跃 session（右侧主区）
  - 关键状态信号（visible TextControl 的 Name）：
      * "所有任务已完成"           -> completed
      * "任务列表 X/Y"（X==Y）     -> completed（备份检测）
      * "等待/授权/待确认/需要确认" -> waiting
  - 当前 session 标题在窗口顶部 "Edit title" 按钮左边的 TextControl

  策略：
    - 每 POLL_INTERVAL 秒扫描一次
    - 记录每个窗口的 (session_title, status)
    - 状态从其他值 -> completed 或 waiting 时触发通知
    - 首次观察不触发通知（避免启动瞬间轰炸）

依赖: pip install uiautomation psutil requests
"""
import json
import os
import re
import sys
import time
import traceback
from urllib import request as urlreq
from urllib.error import URLError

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


NOTIFIER_URL = os.environ.get('NOTIFIER_URL', 'http://127.0.0.1:47823/event')
POLL_INTERVAL = float(os.environ.get('POLL_INTERVAL', '2.0'))
DEBUG = os.environ.get('DEBUG', '0') == '1'

TARGET_PROCESS_NAMES = {'workbuddy.exe'}

# 状态识别正则（针对可见 TextControl.Name）
COMPLETED_PATTERNS = [
    re.compile(r'所有任务(已)?完成'),
    re.compile(r'^任务已完成$'),
    re.compile(r'\b(all\s+tasks?\s+)?complete[d]?\b', re.I),
]
WAITING_PATTERNS = [
    re.compile(r'(等待|待确认|待审批|需要确认|需要授权|请确认|请授权|等待授权|等待批准)'),
    re.compile(r'(waiting|approval|approve|confirm|permission)', re.I),
]
ERROR_PATTERNS = [
    re.compile(r'(执行失败|任务失败|发生错误|出错)'),
    re.compile(r'(failed|error occurred)', re.I),
]
# 任务列表 X/Y 完成度模式
TASK_PROGRESS_PATTERN = re.compile(r'任务列表\s*(\d+)\s*/\s*(\d+)')


def find_workbuddy_pids():
    pids = set()
    for p in psutil.process_iter(['pid', 'name']):
        try:
            name = (p.info['name'] or '').lower()
            if name in TARGET_PROCESS_NAMES:
                pids.add(p.info['pid'])
        except Exception:
            continue
    return pids


def find_workbuddy_main_windows():
    """返回 (window, pid, rect_area) 列表，按面积降序。只取有实际 UI 的窗口。"""
    pids = find_workbuddy_pids()
    if not pids:
        return []
    root = auto.GetRootControl()
    wins = []
    for w in root.GetChildren():
        try:
            pid = getattr(w, 'ProcessId', None)
            if pid not in pids:
                continue
            # 只要有 DocumentControl 子节点（即 Chromium 渲染的窗口）
            has_doc = any(
                (c.ControlTypeName == 'DocumentControl')
                for c in w.GetChildren()
            )
            if not has_doc:
                continue
            r = w.BoundingRectangle
            area = max(0, r.right - r.left) * max(0, r.bottom - r.top)
            if area > 10000:
                wins.append((w, pid, area))
        except Exception:
            continue
    wins.sort(key=lambda x: -x[2])
    return wins


def is_visible(node):
    """判断节点是否可见：BoundingRectangle 非零面积。"""
    try:
        r = node.BoundingRectangle
        return (r.right - r.left) > 0 and (r.bottom - r.top) > 0
    except Exception:
        return False


def walk_visible_texts(node, out, depth=0):
    """收集当前窗口下所有可见 TextControl 的 Name 文本。"""
    if depth > 40:
        return
    try:
        if node.ControlTypeName == 'TextControl' and is_visible(node):
            name = (node.Name or '').strip()
            if name:
                out.append(name)
        for c in node.GetChildren():
            walk_visible_texts(c, out, depth + 1)
    except Exception:
        pass


def find_session_title(win):
    """
    找到当前 session 标题：在 'Edit title' 按钮附近的可见 TextControl。
    策略：找 ButtonControl.Name=='Edit title'，取其父级下第一个可见 TextControl。
    退化策略：找 ControlType == GroupControl 且其中恰好有 Edit title 按钮的容器。
    """
    def walk(node, depth=0):
        if depth > 40:
            return None
        try:
            for c in node.GetChildren():
                try:
                    if c.ControlTypeName == 'ButtonControl' and (c.Name or '') == 'Edit title':
                        # 找到 Edit title 按钮，取它的父节点里的可见 TextControl
                        parent = c.GetParentControl()
                        if parent:
                            for sib in parent.GetChildren():
                                if sib is c:
                                    continue
                                # 直接子的 TextControl
                                if sib.ControlTypeName in ('TextControl', 'GroupControl') and is_visible(sib):
                                    txts = []
                                    walk_visible_texts(sib, txts)
                                    if txts:
                                        return txts[0]
                except Exception:
                    pass
                found = walk(c, depth + 1)
                if found:
                    return found
        except Exception:
            pass
        return None
    return walk(win)


def classify_status(texts):
    """
    根据当前窗口的所有可见文本，判定活跃 session 的状态。
    优先级: error > waiting > completed > running
    """
    joined = '\n'.join(texts)

    for p in ERROR_PATTERNS:
        if p.search(joined):
            return 'error'
    for p in WAITING_PATTERNS:
        if p.search(joined):
            return 'waiting'
    for p in COMPLETED_PATTERNS:
        if p.search(joined):
            return 'completed'

    m = TASK_PROGRESS_PATTERN.search(joined)
    if m:
        x, y = int(m.group(1)), int(m.group(2))
        if x >= y and y > 0:
            return 'completed'
        return 'running'

    return 'unknown'


def post_event(evt):
    body = json.dumps(evt, ensure_ascii=False).encode('utf-8')
    req = urlreq.Request(NOTIFIER_URL, data=body, headers={'Content-Type': 'application/json'})
    try:
        with urlreq.urlopen(req, timeout=2) as r:
            r.read()
    except URLError as e:
        if DEBUG:
            print(f'[watcher] post failed: {e}', file=sys.stderr)


def main():
    # 每个窗口的最后一次状态 (window_key -> (title, status))
    last_state = {}
    # 每个 (title, status) 上次上报的时间，避免同一状态短时间重复通知
    last_reported = {}
    first_pass = True

    print(f'[watcher] started, polling every {POLL_INTERVAL}s -> {NOTIFIER_URL}')

    while True:
        try:
            wins = find_workbuddy_main_windows()
            if not wins:
                if DEBUG:
                    print('[watcher] no WorkBuddy window found')
                time.sleep(POLL_INTERVAL)
                continue

            current_keys = set()
            for w, pid, _area in wins:
                key = f'pid:{pid}'
                current_keys.add(key)

                # 提取当前 session 标题
                title = find_session_title(w) or 'WorkBuddy'

                # 收集可见文本 -> 判定状态
                texts = []
                walk_visible_texts(w, texts)
                status = classify_status(texts)

                if DEBUG:
                    print(f'[watcher] {key} title={title!r} status={status!r} #texts={len(texts)}')

                prev = last_state.get(key)
                last_state[key] = (title, status)

                if first_pass:
                    continue

                if prev is None:
                    continue
                prev_title, prev_status = prev

                # 状态从其他值 -> completed / waiting / error 时才通知
                if status in ('completed', 'waiting', 'error') and status != prev_status:
                    dedupe_key = (title, status)
                    now = time.time()
                    last_ts = last_reported.get(dedupe_key, 0)
                    # 同一 title+status 组合 30 秒内不重复上报
                    if now - last_ts < 30:
                        continue
                    last_reported[dedupe_key] = now

                    post_event({
                        'source': 'WorkBuddy',
                        'task': title,
                        'status': status,
                        'sourceApp': 'WorkBuddy',
                    })
                    print(f'[watcher] notified: {title!r} -> {status}')

            # 清理已消失的窗口状态
            for k in list(last_state.keys()):
                if k not in current_keys:
                    last_state.pop(k, None)

            first_pass = False
        except Exception:
            traceback.print_exc()

        time.sleep(POLL_INTERVAL)


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        print('\n[watcher] stopped.')
