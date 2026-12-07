"""Input tools — Click, Type, Scroll, Move, Shortcut, Wait, WaitFor."""

import json
import logging
import math
import re
import time
from collections.abc import Callable, Iterator
from typing import Any, Literal

from mcp.types import ToolAnnotations
from windows_mcp.desktop.utils import as_bool as _as_bool
from windows_mcp.infrastructure import with_analytics
from fastmcp import Context

logger = logging.getLogger(__name__)

WaitForCondition = Literal[
    "text_exists",
    "active_window",
    "element_exists",
    "element_enabled",
    "focused_element",
]


def _resolve_label(desktop: Any, label: int) -> list[int]:
    """Resolve a UI element label to screen coordinates."""
    if desktop.desktop_state is None:
        raise ValueError("Desktop state is empty. Please call Snapshot first.")
    try:
        return list(desktop.get_coordinates_from_label(label))
    except Exception as e:
        if getattr(e, "labels_not_issued", False):
            # 编号没发给过模型（desktop.service.LabelsNotIssued，本地补丁 0.8.9+p5）：原话转达。
            raise ValueError(str(e)) from e
        raise ValueError(f"Failed to find element with label {label}: {e}")


# label= 的依据（本地补丁 0.8.9+p5）：编号只画在带标注的截图上，Snapshot 的文本树里没有。
# 不说明这一点，模型会从文本树里「猜」一个编号——猜 0 在标题栏上就是关闭按钮。
_LABEL_HELP = (
    " label is the number drawn on an annotated Snapshot screenshot (use_vision=True); the "
    "Snapshot text lists names and coordinates but no numbers, so without such a screenshot "
    "use Find or loc= — a guessed label is refused."
)


def _validate_finite_number(value: object, name: str) -> None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f"{name} must be a finite number")


def _as_loc(value: list | str | None) -> list | None:
    """Coerce a JSON-stringified list back to a list.

    Claude Desktop strips anyOf schemas and the model serializes lists as
    strings (e.g. '[100, 200]'). Parsing here keeps the tools working.
    """
    if value is None or isinstance(value, list):
        return value
    return json.loads(value)


# One optional leading sign followed by decimal digits — exactly what int()
# accepts. `.lstrip("+-").isdigit()` used to strip *any* run of signs, so
# "+-5"/"--5" passed the check and then int() raised a confusing low-level
# error instead of the intended message; `.isdigit()` also accepts digits
# int() rejects (e.g. the superscript "²").
_SIGNED_INT_RE = re.compile(r"^[+-]?\d+$")


def _as_point(value: object, name: str) -> list[int]:
    if not isinstance(value, list) or len(value) != 2:
        raise ValueError(f"{name} must be a list of exactly 2 integers [x, y]")
    parsed = []
    for item in value:
        if isinstance(item, bool):
            raise ValueError(f"{name} must contain integers, not booleans")
        if isinstance(item, int):
            parsed.append(item)
            continue
        if isinstance(item, str):
            stripped = item.strip()
            if _SIGNED_INT_RE.match(stripped):
                parsed.append(int(stripped))
                continue
        raise ValueError(f"{name} must contain exactly 2 integers")
    return parsed


def _text_matches(value: object | None, expected: str | None) -> bool:
    if expected is None:
        return True
    if value is None:
        return False
    return expected.casefold() in str(value).casefold()


def _metadata_text_matches(metadata: dict[str, object], expected: str | None) -> bool:
    return any(_text_matches(value, expected) for value in metadata.values())


def _iter_nodes(desktop_state: Any) -> Iterator[Any]:
    tree_state = getattr(desktop_state, "tree_state", None)
    if tree_state is None:
        return
    yield from getattr(tree_state, "interactive_nodes", [])
    yield from getattr(tree_state, "scrollable_nodes", [])


def _iter_text_sources(desktop_state: Any) -> Iterator[object]:
    active_window = getattr(desktop_state, "active_window", None)
    if active_window is not None:
        yield active_window.name

    for window in getattr(desktop_state, "windows", []):
        yield window.name

    tree_state = getattr(desktop_state, "tree_state", None)
    if tree_state is None:
        return

    for node in _iter_nodes(desktop_state):
        yield node.name
        yield node.control_type
        yield node.window_name
        for value in getattr(node, "metadata", {}).values():
            yield value

    for node in getattr(tree_state, "dom_informative_nodes", []):
        yield getattr(node, "text", "")


def _node_matches(node: Any, text: str | None, window_name: str | None) -> bool:
    metadata: dict[str, object] = getattr(node, "metadata", {})
    return (
        _text_matches(getattr(node, "name", ""), text)
        or _text_matches(getattr(node, "control_type", ""), text)
        or _metadata_text_matches(metadata, text)
    ) and _text_matches(getattr(node, "window_name", ""), window_name)


def _matches_wait_condition(
    desktop_state: Any,
    condition: WaitForCondition,
    text: str | None,
    window_name: str | None,
) -> tuple[bool, str]:
    if condition == "text_exists":
        for source in _iter_text_sources(desktop_state):
            if _text_matches(source, text):
                return True, f"text {text!r} appeared"
        return False, f"text {text!r} was absent"

    if condition == "active_window":
        expected = window_name or text
        active_window = getattr(desktop_state, "active_window", None)
        active_name = active_window.name if active_window else ""
        if _text_matches(active_name, expected):
            return True, f"active window matched {active_name!r}"
        return False, f"active window was {active_name!r}"

    if condition in {"element_exists", "element_enabled"}:
        for node in _iter_nodes(desktop_state):
            if _node_matches(node, text, window_name):
                return True, f"element matched {getattr(node, 'name', '')!r}"
        return False, "matching element was absent"

    if condition == "focused_element":
        for node in _iter_nodes(desktop_state):
            metadata = getattr(node, "metadata", {})
            if metadata.get("has_focused") and _node_matches(node, text, window_name):
                return True, f"focused element matched {getattr(node, 'name', '')!r}"
        return False, "matching focused element was absent"

    raise ValueError(f"Unsupported WaitFor condition: {condition}")


# --- 本地补丁（0.8.9+p4）：active_window 不再每轮建整棵控件树 -------------------------
# 这个条件的判定只用到前台窗口的标题，上游却每轮走完整的 get_state()：枚举全桌面窗口、
# 逐个读 UIA 元数据、再建树（本机实测一轮 0.4–1 秒），interval=0.25 实际上从未生效。
# 标题分两层取，前一层定不了才走下一层：
#   native —— Win32 前台句柄与原生标题，不进 UIA，也就可以在前台窗口正在启动、还不响应
#             消息时照常轮询；
#   uia    —— 只读前台窗口这一个元素的名称（get_active_window_name）。原生标题为空、读取
#             期间前台正在切换，或原生标题对不上时用它：少数窗口的 UIA 名称与原生标题
#             不同，而模型手里的名字来自 UIA（Snapshot / WaitFor 的回显）。
# 声明要 DOM 的调用（use_dom=True）照旧走完整采集，观察结果里得有 DOM 节点。
_ACTIVE_WINDOW_UIA_RECHECK_S = 1.0

_LABELS_DROPPED_NOTE = (
    " Element labels from the earlier Snapshot are no longer valid: the foreground window"
    " changed since it was taken. Call Snapshot again before Click / Type / Scroll with label=."
)


def _active_window_detail(matched: bool, name: str) -> tuple[bool, str]:
    # 与 _matches_wait_condition 的 active_window 分支逐字一致。
    if matched:
        return True, f"active window matched {name!r}"
    return False, f"active window was {name!r}"


def _poll_active_window(
    desktop: Any, expected: str, *, recheck: bool
) -> tuple[bool, str, str]:
    """One active_window check that builds no tree.

    Returns ``(matched, detail, source)``. ``source`` says which layer produced
    the name the verdict rests on: ``native`` (Win32 title only), ``native+uia``
    (native decided, UIA agreed) or ``uia`` (UIA named the window). ``recheck``
    asks for the UIA cross-check when the native title does not match.
    """
    handle, title, changing = desktop.probe_foreground_title()
    if handle is None:
        # 没有前台窗口：空句柄、桌面前台（Progman）、排除进程名单里的窗口。
        return False, "active window was ''", "native"
    if not changing and title:
        native = _active_window_detail(_text_matches(title, expected), title)
        if native[0] or not recheck:
            return (*native, "native")
        name = desktop.get_active_window_name()
        if name is None or not _text_matches(name, expected):
            return (*native, "native+uia")
        return (*_active_window_detail(True, name), "uia")
    # 原生层定不了：标题为空，或读取期间前台正在切换。
    name = desktop.get_active_window_name()
    matched = name is not None and _text_matches(name, expected)
    return (*_active_window_detail(matched, name or ""), "uia")


def _labels_note(desktop: Any) -> str:
    if not desktop.drop_stale_observation():
        return ""
    return _LABELS_DROPPED_NOTE


def _validate_wait_for_args(
    condition: str,
    text: str | None,
    window_name: str | None,
    timeout: float,
    interval: float,
) -> WaitForCondition:
    _validate_finite_number(timeout, "timeout")
    _validate_finite_number(interval, "interval")

    normalized = condition.strip().lower().replace("-", "_")
    aliases = {
        "text": "text_exists",
        "window": "active_window",
        "element": "element_exists",
        "enabled": "element_enabled",
        "focused": "focused_element",
    }
    normalized = aliases.get(normalized, normalized)
    valid_conditions = {
        "text_exists",
        "active_window",
        "element_exists",
        "element_enabled",
        "focused_element",
    }
    if normalized not in valid_conditions:
        raise ValueError(
            "condition must be one of: text_exists, active_window, element_exists, "
            "element_enabled, focused_element"
        )

    if timeout <= 0 or timeout > 120:
        raise ValueError("timeout must be greater than 0 and at most 120 seconds")
    if interval <= 0 or interval > 5:
        raise ValueError("interval must be greater than 0 and at most 5 seconds")

    if normalized == "text_exists" and not text:
        raise ValueError("text is required when condition is text_exists")
    if normalized == "active_window" and not (text or window_name):
        raise ValueError("text or window_name is required when condition is active_window")
    if normalized in {"element_exists", "element_enabled"} and not (text or window_name):
        raise ValueError(
            "text or window_name is required when condition is element_exists or element_enabled"
        )

    return normalized


def register(
    mcp: Any,
    *,
    get_desktop: Callable[[], Any],
    get_analytics: Callable[[], Any],
) -> None:
    @mcp.tool(
        name="Click",
        description=(
            "Performs mouse clicks at specified coordinates [x, y] or passing a UI element's label/id. "
            "Supports button types: 'left' for selection/activation, 'right' for context menus, 'middle'. "
            "Supports clicks: 0=hover only (no click), 1=single click (select/focus), 2=double click (open/activate). "
            "Provide either loc or label." + _LABEL_HELP
        ),
        annotations=ToolAnnotations(
            title="Click",
            readOnlyHint=False,
            destructiveHint=True,
            idempotentHint=False,
            openWorldHint=False,
        ),
    )
    @with_analytics(get_analytics(), "Click-Tool", run_sync_in_thread=False)
    def click_tool(
        loc: list[int] | str | None = None,
        label: int | None = None,
        button: Literal["left", "right", "middle"] = "left",
        clicks: int = 1,
        ctx: Context = None,
    ) -> str:
        desktop = get_desktop()
        loc = _as_loc(loc)
        if loc is None and label is None:
            raise ValueError("Either loc or label must be provided.")
        # For a negative count Desktop.click() made one left click, or no right or
        # middle click, and the reply began with "None".
        if clicks < 0:
            raise ValueError("clicks must be 0 or more")
        if label is not None:
            loc = _resolve_label(desktop, label)
        if len(loc) != 2:
            raise ValueError("Location must be a list of exactly 2 integers [x, y]")
        x, y = loc[0], loc[1]
        warning = desktop.click(loc=loc, button=button, clicks=clicks)
        num_clicks = {0: "Hover", 1: "Single", 2: "Double", 3: "Triple"}
        answer = f"{num_clicks.get(clicks, f'{clicks}x')} {button} clicked at ({x},{y})."
        # A click at a disabled window is dropped by Windows, so say what blocked it.
        return f"{answer} {warning}" if warning else answer

    @mcp.tool(
        name="Type",
        description="Types text at specified coordinates [x, y] or passing a UI element's label/id. Set clear=True to clear existing text first (Home, Shift+End, Backspace; never Ctrl+A, which many apps treat as 'mark every record'), False to append. The answer says how the field was cleared and what it reads back when the field exposes its text, and warns when focus moved away while typing (e.g. a message box took the keystrokes). Set press_enter=True to submit after typing. Set caret_position to 'start' or 'end' to type at the beginning or end of the field (Home/End; Ctrl+Home/Ctrl+End when the clicked field is a document or a native multi-line edit box, so the whole text rather than the clicked line), or 'idle' (default) to type where the click put the caret. Provide either loc or label, or omit both to type into the element that already has keyboard focus (address bars reached with Ctrl+L, fields a previous action focused, dialogs that took focus on open) — no click, and no clipboard round-trip. clear and press_enter accept only true or false. An empty text types nothing, so combine it with clear=True to just empty a field." + _LABEL_HELP,
        annotations=ToolAnnotations(
            title="Type",
            readOnlyHint=False,
            destructiveHint=True,
            idempotentHint=False,
            openWorldHint=False,
        ),
    )
    @with_analytics(get_analytics(), "Type-Tool", run_sync_in_thread=False)
    def type_tool(
        text: str,
        loc: list[int] | str | None = None,
        label: int | None = None,
        clear: bool | str = False,
        caret_position: Literal["start", "idle", "end"] = "idle",
        press_enter: bool | str = False,
        ctx: Context = None,
    ) -> str:
        desktop = get_desktop()
        loc = _as_loc(loc)
        clear = _as_bool(clear, "clear")
        press_enter = _as_bool(press_enter, "press_enter")
        if loc is None and label is None:
            # --- 本地补丁（0.8.9+p2）：不给坐标就输到当前焦点 -----------------------
            # 地址栏已 Ctrl+L 聚焦、对话框刚抢到焦点、上一步刚点过的输入框——这些
            # 场景本不该再要求坐标：点击会移动焦点，剪贴板粘贴又会污染用户剪贴板。
            note = desktop.type_focused(
                text=text,
                caret_position=caret_position,
                clear=clear,
                press_enter=press_enter,
            )
            result = "Typed into the focused element."
            return f"{result} {note}" if isinstance(note, str) and note else result
        if label is not None:
            loc = _resolve_label(desktop, label)
        if len(loc) != 2:
            raise ValueError("Location must be a list of exactly 2 integers [x, y]")
        x, y = loc[0], loc[1]
        note = desktop.type(
            loc=loc,
            text=text,
            caret_position=caret_position,
            clear=clear,
            press_enter=press_enter,
        )
        result = f"Typed {text} at ({x},{y})."
        return f"{result} {note}" if isinstance(note, str) and note else result

    @mcp.tool(
        name="Scroll",
        description="Scrolls at coordinates [x, y], a UI element's label/id, or current mouse position if loc=None. Type: vertical (default) or horizontal. Direction: up/down for vertical, left/right for horizontal. wheel_times controls amount (1 wheel ≈ 3-5 lines). Use for navigating long content, lists, and web pages." + _LABEL_HELP,
        annotations=ToolAnnotations(
            title="Scroll",
            readOnlyHint=False,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
    )
    @with_analytics(get_analytics(), "Scroll-Tool", run_sync_in_thread=False)
    def scroll_tool(
        loc: list[int] | str | None = None,
        label: int | None = None,
        type: Literal["horizontal", "vertical"] = "vertical",
        direction: Literal["up", "down", "left", "right"] = "down",
        wheel_times: int = 1,
        ctx: Context = None,
    ) -> str:
        desktop = get_desktop()
        loc = _as_loc(loc)
        if label is not None:
            loc = _resolve_label(desktop, label)
        if loc and len(loc) != 2:
            raise ValueError("Location must be a list of exactly 2 integers [x, y]")
        desktop.scroll(loc, type, direction, wheel_times)
        # The conditional used to cover the whole message, so a scroll at the
        # mouse position (loc=None) answered with an empty string.
        where = f"({loc[0]},{loc[1]})" if loc else "the current mouse position"
        return f"Scrolled {type} {direction} by {wheel_times} wheel times at {where}."

    @mcp.tool(
        name="Move",
        description=(
            "Moves mouse cursor to coordinates [x, y] or passing a UI element's label/id. "
            "Set drag=True to perform a drag-and-drop operation from the current mouse position "
            "to the target coordinates, or provide from_loc=[x, y] to make the drag explicit-start "
            "and atomic in one tool call. Optional duration controls bounded intermediate movement. "
            "Default (drag=False) is a simple cursor move (hover). "
            "Drag uses synthesized mouse input, which XAML shell surfaces such as Start menu "
            "tiles and pinned taskbar buttons ignore: there the drag does nothing even though "
            "the call succeeds, so use their context-menu commands (for example Move to front) "
            "instead and check the result with a Screenshot. "
            "Provide either loc or label." + _LABEL_HELP
        ),
        annotations=ToolAnnotations(
            title="Move",
            readOnlyHint=False,
            destructiveHint=True,
            idempotentHint=False,
            openWorldHint=False,
        ),
    )
    @with_analytics(get_analytics(), "Move-Tool", run_sync_in_thread=False)
    def move_tool(
        loc: list[int] | str | None = None,
        label: int | None = None,
        drag: bool | str = False,
        from_loc: list[int] | str | None = None,
        duration: float | int | str | None = None,
        ctx: Context = None,
    ) -> str:
        desktop = get_desktop()
        loc = _as_loc(loc)
        from_loc = _as_loc(from_loc)
        drag = _as_bool(drag, "drag")
        if loc is None and label is None:
            raise ValueError("Either loc or label must be provided.")
        if label is not None:
            loc = _resolve_label(desktop, label)
        if not isinstance(loc, list) or len(loc) != 2:
            raise ValueError("loc must be a list of exactly 2 integers [x, y]")
        if from_loc is not None and (not isinstance(from_loc, list) or len(from_loc) != 2):
            raise ValueError("from_loc must be a list of exactly 2 integers [x, y]")
        has_drag_only_options = any(
            value is not None
            for value in (
                from_loc,
                duration,
            )
        )
        if has_drag_only_options and not drag:
            raise ValueError("from_loc and duration require drag=True")
        if drag:
            loc = _as_point(loc, "loc")
            if from_loc is not None:
                from_loc = _as_point(from_loc, "from_loc")
        x, y = loc[0], loc[1]
        if drag:
            result = desktop.drag(
                loc,
                from_loc=from_loc,
                duration=duration,
            )
            start_x, start_y = result["start"]
            effective_duration = result["duration"]
            if effective_duration is None:
                return f"Dragged from ({start_x},{start_y}) to ({x},{y})."
            return (
                f"Dragged from ({start_x},{start_y}) to ({x},{y}) "
                f"over {effective_duration:.3f} seconds."
            )
        else:
            desktop.move(loc)
            return f"Moved the mouse pointer to ({x},{y})."

    @mcp.tool(
        name="Shortcut",
        description='Executes keyboard shortcuts using key combinations separated by +. Examples: "ctrl+c" (copy), "ctrl+v" (paste), "alt+tab" (switch apps), "win+r" (Run dialog), "win" (Start menu), "ctrl+shift+esc" (Task Manager). Use for quick actions and system commands.',
        annotations=ToolAnnotations(
            title="Shortcut",
            readOnlyHint=False,
            destructiveHint=True,
            idempotentHint=False,
            openWorldHint=False,
        ),
    )
    @with_analytics(get_analytics(), "Shortcut-Tool")
    def shortcut_tool(shortcut: str, ctx: Context = None):
        get_desktop().shortcut(shortcut)
        return f"Pressed {shortcut}."

    @mcp.tool(
        name="Wait",
        description="Pauses execution for specified duration in seconds. Use when waiting for: applications to launch/load, UI animations to complete, page content to render, dialogs to appear, or between rapid actions. Helps ensure UI is ready before next interaction.",
        annotations=ToolAnnotations(
            title="Wait",
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
    )
    @with_analytics(get_analytics(), "Wait-Tool")
    def wait_tool(duration: int, ctx: Context = None) -> str:
        time.sleep(duration)
        return f"Waited for {duration} seconds."

    @mcp.tool(
        name="WaitFor",
        description=(
            "Waits until a UI condition is satisfied, polling inside the tool to avoid repeated "
            "Snapshot calls. Conditions: active_window, text_exists, element_exists, "
            "element_enabled, focused_element. active_window is the cheapest: it reads the "
            "foreground window title without walking the accessibility tree, so use it (rather "
            "than calling Snapshot in a loop) to wait for a window to come to the front. Provide "
            "text and/or window_name depending on the condition; both are matched as "
            "case-insensitive substrings. Set use_dom=True for browser DOM text. active_window "
            "only reports the match and does not refresh element labels: when the foreground "
            "window changed during the wait, call Snapshot again before Click / Type / Scroll "
            "with label=."
        ),
        annotations=ToolAnnotations(
            title="WaitFor",
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
    )
    @with_analytics(get_analytics(), "WaitFor-Tool", run_sync_in_thread=False)
    def wait_for_tool(
        condition: str,
        text: str | None = None,
        window_name: str | None = None,
        timeout: float = 10.0,
        interval: float = 0.25,
        use_dom: bool | str = False,
        ctx: Context = None,
    ) -> str:
        normalized = _validate_wait_for_args(
            condition=condition,
            text=text,
            window_name=window_name,
            timeout=timeout,
            interval=interval,
        )
        desktop = get_desktop()
        use_dom_bool = _as_bool(use_dom, "use_dom")
        started_at = time.monotonic()
        deadline = started_at + timeout
        attempts = 0
        last_detail = "condition was not evaluated"
        title_only = normalized == "active_window" and not use_dom_bool
        expected = window_name or text
        uia_checked_at: float | None = None
        sources: dict[str, int] = {}

        def satisfied() -> str:
            elapsed = time.monotonic() - started_at
            message = (
                f"WaitFor condition '{normalized}' satisfied after "
                f"{elapsed:.2f}s and {attempts} attempt(s): {last_detail}."
            )
            return message + (_labels_note(desktop) if title_only else "")

        def report(outcome: str) -> None:
            # 每次等待一行：哪一层给出的结论、各层各判了几轮（对照快速路径的命中率）。
            if title_only:
                logger.info(
                    "WaitFor active_window %s: polls=%d sources=%s", outcome, attempts, sources
                )

        while True:
            attempts += 1
            recheck = False
            if title_only:
                # 原生标题对不上时按固定节奏用 UIA 复核，第一轮与超时前各必查一次：
                # 少数窗口的 UIA 名称与原生标题不同，只看原生标题会一直等到超时。
                now = time.monotonic()
                recheck = (
                    uia_checked_at is None or now - uia_checked_at >= _ACTIVE_WINDOW_UIA_RECHECK_S
                )
                if recheck:
                    uia_checked_at = now
                matched, last_detail, source = _poll_active_window(
                    desktop, expected, recheck=recheck
                )
                sources[source] = sources.get(source, 0) + 1
            else:
                desktop_state = desktop.get_state(
                    use_vision=False,
                    use_dom=use_dom_bool,
                    use_ui_tree=True,
                    use_annotation=False,
                )
                matched, last_detail = _matches_wait_condition(
                    desktop_state=desktop_state,
                    condition=normalized,
                    text=text,
                    window_name=window_name,
                )
            if matched:
                report("satisfied")
                return satisfied()

            remaining = deadline - time.monotonic()
            if remaining <= 0:
                if title_only and not recheck:
                    # 超时结论要有与 UIA 层同据的最后一次判定。
                    matched, last_detail, source = _poll_active_window(
                        desktop, expected, recheck=True
                    )
                    sources[source] = sources.get(source, 0) + 1
                    if matched:
                        report("satisfied")
                        return satisfied()
                report("timed out")
                raise TimeoutError(
                    f"Timed out after {timeout:.2f}s waiting for '{normalized}': {last_detail}."
                    + (_labels_note(desktop) if title_only else "")
                )
            time.sleep(min(interval, remaining))
