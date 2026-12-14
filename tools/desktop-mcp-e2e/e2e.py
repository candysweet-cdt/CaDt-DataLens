"""e2e.py —— 内置 Go 桌面执行器验收用的夹具与 stdio MCP 客户端（纯模块，没有命令行入口）。

给 tools/desktop-probe 下的验收脚本复用（它们都经 ab_e2e 取本模块）：
  · Fixture / WebFixture：fixture.ps1 起的两个 WinForms 夹具窗口，以及 Chrome 应用模式打开的
    本地页面；夹具窗口会出现在屏幕左上角并占用前台，由调用方负责关闭；
  · Server：经 stdio 起一份 MCP 服务（探针的 `probe mcp`，或产品 exe 的 `--desktop-worker`）；
  · ModelClient / run_model_once / judge：用真实模型（OpenAI 兼容接口，原生工具调用）驱动桌面
    工具跑 S1–S4，并给每次运行下结论。

只依赖标准库。把工具交给模型时由调用方传入的 guard 守住边界：只放行它许可的工具，
并把目标限定在夹具窗口内——别的窗口的标题与元素不进模型上下文。
"""

import base64
import ctypes
import json
import os
import random
import subprocess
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


def title_of(window: str) -> str:
    return TITLE_A if window == "A" else TITLE_B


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
    """经 stdio 起一份 MCP 服务。默认起探针的 `mcp` 子命令；要起产品 exe 的 Worker 就改 command。"""

    instances = 0

    def __init__(self, exe: str, workdir: str, env: dict | None = None):
        # 服务的工作目录是临时目录，可执行文件路径要先转成绝对路径。
        Server.instances += 1
        self.errfile = os.path.join(workdir, f"server-{Server.instances}.stderr.log")
        self.command = [os.path.abspath(exe), "mcp"]
        self.env = {**os.environ, **(env or {})}
        self.proc = None
        self.log = None
        self.next_id = 0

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

    def rect(self, window: str):
        return window_rect(self.hwnd(window))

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


# ---- 坐标与结果文本 ---------------------------------------------------------


def become_dpi_aware():
    """把本线程切到逐显示器 DPI 感知。执行器报的是物理像素；验收台若跑在 DPI 不感知的
    解释器下，读到的窗口矩形是被系统缩放过的逻辑坐标，混合缩放的多屏上两者差一个缩放倍数，
    按坐标放行的核对就会错位。"""
    try:
        _user32.SetThreadDpiAwarenessContext.argtypes = [ctypes.c_void_p]
        _user32.SetThreadDpiAwarenessContext.restype = ctypes.c_void_p
        # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
        _user32.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))
    except (AttributeError, OSError):
        pass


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


# ---- model：真实模型驱动的验收 ---------------------------------------------

INPUT_TOOLS = ("Click", "Type", "Scroll", "Move")
OBSERVATIONS = ("Snapshot", "Screenshot")
MAX_ROUNDS = 8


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


def image_message(images, caption):
    parts = [{"type": "text", "text": caption}]
    for data in images:
        parts.append({"type": "image_url", "image_url": {"url": "data:image/png;base64," + base64.b64encode(data).decode()}})
    return {"role": "user", "content": parts}


def run_model_once(client: ModelClient, guard, tools, scenario, system: str, attach: bool):
    """跑一个场景。guard 由调用方提供（带 fixture / server 属性与 dispatch 方法）：它决定哪些
    工具放行、目标是否限定在夹具窗口内，并返回 (给模型的文本, 图片列表, 往返毫秒)。"""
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
                "refused": text.startswith("Refused"),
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
