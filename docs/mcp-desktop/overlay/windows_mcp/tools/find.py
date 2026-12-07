"""Find tool — locate interactive elements by name and act on them (local patch).

Added in 0.8.9+p2. Why not CSS selectors / CDP: Chrome 136+ refuses to open
--remote-debugging-port on the default user-data-dir, so CDP would require a
separate profile and lose the user's logged-in session. Matching on the visible
name covers the common case at zero cost and without restarting the browser.

Since 0.8.9+p4 an ambiguous query no longer clicks: with several matches and no
``nth``, the tool lists the candidates and leaves the screen alone. Acting on
"the first match" silently picked by traversal order is how an OK button turns
into its neighbour's Cancel.
"""

from mcp.types import ToolAnnotations
from windows_mcp.desktop.utils import as_bool as _as_bool
from windows_mcp.infrastructure import with_analytics
from fastmcp import Context


def _format_matches(matches) -> list[str]:
    lines = []
    for index, node in enumerate(matches):
        lines.append(
            f"  [{index}] {node.name!r} <{node.control_type}> "
            f"at ({int(node.center.x)},{int(node.center.y)})"
            + (f" in {node.window_name!r}" if node.window_name else "")
        )
    return lines


def _ambiguous_result(query: str, matches, action: str, limit: int) -> str:
    # limit 截断了匹配列表时如实说明：候选可能不止列出的这些。
    more = " (cut by limit; there may be more)" if len(matches) >= limit else ""
    verb = "typed" if action == "type" else "clicked"
    return (
        f"Ambiguous match: {len(matches)} interactive elements match {query!r}{more}. "
        f"nth was not given, so nothing was {verb}. Choose with nth=<index>, or narrow the "
        "query down (exact=true, a longer name, window=<title regex>):\n"
        + "\n".join(_format_matches(matches)) + "\n"
        + _INDEX_NOTE
    )


# 候选列表用 [0]、[1] 编号，模型会把这个序号当成元素编号去 Click(label=0)——在原生窗口里
# 0 号是标题栏的关闭按钮（0.8.9+p5 起没下发过编号的 label= 会被拒，但每一被拒都要多花一轮）。
# 本地补丁（0.8.9+p5）：列表末尾说明序号的用途。
_INDEX_NOTE = (
    "The [n] indexes are for Find's nth=, not element labels: label= is the number drawn on an "
    "annotated Snapshot screenshot, not this list. To act on a match, call Find again with "
    "action='click' (or 'type'), adding nth=<index> when there are several."
)


def register(mcp, *, get_desktop, get_analytics):
    @mcp.tool(
        name="Find",
        description=(
            "Locate interactive elements by their visible name/label and act on them. "
            "Preferred over Snapshot when the window and the control's name are already "
            "known: no accessibility-tree round-trip and no guessing coordinates. "
            "Keywords: find, locate, search element, click button by text, fill field by "
            "label. query matches the control's name as a case-insensitive substring by "
            "default (set exact=true for a full match, regex=true for a regular "
            "expression). Set window to a title regex to search one window instead of the "
            "whole desktop. action='list' (default) returns the matches with coordinates "
            "and their indexes (for nth=; they are not element labels for label=). 'click' "
            "activates the match and clicks its center, "
            "bringing its window to the front first when needed; 'type' does the same then "
            "types text into it. With several matches, 'click' and 'type' act only when "
            "nth picks one; otherwise nothing is clicked and the candidates are returned "
            "instead. Narrow the query (exact=true, a longer name), pass window=, or call "
            "again with nth. For buttons that cannot be undone (delete, send, confirm, "
            "pay), list first and act only when the match is unique."
        ),
        annotations=ToolAnnotations(
            title="Find",
            readOnlyHint=False,
            destructiveHint=True,
            idempotentHint=False,
            openWorldHint=False,
        ),
    )
    @with_analytics(get_analytics(), "Find-Tool", run_sync_in_thread=False)
    def find_tool(
        query: str,
        action: str = "list",
        text: str | None = None,
        nth: int | None = None,
        exact: bool | str = False,
        regex: bool | str = False,
        window: str | None = None,
        limit: int = 20,
        ctx: Context = None,
    ) -> str:
        desktop = get_desktop()
        exact = _as_bool(exact, "exact")
        regex = _as_bool(regex, "regex")
        action = (action or "list").strip().lower()
        if action not in ("list", "click", "type"):
            raise ValueError("action must be list, click or type")
        if action == "type" and text is None:
            raise ValueError("action='type' requires text")
        # nth 显式传了才算选定其中一个（nth=0 也算显式）。默认 None 不选。
        nth_given = nth is not None and not (isinstance(nth, str) and not nth.strip())
        try:
            limit_value = max(1, min(int(limit), 50))
            nth_value = int(nth) if nth_given else 0
        except (TypeError, ValueError):
            raise ValueError("limit and nth must be integers")
        matches, truncated = desktop.find_elements(
            query,
            regex=regex,
            exact=exact,
            window=window,
            limit=limit_value,
        )
        if not matches:
            hint = ". Try a shorter query, regex=true, or call Snapshot to see the names."
            if truncated and not window:
                # 元素预算（默认 500）会先把无关窗口的元素装进来，目标窗口可能根本没被走到。
                # 说清这一点，否则「无匹配」会被误当成「页面里没这个东西」（审查 M1）。
                hint = (
                    ". The element tree was truncated by the element budget, so the target may"
                    " simply not have been walked: pass window=<title regex> to search one window."
                )
            return f"No interactive element matches {query!r}" + (
                f" in window {window!r}" if window else ""
            ) + hint
        if action == "list":
            return "\n".join([
                f"{len(matches)} match(es) for {query!r}:", *_format_matches(matches), _INDEX_NOTE,
            ])

        if len(matches) > 1 and not nth_given:
            # 同名控件不止一个时不点：点哪一个取决于树的遍历顺序，模型既没选过也无从核对。
            return _ambiguous_result(query, matches, action, limit_value)

        if nth_value < 0 or nth_value >= len(matches):
            raise ValueError(
                f"nth={nth_value} is out of range: {len(matches)} match(es) found (0-based)"
            )
        target = matches[nth_value]
        note = desktop.activate_element(target)
        if action == "type":
            typed = desktop.type_focused(text, press_enter=False)
            return f"Typed into {target.name!r}: {note}" + (f" {typed}" if typed else "")
        return note


