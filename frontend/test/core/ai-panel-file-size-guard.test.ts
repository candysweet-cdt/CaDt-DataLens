// ai-panel.ts 拆分守卫：行数基线只减不增 + 已迁出域回流锚点。
//
// 背景：phase4（docs/finished-plans/frontend-split-phase4.md）收口时
// 19,474 行，收口后 5 天涨到 22,876 行（+17.5%）——收口后的 11 个新特性无一例外内联进主文件，
// 而 39 个兄弟工厂模式（factory + 显式 deps 注入）现成可用。main.js 已有同类护栏
// （main-file-size-guard.test.ts：行数基线 + 回流守卫 + 运行时契约），被点名的最严重超线
// 文件反而裸奔。本护栏把「增长失控」变成「增长显式申报」：新增逻辑请放进 ai/<域>/ 兄弟模块，
// 主文件只留接线与薄转发。
//
// 与 main-file-size-guard 的差异：main.js 是无 export 的组合根，拆出模块的 deps 契约错误
// （getter 属性 vs 函数形状）曾致启动即崩，所以那边必须有「运行时」那一半。ai-panel.ts 的
// 兄弟模块全部有独立行为测试（ai-turn-steer-wiring / ai-group-model 等），运行时契约在各自
// 模块的测试里，本文件只管「行数 + 回流」。被锚定函数的既有薄转发（如 buildApiMessages）
// 按「只许薄转发」锚定，不误伤 phase4 批准的委托层。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {stripTypes} from '../_helpers/source-normalize.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const panel = stripTypes(readFileSync(here + '../../src/ai/ai-panel.ts', 'utf8'));
test('工作树启动清理读取会话根前，数据根预热缓存已初始化', () => {
    const cache = panel.indexOf('const dataRootWarmInFlight');
    const prune = panel.indexOf('worktreeMod.pruneStartup()');
    assert.ok(cache >= 0 && cache < prune);
});
// 与 `wc -l` 同口径：末尾换行不算一行（split 会多出一个空元素）
const panelLines = panel.split('\n').length - (panel.endsWith('\n') ? 1 : 0);

// 拆分行数快照。**只许往下调**（拆得更多了就改小并写明批次）；上调必须在这里写明原因。
// 22876（立基线）：phase4 收口 19,474 后 5 天涨到 22,876（+3,402，11 个特性内联），
// 从本行起恢复「只减不增」。
// 22876 → 22740：phase5 C1 拆出 usage/ai-usage-render.js（额度胶囊 + 弹层 body 绘制，−136）。
// 22740 → 22691：phase5 C2 拆出 tools/ai-delete-path.js（delete_path 清单解析 + 审批卡组装，−49）。
// 22691 → 22584：phase5 C3 拆出 session/ai-backing-workspace.js（沙盒根缓存）与
// session/ai-session-groups.js（分组簿记），创建/切换会话状态机留守（−107）。
// 22584 → 22605（get_session_stats 接线）：app_control 的只读会话统计动作——
// 装配、跨会话口径（锚点保存/还原）与读范围判定全在 session/ai-session-insight.js，
// 主文件只增 import 1 行 + 工厂接线 16 行 + 薄转发 4 行；无域逻辑回流。
// 22605 → 22676（权限能力表接线）：executeToolInner 入口 +6（deny-only 兜底）、
// browserActGate +37（页面交互审批闸，文案/站点键已下沉 tools/ai-browser-act.js）、
// 六个分支各 +2 行调用（+12）、decideApproval 记住分支 +10、会话字段归一 +5、
// scopeDescription 文案 1 行（同一行内改写）；表与过滤逻辑全在 security/permission-policy.js。
// 22676 → 22681（tool-action-registry P1）：11 个薄分发标签迁出 switch（−24）、
// executeToolInner 查表插桩 +5（3 注释 + 2 代码）、import +1、构造区 forwardEntries bundle +23
// （原 case 内守卫随迁进 run 闭包，异常语义逐字保持）；净 +5，未能下调（守卫随迁是必要成本）。
// 22681 → 22625（tool-action-registry P3 首批）：reminder_* 四工具执行体迁
// chat/ai-reminders.js 的 createReminderToolHandlers（−61）；构造区并入域 bundle +4、
// 迁出锚注释 +2。首个域 bundle 落地，守卫同步启用行为化取键。
// 22625 → 22628（B 批只读动作）：governance/usage 两个动作的转发分支（+3）与
// factory 接线（+4）——但同批把 permissions-report / usage 文本全放进 security/ 与 session/ 模块，
// 净增仅 3 行（另有并行会话的提取抵掉了其余增量），故按实上调。
// 22628 → 22660（A 批 P1 compact_session 接线）：insightMod 增 6 个依赖（审批/落盘/
// 空闲判定/startCompact/flash，+10 行）、app_control 分支 +4、轮末消费钩子替换 +3、trigger.kind
// 支持 'ai' +2、normalizeSession 两个字段 +11；文案、登记语义与轮末逻辑全在 session/ai-session-insight.js，
// 审批规格在 security/ai-action-specs.js。
// 22660 → 22666（activity 留痕）：面板取宿主注入的 activityLog 并转成 logActivity
// 注入给 insightMod（+6 行）；具体记什么（跨会话读统计 / 压缩登记与执行）在
// session/ai-session-insight.js，中文动作名在 settings/activity-pane.js。
// 22666 → 22685（过期计划清除）：import +1、工厂接线 +9（`createAIPlanCleanup`，
// 4 个 getter 依赖）、openPlan 墓碑守卫 +6（放在 plan 判空之后 / status 分支之前，approve 补写与
// 虚拟预览两个分支都拦）、返回面 `planCleanup` +3；清 activePlan / 写墓碑的判定全在
// session/ai-plan-cleanup.js（含独立测试），分类纯函数在 core/plan-cleanup.js。
// 22685 → 22716（get_health）：自检聚合器工厂注入 12 个 getter（+30 行，含注释）+
// 一个转发分支（+4）；文本装配全在 session/ai-health-report.js，面板不留逻辑。
// 22716 → 22778（appdata 访问审查修复 + 会话指向收口，未提交批次）：净 +62，没有域逻辑
// 回流，增量全在审批/执行入口的接线——① appdata 敏感路径的审批侧收口：子代理写 appdata 确定性
// 拒绝（requestApproval +11）、auto 档的静默放行（source=auto）强制转 ask（+5）、appDataSensitive
// 计入 delete 风险合成（+4）、compact_session / browser_act 的「本会话总是允许」remember 分支
// （+11）；② 群成员 appdata 读拒绝 memberAppDataDeny（+9，判定在 security/permission-policy.js 的
// appDataAccessVerdict）+ read / outline / search / grep 四个执行体各 +2；③ 会话指向收口：读写键
// 统一到 session/ai-session-scope.js 的 activeSessionKey（含新 import 面）。该批仍在并行会话里
// 收口，未逐块对齐 CHANGELOG；收口后若继续增长，按新批次另记一行，别在此行上累加。
// 22778 → 22721（AP-4a）：中断回合横幅的渲染与续跑话术拆到
// chat/ai-interrupt-banner.ts（appendInterruptedTurnNotice / renderInterruptedTurnNotice /
// AI_INTERRUPT_RESUME_PROMPT，净 −39：import +1、工厂接线 +6、薄转发 +1）。「继续回合」的收口
// resumeInterruptedTurn 留守（忙判定 / 重绘 / 用户可见失败的 flash，test/core/audit-
// 按本文件源码锚定其非空 catch），横幅点按经 deps 回调进主文件。AP-4 的另一半（支线对话桥
// sideChat* 十三个函数）本批未拆：实测 deps 面 26 键 > 20，按「deps 面超标即停手」搁置。
// 22721 → 22628（AP-8a）：session_history 执行体拆到 session/ai-session-history.ts
// （runSessionHistoryQuery / sessionHistoryMessageText，净 −93）。磁盘 JSONL 优先 + 归档 sidecar
// 拼接 + 硬预算截断 + 翻页文案全在模块里，主文件只注入 backend / sessionUseDisk 两个活引用；
// 同时清掉迁走后不再使用的三个 AI_SESSION_HISTORY_* import。
// 22628 → 22466（AP-17a）：应用注入消息卡的渲染拆到 chat/ai-app-message-render.ts
// （appMessageKey / renderAppMessage，净 −162）。卡片结构、收起展开、渲染↔原文切换、Markdown
// 懒渲染缓存全在模块里；三份内存态（appMsgExpanded / appMsgRawView / appMsgHtmlCache）随模块迁走
// ——宿主既不读也不清，按消息 key 记忆。deps 仅 3 键（appendUserVideos / buildImageStrip /
// renderMarkdown）。窗口切换的渲染家族（renderTarget / renderMessages / renderMessagesInner）
// 仍留主文件，属 AP-17 本批。
// 22466 → 22370（AP-17b）：工具卡 / 审批卡的文字层拆到 tools/ai-tool-card-text.ts
// （toolArgsSummary / toolStateText / renderPendingApprovalPlaceholder / approvalTraceNote /
// APPROVAL_SOURCE_LABELS，净 −96）。**零 deps**——全是纯函数 + 一个无状态占位条渲染器，
// 只有 APPROVAL_SOURCE_LABELS 与 approvalTraceNote 内部互调，不再引用宿主闭包。
// ai/tools/ai-tool-cards.ts 的 ctx 形状不变（仍按这四个名字取用，只是绑到模块）。
// 22370 → 22306（AP-17c）：用户消息的三类附件渲染拆到 chat/ai-message-attachments.ts
// （appendUserImages / appendUserVideos / appendUserAttachmentCards，净 −64）。图片条走宿主
// buildImageStrip、文本附件卡走 openAttachmentDoc，deps 仅 2 键；AI_ATTACH_PLACEHOLDER 留守
// （renderMessage 的「纯附件占位不显示」判定还在主文件）。
// 22306 → 22143（AP-4b）：支线对话标签页的桥拆到 chat/ai-sidechat-bridge.ts
// （12 个函数 + 内存态 sideChatEditMedia 随迁，净 −163）。deps 26 键全是惰性箭头（多数被注入项
// 是闭包里靠后的 const，直传会 TDZ），模块内零写宿主状态——按 修订的 deps 判据放行，
// 由 test/core/ai-panel-deps-contract.test.ts 对账（该批把覆盖从 18 提到 19 个契约工厂）。
// 调用点改为直调 sideChatBridge.x(...)，不留薄转发，所以 movedOut 只登记不转发。
// 22143 → 21978（AP-17d）：消息分发渲染拆到 chat/ai-message-render.ts
// （renderMessage / renderModelSwitchNote / renderSlimShrinkNote / shouldShowTurnMeta +
// 纯附件占位常量 AI_ATTACH_PLACEHOLDER，净 −165）。七条分支的路由、用户气泡、引用块、
// 超长折叠、稀疏信息行判定都在模块里；deps 14 键（含 settings 对象与可能为 null 的
// openVirtualDoc，后者必须直传——包成箭头会让「无主窗注入」从静默跳过变成运行时炸）。
// 渲染家族的 renderTarget / renderMessages / renderMessagesInner 仍留主文件。
// 21978 → 21888（AP-17e）：图片预览 / 全屏灯箱 / 右键菜单拆到 chat/ai-image-preview.ts
// （showImagePreview / showImagePreviewMenu / showImageFullscreen / openWidgetFullscreen /
// openMarkdownImage / closeHostLightbox / lightboxForHost / copyPreviewImage / savePreviewImage，
// 净 −90）。两份内存态（预览菜单单例、hostLightboxes WeakMap）随迁；deps 6 键。
// 21888 → 21842（AP-17f）：流式状态条的 ticker 与阶段文案拆到 chat/ai-stream-ticker.ts
// （streamPhaseOf / refreshStreamingPhrase / ensureProcessTicker / stopProcessTicker + ticker
// 句柄 processTicker，净 −46）。deps 11 键全读（三张待办表 / 会话与流查询 / 人设文案 / 面板节点）。
// 21842 → 21796（AP-17g）：文件引用升级拆到 tools/ai-file-ref-enhance.ts
// （enhanceAIFileRefs / markFileRefChip + stat 缓存 aiRefStatCache，净 −46）。deps 4 键全读。
// 21796 → 21484（AP-15a）：只读工具七件（list_dir / read_file / code_outline /
// read_image / read_video / search_text / glob）的执行体从 executeToolInner 的 switch 抽到
// tools/bundles/read-bundle.ts，注册表查表直达（净 −312）。插桩顺序不变（闸 → 旁路 → 兜底 →
// 查表 → 预载 → switch）；code_outline 的 maintain 写闸四件套原样迁入，仍走原写审批链。
// 同批把 ai-tool-wiring 的 BUNDLE_SOURCES 补齐（独立 bundle 的 input 字段参与参数对账）。
// 21484 → 21487（审查 P0 修复）：read-bundle 的 deps 接线改 `(...args)` 展开透传，
// 附 4 行原因注释，净 +3。基线是上界，故并行会话未提交的改动（sessionModelRef 回落）落地后
// 若使主文件更小则天然满足，无需再调；若其净增行，则由那批自行上调并在注释里说明。
// 21487 → 21236：normalizeAIConfig（209 行）+ normalizeProfile（27 行）
// + normalizeActiveSessionMap（13 行）整体搬到 ai/config/ai-config-normalize.ts。
// 它们都是纯函数（输入脏数据 → 输出结构完整的配置），此前无法单测；
// 唯一的宿主耦合 isMock/mockEmpty（dev mock 演示配置）改成显式参数。
// 21236 → 21072（，第 0 刀第一批）：每会话系统提示词缓存（promptCache /
// promptJobs 两个 Map + promptCachedAt / rememberPrompt / forgetPrompt 三个访问函数）
// 迁到 state/ai-prompt-cache-service.ts，由 main.ts 装配、ai-panel-deps 注入。
// 主文件净 −17 行：删 27 行（2 个 Map 声明 + §8 四个访问函数），加 10 行（服务注入、
// 缺注入 fail-fast、对外取值口）。这是面板第一个真正服务化的状态簇：
// arch-policy R5 登记随之下调 142 → 140，R6 三条守卫同时生效（服务类只在 state/、
// 只由 main.ts new、域模块不反查容器）。
// promptTextOf 未删：返回面与 ai-session-insight / ai-manage-dialogs 的 deps 键名都是它，
// 现在是一行 `(id) => promptSvc.textOf(id)` 的对外契约取值口，不是内部转发壳。
// 21072 → 20908（，AP-15b）：记忆 / 偏好 / 技能 / 通知 / 工作日志 / 会话检索
// 六族 14 个工具的执行体迁到 tools/bundles/memory-bundle.ts（−164 行：删 194 行 case，
// 加 30 行 import 与注册）。这一族是按「case 的闭包依赖面」选出来的——实测 14 个工具
// 只依赖 1~5 个宿主符号，而 app_control（18）/ background_command（17）/ propose_patch
// （13）属密集共享执行体，继续留主文件。偏好写入改走 mutatePreferences 回调：
// 模块拿不到 config 对象，无法绕过 saveAIConfig + 重绘链路（arch-policy R7）。
// 20908 → 20680（，AP-15c）：内置浏览器族 16 个工具（navigate / back / forward /
// reload / snapshot / screenshot / click / type / press_key / wait / scroll / hover /
// select / evaluate / resize / close）的执行体迁到 tools/bundles/browser-bundle.ts
// （−228 行：删 245 行 case，加 17 行 import 与注册）。页面动作闸（站点授权 / 接管态）
// 与 browser_evaluate 的审批链（只读档拒绝 → 写档弹卡带全文与指纹 → 完全权限直通）原样
// 保留，模块只编排；ctx.session 的标签页身份与截图追加是工具语义（改传入的 ctx，不是宿主闭包）。
// 20680 → 20562（，AP-15d）：计时器与定时任务 7 个工具（timer_list / start_timer /
// stop_timer / schedule_list / schedule_create / schedule_delete / schedule_toggle）的执行体
// 迁到 tools/bundles/timer-bundle.ts（−118 行：删 133 行 case，加 15 行 import 与注册）。
// 正计时停止的抑制表原先是对闭包里的裸 Set（工具侧写、事件侧读），现在连主人一起
// 交给 createCountupStopSuppressor()——工具 bundle 与 handleTimerEvent 共享同一实例。
// 20562 → 20484（，AP-16a）：多实例回合租约（105 行）整体迁到
// session/ai-session-lease.ts，连同它自持的 leaseWarned / leaseReleaseStates
// 两个容器（宿主顶层可变状态 139 → 137）。调用点零改动：panel 只留薄转发。
// leaseOwnerLabel 刻意留在宿主——它读的是窗口绑定的工作区路径（窗口级语义），
// 为搬家去扩 root-scope 守卫的合法用途白名单不值得。
// 同时把 ai-agent-notices 里租约相关断言改读新模块（断言关心重试与分区守卫在不在，
// 不关心写在哪个文件）。
// 20484 → 20404（，AP-16b）：内置浏览器的宿主侧能力（页面交互闸
// browserActGate / 标签页惰性创建 ensureBrowserTab / 脚本结果解包 browserEvalObject /
// 页面快照文本 browserSnapshotText）迁到 tools/ai-browser-host.ts。这四项正是
// tools/bundles/browser-bundle.ts 的 deps 来源，搬走后那条依赖链从「闭包」
// 变成「模块导出 + 薄转发」。审批语义（read=deny / edit+auto=ask / full=allow、
// 同 origin 记住、输入不回显）逐字保留。
// 20404 → 20172（，AP-16c）：MCP / 插件工具 / 外部能力来源的审批与执行链
// （desktopDispatchGate / invokeMcpToolWithApproval / executeMcpTool / executePluginTool /
// notifyPluginTaskDone / formatPluginToolResult / invokeExternalMcp /
// approveExternalProviderUpload / approveExternalWrite，263 行）迁到
// tools/ai-external-tool-exec.ts。三段原先藏在「session_history」这个分节名下
// （只有 8 行真是 session_history），改 MCP 审批的人根本找不到。
// 三条不变量逐字保留：桌面闸在审批链之前（审查 P1-1）、
// 插件工具执行前重判、longRunning 不套超时。宿主状态不变（137）。
//
// **20172 → 20180（，会话注册表 P1）——本次是上调，理由必须写清楚。**
// 六批搬迁已经搬完「能搬的函数簇」，剩下的 20k 行卡在三个全局可变状态上
// （sessions 152 处 / config 267 处 / streams）。要真正减下去只有一条路：
// 把这些状态服务化，让依赖它们的业务逻辑能被搬走。
// 本批（P1）在 ai-panel 里构造 createSessionRegistry（get/set 闭包保活引用），
// **不替换任何调用点**，所以只增不减（+8：import 一行 + 构造七行）。
//
// **服务化期间的上调纪律**：P2–P3 接管 18 个业务写点时，`sessions.push(x)` 会变成
// `sessionRegistry.add(x)`（每处多几个字符），行数预计继续小幅增长。这种情况下
// 每批按**实际需要**上调并在此处追加一行记录，**不预先放水**（不一次抬到某个
// 宽裕的上限——那等于这几批的守卫失效）。
// **P6 完成后必须重新评估并把基线压回去**：那时依赖 sessions 的业务逻辑已搬走，
// 行数才该降。方案与分批见 docs/finished-plans/ai-panel-session-registry.md。
// **P3 上调 +2（，会话注册表 P3）**：bridgeDiscardOrchestrationSession 处加了
// 两行注释，说明「查找保持 findIndex、只把删除收口到注册表」的理由（byId 对空 id 短路，
// 换掉会改变空 id 的语义）。这是最小改动原则的记账，不是新逻辑。
// 20182 → 19971（状态服务化 S0–S6 收口）：行数不是这批的主指标——六批主要搬
// 状态（137 → 83），行数只减 199。但基线仍按「只减不增」棘轮：不调下来的话，这 199 行
// 可以在下一次改动里悄无声息地涨回去，收口就等于没收。
// 19971 → 19853：T1 把 cognition_read/edit/status、todo_write、env_list/env_create 六个 case
// 搬进 tools/bundles/{cognition,env,todo}-bundle.ts（−118，含三处接线与注释净额）。
// 19853 → 19739：T2 把 write_file/edit_file/delete_path 搬进 tools/bundles/file-write-bundle.ts。
// 19740 → 19678：T3-1 把 check_command/stop_command 搬进 tools/bundles/command-bundle.ts。
// 19853 → 18332（S7 压缩域）：startCompact / finishCompact / cancelOneShot +
// 结算四件（settleCompact / settleCompactPreparation / clearCompactRuntime /
// resumeAgentNoticesAfterCompact）+ 准备闸 compactStartingSessionId 整体迁进
// ai/session/ai-compact-flow.ts，宿主只留 deps 接线与五个薄转发（这一批第一次是净减）。
// 18332 → 18081（TE1/TE2 回合执行器）：startRound(182) + finishStreamError(21) +
// finishStream(149) 迁进 ai/turn/ai-round-runner.ts；宿主留 deps 接线、三个薄转发与四个
// 新动作（patchAssistantCard / 计划卡显示态 get/set / 两个计数的清零）。
// 18081 → 17885（TE3 工具批次）：handleToolRound(246) 迁进 ai/turn/ai-tool-round.ts；
// 宿主留 deps 接线、一个薄转发与 wipe-guard 活跃度的一对动作。
// 17885 → 17550（TE4 起轮编排）：startSessionTurnInner(417) 迁进
// ai/turn/ai-turn-start.ts；宿主留 deps 接线、一个薄转发与 clearPendingEdit 一个动作。
// 四批（TE1–TE4）合计 18,654 → 17,550，回合相关只剩 handleEvent 一个路由器。
// 17550 → 17393（TE-SKILLS）：技能目录解析 / 扫描合并 / 按会话根分桶的 TTL 缓存
// 迁进 ai/skills/ai-skill-scan.ts（listSkillsRaw 112 + 缓存 22 + resolveSkillDirs 15 +
// parseSkillText 27 + rank 表 1）；宿主留 deps 接线与一个薄转发。
// 17393 → 17403（依赖倒置 R2/R4）：唯一一次**上调**，原因是两次「从平铺到表」的
// 结构性改写——R2 把 18 个 UI 回调换成 roundUiDispatch 分派表，R4 把 21 个兄弟域句柄换成
// roundBuild / roundQueue / roundCompact / roundAudit / roundPlanApproval 五个契约对象。
// 模块侧合计少 39 个 deps 键，宿主侧多 10 行：这是「一处可枚举」换来的，不是新增逻辑。
// 后续批次仍按只减不增执行；要再动这个数，先说明为什么表不能留在模块侧。
// 17403 → 16547（依赖倒置「按分节搬」四例）：
// ① 自动审批分类器（job/queue/cache/inflight 自持）→ security/ai-auto-classifier.ts −188
// ② Git 快捷操作窄豁免令牌表 → security/ai-git-flow-token.ts −13
// ③ 自动会话标题队列（titleJobs/titleAttempts/pending 自持）→ session/ai-auto-title.ts −96
// ④ 生图/视频执行体（无状态流程）→ gen/ai-gen-tool.ts（switch 与插桩顺序留主文件） −198
// 四例都配了行为测试（合计 0 → 52 例），基线随之下调以锁住收成。
// 16547 → 16535（依赖倒置收编三条 ⚠）：提问草稿表搬进 ai-ask-cards 自持、
// patch-card 的审批表与 session-list 的窗口表各收成一个写口（详见 deps-container-guard 的说明）。
// 16535 → 16471（架构评估第一批）：三个会话 / 工作区只读查询
// （bridgeListSessions / Brief / Workspaces，原 91 行含两份重复的运行状态判定）
// 搬进 ai/session/ai-session-queries.ts；宿主只留三行转发 + 9 键 deps 接线。
// 16471 → 16457（架构评估提交 1）：bridgeRenameSession / bridgeSetSessionGroup
// 搬进 ai/session/ai-session-commands.ts（16 例行为测试）；宿主两个公开方法各一行转发
// + 10 键 deps 接线（比原实现多出的是显式能力划分，不是新逻辑）。
// 16471 → 16457 → 16451（架构评估提交 2 第一步）：bridgeSwitchSession 的
// 「补正文 → 委派 switchSession → 返回实际落到的会话」适配也并进 ai-session-commands.ts
// （switchTo，+1 键）；宿主一行转发。
// 16457 → 16451 → 16377（架构评估提交 2 第二步）：bridgeNewSession（109 行）
// 搬进 session/ai-session-create-command.ts（17 例行为测试）；宿主一行转发 + 21 键 deps。
// 净减 74 行：模块侧 193 行，但搬走的是带注释的 109 行实现。
// 16451 → 16330（提交 3）：编排快照投影（88 行）搬进
// session/ai-orchestration-projection.ts 的纯函数；宿主留 38 行应用两份清单（21 例测试）。
// 16377 → 16330 → 16280（提交 4）：编排执行会话生命周期（88 行 / 5 个桥）
// 搬进 session/ai-orchestration-sessions.ts（15 例测试）；SCOPE_RANK 唯一份也随它出主文件。
// 16330 → 16280 → 15943（提交 5）：消息原地编辑（364 行）搬进
// chat/ai-inline-edit-controller.ts（20 例测试，含最小假 DOM 的结构与按键验证）。
// 这批净减最多，因为搬走的是面板里最长的一段「读 DOM → 改数据 → 起轮」。
// 15943 → 15608（提交 6）：轮次块渲染（renderTurn 174 + 压缩摘要卡 120 +
// 工具等待判定 10 + 终项 18 + 折叠文案 11）搬进 chat/ai-transcript-blocks.ts（13 例测试）。
// 15943 → 15609 → 15527（第二阶段：输入框草稿）：
// 草稿的按会话 / 按工作区暂存（104 行）搬进 session/ai-composer-drafts.ts（15 例测试）。
// 15,527 → 14,895（第二阶段后半）：群成员工具 145 行 → ai-group-member-tools.ts；
// 审批结果文案与审计参数 → approval/decide-result.ts；写入 / 删除执行协调各 205 / 170 行 →
// tools/ai-write-exec.ts / ai-delete-exec.ts；el 的 94 键 DOM 引用表 96 行 →
// panel/ai-dom-refs.ts；59 个零引用转发别名 + 11 项零引用死函数/状态（模块化残留，
// 守卫见 no-dead-aliases.test.ts）。七批合计 −728。
// 14,799 → 14,690（会话导出）：exportSession(36) + loadAllArchivedForExport(21) +
// buildSessionMarkdown(62) 共 118 行实现搬进 session/ai-session-export.ts（12 例行为测试）；
// 宿主留 1 行薄转发 + 5 键 deps 接线，调用点（菜单 / 命令面板 / 对外 API）零改动。
// 14,690 → 14,522（propose_patch 执行体）：157 行 case 体搬进 tools/ai-patch-exec.ts
// （13 例行为测试），连同 patchResultText(28) 与熔断表 patchAttempts 一起迁出；宿主留一行
// `return patchExec.execute(input, ctx)` + 8 键 deps，switch 的插桩位置与顺序一位未动。
// 宿主可变状态同时 −1（81 → 80）：最后一个「只有补丁自己在读写」的 Map 交还给执行体。
// 14,522 → 14,367（提交 7 渲染目标）：renderTarget / lastRenderedId / renderMessages
// 外壳 / renderSideChatInto / renderMessagesInner 共 207 行搬进 chat/ai-transcript-view.ts
// （用户可见行为零变化，靠 8 例状态机测试 + 既有渲染测试兜底）；宿主留 4 行薄转发 + 39 键 deps。
// 可变状态再 −2（renderTarget 与 lastRenderedSessionId 随渲染器走，80 → 78）。
// 14,367 → 14,300（提交 9 第一步 消息区绑定）：8 个监听 + 两个观察者共 86 行搬进
// chat/ai-transcript-bindings.ts（10 例行为测试）；宿主只留一次 createAITranscriptBindings({…}).bind()。
// 14,300 → 14,146（审批登记簿）：hold / decide / cancel 三入口共 148 行搬进
// approval/pending-registry.ts（14 例行为测试，含「先落授权再结算」等安全顺序）；宿主三个
// 函数各留一行转发 + 24 键 deps，`pendingApprovals` Map 随表一起交出去（可变状态 78 → 77）。
// 14,146 → 14,088（会话导航）：switchSession（108 行，六个切换入口的收口）搬进
// session/ai-session-navigation.ts（14 例行为测试：世代作废 / 同 id 保持现场 / 补水期间改点 /
// 支线重定向 / 收尾顺序）。宿主留一行转发 + 39 键 deps（三个宿主状态走 getter/setter）。
// 14,088 → 14,095（端口收口，**唯一一次为架构收益上调**）：把上一批那 39 个平铺键
// 收成 18 个（会话状态端口 7 方法 / UI 刷新端口 8 方法 / 草稿端口 3 方法 + 11 个宿主动作）。
// 宿主侧多了 7 行对象字面量（键名分组后每行更短、可读性更好），换来的是一批的教训：
// 「deps 平铺键数」才是后续搬迁的成本主因（39 键那批净减只有 58 行，5 键那批是 109 行）。
// deps-shape 的渲染回调棘轮同时从 6 降到 0；基线只能收不能放，下次再涨必须回来说明理由。
// 14,095 → 13,917（命令审批闸门）：approveCommandForRun（202 行，安全路径）搬进
// approval/command-run-gate.ts（15 例行为测试，其中判定链用真实现、只桩副作用）。
// 宿主留 1 行转发 + 16 键 deps；插桩顺序（静态判定 → 端侧 → 远程 / 转人工）逐字未动。
// 13,917 → 13,589（消息区操作按钮）：appendActions（92 行）+ handleMessageClick（83 行）
// 搬进 chat/ai-message-actions.ts（15 例行为测试，最小假 DOM 上真跑渲染与分发）。
// 两者成对搬：按钮改名而点击分支没跟的失效表现是「点了没反应」，没有任何报错。
// 13,917 → 13,715（会话诊断）：showSessionDiagnostics（95 行）搬进
// session/ai-session-diagnostics.ts（9 例行为测试：如实报告 / 三种索引状态 / 读失败不中断 /
// 占位会话写「未载入」/ 复制按钮的两态）。宿主留 1 行转发 + 11 键 deps。
// 13,715 → 13,670（会话回退）：rewindToMessage（89 行，**安全路径**）搬进
// session/ai-session-rewind.ts（13 例行为测试：忙则拒 / 拿不到写权就放弃 / 重读后按 _mid
// 重新定位 / 定位失败绝不按旧下标裁 / 截断→落盘→重绘→finally 释放的固定顺序）。
// 13,670 → 13,645（面板头部绑定，bindPanelInteractions 第 1 组）：
// 头部与新建会话操作条的 13 处点击绑定搬进 panel/ai-panel-chrome-bindings.ts
// （13 例行为测试：悬浮窗关闭的两条分岔 / ⌄ 在按钮内部且有键盘可达性）。
// 13,645 → 13,611（第 2 组）：头顶气片 12 条绑定 → panel/ai-panel-chip-bindings.ts
// （15 键）+ 统计/上下文/额度弹层 9 条绑定与两个 document 监听 → panel/ai-panel-popover-bindings.ts
// （10 键），共 22 例行为测试。这两个模块接手了原在主文件的两处 document 级监听，
// 守卫也同步改为跨文件合计（否则搬家后计数归零、守卫静默失效）。
// 13,611 → 13,586（组合工厂 B1·panel 域）：三个气片/弹层绑定工厂的装配、消息区
// 绑定、面板级右键菜单、回底按钮、尺寸拖拽手柄一起搬进 compose/panel-factory.ts。
// 净减只有 25：端口对象本身约 110 行，替换掉的装配约 110 行——这批的收益是**形态验证**
// （第一个工厂，deps 契约守卫同步扩到 *Ports），不是行数。
// 13,586 → 13,581（组合工厂 B2·chat 域装配）：七个消息渲染/操作模块的装配
// 搬进 compose/chat-factory.ts（端口 25 键）。净减同样只有 5：这批模块的 deps 本来就短，
// 端口定义把省下的行吃掉了。**这是组合工厂路线的真实节奏**——装配搬家本身不赚行数，
// 它赚的是「后续把函数体搬进工厂时不再需要逐键声明 deps」，函数体那步才是净减来源。
// 13,581 → 13,478（组合工厂 B3·session 域装配）：会话列表 / 前台会话切换 /
// 会话回退 / 输入框草稿 / 历史查询五段装配搬进 compose/session-factory.ts（端口 21 个顶层键、
// 97 个键位）。**净减只有 103，只比门槛多 3 行**，原因与 B2 同源：会话列表那一段的 54 个键里
// 几乎没有注释可搬，而原来的两处内联闭包（后台轮次停止入口 17 行 / 聚焦工作区 key 10 行）
// 搬进工厂后变成 9 个端口键，两块基本互相抵消。**净减/端口键 ≈ 4.9（按顶层键）/ ≈1.1（按键位）**——
// 主线按 README 的判据（连续两批低于 2 就停下评估）决定这条路线还要不要继续。
// 12,880 → 12,051（第 2 波 B8–B12，共五批并行）：这是净减率最好的一波——
// B8 handleEvent 的 8 个 case 体下沉成 handler 表（chat/ai-stream-event-handlers.ts，−127）、
// B9 executeToolInner 的存量 case 全部收编进 toolRegistry bundle（−166）、
// B10 settings 四个菜单/浮层构造器进城（settings/ai-settings-menus.ts，−227）、
// B11 读授权链与 MCP 配置动作进城（−178）、B12 上下文与状态栏四个函数进城（−132）。
// **规律：搬函数体（这一波）比搬装配（上一波 −701/5 批）净减率高 1.6 倍**——
// 装配批的上限是「deps 行数 − 端口定义」，函数体批则整段搬走、只留回调端口。
// 12,051 → 11,340（第 3 波第 1 轮：B13 + B15 + B16 按行区间隔离并行）：
// 三批同时跑，ai-panel.ts 的 hunk **全部自动合并**（九处接壤一处都没打架），只有
// deps-shape 的 BASELINES 一处文本冲突。净减 −711，比第 2 波（−829/5 批）的单批均值高：
// 长尾小函数搬进工厂后彼此互调不再需要 deps 键，几乎没有端口成本。
// · B13 session 长尾 −195（落 session-factory + session-actions-factory）
// · B15 panel/settings 长尾 −334（落 panel-factory，新建会话入口族另起 session-create-factory）
// · B16 tools 长尾 −182（先把 875 行的 tools-factory 拆出 tools-functions-factory 638 行，
// 再搬长尾——拆文件本身不算净减，但把装配与实现分了界，后续批才有地方放）
// 11,340 → 10,554（第 3 波第 2 轮：B14 + B17，零冲突）
// · B14 chat 长尾 −254（落 chat-factory，521 → 898）
// · B17 turn 域函数体 −532（新建 turn-factory 925 行，接 34 个函数体）
// 第 3 波两轮合计 −1,497（12,051 → 10,554），是至今净减最多的一波：
// 长尾小函数搬进工厂后彼此互调不占 deps 键，端口成本几乎为 0；
// 而同域函数还带走了它们原来的宿主符号读取，主文件的转发壳也跟着变薄。
// **注意 B17 留了 26 个同名薄转发壳**（streamOf / compactOf 这类被几十处引用）——
// 那是刻意的：改几十个调用点的风险大于留壳的成本。后续清理见 B19。
// 10,554 → 10,552（B18 状态簇外置）
// 只减 2 行——**这批的收益不是行数**，是状态所有权：pendingAsks / pendingEnvCreations
// 两张表交进 approval/pending-requests.ts（与早已交出的审批表同族），22 处引用改成方法调用，
// 省下的行被新注释吃掉。换来的是「三种 pending 表各有唯一实现」，以及 take* 把
// 「取回并移除」收成一个动作（原来 get + delete 两行，漏 delete 会让表只涨不降）。
// state-ownership 的 mutable 同步 65 → 63（见 arch-policy 第 ㉔ 条）。
// 10,552 → 10,406（B19 import 清理）
// B3–B17 一共把 400 多个函数与它们的域一起搬走，但**import 没说再见**：AST 扫出 279 个
// 具名导入在主文件里已零引用（占 594 个导入的 47%），其中 49 段 import 声明整段为空。
// 删掉后净减 146 行。价值不在行数：这些导入让读代码的人以为主文件还在用那些常量与工具
// （`AI_SESSIONS_KEY` / `analyzeDangerousCommand` / `createAIWorktree`…），实际上它们
// 早随函数进了 compose/*.ts 与各域模块——「看起来在用其实没用」比行数更费解。
// 注意：删 import 时**别名不许丢**（`import {aiScopeOf as currentScopeOf}` 重写成
// `import {currentScopeOf}` 会报 TS2305），这一条是踩过回滚后才发现的。
// 10,406 → 10,324（注释精简，机械可验证的两档）
// **这批只动注释，一行代码没改**（diff 里非注释行 0 处）。两档：
// ① 断行合并 55 块 / 省 57 行：只在句末标点（。；！？）处断行。
// 第一版按空格硬断省了 95 行，但把 `grep -n "// ----------"` 从中间截断、还把两个
// 独立句子拼成一行——「文字一字不差」不等于「可读」，判据设计错了，推翻重做。
// ② 搬迁记账模板句 18 处 / 省 18 行：形如「xxx() 已迁进 compose/xxx.ts（B13）…」
// 的句子在 19 处重复，保留第一处（它解释「为什么还留原名」），其余删。
// 另有 262 个块因「单个句子本身就超宽」被跳过——印证原注释是一句一行，没有排版浪费。
// 这也说明：这文件的注释不是水分，1,978 行里绝大多数是踩坑记录。
// 10,324 → 10,059（注释压缩：删过程、留结论）
// **这批只动注释，一行代码没改**（`git diff -U0` 的 223 个 hunk 全是 `//` 行，非注释行 0 处；
// 注释行 1,903 → 1,638，净减 265 全部落在注释上）。
// ① 过时行号改写 8 处 / 11 个失效行号：文件从 13,611 缩到 1 万行后，「970 行
// createSessionBusyProbe」「第 3047 行」「3045 行构造期取值」「16k 行之后」
// 「880 行前被引用」「1988 行注入」「6000 行之前 / 895、903 行」全都指错位置，
// 一律只删行号、结论逐字保留（提升语义 / TDZ 那几条一句没动）。
// ② 直译废话删除 6 行：3 个失去 import 锚点的纯批次标签（「轮次块渲染（提交 6）」等）、
// 1 行纯 `//` 空行、2 处「通知失败不影响主流程」式复述。
// 行尾那 3 处 `// 会话已删除或不在本窗口：静默丢弃` **没删**——删它们动的是代码行，
// 会让「diff 非注释行 0 处」这条不成立。
// ③ 多行叙述压缩 214 块 / 808 行 → 549 行（净减 259）：只剥排查时间线、被推翻的假设、
// 重复举例与演变史。约束（不许 / 必须 / 否则）、数字（638 MB → 3.13 GB、90%、12px）、
// 标识符、事故的具体表现、handleEvent 的认领链与 executeToolInner 五段插桩顺序一字未动。
// 逐块做关键词守恒自检（标识符 / 数字 / 反引号 / 引号内容），实质信息 0 处丢失。
// 62 个分节标题与 `浮窗是独立进程` 那行（ai-config-reload-race 的切片锚点）逐字未动。
// 10,059 → 9,861（B21：提问状态机整体搬进 state/ai-user-questions-service.ts）——
// 删掉 settleAsk / handleAskTimeout / setupAskTimer / toggleAskPause / submitAskAnswers / skipAsk /
// cancelPendingAsks / runAskQuestion 及其超时设置解析，净减 198 行；同时减少 2 条宿主依赖
// （chatDomain 的 pending.asks 整张表、排队模块的整条记录交付）与 1 张宿主待办表。
// 真搬代码，不是注释瘦身：行数下降与业务依赖减少在同一批发生。
// 9,861 → 9,765（B22+B23）：B22 删掉 chatDomain 的两条视图回环端口（renderTodos /
// updateChangesUI 改直连工厂内实例，净 0 行、−2 依赖）；B23 把 bridgeGetState / bridgeSessionUsage /
// bridgeSessionModelRef 三处内联实现整体迁进 session/ai-session-queries.ts（−96 行，
// 依赖由「面板闭包」变为该模块的 4 组显式 deps，其中 config 刻意只收白名单字段）。
// 9,765 → 9,658（B24）：三路后台唤醒（正计时停止 / 计时器到点 / 生成完成）的
// 「找会话 → 恢复归档 → 跨区拦截 → 投信箱 → 回执提示」整体迁进 session/ai-session-wake.ts，
// 三份逐字复制的四步只剩一份；宿主保留三个 hoisted 同名包装（更早的端口字面量按名取值）。
// 9,658 → 9,562（B25）：后台作业的四张表与全部写口整体迁进 agent/ai-bg-jobs.ts。
// 删的是宿主里的追加 / 结算 / 同步 / 对账四段（含自己读游标 Map），以及四张表经由 *Ref()
// 泄露给外层的写路径；宿主与工具工厂只调窄方法。ai-subagents 也不再从宿主收
// syncBgCardState / reconcileBgJobs 两个依赖。
// 9,562 → 9,561（B26）：回合装配勘察后只删掉两层纯转发包装
// （startSessionTurnInner / handleToolRound），toolRound 的六个 deps 由箭头改直连（同实例、
// 同签名、取值时机一致）。**没有端口被删除**——其余每一层都有 TDZ / 构造顺序 / 事件表枚举的
// 硬理由，理由与守卫见 test/ai/turn/turn-assembly-wiring.test.ts。
// 9,561 → 9,406（B27）：四条正文重读入口（资源变更 / 重试整理 / 临时加载 /
// 瘦身归档）与目录 watch 迁进 session/ai-session-reload.ts。同时把 sessionReloading 的
// 可写 Set 换成 in-flight 模块发的租约（beginSessionReload / isSessionReloading /
// forEachSessionReloading），面板不再持有可 add/delete 的重读表。
// 9,406 → 9,318（B28）：补水任务 / LRU 访问表 / 淘汰与列表刷新定时器迁进
// session/ai-session-hydration-controller.ts。session-factory 交还 evictColdSessions /
// scheduleSessionListRefresh / startupHydrateTargets 三处实现，ports.persist 删掉
// hydratedAccess / evictProtectedIds / refreshTimer 三个读写器（以及失去读者的 store / renderList）。
// 9,318 → 9,195（B29）：模型 chip 渲染、账号 / 模型切换、推理档、会话上下文上限
// 迁进 settings/ai-model-actions.ts；对话内切换留痕的 pending 表归它的 notes 工厂，
// 宿主的三个 delete 改调 discard。
// 9,195 → 9,027（B30a）：设置页的 165 键节点表（170 行字面量）搬进
// ai/panel/ai-dom-refs.ts 的 createAISettingsDomRefs；查询范围仍是 document（浮窗宿主
// 的节点在面板容器之外）。同时删掉一个暴露出来的死别名 subAgentMaxDepth。
// 9,027 → 8,950（B30b）：信箱胶囊与弹层（分组 / 计数 / 行构造 / 类别表）迁进
// chat/ai-mailbox-view.ts；宿主只剩 updateMailboxChip / renderMailboxPopInto 两个转发。
// 8,950 → 8,872（B31a）：桌面通知出口（含前台判定）迁进 notify/ai-desktop-notify.ts；
// 投递目标仍是 core/ai-notify-policy.ts 的纯函数，模块只负责执行与消息中心兜底。
// 8,872 → 8,838（B31b）：usage 事实上报迁进 usage/ai-usage-record.ts（纯函数，
// 不判重——后端按「会话 + 消息时间戳」幂等键去重）。
// 8,838 → 8,791（B31c）：app_control 的生成条目桥三段迁进
// gen/ai-gen-model-bridge.ts（密钥不可读写、已填 Key 的条目 AI 不可删）。
// 8,791 → 8,713（B32）：工作区导航桥六入口迁进 session/ai-session-workspace-nav.ts
// （候选池谓词与「最近活动」排序收口在模块内）；metasDiffer 改为 merge 模块的纯函数。
// 8,713 → 8,570（B33）：会话生命周期六动作（改名/置顶/归档/删除/分组内新建/分支）
// 迁进 session/ai-session-lifecycle.ts。删会话的九项连带清理收口成 cleanup 端口组。
// 8,570 → 8,501（B34）：Markdown 本地图片解析 + 会话附图缩略条迁进
// chat/ai-image-view.ts。越界放行闸（已批准读根）与「原文件不在原位时用附图留档兜底」
// 两条语义都在模块内收口。
// 8,501 → 8,382（B35）：读盘 / 写盘 / 回退 / 旧缓存迁移迁进
// session/ai-session-persistence.ts，五个策略位与三条启动分支收口到一处。
// 8,382 → 8,302（B36）：/init 生成 AGENTS.md 的流程迁进
// agent/ai-init-agents-md.ts（可测缝；面板不再自带模板与 diff 统计）。
// 8,302 → 8,229（M5 注释治理第一批）：只压「批次号 + 搬去哪个文件」这类
// 历史叙事，保留约束 / 原因 / 事故结论；代码投影逐行比对一致，单独记账。
// 8,229 → 8,203（M5 第二批 + 死包装）：把两行注释并一行（不删内容），
// 并删掉零调用的 renderSessionOf 宿主包装（视图方法本身仍在 transcriptView）。
// 8,203 → 8,216（B37，**上调**）：权限档 / 计划模式收成唯一写口
// （session/ai-session-permission.ts）。面板 +13 全是订阅与两处写入改接——这是修「跨模块
// 改档不通知 UI」这条不变量的成本；下一批把权限簇 UI 搬进模块时回收。
// 8,216 → 8,163（B38）：权限胶囊 / 计划开关 / 桌面提示的渲染搬进
// session/ai-session-permission-view.ts（单一 refresh 入口），B37 的 +13 已赚回。
// 8,163 → 8,023（B39）：同一簇的动作半（二次确认 / 可用性三态 / 计划切换 /
// 每档提示只弹一次的记忆）搬进 session/ai-session-permission-actions.ts，宿主只留 9 个
// 提升转发与端口接线；权限簇至此拆完（B37 写口 + B38 渲染 + B39 动作）。
// 8,023 → 7,954（B40）：新会话数据形状（无工作区 / 多工作区不猜根 /
// 桌面默认）搬进 session/ai-session-new-data.ts，规则第一次有了行为测试。
// 7,954 → 7,922（B41）：计划文件的定位 / 原子写 / 打开搬进 session/ai-plan-io.ts，
// 墓碑守卫、删后补写、写失败不打开三条分支第一次能在 node 里跑。
// 7,922 → 7,888（B42）：空会话判定 / 存量去重 / 切走即删搬进
// session/ai-session-virgin.ts；临时会话标题常量同时收进 ai-session-scope.ts（原先两处各写一份）。
// 7888 → 7885：顺手把常量搬走后没再收紧，这里按实际值对齐。
// 7,885 → 7,802（B43）：配置首次读取与热重读搬进 config/ai-config-boot.ts，
// 九条数据风险分支（密文 / 损坏 / 首次升级 / 四道闸 / 视图保留）第一次能逐支跑。
// 7,802 → 7,782（B44）：批准时的落盘收进计划模块（写盘结果成为显式契约），
// 修掉「补写失败仍打开路径」与「落盘失败仍开始执行」两条缺陷。
// 7,782 → 7,763（B45）：删掉提示条的隐式路由变量 noteRouteTarget（改由 handler
// 显式传流）；归档侧车分页搬进 session/ai-archive-pages.ts，并发读同一页共享在途 Promise。
// 7,763 → 7,761（B46）：request_desktop_control 改走权限动作模块的唯一写口
// （原先面板直写 desktopEnabled，绕过落盘 / 跨窗广播 / 胶囊刷新）。
// 7,761 → 7,693（B47）：空态与拒载卡搬进 chat/ai-chat-placeholders.ts，
// 两种失败状态下给哪个自救出口第一次有了行为测试。
// 7,693 → 7,714：恢复上一批范围替换误删的三样——archivePages 工厂、ensureArchivedSidecar
// 转发、AI_ARCHIVE_SIDECAR_PAGE 常量（typecheck 不查 .js，smoke 抓到，已修）。
// 7,714 → 7,599（B48）：用户消息折叠直连 chat/ai-user-fold.ts（message-render
// 删 3 个端口）；滚动与布局几何六函数 + 两个帧句柄状态搬进 chat/ai-scroll-layout.ts。
// 7,599 → 8,000（，按用户裁定上调）：基线从「随批压到实际值」改为留余量——
// 面板是组合根，加接口 / 加端口的正常迭代不该每次都顶红线。401 行余量留给真实功能；
// 若连续靠上调过关，先回缩减标准（docs/unfinished-plans/ai-panel-reduction-standard.md）找归属迁移。
// 8,000 不变（2026-12-12 工具指纹批）：工具图片队列（pendingToolImages / queueSessionImage /
// flushToolImages）与守卫的执行前后指纹采集（附加媒体 + 浏览器页面状态）整体迁进
// chat/ai-tool-media-snapshot.ts，主文件只留工厂接线与两个方法别名（wc 口径 8,046 → 7,993）。
// 本批是下调，不动基线；余量因此扩到约 400 行，仍按上面的裁定不收紧。
// P3：审批登记、编辑器与命令卡交给 approval/ 的独立工厂。回归不得把整块接回。
// P3：消息视图工厂接管宿主、滚动、提示、附件渲染与重新生成。
const PANEL_BASELINE_LINES = 6490;

// 去掉注释行后再匹配：否则 `// 旧写法：function setPanelView()` 这类说明会误报。
const panelCode = panel.split('\n')
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join('\n');

/** 花括号配对取出从 from 开始的完整块（与 main-file-size-guard 同法，防固定切片越界）。 */
function braceBlock(source, from) {
    let depth = 0;
    let seen = false;
    for (let i = from; i < source.length; i++) {
        const ch = source[i];
        if (ch === '{') { depth++; seen = true; }
        else if (ch === '}') {
            depth--;
            if (seen && depth === 0) return source.slice(from, i + 1);
        }
    }
    return null;
}

/** 取「4 空格缩进的 function 声明」的完整函数体（含签名行与花括号）。 */
function findFunction(source, name) {
    const re = new RegExp('^    (async\\s+)?function\\s+' + name + '\\s*\\(', 'm');
    const m = re.exec(source);
    if (!m) return null;
    const body = braceBlock(source, m.index);
    return body ? {start: m.index, text: body} : null;
}

test('ai-panel.ts 行数只减不增', () => {
    assert.ok(panelLines <= PANEL_BASELINE_LINES,
        'ai-panel.ts 现有 ' + panelLines + ' 行，超过基线 ' + PANEL_BASELINE_LINES + ' 行。\n'
        + 'AGENTS.md 规定：存量超线文件「只减不增」。新增逻辑请放进 ai/<域>/ 兄弟模块'
        + '（factory + 显式 deps 注入、getter 活引用），主文件只留接线与薄转发；'
        + '确需上调基线必须在 ai-panel-file-size-guard.test.ts 的 PANEL_BASELINE_LINES 上方写明原因。');
});

test('已整体迁出的函数不得在 ai-panel.ts 重新声明（按 function 声明锚定，排除注释）', () => {
    const movedOut = [
 // phase4 P3：内容视图切换（会话 | 群聊）的 5 状态 + 4 函数
        ['applyPanelViewDom', 'ai/group/ai-group-bridge.ts'],
        ['notifyPanelView', 'ai/group/ai-group-bridge.ts'],
        ['releaseGroupView', 'ai/group/ai-group-bridge.ts'],
        ['setPanelView', 'ai/group/ai-group-bridge.ts'],
 // phase5 C1：用量渲染（额度胶囊 / 弹层 body 绘制）
        ['paintUsageBody', 'ai/usage/ai-usage-render.ts'],
        ['usageItemVisual', 'ai/usage/ai-usage-render.ts'],
        ['formatCountCompact', 'ai/usage/ai-usage-render.ts'],
 // phase5 C2：delete_path 清单解析 + 审批卡组装（闸门执行体 applyDelete 留守）
        ['resolveDeleteEntry', 'ai/tools/ai-delete-path.ts'],
        ['requestDeleteApproval', 'ai/tools/ai-delete-path.ts'],
 // phase5 C3：会话沙盒根缓存 + 分组簿记（创建/切换会话状态机流程留守）
        ['sessionBackingWorkspace', 'ai/session/ai-backing-workspace.ts'],
        ['setSessionGroup', 'ai/session/ai-session-groups.ts'],
        ['sessionsOfGroup', 'ai/session/ai-session-groups.ts'],
        ['renameSessionGroup', 'ai/session/ai-session-groups.ts'],
        ['dissolveSessionGroup', 'ai/session/ai-session-groups.ts'],
 // AP-4a：中断回合横幅的渲染与续跑话术（「继续回合」的收口 resumeInterruptedTurn 留守）
        ['appendInterruptedTurnNotice', 'ai/chat/ai-interrupt-banner.ts'],
        ['renderInterruptedTurnNotice', 'ai/chat/ai-interrupt-banner.ts'],
 // AP-8a：session_history 执行体（数据源优先级 / 归档 sidecar / 硬预算 / 翻页文案）
        ['runSessionHistoryQuery', 'ai/session/ai-session-history.ts'],
        ['sessionHistoryMessageText', 'ai/session/ai-session-history.ts'],
 // AP-17a：应用注入消息卡渲染（展开记忆 / 原文视图 / Markdown 懒渲染缓存随迁）
        ['appMessageKey', 'ai/chat/ai-app-message-render.ts'],
        ['renderAppMessage', 'ai/chat/ai-app-message-render.ts'],
 // AP-17b：工具卡 / 审批卡文字层（零 deps）
        ['toolArgsSummary', 'ai/tools/ai-tool-card-text.ts'],
        ['toolStateText', 'ai/tools/ai-tool-card-text.ts'],
        ['renderPendingApprovalPlaceholder', 'ai/tools/ai-tool-card-text.ts'],
        ['approvalTraceNote', 'ai/tools/ai-tool-card-text.ts'],
 // AP-17c：用户消息的三类附件渲染（图片条 / 视频 chip / 文本附件卡）
        ['appendUserImages', 'ai/chat/ai-message-attachments.ts'],
        ['appendUserVideos', 'ai/chat/ai-message-attachments.ts'],
        ['appendUserAttachmentCards', 'ai/chat/ai-message-attachments.ts'],
 // AP-4b：支线对话标签页的桥（状态 / 发送 / 停止 / 胶囊 / 接管 / 统计 / slash 子集）
        ['sideChatState', 'ai/chat/ai-sidechat-bridge.ts'],
        ['sendSideChatMessage', 'ai/chat/ai-sidechat-bridge.ts'],
        ['stopSideChatMessage', 'ai/chat/ai-sidechat-bridge.ts'],
        ['sideChatChipsOf', 'ai/chat/ai-sidechat-bridge.ts'],
        ['openSideChatChip', 'ai/chat/ai-sidechat-bridge.ts'],
        ['returnToSideChatOwner', 'ai/chat/ai-sidechat-bridge.ts'],
        ['promoteSideChatFromTab', 'ai/chat/ai-sidechat-bridge.ts'],
        ['renderSideChatTakeover', 'ai/chat/ai-sidechat-bridge.ts'],
        ['sideChatClick', 'ai/chat/ai-sidechat-bridge.ts'],
        ['beginSideChatEdit', 'ai/chat/ai-sidechat-bridge.ts'],
        ['sideChatStatsOf', 'ai/chat/ai-sidechat-bridge.ts'],
        ['sideChatSlash', 'ai/chat/ai-sidechat-bridge.ts'],
 // AP-17d：消息分发渲染 + 两条分隔线 + 稀疏信息行判定
        ['renderMessage', 'ai/chat/ai-message-render.ts'],
        ['renderModelSwitchNote', 'ai/chat/ai-message-render.ts'],
        ['renderSlimShrinkNote', 'ai/chat/ai-message-render.ts'],
        ['shouldShowTurnMeta', 'ai/chat/ai-message-render.ts'],
 // AP-17e：图片预览 / 灯箱 / 右键菜单（菜单单例与各宿主灯箱 WeakMap 随迁）
        ['showImagePreview', 'ai/chat/ai-image-preview.ts'],
        ['showImagePreviewMenu', 'ai/chat/ai-image-preview.ts'],
        ['showImageFullscreen', 'ai/chat/ai-image-preview.ts'],
        ['openWidgetFullscreen', 'ai/chat/ai-image-preview.ts'],
        ['openMarkdownImage', 'ai/chat/ai-image-preview.ts'],
        ['closeHostLightbox', 'ai/chat/ai-image-preview.ts'],
        ['lightboxForHost', 'ai/chat/ai-image-preview.ts'],
        ['copyPreviewImage', 'ai/chat/ai-image-preview.ts'],
        ['savePreviewImage', 'ai/chat/ai-image-preview.ts'],
 // AP-17f：流式状态条 ticker 与阶段文案（句柄随模块走）
        ['streamPhaseOf', 'ai/chat/ai-stream-ticker.ts'],
        ['refreshStreamingPhrase', 'ai/chat/ai-stream-ticker.ts'],
        ['ensureProcessTicker', 'ai/chat/ai-stream-ticker.ts'],
        ['stopProcessTicker', 'ai/chat/ai-stream-ticker.ts'],
 // AP-17g：文件引用升级（stat 缓存随迁）
        ['enhanceAIFileRefs', 'ai/tools/ai-file-ref-enhance.ts'],
        ['markFileRefChip', 'ai/tools/ai-file-ref-enhance.ts'],
 // 第 0 刀第一批：每会话提示词缓存服务化（state/ai-prompt-cache-service.ts）。
 // 三个访问函数整体迁出成服务方法；promptTextOf 只留一行对外契约取值口，故不登记。
        ['promptCachedAt', 'state/ai-prompt-cache-service.ts'],
        ['rememberPrompt', 'state/ai-prompt-cache-service.ts'],
        ['forgetPrompt', 'state/ai-prompt-cache-service.ts'],
 // phase5 批次每落地一批就在这里登记一批（与该批提交同文件改动）。
 // 会话导出：三段实现随 manual export 迁出；exportSession 留 1 行 function 薄转发
 // （hoisted，菜单 / 对外 API 在构造前引用它），故只登记另两个无对外调用点的实现。
        ['loadAllArchivedForExport', 'ai/session/ai-session-export.ts'],
        ['buildSessionMarkdown', 'ai/session/ai-session-export.ts'],
 // propose_patch：执行体（case 体）+ 结果文案 + 熔断表一起迁出；
 // patchResultText 由模块导出，宿主只 import 后转给 worktree 域（那里也要用它）。
        ['patchResultText', 'ai/tools/ai-patch-exec.ts'],
 // 提交 7：绘制目标与全量重绘整体迁出（renderMessages 等四个名字留宿主薄转发）。
        ['renderMessagesInner', 'ai/chat/ai-transcript-view.ts'],
        ['withRenderTarget', 'ai/chat/ai-transcript-view.ts'],
 // B10 settings 域菜单与浮层：四个构造器 + 两个浮层收口整体迁出；showModelListPicker 因
 // 设置对话框在构造期就按值取它（settingsDomain 的 deps），宿主留 3 行薄转发——按 exportSession
 // 的先例不登记实现名，改登记到下面的 forwarders 表（单行委托）。
        ['showPermissionMenu', 'ai/settings/ai-settings-menus.ts'],
        ['showMoreMenu', 'ai/settings/ai-settings-menus.ts'],
        ['showUsagePopover', 'ai/settings/ai-settings-menus.ts'],
        ['closeUsagePopover', 'ai/settings/ai-settings-menus.ts'],
        ['closeModelListPicker', 'ai/settings/ai-settings-menus.ts'],
 // 2026-12-12 审计批：工具图片队列（批次末落盘）+ 守卫的执行前后指纹采集（附加媒体 / 页面状态）
 // 整体迁出，宿主只留工厂接线与 queueSessionImage / flushToolImages 两个方法别名。
        ['queueSessionImage', 'ai/chat/ai-tool-media-snapshot.ts'],
        ['flushToolImages', 'ai/chat/ai-tool-media-snapshot.ts'],
        ['snapshotAttachedMedia', 'ai/chat/ai-tool-media-snapshot.ts'],
        ['snapshotPageState', 'ai/chat/ai-tool-media-snapshot.ts'],
    ];
 // 两种「搬回来」的形态都要抓：function 声明，以及块体箭头 const（`const x = (a) => {…}`）。
 // 后者 审查指出是漏洞：只匹配 function 声明时，写成 const 就两个守卫都放行。
 // 薄转发（`const x = (...a) => mod.x(...a)`）是单表达式箭头，不会被这里误判。
    const redeclaredAsBlockArrow = (name) => new RegExp(
        '^ {0,4}(?:const|let)\\s+' + name + '\\s*=\\s*(?:async\\s*)?\\([^)]*\\)\\s*=>\\s*\\{', 'm').test(panelCode);
    const offenders = movedOut
        .filter(([name]) => findFunction(panelCode, name) || redeclaredAsBlockArrow(name))
        .map(([name, target]) => name + '  ← 应留在 ' + target);
    assert.deepEqual(offenders, [],
        '这些实现已迁到独立兄弟模块，不要再写回 ai-panel.ts（主文件只做接线与薄转发）：\n'
        + offenders.join('\n'));
});

test('薄转发必须保持「单行委托」（批准的委托层不许长出新逻辑）', () => {
 // 两种形态都认：
 // - function 声明（phase4 P2 先例）：buildApiMessages 执行体在 ai/chat/ai-context-estimate.js，
 // 面板留 3 行薄转发（状态经模块 setter 写回主闭包）；
 // - const 箭头别名（phase5 C1 先例）：renderQuotaPill 指向 usageRender.renderQuotaPill。
    const forwarders = [
        ['buildApiMessages', 'contextEstimate.buildApiMessages('],
        ['renderQuotaPill', 'usageRender.renderQuotaPill('],
        ['resolveDeleteEntry', 'deletePathMod.resolveDeleteEntry('],
        ['requestDeleteApproval', 'deletePathMod.requestDeleteApproval('],
        ['sessionBackingWorkspace', 'backingWsMod.sessionBackingWorkspace('],
        ['setSessionGroup', 'groupsMod.setSessionGroup('],
        ['renameSessionGroup', 'groupsMod.renameSessionGroup('],
        ['dissolveSessionGroup', 'groupsMod.dissolveSessionGroup('],
        ['appendInterruptedTurnNotice', 'interruptBannerMod.appendInterruptedTurnNotice('],
        ['runSessionHistoryQuery', 'sessionHistoryMod.runSessionHistoryQuery('],
        ['renderAppMessage', 'appMessageRenderMod.renderAppMessage('],
        ['toolArgsSummary', 'toolCardText.toolArgsSummary('],
        ['toolStateText', 'toolCardText.toolStateText('],
        ['renderPendingApprovalPlaceholder', 'toolCardText.renderPendingApprovalPlaceholder('],
        ['approvalTraceNote', 'toolCardText.approvalTraceNote('],
        ['appendUserImages', 'messageAttachMod.appendUserImages('],
        ['appendUserVideos', 'messageAttachMod.appendUserVideos('],
        ['appendUserAttachmentCards', 'messageAttachMod.appendUserAttachmentCards('],
        ['renderMessage', 'messageRenderMod.renderMessage('],
        ['showImagePreview', 'imagePreviewMod.showImagePreview('],
        ['openWidgetFullscreen', 'imagePreviewMod.openWidgetFullscreen('],
        ['openMarkdownImage', 'imagePreviewMod.openMarkdownImage('],
        ['closeHostLightbox', 'imagePreviewMod.closeHostLightbox('],
        ['ensureProcessTicker', 'streamTickerMod.ensureProcessTicker('],
        ['stopProcessTicker', 'streamTickerMod.stopProcessTicker('],
        ['enhanceAIFileRefs', 'fileRefEnhanceMod.enhanceAIFileRefs('],
        ['exportSession', 'sessionExportMod.exportSession('],
        ['msgHost', 'transcriptView.msgHost('],
 // renderSessionOf 的宿主包装已删：面板侧零调用点，视图本身的
 // transcriptView.renderSessionOf 仍由 ai-transcript-view 的测试直接覆盖。
        ['renderMessages', 'transcriptView.renderMessages('],
        ['renderSideChatInto', 'transcriptView.renderSideChatInto('],
        ['registerPendingApproval', 'pendingRegistry.hold('],
        ['decideApproval', 'pendingRegistry.decide('],
        ['cancelPendingApprovals', 'pendingRegistry.cancel('],
        ['switchSession', 'sessionNav.switchTo('],
        ['approveCommandForRun', 'commandGate.approve('],
        ['appendActions', 'messageActions.appendActions('],
        ['handleMessageClick', 'messageActions.handleClick('],
        ['showSessionDiagnostics', 'sessionDiagnostics.show('],
        ['rewindToMessage', 'sessionRewind.rewind('],
 // B10：设置对话框按值依赖它（settingsDomain 构造期），宿主必须保留提升的函数声明形态
        ['showModelListPicker', 'menusMod.showModelListPicker('],
    ];
    const problems = [];
    // 每个委托仍精确核对真实的源文件，且不允许宿主同时保留第二份实现。
    const owners: Record<string, string> = {
        renderQuotaPill: 'settings/ai-settings-controls.ts',
        appendUserImages: 'chat/ai-message-content.ts',
        appendUserVideos: 'chat/ai-message-content.ts',
        appendUserAttachmentCards: 'chat/ai-message-content.ts',
        renderAppMessage: 'chat/ai-message-content.ts',
        openMarkdownImage: 'chat/ai-message-content.ts',
        renderMessage: 'chat/ai-message-content.ts',
        showImagePreview: 'chat/ai-message-content.ts',
        openWidgetFullscreen: 'chat/ai-message-content.ts',
        closeHostLightbox: 'chat/ai-message-content.ts',
        enhanceAIFileRefs: 'chat/ai-message-content.ts',
        registerPendingApproval: 'approval/approval-workflow.ts',
        decideApproval: 'approval/approval-workflow.ts',
        cancelPendingApprovals: 'approval/approval-workflow.ts',
        approveCommandForRun: 'approval/command-review.ts',
    };
    for (const [name, delegate] of forwarders) {
        const owner = owners[name];
        const source = owner ? stripTypes(readFileSync(here + '../../src/ai/' + owner, 'utf8')) : panelCode;
        // 内部回调必须在真实工厂内装配；其余出口仍须由宿主接线。
        const internal = ['appendUserImages', 'appendUserVideos', 'appendUserAttachmentCards', 'renderAppMessage', 'openMarkdownImage'].includes(name);
        const wired = internal
            ? panelCode.includes('createAIMessageContent(') && source.slice(source.indexOf(name) + name.length).includes(name)
            : panelCode.includes(name);
        if (owner && (findFunction(panelCode, name) || !wired)) {
            problems.push(name + ': 迁出后宿主只能接线，不能留第二份实现或失去引用');
        }
        const fn = findFunction(source, name);
        if (fn) {
            const codeLines = fn.text.split('\n')
                .map((l) => l.trim())
                .filter((l) => l && !l.startsWith('//') && l !== '{' && l !== '}');
            if (codeLines.length > 3) problems.push(name + ': 转发体超过 3 行代码，长出逻辑了');
            if (!fn.text.includes(delegate)) problems.push(name + ': 不再委托 ' + delegate.trim());
            continue;
        }
 // const 别名形态：单行箭头委托
        const aliasRe = new RegExp('const\\s+' + name + '\\s*=\\s*[^\\n]*' + delegate.replace(/[()]/g, '\\$&'));
        if (!aliasRe.test(source)) {
            problems.push(name + ': 薄转发消失了（调用点会断）——既没有 function 声明也没有 const 别名委托 ' + delegate.trim());
        }
    }
    assert.deepEqual(problems, [], problems.join('\n'));
});
