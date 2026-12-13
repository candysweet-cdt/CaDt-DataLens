"""用 300 按钮夹具逐次改名。按 MCP 往返计时，事件等待不计入，分开报告重建与局部刷新。
运行 python -B bench_refresh.py --probe <exe>，每轮末尾与新鲜完整快照逐行对照。
"""

import argparse
import json
from pathlib import Path
import re
import tempfile
import time

import test_contract as contract
from ab_e2e import e2e, summarize


def measure(case, rounds):
    opts = {"window": e2e.TITLE_C, "max_age_ms": 3000}
    case.fixture.stress(300)
    time.sleep(0.4)
    samples = {"initial": [], "partial": [], "rebuild": [], "live": [],
               "batch8": [], "batch_rebuild": [], "subtree": [], "subtree_rebuild": []}
    old = "Stress-010"
    for turn in range(rounds):
        snap = case.call("Snapshot", **opts)
        case.assertNotIn("cached age_ms=", snap.text)
        samples["initial"].append(snap.elapsed)
        for step in range(6):
            key = 100 + 6 * turn + step
            name = f"Refresh-{key}"
            seq = int(re.search(r"^snapshot_id=(\d+)", snap.text)[1])
            case.fixture.send(op="rename_dense", text=name, value=key)
            case.assertTrue(e2e.wait_until(lambda: case.fixture.state()["counter"] == key, 1))
            time.sleep(0.06)
            snap = case.call("Snapshot", since_id=seq, **opts)
            case.assertIn("removed=1 added=1", snap.text)
            case.assertIn(f'button "{old}"', snap.text)
            case.assertIn(f'button "{name}"', snap.text)
            route = "partial" if "refreshed=button" in snap.text.splitlines()[0] else "rebuild"
            samples[route].append(snap.elapsed)
            old = name
        key = 10000 + turn
        case.change("rename_batch", key, count=8)
        cached = case.call("Snapshot", **opts)
        case.assertEqual(cached.text.count(f"Batch-{key}-"), 8)
        route = "batch8" if "refreshed=controls(8)" in cached.text.splitlines()[0] else "batch_rebuild"
        samples[route].append(cached.elapsed)
        cached = case.call("Snapshot", **opts)
        case.assertIn("cached age_ms=", cached.text)
        live = case.call("Snapshot", window=e2e.TITLE_C)
        case.assertEqual(cached.text.splitlines()[2:], live.text.splitlines()[2:])
        samples["live"].append(live.elapsed)
    case.fixture.stress(0)
    time.sleep(0.2)
    for _ in range(rounds):
        for op, value in (("hide_nested", 71), ("show_nested", 72)):
            case.call("Snapshot", max_age_ms=3000)
            case.change(op, value)
            result = case.call("Snapshot", max_age_ms=3000)
            route = "subtree" if "refreshed=subtree" in result.text.splitlines()[0] else "subtree_rebuild"
            samples[route].append(result.elapsed)
            case.assertEqual("Unique-Alpha" in result.text, value == 72)
            case.assertEqual(result.text.splitlines()[2:], case.call("Snapshot").text.splitlines()[2:])
    return {"ms": {k: summarize(v) for k, v in samples.items()}, "samples": samples,
            "buttons": 300, "rounds": rounds, "event_settle_ms": 60}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--probe", required=True)
    parser.add_argument("--rounds", type=int, default=5)
    args = parser.parse_args()
    if args.rounds < 1:
        parser.error("rounds 必须为正数")
    contract.probe = args.probe
    case = contract.Contract("test_button_refresh")
    try:
        case.setUp()
        report = measure(case, args.rounds)
    finally:
        case.doCleanups()
    path = Path(tempfile.mkdtemp(prefix="refresh-", dir=Path(tempfile.gettempdir()) / "desktop-probe")) / "report.json"
    path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(path, report["ms"])
