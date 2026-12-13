"""ab_e2e.py —— Go 探针 vs Python wheel 的夹具 A/B。

复用 tools/desktop-mcp-e2e 的夹具与 Server，不重复实现窗口与 MCP 客户端。

用法（仓库根）：
  python tools/desktop-probe/ab_e2e.py [--count 20] [--stress 300] [--buttons] [--chrome]

测量：
  · A（普通窗口）/ C（300 按钮）上的 Snapshot / Find 往返 P50/P95 与坐标对照；
  · --buttons 逐个核对 C 的原生按钮坐标，测原生标题查询和静态差异输出长度；
  · --chrome 使用独立用户目录和本地页面，测 UIA 正文、Snapshot 和 Find；
  · --extras 才会测试剪贴板和实际输入，含 DisplayInventory、WaitFor、MultiSelect、MultiEdit。
夹具窗口会出现在屏幕左上角，脚本结束自动关闭。
"""

import argparse
import ast
import json
import os
import re
import math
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
    idx = max(0, math.ceil(len(ordered) * p)-1)
    return ordered[idx]


def summarize(values):
    if not values:
        return {"n": 0}
    return {
        "n": len(values),
        "p50": round(pctl(values, 0.50), 1),
        "p95": round(pctl(values, 0.95), 1),
        "min": round(min(values), 1),
        "max": round(max(values), 1),
    }


def paired(servers, window, query, count):
    """同一客户端、同一参数、两次预热、逐轮交替先后。错误结果不允许计成加速。"""
    report = {}
    for tool, args in (("Snapshot", {"window": window}),
                       ("Find", {"window": window, "query": query, "action": "list", "exact": True})):
        samples = {key: [] for key in servers}
        for turn in range(count + 2):
            points = []
            order = list(servers)
            offset = turn % len(order)
            for key in order[offset:] + order[:offset]:
                result = servers[key].call(tool, args)
                text = e2e.tool_text(result)
                if result.is_error or query not in text or "truncated=" in text or text.startswith("Find truncated"):
                    raise RuntimeError(f"{key} {tool} 未通过结果校验 {window} {query}: {text[:160]}")
                if tool == "Find":
                    coords = re.findall(r" at \((-?\d+),\s*(-?\d+)\)", text)
                    if len(coords) != 1:
                        raise RuntimeError(f"{key} Find 唯一候选校验失败: {text[:160]}")
                    points.append(coords[0])
                    if key == "go":
                        live = result.text
                if turn >= 2:
                    samples[key].append(result.elapsed)
            if points and len(set(points)) != 1:
                raise RuntimeError(f"坐标不同: {points}")
        stats = {key: summarize(values) for key, values in samples.items()}
        stats["ratio"] = round(stats["go"]["p50"] / stats["python"]["p50"], 3)
        stats["samples_ms"] = samples
        report[tool] = stats
    # 历史帧查询不混入实时 Find 的分位数。对账同一静态夹具上的完整候选列表。
    frame = servers["go"].call("Snapshot", {"window": window})
    token = re.search(r"^snapshot_id=(\d+)", frame.text)
    if token:
        elapsed = []
        for i in range(count + 2):
            hit = servers["go"].call("Find", {**args, "snapshot_id": int(token[1])})
            if hit.is_error or hit.text.partition("\n")[2] != live:
                raise RuntimeError(f"快照索引与实时 Find 不同: {window}")
            if i >= 2:
                elapsed.append(hit.elapsed)
        report["indexed_find"] = {**summarize(elapsed), "samples_ms": elapsed}
    return report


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


def run_probe(probe, arguments, timeout=120):
    result = subprocess.run(
        [probe, *arguments], capture_output=True, text=True, encoding="utf-8", timeout=timeout)
    if result.returncode != 0:
        raise RuntimeError(f"probe {' '.join(arguments)} 失败：{result.stderr.strip()}")
    return result.stdout.strip()


def activate_fixture(fixture, window="A"):
    fixture.send(op="activate", window=window)
    target = fixture.hwnd(window)

    def focused():
        current = e2e._user32.GetForegroundWindow()
        return int(current or 0) == target

    if not e2e.wait_until(focused, 1):
        if target != fixture.hwnd(window) or not e2e.force_foreground(target):
            raise RuntimeError(f"无法把夹具窗口 {window} 切到前台")
    if not focused():
        raise RuntimeError(f"无法把夹具窗口 {window} 切到前台")


def parse_python_value(text):
    """FastMCP 可能把结构化返回值渲染成 JSON，也可能渲染成 Python repr（单引号）。"""
    try:
        return json.loads(text)
    except ValueError:
        return ast.literal_eval(text)


def python_display_list(server):
    """按 content 块收集 DisplayInventory：一块可能是数组，也可能是单个 dict。"""
    response = server.request("tools/call", {"name": "DisplayInventory", "arguments": {}})
    displays = []
    for item in response.get("content", []):
        if item.get("type") != "text":
            continue
        value = parse_python_value(item.get("text", ""))
        if isinstance(value, dict):
            displays.append(value)
        elif isinstance(value, list):
            displays.extend(value)
    return displays


def compare_displays(server, probe):
    python_displays = python_display_list(server)
    go_displays = json.loads(run_probe(probe, ["displays"]))
    py_primary = next((d for d in python_displays if d.get("primary")), None)
    go_primary = next((d for d in go_displays if d.get("primary")), None)
    return {
        "python_count": len(python_displays),
        "go_count": len(go_displays),
        "python_primary": py_primary,
        "go_primary": go_primary,
        "match": bool(
            py_primary and go_primary
            and py_primary.get("bounds") == go_primary.get("bounds")
            and py_primary.get("resolution") == go_primary.get("resolution")
            and py_primary.get("device") == go_primary.get("device")),
    }


def compare_clipboard(server, probe):
    original = None
    try:
        current = server.call("Clipboard", {"mode": "get"})
        if not current.is_error and current.text.startswith("Clipboard content:\n"):
            original = current.text[len("Clipboard content:\n"):]
    except Exception:
        pass
    marker = f"ab-clip-{int(time.time() * 1000)}"
    result = {"marker": marker}
    try:
        run_probe(probe, ["clipboard", "set", "--text", marker])
        py_text = e2e.tool_text(server.call("Clipboard", {"mode": "get"}))
        result["go_to_python"] = marker in py_text

        py_marker = marker + "-python"
        server.call("Clipboard", {"mode": "set", "text": py_marker})
        go_text = run_probe(probe, ["clipboard", "get"])
        result["python_to_go"] = go_text.strip() == py_marker
    finally:
        if original is not None:
            try:
                server.call("Clipboard", {"mode": "set", "text": original})
            except Exception:
                pass
    return result


def compare_waitfor(server, probe, fixture):
    activate_fixture(fixture, "A")
    py_result = server.call("WaitFor", {
        "condition": "active_window", "window_name": e2e.TITLE_A, "timeout": 3, "interval": 0.05,
    })
    go_text = run_probe(probe, [
        "waitfor", "--condition", "active_window", "--window-name", e2e.TITLE_A,
        "--timeout", "3", "--interval", "0.05",
    ])
    match = re.search(r"用时 ([\d.]+)s，轮询 (\d+) 次", go_text)
    return {
        "python_rpc_ms": round(py_result.elapsed, 1),
        "python_text": py_result.text[:120],
        "go_ms": round(float(match.group(1)) * 1000, 1) if match else None,
        "go_polls": int(match.group(2)) if match else None,
        "go_text": go_text,
    }


def run_go_smoke(probe, fixture):
    """MultiSelect / MultiEdit 的真实点击与输入（只看 Go 探针，不要求 Python 在场）。"""
    fixture.reset()
    activate_fixture(fixture, "A")
    result = {}
    mark = len(fixture.state()["clicks"])
    alpha = probe_find_rect(probe, e2e.TITLE_A, "Unique-Alpha")
    beta = probe_find_rect(probe, e2e.TITLE_A, "Unique-Beta")
    if not alpha or not beta:
        return {"error": "找不到 Unique-Alpha / Unique-Beta 的坐标"}
    run_probe(probe, ["multiselect", "--locs", f"{alpha[0]},{alpha[1]};{beta[0]},{beta[1]}"])
    time.sleep(0.5)
    result["multiselect_clicks"] = fixture.clicks_since(mark)
    result["multiselect_ok"] = sorted(result["multiselect_clicks"]) == ["alpha", "beta"]

    box = probe_find_rect(probe, e2e.TITLE_A, "TextBox-Alpha")
    if box:
        entries = json.dumps([[box[0], box[1], "multi-edit-smoke"]], ensure_ascii=False)
        run_probe(probe, ["multiedit", "--entries", entries])
        result["multiedit_ok"] = e2e.wait_until(
            lambda: fixture.state().get("text") == "multi-edit-smoke", 5)
        result["multiedit_text"] = fixture.state().get("text")
    return result


def shared_frames(server, count, frame):
    """完整文本逐行对账，采集、命中和差异输出分别计时。"""
    args = {"window": e2e.TITLE_C, "max_age_ms": 3000}
    fresh, hits, deltas = [], [], []
    for _ in range(count):
        result = server.call("Snapshot", args)
        head, _, body = result.text.partition("\n")
        if result.is_error or body.partition("\n")[2] != frame.text.split("\n", 2)[2]:
            raise RuntimeError("完整文本行、顺序或坐标发生变化")
        (hits if "cached age_ms=" in head else fresh).append(result.elapsed)
        seq = int(re.search(r"^snapshot_id=(\d+)", head)[1])
        delta = server.call("Snapshot", {**args, "since_id": seq})
        if delta.is_error or not delta.text.endswith(f"since={seq} unchanged"):
            raise RuntimeError(delta.text[:150])
        (deltas if "cached age_ms=" in delta.text.split("\n")[0] else fresh).append(delta.elapsed)
    return {"fresh_ms": summarize(fresh), "cached_full_ms": summarize(hits),
            "cached_delta_ms": summarize(deltas), "total_ms": round(sum(fresh+hits+deltas), 1)}


def recent_check(server, expected):
    """按不同查询逐个核对整棵树，独立记录未命中成本和含建树的总耗时。"""
    fresh, hits = [], []
    for query, (x, y) in expected.items():
        result = server.call("Find", {"window": e2e.TITLE_C, "max_age_ms": 3000,
                                      "query": query, "exact": True})
        header, _, body = result.text.partition("\n")
        if (result.is_error or not body.startswith("1 match(es)") or
                f'[0] "{query}" <button> at ({x},{y})' not in body):
            raise RuntimeError(f"UIA 查找不一致 {query} {result.text[:150]}")
        if header == "fresh UIA":
            fresh.append(result.elapsed)
        elif header.startswith("cached "):
            hits.append(result.elapsed)
        else:
            raise RuntimeError(header)
    return {"fresh_ms": summarize(fresh), "cached_ms": summarize(hits),
            "total_ms": round(sum(fresh) + sum(hits), 1)}


def any_check(server, expected):
    """逐个查一条实时样本，分别统计原生复核与回退，禁止把结果缓存计入。"""
    fast, fallback = [], []
    for query, (x, y) in expected.items():
        result = server.call("Find", {"window": e2e.TITLE_C, "any_match": True,
                                      "query": query, "exact": True})
        if result.is_error or not result.text.endswith(f'"{query}" <button> at ({x},{y})'):
            raise RuntimeError(f"实时样本不一致 {query} {result.text[:150]}")
        if result.text.startswith("One sample (native+UIA,"):
            fast.append(result.elapsed)
        elif result.text.startswith("One sample (UIA,"):
            fallback.append(result.elapsed)
        else:
            raise RuntimeError(result.text)
    return {"verified_ms": summarize(fast), "fallback_ms": summarize(fallback),
            "total_ms": round(sum(fast) + sum(fallback), 1)}


def form_check(server, window, count, expected_count):
    """将表单行与静态 UIA 夹具的业务控件对照，排除系统标题栏按钮。"""
    args = {"window": window}
    pattern = r'(?:button|edit) "(?:Stress-\d+|Unique-Alpha|Unique-Beta|Duplicate|TextBox-Alpha)" rect=\(-?\d+,-?\d+,\d+,\d+\)(?: disabled)?'
    frame = server.call("Snapshot", args)
    expected = sorted(re.findall(pattern, frame.text))
    if frame.is_error or "truncated=" in frame.text or len(expected) != expected_count:
        raise RuntimeError(f"表单基准不完整 {len(expected)}/{expected_count}")
    samples = []
    routes = {}
    for _ in range(count):
        result = server.call("Snapshot", {**args, "form_controls": True})
        if result.is_error or sorted(re.findall(pattern, result.text)) != expected:
            raise RuntimeError(f"表单与 UIA 不一致 {result.text[:200]}")
        route = result.text.partition("(")[2].partition(",")[0]
        routes[route] = routes.get(route, 0) + 1
        samples.append(result.elapsed)
    return {"verified": len(expected), "routes": routes, "live_ms": summarize(samples), "samples_ms": samples}


def inventory_check(server, count, stress):
    """窗口 C 首次采集放在 UIA 之前。分别核对矩形、名称及枚举顺序。"""
    args = {"window": e2e.TITLE_C}
    pattern = r'button "(Stress-\d+)" rect=\((-?\d+),(-?\d+),(\d+),(\d+)\)'
    samples = []
    rows = None
    for _ in range(count + 1):
        result = server.call("Snapshot", {**args, "native_buttons": True})
        current = re.findall(pattern, result.text)
        if (result.is_error or len(current) != stress or len(result.text.splitlines()) != stress + 1
                or not result.text.startswith("Native buttons only") or "snapshot_id=" in result.text):
            raise RuntimeError(f"原生清单不完整 {result.text[:160]}")
        if rows is not None and rows != current:
            raise RuntimeError("静态窗口原生清单不稳定")
        rows = current
        samples.append(result.elapsed)
    frame = server.call("Snapshot", args)
    expected = re.findall(pattern, frame.text)
    if frame.is_error or "truncated=" in frame.text or sorted(expected) != sorted(rows):
        raise RuntimeError("原生按钮名称或矩形与 UIA 不一致")
    return {"verified": len(expected), "same_order": rows == expected, "first_ms": round(samples[0], 2),
            "live_ms": summarize(samples[1:]), "samples_ms": samples}


def button_check(server, count, stress):
    """与 UIA 快照逐一对照原生按钮的中心点；独立记录只读标题查询耗时。"""
    args = {"window": e2e.TITLE_C}
    frame = server.call("Snapshot", args)
    expected = {}
    for name, x, y, w, h in re.findall(
            r'button "(Stress-\d+)" rect=\((-?\d+),(-?\d+),(\d+),(\d+)\)', frame.text):
        expected[name] = (int(x) + int(w)//2, int(y) + int(h)//2)
    if frame.is_error or len(expected) != stress or "truncated=" in frame.text:
        raise RuntimeError(f"UIA 样本不完整 {len(expected)}/{stress}")

    def check(query):
        result = server.call("Find", {**args, "native_buttons": True, "query": query, "exact": True})
        x, y = expected[query]
        if result.is_error or not result.text.endswith(f'"{query}" at ({x},{y})') or not result.text.startswith("1 "):
            raise RuntimeError(f"标题或坐标不一致 {query} {result.text[:120]}")
        return result.elapsed

    for key in expected:
        check(key)
    timings = [check("Stress-000") for _ in range(count)]
    seq = int(re.search(r"^snapshot_id=(\d+)", frame.text)[1])
    delta = server.call("Snapshot", {**args, "since_id": seq})
    if delta.is_error or "unchanged" not in delta.text:
        raise RuntimeError("静态快照差异不为空")
    return {"verified": len(expected), "find_ms": summarize(timings), "samples_ms": timings,
            "recent_uia": recent_check(server, expected),
            "any_live": any_check(server, expected),
            "shared_snapshot": shared_frames(server, count, frame),
            "full_chars": len(frame.text), "delta_chars": len(delta.text)}


def scrape_check(server, count):
    args = {"window": e2e.WEB_TITLE, "use_dom": True, "max_chars": 30000}
    elapsed = []
    for turn in range(count + 2):
        result = server.call("Scrape", args)
        if result.is_error or not all(f"Row {i} synthetic text alpha beta" in result.text
                                      for i in range(e2e.DENSE_CONTROLS)):
            reason = result.text[:120] if result.is_error else f"chars={len(result.text)} rows={result.text.count('synthetic text alpha beta')}"
            raise RuntimeError(f"Chrome 正文缺失或截断 {reason}")
        if turn >= 2:
            elapsed.append(result.elapsed)
    short = server.call("Scrape", {**args, "max_chars": 100})
    if short.is_error or "Web-299" in short.text or len(short.text.partition("\n")[2]) > 101:
        raise RuntimeError("正文长度上限失效")
    return {"verified_rows": e2e.DENSE_CONTROLS, "elapsed_ms": summarize(elapsed), "samples_ms": elapsed}


def chrome_pair(servers, fixture, workdir, count):
    web = e2e.WebFixture(workdir)
    if not web.available or e2e.windows_titled(e2e.WEB_TITLE):
        raise RuntimeError("Chrome 不可用或已有同名夹具")
    try:
        web.start()
        scrape = None
        if "Scrape" in servers["go"].tools:
            windows = e2e.windows_titled(e2e.WEB_TITLE)
            if len(windows) != 1 or not e2e.force_foreground(windows[0]):
                raise RuntimeError("无法确认 Chrome 夹具前台")
            # 隔离新配置偶尔只暴露浏览器外框。采集一次夹具窗口再等待网页进入树。
            # 只取内存图，不落盘、不发送给模型，不计入后续热身和正文计时。
            warm = servers["go"].call("Screenshot", {"window": e2e.WEB_TITLE})
            if warm.is_error or not warm.images:
                raise RuntimeError("Chrome 夹具窗口截图预热失败")
            del warm
            if not e2e.wait_until(lambda: "Web-Unique" in servers["go"].call("Snapshot", {"window": e2e.WEB_TITLE}).text, 5):
                raise RuntimeError("Chrome 测试页未就绪")
            scrape = scrape_check(servers["go"], count)
        if not e2e.expose_web_content(servers["python"], fixture):
            raise RuntimeError("Chrome 网页未进入 UIA 树")
        # P1 基线仅用于原生窗口，其 400 节点预算无法覆盖网页夹具。
        report = paired({k: servers[k] for k in ("python", "go")}, e2e.WEB_TITLE, "Web-Unique", count)
        if scrape:
            report["scrape"] = scrape
        return report
    finally:
        web.stop()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--buttons", action="store_true", help="检查全部按钮坐标，单列原生标题查询与增量快照")
    parser.add_argument("--baseline", help="同时测另一份 Go MCP 可执行文件")
    parser.add_argument("--chrome", action="store_true", help="额外测隔离配置的 Chrome 本地夹具")
    parser.add_argument("--extras", action="store_true", help="额外测试剪贴板及夹具输入")
    parser.add_argument("--count", type=int, default=20, help="每项测量次数")
    parser.add_argument("--stress", type=int, default=300, help="窗口 C 的按钮数")
    parser.add_argument("--wheel", default=os.path.join(
        REPO, "docs", "mcp-desktop", "windows_mcp-0.8.9+p5-py3-none-any.whl"))
    parser.add_argument("--probe", default=os.path.join(HERE, "desktop-probe.exe"))
    args = parser.parse_args()

    if not os.path.exists(args.probe):
        raise SystemExit(f"找不到探针：{args.probe}（先 go build -o desktop-probe.exe .）")

    if args.count < 1 or not 1 <= args.stress <= 390:
        parser.error("count 必须为正，stress 取 1..390（兼容 P1 版 400 节点预算）")
    root = os.path.join(tempfile.gettempdir(), "desktop-probe")
    os.makedirs(root, exist_ok=True)
    workdir = tempfile.mkdtemp(prefix="ab-", dir=root)
    print(f"[ab] workdir: {workdir}")
    fixture = e2e.Fixture(workdir)
    servers = {key: e2e.Server(args.wheel, workdir) for key in ("python", "go")}
    servers["go"].command = [os.path.abspath(args.probe), "mcp"]
    if args.baseline:
        servers["baseline"] = e2e.Server(args.wheel, workdir)
        servers["baseline"].command = [os.path.abspath(args.baseline), "mcp"]
    report = {"count": args.count, "stress": args.stress, "workdir": workdir, "timer": "stdio MCP round trip"}
    try:
        fixture.start()
        for server in servers.values():
            server.initialize()
        report["window_A"] = paired(servers, e2e.TITLE_A, "Unique-Alpha", args.count)
        if args.buttons:
            report["form_A"] = form_check(servers["go"], e2e.TITLE_A, max(20, args.count), 6)
        fixture.stress(args.stress)
        time.sleep(0.5)
        if args.buttons:
            report["native_inventory"] = inventory_check(servers["go"], max(20, args.count), args.stress)
        report["window_C"] = paired(servers, e2e.TITLE_C, "Stress-000", args.count)
        if args.buttons:
            report["native_buttons"] = button_check(servers["go"], args.count, args.stress)
            report["form_C"] = form_check(servers["go"], e2e.TITLE_C, args.count, args.stress)
        with open(os.path.join(workdir, "native.json"), "x", encoding="utf-8") as output:
            json.dump(report, output, ensure_ascii=False, indent=2)
        if args.chrome or args.extras:
            fixture.stress(0)
        if args.chrome:
            report["chrome"] = chrome_pair(servers, fixture, workdir, args.count)
        if args.extras:
            server = servers["python"]
            report["extras"] = {
                "displays": compare_displays(server, args.probe),
                "clipboard": compare_clipboard(server, args.probe),
                "waitfor": compare_waitfor(server, args.probe, fixture),
                "smoke": run_go_smoke(args.probe, fixture),
            }
        with open(os.path.join(workdir, "report.json"), "x", encoding="utf-8") as output:
            json.dump(report, output, ensure_ascii=False, indent=2)
        print(json.dumps(report, ensure_ascii=False, indent=2))
    finally:
        try:
            fixture.send(op="close")
        except Exception:
            pass
        fixture.stop()
        for server in servers.values():
            proc = server.proc
            server.stop()
            if proc and proc.stdout:
                proc.stdout.close()


if __name__ == "__main__":
    main()
