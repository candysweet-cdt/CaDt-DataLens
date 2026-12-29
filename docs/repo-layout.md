# 仓库目录结构与文件职责（总入口）

要追踪一次任务怎样从会话进入工具执行，再回到文件审阅，先读[产品定位与架构设计](agent-harness.md)。按文件查实现可直接进入下方分册。

> 本组文档从 `AGENTS.md` 的「目录结构」章节外迁而来，记录当前代码库的逐文件/逐包职责、沿革与暗约束，供按需查阅（不随每轮上下文注入）。
>
> 根目录是扁平 Go 包 `main`，没有顶层 `src/`；逐文件职责按域拆进下方分册，界面结构另见 `ui.md`。

## 分册导航

逐文件 / 逐包职责与沿革已按域拆成四份（`ui.md` 讲界面拓扑而非文件职责；本文件保留总入口与「其他」章节）：

| 分册 | 内容 | 何时读 |
| --- | --- | --- |
| [go.md](repo-layout/go.md) | Go 后端：根目录四类文件、服务化绑定承载表、各 `internal/<域>` 包职责 | 改 Go 代码、加绑定方法、下沉引擎包时 |
| [frontend.md](repo-layout/frontend.md) | 前端：`src/` 各域、`core/` 工具、AI 域兄弟模块、测试与构建产物 | 改前端模块、找某域归属时 |
| [ui.md](repo-layout/ui.md) | 界面构成：DOM 层级、五个区域、布局状态类、层叠与独立窗口、新增东西该放哪 | 改布局、加面板 / 视图、排查界面状态时 |
| [docs.md](repo-layout/docs.md) | `docs/` 目录：方案存档、报告、技能、示例 | 找方案 / 复盘 / 技能文档时 |

> 认知索引开启时优先 `cognition_read` 按路径 / 标签 / 关键词查条目；本组文件是索引未启用时的保底导航，随大结构调整时更新。
> 与 `docs/finished-plans/go-layout.md` 的区别：后者是 Go 包下沉的**方案与沿革**，本组文件是**当前仓库的实际目录地图与文件职责**。

## 其他
- `spike/wails3/`：P0 迁移 spike 的独立 Go 模块（七项还原度实测：Frameless/托盘/单实例/事件定向等，报告见 `docs/reports/wails-v3-p0-spike.md`；不入主构建，仅作历史参照）
- `build/`：Wails 构建资源与 `build/bin` 产物；`build/windows` 放 NSIS 脚本
- `tools/build-installer.ps1` + `tools/build-installer.cmd`（双击入口）：构建安装包——前端 + syso + `go build (production,devtools)` + 签名 + WebView2 引导器 + `makensis` + 验签；**不跑测试门**（要跑用 `rebuild-exe`），运行中的实例默认自动关闭（`-KeepRunning` 可跳过）；包产线脚本统一放 `tools/`，`scripts/` 只留语料、模型训练与导出类脚本
- `tools/hooks/git-guard.mjs`：跨 harness 的命令守卫（当前禁 `git checkout` / `git restore` 及其缩写与 shell 包装），挂在 `.workbuddy/settings.json` / `.claude/settings.json` / `.cursor/hooks.json` / `zcode.json`（ZCode 工作区配置，`process` 型免 shell 引号问题）四份配置上，见「禁止操作」
- `tools/rebuild-exe.ps1` + `tools/rebuild-exe.cmd`（双击入口）：一键构建并替换根目录便携副本 `datalens.exe`——测试门（Go + 前端）通过才构建、失败可复制剪贴板给 AI 修复或强行构建；运行中实例优雅关闭 / 改名让路（见脚本头注释）
- `tools/check.ps1` + `tools/check.cmd`（双击入口）：**提交前全量门禁**（与 `rebuild-exe.ps1` 并列、互不调用）——自举检查（缺 `frontend/dist` 等直接退出码 2）+ 四步 `gen-backend-types --check` / `arch:check` / `go test` / `npm test`，默认收集全部失败；只判定不修复，日志落 `.cadt/tmp/check-<时间戳>.log`；契约与红灯四分类见 `docs/collaboration/gates.md`
- `plugins/`：**本机开发/试验目录，不入版本库**（`.gitignore` 的 `/plugins/` 整目录排除）——本地可能放 ONNX 分类器、轮播样例等大体积试验插件；随仓库分发的插件样例实际在 `docs/plugins/`
- `.cadt/`：本应用 AI 助手的本地状态（`memory/` 记忆 · `plan/` 计划模式产出的计划正文 · `patches/` 补丁库 · `logs/` 工作日志 · `gen/` 生图产物 · `answers/` HTML 回答页）
