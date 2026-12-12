"""ab_e2e.py —— Go 探针 vs Python wheel 的夹具 A/B。

复用 tools/desktop-mcp-e2e 的夹具与 Server，不重复实现窗口与 MCP 客户端。

用法（仓库根）：
  python tools/desktop-probe/ab_e2e.py [--count 8] [--stress 300] [--wheel <wheel 路径>]

输出：A（普通窗口）与 C（300 按钮）上的 Snapshot / Find 往返 P50/P95、匹配坐标对照。
夹具窗口会出现在屏幕左上角，脚本结束自动关闭。
"""

import argparse
import json
import os
import statistics
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
E2E_DIR = os.path.join(REPO, "tools", "desktop-mcp-e2e")
sys.path.insert(0, E2E_DIR)
import e2e  # noqa: E402


def pctl(values, p):
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = int((len(ordered) - 1) * p)
    return ordered[idx]


def summarize(values):
    return {
        "n": len(values),
        "p50": round(pctl(values, 0.50), 1),
        "p95": round(pctl(values, 0.95), 1),
        "min": round(min(values), 1),
        "max": round(max(values), 1),
    }


def measure_py(server, name, arguments, count, warmup=2):
    for _ in range(warmup):
        server.call(name, arguments)
    elapsed = []
    last = None
    for _ in range(count):
        last = server.call(name, arguments)
        elapsed.append(last.elapsed)
    return summarize(elapsed), last


def run_probe_bench(probe, window, count, find_name, max_nodes=400):
    command = [probe, "bench", "--window", window, "--count", str(count), "--max", str(max_nodes)]
    if find_name:
        command += ["--find", find_name, "--exact"]
    result = subprocess.run(command, capture_output=True, text=True, encoding="utf-8", timeout=600)
    if result.returncode != 0:
        raise RuntimeError(f"probe bench 失败（{result.returncode}）：{result.stderr.strip()}")
    return json.loads(result.stdout)


def probe_find_rect(probe, window, name):
    result = subprocess.run(
        [probe, "find", "--window", window, "--name", name, "--exact"],
        capture_output=True, text=True, encoding="utf-8", timeout=120,
    )
    if result.returncode != 0:
        return None
    import re
    match = re.search(r"rect=\((-?\d+),(-?\d+),(-?\d+),(-?\d+)\)", result.stdout)
    if not match:
        return None
    x, y, w, h = (int(match.group(i)) for i in range(1, 5))
    return [x + w // 2, y + h // 2]


def py_find_point(server, window, name):
    text = e2e.tool_text(server.call("Find", {
        "query": name, "exact": True, "action": "list", "window": window,
    }))
    return e2e.parse_point(text, 0)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--count", type=int, default=8, help="每项测量次数")
    parser.add_argument("--stress", type=int, default=300, help="窗口 C 的按钮数")
    parser.add_argument("--wheel", default=os.path.join(
        REPO, "docs", "mcp-desktop", "windows_mcp-0.8.9+p5-py3-none-any.whl"))
    parser.add_argument("--probe", default=os.path.join(HERE, "desktop-probe.exe"))
    args = parser.parse_args()

    if not os.path.exists(args.probe):
        raise SystemExit(f"找不到探针：{args.probe}（先 go build -o desktop-probe.exe .）")

    workdir = tempfile.mkdtemp(prefix="desktop-probe-ab-")
    print(f"[ab] workdir: {workdir}")
    fixture = e2e.Fixture(workdir)
    server = None
    report = {"count": args.count, "stress": args.stress, "workdir": workdir}
    try:
        print("[ab] 启动夹具窗口 A/B ...")
        fixture.start()
        try:
            print("[ab] 启动 Python wheel server ...")
            server = e2e.Server(args.wheel, workdir)
            server.initialize()
            py_ok = True
        except Exception as error:
            py_ok = False
            report["python_error"] = str(error)
            print(f"[ab] Python server 不可用：{error}")

        a = {}
        if py_ok:
            py_snap, snap_text = measure_py(server, "Snapshot", {"window": e2e.TITLE_A}, args.count)
            a["python_snapshot_ms"] = py_snap
            a["python_snapshot_chars"] = len(snap_text.text)
            py_find, find_text = measure_py(
                server, "Find", {"query": "Unique-Alpha", "exact": True, "action": "list", "window": e2e.TITLE_A}, args.count)
            a["python_find_ms"] = py_find
            a["python_find_hits"] = find_text.text.count("[")
        go = run_probe_bench(args.probe, e2e.TITLE_A, args.count, "Unique-Alpha")
        a["go_snapshot_ms"] = go["snapshot_ms"]
        a["go_snapshot_visited"] = go["visited"]
        a["go_snapshot_nodes"] = go["nodes"]
        a["go_cache"] = go.get("cache")
        a["go_profile"] = go.get("profile_ms")
        if "find_ms" in go:
            a["go_find_ms"] = go["find_ms"]
            a["go_find_matches"] = go["matches"]
            a["go_find_mode"] = go.get("find_mode")
        if py_ok:
            a["snapshot_ratio"] = round(go["snapshot_ms"]["p50"] / a["python_snapshot_ms"]["p50"], 2)
            if "find_ms" in go:
                a["find_ratio"] = round(go["find_ms"]["p50"] / a["python_find_ms"]["p50"], 2)
        if py_ok:
            a["coord_python"] = py_find_point(server, e2e.TITLE_A, "Unique-Alpha")
        a["coord_go"] = probe_find_rect(args.probe, e2e.TITLE_A, "Unique-Alpha")
        report["window_A"] = a

        print(f"[ab] 打开 {args.stress} 按钮的窗口 C ...")
        fixture.stress(args.stress)
        time.sleep(0.5)
        c = {}
        if py_ok:
            py_snap_c, snap_c_text = measure_py(server, "Snapshot", {"window": e2e.TITLE_C}, max(3, args.count // 2))
            c["python_snapshot_ms"] = py_snap_c
            c["python_snapshot_chars"] = len(snap_c_text.text)
            py_find_c, find_c_text = measure_py(
                server, "Find", {"query": "Stress-000", "exact": True, "action": "list", "window": e2e.TITLE_C}, args.count)
            c["python_find_ms"] = py_find_c
            c["python_find_hits"] = find_c_text.text.count("[")
        go_c = run_probe_bench(args.probe, e2e.TITLE_C, max(3, args.count // 2), "Stress-000")
        c["go_snapshot_ms"] = go_c["snapshot_ms"]
        c["go_snapshot_visited"] = go_c["visited"]
        c["go_snapshot_nodes"] = go_c["nodes"]
        c["go_cache"] = go_c.get("cache")
        c["go_profile"] = go_c.get("profile_ms")
        if "find_ms" in go_c:
            c["go_find_ms"] = go_c["find_ms"]
            c["go_find_matches"] = go_c["matches"]
            c["go_find_mode"] = go_c.get("find_mode")
        if py_ok:
            c["snapshot_ratio"] = round(go_c["snapshot_ms"]["p50"] / c["python_snapshot_ms"]["p50"], 2)
            if "find_ms" in go_c:
                c["find_ratio"] = round(go_c["find_ms"]["p50"] / c["python_find_ms"]["p50"], 2)
        if py_ok:
            c["coord_python"] = py_find_point(server, e2e.TITLE_C, "Stress-000")
        c["coord_go"] = probe_find_rect(args.probe, e2e.TITLE_C, "Stress-000")
        report["window_C"] = c

        print(json.dumps(report, ensure_ascii=False, indent=2))
    finally:
        try:
            fixture.send(op="close")
        except Exception:
            pass
        fixture.stop()
        if server is not None:
            server.stop()


if __name__ == "__main__":
    main()
