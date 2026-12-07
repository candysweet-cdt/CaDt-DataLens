"""windows-mcp 本地补丁（overlay）的逻辑测试。

跑法（仓库根；依赖由内嵌 wheel 提供，uv 缓存齐全时离线即可）：
    uv run --no-project --offline --python 3.14 \\
        --with docs/mcp-desktop/windows_mcp-0.8.9+p5-py3-none-any.whl \\
        python -m unittest discover -s docs/mcp-desktop/tests -v

被测对象是 overlay/ 下的源文件：按模块名装进 sys.modules，顶替 wheel 里的同名文件。
所以改了 overlay 还没重打包时，这里测的仍是将要打进去的那一份。
不点、不输入、不截图：桌面由假的 desktop 对象与假的 Win32 调用顶替。
"""

import importlib.util
import re
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import patch

OVERLAY = Path(__file__).resolve().parents[1] / "overlay" / "windows_mcp"


def _load_overlay(name: str, relative: str):
    """把 overlay 源文件按 *name* 装进 sys.modules，返回该模块。"""
    spec = importlib.util.spec_from_file_location(name, OVERLAY / relative)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


# 先装 service（其余模块 import 它），再装各个 tools 模块；未改动的依赖仍来自 wheel。
service = _load_overlay("windows_mcp.desktop.service", "desktop/service.py")
input_tools = _load_overlay("windows_mcp.tools.input", "tools/input.py")
find_tools = _load_overlay("windows_mcp.tools.find", "tools/find.py")


class FakeMCP:
    """只认 mcp.tool(...) 这个装饰器工厂，把工具函数原样收下。"""

    def __init__(self):
        self.tools = {}
        self.descriptions = {}

    def tool(self, name, **kwargs):
        self.descriptions[name] = kwargs.get("description", "")

        def decorate(function):
            self.tools[name] = function
            return function

        return decorate


def _register(module, desktop):
    """在假 mcp 上注册 *module* 的工具，返回 {工具名: 裸函数, "__描述__": {工具名: 描述}}。"""
    mcp = FakeMCP()
    # with_analytics 会把同步工具转去 UIA 专用线程；单测要的是裸函数。
    with patch.object(module, "with_analytics", lambda *_args, **_kwargs: lambda fn: fn):
        module.register(mcp, get_desktop=lambda: desktop, get_analytics=lambda: None)
    mcp.tools["__描述__"] = mcp.descriptions
    return mcp.tools


class FakeClock:
    """time.monotonic / time.sleep 的替身：sleep 只推进时钟，不真等。"""

    def __init__(self):
        self.now = 100.0
        self.sleeps = []

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += seconds


# ---- Find ---------------------------------------------------------------


def _node(name, control_type="Button", x=10, y=20):
    return types.SimpleNamespace(
        name=name,
        control_type=control_type,
        center=types.SimpleNamespace(x=x, y=y),
        window_name="示例窗口",
    )


class FakeFindDesktop:
    def __init__(self, matches, truncated=False):
        self.matches = matches
        self.truncated = truncated
        self.activated = []
        self.typed = []
        self.find_kwargs = None

    def find_elements(self, query, **kwargs):
        self.find_kwargs = kwargs
        return self.matches, self.truncated

    def activate_element(self, node):
        self.activated.append(node)
        return f"clicked {node.name!r} at (10,20)"

    def type_focused(self, text, press_enter=False):
        self.typed.append(text)
        return ""


class FindToolTests(unittest.TestCase):
    def _tool(self, desktop):
        return _register(find_tools, desktop)["Find"]

    def test_unique_match_clicks_without_snapshot(self):
        desktop = FakeFindDesktop([_node("确定")])
        result = self._tool(desktop)("确定", action="click")
        self.assertEqual([node.name for node in desktop.activated], ["确定"])
        self.assertIn("clicked '确定'", result)
        self.assertEqual(desktop.find_kwargs["window"], None)

    def test_ambiguous_query_does_not_click_and_lists_candidates(self):
        desktop = FakeFindDesktop([_node("删除", x=1), _node("删除", x=2)])
        result = self._tool(desktop)("删除", action="click")
        self.assertEqual(desktop.activated, [], "匹配不唯一且没给 nth 时不该点击")
        self.assertIn("Ambiguous match: 2 interactive elements match '删除'", result)
        self.assertIn("[0] '删除' <Button> at (1,20)", result)
        self.assertIn("[1] '删除' <Button> at (2,20)", result)
        self.assertIn("nth=<index>", result)

    def test_ambiguous_query_with_nth_clicks_the_chosen_one(self):
        desktop = FakeFindDesktop([_node("确定", x=1), _node("确定", x=2)])
        result = self._tool(desktop)("确定", action="click", nth=1)
        self.assertEqual([node.center.x for node in desktop.activated], [2])
        self.assertIn("clicked '确定'", result)
        self.assertNotIn("Ambiguous", result)

    def test_nth_zero_is_an_explicit_choice(self):
        desktop = FakeFindDesktop([_node("确定", x=1), _node("确定", x=2)])
        self._tool(desktop)("确定", action="click", nth=0)
        self.assertEqual([node.center.x for node in desktop.activated], [1])

    def test_blank_nth_counts_as_not_given(self):
        desktop = FakeFindDesktop([_node("确定", x=1), _node("确定", x=2)])
        result = self._tool(desktop)("确定", action="click", nth="")
        self.assertEqual(desktop.activated, [])
        self.assertIn("Ambiguous", result)

    def test_ambiguous_type_action_touches_nothing(self):
        desktop = FakeFindDesktop([_node("名称", control_type="Edit", x=1), _node("名称", control_type="Edit", x=2)])
        result = self._tool(desktop)("名称", action="type", text="hello")
        self.assertEqual(desktop.activated, [])
        self.assertEqual(desktop.typed, [])
        self.assertIn("nothing was typed", result)

    def test_unique_type_action_types(self):
        desktop = FakeFindDesktop([_node("名称", control_type="Edit")])
        result = self._tool(desktop)("名称", action="type", text="hello")
        self.assertEqual(desktop.typed, ["hello"])
        self.assertIn("Typed into '名称'", result)

    def test_list_action_keeps_its_format_even_when_ambiguous(self):
        desktop = FakeFindDesktop([_node("确定", x=1), _node("确定", x=2)])
        result = self._tool(desktop)("确定", action="list")
        self.assertEqual(desktop.activated, [])
        self.assertEqual(
            result,
            "2 match(es) for '确定':\n"
            "  [0] '确定' <Button> at (1,20) in '示例窗口'\n"
            "  [1] '确定' <Button> at (2,20) in '示例窗口'\n"
            + find_tools._INDEX_NOTE,
        )

    def test_lists_say_their_indexes_are_not_element_labels(self):
        # 真实模型拿着列表里的 [0] 去 Click(label=0)：原生窗口里 0 号是标题栏的关闭按钮。
        # 只有一个匹配的列表、匹配不唯一的回包，都要说明序号是给 nth= 用的。
        for matches, arguments in (
            ([_node("确定", x=1)], {"action": "list"}),
            ([_node("删除", x=1), _node("删除", x=2)], {"action": "click"}),
            ([_node("名称", control_type="Edit", x=1), _node("名称", control_type="Edit", x=2)],
             {"action": "type", "text": "hello"}),
        ):
            result = self._tool(FakeFindDesktop(matches))("q", **arguments)
            self.assertIn("[n] indexes are for Find's nth=, not element labels", result)
            self.assertIn("call Find again with action='click'", result)
        self.assertNotIn("nth=<index>, not element", self._tool(FakeFindDesktop([_node("确定")]))("q", action="click"))

    def test_ambiguous_result_says_when_limit_cut_the_list(self):
        desktop = FakeFindDesktop([_node("项", x=index) for index in range(3)])
        result = self._tool(desktop)("项", action="click", limit=3)
        self.assertIn("cut by limit; there may be more", result)

    def test_nth_out_of_range_is_rejected(self):
        desktop = FakeFindDesktop([_node("确定")])
        with self.assertRaisesRegex(ValueError, "nth=5 is out of range: 1 match"):
            self._tool(desktop)("确定", action="click", nth=5)

    def test_no_match_still_suggests_snapshot(self):
        desktop = FakeFindDesktop([], truncated=True)
        result = self._tool(desktop)("不存在")
        self.assertIn("No interactive element matches", result)
        self.assertIn("window=<title regex>", result)

    def test_description_tells_the_model_when_to_prefer_find(self):
        description = _register(find_tools, FakeFindDesktop([]))["__描述__"]["Find"]
        self.assertIn("Preferred over Snapshot", description)
        self.assertIn("nothing is clicked and the candidates are returned", description)
        self.assertIn("cannot be undone", description)
        self.assertNotIn("clicking twice", description, "窗口是先激活再点一次，不是点两下")


# ---- WaitFor(active_window) ---------------------------------------------


class FakeWaitDesktop:
    """按脚本回放前台探测与 UIA 名称；超出脚本后重复最后一项。"""

    def __init__(self, probes, uia_names=(None,), state_names=("",)):
        self.probes = list(probes)
        self.uia_names = list(uia_names)
        self.state_names = list(state_names)
        self.calls = {"probe": 0, "uia": 0, "state": 0, "drop": 0}
        self.drop_result = False
        self.state_kwargs = None

    def probe_foreground_title(self):
        self.calls["probe"] += 1
        return self.probes[min(self.calls["probe"] - 1, len(self.probes) - 1)]

    def get_active_window_name(self):
        self.calls["uia"] += 1
        return self.uia_names[min(self.calls["uia"] - 1, len(self.uia_names) - 1)]

    def get_state(self, **kwargs):
        self.calls["state"] += 1
        self.state_kwargs = kwargs
        name = self.state_names[min(self.calls["state"] - 1, len(self.state_names) - 1)]
        return types.SimpleNamespace(active_window=types.SimpleNamespace(name=name))

    def drop_stale_observation(self):
        self.calls["drop"] += 1
        return self.drop_result


TARGET = (101, "无标题 - 记事本", False)
OTHER = (202, "别的窗口", False)


class WaitForActiveWindowTests(unittest.TestCase):
    def setUp(self):
        self.clock = FakeClock()
        self._patches = [
            patch.object(input_tools, "time", self.clock),
            patch.object(input_tools, "logger", types.SimpleNamespace(info=lambda *_a: None)),
        ]
        for item in self._patches:
            item.start()
        self.addCleanup(lambda: [item.stop() for item in reversed(self._patches)])

    def _wait_for(self, desktop, **kwargs):
        return _register(input_tools, desktop)["WaitFor"](**kwargs)

    def test_target_already_in_front_matches_on_the_native_title_alone(self):
        desktop = FakeWaitDesktop([TARGET])
        result = self._wait_for(desktop, condition="active_window", window_name="记事本")
        self.assertEqual(
            result,
            "WaitFor condition 'active_window' satisfied after 0.00s and 1 attempt(s): "
            "active window matched '无标题 - 记事本'.",
        )
        self.assertEqual(desktop.calls["uia"], 0, "原生标题命中时不该进 UIA")
        self.assertEqual(desktop.calls["state"], 0, "快速路径不该建树")

    def test_matching_is_a_case_insensitive_substring(self):
        desktop = FakeWaitDesktop([(101, "Project - Visual Studio Code", False)])
        self._wait_for(desktop, condition="active_window", window_name="visual STUDIO")
        self.assertEqual(desktop.calls["probe"], 1)

    def test_window_name_wins_over_text(self):
        desktop = FakeWaitDesktop([(101, "目标窗口", False)])
        with self.assertRaises(TimeoutError) as caught:
            self._wait_for(
                desktop, condition="active_window", text="目标窗口", window_name="别的",
                timeout=0.1, interval=0.05,
            )
        self.assertIn("active window was '目标窗口'", str(caught.exception))

    def test_polling_never_builds_the_tree_and_rechecks_uia_on_a_fixed_cadence(self):
        desktop = FakeWaitDesktop([OTHER, OTHER, TARGET], uia_names=("别的窗口",))
        result = self._wait_for(desktop, condition="active_window", window_name="记事本")
        self.assertIn("after 0.50s and 3 attempt(s): active window matched '无标题 - 记事本'", result)
        self.assertEqual(desktop.calls["probe"], 3)
        self.assertEqual(desktop.calls["uia"], 1, "只有第一轮做 UIA 复核，之后 1 秒内不再查")
        self.assertEqual(desktop.calls["state"], 0)
        self.assertEqual(len(self.clock.sleeps), 2)
        self.assertEqual(self.clock.sleeps, [0.25, 0.25], "interval=0.25 真正生效")

    def test_uia_name_rescues_a_window_whose_native_title_differs(self):
        # 模型手里的名字来自 UIA（Snapshot / WaitFor 的回显），原生标题里没有它。
        desktop = FakeWaitDesktop([(303, "MozillaWindow", False)], uia_names=("页面标题 — Firefox",))
        result = self._wait_for(desktop, condition="active_window", window_name="Firefox")
        self.assertIn("active window matched '页面标题 — Firefox'", result)
        self.assertEqual(desktop.calls["uia"], 1)

    def test_uia_name_mismatch_does_not_match(self):
        desktop = FakeWaitDesktop([(303, "Untitled", False)], uia_names=("SomethingElse",))
        with self.assertRaises(TimeoutError) as caught:
            self._wait_for(desktop, condition="active_window", window_name="目标", timeout=0.1)
        self.assertIn("active window was 'Untitled'", str(caught.exception))

    def test_empty_native_title_is_decided_by_uia_every_poll(self):
        desktop = FakeWaitDesktop([(404, "", False)], uia_names=("只有 UIA 名称的窗口",))
        result = self._wait_for(desktop, condition="active_window", window_name="UIA 名称")
        self.assertIn("active window matched '只有 UIA 名称的窗口'", result)
        self.assertEqual(desktop.calls["uia"], 1)

    def test_changing_foreground_is_decided_by_uia(self):
        desktop = FakeWaitDesktop([(505, "旧窗口", True)], uia_names=("新窗口",))
        result = self._wait_for(desktop, condition="active_window", window_name="新窗口")
        self.assertIn("active window matched '新窗口'", result)
        self.assertEqual(desktop.calls["uia"], 1)

    def test_null_foreground_is_a_native_negative_without_uia(self):
        desktop = FakeWaitDesktop([(None, "", False)])
        with self.assertRaises(TimeoutError) as caught:
            self._wait_for(desktop, condition="active_window", window_name="记事本", timeout=0.1)
        self.assertIn("active window was ''", str(caught.exception))
        self.assertEqual(desktop.calls["uia"], 0)

    def test_transient_null_handle_then_target_appears(self):
        desktop = FakeWaitDesktop([(None, "", False), (None, "", False), TARGET])
        result = self._wait_for(desktop, condition="active_window", window_name="记事本")
        self.assertIn("after 0.50s and 3 attempt(s)", result)
        self.assertEqual(desktop.calls["uia"], 0)

    def test_timeout_runs_one_last_uia_backed_check(self):
        desktop = FakeWaitDesktop([OTHER], uia_names=("别的窗口", "无标题 - 记事本"))
        result = self._wait_for(
            desktop, condition="active_window", window_name="记事本", timeout=0.3, interval=0.25
        )
        self.assertIn("after 0.30s and 3 attempt(s): active window matched '无标题 - 记事本'", result)
        self.assertEqual(desktop.calls["uia"], 2)
        self.assertEqual(len(self.clock.sleeps), 2)
        self.assertEqual(self.clock.sleeps[0], 0.25)
        self.assertAlmostEqual(self.clock.sleeps[1], 0.05, places=6)

    def test_timeout_is_reported_when_nothing_matches(self):
        desktop = FakeWaitDesktop([OTHER], uia_names=("别的窗口",))
        with self.assertRaises(TimeoutError) as caught:
            self._wait_for(
                desktop, condition="active_window", window_name="记事本", timeout=1.0, interval=1.0
            )
        self.assertEqual(
            str(caught.exception),
            "Timed out after 1.00s waiting for 'active_window': active window was '别的窗口'.",
        )
        self.assertEqual(desktop.calls["uia"], 2, "第一轮与超时前各一次，最后一轮已复核就不再重复")

    def test_use_dom_keeps_the_full_capture_path(self):
        desktop = FakeWaitDesktop([TARGET], state_names=("目标 - 记事本",))
        result = self._wait_for(
            desktop, condition="active_window", window_name="记事本", use_dom=True
        )
        self.assertIn("active window matched '目标 - 记事本'", result)
        self.assertEqual(desktop.calls["state"], 1)
        self.assertTrue(desktop.state_kwargs["use_dom"])
        self.assertEqual(desktop.calls["probe"], 0, "声明要 DOM 时不走快速路径")
        self.assertEqual(desktop.calls["drop"], 0, "完整采集自己刷新了观察结果，不该再作废")

    def test_other_conditions_keep_the_full_capture_path(self):
        desktop = FakeWaitDesktop([], state_names=("正文里出现了目标文本",))
        result = self._wait_for(desktop, condition="text_exists", text="目标文本")
        self.assertIn("text '目标文本' appeared", result)
        self.assertEqual(desktop.calls["state"], 1)
        self.assertEqual(desktop.calls["probe"], 0)

    def test_labels_survive_when_the_foreground_window_did_not_change(self):
        desktop = FakeWaitDesktop([TARGET])
        result = self._wait_for(desktop, condition="active_window", window_name="记事本")
        self.assertEqual(desktop.calls["drop"], 1)
        self.assertNotIn("no longer valid", result)

    def test_labels_are_dropped_when_the_target_was_immediately_stolen(self):
        # 目标窗口出现后立即被别的窗口抢走：匹配照常返回，但上一次快照的编号已跨窗口，作废并告知。
        desktop = FakeWaitDesktop([OTHER, TARGET], uia_names=("别的窗口",))
        desktop.drop_result = True
        result = self._wait_for(desktop, condition="active_window", window_name="记事本")
        self.assertIn("satisfied after 0.25s and 2 attempt(s)", result)
        self.assertTrue(result.endswith(input_tools._LABELS_DROPPED_NOTE.strip()), result)
        self.assertIn("Call Snapshot again", result)

    def test_timeout_message_carries_the_labels_note_when_labels_were_dropped(self):
        desktop = FakeWaitDesktop([OTHER], uia_names=("别的窗口",))
        desktop.drop_result = True
        with self.assertRaises(TimeoutError) as caught:
            self._wait_for(
                desktop, condition="active_window", window_name="记事本", timeout=0.1, interval=0.05
            )
        self.assertTrue(str(caught.exception).endswith(input_tools._LABELS_DROPPED_NOTE.strip()))
        self.assertEqual(desktop.calls["drop"], 1)

    def test_invalid_arguments_are_rejected_before_touching_the_desktop(self):
        desktop = FakeWaitDesktop([TARGET])
        with self.assertRaises(ValueError):
            self._wait_for(desktop, condition="active_window")
        self.assertEqual(desktop.calls["probe"], 0)

    def test_description_points_at_active_window_instead_of_a_snapshot_loop(self):
        description = _register(input_tools, FakeWaitDesktop([]))["__描述__"]["WaitFor"]
        self.assertIn("rather than calling Snapshot in a loop", description)
        self.assertIn("does not refresh element labels", description)
        self.assertIn("Set use_dom=True for browser DOM text", description)


# ---- Desktop 的取标题入口 --------------------------------------------------


class FakeWin32Gui:
    def __init__(self, foreground, texts=None, classes=None):
        self.foreground = list(foreground)  # 依次返回，用完后重复最后一项
        self.texts = texts or {}
        self.classes = classes or {}
        self.class_error = None

    def GetForegroundWindow(self):
        return self.foreground.pop(0) if len(self.foreground) > 1 else self.foreground[0]

    def GetWindowText(self, handle):
        return self.texts.get(handle, "")

    def GetClassName(self, handle):
        if self.class_error:
            raise self.class_error
        return self.classes.get(handle, "Chrome_WidgetWin_1")


def _window(name: str, handle: int) -> "service.Window":
    return service.Window(
        name=name,
        is_browser=False,
        depth=0,
        status=service.Status.NORMAL,
        bounding_box=service.BoundingBox(
            left=0, top=0, right=10, bottom=10, width=10, height=10
        ),
        handle=handle,
        process_id=100,
    )


class DesktopForegroundTests(unittest.TestCase):
    def setUp(self):
        self.desktop = service.Desktop()
        self.addCleanup(patch.stopall)
        # 默认装一个「前台为空」的假 Win32：用例漏装时也不会读到真实桌面上的窗口。
        patch.object(service, "win32gui", FakeWin32Gui([0])).start()
        patch.object(service, "_excluded_process_names", lambda: set()).start()

    def _gui(self, foreground, **kwargs):
        gui = FakeWin32Gui(foreground, **kwargs)
        patcher = patch.object(service, "win32gui", gui)
        patcher.start()
        return gui

    def _exclude(self, name):
        patch.object(service, "_excluded_process_names", lambda: {name}).start()

    def test_null_foreground_handle_reports_no_window(self):
        self._gui([0])
        self.assertEqual(self.desktop.probe_foreground_title(), (None, "", False))

    def test_stable_foreground_window_returns_its_native_title(self):
        self._gui([7, 7], texts={7: "无标题 - 记事本"})
        self.assertEqual(self.desktop.probe_foreground_title(), (7, "无标题 - 记事本", False))

    def test_handle_moving_between_the_two_reads_is_flagged(self):
        self._gui([7, 8], texts={7: "旧窗口"})
        self.assertEqual(self.desktop.probe_foreground_title(), (7, "旧窗口", True))

    def test_desktop_in_front_reports_no_window(self):
        self._gui([3, 3], classes={3: "Progman"})
        self.assertEqual(self.desktop.probe_foreground_title(), (None, "", False))

    def test_excluded_process_reports_no_window(self):
        self._exclude("excluded.exe")
        patch.object(service, "_window_process_name", lambda handle: "Excluded.EXE").start()
        self._gui([9, 9], texts={9: "被排除的窗口"})
        self.assertEqual(self.desktop.probe_foreground_title(), (None, "", False))

    def test_window_without_a_title_still_reports_its_handle(self):
        self._gui([4, 4], texts={})
        self.assertEqual(self.desktop.probe_foreground_title(), (4, "", False))

    def test_vanishing_window_during_the_class_lookup_is_not_ignored(self):
        gui = self._gui([5, 5], texts={5: "标题"})
        gui.class_error = OSError("invalid window handle")
        self.assertEqual(self.desktop.probe_foreground_title(), (5, "标题", False))

    def test_get_active_window_name_reads_the_foreground_element_only(self):
        seen = []

        def fake_get_active_window(windows=None):
            seen.append(windows)
            return types.SimpleNamespace(name="前台窗口")

        with patch.object(self.desktop, "get_active_window", fake_get_active_window):
            self.assertEqual(self.desktop.get_active_window_name(), "前台窗口")
        self.assertEqual(seen, [[]], "传空列表才不会去枚举全桌面窗口")

    def test_get_active_window_name_is_none_without_an_active_window(self):
        with patch.object(self.desktop, "get_active_window", lambda windows=None: None):
            self.assertIsNone(self.desktop.get_active_window_name())


class DesktopObservationTests(unittest.TestCase):
    def setUp(self):
        self.desktop = service.Desktop()
        self.addCleanup(patch.stopall)
        patch.object(service, "win32gui", FakeWin32Gui([0])).start()

    def _gui(self, handle):
        patch.object(service, "win32gui", FakeWin32Gui([handle])).start()

    def test_nothing_to_drop_without_an_observation(self):
        self._gui(9)
        self.assertFalse(self.desktop.drop_stale_observation())

    def test_observation_survives_an_unchanged_foreground(self):
        self.desktop.desktop_state = object()
        self.desktop._observed_foreground_handle = 7
        self._gui(7)
        self.assertFalse(self.desktop.drop_stale_observation())
        self.assertIsNotNone(self.desktop.desktop_state)

    def test_observation_is_dropped_after_the_foreground_moved(self):
        self.desktop.desktop_state = object()
        self.desktop._observed_foreground_handle = 7
        self._gui(9)
        self.assertTrue(self.desktop.drop_stale_observation())
        self.assertIsNone(self.desktop.desktop_state)

    def test_null_foreground_proves_nothing_and_keeps_the_observation(self):
        self.desktop.desktop_state = object()
        self.desktop._observed_foreground_handle = 7
        self._gui(0)
        self.assertFalse(self.desktop.drop_stale_observation())
        self.assertIsNotNone(self.desktop.desktop_state)

    def test_get_state_records_the_real_foreground_before_a_window_filter(self):
        # Snapshot(window=…) 会把 active_window 改写成目标窗口；记下的必须是取结果时的真实前台。
        desktop = self.desktop
        foreground = _window("真正的前台", 1)
        target = _window("目标 - 记事本", 2)
        patch.object(desktop, "get_displays", lambda: []).start()
        patch.object(desktop, "get_controls_handles", lambda optimized=False: [2, 1]).start()
        patch.object(desktop, "get_windows", lambda controls_handles=None: ([target], {2})).start()
        patch.object(desktop, "get_active_window", lambda windows=None: foreground).start()
        patch.object(desktop, "get_cursor_location", lambda: (0, 0)).start()
        patch.object(desktop.tree, "get_state", lambda *args, **kwargs: service.TreeState()).start()
        patch.object(service, "get_current_desktop", lambda: {"id": "0", "name": "Default"}).start()
        patch.object(service, "get_all_desktops", lambda: [{"id": "0", "name": "Default"}]).start()

        state = desktop.get_state(use_vision=False, window_filter="记事本")

        self.assertEqual(state.active_window.handle, 2, "window_filter 照旧把目标窗口当成活动窗口")
        self.assertEqual(desktop._observed_foreground_handle, 1, "记下的是真实前台，不是过滤后的目标")


def _patch_capture(desktop, foreground, target):
    """把 get_state 里除窗口选择以外的步骤都换成不碰桌面的假实现。"""
    patch.object(desktop, "get_displays", lambda: []).start()
    patch.object(
        desktop, "get_controls_handles", lambda optimized=False: [target.handle, foreground.handle]
    ).start()
    patch.object(desktop, "get_windows", lambda controls_handles=None: ([target], {target.handle})).start()
    patch.object(desktop, "get_active_window", lambda windows=None: foreground).start()
    patch.object(desktop, "get_cursor_location", lambda: (0, 0)).start()
    patch.object(desktop.tree, "get_state", lambda *args, **kwargs: service.TreeState()).start()
    patch.object(service, "get_current_desktop", lambda: {"id": "0", "name": "Default"}).start()
    patch.object(service, "get_all_desktops", lambda: [{"id": "0", "name": "Default"}]).start()


# ---- 免枚举定位（0.8.9+p5）：Find(window=…) 先按原生标题筛窗口 --------------------


WS_OVERLAPPEDWINDOW = 0x00CF0000
WS_POPUP = 0x80000000


class FastWindowLookupTests(unittest.TestCase):
    def setUp(self):
        self.desktop = service.Desktop()
        self.addCleanup(patch.stopall)
        patch.object(service, "_excluded_process_names", lambda: set()).start()
        patch.object(service, "_window_process_name", lambda handle: None).start()
        patch.dict(
            service.os.environ, {"WINDOWS_MCP_FIND_FAST_WINDOW": "", "WINDOWS_MCP_FIND_FAST_SELFCHECK": ""}
        ).start()

    def _layout(self, foreground, handles, texts, styles=None):
        """假桌面：*handles* 是 Z 序清单，*texts* 是原生标题，*styles* 是窗口样式（默认普通应用窗口）。"""
        gui = FakeWin32Gui([foreground], texts=texts)
        window_styles = styles or {}
        gui.GetWindowLong = lambda handle, index: window_styles.get(handle, WS_OVERLAPPEDWINDOW)
        patch.object(service, "win32gui", gui).start()
        patch.object(self.desktop, "get_controls_handles", lambda optimized=False: list(handles)).start()
        # _window_from_handle 的结果由用例决定：值为 None 表示完整采集会把这个窗口筛掉。
        self.windows = {}
        patch.object(
            self.desktop,
            "_window_from_handle",
            lambda handle, excluded_processes, depth: self.windows.get(handle),
        ).start()
        return gui

    def _expect(self, handles, names):
        if names is None:
            self.assertIsNone(handles, "这种情况必须回退完整采集")
        else:
            self.assertIsNotNone(handles, "不该回退完整采集")
            self.assertEqual([window.handle for window in handles], names)

    def test_foreground_window_comes_first_even_when_it_is_lower_in_z_order(self):
        self._layout(3, [2, 3], {2: "甲 - 记事本", 3: "乙 - 记事本"})
        self.windows = {2: _window("甲 - 记事本", 2), 3: _window("乙 - 记事本", 3)}
        self._expect(self.desktop._windows_by_native_title(re.compile("记事本")), [3, 2])

    def test_only_titles_matching_the_regex_are_candidates(self):
        self._layout(0, [2, 3], {2: "甲 - 记事本", 3: "乙 - 记事本"})
        self.windows = {2: _window("甲 - 记事本", 2)}
        self._expect(self.desktop._windows_by_native_title(re.compile("^甲")), [2])

    def test_a_candidate_whose_uia_name_differs_from_its_title_falls_back(self):
        self._layout(0, [2], {2: "原生标题"})
        self.windows = {2: _window("UIA 里是另一个名字", 2)}
        self._expect(self.desktop._windows_by_native_title(re.compile("原生")), None)
        self.assertEqual(self.desktop._fast_window_reason, "uia-name-differs", "回退原因要进日志")

    def test_an_untitled_window_that_could_be_an_app_window_falls_back(self):
        # 它可能带着匹配的 UIA 名称，完整采集会按那个名称选中它。
        self._layout(0, [9, 2], {2: "甲 - 记事本"})
        self.windows = {2: _window("甲 - 记事本", 2)}
        self._expect(self.desktop._windows_by_native_title(re.compile("记事本")), None)

    def test_an_untitled_popup_cannot_be_an_app_window_and_is_ignored(self):
        self._layout(0, [9, 2], {2: "甲 - 记事本"}, styles={9: WS_POPUP})
        self.windows = {2: _window("甲 - 记事本", 2)}
        self._expect(self.desktop._windows_by_native_title(re.compile("记事本")), [2])

    def test_a_candidate_the_full_capture_would_filter_out_is_skipped(self):
        self._layout(0, [5, 2], {2: "甲 - 记事本", 5: "乙 - 记事本"})
        self.windows = {2: _window("甲 - 记事本", 2)}
        self._expect(self.desktop._windows_by_native_title(re.compile("记事本")), [2])

    def test_a_foreground_window_outside_the_list_is_built_from_the_foreground_element(self):
        self._layout(5, [2], {2: "甲 - 记事本", 5: "乙 - 记事本"})
        self.windows = {2: _window("甲 - 记事本", 2)}
        seen = []

        def foreground_element(windows=None):
            seen.append(windows)
            return _window("乙 - 记事本", 5)

        patch.object(self.desktop, "get_active_window", foreground_element).start()
        self._expect(self.desktop._windows_by_native_title(re.compile("记事本")), [5, 2])
        self.assertEqual(seen, [[]], "只读前台窗口这一个元素，不枚举")

    def test_foreground_changing_during_the_lookup_falls_back(self):
        self._layout(5, [2], {2: "甲 - 记事本", 5: "乙 - 记事本"})
        self.windows = {2: _window("甲 - 记事本", 2)}
        patch.object(self.desktop, "get_active_window", lambda windows=None: _window("别的", 8)).start()
        self._expect(self.desktop._windows_by_native_title(re.compile("记事本")), None)

    def test_a_window_vanishing_between_calls_is_skipped(self):
        gui = self._layout(0, [2], {2: "甲 - 记事本"})

        def vanished(handle):
            raise OSError("invalid window handle")

        gui.GetWindowText = vanished
        # 唯一的候选在读标题时没了：没有候选就要回退，不能当成「快路径选到了、一个都没有」。
        self._expect(self.desktop._windows_by_native_title(re.compile("记事本")), None)

    def test_excluded_process_and_desktop_foreground_count_as_no_foreground(self):
        self._layout(5, [2], {2: "甲 - 记事本", 5: "桌面"})
        patch.object(service, "win32gui", FakeWin32Gui([5], texts={2: "甲 - 记事本", 5: "桌面"}, classes={5: "Progman"})).start()
        self.windows = {2: _window("甲 - 记事本", 2)}
        self._expect(self.desktop._windows_by_native_title(re.compile("记事本")), [2])

    def test_no_candidate_means_run_the_full_capture(self):
        self._layout(0, [2], {2: "别的窗口"})
        self.assertIsNone(self.desktop._fast_window_candidates("记事本"))
        self.assertEqual(self.desktop._fast_window_stats, {"fast": 0, "fallback": 1, "mismatch": 0})

    def test_a_resolved_lookup_is_handed_to_the_capture_and_counted(self):
        self._layout(0, [2], {2: "甲 - 记事本"})
        self.windows = {2: _window("甲 - 记事本", 2)}
        resolved = self.desktop._fast_window_candidates("记事本")
        self._expect(resolved, [2])
        self.assertEqual(self.desktop._fast_window_stats, {"fast": 1, "fallback": 0, "mismatch": 0})

    def test_an_invalid_regex_is_left_to_the_full_capture_to_report(self):
        self._layout(0, [2], {2: "甲"})
        self.assertIsNone(self.desktop._fast_window_candidates("记事本("))

    def test_no_window_filter_never_looks_up(self):
        self.assertIsNone(self.desktop._fast_window_candidates(None))
        self.assertIsNone(self.desktop._fast_window_candidates(""))

    def test_the_kill_switch_restores_the_full_capture(self):
        self._layout(0, [2], {2: "甲 - 记事本"})
        patch.dict(service.os.environ, {"WINDOWS_MCP_FIND_FAST_WINDOW": "0"}).start()

        def must_not_enumerate(optimized=False):
            raise AssertionError("关掉快路径后不该枚举窗口")

        patch.object(self.desktop, "get_controls_handles", must_not_enumerate).start()
        self.assertIsNone(self.desktop._fast_window_candidates("记事本"))

    def test_selfcheck_counts_a_selection_that_differs_from_the_full_capture(self):
        self._layout(0, [2], {2: "甲 - 记事本"})
        self.windows = {2: _window("甲 - 记事本", 2)}
        patch.dict(service.os.environ, {"WINDOWS_MCP_FIND_FAST_SELFCHECK": "1"}).start()
        full = ([2], [self.windows[2]], {2}, None)
        patch.object(self.desktop, "_window_candidates", lambda: full).start()
        self.desktop._fast_window_candidates("记事本")
        self.assertEqual(self.desktop._fast_window_stats["mismatch"], 0, "两条路径选到同一个窗口")
        patch.object(self.desktop, "_window_candidates", lambda: ([], [], set(), None)).start()
        self.desktop._fast_window_candidates("记事本")
        self.assertEqual(self.desktop._fast_window_stats["mismatch"], 1, "完整采集选不到、快路径选到了：记一次不一致")

    def test_selfcheck_counts_the_active_window_once(self):
        # 完整采集里活动窗口既是 active_window 又在 windows 里；自检若不按 get_state() 的口径
        # 先摘掉，前台窗口匹配时两条路径「看起来」永远差一个（实机 24 次全是这样报出来的）。
        self._layout(2, [2, 3], {2: "甲 - 记事本", 3: "乙 - 记事本"})
        self.windows = {2: _window("甲 - 记事本", 2), 3: _window("乙 - 记事本", 3)}
        patch.dict(service.os.environ, {"WINDOWS_MCP_FIND_FAST_SELFCHECK": "1"}).start()
        full = ([2, 3], [self.windows[2], self.windows[3]], {2, 3}, self.windows[2])
        patch.object(self.desktop, "_window_candidates", lambda: full).start()
        resolved = self.desktop._fast_window_candidates("记事本")
        self._expect(resolved, [2, 3])
        self.assertEqual(self.desktop._fast_window_stats, {"fast": 1, "fallback": 0, "mismatch": 0})
        # 只匹配到不在前台的那个窗口时，两条路径同样一致。
        self._layout(2, [2, 3], {2: "甲", 3: "乙 - 记事本"})
        self.windows = {2: _window("甲", 2), 3: _window("乙 - 记事本", 3)}
        full = ([2, 3], [self.windows[2], self.windows[3]], {2, 3}, self.windows[2])
        self._expect(self.desktop._fast_window_candidates("记事本"), [3])
        self.assertEqual(self.desktop._fast_window_stats["mismatch"], 0)

    def test_the_title_filter_is_the_same_code_for_the_capture_and_the_selfcheck(self):
        # get_state() 与自检共用 _select_by_title：活动窗口排最前，Windows 列表里的那一份不重复计。
        first, second, third = _window("甲", 1), _window("乙", 2), _window("丙", 3)
        self.assertEqual(service.Desktop._select_by_title(first, [first, second, third], re.compile(".")), [first, second, third])
        self.assertEqual(service.Desktop._select_by_title(second, [first, second, third], re.compile(".")), [second, first, third])
        self.assertEqual(service.Desktop._select_by_title(None, [first, third], re.compile("丙")), [third])
        self.assertEqual(service.Desktop._select_by_title(first, [second], re.compile("乙")), [second])

    def test_a_fallback_is_not_a_mismatch(self):
        # 回退之后用的就是完整采集的结果，两条路径不可能不一致。
        self._layout(0, [2], {2: "甲"})
        patch.dict(service.os.environ, {"WINDOWS_MCP_FIND_FAST_SELFCHECK": "1"}).start()
        patch.object(self.desktop, "_window_candidates", lambda: ([], [], set(), None)).start()
        self.assertIsNone(self.desktop._fast_window_candidates("记事本"))
        self.assertEqual(self.desktop._fast_window_stats, {"fast": 0, "fallback": 1, "mismatch": 0})


class FastWindowCaptureTests(unittest.TestCase):
    def setUp(self):
        self.desktop = service.Desktop()
        self.addCleanup(patch.stopall)

    def test_resolved_windows_skip_the_enumeration_and_feed_the_same_tree_code(self):
        target = _window("目标", 3)
        other = _window("目标（另一个）", 4)
        patch.object(self.desktop, "_window_candidates", lambda: self.fail("已给出候选窗口，不该枚举全桌面")).start()
        patch.object(self.desktop, "get_displays", lambda: []).start()
        patch.object(self.desktop, "get_cursor_location", lambda: (0, 0)).start()
        tree_calls = []
        patch.object(
            self.desktop.tree,
            "get_state",
            lambda active, others, use_dom=False: tree_calls.append((active, others)) or service.TreeState(),
        ).start()
        patch.object(service, "get_current_desktop", lambda: {"id": "0", "name": "Default"}).start()
        patch.object(service, "get_all_desktops", lambda: [{"id": "0", "name": "Default"}]).start()

        state = self.desktop.get_state(use_vision=False, window_filter="目标", _resolved_windows=[target, other])

        self.assertEqual(state.active_window.handle, 3, "第一个候选是目标窗口，与完整采集的 matched[0] 一致")
        self.assertEqual(tree_calls, [(3, [4])], "其余候选按给出顺序进树")
        self.assertIsNone(self.desktop._observed_foreground_handle, "查找不改动模型手里的观察结果")

    def test_without_resolved_windows_the_capture_enumerates_as_before(self):
        foreground = _window("真正的前台", 1)
        target = _window("目标 - 记事本", 2)
        _patch_capture(self.desktop, foreground, target)
        self.desktop.get_state(use_vision=False, window_filter="记事本")
        self.assertEqual(self.desktop._observed_foreground_handle, 1)

    def test_a_new_capture_withdraws_the_labels(self):
        foreground = _window("真正的前台", 1)
        target = _window("目标 - 记事本", 2)
        _patch_capture(self.desktop, foreground, target)
        self.desktop.labels_issued = True
        self.desktop.get_state(use_vision=False, window_filter="记事本")
        self.assertFalse(self.desktop.labels_issued, "新观察结果取代旧的：编号要等带标注的截图再发一次")


class FindLookupTests(unittest.TestCase):
    def setUp(self):
        self.desktop = service.Desktop()
        self.addCleanup(patch.stopall)

    def _capture(self, target):
        seen = {}

        def fake_get_state(**kwargs):
            seen.update(kwargs)
            self.desktop.desktop_state = "查找自己的观察结果"
            self.desktop.labels_issued = False
            self.desktop._observed_foreground_handle = target.handle
            return types.SimpleNamespace(
                tree_state=types.SimpleNamespace(interactive_nodes=[_node("确定"), _node("取消")], truncated=True),
                active_window=target,
                windows=[],
            )

        patch.object(self.desktop, "get_state", fake_get_state).start()
        return seen

    def test_a_lookup_leaves_the_observation_the_model_was_shown_in_place(self):
        shown = object()
        self.desktop.desktop_state = shown
        self.desktop.labels_issued = True
        self.desktop._observed_foreground_handle = 7
        target = _window("目标", 3)
        seen = self._capture(target)
        patch.object(self.desktop, "_fast_window_candidates", lambda window_filter: [target]).start()

        matches, truncated = self.desktop.find_elements("确定", window="目标", exact=True)

        self.assertEqual([match.name for match in matches], ["确定"])
        self.assertTrue(truncated)
        self.assertIs(self.desktop.desktop_state, shown, "查找不换掉模型手里的观察结果")
        self.assertTrue(self.desktop.labels_issued, "上一份带标注快照的编号在查找后照常可用")
        self.assertEqual(self.desktop._observed_foreground_handle, 7)
        self.assertEqual(self.desktop._lookup_windows, [target], "随后 activate_element 提前台用这份窗口清单")
        self.assertEqual(seen["_resolved_windows"], [target])
        self.assertEqual(seen["window_filter"], "目标")

    def test_the_observation_is_restored_when_the_capture_fails(self):
        shown = object()
        self.desktop.desktop_state = shown
        target = _window("目标", 3)
        self._capture(target)

        def no_such_window(**kwargs):
            raise ValueError("没有标题匹配的窗口")

        patch.object(self.desktop, "get_state", no_such_window).start()
        with self.assertRaises(ValueError):
            self.desktop.find_elements("确定", window="目标")
        self.assertIs(self.desktop.desktop_state, shown)

    def test_without_a_window_filter_nothing_is_resolved_up_front(self):
        seen = self._capture(_window("全桌面", 1))
        asked = []
        patch.object(self.desktop, "_fast_window_candidates", lambda window_filter: asked.append(window_filter)).start()
        self.desktop.find_elements("确定", regex=False)
        self.assertEqual(asked, [None], "全桌面查找照旧走完整采集")


# ---- 编号防呆（0.8.9+p5）：没发给过模型的 label 不执行 -----------------------


def _tree_with_one_node():
    node = types.SimpleNamespace(center=types.SimpleNamespace(x=10, y=20))
    return types.SimpleNamespace(interactive_nodes=[node], scrollable_nodes=[])


class LabelGuardTests(unittest.TestCase):
    def setUp(self):
        self.desktop = service.Desktop()
        self.desktop.desktop_state = types.SimpleNamespace(tree_state=_tree_with_one_node())

    def test_labels_are_refused_until_a_numbered_screenshot_was_returned(self):
        self.desktop.labels_issued = False
        with self.assertRaises(service.LabelsNotIssued) as caught:
            self.desktop.get_coordinates_from_label(0)
        self.assertIn("Label 0 cannot be used", str(caught.exception))
        self.assertIn("Close button", str(caught.exception))
        self.assertIn("Nothing was done", str(caught.exception))
        with self.assertRaises(service.LabelsNotIssued):
            self.desktop.get_coordinates_from_labels([0])

    def test_issued_labels_resolve_as_before(self):
        self.desktop.labels_issued = True
        self.assertEqual(self.desktop.get_coordinates_from_label(0), (10, 20))
        self.assertEqual(self.desktop.get_coordinates_from_labels([0]), [(10, 20)])

    def test_without_any_observation_labels_are_refused_too(self):
        self.desktop.desktop_state = None
        with self.assertRaises(service.LabelsNotIssued):
            self.desktop.get_coordinates_from_label(0)


class LabelGuardToolTests(unittest.TestCase):
    def _tools(self, issued):
        desktop = service.Desktop()
        desktop.desktop_state = types.SimpleNamespace(tree_state=_tree_with_one_node())
        desktop.labels_issued = issued
        self.touched = []
        patch.object(desktop, "click", lambda loc, button="left", clicks=1: self.touched.append(loc) or "").start()
        self.addCleanup(patch.stopall)
        return _register(input_tools, desktop)

    def test_click_by_a_guessed_label_does_nothing_and_says_why(self):
        tools = self._tools(issued=False)
        with self.assertRaises(ValueError) as caught:
            tools["Click"](label=0)
        self.assertTrue(str(caught.exception).startswith("Label 0 cannot be used"), str(caught.exception))
        self.assertNotIn("Failed to find element", str(caught.exception))
        self.assertEqual(self.touched, [], "一次都不能点：label 0 在标题栏上就是关闭按钮")

    def test_type_by_a_guessed_label_touches_nothing(self):
        tools = self._tools(issued=False)
        with self.assertRaises(ValueError):
            tools["Type"](text="hello", label=0)
        self.assertEqual(self.touched, [])

    def test_click_by_an_issued_label_still_works(self):
        tools = self._tools(issued=True)
        self.assertEqual(tools["Click"](label=0), "Single left clicked at (10,20).")
        self.assertEqual(self.touched, [[10, 20]])

    def test_input_tools_say_where_labels_come_from(self):
        descriptions = self._tools(issued=True)["__描述__"]
        for name in ("Click", "Type", "Scroll", "Move"):
            self.assertIn("annotated Snapshot screenshot", descriptions[name], name)
            self.assertIn("a guessed label is refused", descriptions[name], name)


class SnapshotLabelsTests(unittest.TestCase):
    def setUp(self):
        self.module = _load_overlay("windows_mcp.tools.snapshot", "tools/snapshot.py")
        self.desktop = service.Desktop()
        self.desktop.labels_issued = False
        self.addCleanup(patch.stopall)

    def _snapshot(self, with_image, **kwargs):
        patch.object(self.module, "capture_desktop_state", lambda *args, **options: {}).start()
        patch.object(self.module, "build_snapshot_response", lambda *args, **options: ["text"] + ([object()] if with_image else [])).start()
        patch.object(self.module, "save_screenshot", lambda data, path: path).start()
        return _register(self.module, self.desktop)["Snapshot"](**kwargs)

    def test_a_numbered_screenshot_makes_labels_usable(self):
        self._snapshot(with_image=True, use_vision=True, window="记事本")
        self.assertTrue(self.desktop.labels_issued)

    def test_a_clean_screenshot_has_no_numbers(self):
        self._snapshot(with_image=True, use_vision=True, use_annotation=False)
        self.assertFalse(self.desktop.labels_issued)

    def test_a_text_only_snapshot_has_no_numbers(self):
        self._snapshot(with_image=False, window="记事本")
        self.assertFalse(self.desktop.labels_issued)

    def test_no_image_in_the_response_keeps_labels_unusable(self):
        self._snapshot(with_image=False, use_vision=True)
        self.assertFalse(self.desktop.labels_issued)

    def test_the_description_says_the_text_tree_has_no_numbers(self):
        description = _register(self.module, self.desktop)["__描述__"]["Snapshot"]
        self.assertIn("no numbers", description)
        self.assertIn("only valid after a Snapshot that returned a numbered screenshot", description)
        self.assertNotIn("Use it when you need element labels", description)


if __name__ == "__main__":
    unittest.main()
