// deps-shape.test.ts —— 模块依赖的**形状**守卫（方案 §4.1）。
//
// 已有的 packages-boundary 管「不许反向 import / 不许摸 DOM」，state-ownership 管宿主状态数；
// 这个文件补的是第三个维度：**一个模块到底收了多少依赖、收的是哪一类**。
//
// 三条不变量（对 src/ai 下每个 `export type *Deps = {` 生效）：
// ① 键数不超过登记基线（只减不增）；
// ② 名字命中 /^(render|update|patch|set)[A-Z]/ 的键数不超过基线。
// 这类键是渲染回调——出现即说明模块在指挥宿主改 DOM，而不是报告「发生了什么」；
// ③ 名字命中 /Mod$|Guard$|Quota$|Store$/ 的键数不超过基线——兄弟域对象当依赖传，
// 说明模块没有自己的契约，只是在借用别人的闭包。
//
// ②③ 对「已完成依赖倒置」的模块应为 0（ai-round-runner 在 R2 后已是 0）；
// 其余模块保留现状计数，作为**棘轮**：改动只能让它变小，不能变大。
// 本表是上限不是目标——某批做完后请随手把数字改小，基线越松这条守卫越没用。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, statSync} from 'node:fs';
import {join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';

const SRC = fileURLToPath(new URL('../../src/ai/', import.meta.url));

// 文件（相对 src/ai）→ {keys 键数上限, render 渲染回调上限, sibling 兄弟域对象上限}
const BASELINES = {
    // 外部工具配置缓存只注入读取真源的函数，授权与写入仍由原有动作负责。
    'tools/external-tools-cache.ts': {keys: 1, render: 0, sibling: 0},
    // 会话自定义标签视图：会话读口 / 工作区名路径 / 落盘与重绘 / 轻提示 / 列表容器，共 8 个窄端口（render 回调 0）。
    'session/ai-session-tags-view.ts': {keys: 8, render: 0, sibling: 0},
    // 语音输入只获取宿主能力和可选的离线引擎。
    'voice/voice-input.ts': {keys: 6, render: 0, sibling: 0},
    // 首次引导的 Agent Harness 偏好只注入等待配置、读配置与保存改动。
    'config/ai-harness-preferences.ts': {keys: 3, render: 0, sibling: 0},
    // 2026-12-08：账号分组（Key 轮换）新模块。两个 Deps 合并 5 键：
    // AIAccountGroupBridgeDeps(config/saveConfig/renderModelList/flash) + AccountGroupAppActionsDeps(aiPanel)。
    // renderModelList 是唯一渲染回调（刷新设置页模型列表），如实登记 1；兄弟域对象 0。
    'config/ai-account-group-bridge.ts': {keys: 5, render: 1, sibling: 0},
    // 2026-12-06：+persistSessions（撤销会话级后台浏览器授权后落盘）。19 → 20。
    'security/ai-permission-settings.ts': {keys: 20, render: 0, sibling: 0},
    // 2026-12-09：跨 harness 消息信箱的入站消费端。7 键全是「外部能给它什么」：
    // 开关镜像 / 归属 id 列表 / 取消息 / 回执 / 注入管道 / 会话查询 / 日志。
    'agent/ai-bridge-mailbox.ts': {keys: 8, render: 0, sibling: 0},
    // 2026-12-09：审批观测面（审计环 + 等待提醒）。renderPermissionSettings 与 setSessionUnread
    // 两个渲染类回调如实登记；其余是留痕 / 通知 / 前台判定 / 时钟 / 定时器。
    'session/ai-approval-observe.ts': {keys: 11, render: 2, sibling: 0},
    // 2026-12-09：可选读文件的三条分支（存在 / 缺失 / 其他错误）。只收读文件与错误文本化。
    'session/ai-file-probe.ts': {keys: 2, render: 0, sibling: 0},

    // 15 → 18（2026-12-07 既存改动登记：+3 键，与展开编辑功能无关，随该批改动补基线）
    'settings/ai-model-settings.ts': {keys: 18, render: 0, sibling: 0},
    // 2026-12-29：模型账号编辑器大一统弹层（主窗口设置）。15 键全是外部给什么（读写配置 / 反馈 / 模型目录 / 测试与用量端口）；渲染回调 0、兄弟域对象 0。
    'settings/ai-unified-editor.ts': {keys: 15, render: 0, sibling: 0},
    // 同批：用量页 OAuth 端口（login / status / logout / setProxy）。setProxy 是后端代理开关，不是 DOM 渲染回调，按字面命中登记 1。
    'settings/ai-unified-usage-pane.ts': {keys: 4, render: 1, sibling: 0},
    // B25：后台作业的四张表与全部写口。4 键全是「外部能给它什么」的最小面：
    // 后端命令桥、单卡刷新、徽标刷新、退出唤醒。表本身不外传。
    'agent/ai-bg-jobs.ts': {keys: 4, render: 0, sibling: 0},
    // 2026-12-06：HUD「终端」弹层增加后台浏览器行 —— 状态查询 / 停止 / 在可见标签页打开，
    // 三个都是函数直传（A/D 类接口），不是渲染回调；14 → 17。
    // 同日再加会话自己的浏览器标签页行（后台运行 / 你正在查看）：状态查询 / 切前台 / 关闭 /
    // 撤销授权 / 清会话绑定五个函数口，17 → 22。
    // 2026-12-08：「后台终端」弹层行内停止按钮 —— +stopBgJob（bgJobs.stop 这个唯一写口，
    // 不打开标签页也能掐掉后台命令）。函数直传、无渲染回调；22 → 23。
    'agent/ai-head-hud.ts': {keys: 23, render: 1, sibling: 0},
    // 提问适配器（B21）：状态在 state/ai-user-questions-service.ts，这里只剩 AI 域语义——
    // 三个视图收敛口（接管区 / 会话列表 / 倒计时）是必需的，其余是持久化 / 通知 / 停流。
    'approval/approval-workflow.ts': {keys: 8, render: 0, sibling: 0},
    'approval/command-review.ts': {keys: 4, render: 0, sibling: 0},
    'approval/action-requests.ts': {keys: 3, render: 0, sibling: 0},
    'chat/ai-message-hosts.ts': {keys: 4, render: 0, sibling: 0},
    'chat/ai-message-viewport.ts': {keys: 4, render: 0, sibling: 0},
    'chat/ai-message-notes.ts': {keys: 4, render: 0, sibling: 0},
    'chat/ai-message-content.ts': {keys: 6, render: 0, sibling: 0},
    // 来源会话链接（跨会话用户消息标签 + 会话投递应用卡片共用）：2 键（openSession / sessionInfo），
    // 全是窄函数端口（查表 + 切会话），渲染回调 0；未接线时两处渲染保持旧版纯文本。
    'chat/ai-source-session-link.ts': {keys: 2, render: 0, sibling: 0},
    'chat/ai-message-resubmit.ts': {keys: 7, render: 0, sibling: 0},
    'chat/ai-input-stack.ts': {keys: 8, render: 0, sibling: 0},
    'chat/ai-input-takeover.ts': {keys: 7, render: 0, sibling: 0},
    'chat/ai-input-bindings.ts': {keys: 5, render: 0, sibling: 0},
    'config/ai-settings-lifecycle.ts': {keys: 7, render: 0, sibling: 0},
    'settings/ai-settings-controls.ts': {keys: 4, render: 0, sibling: 0},
    'settings/ai-model-selection.ts': {keys: 9, render: 0, sibling: 0},
    'settings/ai-settings-display.ts': {keys: 6, render: 0, sibling: 0},
    // 11 → 13（2026-12-26，非阻塞提问 ask_user_async）：+deliverAsyncAnswer（回答投递口：回合进行中
    // 插话、空闲开新一轮）+refreshSide（支线标签页宿主刷新）。两个都是函数端口，不是渲染回调。
    'approval/ai-user-questions.ts': {keys: 13, render: 3, sibling: 0},
    // 非阻塞提问的头部「待处理」胶囊与弹层（视图归 chat 域，审批域保持纯逻辑）。
    // renderPop 是唯一弹层重绘口（render 1）；其余是胶囊容器 / 动作端口。
    // 摘要面板方案：新增可选状态通知 onChanged（非 render/update/patch/set 前缀），通知摘要同步待答分区。
    'chat/ai-pending-asks-view.ts': {keys: 10, render: 1, sibling: 0},
    // 提问卡：草稿随 B21 交给窗口服务，新增 1 个 draftOf 读口（7 → 8）。
    // 8 → 9（2026-12-26）：+closeAsk。异步提问卡右上角「×」只让出接管区，与 skipAsk 的「不回答」是两回事。
    'chat/ai-ask-cards.ts': {keys: 9, render: 0, sibling: 0},
    'agent/ai-agent-settings.ts': {keys: 8, render: 0, sibling: 0},
    'settings/ai-cognition-page.ts': {keys: 5, render: 0, sibling: 0},
    // 会话自省（get_session_stats / compact_session / get_usage_stats）：组合工厂 B4
    // 补齐五个一直漏声明的键（跨会话统计读的锚点与请求组装），18 → 23。
    // 补声明而非 `as any`：装配搬进 TS 工厂后被 excess-property 检查照出来的，不是新增依赖。
    // 23 → 24（S4 收尾）：+getFormatSettings。「实时瘦身」读的是 settings 的
    // aiContextSlim（core/format-settings），不是 ai-config 的键——原来读 getConfig() 上不存在的
    // 键，恒报「开」。这一键是**修缺陷**加的读口，不是把闭包搬进 deps。
    // 23 → 23（compact-queue 收尾）：删掉 `streamOf`——「生成中直接拒绝」分支改成排队后它已无调用点，
    // 留着就是一个会让后来者误以为「这里还看流」的死端口。
    // 23 → 24（2026-12-27 压缩排队）：+isCompacting。压缩作业进行中的只读判定，
    // 用于 compact_session 登记 pending 时标 waitingForSlot；函数端口，不写宿主状态。
    'session/ai-session-insight.ts': {keys: 24, render: 0, sibling: 0},
    'chat/ai-slash.ts': {keys: 23, render: 0, sibling: 0},
    // v3：生成任务只经能力槽后端（callTool）+ 两条回调；模板渲染与 genModels 已删除。
    'gen/ai-gen-jobs.ts': {keys: 3, render: 0, sibling: 0},
    'chat/ai-changes-ui.ts': {keys: 11, render: 0, sibling: 0},
    // 账号分组轮换宿主（docs/unfinished-plans/ai-api-key-rotation.md）：9 键全是 A/B 类窄口，
    // 无渲染回调、无兄弟域对象。
    'config/ai-group-host.ts': {keys: 9, render: 0, sibling: 0},
    'tools/ai-desktop-control.ts': {keys: 2, render: 0, sibling: 0},
    // 2026-12-26：工具调用诊断（Harness 二期）。4 键全是「外部能给它什么」：守卫只读快照 /
    // 记录条数上限 / 时钟 / 状态栏提示；无渲染回调、无兄弟域对象。
    'diagnostics/tool-diagnostics-host.ts': {keys: 4, render: 0, sibling: 0},
    // 桌面急停/执行器停止收尾：6 个窄口（live 会话清单、会话查找、退出控制、投递应用消息、
    // 桌面通知、状态栏 flash），无渲染回调、无兄弟域对象。
    'tools/ai-desktop-emergency.ts': {keys: 6, render: 0, sibling: 0},
    // 11 → 12（账号分组轮换：followAccountGroup 可选端口——组头「跟随此组」动作，
    // docs/unfinished-plans/ai-api-key-rotation.md §3.5；「跟随中」态由选择器本地判定不占键）。
    // 12 → 13（2026-12-17 配置表驱动思考档位）：+modelCatalog（只读 match().reasoningLevels，
    // 档位选项按模型配置表走，未命中回落模型族默认；非渲染回调、非兄弟域对象）。
    // 13 → 14（2026-12-26 额度补查回执）：+onUsageQuotaUpdated（打开选择器按节流补查额度后
    // 通知宿主刷新 composer 胶囊；A 类回调，非渲染、非兄弟域对象）。
    // 14 → 15（2026-12-30）：+advisor（会话顾问写口 {isBusy, persist}，仅主面板注入；非渲染回调、非兄弟域对象）。
    'settings/ai-model-picker.ts': {keys: 15, render: 1, sibling: 1},
    // B29：模型动作 + 留痕（同文件两个类型，键数合并计）。动作 10 键里 config 是只读 getter、
    // setWindowModel / rememberModel 是两个窄写口；留痕 2 键（当前会话 + 落记录）。
    // 12 → 14（2026-12-08 分组两层选中解耦）：+applyWindowGroup（外部选中组）+ setGroupMember
    //（组内当前成员）两个窄写口，与既有 applyWindowModel / rememberModel 同类（A 类配置写口）；
    // render +1 仅因 setGroupMember 命中 set 前缀启发式，实际是配置写口不是重绘。
    // 14 → 16（2026-12-17 配置表驱动思考档位）：留痕与动作各 +catalogMatch（只读 match().reasoningLevels，
    // 决定 chip / 留痕里的档位标签；两个 Deps 类型各 1 键，合并计数 +2）。
    'settings/ai-model-actions.ts': {keys: 16, render: 1, sibling: 0},
    // B30b：信箱胶囊与弹层。8 键里 renderPop 是真重绘、setChipCount 是角标写口（都算渲染面）；
    // 其余是通知只读记录、会话查询、弹层生命周期与点击跳转。
    // 摘要面板方案：新增可选状态通知 onChanged，通知摘要同步信箱计数与展开正文。
    'chat/ai-mailbox-view.ts': {keys: 9, render: 2, sibling: 0},
    // B31a：桌面通知出口。投递目标仍是 core/ai-notify-policy.ts 的纯函数，这里只有
    // 「执行」需要的 7 个口（配置 / 会话可见性 / 前台回退 / 消息中心 / 计划判定 / 摘要）。
    'notify/ai-desktop-notify.ts': {keys: 7, render: 0, sibling: 0},
    // B32：工作区导航桥。7 键：候选池谓词（排归档/支线/临时）与「最近活动」排序收口在模块内；
    // 切换本体仍走 navigation 模块，这里只决定「切到谁」。
    'session/ai-session-workspace-nav.ts': {keys: 7, render: 0, sibling: 0},
    // B33：会话生命周期（改名/置顶/归档/删除/分组内新建/分支）。12 组端口里 cleanup 是
    // 九项窄动作口（删会话的连带清理漏一项就是内存残留）；切换本体仍走 navigation。
    // 持续模式：运行宿主只调度本面板激活的目标；goal 端口把停止与归档接到目标控制器。
    'session/ai-session-lifecycle.ts': {keys: 13, render: 0, sibling: 0},
    // B34：图片局部视图。越界放行闸（已批准读根：会话/父会话/全局）与「原文件不在原位时
    // 用会话附图留档兜底」两条语义都在模块内收口。
    'chat/ai-image-view.ts': {keys: 9, render: 0, sibling: 0},
    'settings/ai-settings-io.ts': {keys: 10, render: 0, sibling: 0},
    'usage/ai-usage-ui.ts': {keys: 3, render: 0, sibling: 0},
    'chat/ai-patch-card.ts': {keys: 12, render: 2, sibling: 0},
    'session/session-rail.ts': {keys: 2, render: 0, sibling: 0},
    'chat/ai-todos.ts': {keys: 4, render: 0, sibling: 0},
    'security/ai-action-approval-card.ts': {keys: 7, render: 2, sibling: 0},
    'tools/ai-mcp.ts': {keys: 1, render: 0, sibling: 0},
    'session/ai-session-registry.ts': {keys: 3, render: 0, sibling: 0},
    // 14 → 15（会话顾问）：+advisorAvailable 只读会话判定，仅在当前回合可达且已选目标模型时下发咨询工具。
    'tools/ai-tool-defs.ts': {keys: 15, render: 0, sibling: 0},
    // 顾问运行时：归属查询 / 目标解析 / 单次发送 / 取消四个窄动作口，不指挥 DOM、不持兄弟域。
    'tools/ai-advisor-runtime.ts': {keys: 4, render: 0, sibling: 0},
    // 咨询工具 bundle：可用性只读判定与宿主咨询执行，无渲染、无兄弟域。
    'tools/bundles/advisor-bundle.ts': {keys: 2, render: 0, sibling: 0},
    'chat/ai-reminders.ts': {keys: 8, render: 0, sibling: 0},
    // P2-P4 外部工具来源统一（2026-12-10）：+ openExternalUrl（OAuth 授权用系统浏览器打开，A 类读口）
    'tools/ai-mcp-settings.ts': {keys: 9, render: 0, sibling: 0},
    // 2026-12-13：+getSemanticReadiness（可选 A 类读口，返回语义就绪快照 pending/expectedIds/generation，
    // 供「注册代」判定插件分类器是否加载完成，已被 ai-permission-settings / command-run-gate 共用）。
    // 不指挥 DOM、非兄弟域对象；6 → 7，render/sibling 仍为 0。
    'security/ai-local-classifier.ts': {keys: 7, render: 0, sibling: 0},
    // 自动审批分类器的状态簇（job/queue/cache/inflight 自持）：8 必需 + 2 可选
    'security/ai-auto-classifier.ts': {keys: 10, render: 0, sibling: 0},
    // 自动标题的生成队列（titleJobs/titleAttempts/pending 自持）：8 必需 + 5 可选
    // + helperModelRef（可选，A 类读数口）：设置 → AI → 辅助任务模型，未设置 / 失效时回退会话模型
    // 11 → 13（2026-12-19）：+flash +info（可选；显式「重新生成标题」没改到标题时状态栏提示 + 调试控制台留痕，
    // 此前 title === session.title 静默返回，用户以为点了没反应）。均为可选出口，不影响自动刷新路径。
    // 13 → 14（2026-12-30）：+notifyFailure（独立辅助模型请求失败通知；可选 A 类回调，不碰 DOM）。
    'session/ai-auto-title.ts': {keys: 14, render: 0, sibling: 0},
    // 生图/视频执行体（v3，无状态）：15 键，其中 jobs 是 runOrSubmit/check 的窄端口；
    // capabilityChain / approveCapabilityChain 负责后端选择与链级审批。
    'gen/ai-gen-tool.ts': {keys: 15, render: 0, sibling: 0},
    // 会话 / 工作区三个只读查询（无状态）：9 键，全是事实来源，无写口
    // B24：三路后台唤醒的共享实现。10 键里 3 个是副作用出口（落盘 / 刷列表 / 提示），
    // 2 个是失败通知面（flash / notifyFailure），其余全是「找会话 + 投信箱」的读数口。
    // render 1 = renderSessionList：归档自动恢复后必须让列表反映「已取消归档」，这是
    // 本模块唯一直接指挥视图的地方（改用别名逃避棘轮没有意义，它就是一次真实重绘）。
    'session/ai-session-wake.ts': {keys: 10, render: 1, sibling: 0},
    // 9 → 13（B23）：+sessionById +view +models +config。前三项是 get_session_model /
    // get_session_usage / get_state 三个 bridge 的取值来源；config 刻意收成五个白名单字段的投影，
    // 整份 config 不进本模块（密钥不外传）。换来面板侧 −150 行内联实现。
    'session/ai-session-queries.ts': {keys: 13, render: 0, sibling: 0},
    // B27：四条正文重读入口 + watch 控制器（同文件两个类型，键数合并计）。
    // 顶层 9 键里 4 个是分组端口（sessions / store / ui / 后端），其余是忙判与三个单方法出口；
    // render 0 —— 重绘全部经 ui 组转出去，本模块不直接指挥 DOM。
    'session/ai-session-reload.ts': {keys: 11, render: 0, sibling: 0},
    // B28：补水任务 / LRU 访问表 / 淘汰与列表刷新定时器。顶层 9 键，protect 是 11 个
    // 「活的保护来源」遍历口（根不再算保护集合），ui 组承担全部重绘（render 0）。
    // 会话激活与展示沿用上批现存端口；登记实际宽度，不允许新增顶层能力。
    'session/ai-session-activation.ts': {keys: 7, render: 0, sibling: 0},
    'session/ai-session-presentation.ts': {keys: 4, render: 0, sibling: 0},
    'session/ai-session-selection.ts': {keys: 7, render: 0, sibling: 0},
    'session/ai-session-hydration-controller.ts': {keys: 9, render: 0, sibling: 0},
    // B35：会话持久化控制器。9 键全是分组端口（store / registry / kv / sessions / guard /
    // host / ui / config / 可选的 listState）——渲染回调 0（UI 刷新经 host.onReloadApplied 转交），
    // 兄弟域 0（store 是小写键名，不是整域对象；registry 只给 list + replaceAll 两个方法）。
    'session/ai-session-persistence.ts': {keys: 9, render: 0, sibling: 0},
    // B36：/init 生成 AGENTS.md 的一次性流程。7 键全是分组端口（只读查询 / 在途闸 /
    // 工作区事实 / 只读文件 / 标准写闸 / 持久化 / 反馈）；渲染回调 0（重绘经 ui 组转出）。
    'agent/ai-init-agents-md.ts': {keys: 7, render: 0, sibling: 0},
    // B37：权限档 / 计划模式的唯一写口。1 键（落盘出口）——校验、去重、通知都在模块里，
    // 没有渲染回调（UI 收敛由面板订阅后自己做）。
    'session/ai-session-permission.ts': {keys: 1, render: 0, sibling: 0},
    // B38：权限胶囊 / 计划开关 / 桌面提示的渲染。4 个分组端口（节点表 / DOM 能力 / 会话查询 /
    // 桌面只读判定）；渲染回调 0——它就是渲染器本身，不再回调宿主去画别的东西。
    // 2026-12-27：+visualNotice（可缺省）——输入区「配图已禁用」提示节点的只读取值，与节点表同类直传。4 → 5。
    'session/ai-session-permission-view.ts': {keys: 5, render: 0, sibling: 0},
    // B39：权限档 / 计划模式 / 桌面控制的**动作半**。8 个分组端口（会话查询 / 唯一写口 /
    // 桌面状态与释放 / 渲染刷新 / 对话框 / 反馈与视图 / 落盘 / 广播）。渲染回调 0——刷新出口
    // 收在 view 与 ui 两组里，模块自己不碰 DOM（对话框节点由 dialog.node 造）；兄弟域 0。
    // 键数停在 8 是因为它把「点完之后发生什么」整段收进来：二次确认、可用性三态、
    // 提示只弹一次的记忆都成了自持逻辑，不是把闭包换个位置。
    'session/ai-session-permission-actions.ts': {keys: 8, render: 0, sibling: 0},
    // B40：新会话的数据形状。5 键（配置 / 当前会话模型 / 窗口工作区 / 多工作区 / 桌面已安装数）——
    // 全是宿主活事实的只读查询，模块不写任何状态；渲染回调 0，兄弟域 0。
    // 2026-12-27：+visualModeDefault（可缺省）——新聊天会话取设置里的默认配图档，与上面五个同类的只读查询。5 → 6。
    // 2026-12-28：+activeSessionBound（可缺省）——活动会话 id 是否真命中列表；删除当前会话后的兜底新建
    // 时刻 sessionModelRef() 会退化成「列表第一条」旧会话（os.ReadDir 字母序），必须据此拒掉继承、回落窗口默认。6 → 7。
    'session/ai-session-new-data.ts': {keys: 7, render: 0, sibling: 0},
    // 2026-12-27：会话记忆目录解析（从 ai-panel 闭包下沉的纯函数）。6 个宿主能力端口（记忆模式 /
    // 项目根 / 工作区记忆目录 / 应用数据目录 / 拼路径 / 归一路径），与 readTextFile 同类直传，不写宿主状态。
    'session/ai-session-memory-dir.ts': {keys: 6, render: 0, sibling: 0},
    // B41：计划文件的定位 / 落盘 / 打开。6 个分组端口（会话查询 / 路径 / 墓碑清理 / 后端文件 /
    // 打开动作 / 反馈）。渲染回调 0——打开动作走 open 组，模块不碰 DOM；兄弟域 0。
    // 6 → 7（B44）：+persist。批准落盘成功后要置 approved 并落盘一次，
    // 写盘结果成为显式契约（false = 仍是 pending，调用方不许交给执行入口）。
    'session/ai-plan-io.ts': {keys: 7, render: 0, sibling: 0},
    // B42：空会话判定 / 存量去重 / 切走即删。9 个分组端口（会话读写 / 注册表 / 忙判 / 草稿 /
    // 七项清理 / store / 落盘 / 重绘 / 工作区 key）。渲染回调 0，兄弟域 0。
    'session/ai-session-virgin.ts': {keys: 9, render: 0, sibling: 0},
    // B43：配置首次读取与热重读。5 个分组端口（writer 实例 / config 读写 / 后端读 / 会话查询 /
    // 刷新出口）。渲染回调 0——刷新清单收在 ui 组里；兄弟域 0。
    'config/ai-config-boot.ts': {keys: 5, render: 0, sibling: 0},
    // B45：归档侧车分页读取。5 个分组端口（读页 / 页大小 / 能力判定 / 会话可见性 / 重绘）。
    // 渲染回调 0——重绘在 ui 组里；兄弟域 0。
    'session/ai-archive-pages.ts': {keys: 5, render: 0, sibling: 0},
    // B47：对话区的空态与拒载卡。3 个分组端口（DOM 创建 / 空态出口 / 超限自救）。
    // 渲染回调 0——它就是渲染器本身；兄弟域 0。
    'chat/ai-chat-placeholders.ts': {keys: 3, render: 0, sibling: 0},
    // B48：滚动与布局几何（贴底 / 槽宽 / 留白补底 / 浮层定位）。2 个分组端口（el+panel 活引用 /
    // 统计弹层出口）。渲染回调 0——positionStatsPop 在 overlay 组里，是定位出口不是渲染；兄弟域 0。
    'chat/ai-scroll-layout.ts': {keys: 2, render: 0, sibling: 0},
    // 空会话作用域行（本地 · 工作区 · 分支）：6 键全是窄口——容器 / 取会话 / 取会话根 /
    // Git 状态探测 / 两个点按出口（工作区菜单与分支弹层，都不在本模块内画）。
    'chat/ai-scope-row.ts': {keys: 6, render: 0, sibling: 0},
    // 会话命令（改名 / 改分组 / 切会话）：11 键，六类能力皆为窄写口
    'session/ai-session-commands.ts': {keys: 11, render: 0, sibling: 0},
    // 新建会话（focus / 后台两支路）：21 键，两支路各占一半，无渲染回调（走 ui 端口）
    // 21 → 22（B37）：+writeScope。权限档不再由本模块直接赋值，改走唯一写口。
    // 22 → 23（2026-12-27 推理档位）：+catalog。只读模型目录（makeReasoningOverride 解析 opts.reasoning），
    // 函数型只读端口，不是渲染回调、不是兄弟域对象。
    'session/ai-session-create-command.ts': {keys: 23, render: 0, sibling: 0},
    // 2026-12-07（P3）：无头 --resume / --fork-session 的落点解析。全部是函数型注入（宿主能力），
    // 不持面板状态、不写 DOM；11 键 = 会话表 5 + 忙/租约 2 + 归一/档位/时钟 4。
    'session/ai-cli-session-target.ts': {keys: 11, render: 0, sibling: 0},
    'session/ai-execution-sessions.ts': {keys: 17, render: 0, sibling: 0},
    // 消息原地编辑（交互 + 保存流程）：14 键，composer 端口收 6 项附件链能力；
    // 14 → 15（+openTargets：路径引用 chip 点击跳源文件行列，浮窗未注入时降级为只显示悬浮信息）。
    'chat/ai-inline-edit-controller.ts': {keys: 15, render: 0, sibling: 0},
    // 轮次块渲染（轮次外壳 + 压缩边界）：10 → 11（+fillArchivedSidecar：重开会话时把侧车里的
    // 压缩前原文整段读回，原文直接铺在对话流里；分页读取本身仍在宿主域）。块成品收 blocks 端口、重绘走 ui 端口
    'chat/ai-transcript-blocks.ts': {keys: 11, render: 0, sibling: 0},
    // 输入框草稿（按会话 / 按工作区）：4 键，两张草稿表随模块自持
    'session/ai-composer-drafts.ts': {keys: 4, render: 0, sibling: 0},
    // 手动导出会话（对话框 → 侧车全量归档 → Markdown 构建）：5 键
    // （backend 是三个方法的窄端口，另三个宿主能力 + 与自动日志共用的 ask 渲染）
    'session/ai-session-export.ts': {keys: 5, render: 0, sibling: 0},
    // propose_patch 执行体：8 键（backend 是三条方法的窄端口，另五个宿主动作）
    'tools/ai-patch-exec.ts': {keys: 8, render: 0, sibling: 0},
    // 消息区绘制目标 + 全量重绘：41 键（B2 轮次增量执行器接了 2 个出口：
    // transcriptIncremental 执行器句柄、turnUsageAnchorConnected 用量浮层锚点判定，
    // 后者是「活动实例」的只读探针，不持有浮层）。渲染回调 13（已知形状：本模块**就是**渲染器，
    // 「画到哪」必须知道 todos / 改动汇总 / 计数 / 滚动钮 / 接管区 / 状态条这些宿主单例；
    // 后续把它们收成一个 ui 端口对象时这 13 会一起降到 1）
    'chat/ai-transcript-view.ts': {keys: 42, render: 14, sibling: 0},
    // B2 轮次增量执行器：8 键。renderTurn 是整轮绘制出口（唯一的渲染回调），
    // 其余是活水签名（stream/settings/sidecar/归档流）与增量登记所需的只读探针。
    // +1（并行功能线 createChain，2026-12-10）：转录增量链路的链式回调口
    'chat/ai-transcript-incremental.ts': {keys: 9, render: 1, sibling: 0},
    // 点击 / 文件芯片 / 右键，手势与跟随统一经公共滚动端口绑定。
    'chat/ai-transcript-bindings.ts': {keys: 4, render: 0, sibling: 0},
    // 待审批登记簿（登记 / 裁定 / 取消）：24 键。渲染回调 3（会话列表 / 接管区 / 「已批准设置」），
    // 其余是授权落盘口（config / 项目规则 / 命令规则 / 审计 / 分类器学习）
    'approval/pending-registry.ts': {keys: 24, render: 3, sibling: 0},
    // 命令审批判定链（安全路径）：16 键。渲染回调 2（refreshToolWrap 刷工具卡 / 审批标志），
    // 其余是判定输入（规则 / 环境变量名 / 分类器开关）与出口（审计 / 审批卡 / 落盘）
    'approval/command-run-gate.ts': {keys: 16, render: 2, sibling: 0},
    // 消息区操作按钮（渲染 + 点击分发）：20 键。渲染回调 0（appendActions 只造 DOM 不调宿主渲染），
    // 兄弟域 0（usage / sessionSend / actions 都是窄对象，白名单只认 Mod$|Guard$|Quota$|Store$）
    'chat/ai-message-actions.ts': {keys: 20, render: 0, sibling: 0},
    // 会话数据诊断（日志体检报告）：11 键。渲染回调 0（只往自己持有的 pre 写文本），
    // 对话框基建（dialogNode / dialogButton / open / close）是窄函数，不是兄弟域对象
    'session/ai-session-diagnostics.ts': {keys: 11, render: 0, sibling: 0},
    // 会话回退（安全路径）：12 键。渲染回调 5（贴底 / 重画 / composer / 接管 / 列表），
    // 其余是安全前置（忙判定 / 租约 / 重读）与持久化口。
    // 日志对照与重读是**平铺的两个键**：它们来自 sessionStore，但塞成 logStore 对象会被
    // 兄弟域棘轮判成「整域依赖」（按 *Store$ 名字识别），而这里只要两个具体能力
    'session/ai-session-rewind.ts': {keys: 13, render: 5, sibling: 0},
    // 面板头部与新建会话操作条的点击绑定：12 键。渲染回调 0（只挂监听），兄弟域 0
    // （dialogs / sideWindow / sessionActions 是三个窄口对象，名字不撞 Mod$|Guard$|Quota$|Store$）
    'panel/ai-panel-chrome-bindings.ts': {keys: 12, render: 0, sibling: 0},
    // 2026-12-27（模型目录 v2 批次 C）：预测下一句面板侧装配工厂。3 个顶层分组
    // （model / sessions / composer）分别承载模型与配置端口、会话读口、输入区与覆盖层；
    // 渲染回调 0（show/clear 经 ui 端口转出，不进顶层键口径），兄弟域对象 0。
    'panel/turn-suggestion.ts': {keys: 3, render: 0, sibling: 0},
    // 组合工厂（B1/B2）：端口是分组对象（el / nodes / windowCtl / dialogs / menus…），
    // 键数按顶层算。渲染回调 0——工厂只把宿主刷新出口原样传给子模块，自己不指挥 DOM；
    // 兄弟域 0——端口里的对象名字是 windowCtl / sessionActions / popovers 这类动作组，
    // 不是整域对象（不撞 Mod$|Guard$|Quota$|Store$）
    // 15 键（2026-12-09，+1）：新增 editorCollapse 端口——停靠分栏连续挤压收起「收编辑区」
    // 那一侧要落 manual 记账；tier 分层（ai 域不能反向 import editor 域）决定它只能由
    // 组合根经端口注入，不能像 settings / windowCtl 那样内联。渲染 / 兄弟域计数不变。
    'compose/panel-factory.ts': {keys: 15, render: 0, sibling: 0},
    // B14 chat 长尾：25 → 24。ui 组内化了 7 个渲染回调（加载态 / 渲染窗口 / 分页入口 /
    // 轮次块 / 过程区思考块 / 改动汇总 / 归档摘要卡——它们本就是本域模块的成品，
    // 原先经端口回调绕一圈），顶层则把 flash + askConfirm + dialogs 三组收成一个 host 组
    // （新增的右键菜单出口 showContextMenu / copyText / addMessageQuote 也在里面），
    // 另加一个 stats 组（用量 UI 单例 / 额度胶囊 / 提示词缓存 / hasHost）。
    'compose/chat-factory.ts': {keys: 24, render: 0, sibling: 0},
    // session 域装配（B3）：21 个顶层键按宿主能力分组（sessions / workspace / view /
    // lifecycle / runtime / lease / actions / host / composer / pending / queue / notify /
    // persist），渲染回调 0（工厂只把 ui 端口对象与惰性箭头原样传给子模块），兄弟域 0
    // （sidechat / notices / schedule 是能力取用函数，不是整域对象传参）
    'compose/session-factory.ts': {keys: 21, render: 0, sibling: 0},
    // 展开编辑桥装配（2026-12-07）：12 → 13 键全是宿主能力直传（读/写输入区、附件增删、预览出口），
    // renderAttachmentsInto 是把附件条画进展开页容器的真渲染口（实现仍在 composer 的唯一 renderAttachmentChips），
    // 如实登记 1；兄弟域 0。
    // +1 clipboardAttachmentItems（2026-12-09）：剪贴板文件列表→附件项，与 pickAttachmentFiles 同一构造口径
    // （展开页粘贴资源管理器复制的非图片文件；DataTransfer 的 File 没有路径，走不通那条路）。
    // +1 openTargets（路径引用 chip 点击跳源文件行列，与输入区同一出口）。
    'compose/composer-expand-factory.ts': {keys: 14, render: 1, sibling: 0},
    // 头顶气片绑定：15 → 16（+openExpandEditor，输入区展开编辑入口的动作转调）。渲染回调 0，兄弟域 0
    'panel/ai-panel-chip-bindings.ts': {keys: 16, render: 0, sibling: 0},
    // 统计 / 上下文 / 额度弹层 + 两个 document 级监听：10 键。渲染回调 0
    // （quota / statsPop / ctxPop / changesPop 是四个窄口对象，名字不撞 Mod$|Guard$|Quota$|Store$）
    'panel/ai-panel-popover-bindings.ts': {keys: 10, render: 0, sibling: 0},
    // 摘要面板（ai-summary-panel.md）：15 个顶层窄能力键（DOM 节点引用 / 业务模块状态与渲染能力组 /
    // 设置与轻量落盘 / 旧浮层收起出口）。渲染回调与兄弟域对象均经窄能力组承载（mailbox.renderInto 等），
    // 弹层栈注册经 core/ui/public.ts 的 attachDismissibleLayer 直接 import，不占端口键；顶层渲染回调与兄弟域计数均为 0。
    'panel/ai-summary-panel.ts': {keys: 15, render: 0, sibling: 0},
    // 前台会话切换：18 键（端口收口后：seq / sessions / hydrate / workspace / drafts /
    // session / ui / sideChat / pendingSwitch / pendingEdit / chipsPop + 7 个宿主动作）。
    // 渲染回调 0：上一版的 6 个 set* / render* 平铺键已并进 ui 端口与 session 端口，
    // 端口方法名不进棘轮口径——这正是收端口的目的：把「一堆写口」变成两个有名字的契约
    'session/ai-session-navigation.ts': {keys: 18, render: 0, sibling: 0},
    // 群成员只读工具执行体：15 键，全是成品函数 + 后端（无状态）
    'group/ai-group-member-tools.ts': {keys: 15, render: 0, sibling: 0},
    // 群聊视图纯渲染片段：6 键（flash / getAIConfig / openMemberTab / runtime / showSessions /
    // notifyFailure）。这 6 个此前就在读，只是藏在 `GroupViewPartsDeps = any` 里——补真类型是收口
    // 不是新增依赖（外提时被误写成 deps 键的 buildRichHtml / memberColorHex / memberInitial
    // 已改回 import 纯函数，不在这 6 个里）。
    'group/ai-group-view-parts.ts': {keys: 6, render: 0, sibling: 0},
    // 写入执行协调（闸门链 → 审批 → 落盘）：24 键，全是成品判定器 / 执行器（无状态）
    'tools/ai-write-exec.ts': {keys: 23, render: 0, sibling: 0},
    // 删除执行协调（闸门链 → 审批 → 逐条删除）：17 键（无状态）
    'tools/ai-delete-exec.ts': {keys: 16, render: 0, sibling: 0},
    // 13 → 14（2026-12-27）：+onIdle。会话日志写队列空闲后的回调（宿主用来调度会话驱逐），
    // 函数端口，不是渲染回调、不是兄弟域对象。
    'session/ai-session-disk.ts': {keys: 14, render: 0, sibling: 0},
    'agent/ai-agent-notices.ts': {keys: 20, render: 1, sibling: 0},
    // 31 → 32（2026-12-11，并行会话的 ```model 预览接入）：新增 openModelPreview（D 类预览口）。
    // 32 → 33（2026-12-26）：+openAsyncAsk。对话区异步提问卡的「回答」把待答提问送回接管区（函数端口）。
    'tools/ai-tool-cards.ts': {keys: 33, render: 1, sibling: 0},
    'session/ai-session-send.ts': {keys: 10, render: 0, sibling: 0},
    'settings/ai-manage-dialogs.ts': {keys: 33, render: 2, sibling: 0},
    'chat/ai-message-queue.ts': {keys: 28, render: 2, sibling: 0},
    // 2026-12-26：非阻塞提问的回答投递口（新模块）。3 键 = 队列的四个写口收成的 queue 组、活流查询、
    // 压缩判定；全是「外部能给它什么」，投递仍走队列那一条发送路径。
    'chat/ai-ask-steer.ts': {keys: 3, render: 0, sibling: 0},
    // 2026-12-27：消息区右键菜单里的可视化卡片两项（复制代码 / 复制为图像）。6 键 = 消息区与底部堆叠区
    // 两个活引用读口、挂「拼接中」类的容器、窗口区域截图绑定（可空）、复制文本与状态栏提示。
    // 取图口径在 core/render/widget-image.ts，本模块不收整域对象；无渲染回调、无兄弟域对象。
    'chat/ai-widget-menu.ts': {keys: 6, render: 0, sibling: 0},
    'settings/ai-timer.ts': {keys: 13, render: 0, sibling: 0},
    // 33 → 35（停止后暂停态：isQueuePaused / clearPause）→ 38（预测下一句：suggestion，
    // 含 adopt / invalidate 两个动作，是 D 类之外的宿主能力口）→ 39（展开编辑出口 openComposerExpandTab）
    // → 40（+notifyComposerExpandPage：输入区正文变化通知展开页对账，正文未变时对账是空操作）
    // → 41（+openTargets：路径引用 chip 点击跳源文件行列）
    // → 44（2026-12-30 富文本输入区）：+jumpQuote（引用胶囊跳回原消息）/ openComposerLink（链接打开）/
    // resolveComposerPath（工作区相对路径解析）；三个都是可选 A 类函数口，渲染回调 0、兄弟域对象 0。
    // → 45（2026-12-30 来源会话链接）：+sessionLinks（AISourceLinkDeps 能力组：查表 + 切会话，可选 A 类端口）。
    'chat/ai-composer.ts': {keys: 45, render: 0, sibling: 0},
    // 预测下一句协调器：18 个键里一半是读口（配置 / 会话 / 输入 / 上下文 / 估算），
    // 其余是发送、取消、辅助模型与 UI/时钟注入。不持 DOM，也不借其他域对象。
    // 18 → 19（2026-12-30）：+notifyFailure（独立辅助模型请求失败通知；可选 A 类回调，不碰 DOM）。
    'chat/ai-next-suggestion.ts': {keys: 19, render: 0, sibling: 0},
    // 30 → 31（B21）：补声明 draftOf——提问草稿已归窗口提问服务，接管模块要把它
    // 转给提问卡。此前这类键靠 `ctx as any` 蒙混，补声明是收口不是新增依赖。
    // 31 → 32（2026-12-21）：+hasProjectScope。此前用 projectRulesPath() 的非空与否
    // 兼表「有没有项目作用域」，而数据目录未确认时该路径必须为空（未解析 ≠ 项目内存储），
    // 两者拆开后审批卡的「本项目允许」不再依赖数据目录是否已解析。属只读能力直传，
    // 不写宿主状态；渲染回调 0、兄弟域 0 不变。
    // 32 → 34（2026-12-26）：+currentOpenAsyncAskEntry（查正占着接管区的非阻塞提问）+closeAsk
    // （转给提问卡的「×」）。异步提问在分发器里优先级最低，两个都是函数端口。
    // 接管区只查询会话是否忙，不分别读取流和压缩槽。
    'chat/ai-takeover.ts': {keys: 33, render: 4, sibling: 0},
    // 36 → 37（B37）：+writeScope。定时任务改档后要通知面板收敛胶囊。
    'settings/ai-schedule.ts': {keys: 37, render: 0, sibling: 0},
    // 74 → 76（2026-12-07）：+workspaceContextPreview（上下文注入预览框：按当前会话产出将注入的
    // 工作区/时间两块原文）+ logFrontend（预览组装失败时的诊断日志）。均为只读能力直传，不写宿主状态。
    // 76 → 78（同日）：+injectionPreview（三张注入卡预览的真实组装抽取）+ openPath（预览框里
    // AGENTS.md 占位链接点击打开原文件）。同为只读能力直传。
    // 78 → 79（2026-12-07 既存改动登记：+1 键，与展开编辑功能无关，随该批改动补基线）
    'settings/ai-chat-display-bindings.ts': {keys: 12, render: 0, sibling: 0},
    'settings/ai-settings-dialog.ts': {keys: 79, render: 4, sibling: 2},
    // 51 → 52（2026-12-12）：+regenerateTitle（右键「更多 → 重新生成标题」直连标题模块的
    // 显式重算入口）。与 renameSession 同类的 E 类宿主动作直传，不写宿主状态、不持 DOM。
    // 2026-12-25：52 → 53（+newChatSession）——侧栏「聊天」段「新建聊天」入口；与 newSession 同类的
    // E 类宿主动作直传，不写宿主状态、不持 DOM（聊天段渲染与新建都经这一条窄口）。
    'session/ai-session-list.ts': {keys: 52, render: 3, sibling: 1},
    // 2026-12-12：会话列表增量更新（结构签名 + 原地刷新）从 ai-session-list.ts 搬出的执行面。
    // 22 键全是「读宿主状态 / 现查会话」的窄口：容器、会话集合、状态判定、聚焦/排序/过滤读口、
    // 三张折叠态与分页表（活引用只读）、定时任务。无渲染回调（DOM 由本模块建，
    // 但刷新入口不在 deps 里）、无兄弟域对象；模块内零写宿主状态。
    // 2026-12-27：22 → 23（+workspaceOrder）——工作区分组自定义顺序表的读口（按住组头拖动排序，
    // 顺序表在 session-workspace-order.ts）。与 sortMode 同类的只读状态读口，不写宿主状态。
    'session/ai-session-list-incremental.ts': {keys: 21, render: 0, sibling: 0},
    // 2026-12-27：工作区分组头的拖动排序挂载（按住整头上下拖，无手柄）。4 键：列表容器本体 +
    // 起拖许可读口 + 落点提交 / 回放两个回调。内核配置收在这里，ai-session-list.ts 只留接线；
    // 无渲染回调（onDragEnd 是「可以重绘了」的通知）、无兄弟域对象、模块内零写宿主状态。
    'session/session-workspace-order.ts': {keys: 4, render: 0, sibling: 0},
    // 2026-12-06：+activateBrowserTab / closeBrowserTab / revokeBrowserGrant / forgetBrowserTab
    // （HUD「终端」弹层的 AI 浏览器行操作，宿主能力直传）。51 → 55。
    // 2026-12-27：+catalog（推理档位目录，子代理 reasoningOverride 解析）。函数型只读端口。55 → 56。
    // 转录投影（含消息操作）、输入构造、活动摘要各一个端口。
    'agent/agent-conversation.ts': {keys: 3, render: 0, sibling: 0},
    // 移除误计入宿主依赖的四个工具调用参数，保留历史记录写入的跟踪回调。
    'agent/ai-subagents.ts': {keys: 52, render: 1, sibling: 0},
    // 2026-12-27：子代理并发空位 FIFO 队列。7 键全是「外部能给它什么」：上限 / 活跃数 / 超时 /
    // 轮询间隔 / 延时 / 时钟 / 停止判定；无渲染回调、无兄弟域对象、模块内零宿主状态。
    'agent/agent-slot-queue.ts': {keys: 7, render: 0, sibling: 0},
    // 2026-12-27：等待票据（审批 / 提问 / 资源排队的运行期身份与状态）。3 键：时钟 / id 生成 /
    // 会话等待态变更通知；无渲染回调、无兄弟域对象、状态都在工厂闭包内。
    'approval/wait-lifecycle.ts': {keys: 3, render: 0, sibling: 0},
    // 2026-12-07：+repoRootOf（项目约定文件分层发现要问「仓库根在哪一层」，走 internal/gitinfo
    // 的 .git 标记上溯）。它是与 readTextFile 同类的 E 类宿主能力直传，不是兄弟域对象、不写宿主状态。24 → 25。
    // 2026-12-27：+toolsForScope（可缺省）。守则条目 / 环境变量 / MCP 约定按本会话工具表逐条开关
    // （注入跟着工具面走），与 toolCatalogText 同源的能力直传，不写宿主状态。25 → 26。
    'core/ai-system-context.ts': {keys: 26, render: 0, sibling: 0},
    'session/ai-archive-notice.ts': {keys: 2, render: 0, sibling: 0},
    // R6：38 → 14（5 个纯函数改 import + 5 个渲染回调收成 ui.notify + 8 个同域端口）。
    // 第三个样本：非 turn 模块，验证五步法可迁移。
    'session/ai-compact-flow.ts': {keys: 14, render: 0, sibling: 0},
    'session/ai-session-lease.ts': {keys: 3, render: 0, sibling: 0},
    'skills/ai-skill-scan.ts': {keys: 6, render: 0, sibling: 1},
    // 2026-12-06：+autoShow（首次创建标签页是否切前台：内容区空 + 面板在本会话），5 → 6。
    'tools/ai-browser-host.ts': {keys: 6, render: 0, sibling: 0},
    'tools/ai-external-tool-exec.ts': {keys: 7, render: 0, sibling: 3},
    // 2026-12-07：截图直达模型（desktop-mcp-performance 三期）的附图模块。7 键全是 read_image 那条链上
    // 已有的宿主能力（模型条目 / 读授权链 / 后端 / 图片策略 / 归一化 / 入队 / 停止判定）；
    // 渲染回调 0、兄弟域对象 0。
    'tools/ai-desktop-screenshot.ts': {keys: 7, render: 0, sibling: 0},
    // 2026-12-09：+requestBridgeMailbox（跨 harness 开关的宿主执行体，与 requestDesktopControl 同类）。9 → 10。
    'tools/bundles/app-bundle.ts': {keys: 10, render: 0, sibling: 0},
    // 2026-12-06：hidden_browser_read 起止通知（HUD 即时刷新「读取中」行）→ 6 → 7。
    // 2026-12-15：+queueImage（截图按会话消息队列顺序追加并带 sourceToolCallId，避免与落盘竞态）→ 7 → 8。
    'tools/bundles/browser-bundle.ts': {keys: 8, render: 0, sibling: 0},
    'tools/bundles/cognition-bundle.ts': {keys: 5, render: 0, sibling: 1},
    'tools/bundles/command-bundle.ts': {keys: 8, render: 0, sibling: 0},
    'tools/bundles/env-bundle.ts': {keys: 3, render: 0, sibling: 0},
    'tools/bundles/file-write-bundle.ts': {keys: 3, render: 0, sibling: 0},
    'tools/bundles/memory-bundle.ts': {keys: 7, render: 0, sibling: 0},
    // 应用对象只读来源：持久域三项查询；实例域六项身份和本地状态查询。
    'chat/composer-persistent-objects.ts': {keys: 3, render: 0, sibling: 0},
    'chat/composer-runtime-objects.ts': {keys: 6, render: 0, sibling: 0},
    // 单次对象引用：访问层、会话和流身份、档位、逐次审批、脱敏。
    'tools/bundles/reference-bundle.ts': {keys: 6, render: 0, sibling: 0},
    // 2026-12-27：+approval（可缺省）。work_tools 在完全权限档进入前弹一次确认卡，复用既有的
    // requestActionApproval 端口；其它档位与测试桩不注入。5 → 6。
    'tools/bundles/plan-bundle.ts': {keys: 6, render: 0, sibling: 0},
    'tools/bundles/timer-bundle.ts': {keys: 5, render: 1, sibling: 1},
    'tools/bundles/todo-bundle.ts': {keys: 3, render: 1, sibling: 1},
    // R1 66 → 56，R2 56 → 39（D 类收成 ui.notify），R3 39 → 35（入口必带流 + 常量改 import），
    // R4 35 → 20（E 类收成 5 个窄契约 + 流表/作用域合成端口）。render 与 sibling 均已归零——这就是本方案的两条不变量。
    // 20 → 21（预测下一句：nextSuggestion 可选端口，未注入时行为不变）。
    // 21 → 22（账号分组轮换：accountRotation 可选端口——发送失败现场换成员重发 + 成功清连击，
    // docs/unfinished-plans/ai-api-key-rotation.md §3.2；未注入时行为不变）。
    'turn/ai-turn-runtime.ts': {keys: 6, render: 0, sibling: 0},
    // 持续目标运行宿主（2026-12-29）：11 个顶层键全是宿主能力端口——查询 / 支持判定 /
    // 统一门禁 / 起轮 / 写盘确认 / 租约内变更 / 停止 / 提交校验 / 脱敏 / UI 通知 / 时钟。
    // 渲染回调 0（仅经 changed 回调通知宿主）；兄弟域 0（键名都不是整个域对象）。
    'turn/ai-continuous-goal-host.ts': {keys: 11, render: 0, sibling: 0},
    'turn/ai-round-runner.ts': {keys: 22, render: 0, sibling: 0},
    // R7：31 → 17（UI 7 事件 + 6 个端口 + 3 个纯函数改 import；getConfig 是新加的 B 类，
    // 模型解析需要它——键数没降到底是因为工具批次本来就读得少）。
    'turn/ai-tool-round.ts': {keys: 16, render: 0, sibling: 0},
    // R5：66 → 59（纯函数）→ 52（UI）→ 42（五个同域端口）→ 20（其余兄弟域收成 11 个契约）。
    // 与 ai-round-runner 同为 20：这是「每键回答一个不同问题」的下限。
    'turn/ai-turn-start.ts': {keys: 19, render: 0, sibling: 0},
    // session 域「动作类」装配（组合工厂 B4）：导出 / 诊断 / 自省 / 环境自检 / 只读查询 /
    // 会话命令 / 新建命令 / 无头会话八组收成顶层端口。键数按顶层组算（端口是分组对象），
    // 与 chat-factory 同口径；渲染回调 0——工厂只把宿主刷新出口原样交给子模块，自己不指挥 DOM。
    // 2026-12-07（P3）：+cliTarget（无头 --resume 需要的 isBusy / leaseBusy / createData 三项
    // 宿主能力，收成一个分组对象而不是散三个顶层键）。23 → 24。
    'compose/session-actions-factory.ts': {keys: 23, render: 0, sibling: 0},
    // B5 settings 域组合工厂：21 个顶层键（hostUi/el/dialogs/sessions/ui/persist/model/
    // paths/skills/security/ctx/cross 等分组）。渲染回调 0——工厂只把宿主刷新出口原样传给
    // 子模块；兄弟域 0——hostUi 是宿主 aiUiPort 对象本体（不撞 Mod$ 口径），其余组都是
    // 动作/查询/路径端口，不撞 Mod$|Guard$|Quota$|Store$。
    'compose/settings-factory.ts': {keys: 21, render: 0, sibling: 0},
    // 组合工厂（B6）：agent 域 = 子代理 + 会话信箱。端口按宿主能力分组，键数按顶层算
    // （el / panel / backend / ui / flash + session / inbox / spawn / tree / hud / tools）。
    // 渲染回调 0——刷新出口全在 ui 端口里，工厂自己不指挥 DOM；兄弟域 0——组名不撞 Mod|Guard|Quota|Store。
    'compose/agent-factory.ts': {keys: 11, render: 0, sibling: 0},
    // B7 tools 域组合工厂（端口分组：backend / uiPort / ui / host / fs / approval / actions / functions / mods / values）
    // B11 函数体迁入后 48 → 63；B16 把函数体（读授权链 / MCP 配置动作 / 长尾小函数）再移
    // compose/tools-functions-factory.ts：63 → 49——删掉 ReadApprovalPorts（8）与
    // McpConfigRunnerPorts（6）两个契约、host 组的 aiResolveScopePath / getAIAppDir /
    // logPermission、approval 组的 requestCommandApproval / approvedReadRoots /
    // registerPendingApproval、整个 mcp 组；新增 functions 组（成品整体传入，1 个顶层键）。
    // 实现侧的键数记在新工厂名下，见下方 tools-functions-factory 条目。
    // P2-P4：+ openExternalUrl 透传给 ai-mcp-settings（OAuth 授权开浏览器）
    // 摘要面板方案：WorktreePorts 增可选 onChipSync 通知（透传给 ai-worktree），其余不变。
    // 51 → 52：host 组新增顾问可用性/执行两个端口（对外仍是一个 host 组）。
    'compose/tools-factory.ts': {keys: 52, render: 0, sibling: 0},
    // B8 handleEvent 薄化：8 个流式事件的处理体从 switch 迁到这里。7 个顶层端口
    // （平铺是 28 项宿主能力：sessions 5 / persistSessions 1 / ui 5 / notes 4 / turn 11 /
    // queue 1 / el 1），渲染回调 0（ui 端口方法名不进棘轮口径），兄弟域 0。
    'chat/ai-stream-event-handlers.ts': {keys: 7, render: 0, sibling: 0},
    // 工具循环接管卡的收尾（2026-12-08）：9 个顶层键全是宿主能力出口——takeover（系统接管
    // 宿主）/ askTimeout（getter 读设置）/ notifyDesktop / isViewing / note / markFailed
    // （失败红点 force 写口）/ stopStream / resetBlocked（guard 的继续观察归零）/ deliverNotice
    // （应用消息投递）。渲染回调 0（卡由 ai-takeover 按 spec 渲染，本模块只给文案与结算）；
    // 兄弟域 0（takeover 是能力对象，不撞 Mod$|Guard$|Quota$|Store$）。
    'chat/ai-tool-loop-card.ts': {keys: 9, render: 0, sibling: 0},
    // 工具媒体（2026-12-12 审计批）：批次末落盘的图片队列 + 守卫的执行前后指纹采集。
    // 2 个顶层键都是宿主能力出口——persist（flush 后落盘）/ browserState（按标签取页面状态，
    // 不支持时由宿主返回 null）。渲染回调 0；兄弟域 0（两个键都不撞 Mod$|Guard$|Quota$|Store$）。
    'chat/ai-tool-media-snapshot.ts': {keys: 2, render: 0, sibling: 0},
    // B10 settings 域菜单与浮层构造器（权限菜单 / 更多菜单 / 用量明细 / 模型列表多选）：
    // 18 个顶层键按宿主能力分组（el / panel / settings / opt / modelCatalog / showContextMenu /
    // currentSession / getConfig / view / layout / permission / worktree / sessionActions / cross /
    // dialogs / modelList / usage / handles）。渲染回调 0（四个构造器只拼菜单项与浮层，
    // 刷新出口收在 view 端口里）；兄弟域 0（worktree / dialogs / handles 是窄能力组，
    // 不撞 Mod$|Guard$|Quota$|Store$）。handles 的 8 个 getter/setter 是宿主四个 let 的
    // 读写口——宿主状态没随本批搬迁（state-ownership 的语义基础不变）。
    'settings/ai-settings-menus.ts': {keys: 18, render: 0, sibling: 0},
    // B9: executeToolInner 薄化——外部能力五工具的执行体。12 键：后端绑定 / 配置预载与活引用 /
    // 模式判定 / 服务商主机 / 路径基名 / 域名闸 / 读路径授权 / 会话根 / MCP 转发 / 两条审批口。
    // 渲染回调 0，兄弟域 0（全是窄能力，不是整域对象）。
    'tools/bundles/external-service-bundle.ts': {keys: 12, render: 0, sibling: 0},
    // B9: spawn_agent 执行体（后台 / 阻塞两条派单口，2 键）
    'tools/bundles/spawn-bundle.ts': {keys: 2, render: 0, sibling: 0},
    // B9: 生图 / 视频 / 查作业执行体（执行体实例一个键，工具名 → kind 的映射在模块内）
    'tools/bundles/gen-bundle.ts': {keys: 1, render: 0, sibling: 0},
    // B15 session 域「新建会话入口族」的函数体（常规 / 沙盒 / 指定工作区 / 分组内 / ⌄ 选择器）。
    // 12 个顶层键按宿主能力分组（el / ui / backend / showContextMenu /
    // view / sessions / drafts / lifecycle / scope / pending / actions / nodes）。
    // 渲染回调 0：`setActive` 在 sessions 组内（不进顶层口径），刷新出口没有新增；
    // 兄弟域 0：组名是能力组，不撞 Mod$|Guard$|Quota$|Store$。
    // 另起文件而不是并进 session-factory.ts：那是 B3 的落点、并行长尾批还在改（同 B4 口径）。
    'compose/session-create-factory.ts': {keys: 12, render: 0, sibling: 0},
    // B16 tools 域**函数体**工厂（tools-factory 875 行撞装配/实现分界后拆出）：四份契约合计
    // 37 顶层键——ReadApprovalPorts（8，读授权链）+ McpConfigRunnerPorts（6，MCP 配置动作）
    // + DesktopInputGuardDeps（1，桌面闸独立小工厂，行为测试直接构造）
    // + ToolsFunctionsPorts（22：读链 8 + MCP 配置 6 与上面两组同键，另加 sessionScopeRoot /
    // commandRulesFor / aiPathKey / activity / desktopAvail / desktopInstalledCount /
    // notices / subagents 八个长尾端口）。渲染回调 0，兄弟域 0（全是窄能力组，不撞 Mod$|Guard$|Quota$|Store$）。
    // P0-3 外置数据根：ReadApprovalPorts 与 ToolsFunctionsPorts 各新增 1 个
    // ensureWorkspaceDataRoot（确认会话工作区自己的 .cadt 数据根），37 → 39。
    'compose/tools-functions-factory.ts': {keys: 39, render: 0, sibling: 0},
    // B17 新建的 turn 域组合工厂：16 个顶层键按宿主能力分组（el / mirror / streams /
    // session / ui / composer / compact / gate / turnStart / editState / stop / actions /
    // backend / round / guardCfg / cards）。渲染回调 0——工厂把宿主刷新出口原样收进
    // ui / session 端口组，自己不指挥 DOM；兄弟域 0（stop / round / cards 是窄动作组，
    // 不撞 Mod$|Guard$|Quota$|Store$）。纯函数依赖（compactRun / canSendMessage /
    // sessionList 等 12 个）直接 import，不占端口键。
    'compose/turn-factory.ts': {keys: 16, render: 0, sibling: 0},
    // 桌面控制标签页（内容区）的正文视图：会话读取 / 桌面控制域 / 启用写口 / 剪贴板 /
    // 标签页 opener / 胶囊刷新 —— 9 键全是窄能力。渲染回调 0（DOM 由视图自己建，
    // 启用写口改名 applyEnabled 就是为了不被 set* 前缀误判）；兄弟域 0（desktop 是窄状态口）。
    'desktop/ai-desktop-ops-view.ts': {keys: 9, render: 0, sibling: 0},
    // 2026-12-13：桌面控制期间安全提供凭据（P24）。4 键：通用对话框端口、宿主保管（keepSecret，
    // 命名避开 set* 前缀——它是状态写口不是渲染回调）、会话信箱投递、flash。
    // 没有渲染回调，也不接收兄弟域对象；明文只经 keepSecret 这一条路。
    'desktop/desktop-credential.ts': {keys: 4, render: 0, sibling: 0},
};

const RENDER_LIKE = /^(render|update|patch|set)[A-Z]/;
// 命中渲染前缀但**不是**渲染回调的例外（逐个人工确认，不按模块放水）：
// updateSessionTitleFromText —— 从首条消息推断并写回会话标题，属标题域状态变更。
// setBuildAnchor —— 写宿主「实测 usage 锚点」这个变量（自省跨会话统计的存 / 还原），
// 不碰 DOM；组合工厂 B4 补声明时暴露出来的（名字撞棘轮口径，语义是状态写口）。
const NOT_RENDER_CALLBACK = new Set(['updateSessionTitleFromText', 'setBuildAnchor']);
const SIBLING_DOMAIN = /(Mod|Guard|Quota|Store)$/;

function tsFiles(dir, out = []) {
    for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) tsFiles(full, out);
        else if (name.endsWith('.ts')) out.push(full);
    }
    return out;
}

/**
 * 截出 `export type <X>Deps = { ... }` 的类型体，再取顶层属性名。
 *
 * **先剥注释再扫**（2026-12-02 修）：原实现直接在原文上扫，于是类型体里的文档注释
 * `/** 读现有文件（不存在返回 exists:false，不抛）。 *\/` 中的 `exists:` 被当成一个
 * 依赖键计入——file-write-bundle 因此长期被多算 1 个（基线 18 实为 17，改完实为 11
 * 却被算成 12 才暴露）。
 *
 * 与 state-ownership 那个缩进口径 bug 属同类：**守卫自己的解析器不可靠时，
 * 它守的东西就是假的**。剥注释是唯一稳妥做法——任何注释里写 `foo:` 都不该影响计数。
 */
function depsKeys(text, openAt) {
    // ① 先截类型体（此时还需要注释里的花括号参与配平，所以不能先剥）
    let depth = 0;
    let i = openAt;
    let raw = '';
    for (; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === '{') depth += 1;
        else if (ch === '}') {
            depth -= 1;
            if (depth === 0) break;
        } else if (depth === 1) raw += ch;
    }

    // ② 剥掉块注释与行注释，保留字符串字面量（类型体里可能有模板/引号）
    const body = raw
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/\/\/[^\n]*/g, ' ');

    const keys = [];
    depth = 0;
    for (let j = 0; j < body.length; j += 1) {
        const ch = body[j];
        if ('{(['.includes(ch)) depth += 1;
        else if ('})]'.includes(ch)) depth -= 1;
        else if (depth === 0) {
            const m = /^([A-Za-z_$][\w$]*)\s*\??\s*:/.exec(body.slice(j));
            if (m && (j === 0 || !/[\w$]/.test(body[j - 1]))) {
                keys.push(m[1]);
                j += m[0].length - 1;
            }
        }
    }
    return keys;
}

/**
 * 扫出每个文件的依赖键（**同文件多个 Deps 类型会合并成一个数组**）。
 *
 * 原实现只取第一个匹配：ai-message-queue 有 QueueModelDeps(1) + AIMessageQueueDeps(29)，
 * 却只被登记成 1 键——基线过松，守卫照样绿，什么也没守住。
 */
function scan() {
    const found = new Map();
    for (const file of tsFiles(SRC)) {
        const text = readFileSync(file, 'utf8');
        const rel = relative(SRC, file).replace(/\\/g, '/');
        const keys = [];
        // 组合工厂的端口类型是 `XxxPorts`（签名 `createXxx(ports: XxxPorts)`）：与 Deps 是同一类
        // 契约（键数 / 渲染回调 / 兄弟域对象都该被棘轮管）。只认 Deps 会让新工厂整片裸奔——
        // 与 deps-contract 那次扩口径同源（组合工厂 B1/B2）。
        for (const m of text.matchAll(/export type [A-Za-z]+(?:Deps|Ports) = \{/g)) {
            keys.push(...depsKeys(text, m.index + m[0].length - 1));
        }
        if (keys.length) found.set(rel, keys);
    }
    return found;
}

test('每个 deps 类型都登记在基线表里（新模块不许绕过这条守卫）', () => {
    const found = [...scan().keys()].sort();
    const unknown = found.filter((f) => !BASELINES[f]);
    const stale = Object.keys(BASELINES).filter((f) => !found.includes(f));
    assert.deepEqual(unknown, [], '这些模块有 deps 类型但没登记基线');
    assert.deepEqual(stale, [], '基线表里有已不存在的模块（文件改名 / 删除了？）');
});

test('deps 形状棘轮：键数、渲染回调、兄弟域对象都不许超过基线', () => {
    const problems = [];
    for (const [file, keys] of scan()) {
        const base = BASELINES[file];
        if (!base) continue;
        const render = keys.filter((k) => RENDER_LIKE.test(k) && !NOT_RENDER_CALLBACK.has(k));
        const sibling = keys.filter((k) => SIBLING_DOMAIN.test(k));
        if (keys.length > base.keys) {
            problems.push(file + '：键数 ' + keys.length + ' > 基线 ' + base.keys);
        }
        if (render.length > base.render) {
            problems.push(file + '：渲染回调 ' + render.join('/') + '（' + render.length + ' > 基线 ' + base.render + '）');
        }
        if (sibling.length > base.sibling) {
            problems.push(file + '：兄弟域对象 ' + sibling.join('/') + '（' + sibling.length + ' > 基线 ' + base.sibling + '）');
        }
    }
    assert.deepEqual(problems, [], '依赖形状变胖了——新增依赖前先想清楚它属于 A/B/D/E 哪一类：\n' + problems.join('\n'));
});

test('回合执行器：D 类已收成唯一出口，渲染回调为 0', () => {
    const keys = scan().get('turn/ai-round-runner.ts');
    assert.ok(keys);
    assert.deepEqual(keys.filter((k) => RENDER_LIKE.test(k) && !NOT_RENDER_CALLBACK.has(k)), [],
        'R2 之后不该再有渲染回调');
    assert.ok(keys.includes('ui'));
});
