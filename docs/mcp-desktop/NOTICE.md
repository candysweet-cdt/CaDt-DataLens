# 内置桌面控制组件（windows-mcp）说明

本目录随 CaDt-DataLens 分发的桌面控制组件，供「应用页面 → 外部工具 → 桌面控制」在用户机器上
释放与安装。**已对上游做本地补丁**（见下表），不是原样分发。

| 项 | 值 |
|---|---|
| 上游项目 | windows-mcp |
| 上游版本 | 0.8.9（MIT License，原许可全文在 wheel 内 `windows_mcp-0.8.9.dist-info/licenses/LICENSE.md`） |
| 本地版本 | **0.8.9+p5**（PEP 440 本地版本号，标明有本地改动） |
| 基线（未改动原版） | `vendor/windows_mcp-0.8.9-py3-none-any.whl` / sha256 `e90e5b02b3e545991f203ce93cefb436a326861657968591653fa254105dc85d` |
| 发行产物（随 exe 内嵌） | `windows_mcp-0.8.9+p5-py3-none-any.whl` / sha256 `f1613fe6c1479d9a9b05074785e41ce70eefad167871485429cf728ce5a78f12` |
| 打包方式 | `uv run python tools/pack-desktop-wheel.py`（基线 + overlay → 重算 RECORD → 新 wheel） |

## 本地改动（0.8.9 → 0.8.9+p5）

`overlay/` 下 6 个文件覆盖到基线，其中 `tools/find.py` 是**新增文件**（基线里没有同名路径时打包脚本
按新增处理，并打印出来）：

| 文件 | 改动 |
|---|---|
| `windows_mcp/desktop/service.py` | ① `get_state` 新增 `window_filter`：按窗口标题**正则**挑出目标窗口，只对它建树并把截图裁到该窗口矩形（显式 `region` 仍优先）；可以由调用方直接给候选窗口（`_resolved_windows`），给了就不再枚举全桌面。② `type()` 拆出 `_type_into()`，新增 `type_focused()`：不点击、直接往当前焦点输入。③ 新增 `find_elements()` / `activate_element()`：按名字/文本匹配交互元素并点击（属后台窗口时先激活再点一次）；`find_elements` 不换掉模型手里的观察结果。④ 新增 `probe_foreground_title()` / `get_active_window_name()` / `drop_stale_observation()`，并在 `get_state` 里记下取观察结果时的真实前台窗口（供 `WaitFor` 的快速路径用）。⑤ 新增 `LabelsNotIssued`：元素编号只在带标注的截图发出之后才可用，`get_coordinates_from_label(s)` 先核对。⑥ 新增 `_fast_window_candidates()`（原生标题筛候选窗口，对不上就回退完整采集）、`_window_from_handle()`（从 `get_windows()` 拆出单个窗口的筛选规则）与自检计数。 |
| `windows_mcp/tools/_snapshot_helpers.py` | `capture_desktop_state` 透传 `window` → `window_filter`。 |
| `windows_mcp/tools/snapshot.py` | `Snapshot` 新增 `window` 参数（描述写清用法与「region 优先」）；描述去掉「操作前必须先调用」一句，`Screenshot` 描述补上适用场景。描述写明文本树里**没有编号**、`label=` 只在返回带标注截图之后才有效；返回带标注截图时把这份观察结果标记为「已下发编号」。 |
| `windows_mcp/tools/input.py` | `Type` 的 `loc` / `label` **都省略**时改走 `type_focused()`；描述同步。`WaitFor(active_window)` 先用 Win32 读前台标题，不再每轮建树。`Click` / `Type` / `Scroll` / `Move` 的描述补上 `label` 的依据；编号没下发过时把拒绝的原因原话转达。 |
| `windows_mcp/tools/__init__.py` | 注册新模块 `find`（工具数 21 → 22）。 |
| `windows_mcp/tools/find.py` | **新工具 `Find`**：`query`（子串，可 `exact` / `regex`）+ `action=list\|click\|type` + `nth` + `window` + `limit`。匹配不唯一且没给 `nth` 时不点击，返回候选列表。列表末尾说明 `[n]` 是给 `nth=` 的序号、不是元素编号（模型会把序号当编号去点）。 |

### 这些改动各自解决了什么（前三条是实机跑任务踩到的，第四条来自实测与代码核对）

1. **`Snapshot(window=…)`** —— 同时开着几十个窗口时，无关窗口的元素会先把元素预算（默认 500 条）
   吃满，真正想看的窗口反被截断，只能反复 `region` 盲猜坐标。
2. **`Type` 不给坐标** —— 地址栏已 `Ctrl+L` 聚焦，却必须先把文本写进剪贴板再 `Ctrl+V`：多两步往返，
   还污染用户剪贴板。
3. **`Find(query, action='click')`** —— 要点头部的按钮 / 卡片 / 某一行，只能先 `Snapshot` 拿编号再
   `Click(label=N)`，或截图目测坐标。`Find` 直接按可见文字定位并点击，省掉一次全量快照。
4. **`Find` 的歧义防呆与 `WaitFor(active_window)` 的快速路径（+p4）** —— `Find` 匹配到多个同名控件时
   原先直接点第一个，点哪一个取决于树的遍历顺序，模型既没选过也无从核对；`WaitFor` 每轮轮询都走
   完整的 `get_state()`（枚举全桌面窗口、逐个读 UIA 元数据、建树），等一个已经在台前的窗口也要
   0.4–1 秒，`interval=0.25` 实际上从未生效。方案与实测见 `docs/finished-plans/desktop-mcp-performance.md`。
5. **编号防呆与 `Find` 的免枚举定位（+p5）** —— 上游的元素编号只画在带标注的截图上，`Snapshot` 的
   文本树里只有名称和坐标；模型照着文本树「猜」一个编号时，`label=0` 解析到的是窗口标题栏的
   **关闭按钮**（真实模型驱动下多次把关着的测试窗口直接关掉）。现在没下发过编号的 `label=` 一律拒绝、
   什么也不做，并在回包里指路。`Find` 带 `window=` 时原先也要先把全桌面候选窗口的 UIA 元数据读一遍
   （12-06 实测约 65 ms）才按标题筛选，现在先用原生标题筛出候选，只对候选读元数据；任何一处
   对不上就回到完整采集。实测数据见同一份方案的第 6 节。

`WaitFor(active_window)` 的分层规则（`tools/input.py` 的 `_poll_active_window`）：

- **native**：Win32 前台句柄 + 原生标题，不进 UIA。前台为空句柄、桌面（`Progman`）或在排除进程名单里，
  等同于「没有活动窗口」。
- **uia**：原生标题为空、读取期间前台在切换，或原生标题对不上时，只读前台窗口这一个 UIA 元素的名称
  （`get_active_window(windows=[])`，名称、空句柄重试与「没有活动窗口」的规则与完整采集一致）。原生标题
  对不上时按 1 秒节奏复核，第一轮与超时前必查——少数窗口的 UIA 名称与原生标题不同，而模型手里的名字
  来自 UIA。
- `use_dom=True` 照旧走完整采集。
- 快速路径**不刷新元素编号**。等待结束时前台窗口与取上一份观察结果时不同，那份观察结果作废（按编号的
  工具会报「请先 Snapshot」），回包里附一句说明；前台没换时保留，`Snapshot(use_vision=True) → WaitFor →
  Click(label=…)` 仍一次到位。

不传新参数时 `Snapshot` / `Type` / `WaitFor` 的其他条件与 0.8.9 完全一致。有三处行为变化：`Find` 匹配
不唯一且未给 `nth` 时不再点击；`WaitFor(active_window)` 不再把元素编号刷成最新一轮的树；没下发过编号的
`label=` 被拒绝。

元素编号的规则（`desktop/service.py` 的 `LabelsNotIssued`）：`Click` / `Type` / `Scroll` / `Move` 传 `label=`
时，当前观察结果必须来自一次**返回了带标注截图**的 `Snapshot`（`use_vision=True`，`use_annotation` 保持
默认），否则拒绝执行。`Find` 不换掉模型手里的观察结果，带标注快照之后隔着一次 `Find` 编号照常可用；
只拿过文本快照时，`Find` 之后编号仍然不可用。

`Find` 选窗的快慢路径（`desktop/service.py` 的 `_fast_window_candidates`）：

- 带 `window=` 时先按**原生标题**筛顶层窗口，只对标题匹配的窗口（和前台窗口）读 UIA 元数据，筛选规则与
  `get_windows()` 是同一段代码（`_window_from_handle`），候选顺序同样是「前台在前，其余按 Z 序」。之后
  仍走 `get_state()` 的同一段建树与裁剪。
- 任何一处对不上就回退完整采集，宁慢勿错：碰到「原生标题为空、但样式上可能是应用窗口」的窗口（它的
  UIA 名称可能才是匹配的那个）、候选的 UIA 名称与原生标题不同、读取期间前台换了窗口、窗口参数不是
  合法的正则表达式，或者一个候选也没找到。
- `WINDOWS_MCP_FIND_FAST_WINDOW=0` 关掉快路径；`WINDOWS_MCP_FIND_FAST_SELFCHECK=1` 时两条路径都走
  一遍，选窗不一致记进日志（`--debug` 下每次查找有一行 `Find window lookup` / `Find window self-check`，
  只记句柄不记标题）。`Snapshot(window=…)` 不走快路径，照旧枚举全桌面。

## 为什么不做 CSS selector / CDP

Chrome 136 起**禁止对默认 user-data-dir 开 `--remote-debugging-port`**：要走 CDP 就得另起一个用户
数据目录，用户的登录态、扩展、"记住我"全部丢失。代价远大于收益，因此改用「按可见名称匹配 UIA
交互元素」——零依赖、不重启浏览器，覆盖绝大多数点击需求（按钮、链接、菜单项、输入框标签）。

## 为什么这样做（而不是 fork 整个仓库）

- **体积**：只内嵌 wheel（约 300 KB）；Python 3.14 解释器与 21 个依赖（约 197 MB）不内嵌，首次安装由
  uv 下载到用户缓存，安装界面显示进度。
- **可维护**：仓库只存**改动的文件**（`overlay/`）+ 原版基线 wheel；上游升级时把 overlay 重放到新
  基线、跑一次 `tools/pack-desktop-wheel.py` 即可，diff 可审查。
- **合规**：MIT 允许修改与再分发，但必须保留版权声明与许可文本、标注已修改——故用 `+pN` 本地版本
  号，基线原版完整留在 `vendor/`，许可随 wheel 一起分发。

## 维护约定

- 改 `overlay/` 后**必须**跑一次 `tools/pack-desktop-wheel.py`，并把新 wheel 的 sha256 写回本文件。
  `internal/desktopmcp` 的 `TestWheelMatchesOverlay` / `TestWheelVersionWiredEverywhere` 会核对 overlay ↔
  wheel ↔ 本文件 ↔ Go 常量 ↔ `go:embed` 路径，漏一步门禁就红。
- `internal/desktopmcp/desktopmcp.go` 的 `Version` / `WheelName`、根壳 `embed_assets.go` 的 `go:embed`
  路径与 `tools/pack-desktop-wheel.py` 的 `LOCAL_VERSION` 必须同步，否则编译失败或内嵌到旧产物；
  旧版本的 wheel 从 `docs/mcp-desktop/` 删掉，只留当前版本。
- overlay 的逻辑测试在 `tests/test_overlay.py`（被测对象是 overlay 源文件本身，不点、不输入、不截图）。
  **不在门禁里**（门禁没有 Python 步骤），改完 overlay 手动跑一次（仓库根；依赖由内嵌 wheel 提供，
  uv 缓存齐全时离线即可，文件名随本地版本号变）：

  ```bash
  uv run --no-project --offline --python 3.14 \
      --with docs/mcp-desktop/windows_mcp-0.8.9+p5-py3-none-any.whl \
      python -m unittest discover -s docs/mcp-desktop/tests
  ```

- 默认使用约定有三处要一起改：wheel 里的工具描述、Go 侧 `internal/desktopmcp.serverNotes`（注入系统
  提示词）、前端 `ai-tool-defs.ts` 的桌面工具链与 `ai-desktop-control.ts` 的兜底文案。改 Go 侧文案时把
  旧文案登记进 `builtinNotes`，否则老配置里的旧约定会被当成用户手写的而留下。
- 新增工具要同时改：`internal/desktopmcp.AllTools`（Go 侧权威清单）、
  `frontend/src/ai/tools/ai-desktop-control.ts` 的 `DESKTOP_ALL_TOOLS`、`frontend/src/dev/mock-backend.ts` 的
  `MCPDesktopPlan` mock，以及 `desktopmcp_test.go` 的清单用例。
