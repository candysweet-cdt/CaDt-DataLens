# Go 后端（仓库根）

> 本文件从 `docs/repo-layout.md`（仓库目录地图总入口）拆出，按需读取。
> 返回总入口：[repo-layout.md](../repo-layout.md)；其余分册：[Go 后端](go.md) · [前端](frontend.md) · [docs](docs.md)

## Go 后端（仓库根）

### 二期结构化后的根目录（2026-11-24 二期 + 2026-11-29 小文件合并/服务化收编，方案见 `docs/finished-plans/go-layout.md` §15/§16）

根目录从 **107 个 .go / 9149 行**（84 非测试 + 23 测试、285 个显式绑定方法）收敛到 **49 个 .go / 6923 行**（30 非测试 + 19 测试、非测试 4639 行）；2026-11-29 两轮收口（小文件合并 + 服务化收编 → 48，保守档 host 合并 / 插件服务化 / 测试归位 → **43 个 .go / 7339 行**（23 非测试 + 20 测试））。根目录只剩四类文件：

1. **应用核心与生命周期**：`main.go` · `app_core.go`（App 结构 + 启动 + 第二实例执行）· `app_window.go` · `app_infra.go`（应用数据目录 + 日志；原 appdata.go + logging.go）· `app_dialogs.go`（文件对话框；含原 app_fs.go）
2. **宿主接线**：`host.go`（**Wails 运行时兼容层 + 各引擎 deps 注入唯一入口**：wailsApp/mainWin 指针、`emitAppEvent` / `emitWindowEventTo`、剪贴板、`quitApp`，以及 AI 传输/定时任务/浏览器/群聊/阅读/会话存储/MCP/便签/会话索引/操作留痕/使用统计/外部工具/数据库/Git/补丁/插件/存储清理/wipe-guard 的注入；原 host_wails.go + host_wiring.go）· `embed_assets.go`（`docs/skills` + `docs/mcp-samples` + `docs/mcp-desktop` 三份 `//go:embed`）
3. **窗口宿主**：`window_host.go`（注册表别名 + `callerWindow`/`stateForCaller` + 跨窗会话复用）· `window_factory.go`（建窗，9 种形态；含外部拖放载荷收敛 `fileDropEventPayload`，原 window_drop.go）· `window_geometry.go`（几何记忆 + 显示器看护；key 规则在 `internal/windowgeom`）· `window_close.go`（关闭行为/托盘/优雅退出/收尾）· `window_aux.go`（终端弹出窗 + AI 浮窗 + 全局热键 + 便签/监控/对比/轻量查看/实时预览五类辅助窗 + 调试控制台窗）。第二实例文件投递的祖先链查询在 `internal/windowreg/route.go`。
4. **平台 glue 与 CLI**：`platform_windows.go` / `platform_other.go`（5 对 Wails 平台 glue 合并而成：windowicon / devtools / screenshot / trayhost / browser；依赖 `findWailsWindow` / `appIconID` / Wails 内部结构，必须留根）· `convert_cli.go`（转换窗口与进程生命周期，参数及结果输出在 `internal/convertcli`）· `mcp_variant.go` / `mcp_variant_default.go`。另有 `app_field_bindings.go`（包装 App 嵌入字段的 appservices/resource_watch 绑定壳合并）。

**绑定承载走「服务化嵌入」**：`internal/<域>` 的 `type Service struct{}` 经根 `app_core.go` 的未导出别名（`type memoService = memo.Service` + `*memoService`）匿名嵌入 `App`，方法集提升即绑定，前端零改动。已服务化：memo · sessionindex · activity · usagestats · previewassets · aiartifact · aicatalog · aigen · aiimagepolicy · aiusage · aiworklog · cognition（`Bindings`，包内已有 `Service`）· mavenproject · sandbox · runproject · sqlview · update · envvars · patch（`Service`，含保存/应用/撤销/列表）· webtools · structuredir · dbclient · gitinfo · desktopmcp（异步安装作业 + 进度事件经注入的 `Emit` 出口）· **oauthquota · storage（`Bindings`）· wipeguard（`Bindings`）· aitimer · plugins（`Bindings`，对话框经 Deps 注入）**（2026-11-29 收编，根壳文件全删、宿主接线进 `host.go`）。

**仍留根的绑定壳**：只剩 `app_field_bindings.go`（包装的 `*appservices.Registry` / `*watch.Watcher` 已是 App 的嵌入字段，再套一层 Service 会把 Registry/Watcher 的全部导出方法提升成绑定）。

**新增 internal 包（二期）**：`windowreg`（窗口状态机/注册表/命名策略/辅助窗查找/路径归一，泛型 `State[W]` / `Registry[W]`，零 Wails 依赖）· `secondinstance`（第二实例转发计划 `Decide`，表驱动测试随包）· `eventowner`（流式事件资源归属表，FIFO 淘汰上限 8192）· `winutil`（纯平台能力：AttachParentConsole / HideWindowAsync / SetWebViewExtraBrowserArguments / SystemCursors，零 App/Wails 依赖，经 `Service` 嵌入提升 `GetSystemCursors` 绑定）。

**绑定面守卫**：`app_bindings_guard_test.go` 反射枚举 `*App` 方法集（当前 **463** 条）与 `testdata/app_bindings_baseline.txt` 比对，多一个少一个都红；任何搬移/服务化后必跑。

**根文件白名单守卫**：`arch_policy_test.go` 的 `TestRootGoFileAllowlist` 以 `testdata/go_root_files_baseline.txt` 为准双向对账（一行「文件名<TAB>类别 + 一句话职责」）——根目录出现未登记的 .go 文件即红；根文件删掉后条目还留着也红（否则「删了再建」等于预授权）。**新增根文件必须经用户单独授权，一个文件一次**，白名单没有批量重生成开关（理由为空直接红），改前先判断它是否真属于上面四类 + 守卫测试。

**旧文件名对照（下方条目里的这些名字已不存在）**：

| 旧 | 现 |
| --- | --- |
| `windowmeta.go` + `window_app.go` | 合并为 `window_host.go`（状态机下沉 `internal/windowreg`） |
| `terminal_window.go` + `ai_float.go` + `global_hotkey.go` | 合并为 `window_aux.go` |
| `aux_windows.go` / `window_aux_bindings.go` + `app_debugconsole.go` | 并入 `window_aux.go`（原名带 `_windows` 后缀会被 Go 当作 Windows 专用文件，非 Windows 构建缺这些绑定） |
| `window_drop.go` | 并入 `window_factory.go`（`fileDropEventPayload`，测试在 `window_factory_test.go`） |
| `appdata_test.go` + `logging_test.go` | 合并为 `app_infra_test.go`（源文件 2026-11-24 已合并） |
| `app_fs_test.go` | 下沉 `internal/fsops/dirtree_test.go`（测 `FS.ReadDirTree`） |
| `save_conflict_test.go` | 下沉 `internal/fileio/fileio_test.go`（测 `GetFileStat` / `SaveFileChecked`） |
| `patch_app_test.go` + `patch_bindings_test.go` | 合并为 `patch_test.go` |
| `app_close_action.go` | 更名 `window_close.go` |
| `wails_app.go` → `host_wails.go` | 再与 `host_wiring.go` 合并为 `host.go`（2026-11-29） |
| `ai_transport_app.go` / `aischedule_app.go` / `browser_app.go` / `groupstore_app.go` / `reading_app.go` / `sessionstore_app.go` / `mcp_app.go` | 合并进 `host.go`（原 host_wiring.go） |
| `skills.go` / `mcp_samples.go` / `desktop_mcp.go` | 合并为 `embed_assets.go` |
| `memo_app.go` / `activity_app.go` / `sessionindex_app.go` / `usage_stats_app.go` / `app_preview_assets.go` | 删除，绑定随 `internal/<域>` 的 `Service` 提升 |
| `ai_artifact_app.go` / `ai_catalog_app.go` / `ai_gen_app.go` / `ai_image_policy_app.go` / `ai_usage_app.go` / `ai_worklog_app.go` / `cognition_app.go` | 同上（cognition 是 `internal/cognition.Bindings`） |
| `maven_app.go` / `sandbox_app.go` / `run_project_app.go` / `structuredir_app.go` / `sqlview_app.go` / `update_app.go` / `envvars_app.go` / `patch_review.go` / `webtools_app.go` / `webtools_config.go` | 同上 |
| `dbclient_app.go` / `gitinfo_app.go` | 同上（24 / 37 条绑定最厚的两个壳） |
| `secondinstance_plan_test.go` / `window_route_test.go` | 转发计划用例在 `internal/secondinstance/secondinstance_test.go`，路径路由用例在 `internal/windowreg/route_test.go` |
| `window_geometry_test.go` / `aux_windows_test.go` | 随包迁 `internal/windowgeom/keys_test.go` / `internal/windowreg/windowreg_test.go` |
| `console_*` / `windowhide_*` / `webview_args_*` / `cursors_*` | 下沉 `internal/winutil/`（纯平台能力，零 App/Wails 依赖）；`GetSystemCursors` 随 `Service` 嵌入提升 |
| `notify_app_windows.go` | init 注入并入 `windowicon_windows.go`（共用 `appIconID`） |
| 5 个 `*_windows.go`（windowicon/trayhost/devtools/browser/screenshot）+ 4 个 `*_other.go` | 合并为 `platform_windows.go` / `platform_other.go`（同 build tag 的平台文件合并，保留 `OpenDevTools` 绑定桩） |
| `appservices_app.go` + `resource_watch_app.go` | 合并为 `app_field_bindings.go`（都是包装 App 嵌入字段的绑定壳） |
| `app_fs.go` + `app_dialogs.go` | 合并为 `app_dialogs.go`（同是文件对话框绑定） |
| `appdata.go` + `logging.go` | 合并为 `app_infra.go`（应用级基础设施） |
| `app_close_action_test.go` → `window_close_test.go` · `patch_review_test.go` → `patch_bindings_test.go` · `sessionindex_app_test.go` → `sessionindex_bindings_test.go` | 只改名对齐实现（前者随 `window_close.go`，后两者测的是 App 绑定层集成、留根），测试体未改 |

> 下方逐条职责记录保留为**历史沿革与暗约束**（许多条目写明了「为什么这么设计」），文件名与位置以本节对照表为准。

- `main.go`：Wails 启动配置、窗口选项、`//go:embed all:frontend/dist` 资源内嵌、单实例锁
- `app_core.go`：App 结构与生命周期（startup/domReady/单实例）、命令行目标与启动参数解析；`const appVersion` 在 `app_core.go:43`
- `app_window.go` 管脏标记、应用配置、多窗口入口和资源管理器定位。文件和文件夹对话框在 `app_dialogs.go`，文件读写与目录条目操作在 `internal/fileio` / `internal/fsops`。
- `window_close.go` 集中关窗确认、强制关闭、托盘与应用退出。关闭最后一个主窗口会带走附属窗口，普通关闭和强制关闭共用应用级服务收尾。
- `window_app.go` + `windowmeta.go` / `window_factory.go` / `window_geometry.go`：**Wails v3 一进程多窗口**的窗口注册与会话复用——`windowmeta.go` 维护进程内窗口注册表（名字 / 形态 / 工作区 / 启动参数 / 每窗脏标记与 AI 状态），绑定方法经 `ctx.Value(application.WindowKey)` 归属调用方窗口（无上下文回退主窗口）；`window_factory.go` 创建主窗口（可多开 main/main-N）、AI 浮窗（float 单例）、调试控制台（debug 单例）、终端独立窗口（term/term-N，`PopOutTerminal` 弹出会话、关窗广播 `term-popout-closed` 交还），每窗独立 WindowClosing / 导航完成钩子；`window_geometry.go` + `internal/windowgeom/` 按窗口角色（main/float/debug/terminal）记忆位置/尺寸/最大化（`<应用数据>/window-state.json`，移动缩放 500ms 防抖、关窗同步 flush），还原时按 `Screen.PhysicalWorkArea` 收进可见区（拔屏/改分辨率不会落到屏幕外），额外主窗口从 main 级联 28px；`WindowRegister` / `WindowReuseForSession` 按工作区匹配存活窗口并直接投 `app-open-ai-session` 事件（v2 的文件注册表与信箱协议已在 P3 删除）；窗口切换（quick-switch「窗口」层 ↔ `WindowList` / `WindowFocusByName`）；显示器布局看护（`window_geometry.go` 的 `startScreenWatch`：布局变化后 `windowgeom.ClampVisible` 只平移收敛可见窗口）；复用决策纯函数仍在前端 `ai-session-scope.js` 的 `decideSessionOpen`
- `global_hotkey.go` + `mcp_variant.go`：迁移后新增的 v3 能力壳——全局热键（v3 `GlobalShortcutManager`，`Ctrl+Alt+A` 呼 AI 浮窗 / `Ctrl+Alt+T` 主窗终端面板 / `Ctrl+Alt+D` 调试台，冲突只记日志）；MCP 变体（`-tags mcp` 构建开关 `tools/rebuild-exe.ps1 -IncludeMCP`：v3 内置 MCP server 在 Run 自动启动，这里引导随机令牌/端口探测并写 `<应用数据>/mcp-server.json`，标准构建零端点，见 `docs/finished-plans/app-mcp-server.md`）
- `host.go` 的事件段（原 `event_owner.go`，2026-12 合并）：从 Wails 调用上下文获取窗口名，并提供窗口发射和应用广播。`internal/eventowner` 管理 term/cmd/run/browser/reading 的资源归属、FIFO 淘汰、广播回退和定向投递后的 `-exit` 摘除。
- `app_infra.go`：应用数据目录约定与日志（原 `appdata.go` / `logging.go` 合并；文件属性在 `internal/fsops` 的 `GetPathInfo`）。另含开发者模式与**首次启动向导状态**的绑定：`GetOnboarding` / `SetOnboarding` 读写 `<应用数据>/onboarding.json`，磁盘形状在 `internal/onboarding`
- `internal/aichat/` + `internal/aitransport/`：AI 对话与传输——发消息/停止/流注册表/看门狗/连通性/目录（aichat）· OpenAI/Anthropic/Responses 三套请求构造 · SSE 解码 · 重试与空闲看门狗 · 参数校验与代理 · 事件契约（aitransport）；`ai_transport_app.go` 注入 Logf/Version/LogsDir/看门狗挂载点
- `ai_gen_app.go` + `internal/aigen/`：生图/视频执行通道（哑通道两绑定：`AIGenHTTPRequest` 按前端渲染好的规格发同步 HTTP、`AIGenSaveProducts` 产物解码/下载 + 工作区路径校验落盘 `.cadt/gen/`；模板渲染/提取/轮询在前端 `ai-gen-model.js` / `ai-gen-jobs.js`，方案见 `docs/finished-plans/ai-gen-models.md`）
- `ai_catalog_app.go` + `internal/aicatalog/`：模型配置表远端拉取/校验/appdata 缓存（字段归一在前端 `model-catalog.js`，Go 只搬原始文本）
- `ai_float.go` / `ai_command_windows.go`：AI 浮窗、命令执行
- `sessionstore_app.go` + `internal/sessionstore/`：AI 会话磁盘存储（追加式 JSONL、每会话 meta、原子替换、fsync 回滚、跨进程写锁、回收站删除）；**磁盘按工作区短哈希分桶** `<ai-sessions>/<ws 8hex>/<id>/`（桶名 `WorkspaceBucketKey` 与 wipe-guard 方案的 `ws` 字段同一约定；`NewBucketed` opt-in，`aigroups` 复用引擎仍按 groupId 平铺；现存目录永远赢，附件落盘绑定带 workspace）；引擎与 `Service` 绑定在包内，根壳只注入 AppDataDir 与派生索引标脏钩子；**回合租约** `AISessionLeaseAcquire/Release/Status` / `AISessionStat`（根门闩共享 + 会话独占，`.locks/<id>.turn.lease` 与 `<root>.gate` 都在会话目录之外；写路径 `withSessionLock` 另有短租约兜底）
- `internal/sessionlock/`：跨进程写锁（Windows LockFileEx / 其他平台 flock），sessionstore / activity / ai_worklog 共用；提供 `TryLockFile` / `TryLockFileShared` / `ErrLocked`
- `internal/resourcelease/`：跨进程资源写权租约（per-key refcount、共享/独占、`AcquireNoShare`、owner 提示、`Probe`；锁文件放在被保护目录之外）；memo / sessionstore / 存储清理共用，方案见 `docs/unfinished-plans/multi-instance-sync.md`
- `resource_watch_app.go`：多实例资源目录监听绑定（`MemoWatch/Unwatch`、`AISessionWatch/Unwatch`；Go 侧发 `resource-changed`，会话变更异步给派生索引标脏）
- `aiconfig*.go`（`internal/aiconfig`）：AI 配置 `ai-config.json` 的原子读写（0600）**与整份 DPAPI 加密**（Windows 文件前缀 `enc:v1:`，绑定当前用户与本机；旧明文读得懂、下次保存自动升级；解不开返回带 `AI_CONFIG_SEALED` 标记的错误，前端先用 `AIConfigBackupSealed` 把原文件改名留档再写，绝不静默覆盖）。加解密实现在 `internal/dpapi`（`envvars` 共用同一份 syscall）
- `ai_artifact_app.go` + `internal/aiartifact/`：**AI 工具结果大对象落盘区** `<应用数据>/ai-artifacts/<会话 id>/`（`AIArtifactWrite` / `AIArtifactClear` / `AIArtifactClearAll`）。超过阈值（内置 8 192 字符 / 外部工具 `mcp__`·`plugin__` 50 000 字符）的工具结果在回包时落盘，上下文里只发「头 4 K + 路径 + 读法 + 尾 1 K」指针（判定与文案在 `frontend/src/ai/chat/ai-context-slim.js`，写盘失败或超 4 MB 退回修剪中段）。它是应用数据目录下**唯一对模型可读的子树**（`ai-read-roots.js` 的 `ARTIFACT_DIR_NAME`/`isArtifactPath` 放行且不走授权链），里面只有工具结果与子代理转录；删会话随删、另有 `ai-artifacts` 缓存条目进一键清缓存
- `sessionindex_app.go` + `internal/sessionindex/`：AI 会话 SQLite **派生**搜索索引（modernc pure Go，JSONL 为唯一真源；包内只依赖 Store 的 List/Read 最小接口）
- `internal/aitimer/`（`Service` 经 `app_core.go` 服务化嵌入，无根壳绑定文件）：AI 计时工具的 Go 侧计时器（纯内存不持久化，倒计时 `time.AfterFunc` 到点 EventsEmit `ai-timer-fired`；注册表回调化便于测试；应用总上限 30 / 会话内 5（运行中计数，done 不计入；会话内上限由前端按会话归属判定）/ 单个 24h）
- `ai_worklog_app.go` + `internal/aiworklog/`：AI 工作日志（工作区 `.cadt/logs/` 三层：根 INDEX.md 每月一行 → `{YYYY}/{MM}/INDEX.md` 每条一行**且只放标题一句话** → 当日 md 正文含标题 + 一句话摘要；追加式 + 跨进程锁；只存标题 + 一句话摘要）
- `activity_app.go` + `internal/activity/`：操作留痕（追加式 JSONL、按月分文件滚动分段、跨进程写锁、保留清理；只存操作摘要，不存正文与密钥）
- `sqlview_app.go` + `internal/sqlview/`：CSV/TSV/JSONL 的只读 SQL 查询（导入临时 SQLite，不修改原文件）
- `internal/filehash/` + `internal/imageinfo/` + `internal/httpclient/`（三者 `Service` 均经 `app_core.go` 服务化嵌入，无根壳绑定文件）：文件哈希（一次读盘同算 MD5 / SHA-1 / SHA-256 / SHA-512，空清单默认 SHA-256；文件树右键入口）· 图片元信息（六格式头解析 + JPEG APP1 / TIFF EXIF 走读器，bounds-checked 防损坏文件；GPS 只给度分摘要；>32MB 只读头部；图片视图信息栏 / 右键，方案见 `docs/finished-plans/image-tools.md`）· 接口调试 HTTP 引擎（请求发送 / 取消 / 大响应落盘 / 收藏集 DPAPI 存储；方案见 `docs/finished-plans/http-debug-client.md`）
- `internal/dbclient/`（`Service` 经 `app_core.go` 服务化嵌入，无根壳绑定文件）：内置数据库连接与浏览（SQLite 本地库文件 / MySQL 连接 / Redis 键空间；只读双保险 + guard 逐条分类拒写、数据变更 CTE 逐体检查、两阶段确认；受控写入单事务 + 乐观并发；dpapi 凭据、空闲回收、DBCancel；方案见 `docs/finished-plans/db-connection-tools.md`，前端域 `frontend/src/db/`）
- `cognition_app.go` + `internal/cognition/`：**AI 工作区认知索引**（可选启用，默认关；方案见 `docs/finished-plans/ai-cognition-index.md`）——FRAS 卷文件（`.cadt/cognition/` 的 meta.txt/code.txt，模型写模型读、每条目一行）+ baseline/drift 四态治理；三绑定 `CognitionRead / CognitionEdit / CognitionStatus`（JSON 收发）；写路径 base-CAS（前端会话指纹登记表自动附加 `base`，两窗口互覆防线）+ **edit 写后 baseline 簿记**（stat 本批条目文件刷新记录，改完文件再 update 条目后不再永报 Stale/Unbaselined——治理闭环）；清单扫描（`ScanWorkspace`）支持作用域排除文件 **`.cadt/cognition/ignore.txt`**（gitignore 简化语法，解析复用 `internal/search` 的排除表机器 `LoadIgnoreRulesAt`，与 `.cadt/config/search-ignore` 解耦——可搜索 ≠ 可索引；被排除文件不报 Missing、指向它的条目按 Orphan 收敛，文件在 .cadt 整树排除下无自指；AI 创建通道是 cognition_edit 新增 **`ignore` 参数**（整卷替换、CAS 校验、预算 100 行，**进指纹三段** meta‖code‖ignore），用户手工编辑不受限；status 在 Missing ≥ 20 且无排除文件时响应自带 hint 指路），租约锁在 `<ws>/.cadt/cognition.lock`（卷目录之外，memo 同约定），`LockForClear`（NoShare）进存储清理门闩 `ws-cognition`（刻意不进一键清缓存，`TestMustNotBeCached` 负向断言）；`.cadt/cognition` 整树（含树外锁文件 `.cadt/cognition.lock`，绝对路径按路径段判定防 full 档绕行）是 write_file/edit_file 拒绝路径（ai-panel 的 `assertNotCognitionPath`），卷只能经 cognition_edit 改，用户手工编辑不受限；meta 的 budget 行与 Go 常量比对（`BudgetValue`），不一致拒绝写
- `internal/patch/`：`.patch` 引擎——类型与错误 · 解析（含 git 引号路径）· 严格匹配与 hunks · 计划构建与 `.cadt/patches` 索引 · 两阶段写入（atomic / partial）与字节快照撤销 · 只读审阅解析；**绑定方法随 `patch.Service` 嵌入 App**（2026-11-29 收编，原 patch_app.go：保存/预览/重预检/应用/撤销/列表/删除/读文本/库目录），宿主注入（AppDataDir / Logf）在 `host.go`
- `internal/patchcli/`：CLI 的 `--check-patch` / `--apply-patch` / `--revert-patch`（不启动窗口），与界面共用 `internal/patch`；sidecar 与补丁文本读取在 patch 包
- `patch_review.go`：只读审阅的 Wails 入口（`PatchParseText` 转发 + 与预检共用的行号组装在包内）；AI 汇总卡「审阅」走它，`patch-view.js` 的 `doc.patchReview` 分支只渲染、不预检不应用
- `internal/storage/`（`Bindings` 经 `app_core.go` 服务化嵌入，无根壳绑定文件）：设置 → 存储与清理的引擎（`BeforeClear` 注入门闩：`memo` / `ws-memo` / `ai-sessions` 正在被另一窗口使用时拒绝清理；位置映射与 `storageService` 的 Deps 在 `host.go`）。
- `browser_app*.go` + `internal/browser/`：内嵌浏览器（WebView2 宿主、标签页、CDP 桥；引擎与集成测试在包内；`browser_hidden*.go` 是 AI 的后台隐藏式只读浏览器 `hidden_browser_read`，回收面在 `browser_hidden_reap_windows.go`，配套的回环代理在 `internal/netguard`、进程组核验在 `internal/winutil`）；`devtools_*.go`：开发者工具（Wails 内部反射，平台 glue）
- 工作区检索 / glob：已下沉 `internal/search/`（`SearchWorkspace` / `SearchWorkspaceFiltered` / `FindFiles`；rg 两趟实现与产物档表在包内；目录树与搜索共用导出的 `SkipDir` 忽略表）
- `structuredir_app.go` + `internal/structuredir/`：目录结构树生成与导出（遍历与 ├── 渲染在包内，保存对话框与写盘留根）
- `internal/plugins/` + `internal/skills/`：插件与市场、内置技能（根壳 `skills.go` 只保留 `//go:embed all:docs/skills` 并把 `embed.FS` 注入包内；物化与注册在包内）
- `update_app.go` + `internal/update/`：检查更新（Gitee Release）；版本比较在 `internal/vercmp`
- `gitinfo_app.go` + `internal/gitinfo/`：Git 分支/提交面板后端（21 个查询/操作绑定，纯引擎；图谱布局交给 `git log --graph` 字形流，`graphglyph.go` 移植 Gitea 解析器上色、`graph.go` 压缩成 flow 路径，前端只渲染）
- `internal/agentcli/`（`Service` 经 `app_core.go` 服务化嵌入，无根壳）：`datalens agent` 无头运行——参数契约 / 终态对象 / 单一终态仲裁 `Arbiter` / 退出码表 / 隐藏宿主生命周期（私有 WebView2 目录、墙钟期限、Ctrl+C、清理）全在包内；`Service` 上**只有** `GetAgentRequest` / `FinishAgentRun` 两个导出方法（绑定面），生命周期由包级函数 `Begin` / `SettleLocal` / `EnsureSettled` / `Cleanup` / `ExitCode` / `Active` 驱动（包级函数不进绑定面）。argv 含用户 prompt，**启动参数不进日志**；`--show-config` 的装配见 `internal/configdiag`。模型目录只读投影在 `internal/aiconfig/modelrefs.go`。方案与实测见 `docs/finished-plans/cli-harness.md` §16–§19
- `internal/gitguard/`（`Service` 服务化嵌入，绑定 `GitGuardCheck`）：AI 起进程前的 Git 守卫。规则真源仍是 `tools/hooks/git-guard.mjs`——经根 `embed_assets.go` 的 `//go:embed` 内嵌，运行时释放在 `<appdata>/guards/`，**每次检查比对内容并按需重写**（被改坏就自愈，否则这道闸能被模型自己的写工具拆掉）；起 Node 走 argv + stdin 负载（命令原文不进 argv），只继承 `envvars.SanitizeChildEnv` 后的环境。引擎入口 `check` 是小写（只有 `GitGuardCheck` 进绑定面）。启用面是 `config.json` 的 `gitGuard`（`roots` / `nodeExe` / `timeoutMs`，语义归一化在包内，appconfig 只管磁盘形状），**没有任何写通道**：不设 Set 绑定、不给设置页开关。判定分四态 skipped / allow / blocked / unavailable，后两态一律不给起进程；回给模型的文案只含固定类别与清理过的首行诊断，不回显命令原文。覆盖矩阵与缺口见 `docs/collaboration/git-workflow.md` §7.1
- `internal/configdiag/`：`agent --show-config` 的配置来源信封——纯函数（`Build` 按命名空间算 wins_for_keys / shadowed_keys、坏来源不认领键、`Text` 人读形态）在 `configdiag.go`，跨域落点探测（appconfig / aiconfig / aicatalog / mcp / aipermissions / envvars / skills / gitguard / gitinfo）在 `collect.go`。**只输出键名与条目名，值与凭据一律不出现**；记忆文件带 `outside_project`（应用数据模式的记忆换仓库仍读到同一份，过去完全隐形）。
- `internal/terminal/`：内置终端 ConPTY 会话 + `TermCreate/Write/Resize/Close/Shells` 绑定与 AI 读取（64 KiB 环形缓冲 `TermRead` / `TermList`；`TermReadResult`/`TermInfo` 契约类型在共享 `terminal.go`，非 Windows 桩保持方法集完整），App 以服务嵌入；输出按 4 KiB 分块推 `term-out` 事件（块尾不完整 UTF-8 序列攒住与下一块拼回再清洗，`utf8IncompleteTail` 纯函数）
- `internal/toolchain/`：语言环境检测（`DetectToolchain` / `ListLangPackages`），Windows 实现与包内 build tag
- `installer_cli_windows.go`、`cursors*`、`windowicon*`：Windows 能力与安装器（回收站删除与文件属性在 `internal/fsops`，底层回收站动作在 `internal/recycle`；notify / screenshot / watch / integration 已下沉 `internal/`）
- `reading_app.go` + `internal/reading/`：阅读模式扫描/解析/搜索（零状态引擎，日志与事件经钩子注入；启动缓存清理由根壳调用）
- `internal/run/`：运行代码（`PrepareRun` 临时副本与工作目录、`RunExec` 流式执行 + GBK 解码 + PATH 前置、stdin 队列 `RunInput` / `RunEndInput`、`RunStop`、临时目录清理）；进程取消表与命令桥共用 `internal/procctl`；配方与语言知识在前端 `src/run.js`，Go 侧只负责起进程
- `run_project_app.go` + `internal/runproject/`：项目感知运行（`DetectRunProject` 只读探测项目标记与候选命令，遇 `.git` / 用户主目录停止）；执行仍走 `RunExec`，确认在前端
- `envvars_app.go` + `internal/envvars/`：环境变量配置（DPAPI 加密、子进程注入合并 `MergeEnv`；平台加解密对随包）
- `webtools_app.go` + `webtools_config.go` + `internal/webtools/`：联网与外部工具——内置 Bing RSS 搜索 / 公网网页抓取 / 公网图片抓取（`FetchImage` → data URL 供 AI 的 `read_image` 看网图，与 `Fetch` 共用 `webValidateURL` 的 SSRF 与重定向校验，16 MB 上限、只信魔数），DeepSeek 工具 API 适配（搜索 / 抓取 / OCR / TTS / ASR，TTS 流式落盘 `.cadt/gen/tts/`，ASR 接受 20 MB 音频字节）；`webtools_config.go` 管 `<应用数据>/external-tools.json`（0600、apiKey 只掩码下发、空值保持）与五个能力来源配置；来源路由（含本地 MCP 转发）在前端 `executeTool`
- `internal/mcpsamples/`：内置 MCP 示例（根壳 `mcp_samples.go` 只保留 `//go:embed` 三份 `docs/mcp-samples` 脚本并注入 `embed.FS`；释放与 `mcp.json` 合并在包内）
- MCP「使用约定」：`mcp.json` 每个 server 可带 `notes`（≤1000 字），前端 `mcpNotesBlock` 拼成 `<mcp_server_notes>` 接在工具目录前注入系统提示词；`stripRuntimeFields` 剥离它，改备注不会重启 server
- `ai_usage_app.go` + `internal/aiusage/`：AI 账号余额/用量查询（`AIUsageQuery` 官方白名单引擎；`AIUsageHTTPRequest` 是额度外显的哑通道薄绑定，转发 `internal/aigen.HTTPRequest`，脚本管线与缓存在前端 `ai-usage-quota.js`，方案见 `docs/finished-plans/ai-quota-display.md`）
- `internal/oauthquota/`（`Service` 经 `app_core.go` 服务化嵌入，无根壳绑定文件）：通用 OAuth 额度引擎（Provider 配置驱动，引擎无厂商硬编码）——Hydra OIDC 登录（PKCE S256 + JWKS RSA-OAEP/SHA-1 封密码成 JWE + IAM 登录 + 授权码换 token）+ refresh 轮转 + 带 Bearer 查控制台，原始响应交前端脚本 extractor 解析；refresh token 按 providerID 存 `<应用数据>/oauth-<id>-credentials.json`（DPAPI 加密），密码不落盘、请求 URL 限在 provider 域名、不给 AI 暴露。当前内置 SenseNova Token Plan（照 dsh 插件实现），方案见 `docs/finished-plans/oauth-quota-template.md`
- `usage_stats_app.go` + `internal/usagestats/`：AI 使用统计的派生事实库（`ai-usage.db`，modernc SQLite，可随时删除重建）——两条写入路径：前端在主会话 `finishStream`、子代理 `handleSubEvent`、群聊 `persistSpeech` 三处静默上报（`AIUsageStatsRecord`，主会话/子代理用 `sessionId + 消息时间戳`、群聊用 `group:<id> + gid` 幂等；载荷含请求耗时 `modelMs`、首字 `ttftMs`、HTTP 状态码）+ 打开「使用统计」面板或点刷新时按「字节偏移 + 文件大小/mtime」游标增量扫描 `ai-sessions` 与 `ai-groups` 的 JSONL（首次打开即历史回填，无启动回填/定时轮询；子代理无 JSONL 只能实时上报）；查询 `AIUsageStatsSnapshot(range)` 只读库并在 Go 内存聚合（本地时区归日、连续天数对齐 ZCode 口径），`AIUsageStatsRequests(offset, limit)` 分页读请求日志（`usage_events` 新增 `model_ms` / `ttft_ms` / `status_code`，老库补列后清一次游标回填历史时序），打开面板不扫文件；`AIUsageStatsSync` 供刷新按钮手动增量同步。设置 → 存储与清理有 `ai-usage` 缓存条目（删前 `Close()`，删后自动回填），方案见 `docs/finished-plans/usage-stats.md`
- `internal/aischedule/`：AI 定时任务调度器（派生 SQLite `ai-schedule.db`；`AISchedule*` 绑定；`Start` / `Close` / `Path` 由根壳调用）
- `internal/orchestration/`：**多会话编排**（按依赖图执行的生产线）——`<应用数据>/orchestrations/<id>.json` 真源 + `<id>.log.jsonl` 决策流水，不引入新 SQLite；Router 是确定性代码（依赖门控、保守 owns 交集串行、attempts/预算/轮次/时长/派发频率护栏、两阶段 claim/start 握手、执行票据归属校验、静默屏障、冷启动恢复、supervisor 看门狗与只读 auditor），会话创建/派发/审查/仲裁接口全由根壳注入。Worker 工具表在 `ai-tool-defs.js` 硬裁剪，受控写路径经 `OrchestrationAuthorizeWrite` 在 Go 侧校验 owns；前端域在 `frontend/src/orchestration/`（审批卡 / 看板 / 派发宿主 / 工具适配），方案见 `docs/finished-plans/orchestration.md`
- `internal/cmdbridge/`：进程桥（插件命令、git 浅集成、AI 终端命令）；App 以服务嵌入，与 run 共用 `internal/procctl`
- `sandbox_app.go` + `internal/sandbox/`：子代理命令沙箱的 Windows 受限令牌 + ACL 写效应圈定（`read-only` / `workspace-write`，fail-closed；`sandbox_windows.go` + `sandbox_other.go` 平台对）；根壳只暴露授权检查/清除两个绑定，方案见 `docs/finished-plans/subagent-sandbox.md`
- `internal/wipeguard/`（`Bindings` 经 `app_core.go` 服务化嵌入，无根壳绑定文件；`patch.OnWriteBackup` / `plugins.OnBulkMutate` 钩子在 `host.go`）：**工作区破坏防护**（源自 2026-11-18 清空事故）——L1 写前快照（`write_file` / `edit_file` 落盘前经 `backupWrite` 进内容寻址库 `objects/<sha256 前 2 位>/<哈希>`，`index.jsonl` 是唯一 manifest，行带 `ws` 短哈希与 session-workspace-buckets 同一约定）· L2 检测（前端 `ai-wipeguard.js` 只计 `workspace-changed` 的 `removed` 数组——Go 侧 `watchEvent.Removed` 按 FILE_ACTION_REMOVED/RENAMED_OLD_NAME 分组，added/modified（回灌/写入）零计数；10s 窗口 ≥40 **净消失** → critical，净消失 = 删除减去「之后又重新出现」的 `present` 路径——插件更新「删旧目录→复制新目录」是替换不是消失；首次到阈值延迟 1.2s 复核，等重建事件落地；排除检索忽略表 + 构建产物目录两级口径 + 元数据/依赖/缓存目录（`.git`/`.cadt`/`node_modules`/`.venv`/`target` 等）任意层级 + 临时文件 basename 形态（atomfile/补丁 temp/锁）+ 窗口内同路径去重 + rename 成对（OLD_NAME 紧跟 NEW_NAME = 工作区内改名，不算消失）；插件安装/更新/卸载经 `plugins.OnBulkMutate`、git 写工作树命令（checkout/switch/reset/clean/pull…，`gitinfo.OnMutateWorktree` 子命令白名单）经 `watch.BeginQuiet/EndQuiet` 静默门显式豁免）+ 结构指纹兜底（关键标记消失 / 顶层清空 / 文件数腰斩，判定阈值单一来源在 Go `ShouldWarn`/`Compare`）；critical **不自动停会话、不熔断写**（2026-11-19 作者裁定）——状态栏红条 + 向被告警工作区正在运行的会话**插队投递应用消息**（`ai-panel.wipeguardNotifyForWorkspace` → `deliverAgentNotice(urgent)`，固定前缀 `［工作区防护］`，kind=`wipeguard`）由模型自查相关性、用户决定是否中止；消息由 `buildGuardNotice` 拼（最多 8 条截断样例 + 一行快照/备份恢复提示，不塞全量路径），投递与红条共用 2 分钟冷却（`WIPEGUARD_NOTIFY_COOLDOWN_MS`）；`isWriteBlocked` 恒 false 仅为兼容保留。**canary 诱饵 2026-11-19 砍掉**：作者裁定工作区零足迹，且落地首日暴露幂等 bug（随机 token 文名致每调用新增一排，一天积 297 个）与 build/ 布点误报；watcher+指纹已覆盖事故形态，代码与设置开关一并移除）· L3 定期状态快照（有 git 走临时 index + `git archive` 自足 tar，无 git 小工作区增量 CAS，staggered 保留；**韧性（2026-11-21）**：`git add -A` 对单个无法索引文件（保留设备名/权限/被锁）解析 stderr 后按 `:(exclude)` pathspec 跳过重试（上限 8 轮），一枚坏文件不再放弃整张快照——`frontend\nul` 曾让快照连败 13 轮约 2 小时；跳过清单写日志并经 `SnapshotResult.Excluded` 由前端升级为用户可见提示；CAS 侧不可读/超限文件同样计数上报；快照失败 / 跳过由前端 `snapshotTick` 经 30 分钟车道节流进消息中心（`snapshotAlarmDecide`/`compactSnapshotError` 纯函数，测试 `ai-wipeguard-snapshot-alarm.test.ts`），失败连击首轮弹 toast，错误文案只留 fatal/error 行（`compactGitOutput` 压掉 CRLF warning 墙））。备份根默认 `<应用数据>/wipe-guard`，套 deny-delete ACL（`icacls`，DC deny 必须逐层继承——Go openat 删除有「父目录 DELETE_CHILD 回退」）；blob/manifest 在保护树内**直写**（temp+rename 会被 DC deny 拒掉）。恢复出口在 设置 → 存储与清理 → 工作区防护；清理条目 `wipe-guard` 刻意不进一键清缓存（`TestMustNotBeCached` 负向断言）。补丁写入点经 `patch.OnWriteBackup` 包级钩子顺手持久化。不进 AI 工具体系（不给模型暴露）。方案见 `docs/finished-plans/workspace-wipe-guard.md`
- `internal/shellexec/`：用系统默认关联程序打开文件或目录（`ShellExecuteW`，不闪黑窗、不受路径空格/中文影响）；`shellexec_windows.go` + `shellexec_other.go` 平台对
- `groupstore_app.go` + `internal/aigroups/`：AI 群聊磁盘存储（复用 sessionstore 引擎；共享 JSONL 是唯一真源，不进会话搜索索引）；根壳只注入 AppDataDir，方案见 `docs/finished-plans/ai-group-chat.md`
- `memo_app.go` + `internal/memo/`：快捷便签面板的磁盘存储——工作区 `<ws>/.cadt/memo/` 与全局 `<应用数据>/memo/` 两作用域各一份 `memo.json`（真源）+ `img/` 贴图；`Load / Save / SaveImage` 三个绑定 + 写权租约 `MemoLeaseAcquire/Release/Status`（锁文件 `<memo>.lock` 在目录之外，多窗口单写者，第二个窗口只读），Save 带 mtime CAS 与 `Busy` 兜底、贴图只信魔数嗅探；结构级上限（块/条目/文本长度）由前端 `memo-model.js` 统一执行
- `app_dialogs.go`：文件对话框绑定壳（预览资源在 `internal/previewassets`，调试控制台存储在 `internal/debugconsole`，其窗口绑定在 `window_aux.go`）
- `*_test.go`：与同名源文件对应的单元测试

> **`package main` 只能在仓库根**：`//go:embed all:frontend/dist` 以根目录为前提，`type App` 与全部 Wails 绑定方法必须留在根。所以根目录的分类靠**文件名前缀 + 同包拆文件**。
>
> **纯引擎可以下沉 `internal/<域>`**（2026-11-16 起按 `docs/finished-plans/go-layout.md` 分批执行）：引擎包不 import main、不碰 App，位置与外部动作一律经 `Deps` 钩子注入，根目录留一个 `*_app.go` 壳做挂名绑定。已落地的包见上方「Go 后端」清单（含 `internal/aigroups`、`internal/sandbox`、`internal/shellexec`），另有一批不单独挂绑定行的叶子包：`internal/mcp`、`internal/integration`、`internal/aiconfig`、`internal/screenshot`、`internal/notify`、`internal/watch`（工作区 watcher + `ResourceWatcher` 资源目录监听），以及 `internal/launchargs`（启动参数解析）、`internal/appconfig`（config.json 读写）、`internal/onboarding`（首次启动向导的完成记录 `onboarding.json`：`done` 为假、文件缺失、或 `version` 与当前版本不符都重新弹；**改向导内容必须把 `CurrentVersion` +1**）、`internal/applog`（运行日志与开发者模式）、`internal/convertcli`（--convert 命令行）、`internal/installercli`（安装器集成命令）、共享叶子包 `internal/appdata`（应用数据路径）、`internal/shellpath`（Git Bash / pwsh 探测）、`internal/clipboard`（剪贴板图片）、`internal/atomfile`（原子替换 + 残行修复）、`internal/chardec`（GBK/GB18030 编解码）、`internal/executil`（防黑窗/杀进程树）。B1–B12、C0–C3、D 系列均已实施（B11 已并入 C1 完成）；上述域引擎均按服务嵌入 App，实测成立；剩余根目录为绑定壳与平台 glue，布局收口。**平台 glue（`*_windows/_other` 成对文件）留在根是本分**，不要摊进 internal 包。
