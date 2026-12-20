// frontend/arch-policy.ts：前端分层架构契约（唯一真源）。
//
// 目的：把「谁能依赖谁」从散落在 AGENTS.md 的自然语言，变成机器可校验的规则。
// 参照 deepseek-harness / ZCode / opencode 的共同做法：边界声明 + 门禁命令 + 存量渐进收编。
//
// 用法：
//   node scripts/arch-check.mjs            # 全量检查
//   node scripts/arch-check.mjs --changed  # 只检查 git 改动涉及的文件
//   npm run arch:check
//
// 规则（按优先级）：
//   R1 分层方向：模块只能 import tier ≤ 自身的分区（tier 越小越底层）。
//   R2 同层隔离：同 tier 的不同分区之间不得直接 import（跨域一律经 deps/ctx 注入或组合根接线）。
//   R3 未登记分区：src/ 下出现策略未登记的分区目录 → 红（新分区必须在这里声明职责与层级）。
//   R4 循环依赖：分区级依赖图不得有环。
// 违反 R1/R2 的存量边登记在 arch-baseline.json，只减不增；新增边必须改设计或先在基线里说明理由。
//
// ── 状态服务化判据（2026-12 定，从 doc / workspace 两组实践中总结）─────────────
// 服务化 = 把 main.js 顶层的裸 let 收进类实例，由 core/ui/container.ts 装配。
// 判断标准不看「变量个数」，看这个状态有没有唯一的语义所有者。实测结论：
//
// ✅ 该做
//   · 身份型状态：当前文件、当前工作区根。有明确语义、多处读、写点集中且必须一致。
//     （DocService 6 字段 / 320 处引用；WorkspaceService 1 字段 / 23 处引用）
//   · 状态簇：同域多个变量共享生命周期（如群聊的 runtime/sidebar/view/memberView 5 个对象）。
//     收成一个命名空间，消掉一组平铺 let。
//   · 多写点的状态：写路径分散是 bug 温床，收进服务后写点必然经过同一个所有者。
//
// ❌ 不该做（做了只会更差，别拿"消除 let"当理由）
//   · 配置快照（settings）：高频读、整体替换、写点本就只有 1 个。包成 settingsSvc.value 会让
//     400+ 个读点全部变长，可读性净损失，而一致性风险本来就不存在。
//   · 单例对象槽位（explorer）：一个变量换成服务的一个字段，只多一层间接，零收益。
//   · 创建依赖很重的模块：把 createExplorer 那 27 行 deps 搬进服务，等于把耦合换个地方写
//     （AGENTS.md「搬走协调者只是转移耦合」）。槽位化可以，创建逻辑留原地。
//
// 接入方式：main.js 里 services.register({id, create}) + services.get(id)；
// 服务间依赖写 deps（如 deps: ['workspace']），容器保证先建依赖、销毁时反向。
//
// ── 分节拆分判据（2026-12 定，从 settings-ui / ai-group-runtime 两组实践总结）──────
// 大文件内部常已用 `// ===== 名称 =====` 分节。分节能拆成独立模块吗？**看状态归属，
// 不看行数**。实测两个极端：
//
// ✅ 可以整节拆（settings-ui，1522 → 857）
//   各节状态互不相干：字数统计的缓存、主题的「已应用值」、窗口的「已应用值」各自
//   只被本节函数读写。判据是机器可查的——统计每个模块级状态的读写点，全部落在同
//   一节内即可拆。拆完 settings 一行测试锚点都没动。
//
// ❌ 不要按分节拆（ai-group-runtime，2201 行）
//   引擎共享同一套状态机：speak 调用 8 个内部函数、runDiscussion 调用 11 个，且都
//   读写 groups / streams。硬按分节拆的结果是「每个模块都要把 groups/streams/notify
//   当参数传进来传出去」——状态机没解耦，只是从闭包搬到了参数列表，还多了跨模块
//   调用协议。这不是重构，是搬家。
//   这类文件只能外提**真正独立**的函数：不碰共享状态 + 不调用工厂内其他函数。两个
//   条件都满足才搬（ai-group-runtime 筛出 10 个，140 行）。
//
// 三个操作要点（都踩过）：
//   · 含顶层执行的分节（模块加载时立即渲染/绑事件）搬走前必须先改成工厂 + 显式
//     init()。照搬顶层执行会把时机从「宿主加载时」改成「本模块加载时」，表面等价，
//     实际取决于 import 顺序，出问题时极难查。
//   · 分节共读的 DOM 引用表（elsSettings 这类）要先独立成模块，否则任何分节想拿它
//     都得经宿主中转，等于没拆。
//   · 跨分区 import 会多出一条新边（arch-check R1/R2 拦下）。正确做法是改成 deps
//     注入，而不是往基线里加一行。

// ── 服务边界判据（R5–R7，2026-12 定，从 core/ui/container.ts + state/ 五个服务的实践总结）──
// 上面两套判据回答「要不要拆」，这三条回答「拆完长什么样」。缺了它们，服务化产出的东西会
// 变成事实上的规范——后来者只能照抄，说不出为什么，也不知道边界在哪。
//
// R5 服务化射程
//   上面「状态服务化判据」写的是「main.js 顶层的裸 let」。实际射程是**任何宿主的顶层可变
//   状态簇**，不限 main.js：模块级（缩进 0）或顶层工厂 `createXxx(){…}` 的函数体（缩进 4）。
//   统计口径（守卫按此实现，别改成"数所有 let"）：
//     · 计入：该层级的 `let/var`、以及 `const x = new Map()/Set()/WeakMap()/WeakSet()`
//     · 不计：函数内部的局部 let —— 那是实现细节，不是状态所有权
//     实测（2026-12）：240 个文件有此类声明，合计 1,380 个；ai-panel 142 / main 42。
//     若把函数内 let 也数进来，ai-panel 会变成 381、全仓 3,572（几乎每个文件都"超标"），
//     那样的阈值只会制造噪音。
//   守卫不做「≤N 硬阈值」（240 个文件全超标），改「登记 + 只减不增」：
//     ≥20 的最大簇登记在 SERVICE_TARGETS，实际值超过登记值即红；服务化落地后登记值
//     必须下调——下调就是进度，和其它基线守卫同一套语义。
//
// R6 三层角色（服务 / 域模块 / 纯函数，各自能拿什么）
//   service  可变状态的唯一所有者 + 稳定方法面。**只在 state/ 分区声明，只由组合根 new。**
//            服务之间不互相 container.get，依赖写成构造参数（arch-check R1/R2 保证 state/ 内无环）。
//   domain   `createXxx(deps)` 编排层。deps 收 service 实例 + 宿主回调；自身不持有裸状态。
//   pure     无状态、无 DOM、可单测；不 import 宿主。
//   实测（2026-12）：state/ 下 5 个 Service（Doc/Workspace/Settings/Notify/UiShell），
//   `new *Service(` 全在 main.ts，零违规——守卫把它钉住，防止后来者在域模块里直接 new。
//
// R7 域模块 deps 允许的形状
//   收：① service 实例 ② 宿主回调（函数）③ 只读配置对象
//   不收：可变容器（类型侧已由 deps-container-guard 拦）、宿主 let 的 getter 属性
//   getter 活引用本身是合法的过渡形态（AGENTS.md「导出可变 let 状态一律 getter 活引用」），
//   但它是「状态还没有主人」的信号：新模块一律收 service，不要新增 getter 注入。
//   **本条不配守卫**：要判定"这个 getter 是活引用还是快照"必须看运行时行为，静态扫描判不出，
//   硬造一条只会误报。规则留作评审指引，机械约束靠 R6 的构造边界。

/** 服务类声明所在分区：R6。 */
export const SERVICE_CLASS_DIR = 'state/';

/** 唯一允许 `new *Service(` 的文件：R6（组合根）。 */
export const SERVICE_CONSTRUCTOR_FILE = 'main.ts';

/**
 * R5 登记表：宿主顶层可变声明 ≥20 的状态簇。只减不增。
 *
 * 每条：file（相对 src/）、mutable（登记时的实测值）、decision（怎么处置）、note（为什么）。
 * 服务化落地后把 mutable 下调；**上调需要在提交信息里说明**，否则守卫会红。
 */
export const SERVICE_TARGETS = [
    {
        file: 'ai/ai-panel.ts',
        // 63 → 56（2026-12-04 B27–B29）：重读表改租约（−1），补水任务 / 访问表 /
        // 两处定时器迁进 session/ai-session-hydration-controller（−4），保护集合函数随所有权走（−1），
        // 模型切换留痕表迁进 settings/ai-model-actions.ts（−1）。
        mutable: 56,
        decision: 'planned',
        note: '第 0 刀：拆 5 个服务（ai-config / ai-session / ai-stream / ai-tools / ai-ui），'
            + '25 个 Map/Set 容器随服务走。这是全仓最大的状态簇，也是唯一在闭包里的。'
            + '2026-12 已落三处状态：① 每会话提示词缓存 → state/ai-prompt-cache-service.ts'
            + '（promptCache / promptJobs 两个 Map 迁出，142 → 140）；'
            + '② 正计时停止抑制表 → tools/bundles/timer-bundle.ts 的 createCountupStopSuppressor()'
            + '（裸 Set 连主人一起交出，工具侧与事件侧共享同一实例，140 → 139）；'
            + '③ 多实例回合租约的重试状态 → session/ai-session-lease.ts'
            + '（leaseWarned / leaseReleaseStates 无第二读者，随实现整体迁出，139 → 137）。'
            + '④ S0-1：四个「宿主只做一次传参、读写全在被传模块内」的容器随消费方自持——'
            + 'changesSummaryFold → ai/chat/ai-changes-ui.ts，todoStates → ai/chat/ai-todos.ts'
            + '（宿主唯一的外部写点收成 resetDoneTimer），toolFoldState → ai/tools/ai-tool-cards.ts，'
            + 'agentRegistry → ai/agent/ai-subagents.ts（137 → 133）。'
            + '⑤ S0-2：单读者容器随唯一读者整体迁出——thinkScrollFollow（WeakMap）连'
            + 'aiThinkScrollState 搬进 ai/chat/ai-think-scroll.ts（fidelity 已登记）；'
            + 'lifecycleStartedSessions（Set）的「has + add」收成 markLifecycleStarted，'
            + '落 ai/session/ai-lifecycle-started.ts（133 → 131）。'
            + '⑥ S0-3：6 个「单调序号 / 世代令牌」收进 ai/core/ai-seq.ts'
            + '（titleJobSeq / compactSeq / classifierSeq / aiShellRunSeq / noteSeq / ctxPopSeq），'
            + '宿主只留调用；id 字符串形态由 ai-seq 测试钉住（131 → 125）。'
            + '⑦ S0-4：三个节流时间戳随提示/闸门走——archiveOverflowAt 连 notifyArchiveOverflow'
            + '整函数搬进 ai/session/ai-archive-notice.ts（fidelity 已登记）；'
            + 'autoCompactWarnedAt / bgReconcileAt 的读者是 17 / 7 依赖的宿主大函数，'
            + '只把闸门搬进 ai/core/ai-throttle.ts，宿主留一行调用（125 → 122）。'
            + '⑧ S0-5：面板运行时缓存两组——lastScrollbarGutter / smoothScrollUntil → '
            + 'ai/chat/ai-scroll-runtime.ts（窄接口，不污染零状态的 ai-scroll-follow）；'
            + 'lastBuildSavedTokens / ShrinkPressure / ShrinkRatio + slimShrinkNoteAt → '
            + 'ai/chat/ai-build-metrics.ts（同一件事的四个面，留痕冷却收成 shouldMarkShrinkNote），'
            + 'contextEstimate 的四个 setter 直接指向模块（122 → 116）。'
            + '⑨ S0-6：permissionLifecycleHook → ai/approval/permission-lifecycle.ts'
            + '（注入槽与调用口退回审批域，ai-panel 只 import）；PLAN_MODE_DENIED_TOOLS → '
            + 'ai/tools/ai-plan-mode-guard.ts，把散在 executeToolInner 里的 mcp__ / plugin__ 前缀'
            + '规则与名单收成一个判定；memoryFallbackNotified 是只写不读的死态（代码注释亦自认'
            + '「面板内已无消费者」），连两处 setter 与消费端一并删除（116 → 113）。'
            + '⑩ S1：配置落盘路径（比较-交换 / sealed 留档 / 镜像去密钥 / 读-写世代 / 三条基线）'
            + '整体迁进 ai/config/ai-config-writer.ts，11 个持久化元数据随之走；'
            + 'config 值本身与 bootstrap/reload 的启动编排仍留宿主（读路径与会话接管交织，见 S1b）'
            + '（113 → 102）。'
            + '⑪ S2：会话列表本体会话列表本体与加载态迁进 ai/session/ai-session-list-state.ts'
            + '（sessions / sessionsLoaded / sessionsReady / drafts / workspaceDrafts）。'
            + 'registry 仍管「怎么改」（get/set 指向新模块），宿主 105 处读取改走 sessionList()；'
            + '写口从 3 行 let 赋值收到 replaceSessionList（registry-guard 白名单同步）（102 → 97）。'
            + '⑫ S3：会话「进行中登记 + 世代号」六件套（sessionReloading / startingTurns / '
            + 'startingTurnSeq / compactPreparationSeq / compactPreparationAbort / switchSeq）'
            + '进 ai/session/ai-session-inflight.ts；容器给活引用、标量只给发号与比对函数'
            + '（97 → 91）。'
            + '⑬ S5a：后台作业四张表（bgJobIndex / bgJobLive / bgJobCursors / bgUpdateListeners）'
            + '归 createAISubagents 自持，宿主经 *Ref() 取活引用（91 → 87）。'
            + '⑭ S4a：stickBottom 归 ai/chat/ai-scroll-runtime.ts（滚动意图本就属滚动域）、'
            + 'inlineEdit 归 ai/chat/ai-inline-edit-state.ts（编辑会话；不塞进零状态的'
            + 'ai-inline-edit 纯函数库）（87 → 85）。'
            + '⑮ 顺手纠一处误分类：composerMod 是 createAIComposer 的句柄、从不重新赋值，'
            + 'let 改 const（它不是状态，之前被计入 85）（85 → 84）。'
            + '⑯ S4b：压缩任务（oneShot）的独占槽进 ai/session/ai-compact-run.ts。'
            + '它和 streams 的关键区别是「全局单例」，原来只靠注释说明；搬进模块后单例写在'
            + '一个槽上，谁想按会话复制都绕不过去（84 → 83）。'
            + '⑰ S6 收口（137 → 83）：剩下这些**有意保留**，不是没做完——'
            + '(a) config 值本身与 bootstrap/reload 读路径（bootstrap 读盘后要 adoptWorkspaceSession、'
            + '按 viewedId 决定是否重绘，与会话接管交织；硬切会变成一层空壳转发）；'
            + '(b) streams / stream（每会话流表，70 处引用，随流式状态机整体评估）；'
            + '(c) mode（7 处局部同名遮蔽 const mode = externalModeOf(...)，全局替换会误伤那 7 段，'
            + '而 float/fullscreen 布局无测试覆盖，不值得为 1 个状态冒这个险）；'
            + '(d) 面板本地 UI 槽位（floatCollapsed / scrollLastTop / usagePopoverEl / '
            + 'modelListPickerEl 等）：单宿主单写点、无跨模块消费者，按 R7 判据「只多一层间接、'
            + '零收益」，搬出去就是刷指标；'
            + '(e) 定时器句柄与一次性 promise（fontSaveTimer / listRefreshTimer / evictTimer / '
            + 'configReady 等）：与各自 DOM/IO 循环同生共死，离开宿主没有意义。'
            + '⑱ S7（83 → 82）：压缩生命周期整体迁进 ai/session/ai-compact-flow.ts——'
            + 'startCompact / finishCompact / cancelOneShot 与结算四件（settleCompact / '
            + 'settleCompactPreparation / clearCompactRuntime / resumeAgentNoticesAfterCompact），'
            + '连「准备闸」compactStartingSessionId 一起走：闸的写点只有这几个函数，读点 15 处'
            + '（忙判定 / 会话登记 / 发送门禁）改走模块导出 compactPreparationSessionId() / '
            + 'compactStartingOf()。state-ownership 是单向守卫（实际 82 < 登记 83 不会红），'
            + '所以这一格必须手工下调，否则少掉的会在下次改动里悄悄长回来。'
            + '⑲ TE-SKILLS（82 → 81）：技能扫描与它的按会话根分桶缓存（AI_SKILLS_CACHE_TTL/MAX + '
            + 'skillsCacheByRoot）一起迁进 ai/skills/ai-skill-scan.ts。缓存随扫描走是关键——'
            + '「谁写谁清」从此在一个文件里；槽对象按会话根稳定，设置页仍用 .at = 0 就地失效。'
            + '⑳ propose_patch 执行体（81 → 80）：熔断表 patchAttempts（patchHash → {count, lastCode}）'
            + '随执行体进 ai/tools/ai-patch-exec.ts——读写它的一直只有补丁那一段，交出去后宿主'
            + '不再持任何「单个工具专属」的容器。'
            + '㉑ 提交 7 渲染目标（80 → 78）：renderTarget 与 lastRenderedSessionId 随'
            + 'chat/ai-transcript-view.ts 走——它们是同一个「这次画到哪 / 上次画了谁」状态的'
            + '两个面，留在宿主只会让支线渲染有机会改主面板游标。'
            + '㉒ 审批登记簿（78 → 77）：pendingApprovals（toolCallId → 待审批条目）随'
            + 'approval/pending-registry.ts 走。它此前是「表在宿主、登记/裁定/取消也在宿主」的'
            + '半截状态，审批域只能算文案层；交出表后三个写口（hold / decide / cancel）与表在同一个'
            + '文件里，补丁卡与状态条各走窄门面（register/get/table）。'
            + '㉓ 组合工厂 B13–B17（77 → 65）：五个长尾批把同域的「函数 + 它读写的那几个状态」'
            + '一起搬进 compose/*.ts 的工厂，12 个宿主 let 随之离场。**这一格是主线手工下调的，'
            + '不是某一批自己改的**——state-ownership 是单向守卫（实际 65 < 登记 77 不会红），'
            + '不手工下调，少掉的 12 个会在下次改动里悄悄长回来（与第 ⑱ 条同一教训）。'
            + '搬走的：会话侧 applyLoadedAIConfig / scope 相关三格、chat 侧渲染窗口与折叠态、'
            + 'turn 侧起轮令牌与节流戳。剩下的 65 见 ⑰ 条分类，仍按 (a)–(e) 有意保留。'
            + '㉔ B18 收口（65 → 63）：pendingAsks / pendingEnvCreations 两张表交进'
            + 'approval/pending-requests.ts，与早已交出的审批表同族。它们此前是「一张交了、'
            + '两张没交」的半截状态——宿主同时持三种 pending 容器，登记 / 取消 / 全清 / '
            + '「哪些会话在等」四处各写一遍。交出后 take* 把「取回并移除」收成一个动作'
            + '（原来 get + delete 两行，漏掉 delete 会让表只涨不降、取消对同一会话生效两次），'
            + 'forEachSessionOf 一次给出两张表的保护名单（漏一张，LRU 淘汰会抽空正在等用户的'
            + '会话正文，卡片变白屏）。**本格收益不是行数**（ai-panel 只少 2 行）：22 处引用'
            + '改成方法调用，省下的行被新注释吃掉；它买的是「三种 pending 表各有唯一实现」。',
    },
    {
        file: 'main.ts',
        mutable: 42,
        decision: 'partial',
        note: '已有 5 个服务（doc / workspace / settings / notify / ui-shell）消化了一部分；'
            + '余下的按服务化判据逐个判定，不追「清零」（配置快照与单例槽位明确不该服务化）。',
    },
    {
        file: 'editor/structure/structure.ts',
        mutable: 56,
        decision: 'exempt',
        note: '结构面板的渲染缓存 + worker 句柄：单宿主 + 单写点，没有跨模块消费者，'
            + '属「单例对象槽位」（判据 ❌ 第三条：只多一层间接，零收益）。',
    },
    {
        file: 'db/grid/db-table-grid.ts',
        mutable: 37,
        decision: 'exempt',
        note: '表格视图的滚动/选择/列宽缓存：DOM 生命周期内自洽，退窗口即失效，'
            + '不是跨模块共享状态。',
    },
    {
        file: 'explorer/explorer.ts',
        mutable: 31,
        decision: 'exempt',
        note: '判据 ❌ 第二条点名的「单例对象槽位」。',
    },
    {
        file: 'reading/reading.ts',
        mutable: 28,
        decision: 'exempt',
        note: '阅读模式是独占式视图（show()/close()），状态随视图生命周期，无跨域消费者。',
    },
    {
        file: 'editor/editor-groups.ts',
        mutable: 19,
        decision: 'planned',
        note: '【2026-12-02 判定：该服务化，但只限「分组树三件套 + groupSeq」】'
            + 'editorGroups / splitRoot / focusedGroupId / groupSeq 四个状态共享同一生命周期，'
            + '被判据 1、2、3 同时命中：shell/session-restore.ts:299,308 与 named-sessions.ts:251,260 '
            + '**写** setFocusedGroupId / setSplitRoot，bridge 的 9 个视图经 addDocToFocusedGroup 写 docIds；'
            + '且分组被序列化进会话（跨 DOM 生命周期）。另 11 个是拖拽/定位/rAF 等视图运行期状态，'
            + '零外部消费者，属 exempt。'
            + '数字由 26 修正为 18：原缩进口径把 8 个模块级函数的局部 let 算进来了（改用 TS AST 计数）。'
            + '18 → 19（2026-12-09）：+tabDragSession——跨分页拖动会话（源 gid + 标签宽度），'
            + '源条 dragstart 建立、dragend 释放，目标条通过 acceptExternalDrag 拿到 id/span 参与落点判定；'
            + '与 dragTabId / dragTabGroupId 同属拖拽运行期状态，零外部消费者，随 disposeTabReorders 一起清。',
    },
    {
        file: 'bridge/memo/bridge-memo-view.ts',
        mutable: 11,
        decision: 'exempt',
        note: '【2026-12-02 判定：不该服务化】单窗口实例自持，无跨域消费者——'
            + 'openMemoTab 命中已有 doc 就 activate，一个窗口最多一个便签标签；'
            + '所有状态 key 是 scope / scope|相对路径 / item.id，**没有任何状态按标签页 id 分桶**；'
            + 'createBridgeMemoView 仅 2 个调用点（主窗口 + 便签独立窗），各持一份互不共享；'
            + 'shell 只走方法面（open/list/add/update/remove），全仓无文件 import 其状态名。'
            + '数字由 24 修正为 11：原缩进口径把 13 个函数局部 let 算进来了（改用 TS AST 计数）。',
    },
    {
        file: 'editor/views/editor-csv-view.ts',
        mutable: 20,
        decision: 'exempt',
        note: 'CSV 视图的编辑缓冲与选择态：随标签页生命周期，无跨域消费者。',
    },
];

/** 分区层级：0 最底层，数字越大越靠近组合根。 */
export const TIERS = {
  0: '纯基础：无业务语义，谁都可以依赖',
  1: '横向能力：单一基础设施（如插件系统），被功能域使用但不含业务语义',
  2: '功能域：单一业务能力，只依赖 tier 0 / 1',
  3: '集成域：编排多个功能域，或持有跨域桥',
  4: '组合根：装配全部，不被任何分区依赖',
};

/**
 * 分区定义。owner 用于回答「这个目录归谁负责」，role 是该分区允许出现的职责。
 * 新增分区必须在此登记，否则 R3 报红。
 */
export const AREAS = {
  core: {
    tier: 0,
    role: '纯基础：转义 / 格式化 / DOM 工厂 / 图标 / 存储 / 事件总线 / 格式化器 / 通用 UI 原语（右键菜单、图片灯箱、编辑菜单）/ 审批规格构造',
    constraint: '不得出现业务语义、不得 import 任何域分区',
  },
  types: {
    tier: 0,
    role: '跨域类型声明（.d.ts 与纯类型模块）',
    constraint: '只放类型，不放运行时代码',
  },
  plugin: {
    tier: 1,
    role: '插件基础设施：加载与生命周期、上下文隔离、命令/工具/服务/视图/设置面板注册、AI provider 桥',
    constraint: '只依赖 core；各功能域可直接使用它（它是横向能力，不是宿主的一部分）',
  },
  state: {
    tier: 1,
    role: '状态服务：有明确所有者的共享状态（文档 / 工作区 / 设置 / 通知 / UI 宿主）',
    constraint: '只依赖 core；不得依赖任何业务域。服务之间单向依赖，出现循环说明划分错了',
  },
  editor: {tier: 2, role: '编辑器域：Ace/jsoneditor 封装、视图模式、查找替换、多光标'},
  explorer: {tier: 2, role: '文件树域：树/列表渲染、展开态、文件操作入口'},
  reading: {tier: 2, role: '阅读模式域：书籍、分页、阅读主题'},
  onboarding: {tier: 2, role: '首次启动向导：三选一模式、按模式给设置、首屏示意图（不持有业务状态）'},
  settings: {tier: 2, role: '设置域：设置页各 pane、设置项规则、同步通道'},
  terminal: {tier: 2, role: '终端域：ConPTY 会话、dock 视图'},
  writing: {tier: 2, role: '写作域：写作模式 UI、排版、起名器'},
  db: {tier: 2, role: '数据库域：SQL 结果视图、连接状态'},
  maven: {tier: 2, role: 'Maven 域：依赖树、构建入口'},
  'git-graph': {tier: 2, role: 'Git 图谱域：提交图渲染'},
  devtools: {tier: 2, role: '调试台域：日志/网络/性能面板'},
  orchestration: {tier: 2, role: '编排域：编排批次树视图'},
  'app-pages': {tier: 2, role: '应用页面域：页面清单与导航'},
  capture: {tier: 2, role: '截图域：屏幕截图遮罩的选区几何、标注模型、渲染与导出合成（只依赖 core；入口在 shell/windows）'},
  dev: {tier: 2, role: '开发模式专用：mock 后端与开发期工具'},
  shell: {
    tier: 3,
    role: '宿主集成层：app_control 动作、菜单、文档服务、窗口形态、插件接线',
    constraint: '不含纯 UI 原语（已下沉 core）；不含插件基础设施（已独立为 plugin 分区）',
  },
  bridge: {tier: 3, role: '跨域桥：虚拟标签页创建点、AI 会话与内容区的接线'},
  ai: {tier: 3, role: 'AI 域：面板、会话、工具执行、子代理'},
  '(root)': {tier: 4, role: '组合根：main.js 与顶层装配，可依赖全部'},
};

/** 允许的同层跨区依赖（成对声明，双向都要写）。现有边一律先进基线，这里只放「设计上就该存在」的。 */
export const ALLOWED_SAME_TIER = [
  // 暂无：同层跨区一律经 deps/ctx 注入或组合根接线
];

/** 检查扫描的扩展名。 */
export const SOURCE_EXTS = ['.ts', '.js', '.tsx', '.mjs'];

/** 扫描时跳过的目录。 */
export const SKIP_DIRS = ['vendor', 'node_modules'];

/** 基线文件（存量违规，只减不增）。 */
export const BASELINE_FILE = 'arch-baseline.json';
