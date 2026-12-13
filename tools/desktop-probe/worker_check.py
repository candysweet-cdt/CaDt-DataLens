"""检查正式二进制的隔离 Worker。所有写动作只针对临时 WinForms。
不保存屏幕图，不改 MCP 配置。模拟 WM_HOTKEY 仅向 Worker 线程投递。
"""
import argparse
import ctypes
import json
from pathlib import Path
import subprocess
import tempfile
import time
from ab_e2e import e2e, activate_fixture
from probe_stability import usage


def start(exe, root):
    s = e2e.Server(exe, root)
    s.command = [exe, "--desktop-worker"]
    s.initialize()
    assert len(s.tools) == 23
    assert json.loads(s.call("ControlStatus", {}).text)["worker"]
    return s


def stop_test(server, cause):
    proc = server.proc
    name = "Wait"
    args = {"duration": 20}
    if cause == "hotkey":
        name = "Act"
        args = {"window": e2e.TITLE_A, "action": "invoke", "query": "not-present",
                "wait_for": {"condition": "text_exists", "text": "never-match", "timeout": 5}}
    server._send({"jsonrpc": "2.0", "method": "tools/call", "id": 101,
                  "params": {"name": name, "arguments": args}})
    time.sleep(.35)
    assert proc.poll() is None
    t = time.perf_counter()
    if cause == "cancel":
        for request in (999, 101):
            server._send({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": request}})
            if request == 999:
                time.sleep(.06)
                assert proc.poll() is None
    elif cause == "hotkey":
        ids = subprocess.check_output(["powershell", "-NoProfile", "-Command",
                                      f"(Get-Process -Id {proc.pid}).Threads.Id"], text=True, creationflags=subprocess.CREATE_NO_WINDOW)
        t = time.perf_counter()
        for tid in ids.split():
            ctypes.windll.user32.PostThreadMessageW(int(tid), 0x312, 1, 0x790003)
    elif cause == "eof":
        proc.stdin.close()
    else:
        proc.kill()
    try:
        code = proc.wait(timeout=3)
    except subprocess.TimeoutExpired:
        proc.stdin.close()
        proc.wait(timeout=3)
        raise RuntimeError((cause, proc.stdout.read()[:260]))
    assert cause == "crash" or code == 73, (cause, code)
    return round(1000 * (time.perf_counter() - t), 1)


def run(exe):
    e2e.become_dpi_aware()
    root = tempfile.mkdtemp(prefix="desktop-worker-check-")
    f = e2e.Fixture(root)
    report = {}
    try:
        f.start()
        for cause in ("cancel", "eof", "crash", "hotkey", "normal"):
            s = start(exe, root)
            try:
                if cause == "cancel":
                    p = subprocess.run(s.command, input=b"", stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=5)
                    assert p.returncode != 0
                    report["exclusive"] = True
                if cause == "hotkey":
                    activate_fixture(f)
                if cause != "normal":
                    report[cause] = stop_test(s, cause)
                    continue
                activate_fixture(f)
                assert s.call("Click", {"clicks": 4}).is_error
                assert s.call("App", {"mode": "launch_executable"}).is_error
                left, top, right, bottom = f.rect("B")
                assert e2e.foreground_hwnd() == f.hwnd("A")
                report["fixture_b_pixels"] = [left, top, right, bottom]
                blocked = s.call("Move", {"loc": [(left+right)//2, (top+bottom)//2]})
                assert blocked.is_error and "前台窗口" in blocked.text, blocked.text
                report["background_blocked"] = True
                for cmd, args in (("Act", {"query":"Unique-Alpha","action":"invoke"}),
                                  ("Find", {"query":"TextBox-Alpha","action":"type","text":"hello-e2e","exact":True})):
                    assert e2e.foreground_hwnd() == f.hwnd("A")
                    result = s.call(cmd, {"window": e2e.TITLE_A, **args})
                    assert not result.is_error, (cmd, result.text[:160])
                assert e2e.wait_until(lambda: f.state()["text"] == "hello-e2e", 2)
                assert f.clicks_since(0) == ["alpha"]
                # 冷却只统计动作发出之后的失败：查询不唯一这类失败没有动过界面，不计入。
                for _ in range(3):
                    result = s.call("Act", {"window":e2e.TITLE_A,"query":"Duplicate","action":"invoke"})
                    assert result.is_error
                assert json.loads(s.call("ControlStatus", {}).text)["cooldown_ms"] == 0
                failures = []
                for _ in range(3):
                    result = s.call("Act", {"window":e2e.TITLE_A,"query":"Unique-Alpha","action":"invoke",
                                            "verify":{"condition":"text_exists","text":"never-match","timeout":0.3}})
                    assert result.is_error
                    failures.append(result.text[:180])
                assert json.loads(s.call("ControlStatus", {}).text)["cooldown_ms"] > 0, failures
                report["final"] = usage(s.proc)
                s.proc.stdin.close()
                assert s.proc.wait(timeout=3) == 0
            finally:
                s.stop()
    finally:
        f.stop()
    print(json.dumps(report))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", required=True)
    run(str(Path(parser.parse_args().exe).resolve()))
