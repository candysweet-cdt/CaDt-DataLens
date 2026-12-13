"""在独立 WinForms 夹具中循环只读 MCP 请求，记录目标进程的句柄数与工作集。
运行 python -B probe_stability.py --probe <exe> --count 100，报告留在系统临时目录。
"""

import argparse
import ctypes as c
from ctypes import wintypes as wt
import json
from pathlib import Path
import re
import tempfile
import threading
import time

from ab_e2e import HERE, e2e, summarize


class Counters(c.Structure):
    _fields_ = [("cb", wt.DWORD), ("faults", wt.DWORD),
                ("peak", c.c_size_t), ("working", c.c_size_t),
                ("other", c.c_size_t * 6)]


def usage(proc):
    handle = wt.HANDLE(int(proc._handle))
    count = wt.DWORD()
    info = Counters()
    info.cb = c.sizeof(info)
    if not c.windll.kernel32.GetProcessHandleCount(handle, c.byref(count)):
        raise c.WinError()
    if not c.windll.psapi.GetProcessMemoryInfo(handle, c.byref(info), info.cb):
        raise c.WinError()
    return {"handles": count.value, "working_kib": info.working // 1024,
            "gdi": c.windll.user32.GetGuiResources(handle, 0),
            "user": c.windll.user32.GetGuiResources(handle, 1)}


def read_frame(server, window, on_partial):
    # UIA 部分树有文本但没有索引。只重取只读快照，禁止复用上一次的编号。
    elapsed = 0
    for attempt in range(3):
        result = server.call("Snapshot", window)
        elapsed += result.elapsed
        match = re.match(r"snapshot_id=(\d+)\b", result.text)
        if not result.is_error and match:
            result.elapsed = elapsed
            return result, int(match[1])
        stop = re.search(r"\btruncated=(unavailable|budget|depth|nodes)\b", result.text.split("\n", 1)[0])
        if result.is_error or not stop:
            raise RuntimeError("Snapshot 缺少索引或调用失败，拒绝沿用旧编号")
        on_partial(stop[1])
        if attempt < 2:
            time.sleep(.1 * (attempt + 1))
    raise RuntimeError("连续 3 次 Snapshot 不完整，无法验证索引")


def observe(server, count, duration=0, progress=None):
    window = {"window": e2e.TITLE_A}
    expected = "Unique-Alpha"
    frame_id = None
    samples = []
    times = {}
    partial = {}
    def note_partial(reason):
        partial[reason] = partial.get(reason, 0) + 1
        if progress:
            print(json.dumps({"call": i-9, "partial": reason}), file=progress, flush=True)
    started = time.monotonic()
    for i in range(count + 10):
        if duration and i >= 10:
            if i == 10:
                started = time.monotonic()
            time.sleep(max(0, started + duration * (i-9)/count - time.monotonic()))
        tool, args = [
            ("Snapshot", window),
            ("Find", {**window, "query": expected, "exact": True}),
            ("Find", {**window, "query": expected, "snapshot_id": frame_id}),
            ("Find", {**window, "query": expected, "native_buttons": True}),
            ("WaitFor", {"condition": "element_exists", "text": expected,
                         "window_name": e2e.TITLE_A, "timeout": 2}),
        ][i % 5]
        if tool == "Snapshot":
            result, frame_id = read_frame(server, args, note_partial)
        else:
            result = server.call(tool, args)
        if result.is_error or expected not in result.text:
            raise RuntimeError(f"第 {i+1} 次 {tool} 结果异常：{result.text[:120]}")
        if i < 10:
            continue
        key = ("Snapshot", "Find", "indexed", "native", "WaitFor")[i % 5]
        times.setdefault(key, []).append(result.elapsed)
        if i == 10 or (i-9) % max(1, min(100, count//10)) == 0 or i == count+9:
            samples.append({"calls": i-9, "partial": dict(partial), **usage(server.proc)})
            if progress:
                print(json.dumps({**samples[-1], "elapsed_s": round(time.monotonic()-started, 2)}),
                      file=progress, flush=True)
    return {"calls": count, "partial": partial, "samples": samples, "ms": {k: summarize(v) for k, v in times.items()}}


def quiet_fixture(work):
    # 仅改临时副本。长测期间不置顶、不激活、不挡鼠标。
    source = Path(e2e.FIXTURE_PS1).read_text(encoding="utf-8-sig")
    marker = "$script:formA = New-Object System.Windows.Forms.Form"
    if marker not in source:
        raise RuntimeError("夹具版本不兼容")
    source = source.replace(marker, """Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
public class PassiveForm : System.Windows.Forms.Form {
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override System.Windows.Forms.CreateParams CreateParams {
        get { var p = base.CreateParams; p.ExStyle |= 0x08080020; return p; }
    }
}
'@
$script:formA = New-Object PassiveForm""")
    source = source.replace("$script:formB = New-Object System.Windows.Forms.Form",
                            "$script:formB = New-Object PassiveForm")
    source = source.replace(".TopMost = $true", ".Opacity = 0.001")
    source = source.replace("$script:pollTimer.Interval = 20", "$script:pollTimer.Interval = 500")
    path = Path(work) / "passive.ps1"
    path.write_text(source, encoding="utf-8-sig")
    e2e.FIXTURE_PS1 = str(path)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--probe", default=str(Path(HERE) / "desktop-probe.exe"))
    parser.add_argument("--count", type=int, default=100)
    parser.add_argument("--worker", action="store_true")
    parser.add_argument("--duration", type=int, default=0, help="长测秒数，使用透明夹具")
    args = parser.parse_args()
    if args.count < 1 or args.duration < 0:
        parser.error("count 必须为正，duration 不能为负")
    root = Path(tempfile.gettempdir()) / "desktop-probe"
    root.mkdir(exist_ok=True)
    work = tempfile.mkdtemp(prefix="stability-", dir=root)
    server = e2e.Server(args.probe, work)
    server.command = [str(Path(args.probe).resolve()), "--desktop-worker" if args.worker else "mcp"]
    seconds = args.duration + (180 if args.duration else max(90, args.count * 2))
    if args.duration:
        quiet_fixture(work)
    print(work, flush=True)
    fixture = e2e.Fixture(work, max_seconds=seconds)
    try:
        fixture.start()
        server.initialize()
        watchdog = threading.Timer(seconds, server.proc.kill)
        watchdog.start()
        try:
            started = time.perf_counter()
            with (Path(work) / "progress.jsonl").open("w", encoding="utf-8") as progress:
                report = observe(server, args.count, args.duration, progress)
            report["seconds"] = round(time.perf_counter()-started, 2)
            path = Path(work) / "stability.json"
            path.write_text(json.dumps(report, indent=2), encoding="utf-8")
            print(path, report)
        finally:
            watchdog.cancel()
            watchdog.join()
    finally:
        proc = server.proc
        server.stop()
        if proc and proc.stdout:
            proc.stdout.close()
        fixture.stop()


if __name__ == "__main__":
    main()
