"""合成 WinForms 只读观察基准。--tokens 可选用测试机的 tiktoken，不影响探针编译及运行。
比较完整 UIA 与 Observe 的字符、token、引用一致性和分页总量，不保存窗口内容。
"""
import argparse
import json
from pathlib import Path
import re
import tempfile
import time

from ab_e2e import e2e, summarize


def checked(server, tool, args):
    result = server.call(tool, args)
    if result.is_error or "truncated=" in result.text:
        raise RuntimeError(f"{tool} 失败或截断")
    return result


def measure(server, window, names, encoder, rounds):
    args = {"window": window}
    timings = {"snapshot": [], "observe": [], "cached": [], "adaptive": [], "target": []}
    lengths = {}
    references = None
    for turn in range(rounds):
        preview = checked(server, "Observe", {**args, "intent": "adaptive", "budget": 32000})
        if len(names) > 32:
            captions = re.findall(r'(?m)^- candidate "([^"]+)"', preview.text)
            if sorted(captions) != sorted(names):
                raise RuntimeError("候选标题不完整或预览错误签发引用")
        target = checked(server, "Observe", {**args, "intent": "adaptive", "query": names[0]})
        if not re.search(r'(?m)^e\d+ button "' + re.escape(names[0]) + '"$', target.text):
            raise RuntimeError("实时目标未获 UIA 确认")
        for key, result in (("adaptive", preview), ("target", target)):
            timings[key].append(result.elapsed)
            lengths[key] = {"chars": len(result.text)}
            if encoder:
                lengths[key]["tokens"] = len(encoder.encode_ordinary(result.text))
    for turn in range(rounds):
        full = checked(server, "Snapshot", args)
        live = checked(server, "Observe", {**args, "budget": 32000})
        checked(server, "Observe", {**args, "budget": 32000, "max_age_ms": 3000})
        hit = checked(server, "Observe", {**args, "budget": 32000, "max_age_ms": 3000})
        if "cached age_ms=" not in hit.text.splitlines()[0]:
            raise RuntimeError("未命中缓存，不能计入缓存样本")
        for key, result in (("snapshot", full), ("observe", live), ("cached", hit)):
            timings[key].append(result.elapsed)
            lengths[key] = {"chars": len(result.text)}
            if encoder:
                lengths[key]["tokens"] = len(encoder.encode_ordinary(result.text))
            if key == "snapshot":
                continue
            pairs = re.findall(r'(?m)^(e\d+) \w+ "([^"]+)"', result.text)
            current = [(k, v) for k, v in pairs if v in names]
            if sorted(v for _, v in current) != sorted(names) or len(set(k for k, _ in current)) != len(names):
                raise RuntimeError("引用数量或名称不匹配")
            if references is not None and references != current:
                raise RuntimeError("静态控件引用不稳定")
            references = current
    page_args = {**args, "budget": 1024}
    pages = 0
    rows = []
    while True:
        result = checked(server, "Observe", page_args)
        pages += 1
        if len(result.text) > 1024 or pages > 100:
            raise RuntimeError("分页预算异常")
        header, *body = result.text.splitlines()
        rows.extend(body)
        cursor = re.search(r" next=(\w+)$", header)
        if not cursor:
            break
        page_args = {"budget": 1024, "cursor": cursor[1]}
    if rows != live.text.splitlines()[1:]:
        raise RuntimeError("分页有重复、缺失或引用变化")
    return {"ms": {k: summarize(v) for k, v in timings.items()}, "lengths": lengths,
            "stable_targets": len(references), "pages_1024": pages}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--probe", required=True)
    parser.add_argument("--tokens", action="store_true")
    args = parser.parse_args()
    encoder = None
    if args.tokens:
        import tiktoken
        encoder = tiktoken.get_encoding("o200k_base")
    work = tempfile.mkdtemp(prefix="observe-")
    server = e2e.Server(args.probe, work)
    server.command = [str(Path(args.probe).resolve()), "mcp"]
    fixture = e2e.Fixture(work)
    report = {"encoder": encoder.name if encoder else None}
    try:
        fixture.start()
        server.initialize()
        report["A"] = measure(server, e2e.TITLE_A,
                              ["Unique-Alpha", "Unique-Beta", "TextBox-Alpha"] + ["Duplicate"] * 3, encoder, 10)
        fixture.stress(300)
        time.sleep(0.4)
        report["C"] = measure(server, e2e.TITLE_C, [f"Stress-{i:03d}" for i in range(300)], encoder, 5)
    finally:
        server.stop()
        fixture.stop()
    path = Path(work) / "report.json"
    path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(path, report)
