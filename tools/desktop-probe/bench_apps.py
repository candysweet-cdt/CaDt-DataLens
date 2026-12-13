"""在独立 VS Code 实例或新 WPS 表格窗口中只读验证探针。只保存统计量。
指定 --code 或 --et 可执行文件，所有样本使用随机文件名。已有窗口不读、不关。
"""

import argparse
import ctypes
import json
from pathlib import Path
import re
import subprocess
import tempfile
import time
import uuid

from ab_e2e import e2e, summarize


def windows():
    visible = {}

    def visit(h, _):
        if e2e._user32.IsWindowVisible(h):
            pid = ctypes.c_ulong()
            e2e._user32.GetWindowThreadProcessId(h, ctypes.byref(pid))
            visible[h] = pid.value
        return True

    e2e._user32.EnumWindows(e2e._ENUMPROC(visit), 0)
    return visible


def titled(token, previous):
    hits = []
    for h, pid in windows().items():
        if h in previous or pid in previous.values():
            continue
        title = ctypes.create_unicode_buffer(512)
        e2e._user32.GetWindowTextW(h, title, len(title))
        if token in title.value:
            hits.append((h, pid))
    return hits


def measure(server, token):
    live, recent, nodes = [], [], []
    cached = matched = 0
    for _ in range(3):
        args = {"window": token}
        frame = server.call("Snapshot", args)
        if frame.is_error or "truncated=" in frame.text or "snapshot_id=" not in frame.text:
            reason = re.search(r"truncated=(\w+)", frame.text.splitlines()[0])
            raise RuntimeError("窗口采集失败或截断 " + (reason[1] if reason else frame.text[:90] if frame.is_error else "missing id"))
        live.append(frame.elapsed)
        nodes.append(int(re.search(r" nodes=(\d+)", frame.text)[1]))
        first = server.call("Snapshot", {**args, "max_age_ms": 3000})
        second = server.call("Snapshot", {**args, "max_age_ms": 3000})
        for sample in (first, second):
            if sample.is_error or "snapshot_id=" not in sample.text or "truncated=" in sample.text:
                raise RuntimeError("共享采集失败或截断")
        cached += int("cached age_ms=" in second.text.splitlines()[0])
        recent.append(second.elapsed)
        matched += int(second.text.splitlines()[2:] == frame.text.splitlines()[2:])
    if not min(nodes) or matched != 3:
        raise RuntimeError(f"静态样本仅 {matched}/3 次与实时快照逐行相同")
    return {"live_ms": summarize(live), "second_ms": summarize(recent),
            "cached": cached, "equal_to_live": matched, "nodes": nodes}


def run(server, root, exe, kind):
    previous = windows()
    token = "Probe" + uuid.uuid4().hex[:12]
    sample = root / (token + (".txt" if kind == "code" else ".csv"))
    sample.write_text("label,number\nfixture,123\n", encoding="utf-8")
    args = ["--user-data-dir", str(root / "profile"), "--extensions-dir", str(root / "extensions"),
            "--disable-extensions", "--new-window", "--force-renderer-accessibility",
            "--skip-welcome", "--skip-release-notes"] if kind == "code" else ["/multi"]
    proc = subprocess.Popen([exe, *args, str(sample)], cwd=root, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL)
    try:
        if not e2e.wait_until(lambda: len(titled(token, previous)) == 1, 30):
            raise RuntimeError("无法确认独立的测试窗口")
        time.sleep(2)
        return measure(server, token)
    finally:
        hits = titled(token, previous)
        if len(hits) == 1:
            h, pid = hits[0]
            if windows().get(h) == pid:
                e2e._user32.PostMessageW(h, 0x0010, 0, 0)
                if not e2e.wait_until(lambda: h not in windows(), 8):
                    raise RuntimeError("测试窗口未关闭，未强杀应用")
        proc.poll()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--probe", required=True)
    parser.add_argument("--code")
    parser.add_argument("--et")
    args = parser.parse_args()
    work = Path(tempfile.mkdtemp(prefix="form-apps-"))
    server = e2e.Server(args.probe, str(work))
    server.command = [str(Path(args.probe).resolve()), "mcp"]
    report = {}
    try:
        server.initialize()
        for key in ("code", "et"):
            if exe := getattr(args, key):
                try:
                    report[key] = run(server, work, exe, key)
                except RuntimeError as error:
                    report[key] = {"error": str(error)}
    finally:
        server.stop()
    path = work / "report.json"
    path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(path, report)
    if not report or any("error" in entry for entry in report.values()):
        raise SystemExit(1)
