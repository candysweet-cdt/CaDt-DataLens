# 术语裁决表（唯一裁决来源）

> 同一个概念在本仓库只允许有一个名字。本文件是这个名字的**唯一裁决来源**。
>
> **冲突时的优先级**：代码 → 本表 → AGENTS.md / 方案文档的措辞。
> 代码是事实；本表是对代码既有叫法的归纳与裁决；文档措辞与本表不同时，以本表为准，并在下次改动该处时顺手改正。
>
> **收录标准**：一行术语必须能指到代码里的对应物（类型名 / 函数 / 文件路径），指不到的进 §4「待确认」并写明为什么不确定。
>
> **引用提示**：大量源文件头注释写的仍是迁移前的 `.js` 后缀（TS 迁移未逐条回改注释），引用时以磁盘上的 `.ts` 为准。
>
> 背景：制度对照来自一次架构对标评估（ZCode 用 `CONTEXT.md`、deepseek-harness 用 `glossary.md` 作术语裁决，本仓库此前没有）。

## 1. 内容区的呈现单位（最高频误解）

**先回答「内容区的呈现单位是 doc 还是标签页」**：两者是同一件事的数据面与界面面，1:1 ——
一个 `doc` 对象（`docs` 数组的一个元素）恰好占一个标签页；反过来一个标签页背后一定有且只有一个 doc。

- **写代码说 `doc`**：所有 API 的形参、所有状态字段都是 `doc`（`doc.id` / `doc.path` / `doc.mode` / `doc.pane`），没有「标签页对象」这种类型。
- **跟人说话说「标签页」**：用户看得见的东西是个标签页，`doc` 这个词对用户没有意义。
- 结构上 doc 归**编辑器组**所有（`group.docIds`），一个 doc 只属于一个组（`groupOfDoc` 按 `docIds.includes` 找唯一组）。

| 术语 | 定义 | 同义词 / 禁用词 | 代码中的对应物 |
|---|---|---|---|
| **doc**（文档对象） | 内容区的呈现单位。一个普通对象，`docs` 数组的元素；没有 TS 类型声明，字段由两个工厂决定 | ✅ 中文可写「文档对象」<br>❌ 「标签对象」「Tab」「文件」 | `frontend/src/state/doc-service.ts` 的 `DocService.docs`；工厂 `createDoc`（`frontend/src/editor/editor-util.ts:291`）与 `createVirtualTabDoc`（`frontend/src/core/virtual-tab-doc.ts:24`） |
| **标签页** | doc 的界面呈现，也是一个 doc 的唯一呈现单位（`.tab` 元素 + 一个面板） | ✅ 「Tab」（仅英文语境）<br>❌ 「标签」（见下一行） | 元素构造 `buildGroupTab`（`frontend/src/editor/editor-groups.ts:883`）；关闭走 `closeDocNow`（`editor-groups.ts:1823`） |
| **标签**（短称） | 只在两处合法：AI 动作名与短文案（`close_tab` / 「关闭标签」）、代码注释里的临时简称 | ⚠️ 不得用于文档正文与用户可见长文案<br>❌ 绝不能用来指「label（文案）」——label 说「标签文案」 | `frontend/src/ai/core/app-action-catalog.ts:49`（`close_tab`）、`:48`（`activate_tab`） |
| **标签条** | 一个编辑器组顶部的横向标签容器，承载该组全部标签页 | ✅ 「标签栏」<br>❌ 「tab bar」写成标识符 | `.etabs` 元素（`frontend/src/editor/editor-groups.ts:674`） |
| **编辑器组**（分组） | 分栏的基本单元：一个标签条 + 一个内容宿主 `.ehost`，持有 `docIds` 与 `activeId` | ✅ 「分组」「编辑器分组」按需混用（代码里 `group` 指的就是它）<br>❌ 「面板」「窗口」 | `createGroup`（`editor-groups.ts:399`）、`groupOfDoc`（`:397`）、元素 `.egroup` / `.ehost`（`:668-693`） |
| **内容区** | 标签页所在的那块区域：`#tabs-host`。与侧栏、AI 面板、底部 dock 并列 | ❌ 「编辑区」（口语可，文档里统一写内容区） | `frontend/index.html:2740`（`<div id="editor">`）；`deps.els.editor` |
| **虚拟标签页** | `path === null` 的标签页：不来自磁盘，没有真实文件 | ❌ 「无路径文档」 | 判定即 `!doc.path`；公共字段工厂 `createVirtualTabDoc`（`frontend/src/core/virtual-tab-doc.ts:24`） |
| **视图型虚拟标签页** | 虚拟标签页中「doc 上有标记位、建自定义面板、没有 `doc.editor`」的一族。类型清单是 `TAB_KINDS` | ✅ 「视图型」 | `TAB_KINDS`（`frontend/src/core/tab-kinds.ts:32`）；判定 `tabKindOf`（`:76`）；分派 `VIRTUAL_TAB_VIEWS`（`frontend/src/editor/editor-groups.ts:312`）、`createDocEditor`（`:1418`） |
| **文本型虚拟标签页** | 虚拟标签页中「复用通用编辑器、有 `doc.editor`」的一族，靠 `doc.viewKind` 区分 subtype | ✅ 「文本型」 | `openVirtualDoc`（`frontend/src/bridge/bridge-ui.ts:49`）产出 |
| **viewKind** | 文本型虚拟标签页的子类型标签（`plan` / `diff` / `document` / 缺省视作 `untitled`），**只供 AI 上下文区分「应用内视图 vs 工作区文件」**，不参与视图分派 | ❌ 不要与 `doc.mode` 混用 | `frontend/src/bridge/bridge-ui.ts:69`（写入）；`APP_TAB_KIND_LABELS`（`frontend/src/shell/app-action-context.ts:103`）；`appTabViewOf`（`:110`） |
| **视图模式**（mode） | 同一个 doc 的呈现方式：`tree` / `code` / `text` / `preview` / `split` / `table` / `image` 等，存在 `doc.mode` 与 `DocService.currentMode` | ✅ 「视图下拉」「视图选项」 | `doc.mode`；`viewOptionsFor`（由 `main.js` 注入 `editor-groups` 的 deps，见 `editor-groups.ts:106`）；`suppressesViewOptions`（`core/tab-kinds.ts:89`） |
| **视图工厂** | 为某类视图构建面板 DOM 的函数，命名 `createXxxView(doc)`，返回前把清理函数挂到 `doc.tabUnmount` | ❌ 「渲染器」「组件」 | `VIRTUAL_TAB_VIEWS`（`editor-groups.ts:312`）里逐个箭头；工厂本体在各域（如 `frontend/src/bridge/bridge-memo-view.ts`） |
| **卸载契约**（tabUnmount） | 关闭标签页的唯一统一出口：`closeDocNow` 只调 `doc.tabUnmount()` | ❌ 「destroy」「cleanup」另起一套 | `editor-groups.ts:1872-1878` |
| **应用页面** | 一类「功能页面」形态的虚拟标签页（使用统计 / 定时任务 / 操作记录 / 补丁库 / 外部工具 / 智能体 / 编排 / 认知索引 / 接口调试 / 工具箱）。一个 kind 按 `doc.appPage` 细分标题与图标 | ✅ 「应用页面」（UI 文案即此）<br>❌ 「设置页」「面板页」 | 清单单一来源 `APP_PAGES`（`frontend/src/core/app-pages.ts:27`）、`appPageOf`（`:50`）、`appPageTabTitle`（`:80`）；kind 项 `appPage`（`core/tab-kinds.ts` 的 `TAB_KINDS`）；视图工厂 `frontend/src/bridge/bridge-app-page-view.ts` |
| **停靠区**（park） | 应用页面的一段常驻 DOM（藏在 `index.html` 尾部），开关标签页时由 mount/unmount 搬进搬出，**保持节点身份** | ✅ 「park」在标识符里 | `#extcap-park`（`frontend/index.html:3123`）、`#agents-park`（`:3168`） |
| **标签页 doc 工厂** | 造无路径 doc 的两个入口：文件 doc 用 `createDoc`，虚拟标签页用 `createVirtualTabDoc`（marker 与 key 必须成对） | ❌ 各域手写公共字段块（已禁止，理由见 `virtual-tab-doc.ts` 文件头） | `frontend/src/editor/editor-util.ts:291`、`frontend/src/core/virtual-tab-doc.ts:24` |

**两组关系容易搞反，写清楚**：

- 「视图型 / 文本型」是**代码事实**（`tabKindOf(doc)` 命中与否），决定有没有 `doc.editor`。
- 「第一族 = 具体业务对象（子代理 / 支线对话 / 便签 / 数据库表…）/ 第二族 = 功能页面（应用页面）」是**文档用语**，代码里没有「族」这个概念：两族都落在 `TAB_KINDS` 的 kind 项上（`frontend/src/bridge/bridge-app-page-view.ts:3-4` 与 AGENTS.md「内容区标签页」节的说法一致）。引用「族」时说明是 doc 还是页面，别单独说「第一族」。

## 2. 框架层名词（前端）

| 术语 | 定义 | 同义词 / 禁用词 | 代码中的对应物 |
|---|---|---|---|
| **域模块** | `frontend/src/<域>/` 下的一个源码文件，对外只暴露一个 `createXxx(...)` 工厂 | ✅ 「域」（"这属于 editor 域"）<br>❌ 「Feature」「组件」「类」 | 例：`frontend/src/bridge/bridge-ui.ts:21` 的 `createBridgeUI`；域目录清单见 `frontend/arch-policy.mjs:79` 的 `AREAS` |
| **工厂** | 域模块的唯一出口形态：`export function createXxx(deps/ctx)`，返回一个对象面（不导出可变状态） | ✅ 「工厂函数」<br>❌ 「构造函数」「Service 工厂」（Go 侧才叫 New） | 全仓实测：187 个文件出现 `createXxx(deps)` 形态、47 个出现 `createXxx(ctx)`（`search_text` 按文件计数） |
| **deps** | 工厂的依赖注入对象：宿主传 getter 活引用，模块内一律 `deps.X` 延迟求值 | ✅ 「依赖」「注入对象」<br>❌ 「配置」「参数」 | 例：`frontend/src/bridge/bridge-ui.ts:21`；约定见 `AGENTS.md`「前端侧」；契约守卫 `frontend/test/core/ai-panel-deps-contract.test.ts` |
| **ctx** | ①`ai/` 域从组合根拆出的兄弟模块沿用原 `ctx` 名，语义与 deps 相同；②工具执行体拿到的**工具 ctx**（只有 `session` / `toolMessage` / `stream`，**没有** `requestActionApproval` / `getScopeRoot`） | ⚠️ 两个所指必须看上下文；写新代码优先用 deps，沿用 ctx 的存量模块不要顺手改名（改名会让既有注释与方案文档的指代全部失效） | ①`frontend/src/ai/chat/ai-changes-ui.ts:19`；②遮蔽教训见 `frontend/src/ai/agent/ai-subagents.ts:386-391`；另见 `actx`（app_control 动作 ctx：`scope` / `callerSessionId` / `requestActionApproval`），`frontend/src/ai/session/ai-session-app-actions.ts:6` |
| **extras** | 少数兄弟模块的第二注入参数（在 `ctx` 之外单独传的一小组额外能力） | ✅ 「额外注入」 | `frontend/src/ai/agent/ai-agent-view.ts` 第 9 行 `createAIAgentView(ctx, extras)` |
| **options / opts** | **调用方选项**（本次调用的开关，如 `readOnly` / `viewKind` / `patchReview`），与「宿主注入面」是两件事 | ✅ 「选项」「opts」<br>❌ 把 deps 叫 options | `frontend/src/bridge/bridge-ui.ts:46-49`（`openVirtualDoc(name, content, opts)`） |
| **注入面** | deps 上暴露给某模块的**键的集合**（宽度）。它是「键抄错静默失效」与「搬走协调者只是转移耦合」两个风险的弱代理，不是拆分门槛 | ✅ 「deps 面」 | 判据文案见 `AGENTS.md:68`；用法示例 `frontend/src/settings/settings-pane-run.ts:8` |
| **宿主** | 注入方 / 组装方。前端语境 = `main.js`（组合根）；Go 语境 = Wails 运行时接线（`host.go`） | ⚠️ 两端各有所指，跨端沟通时写明「前端宿主 / Go 宿主」 | 前端：`editor-groups.ts:28`「宿主注入的宽 deps」；Go：`host.go` |
| **组合根** | 唯一持有全局状态、唯一 import 一切、只装配不实现的那一层：前端 `frontend/src/main.js`、Go 根包 `main` | ✅ 「composition root」（引用外部说法时）<br>❌ 「入口文件」「主文件」 | `frontend/src/main.js`；Go 侧 `app_core.go`（`NewApp` 装配）；分层口径 `frontend/arch-policy.mjs:67` 的 `TIERS` 第 4 档 |
| **分区**（AREA）/ **tier** | arch-policy 的可校验单位：21 个 `AREAS`，tier 0–4 决定谁能 import 谁（R1 方向、R2 同层隔离） | ✅ 「arch 分区」<br>❌ 与「域」混用（域是自然语言的职责组，分区是机器校验的单位，多数情况一一对应但不等价） | `frontend/arch-policy.mjs:79`（`AREAS`）、`:67`（`TIERS`）；检查器 `frontend/scripts/arch-check.mjs`（`npm run arch:check`） |
| **服务** | 「一组状态的唯一所有者 + 一个稳定接口」的实例（`state/*-service.ts`，实现 `Service` 接口）。是否进容器是实现细节 | ✅ 「状态服务」<br>❌ 「Service 类」（Go 侧的 Service 是另一回事，见 §3） | 接口 `frontend/src/core/service.ts:17`；实例 `frontend/src/state/doc-service.ts`、`workspace-service.ts`、`settings-service.ts`、`notify-service.ts`、`ui-shell-service.ts` |
| **服务容器** | 按依赖顺序创建、按反向顺序销毁的最小容器（`register` / `get` / `dispose`）。当前**装了 3 个服务**：`doc`、`workspace`、`ai-user-questions`（注册点 `frontend/src/main.ts:554-580`，每完成一个域的服务化就注册一行） | ✅ 「container」<br>❌ 与插件能力容器混用——那是 `plugin/plugin-container.ts`（插件能力注册表，另一回事） | `frontend/src/core/ui/container.ts:58`（2026-12 随 core 四簇下沉从 `core/container.ts` 迁入）；注册点 `frontend/src/main.ts:549-580`；其余三个服务（settings / notify / ui）由组合根手工 `new`、不进容器 |
| **状态服务化** | 把 `main.js` 顶层的裸 `let` 收进服务实例的动作，有明确「该做 / 不该做」判据（身份型状态、状态簇、多写点 → 该做；配置快照、单例槽位、重 deps 模块 → 不该做） | ✅ 「服务化」 | `frontend/arch-policy.mjs:18-37`（判据正文）、`frontend/src/core/service.ts:5-15`（同一份判据的副本，改一处要同步另一处） |
| **Feature** | **本仓库没有这个层级**。只有两处注释借用：一处在说「消费方 / 组合根侧」，一处在说「模块（分节）边界」——两处所指还不一样 | ❌ 不要用它指代任何东西；说「域模块 / 分区 / 组合根 / 分节」 | `frontend/src/core/service.ts:32`、`frontend/src/settings/settings-wordcount.ts:5`（两处都待改写，见 §4） |

## 3. 框架层名词（Go 后端）

| 术语 | 定义 | 同义词 / 禁用词 | 代码中的对应物 |
|---|---|---|---|
| **域** | `internal/<域>` 一个包 = 一个域（纯引擎，不 import `main`、不碰 `App`）；根 `package main` 的职责靠文件名前缀分类 | ✅ 「internal 域」 | 包清单见 `AGENTS.md`「目录结构」与 `docs/repo-layout/go.md` |
| **Service** | **Go 侧专指「Wails 绑定承载类型」**：`internal/<域>` 里只放「确实要暴露给前端」的方法的类型 | ⚠️ 与前端「服务」同词不同义（那边是状态所有者）<br>❌ 把域内其它导出方法也塞进来（会静默变成前端可调绑定） | `internal/memo/service.go` 的 `type Service struct{}`；纪律注释见该文件头 |
| **服务化嵌入** | 根 `App` 用**未导出类型别名**匿名嵌入 `*XxxService`，靠方法提升把域方法变成绑定，前端 FQN 仍是 `main.App.<Method>` | ✅ 「服务化」（Go 语境） | `app_core.go:90`（`memoService = memo.Service` 等别名块）、`:158` 起（匿名嵌入字段） |
| **绑定 / 绑定面** | Wails v3 的绑定就是 `*App` 的方法集；「绑定面」= 这些方法的集合，逐行基线锁定，多一个少一个都红 | ✅ 「绑定方法」 | `testdata/app_bindings_baseline.txt`（方法名逐行，当前 466 行 = 3 行表头 + 463 个方法）；守卫 `app_bindings_guard_test.go` 的 `TestAppBindingBaseline` |
| **探针**（probe）<br>~~已退场~~ | **2026-12-01 起不再是本仓库的机制**：`app_wiring.go` 与它四张表（`initProbes` / `startupProbes` / `compositionProbes` / `optionalProbes`）、`app_wiring_test.go`、`App.wireEventHooks()` 已整套删除。文档里提到「探针」= 历史名词 | ❌ 不要再用它描述现状；说「钩子基线为 0」或「依赖只走 `New(Deps)`」 | 退场说明 `AGENTS.md:99`；现行守卫 `arch_policy_test.go:258`（`TestGoArchPolicy`）、`:306`（`TestGoHookBudget`）、`:397`（`TestRootGlobalBudget`）、`app_lifecycle_test.go:13`（`TestAppServiceTableContract`） |
| **分层 L0–L3** | Go 侧的四个允许方向：L0 叶子（纯函数）→ L1 引擎（`internal/<域>`）→ L2 绑定（`Service`）→ L3 组合根（根 `main`） | ✅ 「L1 引擎」「L3 组合根」 | `AGENTS.md:95`「分层与注入范式」；守卫 `TestGoArchPolicy` / `TestGoHookBudget` / `TestRootGlobalBudget` / `TestAppServiceTableContract`（`arch_policy_test.go:258` / `:306` / `:397`、`app_lifecycle_test.go:13`） |

## 4. 待确认（已知不一致，尚未裁决）

| 项 | 现状 | 为什么不确定 |
|---|---|---|
| ~~视图型标签页是 **7 类**还是 **12 类**~~<br>✅ 已裁决（2026-12-05） | 按「不写死数字」处理：`frontend/src/core/tab-kinds.ts:7` 的注释已改为「本表登记的那几类」并注明「类数以 `TAB_KINDS` 数组长度为准，写数字必过期」。当前 `TAB_KINDS` 共 12 项（browser / memo / terminal / agent / team / sidechat / groupmember / orchestration / appPage / dbTable / dbConsole / dbRedisKey） | 两种口径（过期注释 / 刻意只算早期那一族）都能自圆其说，于是绕开口径之争：注释不再声明类数，需要数字时以数组长度为唯一真源。当时的标签页方案存档里写的「7 类」只是历史记载，不再作为口径 |
| ~~`frontend/src/core/service.ts` 指向的 `shell/services.ts`~~<br>✅ 已修（2026-12-07） | 原注释说「具体有哪些服务由 `shell/services.ts` 的 `Services` 类型声明」，但 `frontend/src/shell/services.ts` **不存在**；已改为指向 `main.ts` 的 `AppServiceMap`（真实声明处）。同文件导出的 `pickService`（`:34`）与 `ServiceRegistry`（`:28`）仍全仓无引用 | 注释指向已对齐。剩下的是「这两个导出算不算死代码」——容器实际走 `Container<AppServiceMap>` 泛型，不经过它们；是否删除需维护者定 |
| 「标签」是否收敛 | AI 动作文案固定用「标签」（`close_tab` / 「关闭标签」，`frontend/src/ai/core/app-action-catalog.ts:49`），文档与 UI 长文案用「标签页」 | 动作名属于对外契约（模型已按此训练出习惯），改名有成本；本表暂按「两处合法」处理，是否统一需维护者定 |
| `Feature` 的两处注释 | `core/service.ts:32`（「仅供 Feature / 组合根使用」）与 `settings/settings-wordcount.ts:5`（「分节即 Feature 边界」） | 都是从 dsh/Cordis 借来的词，但两处所指不同（前者≈消费方，后者≈模块边界），且仓库没有这一层。改写方向需确认（本表已把它列为禁用词） |
| `AGENTS.md:97` 仍要求「删 `app_wiring.go` 对应探针」 | 该文件与整套探针机制已于 2026-12-01 删除（`AGENTS.md:99` 自己写明了退场），但同一节的迁移配方（`:97`）还留着这条动作 | 属同文件内前后文不一致：可能是退场时只改了一处。是否改写 `AGENTS.md:97` 需维护者定（本表不擅自改规范文件） |
| doc 是否需要显式类型 | 全仓没有 `Doc` 类型；`doc` 一律是 `any` / `Record<string, any>`，字段靠 `createDoc` / `createVirtualTabDoc` 两个工厂的返回形状约定（`DocxBlock` 是 Word 渲染的无关类型） | 是否引入 `DocLike`（像 `bridge-app-page-view.ts:23` 的 `AppPageViewDocLike` 那样按模块窄化）属于设计选择，不在术语裁决范围内 |

## 5. 误用对照（写文档 / 提 issue 时照这列改）

| 别写 | 改成 | 理由 |
|---|---|---|
| 标签对象 / Tab 对象 | doc（文档对象） | 代码里没有「标签对象」 |
| 面板 / 窗口（指分栏单元） | 编辑器组（分组） | 「面板」在本仓库指视图内部面板，「窗口」指原生窗口 |
| 编辑区 | 内容区 | 与 `#tabs-host` 的实际范围一致 |
| 第一族 / 第二族（单独使用） | 视图型虚拟标签页中的「业务对象类 / 应用页面类」 | 代码里只有 `TAB_KINDS` 的 kind，没有「族」 |
| Feature（指模块） | 域模块 / 分区 / 分节 | 本仓库没有 Feature 层级 |
| Service（指前端状态所有者） | 服务（前端）/ 状态服务 | 避免与 Go 的 Wails 绑定 `Service` 混为一谈 |
| 注入面 > N 就拆 | （无固定数字）按「形状 / 副作用边界 / 可验证性」三条判 | 数字门槛已于 2026-12-01 废止，见 `AGENTS.md:68` |
