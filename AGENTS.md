# AGENTS.md

## 项目概述
CaDt-DataLens 是以 Agent Harness 为核心、本地优先的 Windows 桌面工作空间。Harness 组织上下文、编排模型与工具调用、衔接权限检查和结果审阅。多格式查看与编辑既供用户核对智能体的工作，也可在未配置模型时独立使用。职责边界见 [产品定位与架构设计](docs/agent-harness.md)。

技术栈：Go 后端 + Wails v3（一进程原生多窗口 + Windows WebView2）+ 原生 TypeScript 前端（Vite 构建，Ace / jsoneditor / markdown-it / highlight.js）。

设计目标：**单 exe、零依赖、系统提供引擎**——不自带 Chromium、不打包 Node、不做项目索引。许可证 Apache-2.0。

## 协作与交付流程（按需读取）

团队协作、交付流程、门禁、复盘与外部 PR 收口的执行面在 `docs/collaboration/README.md`，按场景选读，不随每轮上下文注入。本文件中的硬规则（禁止操作、代码规模与质量红线、维护者专属文件、文档与提交红线）**仍然全部有效，且冲突时以本文件为准**——`collaboration/` 只是它们的展开与执行面。

- **门禁（唯一入口）**：`powershell -NoProfile -File tools/check.ps1`；双击入口 `tools/check.cmd`。
- **确需跳过**：`tools/check.ps1 -Skip -Reason "<原因>"`（仅维护者），并在提交信息写 `gate-skip: <原因>`。
- **按场景选读（改动前）**：改 git 前 → `docs/collaboration/git-workflow.md`；开并行 worktree → `docs/collaboration/parallel-sessions.md`；高危 / 红队 / 批量文件操作 → `docs/collaboration/high-risk-ops.md`；门禁红 → `docs/collaboration/gates.md`。
- **按场景选读（交付时）**：发版与方案归档 → `docs/collaboration/release.md`；出事故 → `docs/collaboration/incidents.md`；合入外部 PR → `docs/collaboration/external-pr.md`；新增 / 更换 harness → `docs/collaboration/git-workflow.md` §四 harness 挂载矩阵。
- **冲突优先级**：`AGENTS.md` 红线 > `docs/collaboration/roles.md` 写边界 > 场景文档 > 模板。
- **维护提示**：新增约定优先写进 `collaboration/` 对应文档；只有硬红线才回写 `AGENTS.md`（保持单文件不膨胀）。

## 目录结构
> 逐文件/逐包的职责、沿革与暗约束见 `docs/repo-layout.md`（总入口，按需读取，不随每轮上下文注入）：Go 后端在 `docs/repo-layout/go.md`、前端在 `docs/repo-layout/frontend.md`、`docs/` 目录在 `docs/repo-layout/docs.md`；认知索引开启时可直接 `cognition_read` 按路径 / 标签 / 关键词查条目。以下只列顶层地图与最关键的结构性约束。

- **根目录是扁平 Go 包 `main`**，没有顶层 `src/`。**`package main` 只能在仓库根**：`//go:embed all:frontend/dist` 以根目录为前提，`type App` 与全部 Wails 绑定方法必须留在根；根目录靠**文件名前缀 + 同包拆文件**分类。纯引擎下沉 `internal/<域>`（不 import main、不碰 App，外部动作经 `Deps` 钩子注入，根壳留 `*_app.go` 挂名绑定）；**平台 glue（`*_windows/_other` 成对文件）留在根**，不摊进 internal。
- `internal/`：可下沉的纯引擎包（AI、存储、检索、终端、补丁、沙箱等各域），逐包职责见 `docs/repo-layout/go.md`。
- `frontend/`：原生 JS 前端（Vite 构建，Ace / jsoneditor / markdown-it / highlight.js）。`src/` 顶层只留 `main.ts`（组合根），其余按域进 `core/` `editor/` `ai/` `shell/` `settings/` `bridge/` `terminal/` `explorer/` `reading/` `writing/` 等目录——新增模块放进对应域目录，不要往顶层加；Go 的目录即包，前端的目录只是分组。`dist/` 是 `go:embed` 产物，**不要手改**。
- `docs/`：方案存档（`finished-plans/` 已实施、`unfinished-plans/` 未开工、`reports/` 评估与复盘）、插件/技能/示例/打包文档；本目录地图见 `docs/repo-layout/docs.md`，已实施方案另有 `docs/finished-plans/INDEX.md` 索引。
- `plugins/`：**本机开发/试验目录，不入版本库**（`.gitignore` 的 `/plugins/` 整目录排除）；随仓库分发的插件样例在 `docs/plugins/`。`.cadt/`：本应用 AI 助手的本地状态（memory / plan / patches / logs / gen / answers）。
- `build/` + `tools/` + `scripts/`：Wails 构建资源、一键重建脚本、安装包与签名脚本、跨 harness 命令守卫。

## 约定

### 通用
- 回答使用中文；代码注明语言。
- 修改文件前先读取确认；不要改动与任务无关的内容。
- **维护者专属文件的软约定**：以下文件只有仓库维护者能改，其他人（含 AI 助手在非维护者身份下）不要动，改动前先交给维护者拍板：
  - **身份判断**：`git config user.name` 为 `OraSkyC` 即视为维护者。这是软约定不是安全边界——`user.name` 可随手伪造，本地无法可靠判断 GitHub 身份；真正的权限强制靠 GitHub 服务端的分支保护 / CODEOWNERS。
  - **文档**：`CHANGELOG.md` / `README.md`。
  - **版本号**：`app_core.go` 的 `appVersion`、`wails.json`、`build/windows/info.json`、`build/windows/installer/wails_tools.nsh`、`build/config.yml`（版本号真源与同步产物，见「文档与提交」）。
  - **内置技能**：`docs/skills/**/SKILL.md` 及随仓库分发的技能资源。
  - **AI 工具与 MCP 定义**：`frontend/src/ai/tools/ai-tool-defs.ts`、`ai-mcp-config.ts`、`ai-mcp-settings.ts`、`ai-mcp.ts` 等工具 / MCP 配置定义文件。
  - 边界：这是**软约定**，靠自觉遵守，不拦有意修改；维护者本人（当前 `OraSkyC`）不受限，正常改这些文件即可。与「文档与提交」的 PR 红线互补：那条管「PR 不带文档」，这条管「谁能改这些文件」。
- 新增依赖或改变目录结构时说明原因。
- **体积是第一约束**：任何新依赖先问「能否不引入」，体积预算为 0 的改动优先。
  - 不打包 Chromium / Node / ripgrep / SQLite / LSP。
  - **SQLite 例外（作者批准的派生索引，均不存真源数据）**：AI 会话搜索的 `ai-index.db`（2026-11-11 批准，实测整包 +3.9 MB）、AI 定时任务的 `ai-schedule.db`（2026-11-12）与 AI 使用统计的 `ai-usage.db`（2026-11-19）。三者都是纯 Go `modernc.org/sqlite`；前两者可随时删除重建（JSONL / 触发指令原文仍是真源），`ai-usage.db` 的主会话/群聊事实可从 JSONL 回填、但**子代理用量只存在这里（不可重建）**，因此它不进「一键清缓存」、只出现在数据条目里单独删除。**不要**把设置、偏好、模型配置或会话正文搬进 SQLite。
  - **可视化引擎例外（作者批准的 AI 能力扩展，预算 ≤5 MB，2026-11-13 定）**：ECharts 6（1.07 MiB）+ ELK.js 0.12（1.57 MiB）+ 词云两件（~52 KiB）放 `public/vendor/` 懒加载，合计 +2.69 MiB（逐字节实测），全部只产出静态 SVG、不持有活动实例，禁脚本边界不变（` ```html ` 围栏的活卡是 2026-12-20 另批的例外，见「Markdown 渲染链」一条）；能力优先于体积仅限本次，方案见 `docs/finished-plans/visualizer.md`。**不要**拿这个例外给别的依赖开绿灯。
  - 重型前端库（mermaid 2.57 MB 是当前天花板）必须**懒加载**，参考 `main.ts` 的 `ensureMermaidScript()`。
  - 明确否决过的方向见 `docs/reports/optimization-proposals.md` 第四节（换 Monaco、内置 SQLite、全项目索引、内置 LSP、打包 rg）。

### 禁止操作（硬规则）

- **禁止 `git checkout` 与 `git restore`（会写工作区的形态）**：`git checkout -- <文件>`、`git checkout <分支>`、`git restore <文件>`、`git restore --source=… `、`-W`、`-f`、缩写 `git checko` / `git rest`，以及藏在 shell 包装（`bash -c`、`cmd /c`、`pwsh -Command`）里的，一律不允许。**例外**：`git restore --staged <路径>`（只撤暂存、不碰文件内容）放行——带了 `--worktree` / `-W` 就照拦。
  - 起因：2026-11-21 一次 `git checkout -- explorer.js`（该文件当时还是 `.js`，现已迁 `.ts`） 想撤掉「自己的」改动，把该文件上**多个并行会话叠加的未提交改动**一起回滚到 HEAD；wipe-guard 快照早于那次改动，恢复不回来。`git restore` 是同一动作的新名字，同样丢改动，所以一起禁。
  - 替代：切分支用 `git switch`；撤销某个 hunk 用编辑工具反向改；整文件回退先 `cp` 备份并让用户确认；只撤销暂存用 `git restore --staged <路径>` 或 `git reset HEAD -- <路径>`；整体收起用 `git stash -u`；只看旧版本用 `git show HEAD:<路径>`。
  - 实现：`tools/hooks/git-guard.mjs`（PreToolUse → 退出码 2 + stderr；Cursor 的 `beforeShellExecution` → `{"permission":"deny"}`），四份配置分别覆盖 WorkBuddy / CodeBuddy（`.workbuddy/settings.json`，另含 `permissions.deny`）、Claude Code 系（`.claude/settings.json`）、Cursor（`.cursor/hooks.json`）、ZCode（仓库根 `zcode.json`：`hooks.enabled:true` + PreToolUse `process` 型挂 node，免 shell 引号问题；**项目钩子要在 ZCode 客户端信任工作区后才注册**，未信任时日志报 `config_project_hooks_pending_trust` 且静默放行）。**新增 harness 就在它自己的配置里挂同一个脚本**（PreToolUse 事件、matcher `Bash`）。本应用自己的 agent 也挂同一个脚本（`internal/gitguard` + `ai/security/ai-git-guard.ts`，在 `run_command` / `background_command` 起进程前判定）：**默认不启用**，启用面是本机 `config.json` 的 `gitGuard.roots`，**刻意不提供任何前端写通道**——开关若能被页面 JS / 插件 / 模型拨动就等于没有；启用后守卫跑不起来（缺 Node / 脚本被改 / 超时）同样拒绝执行。覆盖缺口（terminal、脚本内再起 shell、插件命令等）与判定口径见 `docs/collaboration/git-workflow.md` §7.1。
  - 判定口径：只认**命令位置**的 `git`——`grep "git checkout"`、`git log --grep=…`、提交信息里出现这个词都不拦；`Write`/`Edit` 正文不经过这条判定。
  - 边界：护栏不是沙箱（换别名、改配置都能绕）。真正的纪律是「**未提交的改动不是可丢的东西**」：同文件多会话叠加改动时，任何整文件回退都必须先备份 + 用户确认。要再加同类命令（`reset --hard`、`clean -fd`、`stash drop`…）在脚本的 `BLOCKED_SUBCOMMANDS` 表里加一条即可，`--check` 可当场验证。
- **`.claude/` / `.cursor/` / `.workbuddy/` / `zcode.json` 一律不入库**：这些是各 AI 助手 / IDE 的本地配置（hook / 权限规则属本机状态，不随仓库分发），已在 `.gitignore` 整目录忽略。**新增 harness 的配置也照此办理**——本地配置只放本机，不进版本库。
- **禁止 AI 自己直接执行 `tools/rebuild-exe.cmd` / `tools/rebuild-exe-dev.cmd` / `tools/rebuild-exe.ps1`**：这三个是**给人双击的交互入口**——两个 `.cmd` 末尾有 `pause`，`rebuild-exe.ps1` 有开头「输入 1 进行 / 2 跳过」的 `Console.In` 选择与结束前的 `Wait-AnyKey`（`[System.Console]::ReadKey`）。AI 在 `run_command` / `background_command` 里跑会一直等到超时、白占构建锁，读到的输出还停在第一个提问处。
  - 替代：要构建就跑脚本里的等效命令（`cd frontend && npm run build` → `wails3 generate syso` → `go build -tags production .`），或请用户自己双击 `tools\rebuild-exe.cmd`。
  - 延伸口径：往这类面向人的入口脚本里新增「按键继续 / 输入选项」时按同一条理解——交互入口不是给 agent 的，agent 侧需要的是可非交互跑完的等效命令。`tools/build-installer.ps1` 结束前也有同款 `Wait-AnyKey`，同样按这条处理。
- **沙箱联调禁止打真实工作区**：workspace-write 会在写根上落下能力 SID allow ACE、Everyone `FILE_DELETE_CHILD` deny 与 Low 完整性标签；Low 标签会继承给整棵树，使仓库内所有 exe（含 `node_modules` 构建工具）以 Low 启动，导致构建工具无法删除 Medium 临时文件。自动化测试一律用 `t.TempDir()`；人工联调用 `.cadt/tmp/sandbox-*` 下的隔离目录并在脚本头断言 `pwd`。**确需真实工作区时必须先 `sandbox.Scan` 记录基线、事后 `sandbox.Revoke`，且只限维护者明确授权**。起因：2026-11-27 提权联调把 Low 标签贴到仓库根，`vite build` 报 Access denied，见 `docs/reports/incident-2026-11-27-sandbox-low-label.md`。

### 代码规模与质量红线（写码必读）

> 2026-11-14 定，源自 phase 2/3 前端拆分与历次带病提交的实测教训。行数不是目标，职责单一才是；每条红线背后都有真实事故。

**文件规模**
- 新建源码文件目标 ≤ 1500 行，**硬上限 3000 行**（Go 与前端同规）；豁免类不计上限：测试文件（`*_test.go` / `*.test.ts`）、样式、HTML、表驱动常量（`editor/structure/structure.ts`、`terminal/run.ts`、`ai/tools/ai-tool-defs.ts`、`ai/core/ai-constants.ts`、`dev/mock-backend.ts`）。
- 拆分信号看职责不看行数：文件里出现第二个互不相关域（靠分节注释隔开的两类功能）就必须拆，几百行也不留——「现在无痛拆」的成本远低于「将来被迫拆」。
- 存量超线文件「只减不增」：不往里加新域，改动到哪顺手收敛到哪。当前超线（按 3000 行口径）：前端 `ai/ai-panel.ts`（2026-12 由 `.js` 迁 `.ts`，当前 **7,648 行**（2026-12-06 实测），窗口级组合根；11 个组合工厂在 `ai/compose/`，合计 6,094 行；守卫基线 `PANEL_BASELINE_LINES` 为 8000（留余量口径），只减不增）。2026-12-03 的第 1–3 波（B3–B19）把它从 13,611 降到 10,406：装配批 140/批（**零和**，上限是 deps 行数 − 端口定义）、函数体批 166/批、长尾批 299/批；后续 B20–B34 继续降到 8,501（见 `ai-panel-after-b20/26/34.md`），至 2026-12-06 实测 **7,648 行，已在 8,000 守卫基线以内**——**8000 目标已达成**，后续按 `ai-panel-reduction-standard.md` 的「什么样的缩减算数」口径只减不增，4,999 行仅作长期观测值。**没有捷径，每批都要真搬代码**。治理口径与禁区见 `docs/unfinished-plans/ai-panel-5000.md`，批次提示词见 `ai-panel-5000-batches.md`，工厂形态见 `frontend/src/ai/compose/README.md`。`main.ts`（3.7k）2026-12 已完成 TS 化，**经实测确认可拆空间已耗尽**（5 个高频全局 settings 481 / aiPanel 206 / docSvc 194 / backend 164 / explorer 53 次引用，使全文没有任何可整块切走的段），故其定位从「待拆的超线文件」正式变为「组合根装配文件」，基线**实为 3800**（见 `test/core/main-file-size-guard.test.ts` 的 `MAIN_BASELINE_LINES`，2026-12 随胶水尾巴下沉下调过）并在守卫处写明了理由——**它仍是护栏（超过 3800 会红），但不再按 3000 硬线逼拆分**；真要瘦身只有一条路：服务化那 5 个全局，不是搬代码。Go 侧无超线。两者行数基线分别由 `test/core/ai-panel-file-size-guard.test.ts` 与 `test/core/main-file-size-guard.test.ts` 锁，确需上调基线必须在基线常量上方写明原因（2026-11-24 phase4 收口后 ai-panel 五天 +3402 行的教训：停止拆存量不等于放开增量）。
- **超线文件增量纪律（2026-11-29 定，上一条的执行面；2026-11-30 修订 case 口径）**：往超线文件加新逻辑前，默认先落对应域模块/兄弟工厂，主文件只留接线与薄转发——AI 新特性（渲染簇、会话管理、工具执行体、审批域等）落 `ai/<域>/` 兄弟模块（factory + 显式 deps 注入、getter 活引用），组合根新逻辑落 `shell/` `editor/` 等既有域模块。新工具/新动作一律按注册表规则落域模块 bundle（tool-action-registry P1，见「AI 工具增删改」节）；例外收紧为：executeToolInner 的**存量** `case` 与流式事件处理留在 ai-panel.ts、不许把 switch 整块搬到别的文件——执行体拆到兄弟模块后，`case` 可进一步薄化成查表调用（`case` 只留 `default`，参照 `docs/unfinished-plans/main-aipanel-split.md` 的 AP-15），但**插桩顺序（计划模式闸 → mcp__/plugin__ 旁路 → deny-only 兜底 → 查表 → 预载 → switch）与流式事件分发必须留在主文件**；薄化前还须先把 `ai-tool-wiring.test.ts` 的独立 bundle 文件参数对账（`BUNDLE_SOURCES`）补上，否则参数校验会静默失效。触碰这两个文件时顺手跑对应护栏测试；基线红了优先拆出增长块，而不是上调基线。

**函数与命名**
- 函数 < 200 行，参数 ≤ 5 个，嵌套 ≤ 4 层；超限拆辅助函数。
- 新导出名先 grep 全仓防撞（`createStructurePanel` 重名教训）；文件头保留 2–3 行职责注释（现有模块惯例：`// xxx.js：...`）。

**依赖与状态**
- 依赖单向：main.ts → 域模块 → 纯函数模块（formats/structure/markdown 等）；域模块之间不互相 import，跨域一律经 deps/ctx 注入或组合根接线；禁止反向 import main.ts；不引入循环依赖。**存量例外 18 条**登记在 `frontend/arch-baseline.json`（门禁第 2 步 `arch-check` 强制：新增跨域边即红，存量条目必须写明 reason）。处置纪律：① 纯函数型依赖优先下沉 `core/`（`workspaceKey`、文本归一化这类），② 视图工厂/状态服务优先改经 `main.ts` 注入，③ 同层确实合理的在 reason 写明理由而不是「待收窄」。**不要**为了让检查变绿去加新条目——基线是账，不是豁免口。
- 导出可变 let 状态一律 getter 活引用，禁止值快照（splitRoot 教训）；跨模块回写走宿主 setter。
- **deps 面判据（2026-12-01 修订，取代「注入面 >15 不搬」的单一数字门槛）**：拆分不再按注入键数一刀切。键数只是两个风险（键抄错静默失效、搬走协调者只是转移耦合）的**弱代理**：本仓库 `createAISubagents` 61 键、`createAISessionList` 52 键、`createAITakeover` 44 键，高 deps 是 factory 模式的常态；而「支线桥 26 键纯转发」与「几何段 21 键写共享状态」风险方向相反，同一条数字线判不出区别。改为三条：
  1. **形状**：deps 必须是函数/对象直传（活引用 getter 可以），模块内**零写宿主状态**——不改宿主 `let`、不 `add`/`delete` 宿主容器；状态要么整体随迁进模块，要么全走 getter/setter。
  2. **副作用边界**：只允许 DOM 构造与 `deps.*` 调用；不得直接读写 `config` / `sessions` / `streams` / `localStorage`。
  3. **可验证性**：工厂调用点必须被 `frontend/test/core/ai-panel-deps-contract.test.ts` 覆盖（它按 `type XxxDeps` 对账调用点的必填键，缺键/拼错即红）。**没有被这条守卫覆盖的批次不许开工**——键数再低也一样。
  仍要停手的情形（与键数无关）：deps 里出现共享可变状态的**写**入口（如直接拿 `sessionReloading` 去 `add`/`delete` 而不走宿主方法），或同一符号被宿主多处读写、搬运方无法确定唯一所有者。
  **调用点多传的键不判失败**：宿主常透传更大的 ctx（实测 `createModelCatalogStore` 多传 `getSettings`/`now`，`createAIPlanCleanup` 多传 `persistSessions`/`backend`/`flash`），多传在 JS 里无害，判死只会逼着模块类型去容纳宿主整包 ctx。
  现状与沿革：守卫当前覆盖 **194 个契约工厂调用点（扫描 12 个文件：`ai-panel.ts` + `ai/compose/*.ts` + `main.ts`）**，契约工厂从 `src/` 全域收集（2026-12 二次扩面后实跑；同一口径全仓试扫 `*Deps`/`*Ports` 工厂，实测 0 例缺键）。**扫描范围含 `ai/compose/*.ts`，且同时认 `(deps: XxxDeps)` 与 `(ports: XxxPorts)` 两种签名**——只认前者会让组合工厂的端口键完全不校验，而调用方是 JS（`checkJs: false`），键名抄错连 `typecheck` 都不报，只表现成「某个按钮点了没反应」。`main.ts` 现在也进了调用点扫描：`shell/` `editor/` `bridge/` `settings/` 的 `createXxx(deps: XxxDeps)` 调用点几乎全在组合根，不扫等于整片裸奔。仍**不在契约口径内**的是 `deps: Dict` / `ctx: any` 这类共享 ctx 工厂——它们不是 deps 契约，硬算只会制造误报（`createEditorKeybindings`、`createCursorThemes` 就是 `deps: Dict`，先前按名字硬解出的「缺 start / 缺 7 键」全是误报）；这类工厂要收口只能先给它们具名 `XxxDeps`。旧口径出处 `docs/unfinished-plans/main-aipanel-split.md` §4（源自 `side-chat-tab.md:275-286`）按本条理解，实测回填由主线同步。

**错误处理**
- 禁止空 catch 吞错；`.catch(() => {})` 仅限尽力而为路径（事后清理/状态同步）并注明忽略原因。**这条现在有护栏**：`frontend/test/core/empty-catch-guard.test.ts` 扫 `src/` 下「块体为空且同行/上一行无注释」的 `catch`，按文件记基线（`fixtures/empty-catch-baseline.txt`，当前 145 个文件 / 562 处，只减不增；新文件一律 0）。要新增就补一行 `// 忽略原因：…`，或改用 `console.warn` / `flash` 让失败可见——改基线属于一次明确的人工判断，别顺手调大。
- `console.assert` 不中断执行，禁止当校验用；关键不变量显式 throw。
- 用户可见错误走 flash/状态栏；诊断信息走调试日志（debug-console.jsonl），不要弹窗打断用户。
- **测试路径上的代码不许往 stdout 写纯文本**（2026-11-30 教训）：`node --test` 的测试子进程把结果帧写在 stdout（`0xFF 0x0F` + 4 字节长度 + v8 序列化 payload），`console.log/debug/info` 的纯文本混进同一流，会让父进程在帧头处错位解析——高并发（16 个子进程）时更容易命中，全量跑报一条与断言无关的 `uncaughtException: Unable to deserialize cloned data`，失败项还会漂移到"这批里最慢的那个文件"（实测 `ai-backing-workspace.test.ts` 3/3 必红；单独跑、或并发 ≤8 时全绿）。上游 bug（Node 22.23.x 的帧解析不带 `>>> 0`、0xFF 跨读时会重排字节），换 Node 更老的补丁版也未必好。**规避**：被测试覆盖的模块其诊断输出走 `console.warn/error`（stderr，runner 按行转发为 `test:stderr`，安全），或干脆不写；`--test-concurrency` 降并发只能降低概率、不是修复，别拿它当解法。**排查口径**：见到这条错误先单独重跑点名文件确认结果，再看该文件（及其 import 的 src）有没有 `console.log/debug` 落在被触发的失败路径上。

**验证与提交**
- 新增/修改纯逻辑必须配测试：Go 表驱动 `*_test.go`；前端测试统一放 `frontend/test/<域>/`（镜像 `src/<域>/`），**并登记进 `npm test` 清单**（漏登记 = 测试从未跑过）；护栏 `test/core/no-src-tests.test.ts` 禁止 `src/` 下再出现 `*.test.ts`。
- 提交前跑改动面的测试 + 构建；**测试/构建命令不许接 grep/tail 等管道核对结果**（会吞退出码，M3 带病提交教训），要看退出码本身。
- **`go test` 禁止前台阻塞等待**：一律丢后台执行（后台任务 / 独立终端，输出重定向到日志），前台用 `sleep` 或计时器轮询日志判断是否结束；必须显式带 `-timeout`（全量建议 `-timeout 300s`）。会拉子进程的用例（MCP 假 server / ConPTY / WebView2）一旦回归，前台阻塞会把整个会话和桌面一起拖死（2026-11-16 教训：假 server 的 `TestMain` 没随包迁移，子进程递归跑全量测试，进程树指数增长，机器黑屏）。
- 测试文件跨包迁移时，`TestMain` 与它服务的测试必须同批同包移动；子进程自调用的测试（如 MCP 假 server）靠 `TestMain` 识别运行模式，漏搬即递归启动。搬完先跑一条最小用例验证子进程模式生效，再跑全量。
- conventional commits + 中文描述（feat/fix/refactor/docs/test/chore/perf）；一次提交一个主题；重构类一批一 commit、可单独 revert；提交信息写明行为变化，提交前核对 `git show` 的 diff 与描述一致（d5ad6ac 教训）。

### Go 侧
- **根目录只有四类文件**（2026-11-24 结构化后，方案见 `docs/finished-plans/go-layout.md` §15）：① 应用核心与生命周期（`main.go` / `app_core.go` / `app_window.go` / `app_infra.go` 应用数据+日志 · `app_dialogs.go` 文件对话框）；② 宿主接线（`host.go` Wails 运行时兼容层 + 各引擎 deps 注入（原 host_wails.go + host_wiring.go） · `embed_assets.go` 三份 `//go:embed`）；③ 窗口宿主（`window_host.go` 注册表与跨窗投递 · `window_factory.go` 建窗（含外部拖放载荷收敛） · `window_geometry.go` 几何记忆 · `window_close.go` 托盘与退出 · `window_aux.go` 辅助窗与热键（终端弹窗 / 五类辅助窗 / 调试控制台） · `window_route.go` 文件路由）；④ 平台 glue（`platform_windows.go` / `platform_other.go`，5 对 Wails glue 合并）与 CLI（`convert_cli.go` / `mcp_variant*.go`）。另有 `app_field_bindings.go`（包装 App 嵌入字段的绑定壳）。**新增根文件先想清楚属于哪一类**，不属于任何一类的多半该下沉 `internal/<域>`；而且**必须经用户单独授权（一个文件一次授权）**——白名单在 `testdata/go_root_files_baseline.txt`，一行「文件名<TAB>类别 + 一句话职责」。守卫 `TestRootGoFileAllowlist`（`arch_policy_test.go`）双向对账：**未授权的新文件红**，**根文件删了却留着旧条目也红**（留着旧行等于给「删了再建」预授权，所以不能只增不减地留底）。这份基线**刻意没有批量重生成开关**：理由为空直接红，别拿 `ls *.go` 整表覆盖——每一行都该是一次人工授权留下的痕迹。
- **绑定承载走「服务化嵌入」而不是逐方法壳**：`internal/<域>` 里写 `type Service struct{}`，根 `app_core.go` 用**未导出类型别名**（`type memoService = memo.Service` + `*memoService`）匿名嵌入 `App`——Go 的方法集提升让这些方法自动进 `*App`，Wails v3 的绑定面就是 `*App` 方法集（`pkg/application/bindings.go:236` 用 `ptrType.NumMethod()`），前端 FQN 仍是 `main.App.<Method>`，**前端零改动**。别名是为了绕开「同一类型只能匿名嵌入一次」（`App` 已有 `*sessionstore.Service`）。
  - **纪律**：`Service` 类型**只放确实要暴露给前端的方法**；包内其余能力保持包级函数或小写方法——每个导出方法都会变成前端可调绑定（历史事故：`Scheduler.Start`、`Manager.EnsureDir`）。服务化后把根壳文件整个删掉，`init` 注入移进 `host.go`。
  - **守卫**：`app_bindings_guard_test.go` 用反射枚举 `*App` 方法集并与 `testdata/app_bindings_baseline.txt`（当前 464 条）逐行比对，多一个少一个都红。改完绑定面**必须**跑它：`go test -run TestAppBindingBaseline .`；确属预期的变更用 `UPDATE_BINDINGS_BASELINE=1 go test -run TestAppBindingBaseline .` 更新基线，并在提交信息里写明差集。
- **`internal/` 零 Wails 框架依赖**（89 包一致；2026-11-24 复测 `grep -rn 'github.com/wailsapp/wails' internal --include='*.go'` 命中 0，验证时务必用这个完整模块路径，别写成 `wails.io/v3`）：窗口状态这类强依赖 `application.WebviewWindow` 的宿主编排留根；纯状态机用泛型参数注入窗口句柄（`internal/windowreg` 的 `State[W]` / `Registry[W]`，根传 `W = *application.WebviewWindow`）。例外：internal 里 `browser`/`winutil` 有 3 处 import Wails 组织维护的 `github.com/wailsapp/go-webview2`（纯 WebView2 封装，非 Wails 窗口编排），故「零依赖」严格指零 Wails **框架** / 零 `WebviewWindow` 句柄类型依赖。窗口几何 key、辅助窗查找、第二实例转发计划、事件归属表都已按此下沉（`windowreg` / `windowgeom` / `secondinstance` / `eventowner`）。纯平台能力（控制台附着、异步隐藏窗口、WebView2 参数注入、系统光标）下沉 `internal/winutil`；依赖 `findWailsWindow` / Wails 内部结构的 glue 合并为根 `platform_windows.go` / `platform_other.go`（原 windowicon / devtools / screenshot / trayhost / browser）。
- **分层与注入范式（2026-12-01 定，三道守卫强制；对应前端的 tier + deps 契约）**：编译期本仓没有循环依赖（Go 编译器保证），真正会腐化的是「引擎之间悄悄互相 import」「包级注入钩子越铺越多」「宿主漏注入一个钩子后功能静默失效」。分四层：**L0 叶子**（纯函数/常量，不 import 任何 internal 域，`internal/pathkey`、`appdata`、`atomfile` 这一批）· **L1 引擎**（`internal/<域>`，不认识 App 与 Wails）· **L2 绑定**（`Service`/`Bindings`，只做 ctx 归属 + 参数校验 + 转发）· **L3 组合根**（根 `main`，唯一持全局状态、唯一 import 一切）。
  1. **依赖只走构造函数 `New(Deps)`**，必需项在构造器里 fail-fast（`storage.New` 缺 `Location`、`wipeguard.New` 缺 `Root`、`plugins.NewBindings` 缺对话框即 panic）——Go 的 Deps 零值是 nil，漏填能编译通过，这是与前端「deps 键抄错」同构的静默失效。参考样板：`internal/aiworklog`（`Deps{Logf}` + `Service.append`）、`internal/update`（`Deps{Version}`）、`internal/appservices`（`Deps{Logf}` + `Registry.logf`）、`internal/plugins`（六个配置钩子收成一个 `ConfigStore` 两方法接口 + `Deps{Logf, Config, OnBulkMutate}`）、`internal/sessionstore`（存储实例本身进 `Deps.Store`，四个索引标脏钩子收成 `Hooks` 结构）。
  2. **包级钩子只减不增**：`internal` 下的包级注入面登记在 `testdata/go_hooks_baseline.txt`（当前 **1** 个：`patch.PatchRecycle`，是测试接缝，条内已写明理由），新增即红。判据（2026-12 扩面）：包级 func 型变量 / `var X = ""` / 函数字面量初值 / **本包结构体类型（`var deps Deps`）** / **selector 初值（`var X = somepkg.Fn`）** / **导出函数 `SetDeps`**——后三类以前全部隐身，于是「钩子已清零」名不副实。迁移一个域就同时删基线一行（`memo` / `structuredir` 已迁 `New(Deps)`）。**根壳同样受管**：`package main` 的包级可变状态登记在 `testdata/go_root_globals_baseline.txt`（当前 34 个），新服务一律在 `NewApp` 里装配并在 `App` 上持字段，不要退化成包级单例（`storage` / `wipe-guard` / `winReg` / `winGeom` 已按此收编，见 `app_lifecycle.go` 的启停表）。基线里剩下的大多是**平台/框架约束的例外**，不要为了达标硬收：`wailsApp` / `mainWin` / `winMu`——`application.New()` 需要 `NewApp()` 的产物，且包级助手（`emitAppEvent` / `quitApp` / 剪贴板）被几十处调用；`findWindow*` 三项——`syscall.NewCallback` 注册 Win32 `EnumWindows` 回调必须用包级写法（栈上闭包会被 GC，runtime throw）。其余是 embed.FS（`assets` / `skillAssets` 等）、Win32 过程句柄（`proc*` / `user32`）、启动早期状态（`crashClean*`）。
  3. **跨域依赖边要登记**：引擎之间的 import 边登记在 `testdata/go_arch_baseline.txt`（当前 56 条）。新增边先问「能不能走注入的窄接口 / 把纯函数下沉 L0」，确需 import 才更新基线。为一个纯函数 import 整个域是典型错误（`workspacemark` 曾为 `PathKey` import 整张窗口注册表，现已改走 `internal/pathkey`）。
  4. **接线完整性已收进构造期（2026-12-01 钩子清零后）**：包级钩子归零后，`app_wiring.go` 的 `initProbes` / `startupProbes` / `compositionProbes` / `optionalProbes` 四张表全部空置，`App.wireEventHooks()` 也退化成空方法——整套机制已删除。现在漏注入靠两道防线：① `go_hooks_baseline.txt` 为 0，新增包级钩子即红；② 依赖只走 `New(Deps)`，必需项在构造器 fail-fast。事件出口随构造函数注入（如 `routeOwnedEvent`），不要再设包级 `Emit`。
  - 守卫：`go test -run 'TestGoArchPolicy|TestGoHookBudget|TestRootGlobalBudget|TestAppServiceTableContract' .`；更新基线用 `UPDATE_GO_ARCH_BASELINE=1 go test -run 'TestGoArchPolicy|TestGoHookBudget' .`（必须人工核对差集）。**新域写代码前先跑一遍**，否则红线会在提交后才红。根文件白名单是单独一条守卫：`go test -run TestRootGoFileAllowlist .`（没有 UPDATE 开关，只能手工加行，见「根目录只有四类文件」）。
  - 迁移配方（一个域）：`Logf/AppDataDir/Emit` → 定义 `Deps` → 结构体持有 `deps` → `New(deps)` + 包内 `s.logf(...)` → 根 `NewApp` 里构造 → 删包级 var → 跑该包测试 + 三道守卫。
- 平台相关代码成对出现：`xxx_windows.go` + `xxx_other.go`（或单文件内按 build tag 分节，如 `platform_windows.go` / `platform_other.go`），不要在一个文件里堆 `runtime.GOOS` 判断。**同 build tag 的多个平台文件可以直接合并**（Go 的 build 约束是文件级的，tag 相同的文件合并后编译语义不变），前提是别把 `OpenDevTools` 这类绑定方法在桩里漏掉。
- 新增导出方法后无需生成绑定：前端经 `Call.ByName` 动态解析；**必须**在 `dev/mock-backend.ts` 补同名 mock。
- **平台无关文件里不许出现 Windows 专属符号**（`syscall` 的 `HideWindow`/`CreationFlags`、`UTF16PtrFromString`、`golang.org/x/sys/windows` 等）；防黑窗统一用 `executil.HideCommandWindow`。守两道：`crossplatform_guard_test.go`（静态扫，毫秒级）+ `tools\check-crossbuild.cmd`（真编 linux/darwin，约 6 秒，**已挂进门禁第 5 步**）。`_other.go` 桩**同样要能编译**——2026-11-17 交叉编译发现三个包从未在非 Windows 下编过（其中 `browser_other.go` 连参数重名都没人发现）；2026-12 又因平台无关的 `app_core.go` 直接引用了只在 `platform_windows.go` 定义的 `appIconID`/`parentForCall`/`findWailsWindow` 而三目标全红、恰在门禁缺 crossbuild 的窗口里带病合入——静态符号表看不见「仓库自有标识符缺桩」，只有真编能抓。评估与分期见 `docs/reports/cross-platform.md`。
- 文件大小硬限制（`internal/fileio/fileio.go` 的 `heavyFileBytes` / `largeFileBytes` / `maxFileBytes` / `imagePreviewLimit` / `imageHexLimit`）：>5 MB 起仍可编辑但关掉结构树 / 折叠 / 补全、>10 MB 只读、>100 MB 拒绝打开、图片预览 32 MB、二进制 hex 1 MB。放宽限制前先确认性能。

### 前端侧
- `main.ts` 是组合根：改动前先按域找到对应模块（editor-groups / writing-ui / settings-ui / terminal-ui / bridge-ui / explorer-ops / structure-panel 等），不要把域逻辑回填进 main.ts；新域一律新建模块（从 main.ts 拆出的模块需要 deps 重写裸标识符，参考 explorer-ops 先例）。
- 域模块的约定是「factory + 显式依赖注入」：`export function createXxx(deps)`，依赖一律 `deps.X` 延迟求值，main.ts 侧传 getter（`get X() { return X; }`）——不依赖声明顺序、不拍 let 快照。新增域照此办理，不要在模块顶层 import main.ts 的绑定。
- 格式相关逻辑放 `formats.ts`，结构解析放 `structure.ts`，不要往 `main.ts` 里塞新的格式分支。
- 界面设计原则：避免不必要的辅助标签与说明，让布局本身发挥解释作用（Avoid unnecessary secondary labels and descriptions. Let the layout do the explaining.）。
- **设计精力分配（2026-12-20 定）**：精力放在 **UI 设计与交互体验**上，而不是文字上——能用布局、视觉层次、状态反馈、动效与交互本身解决的问题，就不要用新增说明文字 / 提示语 / 帮助文案去解决。文案只承担布局表达不了的那部分（错误原因、不可逆操作确认、需要精确措辞的规则），且越短越好；判断标准是「删掉这段文字后用户是否还看得懂」，看得懂就删。与上一条同源：布局负责解释，文字不负责解释。
- **表单控件硬规范（2026-11-15 定）**：禁止新增裸 `<input>` / `<select>` / `<textarea>`（含 checkbox / radio），一律用 `core/form-controls.ts` 的 `createSwitch / createCheckbox / createSelect / createInput / createTextarea / createNumber / createSlider / createPathInput`（动态）或 `docs/frontend-form-controls.md` 里的静态 class 结构；普通下拉走 `createSelect`（自带触发器与浮层），静态下拉声明 `data-app-select`（启动时挂载），可过滤下拉用 `core/ui/combo-select.ts` 的 `createComboSelect`（外点/Esc 归 overlay-stack），胶囊徽标用 `core/ui/badge.ts` 的 `createBadge`，空状态占位用 `core/ui/empty-state.ts` 的 `renderEmptyState`。`style.css` 的 `:where()` 全局兜底只兜存量，不是继续写原生控件的许可；`test/core/form-controls-factory.test.ts` 按文件基线卡新增，**基线只允许调小，不许调大**。
- **弹层硬规范（2026-11-20 定）**：新增页面级浮层（对话框/模态/popover/菜单/灯箱）必须经 `core/ui/overlay-stack.ts` 的 `overlayStack.open({id, kind, el, onClose})` 注册、所有关闭路径收口 `handle.dispose()`，Esc 由栈按层序退——**不要再写自己的 window/document 级 Esc 监听，也不要在 style.css 手写弹层 z-index**（档位由栈分配）；**外点关闭走同一栈的 `open({closeOnOutsideClick: true, anchors})`，不要再自挂 document `pointerdown`/`mousedown` 外点监听**（护栏 `test/core/outside-click-guard.test.ts`，白名单只许减不许增）；锚点定位走 `core/ui/popover-position.ts` 的 `placePopover`。面板/视图内部的小浮层不进栈、可自挂 Esc；元素级 Esc 语义 ≠「关所在层」的输入框打 `data-esc-local`。护栏 `test/core/overlay-esc-guard.test.ts` 扫描全局 Esc 监听，非豁免文件直接红——**新弹层让测试变绿的正确做法是注册进栈，不是加豁免**。方案见 `docs/finished-plans/overlay-stack.md`。
- **通用工具函数硬规范（2026-11-23 定）**：写工具函数前先查 `docs/core-capabilities.md`——转义（`core/escape.ts`）、字节/时间格式化（`core/humanize.ts`）、DOM 工厂（`core/dom.ts`）、短 id（`core/id.ts`）、JSON 容错解析（`core/json/json-safe.ts`）、localStorage 读写（`core/kv-store.ts`）、文本剪贴板（`core/clipboard.ts`）等已有唯一实现，**禁止在业务模块重写**；护栏 `test/core/utility-duplication-guard.test.ts` 按文件基线卡新增（只许减不许增），新文件出现重复实现直接红。语义相近但不同的转义（XML / 插件上下文 / 图表 SVG）不算重复，已在清单里逐条说明。
- **类型检查硬规范（2026-11-24 定）**：`frontend/tsconfig.check.json` + `npm run typecheck` 已挂进 `npm test` 的**前置门**（`checkJs: false`，按文件首行 `// @ts-check` 开启）。新增或修改 `core/` 纯逻辑文件时顺手加 `// @ts-check` 并让 tsc 保持零错误，**不许写 `@ts-nocheck`**（真要豁免就照 `test/core/icon-guard.test.ts` 的基线机制做「只减不增」）。Wails 绑定面类型在 `frontend/src/types/backend.d.ts`，由 `scripts/gen-backend-types.mjs` 从 `testdata/app_bindings_baseline.txt`（464 条）生成——**改绑定面就必须重跑生成器**（`node scripts/gen-backend-types.mjs --check` 可验），手改文件无效。方案与后续台阶见 `docs/finished-plans/frontend-typescript.md`（**其 §5 P0–P2 是进行中待办，不是存档**；2026-11-29 二次复评：P1 优先拆分产物接缝模块，新兄弟模块落盘时顺手带 `@ts-check` + deps JSDoc）。
- **后缀迁移硬规范（2026-12 定）**：新增前端源码文件一律 `.ts`；存量 `.js` 只减不增，由 `test/core/ts-migration-guard.test.ts`（基线 `test/core/fixtures/legacy-js-baseline.txt`）强制——基线外新增 `.js` 直接红，且基线里不得留已迁移的陈旧条目（否则那批熟悉文件名下重建 `.js` 是隐形的豁免）。注意 `.ts` 文件里 JSDoc 的 `@param {type}` / `@type` **不提供类型信息**，必须用 TS 原生注解（`function f(x: string): void`）；`.ts` 里写 `// @ts-check` 是空操作，别当成开了检查。迁移时 import 说明符改 `.ts`，并同步适配按 `.js` 扫描 `src/` 的护栏。迁移已完成：`frontend/src` 下 0 个 `.js`（2026-12 全量 `.ts`），方案见 `docs/unfinished-plans/frontend-ts-migration.md`。
- **测试后缀与测试类型门（2026-12 定）**：`frontend/test/**` 下的测试同样一律 `.ts`（560 个文件的 `.mjs` 已全量迁移），helper 在 `test/_helpers/*.ts`；`node --test` 靠 Node ≥22.18 的原生类型擦除直跑，**不引 vitest / jest / tsx**。测试的类型检查走**独立**的 `frontend/tsconfig.test.json`（`npm run typecheck:test`，已前置进 `npm test`），它与管 `src/` 的 `tsconfig.check.json` 互不重叠：测试侧刻意松弛（`strict` / `noImplicitAny` / `strictNullChecks` 全关），因为测试里大量是 duck-typed 桩（`fakeEl` / 假 backend / 手写事件对象），按 strict 收窄只会产出数千条噪音；这条门的目标是**抓硬错**（语法、TS2305 导出不存在、TS2307 模块找不到、TS2554 实参个数）。按后缀收集测试文件的脚本与守卫（`scripts/test-dir.mjs`、`test-manifest`、`no-src-tests`、`arch-check.mjs`）都认 `.test.ts`，改这些文件时一起看。
- **图标硬规范（2026-11-22 定，icon-consolidation 落地；2026-12-09 补文字/emoji 禁令）**：通用 UI 图标一律走 `core/icons.ts` 的 `iconSvg()`——业务代码**禁止内联 `<svg>` 字面量、禁止自建局部图标表 / 影子工厂（`icons` 对象、`icon()` 一类）、禁止遗留 MDL2 码位（`icon: 'E8C8'` 类）**；**同样禁止用文字字符（`>` `v` `▸` `•` …）、emoji 或 Unicode 符号（▲▼↑↓★ …）代替图标**——箭头、勾选、状态指示等一切「图形化提示」都必须是注册过的 SVG 图标（`chevron-right` / `chevron-down` / `check` …），`textContent` 塞字符当图标用是违规，方向状态用两个图标名切换（如 `expanded ? 'chevron-down' : 'chevron-right'`），不是换文本。`iconHtml` 只允许 `iconSvg()` 来源，其他来源必须带 `// iconHtml-exception:` 原因注释。合理例外域（不算散落、禁止并入注册表）：文件类型 `core/fileicons*.ts`、品牌 `ai/core/ai-provider-icons.ts`、AI 可视化引擎 `core/render/widget.ts` / `core/render/*-render.ts`。护栏 `test/core/icon-guard.test.ts`（已登记 `npm test`）按文件基线只减不增——**新图标让测试保持绿的正确做法是先登记注册表再用 iconSvg()，不是加豁免**；尺寸注意：无 CSS `svg` 规则的容器里 iconSvg 默认 14px 会替代 SVG 的 100% 默认撑满，按容器显式传尺寸。规范全文见 `docs/icon-guidelines.md`，方案见 `docs/finished-plans/icon-consolidation.md`。
- **设置同步硬规范（2026-11-22 定）**：`settings` 的持久化与跨窗口同步只有三条通道，别开第四条——① `applySettings()`（settings-ui.ts）：全量重绘 + 落盘 + `settings-changed` 广播，设置页/菜单等用户可见变更的唯一出口；② `persistSettingsLight()`：只落盘 + 广播不重绘，拖分割线 / `rememberScratchExt` 等高频或局部小改动走它；③ `applyRemoteSettings()`：跨窗快照**唯一合并入口**（剥 `PER_WINDOW_LAYOUT_KEYS` 后原地合并 + 落盘 + 重绘，不再广播防环）。**禁止**在任何其他文件直写 `localStorage.setItem(settingsKey…)`、新增第二个 `EventsEmit('settings-changed')`、或绕过合并入口直并快照（历史直写点漏广播 = 别的窗口内存副本停在旧值）。新增「窗口自身形态」类键（面板显隐/宽度/形态、窗口模式、当前选择——如 `runActiveProfile`）必须登记 `PER_WINDOW_LAYOUT_KEYS`（settings-sync.ts），偏好与数据键默认同步；判类规则见该注释。`applyAlwaysOnTop` 带值未变守卫——Wails `SetAlwaysOnTop` 会无条件把窗口提到本档 Z 序最顶（win32 实测），去掉守卫会复现「点侧边栏图标两窗来回闪」。护栏 `test/settings/settings-windowops.test.ts`（已登记 `npm test`）。
- Markdown 渲染链：markdown-it → DOMPurify → hljs / KaTeX / mermaid；涉安全的改动（sanitize、外链、内嵌 HTML）必须保守，**原始 HTML 不执行是硬要求**。唯一的例外是 AI 主回答里 ` ```html ` 围栏的**活卡**（2026-12-20 作者批准，`core/render/widget-live.ts`，方案见 `docs/finished-plans/live-html-card.md`）：围栏源码原样进 `sandbox="allow-scripts"` 的 iframe 运行脚本，边界是三层——Go 侧 `internal/runtimeguard`（`/wails/runtime` 只放行应用自身源的主文档；**它是版本无关的明确边界，不可移除**——当前 WebView2 上浏览器自身的本地网络访问检查也会拦住内嵌 frame 的盲调，但那不受应用控制，旧运行时与其它平台没有；`TestRuntimeGuardWired` 钉住接线）+ CSP meta 作为文档第一个元素（`connect-src` / `frame-src` / `form-action` 全封）+ 不透明源沙箱。应用窗口的 WebView2 下载一律取消（`createRegisteredWindow` → `attachDownloadGuard` → `internal/browser.GuardDownloads`，`TestDownloadGuardWired` 钉住接线；处理器按 Chromium 实例幂等、留到进程结束，**不要加「解除」**——窗口销毁没有事件可挂，而核心销毁时原生还会回调处理器的 `Release`，提前放手就是释放后使用）。**不要把这条例外扩到 Markdown 内联 HTML 或其它围栏**。三条实测得来的暗约束（2026-12-20 独立审查与冒烟）：① CSP 管不到 `<link rel=prerender|preconnect|dns-prefetch>` 与 `<meta http-equiv>`，由 `stripLinkHints` 在进 iframe 前剥掉（走 DOMParser，不是正则）；② 卡片 → 宿主的消息页面脚本都能伪造，宿主一律当不可信数据——`open` 必须 `event.source` 比对通过、焦点在卡里、限频；`event.source` 在文档离开时是 `null`，所以另有卡片标识做第二档路由，但**不要用「代理对象 → 卡片」登记表**（WindowProxy 身份不稳定，释放时还会留下吃光额度的幽灵记录）；③ 冒烟里每条「没发生」的断言都要配阳性对照（攻击脚本拼错、载荷形态写错都曾让探针「通过」而其实什么都没验证）。改 `liveHtmlCsp`、`LIVE_FRAME_SANDBOX`、引导脚本或 `runtimeguard.check` 任一处都要同步 `test/core/widget-live.test.ts`、`internal/runtimeguard` 的表驱动测试与冒烟夹具的行为断言、资源提示探针与运行时探针。
- 预览/表格等大 DOM 操作注意避免整段 `innerHTML` 重渲染。

### AI 工具增删改（动 `ai-tool-defs.ts` 必读）

> 给 AI 的文案与文档是工具的一部分：改了工具不改文案 = 只改了一半。2026-11-16 定（背景：list_dir 加 depth 参数时漏改目录文案、漏补 mock-backend）。

**新增工具**
- `AI_TOOL_DEFS` 定义（描述写清「何时用 / 何时不用 / 与相邻工具的分工」）；**必须**同步登记 `AI_TOOL_CATALOG` + `AI_TOOL_GROUPS`（一致性测试见 `ai-tool-defs.test.ts`，漏目录直接红，规则详情 `.cadt/memory/ai-tool-catalog-rule.md`）。
- 下发范围：`toolsForScope` 档位清单、计划模式白名单、子代理 `subToolsForScope`（`ai-subagents.ts`）按需同步。
- **归类（聊天面 / 工作面，2026-12-27 定）**：聊天会话（`mode=chat`）默认只下发 `ai-tool-defs.ts` 的 `CHAT_TOOL_SURFACE` 白名单，其余工具要模型调用 `work_tools` 进入工作面后才出现（MCP / 插件 / 桌面等运行时工具一律按工作面）。新工具必须二选一——进白名单，或登记到 `ai-tool-defs.test.ts` 的工作面清单；两边都不在直接红。判定一律走 `isChatSession`。守则 / 环境变量 / MCP 约定按本会话工具表逐条开关（`assembleSystemContext` 的 `toolsForScope` 依赖），不要在别处再写一层按 `session.mode` 的过滤。
- 执行分支：新工具默认落**所属域模块 bundle**（factory 返回 `{工具名: (input, ctx) => …}`），在 `ai-panel.ts` 构造区并入 `toolRegistry`（`ai/tools/ai-tool-registry.ts` 的 `createAIToolRegistry` bundles 数组；多标签 → 单委托用 `forwardEntries`，同域第 N 个工具对 ai-panel.ts 零改动）——不再往 `executeToolInner` 的 switch 热区加 case（tool-action-registry P1，2026-11-29 落地）；`case` 仅用于存量工具与密集闭包共享执行体（异步记得 await；`executeTool` 是生命周期钩子包装层，case 一律写在内层）；接线守卫自动对账 switch ∪ registry，`EXECUTED_ELSEWHERE` 仅当两者都不在时登记；工具卡 `ai-tool-cards.ts` 的 `toolMeta` 补 `verb` + `icon`（图标名必须在 `core/icons.ts` 注册，否则渲染为空不报错）。
- **接线守卫**：`frontend/test/ai/ai-tool-wiring.test.ts` 会逐个工具核对「目录 ↔ 档位下发 ↔ 执行分支（switch case 或 toolRegistry 注册）↔ 工具卡元数据 ↔ 图标注册」，并交叉核对「描述里提到的参数名 ↔ `parameters.properties` ↔ 执行分支读的 `input.*`」，另钉死「switch ∩ registry = ∅、registry 无幽灵键、插桩位置（计划模式闸 → mcp__/plugin__ 旁路 → deny-only 兜底 → 查表 → 预载 → switch）」；漏一处直接红；执行分支确实不在 `ai-panel.ts`（switch 与 registry 都没有）时登记到该文件的 `EXECUTED_ELSEWHERE` 并写明原因。
- **加参数**（改已有工具同理）：`properties` 加字段 + 写 `description`（模型只看这个）；描述里提到参数名就必须已声明——词表命中的参数名会被守卫当「参数提及」校验，确属取值 / 输出字段 / 别的工具参数时登记 `PROSE_TOKENS` 并写原因。
- Go 绑定方法（v3 无生成绑定目录）；**`dev/mock-backend.ts` 补同名 mock**（漏了 dev 模式调用即崩）。
- 配套测试：纯函数进 `*.test.ts` / `*_test.go`，并登记 `npm test` 清单。

**修改工具（含加参数）**
- `description` 同步：新行为、参数语义、行为指引（如「一次递归代替逐层调用」）写进描述——描述是模型唯一的行为依据。
- 目录 `blurb` 若变，`ai-tool-defs.test.ts` 的精确断言同步改。
- 联动检查：调度原则（`ai-tool-defs.ts` 内 system prompt 段）、档位守则（`ai-system-context.ts`）、**相邻工具描述里的分工句**（如 glob 描述里「要列某一层目录用 list_dir」）是否需要跟着改。
- 授权 / 审批语义变化同步 `read-outside-workspace.md` 等方案文档。
- **命令执行 / 审批语义改动**：先读 `docs/finished-plans/ai-shell-choice.md`（`shell` 参数、`psScriptDanger` 特征表、
  脚本档三层判定与「端侧只拦不放」的理由）。改 `aiShellInvocation`、`shellScriptPolicy`、`psScriptDanger`
  任一处都要同步那三个通道：工具描述 ↔ 系统提示词守则 ↔ 审批链；`dangerous` 会短路分类器（`ai-permissions.ts:294`），
  所以「想让分类器判」就必须别把它标成 dangerous。
- **已知盲区：脚本内的 shell 不受任何规则约束**（2026-11-18 事故根因，详见 `docs/reports/incident-2026-11-18-workspace-wipe.md`）。
  `analyzeDangerousCommand` / `analyzeReadOnlyCommand` 只作用于 `run_command` 的**命令文本**；AI 自己写的
  `.mjs` / `.py` / `.sh` 在进程内 `execSync` / `subprocess` / `eval` 起真实 shell 时，规则层完全看不到。
  `find . -delete` 本身判得出 `find-delete`（`ai-command-rules.ts:610`）也进不了只读白名单，但那次执行绕过了整条判定链。
  因此：① 不要以为加了规则就防住了脚本逃逸；② 红队 / 渗透 / 批量文件操作类任务必须把探针沙箱固定到
  `.cadt/tmp/sandbox-*` 并在脚本头断言 `pwd`；③ 改这类能力时评估「工作区完整性哨兵 / 工作树快照」兜底（方案见报告第五节）——**已落地**：wipeguard（`internal/wipeguard/`，绑定随 `Bindings` 嵌入 App）做写前快照 + watcher 检测 + 定期快照，详见 Go 后端清单条目。

**删除工具**
- def、`AI_TOOL_CATALOG` 条目、`toolsForScope` / 计划模式 / 子代理白名单、`dev/mock-backend.ts` 同名 mock、Go 绑定与调用分支一并清；测试里的精确断言同步删。

**app_control 动作（第二套「工具」：单一来源 + 三份对账）**
- **动作单一来源是 `frontend/src/ai/core/app-action-catalog.ts` 的 `APP_ACTION_SPECS`**（`{name, group, summary, detail, keywords}`）：`app-operations` 技能索引（`appActionSkillText()`，`ai/core/ai-constants.ts` 引用）与 `query_app_action` 查询工具都由它派生。**不要再在技能文档里手写动作表**；`detail` 是整段自由文本，不存在「一条一个动作」的行格式约束（那是早期技能表的形态，已随单一来源废弃）。
- 另两份必须同步：`shell/actions/app-action-context.ts` 的 `APP_ACTIONS`（错误提示与可用性提示列它）；真正分发 = `main.ts` `runAppAction` 的注册表查表（`appActionRegistry`，构造区 `createAIToolRegistry`）+ 存量 `switch` + MCP 代配的 `MCP_CONFIG_ACTIONS`。
- **新动作落点**：执行体写进所属域的 `shell/actions/app-action-<域>.ts`（`createAppXxxActions(deps)` 返回 `{动作名: (p, actx) => …}`），在 `main.ts` 构造区把 deps 传进去即自动并入 `appActionRegistry`；**不要往 `runAppAction` 的 `switch` 里加 case**——switch 只留给存量动作，双注册会让注册表条目成死代码（守卫会红）。`actx` 含 `scope` / `callerSessionId` / `requestActionApproval`。
- 需要弹审批的动作另在 `core/action-approval-spec.ts` 的 `ACTION_APPROVAL_SPECS` 登记（未登记 fail-closed，`buildActionApprovalSpec` 直接抛）。
- **纯拦截型动作**（如 `request_desktop_control`、桥接开关）：AI 面板在 `app_control` 分发前拦截处理，同时在 `shell/actions/app-action-settings.ts` 留一条确定性拒绝的 `throw`，保证从悬浮窗 / 调试台等无面板宿主调用时报明确错误，而不是静默走空。
- 守卫 `frontend/test/ai/ai-app-actions.test.ts` 对账 `APP_ACTION_SPECS` ↔ `APP_ACTIONS` ↔ 分发表（switch ∪ registry ∪ MCP），并额外钉死：插桩顺序（参数归一 → 注册表查表 → switch）、「switch 与注册表互斥」、以及若干关键动作的 `detail` 逐字文案（改文案要同步改测试）。
- 已实现但刻意不给模型的动作，登记该文件的 `UNDOCUMENTED`（写原因）；参数写进 `detail`，别只写在 `description` 里。

**收尾**：用户可见变更进 `CHANGELOG.md`（见下节）。

### 内容区标签页（「一切皆标签页」，新增一类时必读）

内容区里不存在第二种呈现单位：任何值得人看或操作的东西都是一个 `doc`、占一个标签页。doc 分两类：

- **文件标签页** `path ≠ null`；
- **虚拟标签页** `path === null`，又分两族：
  - **视图型**——doc 上有标记位（`doc.browser` / `doc.bgTerm` / `doc.agentView` / `doc.agentTeam` / `doc.sideChat` / `doc.groupMember` / `doc.memo`），`createDocEditor` 建自定义面板，没有 `doc.editor`；
  - **文本型**——`openVirtualDoc` 产出（`untitled` + `viewKind`：计划 / 差异 / 只读文档），**复用通用编辑器**。

**视图型的单一来源是 `frontend/src/core/tab-kinds.ts` 的 `TAB_KINDS`**（marker / kind / icon / label）。放 `core/` 是因为 `editor/` 与 `bridge/` 是互不 import 的同级域，两边都要认这几类；**视图工厂不进表**（否则 `core/ → editor/` 成反向依赖），仍由各域提供、经 `VIRTUAL_TAB_VIEWS` 在 `editor-groups.ts` 分派。

新增一类视图型虚拟标签页：

1. **`core/tab-kinds.ts` 加一条表项**（marker / kind / icon / label；icon 必须在 `core/icons.ts` 注册过，否则静默渲染成空）；
2. **各域写视图工厂** + 在 `editor-groups.ts` 的 `VIRTUAL_TAB_VIEWS` 登记分派（键 = `kind`）；
3. **`src/bridge/*.ts` 建创建点**：`createVirtualTabDoc({ …, marker: 'xxx', key })`（`bridge/views/virtual-tab-doc.ts`，marker 与 key **必须成对**传，只给 marker 会让去重判断恒假、每次点开都新建一个）；
4. **视图里挂 `doc.tabUnmount`**——`closeDocNow` 只调这一条统一契约（浏览器例外，走 `BrowserClose` 释放 WebView2）。

其余接线点自动生效，**不需要动**：`createDocEditor` 分派、`viewOptionsFor` 屏蔽、标签图标、`appTabViewOf` 的 AI 上下文描述。

文本型（`openVirtualDoc`）走另一条路：必须保持 `path: null` + `viewKind`，新增 `viewKind` 要把标签加进 `main.ts` 的 `APP_TAB_KIND_LABELS`，否则 AI 上下文退化成「标签页」。**文本型不屏蔽文件视图下拉**（`.md` 计划文档需要预览）。

守卫 `frontend/test/editor/virtual-doc-wiring.test.ts` 以 `TAB_KINDS` 为准逐点对账（分派表 / 图标链 / 图标注册 / 统一卸载 / 创建点 / `appTabViewOf`），另覆盖文本族的 `viewKind` 接线。设计依据见 `docs/finished-plans/tab-registry.md`。

**边界（常驻 UI 不是标签页，别硬改）**：AI 面板（`#ai-panel` 单例硬约束）、设置对话框、阅读模式（`#editor` 的兄弟节点，独占式 `show()`/`close()`）、底部 dock（`terminal` / `debug` / `run` / `graph` 自成 4 态切换器）、调试台、各类浮层、辅助窗口（文件对比 / 实时预览）。

**第二族：应用页面**（2026-11-22）——「一个功能页面」而不是「一个业务对象」。使用统计 / 定时任务 / 操作记录 / 补丁库原本嵌在设置对话框里，本质是浏览与管理数据的重面板（要长时间停留、要看大量内容、要能并列对照），现在各自是一个内容区标签页；同日「外部工具」（原 设置 → AI → 外部工具）整体迁入同一族；2026-11-23「智能体」（原 设置 → AI → 智能体，群聊成员管理）以同款停靠区形态迁入（`#agents-park` + `ai-agent-settings.ts` 的 `mountAgentsPane`，pane 不带 `.settings-pane` 类，AI 指引口径「应用页面 → 智能体」，方案见 `docs/finished-plans/agents-app-page.md`）：

- 清单单一来源 `core/app-pages.ts` 的 `APP_PAGES`（id / label / icon / group / desc）；`TAB_KINDS` 里 `appPage` 一项用 `resolve(doc)` 按 `doc.appPage` 细分图标与标签。
- 各页内容渲染**仍在原域**，经 `mount(root)` 返回卸载函数（`settings-pane-usage-stats.ts` / `settings-pane-patches.ts` / `activity-pane.ts` / `ai-schedule.ts` 的 `mountSchedules`）。视图工厂 `bridge/views/bridge-app-page-view.ts` 只负责建标签页与调 mount；挂载器由 `main.ts` 的 `appPageMounters` 注入（`bridge/` 不 import `settings/` 或 `ai/`）。**外部工具是特例**：整段 DOM 常驻 index.html 尾部的 `#extcap-park` 停靠区，`settings-pane-external-tools.ts` 的 mount/unmount 把它搬进/搬出标签页容器——保持节点身份，`ai-mcp-settings.ts` 启动时按 id 捕获的引用与事件绑定跨开关标签页始终有效；容器加 `.extcap-root`（flex+gap 沿用设置 pane 纵向节奏）；MCP 世代事件到达时标签开着才刷新（`refreshExternalToolsPaneIfVisible` 判 `doc.appPage`）。
- 入口四层：活动栏 `ab-app-pages`（侧栏「应用页面」面板，按分组列出页面，点行直接开标签页——最常用入口）、菜单「工具 → 应用页面」子菜单、活动栏 `ab-more` 弹层、命令面板（`paletteActions()` 递归展开菜单 submenu，**进菜单即自动可搜**）。设置页另有「页面 → 应用页面」目录 pane 作发现入口。侧栏面板走 `settings.sidebarView = 'app-pages'`（与 files / git / structure / chats 同一套切换器），内容由 `renderAppPagesNav` 渲染。
- **真·设置项不随页搬走**：这些页里的开关仍留在设置页（`settings-tree` 靠扫设置页 DOM 反射，搬走 AI 的 `set_setting_row` 就照不到，`plugin-path-mode` 还是高风险可写项）。当前只有「操作记录」涉及：`opt-activity-log` / `opt-activity-retention` 留在设置页，页内只放浏览与记录管理动作。「外部工具」是整体迁移的例外：MCP/能力来源各行随页离开了设置树（AI 对 MCP 服务器仍有 get/set/delete_mcp_server 专用动作），AI 指引路径统一为「应用页面 → 外部工具」。设置目录页（`settings-pane-app-pages.ts`）点行开标签页后**顺带关闭设置弹层**（`closeSettings` 依赖注入）。

### 插件平台原语（S4/S7，2026-12 补录）
插件平台借鉴 DSH 的 Cordis 模型（**不引入 Cordis 本身**：单 exe 静态打包，打包 Node 运行时与「零依赖」冲突），拆成五个正交原语，纪律统一：**注册可逆、按 owner 撤销、缺失/冲突明确报错、预留不放空壳 API**：

- **插件能力容器** `plugin/plugin-container.ts`：能力对象挂稳定 key，支持 provide（可带 `group` 做 realm 隔离）/ `get` / `require` / `whenReady` / `inject`（依赖声明+就绪等待）/ `effect`（副作用登记 disposer）/ `disposeOwner`（按 owner 一次撤销）。**与 `plugin-services.ts` 不是一回事不要合并**：后者管「插件声明的后台子进程」（Go 侧 `internal/appservices` 托管），命名按「要不要起进程」判断，不按文件名猜。
- **钩子总线** `core/hook-bus.ts`：进程内 JS 钩子（插件与核心同窗口互插桩，不经 Wails、不跨窗口）。五种分发模式语义固定：`emit`（观察）/ `waterfall`（环绕中间件，返回 undefined = 不接管）/ `parallel`（allSettled）/ `serial`（有序中断）/ `bail`（首个返回值）。**事件名一律不进 `EVENT_SCOPES`**——那张表被 Go↔前端双向契约守卫约束，混进去会产生永远修不掉的红灯；跨窗口事件走 `core/app-events.ts`。
- **宿主服务容器** `core/ui/container.ts`：宿主侧状态服务装配（依赖声明 + 拓扑创建 + 反向销毁 + 循环依赖报完整环路径）。判据与「该做/不该做」清单见 `core/service.ts` 文件头（与 `arch-policy.mjs` 的服务边界判据同一份，改一处要同步另一处）。**不要为「架构好看」把配置快照/单例槽位包成服务**。
- **Agent Preset 作用域层** `ai/agent/ai-agent-preset.ts`：声明式 preset 归一化 + 每 agent 的扁平注册层（工具/提示/变量只对该 agent 可见，按 owner 撤销）。`createAgentScope` 当前无生产消费者（原语保留等真实需求），**不要为用而用**——可变注册层与「启动时固定、不能从会话内放宽」的快照原则互斥。
- **回合插桩点** `ai/turn/ai-round-runner.ts`：`agent/pre-step` / `agent/request` / `agent/request-error` 三个 waterfall 点，插件可改写 scopeRoot / apiMessages / 错误文案。
- **插件入口** `plugin/plugins.ts`：`return {apply(ctx)}` / `module.exports = {apply(ctx)}` / 纯脚本式 `cadt.xxx()` 三写法可共存；manifest `dependencies` 决定拓扑执行序（被依赖者先 apply），循环/缺依赖跳过该插件不阻断其余；`apply` 允许 async 但 5s 上限。
- 行为契约由测试钉住：`test/core/hook-bus.test.ts`（五模式语义）、`test/shell/plugin-container.test.ts`（查找/替换/inject/disposer）、`test/shell/plugin-dependencies.test.ts`（拓扑排序），均已登记 `npm test`。实施记录与决策沿革见 `docs/finished-plans/agent-host-platform.md`。

### 文档与提交
- 用户可见的改动同步更新 `CHANGELOG.md` 与 `README.md` 对应小节。
- **红线：作为 PR 提交出去的改动不带 `CHANGELOG.md` / `README.md` / `docs/` 等文档**（2026-11-26 定；起因：PR #5 在 CHANGELOG 里写「`InvokeSync`」实为 `InvokeAsync`、提到并不存在的 `browser.OwnsWindow`，且与本地未提交改动撞车，得先备份 + stash/pop + 自动合并才落地）。
  - **约束对象**：准备提交成 PR 的分支——里面只放代码与测试，不带共享文档的改动；外部贡献者尤其要遵守。
  - **不拦本地合入方（含 AI 助手）**：本仓库本地工作不受此限——PR 合并后在本地补写 CHANGELOG / README 的用户可见变更条目、归档方案文档，恰恰是本红线要求合入方做的事，**别把这条读成「本地也不能改文档」**。
  - 理由：① 这类文档是全局共享文件，PR 改动几乎必然与并行本地改动冲突，而「未提交的改动不是可丢的东西」；② 文档风格 / 版本号 / 措辞由作者按发布节奏统一把控，外部贡献者不了解约定容易出笔误。
  - 例外：PR 本身就是纯文档改动（勘误或补充）时不在此列。
- 方案文档放 `docs/unfinished-plans/`，全部实施后移入 `docs/finished-plans/`。
- 版本号只有一个真源：`app_core.go` 的 `appVersion`；改完跑 `node scripts/sync-version.mjs` 同步 `wails.json` 的 `productVersion`、`build/windows/info.json`（v3 syso 版本资源）、`build/windows/installer/wails_tools.nsh` 的 `INFO_PRODUCTVERSION` 与 `build/config.yml` 的 `version`（单测 `TestVersionFilesInSync` 校验全部 7 个字段）。

## 常用命令

前置：Windows 10/11 + WebView2 Runtime、Go 1.26+、Node.js 22.18+（原生类型剥离，跑 `.ts` 测试所需；不引 `tsx`）、Wails CLI v3.1.0+（`wails3`，仅用于生成 Windows 资源）。

```bash
# 环境检查
wails3 doctor

# 开发运行（wails3 dev：Vite 热更新 + 应用窗口；fresh clone 先 `cd frontend && npm install && npm run build`——dist 被 gitignore，缺它 go:embed 编译失败）
wails3 dev
# 或者只构建启动（不跑 Vite dev server）
go build -o datalens.exe . && ./datalens.exe

# 一键构建并替换根目录便携副本 datalens.exe（tools/rebuild-exe.cmd 双击入口）：开头选是否跑
# Go 测试（1 进行 / 2 跳过只跑前端），测试门（Go + 前端）通过才构建，失败可按提示
# 「1 复制失败信息到剪贴板（粘贴给 AI 修复）」/「2 跳过测试强行构建」/其他退出；
# 构建流程：npm run build → wails3 generate syso（图标/清单/版本资源）→ go build -tags production；
# 自动优雅关闭运行中的实例，锁死时改名让路 datalens.running-old-*.exe、下次运行清理；
# -SkipTest 跳过测试门 / -KeepRunning 不停实例 / -Devtools 带调试面板
# 【交互入口，仅用户手动执行】AI 不直接跑，见「禁止操作（硬规则）」
powershell -ExecutionPolicy Bypass -File tools/rebuild-exe.ps1

# 构建安装包（双击入口 tools/build-installer.cmd；需 NSIS 3 + signtool；
# 内部是前端构建 + syso + go build + 签名 + WebView2 引导器 + makensis + 验签，不跑测试门）
# 【交互入口，仅用户手动执行】AI 不直接跑，见「禁止操作（硬规则）」
powershell -ExecutionPolicy Bypass -File tools/build-installer.ps1

# Go 测试
go test ./...

# 重训端侧命令分类器（产出 frontend/src/ai/security/local-classifier-weights.mjs，语料/硬指标在脚本内）
node scripts/train-local-classifier.mjs --version factory-YYYY-MM-DD-1

# 后端测试（含 Windows 集成测试）
go test -v -run 'Windows|Integrat' ./

# 前端单独调试（浏览器 + mock 数据）
cd frontend
npm install
npm run dev
# 打开 http://localhost:5173/
# mock 场景：?jsonl ?yaml ?xml ?csv ?text ?image ?line ?large ?invalid ?multi ?empty ?gbk
```

## 命令行能力（改动 CLI 时参考）

```bat
CaDt-DataLens.exe "D:\data\sample.json:42:8"
CaDt-DataLens.exe --line 42 "D:\data\sample.json"
CaDt-DataLens.exe -g "D:\data\sample.json:42"
CaDt-DataLens.exe --help
```

- **打开定位**：`路径[:行[:列]]`、`--line/-l`、`--column/-c`、`--goto/-g`，行列从 1 开始。**不存在的路径不再静默丢弃**——照常进打开目标，前端报「打开失败」（agent 调用打错路径必须有失败信号）；解析在 `internal/launchargs.ParseOpenTargets`。
- **定点打开**：`--open-settings=<pane>`（设置页）、`--ai-session=<id>`（AI 会话，转发到归属工作区窗口；会话→工作区解析在 `internal/sessionstore.ResolveSessionWorkspace`）、`--memo` 便签定位点（`cadt-memo://<workspace|global>/<block|item>/<id>`，面板右键「复制定位点」得到；冷启动经 `GetStartupMemoLocator` 消费、转发走 `app-open-memo` 事件）。
- **窗口形态**：`--new-window`、`--ai-float`（AI 浮窗）、`--debug-console`（调试台）、`--quit`（优雅退出运行实例）、`--screenshot`（立即截一轮屏幕截图：已有实例时转发，没在运行时先在后台起来再截；转发计划在 `internal/secondinstance` 的 `capture`，冷启动在 `main.go` 建窗后延迟触发）。
- **多窗口文件投递按工作区路由**：祖先链逐级向上与已登记工作区键精确匹配取最深命中（嵌套工作区内层窗口拿子目录文件），无归属投主窗口；窗口工作区来自前端 `WindowRegister` 实时登记。
- **headless 子命令**：`--convert`（`internal/convertcli`）、`--check-patch` / `--apply-patch` / `--revert-patch`（`internal/patchcli`）、`--integrate/--unintegrate`（安装包，`internal/installercli`）。
- **`datalens agent`**（`internal/agentcli`）：无头一次性执行 + `--show-config` 配置诊断 + `--resume <id|latest>` / `--fork-session` 会话恢复与派生（P0–P3，方案见 `docs/finished-plans/cli-harness.md`，用户参考 `docs/reference/cli.md`）。
- **`--help/-h` 打印全部参数**（`cliUsageText()` 拼接 launchargs/convertcli/patchcli 三段 usage）、`--version/-v` 打印版本。**新增开关必须写进对应 Usage 常量**——`cli_help_guard_test.go` 对源码开关字面量与 help 文本双向对账，漏写直接红。
- 转发决策在 `internal/secondinstance` 的 `Decide` / `DecideWithLaunch`（纯函数，表驱动测试在 `internal/secondinstance/secondinstance_test.go`，不 import main 与 Wails）；程序已在运行时新命令转发到现有窗口。
