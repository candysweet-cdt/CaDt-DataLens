"""Go MCP 夹具回归。临时 WinForms 夹具内嵌两层容器，默认不注入键鼠，不读取剪贴板。
用法 python -B test_contract.py --probe <探针路径>。
"""

import argparse
import json
from pathlib import Path
import re
import struct
import threading
import time
import tempfile
import unittest

from ab_e2e import activate_fixture, e2e, HERE

probe = str(Path(HERE) / "desktop-probe.exe")
inputs = False


class Contract(unittest.TestCase):
    def setUp(self):
        root = Path(tempfile.gettempdir()) / "desktop-probe"
        root.mkdir(exist_ok=True)
        work = tempfile.TemporaryDirectory(dir=root)
        self.addCleanup(work.cleanup)
        # 在临时副本中构造「不匹配的父容器 → 目标」，保留原有 A/B 基准夹具。
        original = e2e.FIXTURE_PS1
        source = Path(original).read_text(encoding="utf-8-sig")
        anchor = "[void](New-Button $script:formA 'Unique-Alpha' 15 50 'alpha' 'A')"
        self.assertIn(anchor, source)
        nested = """
$outer = New-Object System.Windows.Forms.Panel
$outer.Location = New-Object System.Drawing.Point(15,50)
$outer.Size = New-Object System.Drawing.Size(160,40)
$outer.AccessibleName = 'Outer'
$inner = New-Object System.Windows.Forms.GroupBox
$inner.Text = 'Inner'
$inner.Dock = 'Fill'
$outer.Controls.Add($inner)
$script:formA.Controls.Add($outer)
$script:alpha = New-Button $inner 'Unique-Alpha' 0 0 'alpha' 'A'
"""
        source = source.replace("switch ($command.op) {", """switch ($command.op) {
        'move_form' {
            $script:formA.Location = New-Object System.Drawing.Point(55,70)
            $script:counter = 91; Save-State
        }
        'disable_alpha' { $script:alpha.Enabled = $false; $script:counter = 94; Save-State }
        'enable_alpha' { $script:alpha.Enabled = $true; Save-State }
        'recreate_alpha' {
            $container = $script:alpha.Parent
            $script:alpha.Dispose()
            $script:alpha = New-Button $container 'Unique-Alpha' 0 0 'alpha' 'A'
            $script:counter = 93; Save-State
        }
        'add_tree' {
            $script:formA.ClientSize = New-Object System.Drawing.Size(530,340)
            $tree = New-Object System.Windows.Forms.TreeView
            $tree.Location = New-Object System.Drawing.Point(15,195)
            $node = $tree.Nodes.Add("Branch")
            [void]$node.Nodes.Add("Leaf")
            $script:formA.Controls.Add($tree)
            $script:counter = 92; Save-State
        }
        'rename_batch' {
            for ($i=0;$i -lt [int]$command.count;$i++) {
                $script:formC.Controls[$i].Text = "Batch-$($command.value)-$i"
            }
            $script:counter = [int]$command.value
            Save-State
        }
        'hide_nested' { $script:alpha.Hide(); $script:counter = 71; Save-State }
        'show_nested' { $script:alpha.Show(); $script:counter = 72; Save-State }
        'change_form' {
            $script:check.CheckState = 'Indeterminate'
            $script:radio.Checked = $false
            $script:box.Enabled = $false
            $script:counter = 73; Save-State
        }
        'rename_dense' {
            $script:formC.Controls[10].Text = [string]$command.text
            $script:counter = [int]$command.value
            Save-State
        }
        'add_choices' {
            $script:formA.ClientSize = New-Object System.Drawing.Size(530,280)
            $script:check = New-Object System.Windows.Forms.CheckBox
            $script:check.Text = 'Choice-Check'
            $script:check.Checked = $true
            $script:check.Location = New-Object System.Drawing.Point(10,200)
            $script:radio = New-Object System.Windows.Forms.RadioButton
            $script:radio.Text = 'Choice-Radio'
            $script:radio.Checked = $true
            $script:radio.Location = New-Object System.Drawing.Point(160,200)
            $script:pass = New-Object System.Windows.Forms.TextBox
            $script:pass.UseSystemPasswordChar = $true
            $script:pass.Text = 'fixture-private-value'
            $script:pass.AccessibleName = 'fixture-private-name'
            $script:pass.Location = New-Object System.Drawing.Point(310,200)
            $script:formA.Controls.AddRange(@($script:check,$script:radio,$script:pass))
            Set-Counter 51; Save-State
        }
        'change_choices' {
            $script:check.CheckState = 'Indeterminate'
            $script:radio.Checked = $false
            Set-Counter 52; Save-State
        }
        'force_tree' {
            $list = New-Object System.Windows.Forms.ListBox
            $list.Location = New-Object System.Drawing.Point(10,230)
            $script:formA.Controls.Add($list)
            Set-Counter 53; Save-State
        }
        'rename_accessible' { $script:alpha.AccessibleName = 'Accessible-Alpha'; Set-Counter 41; Save-State }
        'hide_alpha' { $script:alpha.Hide(); Set-Counter 42; Save-State }""")
        tmp = Path(work.name) / "nested.ps1"
        tmp.write_text(source.replace(anchor, nested), encoding="utf-8-sig")
        self.fixture = e2e.Fixture(work.name)
        self.addCleanup(self.fixture.stop)
        try:
            e2e.FIXTURE_PS1 = str(tmp)
            self.fixture.start()
        finally:
            e2e.FIXTURE_PS1 = original
        self.server = e2e.Server(probe, work.name)
        self.server.command = [str(Path(probe).resolve()), "mcp"]
        self.addCleanup(self.stop_server)
        self.server.initialize()

    def stop_server(self):
        proc = self.server.proc
        self.server.stop()
        if proc and proc.stdout:
            proc.stdout.close()

    def call(self, name, **kwargs):
        result = self.server.call(name, {"window": "^" + e2e.TITLE_A + "$", **kwargs})
        self.assertFalse(result.is_error, result.text)
        return result

    def observe_refs(self, **kwargs):
        result = self.call("Observe", **kwargs)
        self.assertNotIn("fixture-private", result.text)
        return {name: key for key, name in re.findall(r'(?m)^ *(e[0-9a-f]+) \w+ "([^"]+)"', result.text)}

    def test_observe(self):
        self.change("add_choices", 51)
        observed = self.call("Observe", intent="form", budget=256)
        rows = []
        while True:
            self.assertLessEqual(len(observed.text), 256)
            self.assertNotIn("fixture-private", observed.text)
            header, *body = observed.text.splitlines()
            rows.extend(body)
            cursor = re.search(r' next=(\w+)$', header)
            if not cursor:
                break
            observed = self.server.call("Observe", {"cursor": cursor[1], "budget": 256})
            self.assertFalse(observed.is_error, observed.text)
            self.assertTrue(self.server.call("Observe", {"cursor": cursor[1]}).is_error)
        self.assertIn("- edit protected", rows)
        duplicates = [r.split()[0] for r in rows if '"Duplicate"' in r]
        self.assertEqual(len(set(duplicates)), 3)
        refs = self.observe_refs(intent="form")
        self.assertIn("TextBox-Alpha", refs)
        self.assertEqual(self.observe_refs(query="unique-alpha")["Unique-Alpha"], refs["Unique-Alpha"])
        self.assertIn("foreground=", self.call("Observe", intent="status").text)
        self.assertIn("native captions only", self.call("Observe", intent="buttons").text)

    def test_persistent(self):
        if not inputs:
            self.skipTest("显式 --inputs 才操作夹具")
        activate_fixture(self.fixture)
        key = self.observe_refs()["Unique-Alpha"]
        self.change("move_form", 91)
        self.call("Verify", ref=key, condition="enabled")
        self.assertEqual(self.observe_refs()["Unique-Alpha"], key)
        self.call("Act", ref=key, action="invoke", verify={"condition": "text_exists", "text": "clicked 92 time"})
        self.change("rename_accessible", 41)
        result = self.server.call("Act", {"window": e2e.TITLE_A, "ref": key, "action": "invoke"})
        self.assertTrue(result.is_error)
        self.assertEqual(self.fixture.clicks_since(0), ["alpha"])

    def test_relocate(self):
        refs = self.observe_refs()
        self.assertTrue(self.server.call("Observe", {"window": e2e.TITLE_A, "relocate": refs["Duplicate"]}).is_error)
        self.change("recreate_alpha", 93)
        old = refs["Unique-Alpha"]
        candidate = self.observe_refs(relocate=old)["Unique-Alpha"]
        self.assertNotEqual(old, candidate)
        activate_fixture(self.fixture)
        self.call("Verify", ref=candidate, condition="enabled")
        self.assertTrue(self.server.call("Verify", {"window": e2e.TITLE_A, "ref": old, "condition": "enabled"}).is_error)
        self.assertEqual([], self.fixture.state()["clicks"])

    def test_recovery(self):
        if not inputs:
            self.skipTest("显式 --inputs 才操作夹具")
        activate_fixture(self.fixture)
        ref = self.observe_refs()["Unique-Alpha"]
        self.change("disable_alpha", 94)
        timer = threading.Timer(.17, lambda: self.fixture.send(op="enable_alpha"))
        timer.start()
        try:
            done = self.call("Act", action="invoke", ref=ref,
                             verify={"condition": "text_exists", "text": "clicked 95 time"})
            self.assertIn(json.loads(done.text)[0]["recovery_attempts"], (1, 2))
        finally:
            timer.join()
        for query, code, attempts in (("Duplicate", "ambiguous", 0), ("Missing", "not_ready", 2)):
            res = self.server.call("Act", {"window": e2e.TITLE_A, "query": query, "action": "invoke"})
            self.assertTrue(res.is_error)
            fail = json.loads(res.text)[0]
            self.assertEqual((fail["error"], fail["recovery_attempts"], fail["action_sent"]), (code, attempts, False))
        self.assertEqual(self.fixture.clicks_since(0), ["alpha"])

    def test_adapter(self):
        activate_fixture(self.fixture)
        caps = json.loads(self.call("AppRead").text)
        self.assertEqual(caps["adapter"], "generic")
        self.assertEqual(caps["operations"], ["controls"])
        self.assertIn("Unique-Alpha", self.call("AppRead", operation="controls").text)
        for extra in ({"operation": "range", "range": "A1"}, {"operation": "controls", "url": "x"}, {"operation":"page"}):
            self.assertTrue(self.server.call("AppRead", {"window": e2e.TITLE_A, **extra}).is_error)

    def test_actions(self):
        if not inputs:
            self.skipTest("显式 --inputs 才操作夹具")
        self.change("add_choices", 51)
        self.change("change_choices", 52)
        activate_fixture(self.fixture)
        refs = self.observe_refs(intent="form")
        radio = refs["Choice-Radio"]
        edit = refs["TextBox-Alpha"]
        invalid = self.server.call("Batch", {"window": e2e.TITLE_A, "actions": [
            {"action": "invoke", "ref": refs["Unique-Alpha"]}, {"action": "select", "ref": "expired"}]})
        self.assertTrue(invalid.is_error)
        self.assertEqual(self.fixture.state()["clicks"], [])
        actions = [{"action": "set_value", "ref": edit, "text": "多步验证"},
                   {"action": "verify", "ref": edit, "condition": "value_equals", "text": "多步验证"},
                   {"action": "select", "ref": radio}]
        result = self.call("Batch", actions=actions)
        self.assertEqual([x["state"] for x in json.loads(result.text)], ["verified"]*3)
        self.assertNotIn("多步验证", result.text)
        self.call("Verify", ref=radio, condition="selected")
        mismatch = self.server.call("Verify", {"window": e2e.TITLE_A, "ref": edit, "condition": "value_equals", "text": "wrong"})
        self.assertTrue(mismatch.is_error)
        self.assertNotIn("多步验证", mismatch.text)
        self.assertTrue(self.server.call("Act", {"window": e2e.TITLE_A, "query": "fixture-private-name",
                                                "action": "set_value", "text": "denied"}).is_error)

    def test_check(self):
        if not inputs:
            self.skipTest("显式 --inputs 才操作夹具")
        self.change("add_choices", 51)
        activate_fixture(self.fixture)
        key = self.observe_refs()["Choice-Check"]
        for op in ("uncheck", "uncheck", "check"):
            r = self.call("Act", action=op, ref=key)
            self.assertEqual(json.loads(r.text)[0]["state"], "verified")
        self.call("Verify", condition="checked", ref=key)

    def test_tree(self):
        if not inputs:
            self.skipTest("显式 --inputs 才操作夹具")
        self.change("add_tree", 92)
        activate_fixture(self.fixture)
        tree = self.call("Observe", intent="detail").text
        items = re.findall(r'(?m)^ *(e[0-9a-f]+) treeitem ', tree)
        self.assertEqual(len(items), 1, tree)
        key = items[0]
        self.call("Act", action="expand", ref=key)
        self.call("Verify", condition="expanded", ref=key)
        self.call("Act", action="collapse", ref=key)
        self.call("Verify", condition="collapsed", ref=key)

    def test_adaptive(self):
        self.fixture.stress(300)
        time.sleep(0.4)
        opts = {"window": e2e.TITLE_C, "intent": "adaptive"}
        preview = self.call("Observe", **opts, budget=32000)
        self.assertEqual(preview.text.count("- candidate "), 300)
        self.assertNotRegex(preview.text, r"(?m)^e\d+ ")
        key = self.observe_refs(**opts, query="Stress-010")["Stress-010"]
        self.assertTrue(e2e.force_foreground(self.fixture.hwnd("C")))
        self.call("Verify", window=e2e.TITLE_C, ref=key, condition="enabled")
        self.fixture.send(op="rename_dense", text="Renamed-010", value=61)
        self.assertTrue(e2e.wait_until(lambda: self.fixture.state()["counter"] == 61, 1))
        old = self.server.call("Verify", {"window": e2e.TITLE_C, "ref": key, "condition": "enabled"})
        self.assertTrue(old.is_error)
        self.assertNotEqual(key, self.observe_refs(**opts, query="Renamed-010")["Renamed-010"])

    def test_visual_delta(self):
        activate_fixture(self.fixture)
        first = self.call("Screenshot", changes_only=True)
        self.assertEqual(len(first.images), 1)
        self.assertFalse(self.call("Screenshot", changes_only=True).images)
        self.fixture.send(op="setcounter", value=9)
        self.assertTrue(e2e.wait_until(lambda: self.fixture.state()["counter"] == 9, 2))
        time.sleep(0.08)
        patch = self.call("Screenshot", changes_only=True)
        self.assertEqual(len(patch.images), 1)
        self.assertLess(len(patch.images[0]), len(first.images[0]))

    def test_feedback(self):
        if not inputs:
            self.skipTest("显式 --inputs 才操作夹具")
        self.change("add_choices", 51)
        activate_fixture(self.fixture)
        key = self.observe_refs()["Choice-Check"]
        wait = {"condition": "element_enabled", "text": "Unique-Alpha", "timeout": 1}
        step = {"action": "uncheck", "ref": key, "when": "checked", "wait_for": wait}
        result = self.call("Batch", actions=[step, step], after="changes")
        self.assertIn("changes", json.loads(result.text)["observation"])
        self.assertIn('"state":"skipped"', result.text)
        self.assertIn('"state":"verified"', result.text)
        self.assertIn("Choice-Check", result.text)
        self.assertNotIn("fixture-private", result.text)
        context = self.call("Observe", intent="context")
        self.assertIn("last=uncheck", context.text)
        self.assertIn(key, context.text)
        gated = {"action": "invoke", "query": "Unique-Alpha", "guard_ref": key, "when": "checked"}
        self.assertIn("skipped", self.call("Act", **gated).text)
        self.assertIn("Choice-Check", self.call("Act", ref=key, action="check", after="form").text)
        bad = {"window": e2e.TITLE_A, "action": "invoke", "query": "Unique-Alpha"}
        for extra in ({"wait_for": {**wait, "text": "notpresent", "timeout": 0.2}}, {"after": "bad"}):
            self.assertTrue(self.server.call("Act", {**bad, **extra}).is_error)
        self.assertEqual([], self.fixture.state()["clicks"])
        self.call("Act", **gated)
        self.assertTrue(e2e.wait_until(lambda: self.fixture.clicks_since(0) == ["alpha"], 2))

    def test_batch(self):
        if not inputs:
            self.skipTest("显式 --inputs 才操作夹具")
        activate_fixture(self.fixture)
        frame = self.call("Snapshot")
        seq = int(re.search(r"snapshot_id=(\d+)", frame.text)[1])
        first = {"action": "invoke", "query": "Unique-Alpha",
                 "verify": {"condition": "text_exists", "text": "clicked 1 time"}}
        second = {"action": "set_value", "query": "TextBox-Alpha", "text": "批量输入"}
        result = self.call("Batch", actions=[first, second])
        self.assertEqual([item["state"] for item in json.loads(result.text)], ["verified", "verified"])
        self.assertTrue(e2e.wait_until(lambda: self.fixture.state()["text"] == "批量输入", 3))
        delta = self.call("Snapshot", since_id=seq)
        self.assertIn("since=", delta.text)
        self.assertIn("clicked 1 time", delta.text)
        step = {"action": "invoke", "query": "Unique-Beta"}
        fail = {**step, "verify": {"condition": "text_exists", "text": "not-in-this-window", "timeout": 0.4}}
        result = self.server.call("Batch", {"window": e2e.TITLE_A, "actions": [step, fail, step]})
        self.assertTrue(result.is_error, result.text)
        self.assertEqual([i["state"] for i in json.loads(result.text)], ["accepted", "sent_unverified"], result.text)
        self.assertTrue(json.loads(result.text)[1]["action_sent"])
        self.assertEqual(json.loads(result.text)[1]["recovery_attempts"], 0)
        self.assertEqual(self.fixture.clicks_since(0), ["alpha", "beta", "beta"])
        result = self.server.call("Batch", {"window": e2e.TITLE_A, "actions": [step, {"action": "invalid"}]})
        self.assertTrue(result.is_error)
        self.assertEqual(self.fixture.clicks_since(0), ["alpha", "beta", "beta"])
        hit = self.call("Find", query="Unique-Beta", action="invoke",
                        verify={"condition": "text_exists", "text": "clicked 4 time"})
        self.assertIn("verified=true", hit.text)

    def test_any(self):
        for query in ("Unique-Alpha", "Duplicate", "TextBox-Alpha"):
            full = self.call("Find", query=query, exact=True)
            sample = self.call("Find", query=query, exact=True, any_match=True)
            self.assertIn("uniqueness not checked", sample.text)
            detail = sample.text.partition("): ")[2]
            self.assertTrue(detail)
            self.assertIn(detail, full.text)
            self.assertNotIn("[0]", sample.text)
            if query == "TextBox-Alpha":
                self.assertIn("(UIA,", sample.text)
        self.assertIn("No interactive", self.call("Find", query="absent", exact=True, any_match=True).text)
        for bad in ({"action": "invoke"}, {"nth": 0}, {"limit": 1}, {"regex": True},
                    {"exact": False}, {"max_age_ms": 100}, {"snapshot_id": 1}, {"native_buttons": True}):
            result = self.server.call("Find", {"window": e2e.TITLE_A, "query": "Duplicate",
                                               "exact": True, "any_match": True, **bad})
            self.assertTrue(result.is_error, result.text)
        self.assertEqual(self.fixture.state()["clicks"], [])

    def test_form_controls(self):
        for op, counter, source, check, radio in (
                ("add_choices", 51, "HWND+UIA", "on", "on"),
                ("change_choices", 52, "HWND+UIA", "mixed", "off"),
                ("force_tree", 53, "UIA tree", "mixed", "off")):
            self.fixture.send(op=op)
            self.assertTrue(e2e.wait_until(lambda: self.fixture.state()["counter"] == counter, 2))
            text = self.call("Snapshot", form_controls=True).text
            self.assertIn(source, text)
            self.assertNotIn("fixture-private", text)
            self.assertNotIn("snapshot_id=", text)
            self.assertIn("state=protected", text)
            self.assertIn('edit "TextBox-Alpha"', text)
            self.assertEqual(text.count('button "Duplicate"'), 3)
            self.assertRegex(text, f'checkbox "Choice-Check".* state={check}')
            self.assertRegex(text, f'radiobutton "Choice-Radio".* state={radio}')
        self.assertEqual(self.fixture.state()["clicks"], [])
        for key in ("since_id", "native_buttons", "max_age_ms", "use_vision"):
            self.assertTrue(self.server.call("Snapshot", {"form_controls": True, key: True}).is_error)

    def test_native_inventory(self):
        self.fixture.send(op="rename_accessible")
        self.assertTrue(e2e.wait_until(lambda: self.fixture.state()["counter"] == 41, 2))
        native = self.call("Snapshot", native_buttons=True)
        self.assertIn("count=5", native.text)
        self.assertEqual(native.text.count('button "Duplicate"'), 3)
        self.assertIn('button "Unique-Alpha"', native.text)
        self.assertNotIn("TextBox-Alpha", native.text)
        self.assertNotIn("snapshot_id=", native.text)
        full = self.call("Snapshot")
        self.assertIn('button "Accessible-Alpha"', full.text)
        self.assertIn("TextBox-Alpha", full.text)
        self.assertIn("No interactive", self.call("Find", query="Unique-Alpha", exact=True, any_match=True).text)
        self.fixture.send(op="hide_alpha")
        self.assertTrue(e2e.wait_until(lambda: self.fixture.state()["counter"] == 42, 2))
        after = self.call("Snapshot", native_buttons=True)
        self.assertIn("count=4", after.text)
        self.assertNotIn("Unique-Alpha", after.text)
        self.assertEqual(self.fixture.state()["clicks"], [])

    def test_native(self):
        hit = self.call("Find", query="Unique-Alpha", exact=True, native_buttons=True)
        normal = self.call("Find", query="Unique-Alpha", exact=True)
        self.assertIn(hit.text.split(" at ")[-1], normal.text)
        result = self.server.call("Find", {"window": e2e.TITLE_A, "query": "Unique-Beta",
                                          "native_buttons": True, "action": "click"})
        self.assertTrue(result.is_error)
        self.assertEqual(self.fixture.state()["clicks"], [])

    def test_input(self):
        if not inputs:
            self.skipTest("显式 --inputs 才向夹具输入")
        activate_fixture(self.fixture)
        self.call("Find", query="Unique-Alpha", exact=True, action="click")
        self.assertTrue(e2e.wait_until(lambda: self.fixture.state()["counter"] == 1, 3))
        self.assertEqual(self.fixture.clicks_since(0), ["alpha"])
        activate_fixture(self.fixture)
        self.call("Find", query="TextBox-Alpha", exact=True, action="type", text="fixture-check")
        self.assertTrue(e2e.wait_until(lambda: self.fixture.state()["text"] == "fixture-check", 3))

    def test_semantic(self):
        if not inputs:
            self.skipTest("显式 --inputs 才操作夹具")
        activate_fixture(self.fixture)
        self.call("Find", query="Unique-Beta", exact=True, action="invoke")
        self.assertTrue(e2e.wait_until(lambda: self.fixture.state()["counter"] == 1, 3))
        self.assertEqual(self.fixture.clicks_since(0), ["beta"])
        self.call("Find", query="TextBox-Alpha", exact=True, action="set_value", text="替换内容")
        self.assertTrue(e2e.wait_until(lambda: self.fixture.state()["text"] == "替换内容", 3))

    def test_wait_foreground(self):
        activate_fixture(self.fixture)
        self.fixture.send(op="activate_after", window="B", delay_ms=400)
        result = self.server.call("WaitFor", {"condition": "active_window", "window_name": e2e.TITLE_B,
                                             "timeout": 2, "interval": 3})
        self.assertFalse(result.is_error, result.text)
        self.assertIn("事件唤醒", result.text)

    def test_wait_event(self):
        activate_fixture(self.fixture)
        timer = threading.Timer(0.4, lambda: self.fixture.send(op="title", window="A", text=e2e.TITLE_A_RENAMED))
        timer.start()
        try:
            result = self.server.call("WaitFor", {"condition": "active_window", "window_name": e2e.TITLE_A,
                                                 "timeout": 2, "interval": 3})
            self.assertFalse(result.is_error, result.text)
            result = self.server.call("WaitFor", {"condition": "text_exists", "window_name": e2e.TITLE_A,
                                                 "text": "RENAMED", "timeout": 2, "interval": 3})
            self.assertFalse(result.is_error, result.text)
            self.assertIn("事件唤醒", result.text)
        finally:
            timer.join()

    def change(self, op, value, **kw):
        self.fixture.send(op=op, value=value, **kw)
        self.assertTrue(e2e.wait_until(lambda: self.fixture.state()["counter"] == value, 1))
        time.sleep(0.06)

    def test_refresh_form(self):
        self.change("add_choices", 51)
        args = {"max_age_ms": 3000, "form_controls": True}
        initial = self.call("Snapshot", **args)
        self.assertNotIn("fixture-private", initial.text)
        self.change("change_form", 73)
        changed = self.call("Snapshot", **args)
        self.assertIn("refreshed=controls(3)", changed.text)
        self.assertRegex(changed.text, 'checkbox "Choice-Check".* state=mixed')
        self.assertRegex(changed.text, 'radiobutton "Choice-Radio".* state=off')
        self.assertRegex(changed.text, 'edit "TextBox-Alpha".* disabled')
        self.assertNotIn("fixture-private", changed.text)
        again = self.call("Snapshot", **args)
        self.assertIn("refreshed=controls(2)", again.text)
        self.assertIn("state=mixed", again.text)
        self.assertIn("0 match(es)", self.call("Find", query="TextBox-Alpha", max_age_ms=3000).text)

    def test_refresh_nested(self):
        for op, value in (("hide_nested", 71), ("show_nested", 72)):
            self.call("Snapshot", max_age_ms=3000)
            self.change(op, value)
            changed = self.call("Snapshot", max_age_ms=3000)
            self.assertIn("refreshed=subtree", changed.text)
            self.assertEqual("Unique-Alpha" in changed.text, value == 72)
            live = self.call("Snapshot")
            self.assertEqual(changed.text.splitlines()[2:], live.text.splitlines()[2:])

    def test_refresh_batch(self):
        self.fixture.stress(300)
        time.sleep(0.4)
        args = {"window": e2e.TITLE_C, "max_age_ms": 3000}
        self.call("Snapshot", **args)
        self.change("rename_batch", 81, count=8)
        changed = self.call("Snapshot", **args)
        self.assertIn("refreshed=controls(8)", changed.text[:180])
        self.assertEqual(changed.text.count("Batch-81-"), 8)
        self.change("rename_batch", 82, count=17)
        full = self.call("Snapshot", **args)
        self.assertNotIn("cached age_ms=", full.text[:180])
        self.assertEqual(full.text.count("Batch-82-"), 17)
        self.assertEqual(full.text.splitlines()[2:], self.call("Snapshot", window=e2e.TITLE_C).text.splitlines()[2:])

    def test_button_refresh(self):
        self.fixture.stress(300)
        time.sleep(0.4)
        opts = {"window": e2e.TITLE_C, "max_age_ms": 3000}
        before = self.call("Snapshot", **opts)
        seq = int(re.search(r"snapshot_id=(\d+)", before.text)[1])
        self.assertIn("Stress-010", before.text)
        self.fixture.send(op="rename_dense", text="Renamed-010", value=61)
        self.assertTrue(e2e.wait_until(lambda: self.fixture.state()["counter"] == 61, 1))
        time.sleep(0.06)
        after = self.call("Snapshot", since_id=seq, **opts)
        self.assertIn("refreshed=button", after.text[:220])
        self.assertIn("removed=1 added=1", after.text)
        self.assertIn("Renamed-010", after.text)
        self.assertIn("Stress-010", after.text)
        for query, count in (("Stress-010", 0), ("Renamed-010", 1)):
            hit = self.call("Find", exact=True, query=query, **opts)
            self.assertIn(f"{count} match(es)", hit.text)
        cached = self.call("Snapshot", **opts)
        live = self.call("Snapshot", window=e2e.TITLE_C)
        self.assertEqual(cached.text.split("\n")[2:], live.text.split("\n")[2:])

    def test_shared_frame(self):
        opts = {"max_age_ms": 3000}
        first = self.call("Snapshot", **opts)
        seq = int(re.search(r"snapshot_id=(\d+)", first.text)[1])
        self.assertNotIn("cached age_ms=", first.text)
        hit = self.call("Find", query="Unique-Alpha", exact=True, **opts)
        self.assertTrue(hit.text.startswith("cached "), hit.text)
        delta = self.call("Snapshot", since_id=seq, **opts)
        self.assertIn("cached age_ms=", delta.text)
        self.assertIn(f"since={seq} unchanged", delta.text)
        self.fixture.send(op="hide_alpha")
        self.assertTrue(e2e.wait_until(lambda: self.fixture.state()["counter"] == 42, 1))
        changed = self.call("Snapshot", **opts)
        self.assertNotIn("cached age_ms=", changed.text)
        self.assertNotIn("Unique-Alpha", changed.text)
        self.assertIn("clicked 42 time", changed.text)
        live = self.call("Snapshot")
        self.assertNotIn("cached age_ms=", live.text)
        fresh = self.call("Find", query="Duplicate", **opts)
        self.assertTrue(fresh.text.startswith("fresh UIA"), fresh.text)
        again = self.call("Snapshot", **opts)
        self.assertIn("cached age_ms=", again.text)
        self.assertEqual(again.text.split("\n")[2:], live.text.split("\n")[2:])

    def test_recent(self):
        args = {"max_age_ms": 3000, "exact": True}
        live = self.call("Find", query="Duplicate", exact=True)
        first = self.call("Find", query="Unique-Alpha", **args)
        self.assertIn("1 match(es)", first.text)
        hit = self.call("Find", query="Duplicate", **args)
        self.assertTrue(hit.text.startswith("cached "), hit.text)
        self.assertEqual(hit.text.split("\n", 1)[1], live.text)
        self.fixture.send(op="hide_alpha")
        self.assertTrue(e2e.wait_until(lambda: self.fixture.state()["counter"] == 42, 1))
        refreshed = self.call("Find", query="Unique-Alpha", **args)
        self.assertTrue(refreshed.text.startswith("fresh UIA\n0 match(es)"), refreshed.text)
        for bad in ({"max_age_ms": 3001}, {"max_age_ms": 0}, {"nth": 0},
                    {"native_buttons": True}, {"action": "invoke"}, {"snapshot_id": 1}):
            result = self.server.call("Find", {"window": e2e.TITLE_A, "query": "Duplicate", **args, **bad})
            self.assertTrue(result.is_error, result.text)

    def test_index(self):
        snap = self.call("Snapshot")
        seq = int(re.search(r"snapshot_id=(\d+)", snap.text)[1])
        for query in ("Duplicate", "unique-alpha", "TextBox-Alpha"):
            live = self.call("Find", query=query, exact=True)
            cached = self.call("Find", query=query, exact=True, snapshot_id=seq)
            self.assertEqual(cached.text.split("\n", 1)[1], live.text)
        denied = self.server.call("Find", {"window": e2e.TITLE_A, "query": "Duplicate",
                                           "snapshot_id": seq, "action": "invoke"})
        self.assertTrue(denied.is_error)
        self.call("Snapshot")
        old = self.server.call("Find", {"window": e2e.TITLE_A, "query": "Duplicate", "snapshot_id": seq})
        self.assertTrue(old.is_error)

    def test_contract(self):
        snap = self.call("Snapshot", use_vision=True)
        self.assertIn("Unique-Alpha", snap.text)
        self.assertTrue(snap.images)
        self.assertIn("1 match(es)", self.call("Find", query="Unique-Alpha", exact=True).text)
        for limit in (1, 2, 3):
            hits = self.call("Find", query="Duplicate", limit=limit)
            self.assertEqual(hits.text.count(" at ("), limit)
        self.assertIn("Duplicate", self.call("Snapshot", depth=1).text)
        self.assertIn("No interactive", self.call("Find", query="Status:").text)
        left, top, _, _ = self.fixture.rect("A")
        area = [left+40, top+60, left+120, top+100]
        for name in ("Screenshot", "Snapshot"):
            result = self.call(name, region=area, use_vision=True)
            self.assertEqual(struct.unpack(">II", result.images[0][16:24]), (80, 40))
            self.assertTrue(self.server.call(name, {"region": [5, 4, 3, 2]}).is_error)
        self.assertEqual(self.fixture.state()["clicks"], [])
        # 命中多个又没给 nth：没有点击，按失败返回，让模型看见这不是一次成功的点击。
        ambiguous = self.server.call("Find", {"window": "^" + e2e.TITLE_A + "$", "query": "Duplicate",
                                              "action": "click", "limit": 1})
        self.assertTrue(ambiguous.is_error, ambiguous.text)
        self.assertIn("Ambiguous", ambiguous.text)
        self.assertEqual(self.fixture.state()["clicks"], [])
        self.assertTrue(self.server.call("Find", {"window": e2e.TITLE_A, "query": "Duplicate",
                                                "action": "click", "nth": 0.5}).is_error)
        wait = self.server.call("WaitFor", {"condition": "text_exists", "window_name": e2e.TITLE_A,
                                           "text": e2e.TITLE_B, "timeout": 0.2, "interval": 0.05})
        self.assertTrue(wait.is_error)
        self.assertIn("超时", wait.text)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--probe", default=str(Path(HERE) / "desktop-probe.exe"))
    parser.add_argument("--inputs", action="store_true")
    args = parser.parse_args()
    probe, inputs = args.probe, args.inputs
    unittest.main(argv=["test_contract.py"])
