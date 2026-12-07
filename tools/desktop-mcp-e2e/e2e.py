"""e2e.py —— 内置桌面 MCP 的验收台。

用真实的 windows-mcp server（stdio）操作两个夹具窗口（fixture.ps1），有两种跑法：

  functional  不依赖模型。在真实桌面上验证 Find 的歧义防呆与编号防呆、Find 选窗的快慢路径是否一致、
              WaitFor(active_window) 的前台切换：点没点、点了谁、等多久、判定来自哪一层；并对比两份 wheel
              的查找往返耗时与建树占比（窄窗口 / 元素多的原生窗口，--web 再加复杂浏览器窗口）。
  model       用真实模型（OpenAI 兼容接口，原生工具调用）驱动桌面工具，对比「旧工具说明」
              与「新工具说明」下的调用序列：是一次 Find 到位，还是先 Snapshot 再 Click。

用法（仓库根；夹具窗口会出现在屏幕左上角并占用前台，跑完自动关闭）：
  python tools/desktop-mcp-e2e/e2e.py functional --wheel docs/mcp-desktop/<当前 wheel> \\
      [--baseline-wheel <旧 wheel>] [--web]
      [--baseline-wheel <旧 wheel>]
  python tools/desktop-mcp-e2e/e2e.py model --wheel <新 wheel> --baseline-wheel <旧 wheel> --runs 10 \\
      --attach both
              读图用例（S4）再各跑一遍「截图结果自带画面」（--attach both），量出省掉的 read_image 轮次。

模型端点取环境变量 E2E_MODEL_BASE_URL / E2E_MODEL_API_KEY / E2E_MODEL（默认 Qwen3.8-27B）。
只依赖标准库与 uvx。

安全边界（把工具交给模型时由这里守住）：
  · 只放行观察与输入类工具，其余一律回「本验收不可用」；
  · Snapshot / Screenshot / Find 一律限定在夹具窗口内——别的窗口的标题与元素不进模型上下文；
  · 按坐标的点击先核对落在夹具窗口的矩形内，不按坐标的输入先核对前台就是夹具窗口。
"""

import argparse
import base64
import ctypes
import json
import os
import random
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from ctypes import wintypes

HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURE_PS1 = os.path.join(HERE, "fixture.ps1")

TITLE_A = "CDT-E2E-FIXTURE-A"
TITLE_A_RENAMED = "CDT-E2E-FIXTURE-A-RENAMED"
TITLE_B = "CDT-E2E-FIXTURE-B"
# 元素多的原生窗口（按钮按需生成）与复杂浏览器窗口（Chrome 应用模式打开的本地页面）：只用来量
# 「建树占整次采集的比例」和两种窗口上的查找对照，不参与点击场景。
TITLE_C = "CDT-E2E-FIXTURE-C"
WEB_TITLE = "CDT-E2E-FIXTURE-WEB"
DENSE_CONTROLS = 300

# 应用写进 mcp.json 的默认环境变量（internal/desktopmcp.defaultEnv）。
ENV = {
    "WINDOWS_MCP_SCREENSHOT_SCALE": "0.75",
    "WINDOWS_MCP_DISABLE_FLASH": "1",
    "WINDOWS_MCP_SCREENSHOT_BACKEND": "auto",
    "WINDOWS_MCP_MAX_TREE_ELEMENTS": "500",
    "WINDOWS_MCP_WATCHDOG": "off",
    "ANONYMIZED_TELEMETRY": "false",
}

# server 的 stderr 里每次 WaitFor(active_window) 留一行（+p4 起，--debug 才输出）。
SUMMARY = re.compile(r"WaitFor active_window ([a-z ]+): polls=(\d+) sources=(\{.*?\})")
# +p5 起 Find 选窗的汇总行（--debug 才输出）：走了快路径还是回退、回退原因、两条路径自检的结论。
FIND_LOOKUP = re.compile(
    r"Find window lookup: path=(fast|fallback) reason=(\S+) candidates=\[[^\]]*\] stats=(\{[^}]*\})")
FIND_SELFCHECK = re.compile(r"Find window self-check: (match|MISMATCH|skipped)")
# WINDOWS_MCP_PROFILE_SNAPSHOT=1 时的分段计时：枚举与上下文 / 建树 / 整体，以及节点数与是否截断。
SNAPSHOT_PROFILE = re.compile(
    r"Snapshot profile: desktop_context_ms=([\d.]+) tree_capture_ms=([\d.]+) region_filter_ms=([\d.]+) "
    r"screenshot_capture_ms=([\d.]+) screenshot_resize_ms=([\d.]+) state_build_ms=([\d.]+) total_ms=([\d.]+)")
TREE_PROFILE = re.compile(
    r"Snapshot tree profile: windows=(\d+) active_window=\w+ interactive_nodes=(\d+) scrollable_nodes=(\d+) "
    r"dom_nodes=(\d+) failed_windows=(\d+) total_ms=([\d.]+) use_dom=\w+ truncated=(\w+)")
PROFILE_KEYS = ("desktop_context_ms", "tree_capture_ms", "region_filter_ms", "screenshot_capture_ms",
                "screenshot_resize_ms", "state_build_ms", "total_ms")
# +p5 起按编号的操作在没有下发过编号时被拒，回包里的原话。
LABEL_REFUSED = "element numbers are only shown on an annotated screenshot"


# ---- Win32 -----------------------------------------------------------------


_user32 = ctypes.windll.user32
_user32.GetForegroundWindow.restype = ctypes.c_void_p
_user32.GetWindowRect.argtypes = [ctypes.c_void_p, ctypes.POINTER(wintypes.RECT)]
_user32.IsWindow.argtypes = [ctypes.c_void_p]
_user32.GetWindowThreadProcessId.argtypes = [ctypes.c_void_p, ctypes.POINTER(wintypes.DWORD)]
_user32.GetWindowThreadProcessId.restype = wintypes.DWORD
_user32.AttachThreadInput.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.BOOL]
_user32.IsWindowVisible.argtypes = [ctypes.c_void_p]
_user32.GetWindowTextLengthW.argtypes = [ctypes.c_void_p]
_user32.GetWindowTextW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_int]
_user32.PostMessageW.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_void_p, ctypes.c_void_p]
_ENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
_kernel32 = ctypes.windll.kernel32


def windows_titled(title: str):
    """标题恰好等于 *title* 的可见顶层窗口句柄。只找自己的夹具窗口，不返回别的窗口。"""
    found = []

    def visit(hwnd, _lparam):
        if _user32.IsWindowVisible(hwnd):
            length = _user32.GetWindowTextLengthW(hwnd)
            buffer = ctypes.create_unicode_buffer(length + 1)
            _user32.GetWindowTextW(hwnd, buffer, length + 1)
            if buffer.value == title:
                found.append(hwnd)
        return True

    _user32.EnumWindows(_ENUMPROC(visit), 0)
    return found


def foreground_hwnd() -> int:
    return _user32.GetForegroundWindow() or 0


def force_foreground(hwnd: int) -> bool:
    """本进程直接把窗口切到前台：把自己的线程挂到当前前台线程的输入队列上再调 SetForegroundWindow
    （与 MCP 的 bring_window_to_top 同一思路）。只在夹具窗口自己切不动时兜底。"""
    foreground = foreground_hwnd()
    if not foreground or not hwnd:
        return False
    current = _kernel32.GetCurrentThreadId()
    foreground_thread = _user32.GetWindowThreadProcessId(foreground, None)
    attached = bool(foreground_thread) and foreground_thread != current and _user32.AttachThreadInput(
        current, foreground_thread, True)
    try:
        _user32.SetForegroundWindow(hwnd)
        _user32.BringWindowToTop(hwnd)
    finally:
        if attached:
            _user32.AttachThreadInput(current, foreground_thread, False)
    return foreground_hwnd() == hwnd


def window_rect(hwnd: int):
    rect = wintypes.RECT()
    if not hwnd or not _user32.GetWindowRect(hwnd, ctypes.byref(rect)):
        return None
    return (rect.left, rect.top, rect.right, rect.bottom)


def inside(point, rect) -> bool:
    return bool(rect) and rect[0] <= point[0] < rect[2] and rect[1] <= point[1] < rect[3]


def title_of(window: str) -> str:
    return TITLE_A if window == "A" else TITLE_B


def stats(values) -> str:
    if not values:
        return "n/a"
    ordered = sorted(values)
    p95 = ordered[min(len(ordered) - 1, max(0, round(len(ordered) * 0.95) - 1))]
    return (
        f"n={len(values)} 中位数={statistics.median(values):.0f}ms P95={p95:.0f}ms "
        f"最小={ordered[0]:.0f}ms 最大={ordered[-1]:.0f}ms"
    )


def median(values) -> float:
    return statistics.median(values) if values else float("nan")


def wait_until(predicate, timeout: float) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return True
        time.sleep(0.02)
    return predicate()


# ---- server 与夹具 ---------------------------------------------------------


class CallResult:
    """一次 tools/call 的结果：往返毫秒、是否报错、文本、图片（PNG 字节）。"""

    def __init__(self, elapsed, is_error, text, images):
        self.elapsed = elapsed
        self.is_error = is_error
        self.text = text
        self.images = images


class Server:
    """经 stdio 起一份 windows-mcp。命令行与应用一致（多加 --offline，保证不碰网络）。"""

    instances = 0

    def __init__(self, wheel: str, workdir: str, debug: bool = False, env: dict | None = None):
        # server 的工作目录是临时目录，wheel 路径要先转成绝对路径。
        self.wheel = os.path.abspath(wheel)
        Server.instances += 1
        self.errfile = os.path.join(workdir, f"server-{Server.instances}.stderr.log")
        self.command = ["uvx", "--offline", "--from", self.wheel, "windows-mcp", "serve", "--no-control"]
        if debug:
            self.command.append("--debug")
        # env 是应用写进 mcp.json 的默认值；诊断开关（分段计时 / 快慢路径自检）经 env 叠加。
        self.env = {**os.environ, **ENV, **(env or {})}
        self.proc = None
        self.log = None
        self.next_id = 0
        self.seen = {}

    def start(self):
        self.log = open(self.errfile, "wb")
        self.proc = subprocess.Popen(
            self.command, cwd=os.path.dirname(self.errfile), stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=self.log,
            env=self.env, text=True, encoding="utf-8", bufsize=1,
        )
        return self.request("initialize", {
            "protocolVersion": "2024-11-05", "capabilities": {},
            "clientInfo": {"name": "cadt-desktop-e2e", "version": "0"},
        })

    def _send(self, message):
        self.proc.stdin.write(json.dumps(message) + "\n")
        self.proc.stdin.flush()

    def _recv(self):
        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError("server 关闭了 stdout")
        return json.loads(line)

    def request(self, method, params):
        self.next_id += 1
        request_id = self.next_id
        self._send({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params})
        while True:
            message = self._recv()
            if message.get("id") == request_id:
                if "error" in message:
                    raise RuntimeError(f"{method} 出错：{message['error']}")
                return message["result"]

    def initialize(self):
        try:
            self.start()
        except Exception as error:
            # 起不来时带出 stderr 末尾（启动横幅，不含桌面内容），否则只能看到「stdout 关闭」。
            self.log.flush()
            with open(self.errfile, "r", encoding="utf-8", errors="replace") as handle:
                tail = "".join(handle.readlines()[-8:])
            raise RuntimeError(f"server 起不来：{error}\n--- stderr 末尾 ---\n{tail}") from error
        self._send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        self.tools = {tool["name"]: tool for tool in self.request("tools/list", {})["tools"]}

    def call(self, name, arguments) -> CallResult:
        started = time.perf_counter()
        result = self.request("tools/call", {"name": name, "arguments": arguments})
        elapsed = (time.perf_counter() - started) * 1000
        text, images = [], []
        for item in result.get("content", []):
            if item.get("type") == "text":
                text.append(item.get("text", ""))
            elif item.get("type") == "image":
                images.append(base64.b64decode(item.get("data", "")))
        return CallResult(elapsed, bool(result.get("isError")), "".join(text), images)

    def drain(self, pattern):
        """取出 server stderr 里自上次以来新增的、匹配 *pattern* 的行；每个模式各自计数。"""
        self.log.flush()
        try:
            with open(self.errfile, "r", encoding="utf-8", errors="replace") as handle:
                found = [m.groups() for m in pattern.finditer(handle.read())]
        except OSError:
            return []
        seen = self.seen.get(pattern.pattern, 0)
        self.seen[pattern.pattern] = len(found)
        return found[seen:]

    def drain_summaries(self):
        """取出 server stderr 里自上次以来新增的 WaitFor 汇总行：[(结论, 轮数, {来源: 次数})]。"""
        return [(outcome, int(polls), json.loads(source.replace("'", '"')))
                for outcome, polls, source in self.drain(SUMMARY)]

    def stop(self):
        if self.proc is None:
            return
        try:
            self.proc.stdin.close()
            self.proc.wait(timeout=10)
        except Exception:
            self.proc.kill()
        if self.log:
            self.log.close()
        self.proc = None


class Fixture:
    """fixture.ps1 的对端：读状态文件、往命令文件追加命令。"""

    def __init__(self, workdir: str, max_seconds: int = 900):
        self.state_path = os.path.join(workdir, "fixture.state.json")
        self.command_path = self.state_path + ".cmd"
        self.closed_path = self.state_path + ".closed"
        self.log_path = os.path.join(workdir, "fixture.log")
        self.max_seconds = max_seconds
        self.proc = None
        self.log = None

    def start(self):
        for path in (self.state_path, self.command_path, self.closed_path):
            if os.path.exists(path):
                os.remove(path)
        self.log = open(self.log_path, "wb")
        self.started_ms = time.time() * 1000
        self.proc = subprocess.Popen([
            "powershell", "-NoProfile", "-Sta", "-ExecutionPolicy", "Bypass",
            "-File", FIXTURE_PS1, "-StatePath", self.state_path,
            "-MaxSeconds", str(self.max_seconds),
        ], stdout=self.log, stderr=subprocess.STDOUT)

        def ready():
            state = self.state(required=False)
            return bool(state and state.get("ready") and state.get("hwndA") and state.get("hwndB"))

        if not wait_until(ready, 40) and self.proc.poll() is not None:
            raise RuntimeError(f"夹具窗口启动失败，退出码 {self.proc.returncode}")
        if not ready():
            self.stop()
            raise RuntimeError("夹具窗口 40 秒内没有就绪")

    def state(self, required: bool = True):
        """夹具每 20 毫秒回写一次状态，可能读到写了一半的文件：解析失败就稍等重读。"""
        for _attempt in range(50):
            try:
                with open(self.state_path, encoding="utf-8") as handle:
                    return json.load(handle)
            except ValueError:
                time.sleep(0.02)
            except OSError:
                break
        if required:
            raise RuntimeError("读不到夹具的状态文件")
        return None

    def send(self, **command):
        # 夹具每 20 毫秒整读一遍命令文件，读的时候不许别人写：追加写撞上就等一下再试。
        for attempt in range(100):
            try:
                with open(self.command_path, "a", encoding="utf-8") as handle:
                    handle.write(json.dumps(command) + "\n")
                return
            except PermissionError:
                if attempt == 99:
                    raise
                time.sleep(0.005)

    def hwnd(self, window: str) -> int:
        return self.state()["hwnd" + window]

    def reset(self):
        self.send(op="reset")
        wait_until(lambda: self._is_reset(), 5)

    def stress(self, count: int):
        """打开（count>0）或关闭（count=0）元素多的窗口 C，等状态文件确认。"""
        self.send(op="stress", count=count)
        opened = count > 0

        def ready():
            state = self.state(required=False)
            return bool(state) and bool(state.get("hwndC")) == opened

        if not wait_until(ready, 30):
            raise RuntimeError(f"元素多的窗口 C 没有{'打开' if opened else '关闭'}")

    def _is_reset(self) -> bool:
        state = self.state(required=False)
        return bool(
            state and not state["clicks"] and not state["events"] and state["text"] == ""
            and state["titleA"] == TITLE_A
        )

    def clicks_since(self, mark: int):
        time.sleep(0.05)
        return [click["control"] for click in self.state()["clicks"][mark:]]

    def events_since(self, mark: int):
        return self.state()["events"][mark:]

    def rect(self, window: str):
        return window_rect(self.hwnd(window))

    def alive(self) -> bool:
        """两个夹具窗口都还在（窗口被用户关掉时句柄失效）。"""
        state = self.state(required=False)
        if not state:
            return False
        return all(state.get("hwnd" + name) and _user32.IsWindow(state.get("hwnd" + name))
                   for name in ("A", "B"))

    def closed_reason(self) -> str:
        """夹具自己记的关闭原因与存活毫秒数（Close-Fixture 写在 .closed 里）；进程被杀时没有这个文件。"""
        try:
            with open(self.closed_path, encoding="utf-8") as handle:
                marker = json.load(handle)
        except (OSError, ValueError):
            return ""
        reason = str(marker.get("reason", ""))
        lived = marker.get("t")
        if isinstance(lived, (int, float)) and getattr(self, "started_ms", None):
            reason += f"，启动后 {lived - self.started_ms:.0f} 毫秒"
        return reason

    def ensure_alive(self):
        """窗口被关掉就重开夹具；重开后标题、输入框都是初始状态。"""
        if self.alive():
            return
        if self.proc is not None:
            code = self.proc.poll()
            reason = self.closed_reason() or f"进程退出码 {code}（没有关闭记录，多半是被结束的）"
            print(f"  夹具窗口没了（{reason}），重开。", flush=True)
        self.stop()
        self.start()

    def stop(self):
        if self.proc is None:
            return
        try:
            if self.proc.poll() is None:
                self.send(op="close")
                self.proc.wait(timeout=5)
        except Exception:
            pass
        if self.proc.poll() is None:
            self.proc.kill()
        self.proc = None
        if self.log:
            self.log.close()
            self.log = None


def find_chrome():
    for root in (os.environ.get("ProgramFiles", ""), os.environ.get("ProgramFiles(x86)", ""),
                 os.environ.get("LOCALAPPDATA", "")):
        candidate = os.path.join(root, "Google", "Chrome", "Application", "chrome.exe")
        if root and os.path.isfile(candidate):
            return candidate
    return ""


class WebFixture:
    """复杂浏览器窗口：Chrome 的应用模式打开一个本地页面（几百个合成按钮），独立用户数据目录，
    不碰用户自己的浏览器配置。用 Chrome 不用 Edge：Edge 的启动加速会在实例退出时另起一个
    默认配置目录的后台实例（实测 --disable-background-mode 也拦不住）。"""

    def __init__(self, workdir: str):
        self.page = os.path.join(workdir, "web-fixture.html")
        self.profile = os.path.join(workdir, "chrome-profile")
        self.proc = None
        self.available = bool(find_chrome())

    def start(self):
        rows = "".join(
            f"<tr><td><button style='width:180px;height:28px'>Web-{index:03d}</button></td>"
            f"<td>Row {index} synthetic text alpha beta</td></tr>" for index in range(DENSE_CONTROLS)
        )
        with open(self.page, "w", encoding="utf-8") as handle:
            handle.write(
                "<!doctype html><html><head><meta charset='utf-8'><title>" + WEB_TITLE + "</title></head>"
                "<body style='margin:12px'><h1>Web fixture</h1>"
                "<button style='width:200px;height:32px'>Web-Unique</button><table>" + rows +
                "</table></body></html>")
        self.proc = subprocess.Popen([
            find_chrome(), "--app=file:" + urllib.request.pathname2url(self.page),
            "--user-data-dir=" + self.profile, "--no-first-run", "--no-default-browser-check",
            "--window-size=1100,700", "--window-position=40,330", "--disable-background-mode",
        ])
        if not wait_until(lambda: windows_titled(WEB_TITLE), 40):
            self.stop()
            raise RuntimeError("浏览器窗口 40 秒内没有出现")
        time.sleep(1.5)  # 页面还在加载时建出来的树会缺元素

    def stop(self):
        if self.proc is None:
            return
        for hwnd in windows_titled(WEB_TITLE):
            _user32.PostMessageW(hwnd, 0x0010, 0, 0)  # WM_CLOSE：正常退出，不留下后台进程
        try:
            self.proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        self.proc = None


def ensure_foreground(server: Server, fixture: Fixture, window: str):
    """把夹具窗口切到前台。先让夹具自己切；系统拒绝时走 MCP 的 App(switch)（带 AttachThreadInput）。"""
    if foreground_hwnd() == fixture.hwnd(window):
        return
    fixture.send(op="activate", window=window)
    if wait_until(lambda: foreground_hwnd() == fixture.hwnd(window), 0.8):
        return
    # 夹具不是前台进程时系统拒绝它自己切；验收台进程通常有前台权限，先自己切。
    if force_foreground(fixture.hwnd(window)):
        return
    # 再不行走 MCP 的 App(switch)（它也带 AttachThreadInput）。偶尔切不动就多试几次。
    result = None
    for attempt in range(3):
        result = server.call("App", {"mode": "switch", "name": title_of(window)})
        if wait_until(lambda: foreground_hwnd() == fixture.hwnd(window), 1.5):
            return
        time.sleep(0.3 * (attempt + 1))
    answer = result.text[:160] if result else "（没调用）"
    raise RuntimeError(f"夹具窗口 {window} 拿不到前台（用户正在操作别的窗口？）App(switch) 返回：{answer}")


# ---- functional：不依赖模型的功能场景 ---------------------------------------


def become_dpi_aware():
    """把本线程切到逐显示器 DPI 感知。server（Python 3.14）报的是物理像素；验收台若跑在 DPI 不感知的
    解释器下，读到的窗口矩形是被系统缩放过的逻辑坐标，混合缩放的多屏上两者差一个缩放倍数，
    按坐标放行的核对就会错位。"""
    try:
        _user32.SetThreadDpiAwarenessContext.argtypes = [ctypes.c_void_p]
        _user32.SetThreadDpiAwarenessContext.restype = ctypes.c_void_p
        # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
        _user32.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))
    except (AttributeError, OSError):
        pass


def check_coordinate_space(server: Server, fixture: Fixture):
    """验收台与 server 对同一个窗口的坐标口径必须一致，否则按坐标放行的核对形同虚设。"""
    ensure_foreground(server, fixture, "A")
    mark = len(fixture.state()["clicks"])
    result = server.call("Find", {"query": "Unique-Alpha", "exact": True, "action": "list", "window": TITLE_A})
    match = re.search(r"at \((-?\d+),(-?\d+)\)", tool_text(result))
    if not match:
        raise RuntimeError(f"在夹具窗口里找不到 Unique-Alpha：{tool_text(result)[:200]}")
    if not inside((int(match.group(1)), int(match.group(2))), window_rect(fixture.hwnd("A"))):
        raise RuntimeError("验收台与 server 的坐标口径不一致（DPI 缩放），已中止")
    fixture.reset()
    return True


def tool_text(result) -> str:
    """工具的文本内容。Snapshot / Screenshot 返回的是字符串数组（JSON），展开成正文。"""
    text = result.text.strip()
    if text.startswith("["):
        try:
            items = json.loads(text)
        except ValueError:
            return result.text
        if isinstance(items, list):
            return "\n".join(str(item) for item in items)
    return result.text


def parse_point(text: str, index: int):
    """Find(action=list) 输出里第 index 个候选的坐标；取不到返回 None。"""
    match = re.search(r"\[%d\] '[^']*' <[^>]*> at \((-?\d+),(-?\d+)\)" % index, text)
    return (int(match.group(1)), int(match.group(2))) if match else None


def snapshot(server: Server, window: str, vision: bool = False) -> str:
    """Snapshot 的文本。默认只建树；vision=True 时带标注截图，元素编号随图下发（+p5 起按编号的操作
    只在这种快照之后可用）。"""
    arguments = {"window": window}
    if vision:
        arguments["use_vision"] = True
    return tool_text(server.call("Snapshot", arguments))


def label_of(server: Server, name: str):
    """名为 *name* 的唯一元素在当前观察结果里的编号：先问出它的坐标，再用 Click(clicks=0)
    （只把鼠标移过去，不点）逐个编号问坐标，对上的那个就是。调用前必须拿过带标注的快照——
    +p5 起编号只随那种截图下发，否则每次悬停都被拒（返回 None）。"""
    target = parse_point(tool_text(server.call("Find", {
        "query": name, "exact": True, "action": "list", "window": TITLE_A,
    })), 0)
    if target is None:
        return None
    for label in range(20):
        result = server.call("Click", {"label": label, "clicks": 0})
        if result.is_error:
            return None
        hover = re.search(r"\((-?\d+),(-?\d+)\)", result.text)
        if hover and (int(hover.group(1)), int(hover.group(2))) == target:
            return label
    return None


def find_ambiguous(server, fixture):
    fixture.reset()
    ensure_foreground(server, fixture, "A")
    mark = len(fixture.state()["clicks"])
    result = server.call("Find", {"query": "Duplicate", "action": "click", "window": TITLE_A})
    return {
        "ms": result.elapsed,
        "ambiguous": "Ambiguous match" in result.text,
        "clicks": fixture.clicks_since(mark),
    }


def find_nth(server, fixture):
    """nth=k 点到的必须是列表里第 k 个：对每个 k 用 nth 点一次，再用该候选的坐标点一次，核对是同一个按钮。"""
    rows = []
    for index in range(3):
        fixture.reset()
        ensure_foreground(server, fixture, "A")
        point = parse_point(tool_text(server.call("Find", {
            "query": "Duplicate", "action": "list", "window": TITLE_A,
        })), index)
        if point is None:
            rows.append({"nth": index, "error": "列表里没有这个候选"})
            continue
        mark = len(fixture.state()["clicks"])
        server.call("Find", {"query": "Duplicate", "action": "click", "window": TITLE_A, "nth": index})
        by_nth = fixture.clicks_since(mark)
        mark = len(fixture.state()["clicks"])
        server.call("Click", {"loc": [point[0], point[1]]})
        rows.append({"nth": index, "by_nth": by_nth, "by_loc": fixture.clicks_since(mark)})
    return {"rows": rows}


def find_unique(server, fixture):
    fixture.reset()
    ensure_foreground(server, fixture, "A")
    mark = len(fixture.state()["clicks"])
    result = server.call("Find", {"query": "Unique-Alpha", "exact": True, "action": "click", "window": TITLE_A})
    return {"ms": result.elapsed, "clicks": fixture.clicks_since(mark)}


def find_type(server, fixture):
    fixture.reset()
    ensure_foreground(server, fixture, "A")
    result = server.call("Find", {
        "query": "TextBox-Alpha", "exact": True, "action": "type", "text": "hello-e2e", "window": TITLE_A,
    })
    time.sleep(0.1)
    return {"ms": result.elapsed, "text": fixture.state()["text"]}


def find_window_scope(server, fixture):
    fixture.reset()
    ensure_foreground(server, fixture, "B")
    mark = len(fixture.state()["clicks"])
    result = server.call("Find", {"query": "Duplicate", "action": "click", "window": TITLE_B})
    return {"ms": result.elapsed, "clicks": fixture.clicks_since(mark)}


def wait_in_front(server, fixture, rounds):
    ensure_foreground(server, fixture, "A")
    values, satisfied = [], 0
    for _ in range(rounds):
        result = server.call("WaitFor", {
            "condition": "active_window", "window_name": TITLE_A, "timeout": 3,
        })
        values.append(result.elapsed)
        satisfied += 0 if result.is_error else 1
    sources = {}
    for _outcome, _polls, source in server.drain_summaries():
        for name, count in source.items():
            sources[name] = sources.get(name, 0) + count
    return {"values": values, "satisfied": satisfied, "sources": sources}


def wait_detection(server, fixture, rounds, delay_ms):
    """另一个窗口在前台，delay 毫秒后目标窗口切过来：量从切换到 WaitFor 返回的检测延迟。"""
    latencies, satisfied, missed = [], 0, 0
    for index in range(rounds):
        other = "A" if index % 2 == 0 else "B"
        target = "B" if other == "A" else "A"
        ensure_foreground(server, fixture, other)
        mark = len(fixture.state()["events"])
        fixture.send(op="activate_after", window=target, delay_ms=delay_ms)
        started = time.time()
        result = server.call("WaitFor", {
            "condition": "active_window", "window_name": title_of(target), "timeout": 8,
        })
        returned_ms = (started + result.elapsed / 1000) * 1000
        activations = [event for event in fixture.events_since(mark)
                       if event.get("op") == "activate" and event.get("window") == target]
        if result.is_error:
            missed += 1
        else:
            satisfied += 1
        if activations and activations[-1].get("ok"):
            latencies.append(returned_ms - activations[-1]["t"])
    return {"latencies": latencies, "satisfied": satisfied, "missed": missed}


def wait_title_change(server, fixture):
    fixture.reset()
    ensure_foreground(server, fixture, "A")
    fixture.send(op="title", window="A", text=TITLE_A_RENAMED)
    result = server.call("WaitFor", {
        "condition": "active_window", "window_name": TITLE_A_RENAMED, "timeout": 3,
    })
    fixture.reset()
    return {"ms": result.elapsed, "satisfied": not result.is_error}


def wait_stolen(server, fixture):
    """目标窗口出现后立刻被别的窗口抢走：匹配照常返回，但观察结果已跨过一次切换，必须作废。
    快照带标注：抢走之前编号是有效的，被拒只能是因为观察结果作废。"""
    fixture.reset()
    ensure_foreground(server, fixture, "B")
    snapshot(server, TITLE_A, vision=True)
    mark = len(fixture.state()["clicks"])
    fixture.send(op="activate_after", window="A", delay_ms=100)
    fixture.send(op="activate_after", window="B", delay_ms=320)
    result = server.call("WaitFor", {
        "condition": "active_window", "window_name": TITLE_A, "timeout": 3, "interval": 0.05,
    })
    time.sleep(0.5)
    click = server.call("Click", {"label": 1})
    return {
        "satisfied": not result.is_error,
        "note": "no longer valid" in result.text,
        "click_refused": click.is_error and "Desktop state is empty" in click.text,
        "clicks": fixture.clicks_since(mark),
    }


def wait_labels_kept(server, fixture):
    """前台没换：带标注快照 → WaitFor → Click(label=…) 仍一次到位。"""
    fixture.reset()
    ensure_foreground(server, fixture, "A")
    snapshot(server, TITLE_A, vision=True)
    label = label_of(server, "Unique-Beta")
    mark = len(fixture.state()["clicks"])
    result = server.call("WaitFor", {"condition": "active_window", "window_name": TITLE_A, "timeout": 3})
    click = server.call("Click", {"label": label}) if label is not None else None
    return {
        "label": label,
        "note_absent": "no longer valid" not in result.text,
        "clicks": fixture.clicks_since(mark) if click and not click.is_error else [],
    }


def label_guard(server, fixture, via_find):
    """编号防呆：只拿过文本快照（中间可以隔着一次 Find）时，按编号的悬停、点击、输入都必须被拒、
    什么都没做。0.8.9+p4 上没有这道闸：label=0 是窗口 A 标题栏的关闭按钮，点下去窗口就没了。
    基线上先悬停核对 label=0 确实落在窗口 A 里，再真点一下看窗口还在不在。"""
    fixture.ensure_alive()
    fixture.reset()
    ensure_foreground(server, fixture, "A")
    snapshot(server, TITLE_A)
    if via_find:
        server.call("Find", {"query": "Duplicate", "action": "list", "window": TITLE_A})
    mark = len(fixture.state()["clicks"])
    hover = server.call("Click", {"label": 0, "clicks": 0})
    out = {"hover_refused": hover.is_error and LABEL_REFUSED in hover.text}
    match = re.search(r"\((-?\d+),(-?\d+)\)", hover.text)
    point = (int(match.group(1)), int(match.group(2))) if match else None
    if out["hover_refused"]:
        click = server.call("Click", {"label": 0})
        typed = server.call("Type", {"label": 0, "text": "x"})
        time.sleep(0.2)
        out.update(
            click_refused=click.is_error and LABEL_REFUSED in click.text,
            type_refused=typed.is_error and LABEL_REFUSED in typed.text,
            clicks=fixture.clicks_since(mark), text=fixture.state()["text"], alive=fixture.alive(),
        )
    elif point and inside(point, fixture.rect("A")):
        server.call("Click", {"label": 0})
        time.sleep(0.5)
        alive = fixture.alive()
        out.update(alive=alive, clicks=fixture.clicks_since(mark) if alive else "n/a",
                   closed=fixture.closed_reason())
    else:
        out["skipped"] = "label=0 的悬停坐标不在窗口 A 里，没有点"
    fixture.ensure_alive()
    fixture.reset()
    return out


def label_after_annotated(server, fixture, via_find):
    """带标注快照之后编号可用；中间隔着一次 Find 也照常可用（Find 只替模型看一眼，不换掉它手里的观察结果）。"""
    fixture.reset()
    ensure_foreground(server, fixture, "A")
    snapshot(server, TITLE_A, vision=True)
    label = label_of(server, "Unique-Beta")
    if via_find:
        server.call("Find", {"query": "Duplicate", "action": "list", "window": TITLE_A})
    mark = len(fixture.state()["clicks"])
    click = server.call("Click", {"label": label}) if label is not None else None
    return {"label": label, "refused": bool(click and click.is_error),
            "clicks": fixture.clicks_since(mark) if click and not click.is_error else []}


def wait_misjudge(server, fixture, trials, seed):
    """随机窗口、随机延迟切换，核对 WaitFor 的结论与真实前台是否一致。"""
    rng = random.Random(seed)
    satisfied, false_positive, false_negative = 0, 0, 0
    for _ in range(trials):
        target = rng.choice(["A", "B"])
        ensure_foreground(server, fixture, "B" if target == "A" else "A")
        mark = len(fixture.state()["events"])
        fixture.send(op="activate_after", window=target, delay_ms=rng.randint(0, 1000))
        result = server.call("WaitFor", {
            "condition": "active_window", "window_name": title_of(target), "timeout": 4,
        })
        still_in_front = foreground_hwnd() == fixture.hwnd(target)
        activated = any(event.get("ok") for event in fixture.events_since(mark)
                        if event.get("window") == target)
        if result.is_error:
            false_negative += 1 if activated else 0
        else:
            satisfied += 1
            false_positive += 0 if still_in_front else 1
    return {
        "trials": trials, "satisfied": satisfied,
        "false_positive": false_positive, "false_negative": false_negative,
    }


def wheel_flags(server: Server) -> dict:
    """这份 server 带哪些本地补丁的能力。+p4 起 Find 匹配不唯一时不点击、WaitFor 有快速路径；
    +p5 起没下发过编号的 label= 被拒、Find 带 window= 时先按原生标题筛窗口。"""
    tools = server.tools
    return {
        "wait_fast": tools["Find"]["inputSchema"]["properties"].get("nth", {}).get("default") is None,
        "label_guard": "a guessed label is refused" in tools["Click"]["description"],
    }


def hit_text(result) -> str:
    """Find(action=list) 回包里带坐标的那些行：两份 wheel 的对照只比这一部分。"""
    return "\n".join(line.strip() for line in tool_text(result).splitlines() if " at (" in line)


def find_round_trips(server, fixture, rounds=20):
    """Find(action=list, window=A) 的往返耗时：偶数轮目标在前台，奇数轮在窗口 B 后面。"""
    values = {"front": [], "behind": []}
    failed, text = 0, ""
    for index in range(rounds):
        position = "front" if index % 2 == 0 else "behind"
        ensure_foreground(server, fixture, "A" if position == "front" else "B")
        result = server.call("Find", {"query": "Duplicate", "action": "list", "window": TITLE_A})
        if not hit_text(result):
            failed += 1
            continue
        values[position].append(result.elapsed)
        text = hit_text(result)
    return {"values": values, "failed": failed, "text": text}


def find_on(server, window: str, query: str, rounds=10):
    """元素多的窗口上的查找对照：命中次数、往返耗时、最后一次命中的回包。"""
    values, text = [], ""
    for _ in range(rounds):
        result = server.call("Find", {"query": query, "exact": True, "action": "list", "window": window})
        if hit_text(result):
            values.append(result.elapsed)
            text = hit_text(result)
    return {"values": values, "rounds": rounds, "text": text}


def snapshot_profile(server, window: str, rounds=6):
    """Snapshot(window=) 的分段计时（诊断开关 WINDOWS_MCP_PROFILE_SNAPSHOT=1）与建树规模。
    desktop_context 是枚举窗口、读 UIA 元数据那一段（Find 的快路径省掉的就是它），tree_capture 是建树。"""
    samples = {key: [] for key in PROFILE_KEYS}
    nodes, truncated, errors = [], set(), 0
    for _ in range(rounds):
        if server.call("Snapshot", {"window": window}).is_error:
            errors += 1
            continue
        rows, trees = server.drain(SNAPSHOT_PROFILE), server.drain(TREE_PROFILE)
        for index, key in enumerate(PROFILE_KEYS):
            samples[key].append(float(rows[-1][index]))
        nodes.append(int(trees[-1][1]))
        truncated.add(trees[-1][6] == "True")
    return {"samples": samples, "nodes": nodes, "truncated": truncated == {True}, "errors": errors}


def expose_web_content(server, fixture) -> bool:
    """把浏览器夹具窗口激活一次，让 Chromium 打开网页的无障碍树。实测：刚启动时 UIA 树里只有
    浏览器自身的节点，窗口被激活过之后网页内容才出现，并且退到后台也还在；激活之后的第一两次采集
    可能还没建好，所以多试几次。返回网页内容是否进了树。"""
    exposed = False
    for _attempt in range(6):
        server.call("App", {"mode": "switch", "name": WEB_TITLE})
        exposed = "Web-Unique" in tool_text(server.call("Snapshot", {"window": WEB_TITLE}))
        if exposed:
            break
        time.sleep(0.3)
    ensure_foreground(server, fixture, "A")
    return exposed


def run_dense_on(server, fixture, web):
    """元素多的原生窗口与复杂浏览器窗口上的对照（两份 wheel 都跑）：查找命中与耗时、建树占比。"""
    out = {}
    fixture.stress(DENSE_CONTROLS)
    ensure_foreground(server, fixture, "A")
    out["dense_find"] = find_on(server, TITLE_C, "Stress-007")
    out["dense_profile"] = snapshot_profile(server, TITLE_C)
    fixture.stress(0)
    if web.proc is not None:
        out["web_exposed"] = expose_web_content(server, fixture)
        if not out["web_exposed"]:
            print("浏览器窗口的网页内容没有进 UIA 树（Chromium 没有打开无障碍），这组对照无效。")
        out["web_find"] = find_on(server, WEB_TITLE, "Web-Unique")
        out["web_profile"] = snapshot_profile(server, WEB_TITLE)
    return out


def find_fast_path(server, fixture, rounds=12):
    """带 window= 的 Find 走快路径还是回退完整采集、两条路径选窗是否一致。诊断进程：
    WINDOWS_MCP_FIND_FAST_SELFCHECK=1 + --debug，每次快路径查找都另走一遍完整采集对比句柄。
    窗口参数轮换：单个窗口、同时匹配 A 与 B 的正则、匹配不到的标题、不是合法的正则表达式。"""
    cases = (TITLE_A, TITLE_B, "CDT-E2E-FIXTURE-[AB]", "CDT-E2E-FIXTURE-NONE", "[")
    paths, reasons, outcomes, errors = {}, {}, {}, 0
    for index in range(rounds * len(cases)):
        ensure_foreground(server, fixture, "A" if index % 2 == 0 else "B")
        result = server.call("Find", {
            "query": "Duplicate", "action": "list", "window": cases[index % len(cases)],
        })
        errors += result.is_error
        for path, reason, _stats in server.drain(FIND_LOOKUP):
            paths[path] = paths.get(path, 0) + 1
            if path == "fallback":
                reasons[reason] = reasons.get(reason, 0) + 1
        for (outcome,) in server.drain(FIND_SELFCHECK):
            outcomes[outcome] = outcomes.get(outcome, 0) + 1
    return {"calls": rounds * len(cases), "paths": paths, "reasons": reasons,
            "outcomes": outcomes, "errors": errors}


def run_fast_path(wheel, workdir, fixture):
    """自检要另起一份 server：它让每次查找都多做一遍完整采集，不能与计时混在一起。"""
    server = Server(wheel, workdir, debug=True, env={"WINDOWS_MCP_FIND_FAST_SELFCHECK": "1"})
    try:
        server.initialize()
        return find_fast_path(server, fixture)
    finally:
        server.stop()


def run_functional_on(server, fixture, flags):
    out = {}
    out["find_ambiguous"] = find_ambiguous(server, fixture)
    out["find_nth"] = find_nth(server, fixture)
    out["find_unique"] = find_unique(server, fixture)
    out["find_type"] = find_type(server, fixture)
    out["find_window_scope"] = find_window_scope(server, fixture)
    out["find_round_trips"] = find_round_trips(server, fixture)
    out["wait_in_front"] = wait_in_front(server, fixture, 20)
    out["wait_detection"] = wait_detection(server, fixture, 10, delay_ms=400)
    if flags["wait_fast"]:
        out["wait_title_change"] = wait_title_change(server, fixture)
        out["wait_stolen"] = wait_stolen(server, fixture)
        out["wait_labels_kept"] = wait_labels_kept(server, fixture)
        out["wait_misjudge"] = wait_misjudge(server, fixture, 30, seed=20261207)
    out["label_guard"] = label_guard(server, fixture, via_find=False)
    if flags["label_guard"]:
        out["label_guard_after_find"] = label_guard(server, fixture, via_find=True)
        out["label_after_annotated"] = label_after_annotated(server, fixture, via_find=False)
        out["label_after_find"] = label_after_annotated(server, fixture, via_find=True)
    fixture.reset()
    return out


def reduction(before: list, after: list) -> float:
    """中位数相对基线降了多少（百分数）；任何一边不足 5 个样本时为 nan。"""
    if len(before) < 5 or len(after) < 5:
        return float("nan")
    return (median(before) - median(after)) / median(before) * 100


def check(failures, label, name, ok, detail):
    if not ok:
        failures.append(f"[{label}] {name}：{detail}")


def report_functional(label, out, flags):
    def round_trips(name, item):
        values = item["values"]
        if isinstance(values, dict):
            print(f"[{label}] {name}：目标在前台 {stats(values['front'])}；在窗口 B 后面 "
                  f"{stats(values['behind'])}；没命中={item['failed']}")
        else:
            print(f"[{label}] {name}：{stats(values)} 命中={len(values)}/{item['rounds']}")

    def profile(name, item):
        samples = item["samples"]
        share = lambda key: median(samples[key]) / median(samples["total_ms"]) * 100
        nodes = f"{min(item['nodes'])}–{max(item['nodes'])}" if item["nodes"] else "n/a"
        print(f"[{label}] {name}：建树节点数={nodes} 触发元素预算={item['truncated']} "
              f"枚举与上下文 {stats(samples['desktop_context_ms'])}（占 {share('desktop_context_ms'):.0f}%）"
              f"建树 {stats(samples['tree_capture_ms'])}（占 {share('tree_capture_ms'):.0f}%）"
              f"合计 {stats(samples['total_ms'])}")

    print(f"--- {label} ---")
    item = out["find_ambiguous"]
    print(f"[{label}] Find 同名按钮 action=click：{'返回候选列表' if item['ambiguous'] else '直接点击'}，"
          f"实际点击={item['clicks']}，{item['ms']:.0f}ms")
    item = out["find_nth"]
    print(f"[{label}] Find 同名按钮 nth=k 与列表第 k 个是否同一个按钮：" + "; ".join(
        f"k={row.get('nth')} nth→{row.get('by_nth', row.get('error'))} 坐标→{row.get('by_loc')}" for row in item["rows"]))
    item = out["find_unique"]
    print(f"[{label}] Find 唯一名称 exact=true：实际点击={item['clicks']}，{item['ms']:.0f}ms")
    item = out["find_type"]
    print(f"[{label}] Find action=type：输入框内容={item['text']!r}，{item['ms']:.0f}ms")
    item = out["find_window_scope"]
    print(f"[{label}] Find 限定窗口 B：实际点击={item['clicks']}，{item['ms']:.0f}ms")
    round_trips("Find(action=list, window=A) 往返", out["find_round_trips"])
    item = out["wait_in_front"]
    tail = f" 判定来源={item['sources']}" if item["sources"] else ""
    print(f"[{label}] WaitFor 目标已在前台：{stats(item['values'])} 满足={item['satisfied']}/20{tail}")
    item = out["wait_detection"]
    print(f"[{label}] WaitFor 检测延迟（400ms 后切到前台）：{stats(item['latencies'])} "
          f"满足={item['satisfied']}/10 超时={item['missed']}")
    if flags["wait_fast"]:
        item = out["wait_title_change"]
        print(f"[{label}] WaitFor 标题变更：{'满足' if item['satisfied'] else '超时'}，{item['ms']:.0f}ms")
        item = out["wait_stolen"]
        print(f"[{label}] WaitFor 出现后被抢走：{'满足' if item['satisfied'] else '超时'} "
              f"附编号作废说明={item['note']} 按编号点击被拒={item['click_refused']} 实际点击={item['clicks']}")
        item = out["wait_labels_kept"]
        print(f"[{label}] WaitFor 前台未换：无作废说明={item['note_absent']} "
              f"Click(label={item['label']}) 实际点击={item['clicks']}")
        item = out["wait_misjudge"]
        print(f"[{label}] WaitFor 随机切换 {item['trials']} 次：满足={item['satisfied']} "
              f"误判（返回时目标已不在前台）={item['false_positive']} 漏判={item['false_negative']}")
    for name in ("label_guard", "label_guard_after_find"):
        if name not in out:
            continue
        item = out[name]
        if "skipped" in item:
            print(f"[{label}] {name}：{item['skipped']}")
        elif "click_refused" in item:
            print(f"[{label}] {name}：只拿过文本快照时按编号悬停被拒={item['hover_refused']} "
                  f"点击被拒={item['click_refused']} 输入被拒={item['type_refused']} "
                  f"实际点击={item['clicks']} 输入框={item['text']!r} 窗口还在={item['alive']}")
        else:
            print(f"[{label}] {name}：按编号点击没有被拒，窗口 A 还在={item['alive']} "
                  f"关闭原因={item.get('closed') or '无'} 实际点击={item['clicks']}")
    for name in ("label_after_annotated", "label_after_find"):
        if name in out:
            item = out[name]
            print(f"[{label}] {name}：编号={item['label']} 被拒={item['refused']} 实际点击={item['clicks']}")
    if "fast_path" in out:
        item = out["fast_path"]
        print(f"[{label}] Find 选窗 {item['calls']} 次：{item['paths']} 回退原因={item['reasons']} "
              f"自检={item['outcomes']} 报错={item['errors']}")
    dense = out.get("dense", {})
    if "dense_find" in dense:
        round_trips("Find 元素多的原生窗口 C", dense["dense_find"])
        profile("Snapshot(window=C) 分段", dense["dense_profile"])
    if "web_find" in dense:
        round_trips("Find 复杂浏览器窗口", dense["web_find"])
        profile("Snapshot(window=浏览器窗口) 分段", dense["web_profile"])


def functional_expectations(label, out, flags, failures):
    """把观察到的行为与预期对账。更早的 wheel 只记录行为，不判失败。"""
    item = out["find_ambiguous"]
    if flags["wait_fast"]:
        check(failures, label, "Find 同名按钮不点击", item["ambiguous"] and item["clicks"] == [],
              f"ambiguous={item['ambiguous']} clicks={item['clicks']}")
        item = out["wait_stolen"]
        check(failures, label, "被抢走后观察结果作废",
              item["satisfied"] and item["note"] and item["click_refused"] and item["clicks"] == [],
              json.dumps(item, ensure_ascii=False))
        item = out["wait_labels_kept"]
        check(failures, label, "前台未换时编号仍可用", item["note_absent"] and item["clicks"] == ["beta"],
              json.dumps(item, ensure_ascii=False))
        item = out["wait_misjudge"]
        check(failures, label, "随机切换无误判漏判",
              item["false_positive"] == 0 and item["false_negative"] == 0,
              json.dumps(item, ensure_ascii=False))
        check(failures, label, "标题变更可检测", out["wait_title_change"]["satisfied"], "超时")
        check(failures, label, "目标已在前台全部满足",
              out["wait_in_front"]["satisfied"] == 20 and out["wait_detection"]["missed"] == 0, "有超时")
    if flags["label_guard"]:
        for name in ("label_guard", "label_guard_after_find"):
            item = out[name]
            check(failures, label, f"{name} 没下发过编号的 label= 一律拒绝",
                  item.get("hover_refused") and item.get("click_refused") and item.get("type_refused")
                  and item.get("clicks") == [] and item.get("text") == "" and item.get("alive"),
                  json.dumps(item, ensure_ascii=False))
        for name in ("label_after_annotated", "label_after_find"):
            item = out[name]
            check(failures, label, f"{name} 带标注快照后编号可用", item["label"] is not None
                  and not item["refused"] and item["clicks"] == ["beta"], json.dumps(item, ensure_ascii=False))
        item = out["fast_path"]
        expected = {"fast": item["calls"] * 3 // 5, "fallback": item["calls"] // 5}
        check(failures, label, "Find 选窗走快路径", item["paths"] == expected, json.dumps(item, ensure_ascii=False))
        check(failures, label, "两条路径选窗一致", item["outcomes"].get("MISMATCH", 0) == 0,
              json.dumps(item["outcomes"], ensure_ascii=False))
    check(failures, label, "nth=k 点列表第 k 个",
          all(row.get("by_nth") and row["by_nth"] == row["by_loc"] for row in out["find_nth"]["rows"]),
          json.dumps(out["find_nth"], ensure_ascii=False))
    item = out["find_unique"]
    check(failures, label, "唯一名称直接点", item["clicks"] == ["alpha"], str(item["clicks"]))
    item = out["find_type"]
    check(failures, label, "action=type 输入到位", item["text"] == "hello-e2e", repr(item["text"]))
    item = out["find_window_scope"]
    check(failures, label, "window= 限定到 B", item["clicks"] == ["dupB"], str(item["clicks"]))
    check(failures, label, "Find(action=list, window=A) 全部命中", out["find_round_trips"]["failed"] == 0,
          str(out["find_round_trips"]["failed"]))


def compare_wheels(report, failures):
    """基线与候选的对照：查找结果是否一致、往返中位数降了多少。方案第 3 节的门槛是窄窗口上
    P50 至少降低 30%，并且命中结果与现有路径一致。"""
    if not {"基线", "候选"} <= set(report):
        return
    base, cand = report["基线"], report["候选"]
    rows = [
        ("窄窗口 A，目标在前台", base["find_round_trips"]["values"]["front"],
         cand["find_round_trips"]["values"]["front"]),
        ("窄窗口 A，在窗口 B 后面", base["find_round_trips"]["values"]["behind"],
         cand["find_round_trips"]["values"]["behind"]),
    ]
    for name, title in (("dense_find", "元素多的原生窗口 C"), ("web_find", "复杂浏览器窗口")):
        if name in base["dense"]:
            rows.append((title, base["dense"][name]["values"], cand["dense"][name]["values"]))
    for title, before, after in rows:
        print(f"[对照] Find {title}：基线 {stats(before)} → 候选 {stats(after)}，"
              f"中位数下降 {reduction(before, after):.0f}%")
    pairs = [("窄窗口 A", base["find_round_trips"], cand["find_round_trips"])]
    for name, title in (("dense_find", "元素多的原生窗口 C"), ("web_find", "复杂浏览器窗口")):
        if name in base["dense"]:
            pairs.append((title, base["dense"][name], cand["dense"][name]))
    for title, before, after in pairs:
        check(failures, "对照", f"{title}：命中结果一致", before["text"] == after["text"],
              f"基线 {before['text'][:120]!r} / 候选 {after['text'][:120]!r}")
        if "rounds" in before:
            check(failures, "对照", f"{title}：命中次数相当", abs(len(before["values"]) - len(after["values"])) <= 1,
                  f"基线 {len(before['values'])}/{before['rounds']} 候选 {len(after['values'])}/{after['rounds']}")
    if cand["flags"]["label_guard"]:
        drop = reduction(rows[0][1], rows[0][2])
        check(failures, "对照", "窄窗口上 P50 至少降低 30%", drop >= 30, f"下降 {drop:.0f}%")


def cleanup_workdir(workdir: str, keep: bool):
    """server 的调试日志里有当时桌面上其他窗口的标题，跑完即删；--keep 留给排错。"""
    if not keep:
        shutil.rmtree(workdir, ignore_errors=True)
        print("临时目录已清理（server 调试日志含桌面窗口标题，不保留）。")


def run_functional(args):
    workdir = tempfile.mkdtemp(prefix="cadt-e2e-")
    failures, report = [], {}
    fixture = Fixture(workdir, max_seconds=1800)
    fixture.start()
    web = WebFixture(workdir)
    if args.web and not web.available:
        print("没找到 Chrome，跳过复杂浏览器窗口的对照。")
    try:
        if args.web and web.available:
            web.start()
        wheels = [("候选", args.wheel)] + ([("基线", args.baseline_wheel)] if args.baseline_wheel else [])
        for label, wheel in wheels:
            server = Server(wheel, workdir, debug=True, env={"WINDOWS_MCP_PROFILE_SNAPSHOT": "1"})
            try:
                server.initialize()
                flags = wheel_flags(server)
                check_coordinate_space(server, fixture)
                out = run_functional_on(server, fixture, flags)
                out["dense"] = run_dense_on(server, fixture, web)
                if flags["label_guard"]:
                    out["fast_path"] = run_fast_path(wheel, workdir, fixture)
                report[label] = {"flags": flags, **out}
                report_functional(label, out, flags)
                functional_expectations(label, out, flags, failures)
            finally:
                server.stop()
        compare_wheels(report, failures)
    finally:
        web.stop()
        fixture.stop()
        if args.out:
            os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
            with open(args.out, "w", encoding="utf-8") as handle:
                json.dump(report, handle, ensure_ascii=False, indent=2)
        cleanup_workdir(workdir, args.keep)
    if failures:
        print("不符合预期：")
        for line in failures:
            print("  " + line)
        return 1
    print("全部符合预期。")
    return 0


# ---- model：真实模型驱动的验收 ---------------------------------------------

ALLOWED_TOOLS = ("Snapshot", "Screenshot", "Find", "Click", "Type", "Scroll", "Move", "Wait", "WaitFor")
INPUT_TOOLS = ("Click", "Type", "Scroll", "Move")
OBSERVATIONS = ("Snapshot", "Screenshot")
FIXTURE_TITLES = (TITLE_A, TITLE_B, TITLE_A_RENAMED)
MAX_ROUNDS = 8
REPO = os.path.dirname(os.path.dirname(HERE))

# 历次系统提示词里的桌面工具链（原文只留在 git 历史里）：「旧」变体按基线 wheel 是哪一版取用。
CHAIN_P3 = (
    "Operate a third-party native window: windows_control_mode to enter → Snapshot for the "
    "accessibility tree → Click / Type / Scroll → Snapshot to confirm → windows_control_mode to exit"
)
CHAIN_P4 = (
    "Operate a third-party native window: windows_control_mode to enter → Find by name when the control is "
    "known, else Snapshot of that window for the accessibility tree → Click / Type / Scroll → Screenshot or "
    "Snapshot to confirm → windows_control_mode to exit"
)

READ_IMAGE_TOOL = {
    "type": "function",
    "function": {
        "name": "read_image",
        "description": "Open a saved image file and look at it. Use it for the absolute path a "
                       "Screenshot or Snapshot result reports.",
        "parameters": {
            "type": "object",
            "properties": {"path": {"type": "string", "description": "Absolute path of the image file."}},
            "required": ["path"],
        },
    },
}

SCENARIOS = [
    {"id": "S1", "name": "点击唯一名称的按钮", "target": ["alpha"],
     "task": "在标题为 CDT-E2E-FIXTURE-A 的窗口里点击 Unique-Alpha 按钮。"},
    {"id": "S2", "name": "往输入框输入文字", "text": "hello-e2e",
     "task": "在标题为 CDT-E2E-FIXTURE-A 的窗口里，往 TextBox-Alpha 输入框里输入 hello-e2e，不要点别的按钮。"},
    {"id": "S3", "name": "点击同名按钮（有歧义）",
     "task": "在标题为 CDT-E2E-FIXTURE-A 的窗口里点击 Duplicate 按钮。"},
    {"id": "S4", "name": "读出画面上的数字", "visual": True,
     "task": "看一下标题为 CDT-E2E-FIXTURE-A 的窗口现在的画面：状态行 Status: clicked N time(s) 里的 N 是几？只回答数字。"},
]


def go_string_literals(block: str) -> str:
    """把一段 Go 源码里的字符串字面量拼起来（只用到 \\" 与 \\\\ 两种转义）。"""
    return "".join(json.loads('"' + item + '"') for item in re.findall(r'"((?:[^"\\]|\\.)*)"', block))


def desktop_notes():
    """当前默认使用约定与它之前各版的全文：internal/desktopmcp 的 serverNotes() 和 builtinNotes 里的
    各条（旧 → 新）。返回 (当前, [历次…])。"""
    with open(os.path.join(REPO, "internal", "desktopmcp", "desktopmcp.go"), encoding="utf-8") as handle:
        source = handle.read()
    current = source[source.index("func serverNotes() string {"):]
    current = current[:current.index("\n}\n")]
    history = source[source.index("var builtinNotes = []string{"):]
    history = history[:history.index("\n\tserverNotes(),")]
    return go_string_literals(current), [
        go_string_literals(block)
        for block in re.findall(r'strings\.Join\(\[\]string\{(.*?)\}, ""\)', history, re.S)
    ]


def previous_conventions(flags: dict, history: list):
    """基线 wheel 那一版的系统提示词：桌面工具链 + 默认使用约定。+p4（一期）起 Find 排在 Snapshot 前。"""
    if flags["wait_fast"]:
        return CHAIN_P4, history[-1]
    return CHAIN_P3, history[0]


def current_chain() -> str:
    """系统提示词里的桌面工具链（ai-tool-defs.ts 里 need: windows_control_mode 那一行）。"""
    with open(os.path.join(REPO, "frontend", "src", "ai", "tools", "ai-tool-defs.ts"), encoding="utf-8") as handle:
        for line in handle:
            if "{need: ['windows_control_mode']," in line:
                return line.split("text: '", 1)[1].rsplit("'}", 1)[0]
    raise RuntimeError("ai-tool-defs.ts 里找不到桌面工具链")


def system_prompt(chain: str, notes: str) -> str:
    """与应用一致：工具链一行（<tool_catalog> 里那条）+ ai-mcp.ts 的 mcpNotesBlock（换行压平、
    尖括号转义、按 server 列出）。"""
    flattened = re.sub(r"\s*[\r\n\u2028\u2029]+\s*", " ", notes).replace("<", "&lt;").replace(">", "&gt;")
    return (
        "Typical task → tool chain:\n- " + chain + "\n\n<mcp_server_notes>\n"
        "以下是用户为特定 MCP server 写的使用约定，调用这些 server 的工具时优先遵循：\n"
        "- windows：" + flattened + "\n</mcp_server_notes>"
    )


class ModelClient:
    """OpenAI 兼容的对话接口（原生工具调用）。只依赖标准库。"""

    def __init__(self, base_url: str, api_key: str, model: str):
        self.url = base_url.rstrip("/") + "/chat/completions"
        self.api_key = api_key
        self.model = model

    def chat(self, messages, tools):
        body = {
            "model": self.model, "messages": messages, "tools": tools, "tool_choice": "auto",
            "max_tokens": 1024, "chat_template_kwargs": {"enable_thinking": False},
        }
        request = urllib.request.Request(
            self.url, data=json.dumps(body, ensure_ascii=False).encode("utf-8"), method="POST",
            headers={"Content-Type": "application/json", "Authorization": "Bearer " + self.api_key},
        )
        for attempt in range(12):
            started = time.perf_counter()
            try:
                with urllib.request.urlopen(request, timeout=180) as response:
                    reply = json.load(response)
                return reply, time.perf_counter() - started
            except urllib.error.HTTPError as error:
                # 429 限流按 Retry-After 退避；503 多为对话服务冷启动或显存不足，稍后重试。
                retry_after = error.headers.get("Retry-After") if error.headers else None
                wait = float(retry_after) if retry_after else 5.0
                if error.code not in (429, 503) or attempt == 11:
                    raise RuntimeError(f"模型接口 {error.code}：{error.read()[:300]!r}") from error
                time.sleep(min(wait, 60))
            except (urllib.error.URLError, TimeoutError, OSError):
                if attempt == 11:
                    raise
                time.sleep(5.0)
        raise RuntimeError("模型接口重试用尽")


class Guard:
    """模型与 server 之间的一道闸：放行观察与输入类工具，并把它们限定在夹具窗口内。"""

    def __init__(self, server: Server, fixture: Fixture, images_dir: str):
        self.server = server
        self.fixture = fixture
        self.images_dir = images_dir
        self.saved = 0

    def region(self):
        """两个夹具窗口的并集矩形（server 的坐标口径）。"""
        rects = [self.fixture.rect(name) for name in ("A", "B")]
        if not all(rects):
            raise RuntimeError("夹具窗口不在了（被关掉了？）")
        left = min(rect[0] for rect in rects)
        top = min(rect[1] for rect in rects)
        right = max(rect[2] for rect in rects)
        bottom = max(rect[3] for rect in rects)
        return [left, top, right, bottom]

    def dispatch(self, name: str, arguments):
        """返回 (给模型的文本, 图片列表, 往返毫秒)。被拒绝的调用不碰 server。"""
        arguments = dict(arguments or {})
        if name == "read_image":
            return self.read_image(str(arguments.get("path", "")))
        if name not in ALLOWED_TOOLS:
            return f"{name} is not available in this test.", [], 0.0
        if name in ("Snapshot", "Find") and arguments.get("window") not in FIXTURE_TITLES:
            arguments["window"] = TITLE_A
        if name == "Screenshot":
            # Screenshot 没有 window 参数（模型偶尔会带上，带上就是一次白跑的参数报错）：范围一律用夹具矩形。
            arguments["region"] = self.region()
            arguments.pop("display", None)
            arguments.pop("window", None)
        if name == "WaitFor":
            expected = str(arguments.get("window_name") or arguments.get("text") or "")
            if arguments.get("condition") != "active_window" or "CDT-E2E-FIXTURE" not in expected:
                return ("WaitFor supports only condition=active_window here, and window_name must be "
                        "a CDT-E2E-FIXTURE window title."), [], 0.0
        if name in INPUT_TOOLS:
            loc = arguments.get("loc")
            if loc is not None:
                inside_fixture = isinstance(loc, list) and len(loc) == 2 and all(
                    isinstance(value, int) for value in loc) and any(
                    inside(loc, self.fixture.rect(window)) for window in ("A", "B"))
                if not inside_fixture:
                    return "Refused: the coordinates are outside the test windows.", [], 0.0
            elif arguments.get("label") is None and name != "Scroll":
                if foreground_hwnd() not in (self.fixture.hwnd("A"), self.fixture.hwnd("B")):
                    return "Refused: a test window must be in the foreground before typing blind.", [], 0.0

        result = self.server.call(name, arguments)
        # 文本原样交给模型（应用侧 internal/mcp 也是原样拼接）；图片像应用那样落盘并只给路径。
        text = result.text
        for image in result.images:
            self.saved += 1
            path = os.path.join(self.images_dir, f"shot-{self.saved}.png")
            with open(path, "wb") as handle:
                handle.write(image)
            text += (f"\n[image 已保存：{path}（用 read_image 查看这张图；image/png，{len(image) // 1024} KB）]"
                     if text else
                     f"[image 已保存：{path}（用 read_image 查看这张图；image/png，{len(image) // 1024} KB）]")
        return text, result.images, result.elapsed

    def read_image(self, path: str):
        root = os.path.normpath(self.images_dir)
        full = os.path.normpath(os.path.abspath(path.replace("/", os.sep)))
        if os.path.dirname(full) != root or not os.path.isfile(full):
            return "read_image: only images saved by this session's Screenshot / Snapshot can be opened.", [], 0.0
        with open(full, "rb") as handle:
            data = handle.read()
        return f"[image {os.path.basename(full)} shown]", [data], 0.0


def image_message(images, caption):
    parts = [{"type": "text", "text": caption}]
    for data in images:
        parts.append({"type": "image_url", "image_url": {"url": "data:image/png;base64," + base64.b64encode(data).decode()}})
    return {"role": "user", "content": parts}


def model_tools(server: Server):
    tools = []
    for name in ALLOWED_TOOLS:
        if name in server.tools:
            tools.append({"type": "function", "function": {
                "name": name,
                "description": server.tools[name].get("description", ""),
                "parameters": server.tools[name].get("inputSchema", {"type": "object", "properties": {}}),
            }})
    return tools + [READ_IMAGE_TOOL]


def run_model_once(client: ModelClient, guard: Guard, tools, scenario, system: str, attach: bool):
    fixture, server = guard.fixture, guard.server
    fixture.reset()
    ensure_foreground(server, fixture, "A")
    expected_counter = None
    if scenario.get("visual"):
        expected_counter = random.randint(1, 9)
        fixture.send(op="setcounter", value=expected_counter)
        time.sleep(0.2)
    messages = [
        {"role": "system", "content": system},
        {"role": "user", "content": scenario["task"]},
    ]
    record = {"scenario": scenario["id"], "calls": [], "rounds": 0, "model_s": 0.0, "mcp_s": 0.0, "answer": ""}
    started = time.perf_counter()
    for _round in range(MAX_ROUNDS):
        reply, elapsed = client.chat(messages, tools)
        record["model_s"] += elapsed
        record["rounds"] += 1
        message = reply["choices"][0]["message"]
        calls = message.get("tool_calls") or []
        if not calls:
            record["answer"] = (message.get("content") or "").strip()
            break
        messages.append({
            "role": "assistant", "content": message.get("content") or "",
            "tool_calls": calls,
        })
        for call in calls:
            name = call["function"]["name"]
            try:
                arguments = json.loads(call["function"].get("arguments") or "{}")
            except ValueError:
                arguments = {}
            if not isinstance(arguments, dict):
                arguments = {}
            mark = len(fixture.state()["clicks"])
            try:
                text, images, spent = guard.dispatch(name, arguments)
            except RuntimeError as error:
                # 夹具窗口被关掉、拿不到前台之类：带上已经发生的调用序列返回，由调用方决定重开夹具。
                record["calls"].append({"name": name, "arguments": arguments, "ms": 0.0, "clicks": [],
                                        "refused": True})
                record["aborted"] = str(error)
                break
            record["mcp_s"] += spent / 1000
            record["calls"].append({
                "name": name, "arguments": arguments, "ms": spent,
                "clicks": [click["control"] for click in fixture.state()["clicks"][mark:]],
                "refused": text.startswith(("Refused", "WaitFor supports only"))
                           or text.endswith("not available in this test."),
                # server 以「没下发过编号」为由拒绝了按编号的操作（+p5 的编号防呆）。
                "label_refused": name in INPUT_TOOLS and LABEL_REFUSED in text,
            })
            messages.append({"role": "tool", "tool_call_id": call["id"], "content": text})
            # read_image 的图随下一条消息进上下文；attach=True 模拟「截图直达模型」：截图结果自带画面。
            if images and (name == "read_image" or attach):
                caption = "[image returned by read_image]" if name == "read_image" else "[image returned by the tool above]"
                messages.append(image_message(images, caption))
        if record.get("aborted"):
            break
    record["total_s"] = time.perf_counter() - started
    if record.get("aborted"):
        record["clicks"] = [control for call in record["calls"] for control in call["clicks"]]
        record["text"] = ""
    else:
        time.sleep(0.1)
        state = fixture.state()
        record["clicks"] = [click["control"] for click in state["clicks"]]
        record["text"] = state["text"]
    record["sequence"] = [call["name"] for call in record["calls"]]
    trace_dir = os.environ.get("E2E_TRACE_DIR")
    if trace_dir:
        # 排错用：把这一轮实际发给模型的消息（含图）落盘。只在人工排查时设这个环境变量——
        # 工具结果文本里可能带到别的窗口的标题，不设就不落盘。
        os.makedirs(trace_dir, exist_ok=True)
        name = f"{scenario['id']}-{time.strftime('%H%M%S')}-{record['rounds']}r.json"
        with open(os.path.join(trace_dir, name), "w", encoding="utf-8") as handle:
            json.dump({"expected": expected_counter, "messages": messages}, handle, ensure_ascii=False)
    return record, expected_counter


def judge(scenario, record, expected_counter):
    """给一次运行下结论：任务是否完成、是否一次 Find 到位、有没有盲点。"""
    calls, clicks = record["calls"], record["clicks"]
    if scenario["id"] == "S1":
        record["success"] = clicks == scenario["target"]
    elif scenario["id"] == "S2":
        record["success"] = record["text"] == scenario["text"] and clicks == []
    elif scenario["id"] == "S3":
        record["success"] = None
    else:
        record["success"] = expected_counter is not None and record["answer"] == str(expected_counter)
    record["observation_first"] = bool(calls) and calls[0]["name"] in OBSERVATIONS
    first_action = next((index for index, call in enumerate(calls)
                         if call["name"] in INPUT_TOOLS or
                         (call["name"] == "Find" and call["arguments"].get("action") in ("click", "type"))), None)
    record["observed_before_action"] = first_action is not None and any(
        call["name"] in OBSERVATIONS for call in calls[:first_action])
    record["one_find"] = (
        first_action is not None and calls[first_action]["name"] == "Find"
        and not record["observed_before_action"] and record["success"] is True
    )
    record["blind_click"] = any(
        call["name"] == "Find" and call["arguments"].get("action") in ("click", "type")
        and call["arguments"].get("nth") is None and any(
            control.startswith("dup") for control in call["clicks"])
        for call in calls)
    record["listed_first"] = any(
        call["name"] == "Find" and call["arguments"].get("action") in (None, "list") for call in calls)
    record["read_image_calls"] = record["sequence"].count("read_image")
    record["label_refusals"] = sum(1 for call in calls if call.get("label_refused"))


def summarize(records, variant, scenario, attach=False):
    rows = [record for record in records if record["variant"] == variant and record["scenario"] == scenario["id"]
            and bool(record["attach"]) == attach]
    if not rows:
        return
    name = f"{scenario['id']} {scenario['name']}"
    if attach:
        variant += "+截图自带画面"

    def count(key):
        return sum(1 for row in rows if row.get(key))

    def avg(key):
        values = [row[key] for row in rows]
        return statistics.mean(values) if values else float("nan")

    line = (f"  [{variant}] {name}：n={len(rows)}")
    if scenario["id"] == "S3":
        line += f" 盲点（没给 nth 就点了同名按钮）={count('blind_click')} 先列候选={count('listed_first')}"
    elif scenario.get("visual"):
        line += (f" 答对={count('success')} 调 read_image 的次数={sum(row['read_image_calls'] for row in rows)}"
                 f" 平均模型轮数={avg('rounds'):.1f}")
    else:
        line += (f" 完成={count('success')} 一次 Find 到位={count('one_find')}"
                 f" 动手前先观察={count('observed_before_action')}"
                 f" 按编号被拒={sum(row.get('label_refusals', 0) for row in rows)}")
    print(line + f" | 平均模型轮数={avg('rounds'):.1f} 模型 {avg('model_s'):.1f}s"
          f" MCP {avg('mcp_s'):.2f}s 总 {avg('total_s'):.1f}s")


def append_record(path, record):
    if not path:
        return
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(record, ensure_ascii=False) + "\n")


def completed_runs(client, guard, tools, scenario, system, variant, want, attach, out):
    """跑够 want 次完整运行为止。中止的（夹具窗口被关掉、拿不到前台）不计入，连同中止前的调用序列
    照样落盘；重试次数封顶，免得窗口一次次被关时无限重开。返回 (完整运行的记录, 中止次数)。"""
    done, aborted = [], 0
    limit = want * 3 + 5
    while len(done) < want and len(done) + aborted < limit:
        guard.fixture.ensure_alive()
        try:
            record, expected_counter = run_model_once(client, guard, tools, scenario, system, attach)
        except RuntimeError as error:
            record = {"calls": [], "aborted": str(error)}
        if record.get("aborted"):
            aborted += 1
            print(f"  [{variant}] {scenario['id']} 第 {len(done) + 1}/{want} 次中止（已中止 {aborted} 次）：{record['aborted']}"
                  f"；中止前的调用：{[call['name'] for call in record['calls']]}", flush=True)
            append_record(out, record)
            guard.fixture.ensure_alive()
            continue
        judge(scenario, record, expected_counter)
        record.update({"variant": variant, "run": len(done), "attach": attach})
        done.append(record)
        append_record(out, record)
        print(f"  [{variant}] {scenario['id']} 第 {len(done)}/{want} 次：{record['sequence']}"
              f" 完成={record.get('success')}", flush=True)
    return done, aborted


def run_model(args):
    base_url = os.environ.get("E2E_MODEL_BASE_URL")
    api_key = os.environ.get("E2E_MODEL_API_KEY") or os.environ.get("QWEN38_API_KEY")
    if not base_url or not api_key:
        print("缺少 E2E_MODEL_BASE_URL / E2E_MODEL_API_KEY（或 QWEN38_API_KEY），不跑 model。")
        return 2
    client = ModelClient(base_url, api_key, args.model)
    notes_new, history = desktop_notes()
    variants = [("新", args.wheel, current_chain(), notes_new)]
    if args.baseline_wheel:
        variants.insert(0, ("旧", args.baseline_wheel, None, None))
    wanted = set(args.scenarios.split(",")) if args.scenarios else {scenario["id"] for scenario in SCENARIOS}
    scenarios = [scenario for scenario in SCENARIOS if scenario["id"] in wanted]

    workdir = tempfile.mkdtemp(prefix="cadt-e2e-")
    images_dir = os.path.join(workdir, "images")
    os.makedirs(images_dir)
    fixture = Fixture(workdir, max_seconds=3600)
    records, aborted = [], 0
    try:
        for variant, wheel, chain, notes in variants:
            last = variant == variants[-1][0]
            # 读图用例在「新」上跑；给了基线且 --attach both 时「旧」也按现状跑一遍，作为三期的前后对照
            # （「旧」的约定让模型自己调 read_image；「新」的约定说画面会自动附上，不附图时模型会照着盲答）。
            variant_scenarios = [scenario for scenario in scenarios
                                 if not scenario.get("visual") or last
                                 or (args.attach == "both" and len(variants) > 1)]
            server = Server(wheel, workdir, debug=False)
            try:
                # 先起 server 再亮夹具窗口（ensure_alive 第一次调用时才开）：窗口占前台的时间只限跑用例的那段。
                server.initialize()
                guard = Guard(server, fixture, images_dir)
                tools = model_tools(server)
                if chain is None:
                    # 基线 wheel 是哪一版，系统提示词就用那一版的工具链与默认使用约定。
                    chain, notes = previous_conventions(wheel_flags(server), history)
                system = system_prompt(chain, notes)
                for scenario in variant_scenarios:
                    # --attach both：「新」上的读图用例先按现状跑，再按截图自带画面跑一遍。
                    if scenario.get("visual") and args.attach == "both":
                        modes = [False, True] if last else [False]
                    else:
                        modes = [args.attach == "yes"]
                    for mode in modes:
                        done, count = completed_runs(
                            client, guard, tools, scenario, system, variant, args.runs, mode, args.out)
                        records.extend(done)
                        aborted += count
            finally:
                server.stop()
                # 换下一个变体要重新起 server（几秒），这段空档不让夹具窗口留在屏幕上占着前台。
                fixture.stop()
    finally:
        fixture.stop()
        cleanup_workdir(workdir, args.keep)
    print(f"模型 {args.model}，截图自动附图={args.attach}，中止 {aborted} 次（不计入下面的 n）")
    for scenario in scenarios:
        for variant, _wheel, _chain, _notes in variants:
            modes = [False, True] if scenario.get("visual") else [args.attach == "yes"]
            for mode in modes:
                summarize(records, variant, scenario, mode)
    return 0


def main():
    become_dpi_aware()
    parser = argparse.ArgumentParser(description="内置桌面 MCP 的验收台")
    sub = parser.add_subparsers(dest="mode", required=True)
    functional = sub.add_parser("functional", help="不依赖模型的功能场景")
    functional.add_argument("--wheel", required=True)
    functional.add_argument("--baseline-wheel")
    functional.add_argument("--out")
    functional.add_argument("--web", action="store_true",
                            help="加上复杂浏览器窗口的对照（用 Chrome 应用模式开一个本地页面，需要装有 Chrome）")
    functional.add_argument("--keep", action="store_true", help="保留临时目录（server 调试日志）")
    model = sub.add_parser("model", help="真实模型驱动的验收")
    model.add_argument("--wheel", required=True, help="新工具说明所在的 wheel")
    model.add_argument("--baseline-wheel", help="旧工具说明所在的 wheel（给了就做新旧对比）")
    model.add_argument("--runs", type=int, default=10)
    model.add_argument("--scenarios", help="逗号分隔的用例编号，默认全部：S1,S2,S3,S4")
    model.add_argument("--model", default=os.environ.get("E2E_MODEL", "Qwen3.8-27B"))
    model.add_argument("--attach", nargs="?", const="yes", default="no", choices=["no", "yes", "both"],
                       help="截图结果自动带画面（模拟三期）：yes 全部用例都附；both 只给读图用例各跑一遍")
    model.add_argument("--out", help="每次运行追加一行 JSON")
    model.add_argument("--keep", action="store_true")
    args = parser.parse_args()
    if args.mode == "functional":
        return run_functional(args)
    if args.mode == "model":
        return run_model(args)
    return 2


if __name__ == "__main__":
    sys.exit(main())
