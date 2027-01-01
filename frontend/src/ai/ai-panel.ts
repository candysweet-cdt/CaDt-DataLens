// ai-panel.ts：右侧 AI 助手面板（批次 2–6：会话 / 流式聊天 / 思考链 / 三形态 / 工具桥 / 记忆 / 技能 / 写审批 / Todolist / 变更记录 / 提示词 / 压缩 / 设置）
// 由 .js 迁 .ts（全仓前端最后一块）：只补类型标注，运行时代码未改；`@ts-check` 时代结束，
// 现在 tsconfig.check.json 的 strict 就是它的类型门。
import {scopedReasoning, reasoningMenuKeys} from './core/ai-session-reasoning.ts';
// 设计文档见 docs/finished-plans/ai-panel.md。文件约 6.5 千行，按 `// ---------- xxx ----------` 分节。
//  定位顺序：`grep -n "// ---------- "` 找大区 → 按符号名 grep → read_file 精准读；
//  executeToolInner 的工具分支 case 名即工具名。ai-panel.map.md 是冻结快照，行号早已漂移，别照抄。
//  域逻辑（会话/工具/安全/群聊等）优先在 ai/<域>/ 找模块，本文件主要是 createAIPanel 闭包内的编排。
// 模块级生命周期钩子回填点：所有审批最终汇入 registerPendingApproval（createAIPanel 闭包内），面板创建时把
// runLifecycle 装进它，PermissionRequest 事件在审批卡出现前阻塞执行；注入槽与调用口都在 ai/approval
// （permission-lifecycle.ts），未注入即 no-op。
import {setPermissionLifecycleHook} from './approval/index.ts';
import {GIT_ACTIONS} from './tools/ai-git.ts';
import {iconSvg} from '../core/icons.ts';
import {isMultiWorkspace} from '../core/root-scope.ts';
import {workspaceDataRoot, workspaceDataRootState, workspaceDataRootSync, workspaceDataSubPath,
    workspaceDataAbsolutePath, workspaceDataRelativePath, classifyWorkspaceDataPath,
    protectedWorkspaceDataPath,
    type WorkspacePathPurpose} from '../core/workspace/workspace-profile-path.ts';
import {resolveWorkspaceSourcePath} from './core/ai-workspace-sources.ts';
import {formatOutlineText} from '../core/file-outline.ts';

import {mergePluginAIRequest, pluginAIAccounts} from '../plugin/registries/plugin-ai-providers.ts';
import {mergePluginContextText} from './ai-plugin-context-merge.ts';

import {kvGet, kvGetJson, kvRemove, kvSet, kvSetJson} from '../core/kv-store.ts';

import {createAIMessageHosts} from './chat/ai-message-hosts.ts';
import {createAIMessageViewport} from './chat/ai-message-viewport.ts';
import {createAIMessageNotes} from './chat/ai-message-notes.ts';
import {openCompactSummaryDoc} from './session/ai-compact-summary-doc.ts';
import {createAISessionWake} from './session/ai-session-wake.ts';
import {createSessionDiskStore, createAIConversationLog} from './session/ai-session-disk.ts';

import {normalizeSession} from './session/ai-session-normalize.ts';
import {nextShellRunSeq} from './core/ai-seq.ts';
import {takeBgReconcileSlot} from './core/ai-throttle.ts';
import {createArchiveNotice} from './session/ai-archive-notice.ts';
import {isPlanModeDeniedTool} from './tools/ai-plan-mode-guard.ts';
import {stickBottomOn, setStickBottom} from './chat/ai-scroll-runtime.ts';
import {skillSourceLabel} from './skills/ai-skill-scan.ts';
import {assertNotCognitionPath} from './settings/ai-cognition.ts';
// 纯格式化函数（零依赖）
import {aiThinkLabel, turnClockLabel, turnStartFailureText} from './panel/pure-format.ts';
// 纯工具函数（已迁出本文件，零依赖）
import {appInForeground, appToastPreview, appendModelSwitchNote, normalizeFloatMode, pinSessionModel, scopeIcon, scopeLabel, sessionMessageCount, updateSessionTitleFromText} from './panel/pure-misc.ts';
// 纯函数（已迁出本文件，仅依赖少量 import）
import {aiPathInside, aiRelPath, aiWorkspaceName, askCountdownText, lastUserIndex, paintQueueNote, sessionMetaMatches, sessionsPending} from './panel/pure-imports.ts';
import {createModelCatalogStore} from './core/model-catalog.ts';
import {normalizeSessionGroup, resolveSessionGroupName, encodeTurnEvent, encodeToolEvent, encodeApprovalEvent, normalizeSessionOrchestration} from './session/ai-session-store.ts';
import {createAIBackingWorkspace} from './session/ai-backing-workspace.ts';
import {resolveSessionModelRef, sessionContextWindow} from './session/ai-session-model-ref.ts';
import {createAISessionGroups} from './session/ai-session-groups.ts';

import {compactRun} from './session/ai-compact-run.ts';
import {isSessionReloading, forEachSessionReloading, compactPreparationAborts} from './session/ai-session-inflight.ts';
import {createAISessionSelection} from './session/ai-session-selection.ts';
import {createAISessionReload} from './session/ai-session-reload.ts';
import {createAISessionHydration} from './session/ai-session-hydration-controller.ts';
import {createAISessionPersistence} from './session/ai-session-persistence.ts';
import {createAIInitAgentsMd} from './agent/ai-init-agents-md.ts';
import {createAISessionPermission} from './session/ai-session-permission.ts';
import {createFileProbe} from './session/ai-file-probe.ts';
import {createAIBridgeMailbox, sendBridgeMessageFromSession} from './agent/ai-bridge-mailbox.ts';
import {createAISessionPermissionView} from './session/ai-session-permission-view.ts';
import {createAIDesktopOpsView} from './desktop/ai-desktop-ops-view.ts';
import {createAISessionPermissionActions} from './session/ai-session-permission-actions.ts';
import {createAISessionNewData} from './session/ai-session-new-data.ts';
import {resolveSessionMemoryDir} from './session/ai-session-memory-dir.ts';
import {createAIPlanIo} from './session/ai-plan-io.ts';
import {createAIHarnessPreferences} from './config/ai-harness-preferences.ts';
import {createAISessionVirgin} from './session/ai-session-virgin.ts';
import {createAIArchivePages} from './session/ai-archive-pages.ts';
import {createAIChatPlaceholders} from './chat/ai-chat-placeholders.ts';
// 工具卡渲染仍用行 diff（B36 后 /init 不再需要 diff 统计，只保留这一处）
import {computeLineDiff} from './chat/ai-diff-view.ts';
import {createAISessionWorkspaceNav} from './session/ai-session-workspace-nav.ts';
import {showWorkspacePicker} from './session/ai-workspace-picker.ts';
import {createAISessionLifecycle} from './session/ai-session-lifecycle.ts';
import {createAIMessageContent} from './chat/ai-message-content.ts';
import {createAIModelSelection} from './settings/ai-model-selection.ts';
import {createAIDesktopNotify} from './notify/ai-desktop-notify.ts';
import {recordUsageFact} from './usage/ai-usage-record.ts';
import {handleAuxUsageStreamEvent} from './usage/ai-aux-usage.ts';
import {createAIAccountGroupBridge} from './config/ai-account-group-bridge.ts';
import {createAIAdvisorHost} from './tools/ai-advisor-host.ts';
import {createAIAdvisorPicker} from './settings/ai-advisor-picker.ts';
import {createAICompactFlow, compactPreparationSessionId, compactStartingOf} from './session/ai-compact-flow.ts';
import {createAIRoundRunner} from './turn/ai-round-runner.ts';
import {createPanelSuggestion} from './panel/turn-suggestion.ts';
import {createTurnUi} from './panel/turn-ui.ts';
import {createStreamRecovery} from './turn/ai-stream-recovery.ts';
import {createRoundQueue} from './turn/ai-round-queue.ts';
import {createOutputLimitFeedback} from './config/ai-output-limit-feedback.ts';
import {createAIToolRound} from './turn/ai-tool-round.ts';
import {createAITurnRuntime} from './turn/ai-turn-runtime.ts';
import {createAITurnStart} from './turn/ai-turn-start.ts';
import {createContinuousGoalDomain} from './compose/panel-goal-runtime.ts';
import {createAISkillScan} from './skills/ai-skill-scan.ts';
import {initSessionList, sessionList, replaceSessionList, isSessionListLoaded, markSessionListLoaded, sessionListReady, armSessionListReady} from './session/ai-session-list-state.ts';
import {buildGuardNotice, WIPEGUARD_AI_ACTIVE_MS} from './security/ai-wipeguard.ts';
import {registerAgentRun, unregisterAgentRun, agentRunDenial, agentRunTurnState, agentTurnBaseline} from './session/ai-agent-run-guard.ts';
import {activeSessionKey, activeIdAfterConfigReload, isArchived, isNoWorkspaceSession, isSideChat, isWorkspaceEligibleSession, normalizePath as aiNormalizePath, workspaceKey as aiWorkspaceKey, scopeRootOf, createSessionBusyProbe, canStartTurn} from './session/ai-session-scope.ts';

import {createAIContextBudget} from './chat/ai-context-budget.ts';

import {isBlockingEvent} from '../core/lifecycle-hooks.ts';

import {
    globMatchPath,
    humanSizeBytes,
    normalizeReadWindow,
    readWindowOf,
    renderDirTreeText,
    resolveWithinRoot,
} from './tools/ai-file-tools.ts';
import {
    filterSearchResult,
    formatSearchAnswer,
    normalizeSearchOptions,
} from './tools/ai-search-advanced.ts';
import {redactScopePaths} from './security/ai-scope-redact.ts'; import {guardPrivacyToolCall, defaultPrivacyToolPolicy} from './security/ai-privacy-tool-guard.ts';
import {
    createToolFailureGuard,
    toolErrorText,
} from './chat/ai-tool-failure-guard.ts';
import {createToolLoopCardHost} from './chat/ai-tool-loop-card.ts';
import {createToolDiagnosticsHost} from './diagnostics/tool-diagnostics-host.ts';
import {createAIToolMedia} from './chat/ai-tool-media-snapshot.ts';
import {createImagePolicyStore} from './tools/ai-image-policy.ts';

import {createSystemTakeoverHost} from './core/ai-system-takeover.ts';
import {buildNotifyActivationPayload, desktopNotifyTargets} from './core/ai-notify-policy.ts';
import {prepareImagePayload} from './tools/ai-image-encode.ts';
import {externalCapabilityUsable} from './tools/ai-external-tools.ts';
import {createExternalToolsCache} from './tools/external-tools-cache.ts';

// isArtifactPath / normalizeReadRoot / userNamedPath 已随读授权链迁
// compose/tools-factory.ts（B11），主文件不再直接使用（import 列表里不许夹注释——
// import-symbol-guard 按逗号切分导入名，注释会把相邻名字粘进去）。
import {
    appDataAccessVerdict,
    normalizeReadRoots,
} from './security/ai-read-roots.ts';
import {
    matchCommandRule,
} from './security/ai-command-rules.ts';
import {
    decidePermission,
    evaluatePermissionRules,
    normalizeDefaultScope,
    writeRuleSubject,
} from './security/ai-permissions.ts';
import {createAILocalClassifier} from './security/ai-local-classifier.ts';
import {capabilityOfTool, policyDenyText, resolveScopePolicy} from './security/permission-policy.ts';
import {createAIPermissionsReport} from './security/ai-permissions-report.ts';

// 自动审批分类器的状态簇（job / queue / cache / inflight）在模块自持，宿主只用三个入口；
// 判定解析（parseClassifierVerdict）也只在那边用，本文件不再导入。
// Git 快捷操作的一次性窄豁免令牌表（同样自持状态）。
// 自动会话标题的生成队列（titleJobs / titleAttempts / pendingTitleSessions 自持）。
import {createDlmapTask} from './session/ai-dlmap.ts';
import {createAIAutoTitle} from './session/ai-auto-title.ts';
// 头部与新建会话操作条的点击绑定（bindPanelInteractions 第一组）

// 头顶气片的点击绑定（bindPanelInteractions 第 2 组）

// 统计 / 上下文 / 额度弹层与 document 级监听（bindPanelInteractions 第 2 组）
import {createPanelDomain} from './compose/panel-factory.ts';
// chat 域装配（消息渲染与消息操作这组）
import {createChatDomain} from './compose/chat-factory.ts';
// session 域装配（会话列表 / 前台切换 / 回退 / 输入框草稿 / 历史查询）
import {createSessionDomain} from './compose/session-factory.ts';
// settings 域装配（设置对话框 / 管理对话框 / 定时任务 / 计时器 / 模型选择器）
import {createSettingsDomain} from './compose/settings-factory.ts';
// settings 域的四个菜单 / 浮层构造器（权限菜单 / 更多菜单 / 用量明细 / 模型列表多选，B10）
import {createAISettingsControls} from './settings/ai-settings-controls.ts';
// tools 域装配（工具卡 / 工作区 / 执行注册表 / MCP / 外部工具 / Git UI）
import {
    createMcpModule, createWorktreeModule, createMcpSettingsModule, createExternalToolModule,
    createGitUiModule, createToolsDomain, createToolCardsModule,
} from './compose/tools-factory.ts';
// tools 域函数体工厂（读授权链 / MCP 配置动作 / 长尾实现，B16 拆出）
import {createToolsFunctionsDomain} from './compose/tools-functions-factory.ts';
// 新建会话命令（focus 抢占面板 / 后台新建两支路）
// session 域「动作类」装配（导出 / 诊断 / 自省 / 自检 / 查询 / 命令 / 编排会话）
import {createSessionActionsDomain} from './compose/session-actions-factory.ts';
import {createSessionCreateDomain} from './compose/session-create-factory.ts';
import {createTurnDomain} from './compose/turn-factory.ts';
// 编排快照 → 会话字段投影的纯计算（提交 3）
// 用户消息原地编辑的交互与保存流程（提交 5）
import {createAIMessageResubmit} from './chat/ai-message-resubmit.ts';



// 群成员只读工具的执行体（第二阶段切口）
import {createAIGroupMemberTools} from './group/ai-group-member-tools.ts';
// 写入执行协调（闸门链 → 审批 → 落盘）
import {createAIWriteExec} from './tools/ai-write-exec.ts';
import {createTurnReview} from './chat/ai-turn-review.ts';
// 删除执行协调（闸门链 → 审批 → 逐条删除）
import {createAIDeleteExec} from './tools/ai-delete-exec.ts';
// propose_patch 执行体（预检 → 保存 .patch → 审批 → 应用 → 熔断）；patchResultText 一并随模块导出
import {createAIPatchExec, patchResultText} from './tools/ai-patch-exec.ts';
// 面板 DOM 引用表（94 个节点，构造搬出后引用点一处未改）
import {createAIDomRefs, createAISettingsDomRefs} from './panel/ai-dom-refs.ts';
import {createAiSummaryPanel, type AISummaryPanelHandle} from './panel/ai-summary-panel.ts';
// 待审批登记簿（登记 / 裁定 / 取消的唯一所有者）+ 提问适配器（状态在窗口提问服务里，B21）
import {createAIUserQuestions, createApprovalWorkflow} from './approval/index.ts';
import {createAIPendingAsksView} from './chat/ai-pending-asks-view.ts';
import {createAsyncAnswerDelivery} from './chat/ai-ask-steer.ts';
// 消息区操作按钮（渲染 + 点击分发）：两者必须成对，故同模块

// 生图 / 视频工具的执行体（switch 与插桩顺序仍留在本文件）。
import {createAIGenTool} from './gen/ai-gen-tool.ts';

import {normalizeAppMessage} from './security/ai-app-message.ts';

import {createAIDeletePath} from './tools/ai-delete-path.ts';

import {createCountupStopSuppressor} from './tools/bundles/timer-bundle.ts';

import {createSessionLease} from './session/ai-session-lease.ts';
import {createSessionRegistry} from './session/ai-session-registry.ts';
import {createBrowserHost} from './tools/ai-browser-host.ts';

import {
    configForProfileRequest,
    catalogHitForRequest,
    effectiveContextWindow,
    findModelEntry,
    formatTokenAmount,
    modelEntryOf,
    modelRefLabel,
    modelVideoInputEnabled,
    newOpencodeSessionId,
    normalizeCtxLimit,
    reasoningLevelInfo,
    resolveModelRef,
    resolveModelRefTarget,
    matchSubAgentModelChoice,
    subAgentModelChoicesFrom,
    withOpencodeSessionHeader,
} from './core/ai-config-model.ts';
import {helperModelRefFor} from '../core/ai-settings/helper-models.ts';
import {createAIGenJobs} from './gen/ai-gen-jobs.ts';
// 账号分组轮换（rotation 方案）：解析与切换逻辑在 config/ai-group-host.ts，本文件只留端口薄转发
import {createAIAccountGroupHost} from './config/ai-group-host.ts';
import {fallbackEntryOf} from './config/ai-account-groups.ts';
// 智能体（群聊成员）归一化：agents[] 存 ai-config.json，群聊域读它组上下文

import {createAIGroupBridge} from './group/ai-group-bridge.ts';

// 会话落盘 / 审批 / 清单的归一层（P2 从本文件搬出，纯函数）

// 指标 / 计时 / 计数（P2 从本文件搬出，纯函数）
import {
    sessionImageBytes,
    timerMarksText,
    groupTurns,
    turnUsageChip,
    lastAssistantIndex,
    paintRetryNote,
    tickRetryNote,
    toolHalted,
} from './panel/pure-metrics.ts';
import {
    AI_ARCHIVE_LIMIT,
    AI_FAILURE_NOTICE_COOLDOWN_MS,
    AI_CHANGES_LIMIT,
    AI_SCOPES,
    AI_DEFAULT_SYSTEM_PROMPT,
    aiNowId,
    aiTextOf,
    aiImageSrc,
    aiFindAttachedImageByRef,
    aiScopeOf as currentScopeOf,
} from './core/ai-constants.ts';
import {recordWrite} from './security/ai-write-guard.ts';
import {createAIToolDefs, AI_TOOL_CATALOG, AI_TOOL_DEFS} from './tools/ai-tool-defs.ts';
import {formatToolArgumentMessage, prepareToolCall} from './tools/ai-tool-contract.ts';
import {createAISystemContext} from './core/ai-system-context.ts';
import {createAICognition} from './settings/ai-cognition.ts';
import {normalizeWorktreeState, worktreeRelPath, worktreeModelPrefix, mainRootWriteVerdict} from './tools/ai-worktree.ts';
import {isolationPathOf} from './tools/ai-worktree-paths.ts';
import {subWriteVerdict} from './agent/agent-capabilities.ts';

import {createScrollGesture, createShrinkBurst} from './chat/ai-scroll-follow.ts';

import {createAIUsageUI, turnUsageTotal} from './usage/ai-usage-ui.ts';
import {healUsageAuthErrors as healUsageAuthErrorsInQuota} from './usage/ai-usage-quota.ts';
import {commandCwdHint, missingFileHint} from './tools/ai-path-hints.ts';
import {createStreamEventHandlers} from './chat/ai-stream-event-handlers.ts';
import {queuedCompactOf} from './session/ai-session-insight.ts';

import {createAISlash} from './chat/ai-slash.ts';
import {getHiddenKeys, visibleSessions} from './session/hidden-workspaces.ts';
import {createAISettingsLifecycle, readStoredAIConfig} from './config/ai-settings-lifecycle.ts';
import {createAISettingsDisplay} from './settings/ai-settings-display.ts';
import {createAIInputStack} from './chat/ai-input-stack.ts';
import {createAIInputBindings} from './chat/ai-input-bindings.ts';
import {createAIInputTakeover} from './chat/ai-input-takeover.ts';
import {renderAttachmentChips} from './chat/ai-composer.ts';
import {snapshotFromAttachments} from './chat/ai-inline-edit.ts';
import {inlineEditOf, setInlineEdit} from './chat/ai-inline-edit-state.ts';


import {createAIInterruptBanner, AI_INTERRUPT_RESUME_PROMPT} from './chat/ai-interrupt-banner.ts';
import {createAISideChatBridge} from './chat/ai-sidechat-bridge.ts';
import {createAIComposerExpandDomain} from './compose/composer-expand-factory.ts';

import {markLifecycleStarted} from './session/ai-lifecycle-started.ts';
import {createAIToolCardText} from './tools/ai-tool-card-text.ts';
import {
    PLAN_DIR_REL,
    planFileBody,
    planFileRelPath,
    planAwaitingUserReply,
} from './core/ai-plan-file.ts';
import {estimateApiMessagesContext} from './chat/ai-token-estimate.ts';
import {planApprovalKey} from './chat/ai-plan-approval.ts';
// 子代理 / 信箱的装配在 compose/agent-factory.ts；这里只留仍被主文件直接使用的纯函数。
import {subSandboxPolicy, resolveSubAgentRounds, agentViewRuntimeText} from './agent/ai-subagents.ts';
import {buildTerminalExitNotice} from './agent/ai-agent-notices.ts';
import {createAgentDomain} from './compose/agent-factory.ts';
import {workSideAllowed} from './session/side-work.ts';
import {createAISidechat,createSideDraftBook} from './chat/ai-sidechat.ts';
import {forkMessages, forkSettings} from './session/ai-session-fork.ts';
import {createAISessionSend} from './session/ai-session-send.ts';
import {createAIPlanCleanup} from './session/ai-plan-cleanup.ts';
import {createAICompactPolicy} from './session/ai-compact-policy.ts';
import {mcpNotesBlock} from './tools/ai-mcp.ts';
import {createAIDesktopControl, DESKTOP_MCP_SERVER, DESKTOP_AVAILABILITY, desktopAvailability, desktopAvailabilityMessage} from './tools/ai-desktop-control.ts'; // summary 随动作半迁走（B39）
import {createDesktopEmergencyNotifier} from './tools/ai-desktop-emergency.ts';
// 这四个 MCP 辅助函数由 toolsDomain 提供（compose/tools-factory.ts），主文件不再直接使用。

import {
    resolveAssistantName,
} from './core/ai-persona.ts';

/**
 * catch 变量的可读文案。strict 下 catch 绑定是 `unknown`（useUnknownInCatchVariables），
 * 这里做一次收窄，替代过去 `(e && e.message) || e` 的裸读——后者在 unknown 下无法编译，
 * 而写成 `catch (e: any)` 又会失去 strict 对异常流的保护。
 */
function errText(e: unknown): string {
    if (e instanceof Error) return e.message || String(e);
    if (typeof e === 'string') return e;
    if (e && typeof (e as {message?: unknown}).message === 'string') return (e as {message: string}).message;
    return String(e);
}

/**
 * 宿主注入的面板装配依赖（`main.ts` 的 deps）。键多且形态各异（DOM 节点 / 回调 / getter），
 * 只给高频且形状稳定的少数键精确类型，其余保持宽契约 + 索引签名兜底：宿主侧 deps 本身也是
 * any 契约，逐键精确化属独立工程（见 docs/unfinished-plans/frontend-ts-migration.md 遗留项）。
 * 有名字之后至少能拿到 IDE 提示，且签名不再对调用方完全失明。
 */
export interface AIPanelOptions {
    /** 宿主/测试内存试点，不持久化，默认沿用旧路径。 */
    contextAssemblyV3?: boolean;
    panel: HTMLElement;
    dockParent?: HTMLElement | null;
    overlayParent?: HTMLElement | null;
    activityButton?: HTMLElement | null;
    toolbarButton?: HTMLElement | null;
    [key: string]: any;
}

export function createAIPanel(options: AIPanelOptions) {
    const opts = options || {};
    const panel = opts.panel;
    if (!panel) throw new Error('AI 面板节点不存在');
    // 插件钩子总线（S6 插桩点）：main.js 以 getter 注入，延迟求值——插件容器 / 总线在
    // loadPlugins 后才初始化，创建期直接取会是 null。未注入时三个插桩点静默降级。
    const hookBusOf = () => {
        try { return (typeof opts.hookBus === 'function' ? opts.hookBus() : opts.hookBus) || null; }
        catch { return null; }
    };
    const dockParent = opts.dockParent;
    const overlayParent = opts.overlayParent;
    const backend = opts.backend || {};
    // 编排适配器（宿主注入）：工具表裁剪、执行分支、写闸与票据都由它统一处理。
    // 面板不认识 App/会话列表之外的编排内部结构，这保证 ai/ 不反向依赖 orchestration/ 域实现。
    const orchestration = opts.orchestration || null;
    const settings = opts.settings || {};
    // 工作区破坏防护控制器（main.js 创建传入，见 ai-wipeguard.ts）：写前备份 / 指纹兜底 /
    // 熔断判定。备份与检测都尽力而为，任何失败只进调试日志，不阻断工具执行。
    const wipeguardRef = () => opts.wipeguard || null;
    // AI 活跃度（critical 是否停会话用）：在途工具数 + 最近活动时间戳
    let wipeguardBusyTools = 0;
    let wipeguardLastToolAt = 0;
    const saveSettings = typeof opts.saveSettings === 'function' ? opts.saveSettings : () => {};
    // 模型配置表（内置快照 + 远端缓存）：同步、过期判断、合并全在 model-catalog.js，
    // 这里只持有实例，设置页与模型编辑器都经 ctx 拿它。
    const modelCatalog = createModelCatalogStore({
        backend,
        getSettings: () => settings,
        now: () => Date.now(),
    });
    // 模型目录查询面（v2 开关 + resolver / v1 match）：configForProfile 与 composer chip / 切换留痕共用同一份，
    // 保证设置页、模型选择器、留痕与请求投影读同一解析结果（docs/unfinished-plans/model-catalog-v2.md §2.2）。
    const catalogLookupSource = {
        v2Enabled: () => modelCatalog.v2Enabled(),
        resolveV2: (query: {modelId: string; platform: string; protocol: string}) => modelCatalog.resolve(query),
        matchV1: (modelId: string) => modelCatalog.match(modelId),
    };
    const flash = typeof opts.flash === 'function' ? opts.flash : () => {};
    // 诊断日志（宿主 main.js 注入的 logFrontend）：busy 退回队列这类「预期内的等待」只留痕不打扰用户。**不要**在本模块裸用
    // logFrontend——它不在这个作用域里（裸用会让面板构造阶段抛 ReferenceError）；未注入时退化到 console。
    const logFrontend = typeof opts.logFrontend === 'function'
        ? opts.logFrontend
        : (level: any, message: any) => console.debug('[ai][' + level + '] ' + message);
    // 失败 / 后台事件统一通知（main.js 注入的 failureNotifier）：消息中心 + toast + 节流。
    // 与 notifyDesktop（AI 任务失败 / 提问 / 审批，带会话可见性策略）平行：后者是「对话级需要回来处理」，
    // 这里是「静默失败 / 后台事件」，清单见调用点。
    const notifyFailure = typeof opts.notifyFailure === 'function' ? opts.notifyFailure : () => {};
    const copyText = typeof opts.copyText === 'function' ? opts.copyText : async () => {};
    const renderMarkdown = typeof opts.renderMarkdown === 'function'
        ? opts.renderMarkdown
        : (text: any) => '<pre>' + String(text || '').replace(/[&<>]/g, (c) => (({'&': '&amp;', '<': '&lt;', '>': '&gt;'} as Record<string, string>)[c])) + '</pre>';
    // mermaid 渲染（main.js 由 writing-ui 提供）：AI 回复里的 ```mermaid 占位渲染成图，
    // 为空时占位保持原样（退化成不可见图块，与功能验证报告 §1.3.3 一致的兜底）
    const renderMermaidBlocks = typeof opts.renderMermaidBlocks === 'function' ? opts.renderMermaidBlocks : null;
    const askConfirm = typeof opts.confirm === 'function'
        ? opts.confirm
        : (message: any, action: any) => { if (window.confirm(message)) action(); };
    const showNameDialog = typeof opts.nameDialog === 'function' ? opts.nameDialog : null;
    const openSettings = typeof opts.openSettings === 'function' ? opts.openSettings : () => {};
    // 行式下拉增强器（settings/settings-select.js）：设置页里的原生 select 会被扫描增强，
    // 但设置页弹窗（生图条目编辑器等）不在 .settings-pane 里，得由弹窗自己逐个调。
    const enhanceSelect = typeof opts.enhanceSelect === 'function' ? opts.enhanceSelect : null;
    const setDragCursor = typeof opts.setDragCursor === 'function' ? opts.setDragCursor : () => {};
    const commandOutput = typeof opts.commandOutput === 'function' ? opts.commandOutput : null;
    const onLayout = typeof opts.onLayout === 'function' ? opts.onLayout : () => {};
    // 面板状态（开合 / 显示方式 / 消息流）变化的宿主通知：结构面板据此决定 「文件结构 / 会话结构」的可见性与内容
    const onPanelStateChange = typeof opts.onPanelStateChange === 'function' ? opts.onPanelStateChange : null;
    // 活动栏「AI 会话」图标状态点的宿主回调：会话列表域算好后推送，宿主据此切换点的颜色
    const onSessionBadgeChange = typeof opts.onSessionBadgeChange === 'function' ? opts.onSessionBadgeChange : () => {};
    // 会话回合开始 / 结束的宿主通知（attachStream / detachStream 处触发，零延迟），宿主据此做布局让位
    // （编辑区自动收起）。isCurrent 表示这个回合是否属于用户正在查看的会话——后台会话在跑不该改变
    // 当前布局，由宿主自行决定是否理会。只挂真正的会话回合：上下文压缩（oneShot）是后台动作，不改变布局。
    const onTurnStateChange = typeof opts.onTurnStateChange === 'function'
        ? (turnRunning: boolean, sid: string, isCurrent: boolean) => { advisorPicker?.render(); return opts.onTurnStateChange?.(turnRunning, sid, isCurrent); }
        : (turnRunning: boolean, sid: string, isCurrent: boolean) => { advisorPicker?.render(); };
    const getWorkspaceContext = typeof opts.getWorkspaceContext === 'function' ? opts.getWorkspaceContext : () => ({workspaceFolder: '', activeFile: null, openFiles: []});
    const getGitRepo = typeof opts.getGitRepo === 'function' ? opts.getGitRepo : () => null;
    const openWorkspaceFolder = typeof opts.openWorkspaceFolder === 'function' ? opts.openWorkspaceFolder : null;
    // 工作区管理菜单的宿主能力（main.js 注入）：分组头「⋯」菜单的「资源管理器显示 /
    // 复制路径 / 新窗口打开 / 打开文件夹 / 最近打开 / 关闭工作区」等动作都转发给它。
    const workspaceMenu = typeof opts.workspaceMenu === 'object' && opts.workspaceMenu ? opts.workspaceMenu : {};
    const getScopeRoot = typeof opts.getScopeRoot === 'function' ? opts.getScopeRoot : () => '';
    const dataRootWarmInFlight = new Map<string, Promise<string>>(); // pruneStartup 会同步取会话根并触发预热
    const getSelection = typeof opts.getSelection === 'function' ? opts.getSelection : () => null;
    const pickFiles = typeof opts.pickFiles === 'function' ? opts.pickFiles : null;
    const showContextMenu = typeof opts.showContextMenu === 'function' ? opts.showContextMenu : null;
    const openPath = typeof opts.openPath === 'function' ? opts.openPath : () => {};
    // 打开文件并跳行（main.js 的 openTargets）：read_file 卡路径超链接用
    const openTargets = typeof opts.openTargets === 'function' ? opts.openTargets : null;
    // 虚拟只读文档（main.js 提供）：汇总卡「审阅」用它打开拼接后的 diff
    const openVirtualDoc = typeof opts.openVirtualDoc === 'function' ? opts.openVirtualDoc : null;
    const isFileDirty = typeof opts.isFileDirty === 'function' ? opts.isFileDirty : () => false;
    const onFileChanged = typeof opts.onFileChanged === 'function' ? opts.onFileChanged : () => {};
    const runHostAppAction = typeof opts.runAppAction === 'function' ? opts.runAppAction : null;
    // AI 会话开始预指令（main.js 注入 shell/lifecycle-hooks.js 控制器）：空会话首轮流起轮前
    // await 执行工作区的 ai-session-start 条目；宿主未注入时跳过（mock / 旧宿主安全）
    const lifecycleAIStart = typeof opts.lifecycleAIStart === 'function' ? opts.lifecycleAIStart : null;
    // 10 事件通用钩子（main.js 透传 shell/lifecycle-hooks.ts 控制器）：app-start 全局；blocking=true 的 await 跑完才继续，
    // 其余 fire-and-forget；失败不阻断宿主流程（控制器已兜错，这里双保险）；ws 用会话归属，后台会话也命中自己工作区。
    const lifecycleEvent = typeof opts.lifecycleEvent === 'function' ? opts.lifecycleEvent : null;
    const runLifecycle = (event: any, opts2: any) => {
        if (!lifecycleEvent) return Promise.resolve({ran: 0});
        const o = opts2 || {};
        // 多工作区：前两者都空时不再回落窗口根——windowWorkspacePath 会退化成活动文件目录，
        // 让 lifecycle 钩子跑到别的仓库去匹配配置。无根就不跑（下面 ws 为空直接返回）。
        const ws = o.ws || (o.session && o.session.workspace)
            || (isMultiWorkspace() ? '' : windowWorkspacePath()) || '';
        if (!ws) return Promise.resolve({ran: 0});
        const job = Promise.resolve(lifecycleEvent(event, o.tool || '', ws))
            .catch(() => { /* 尽力而为路径：钩子失败不阻断宿主流程（控制器已兜错，这里双保险） */ });
        const blocking = o.blocking === true || (o.blocking == null && isBlockingEvent(event));
        return blocking ? job : Promise.resolve({ran: 0, deferred: true});
    };
    // 回填模块级审批钩子（PermissionRequest 在 requestApproval / requestActionApproval 里触发）
    setPermissionLifecycleHook((tool: any, session: any) => runLifecycle('permission-request', {tool, session, blocking: true}));
    // 后台终端在内容区的标签页打开器（main.js 提供，docs/unfinished-plans/ai-head-agents-terminal.md）
    const openTermTab = typeof opts.openTermTab === 'function' ? opts.openTermTab : null;
    // AI 终端桥（terminal 工具）：main.js 以 getter 注入（延迟求值，避免 terminal-ui 工厂的 TDZ）。
    // 取不到时 terminal 工具直接报「当前版本不支持」，不抛异常拖垮对话。
    const terminalHostOf = () => {
        try {
            const host = opts.terminalHost;
            return host && typeof host === 'object' ? host : null;
        } catch {
            return null;
        }
    };
    // 子代理详情视图的宿主出口（main.js 的 openAgentTab）：在内容区标签页打开，不遮挡面板
    const openAgentTab = typeof opts.openAgentTab === 'function' ? opts.openAgentTab : null;
    // 智能体团队详情（主代理 + 子代理树）的内容区标签页出口
    const openAgentTeamTab = typeof opts.openAgentTeamTab === 'function' ? opts.openAgentTeamTab : null;
    // ```model 围栏卡片的「预览」出口（main.js 的 openModelPreviewTab）：内容区开只读 3D 视图
    const openModelPreview = typeof opts.openModelPreview === 'function' ? opts.openModelPreview : null;
    // 面板继续显示主对话——这是「支线不切走」的实现基础
    const openSideChatTab = typeof opts.openSideChatTab === 'function' ? opts.openSideChatTab : null;
    // 输入区展开编辑的宿主出口（main.js 的 openComposerExpandTab）：长文在大标签页里写，与输入区同步
    const openComposerExpandTab = typeof opts.openComposerExpandTab === 'function' ? opts.openComposerExpandTab : null;
    // 「自动化」按钮的宿主出口（main.js 的 openAppPageTab）：定时任务应用页面标签页
    const openAppPageTab = typeof opts.openAppPageTab === 'function' ? opts.openAppPageTab : null;
    // 编排看板的专用标签页出口（会话列表父行「打开编排」用）；浮窗没有内容区，不提供。
    const openOrchestrationTab = typeof opts.openOrchestrationTab === 'function' && !window.__aiFloatWindow
        ? opts.openOrchestrationTab : null;
    // 打开定时任务管理的统一入口（侧栏「自动化」按钮 / /schedule 命令 / 胶囊与对话框的「全部管理」共用）：
    // 虚拟标签页改造后直接开定时任务应用页面；悬浮窗没有内容区、或宿主出口未注入时降级回对话框。
    // 调用都发生在初始化之后（事件回调里），此时 scheduleMod 已就位。
    const openSchedulesPage = () => {
        if (openAppPageTab && !window.__aiFloatWindow) openAppPageTab('schedules');
        else if (scheduleMod) scheduleMod.openAutomationDialog();
    };
    // 群聊视图宿主（G6 面板化）：main.js 注入，把 ai-group-view 挂进 #ai-group-host；
    // groupHub 提供群列表 / 打开 / 新建（更多菜单与群聊视图内的切换弹层共用）
    const mountGroupChatView = typeof opts.mountGroupChatView === 'function' ? opts.mountGroupChatView : null;
    const groupHub = (opts.groupHub && typeof opts.groupHub === 'object') ? opts.groupHub : null;
    // 内容视图变化通知（main.js 转给侧栏，高亮当前打开的群）
    const onViewChange = typeof opts.onViewChange === 'function' ? opts.onViewChange : null;
    const browserHost = opts.browserHost || null;
    // AI 浏览器标签页首次创建时是否切前台的判定（main.ts 经 ai-panel-deps 注入：
    // 内容区为空 + AI 面板正开着发起工具的会话）。缺失时一律后台创建。
    const browserAutoShow = opts.browserAutoShow && typeof opts.browserAutoShow === 'object' ? opts.browserAutoShow : null;
    // 终端胶囊「AI 浏览器」行：查看 / 关闭。mode=background 的实例没有 doc，
    // 通用 activate_tab / close_browser_tab 找不到它，必须由宿主适配（main.ts）。
    const showBrowserTab = typeof opts.showBrowserTab === 'function' ? opts.showBrowserTab : null;
    const closeBrowserTab = typeof opts.closeBrowserTab === 'function' ? opts.closeBrowserTab : null;
    // 可视化卡片里的外链交给系统浏览器（main.js 注入，走 BrowserOpenURL）
    const openExternal = typeof opts.openExternal === 'function'
        ? opts.openExternal
        : (url: any) => { try { window.open(url, '_blank', 'noopener'); } catch {} };
    // 回答正文里的 http(s) 链接走内置浏览器标签页（main.js 注入 openBrowserTab）。
    // 未注入时（mock / 旧宿主）降级回 openExternal，不让链接变成死链。
    const openBrowserTab = typeof opts.openBrowserTab === 'function' ? opts.openBrowserTab : null;
    const hostAppActions = typeof opts.hostAppActions === 'function' ? opts.hostAppActions : null;
    const isMock = !!opts.isMock;
    const floatWindow = !!opts.floatWindow;
    const mockEmpty = !!opts.mockEmpty;
    const activityButton = opts.activityButton || null;
    const toolbarButton = opts.toolbarButton || null;
    // 操作留痕服务（main.js 传入）：AI 审批/工具/会话动作落盘（activity-log.js）。
    const activity = opts.activity && typeof opts.activity.log === 'function' ? opts.activity : null;
    // 插件命令分类器列表（main.js 传入，plugins.js 域不反向 import）
    const getPluginCommandClassifiers = typeof opts.getPluginCommandClassifiers === 'function'
        ? opts.getPluginCommandClassifiers
        : () => [];
    // 插件加载错误（状态行区分「未安装」与「加载失败」）
    const getPluginLoadErrors = typeof opts.getPluginLoadErrors === 'function'
        ? opts.getPluginLoadErrors
        : () => [];
    // 重新扫描插件源并重放注册（设置页「刷新」按钮用）
    const refreshPlugins = typeof opts.refreshPlugins === 'function' ? opts.refreshPlugins : null;

    function logActivity(action: any, target: any, detail: any, extra = {}) {
        if (!activity) return;
        try {
            activity.log(action, target, detail, {actor: 'ai', source: 'ai', ...extra});
        } catch {}
    }

    // 支线对话的标签页出口（createAISidechat 构造时才赋值）与会话切换订阅。
    // 两者都提前声明：switchSession 在初始化路径里也可能被调用，用 const 放在后面会踩 TDZ。
    const sideDrafts = createSideDraftBook();
    let sideChatTabOutlet: any = null;
    // 展开编辑标签页出口（构造时才赋值，浮窗置 null）；提前声明避开初始化路径的 TDZ
    let openComposerExpandTabOutlet: any = null;
    // 选择与订阅只有一个 owner；读配置、建议控制器均惰性取值，支持配置重载。
    const selection = createAISessionSelection({
        config: () => config,
        key: () => activeSessionKey(getWorkspaceContext()),
        loaded: isSessionListLoaded,
        suggestion: () => nextSuggestion,
        refreshSide: (id) => notifySideChatHosts(id),
        recordAdoption: (id, from) => logActivity('ai.session', id, {op: 'adopt', from}, {actor: 'system', source: 'system'}),
        watch: {backend, useDisk: () => sessionUseDisk()},
    });
    const {activeSessionId, setActiveSessionId, commitSessionSelection, invalidatePendingSwitch, syncSessionWatch} = selection;

    // 面板 DOM 引用表（94 个节点）：构造在 panel/ai-dom-refs.ts，本处之外一处未改。
    // 键名与选择器集中在那份文件里，加/改节点的同时跑 test/ai/panel/ai-dom-refs.test.ts。
    const el = createAIDomRefs(panel);
    if (el.gitBtn) el.gitBtn.innerHTML = iconSvg('git', 14);

    // 头部 HUD 状态（声明在闭包顶部：renderSessionList 等早期调用点经 updateHeadHud 触达，避免 TDZ）
    // 子代理注册表（agentRegistry）与后台作业四张表都随 createAISubagents 迁走（ai/agent/ai-subagents.ts，
    // S5a），宿主经 subagentsMod.*Ref() 取活引用。
    let chipsPopKind = '';

    const sessionListEl = document.getElementById('ai-session-list');
    // 会话侧栏顶部操作区（标题栏的 [+] 已并入）： 主体 = 直接在**当前根**新建；
    // 内部 ⌄ = 选工作区新建（最近工作区 / 打开文件夹 / 会话沙盒）； 右侧「⋯」= 其它新建方式
    const sessionActionNewBtn = document.getElementById('ai-session-action-new');
    const sessionActionNewChev = document.getElementById('ai-session-action-chev');
    const sessionActionNewMoreBtn = document.getElementById('ai-session-action-more');
    const sessionActionAutoBtn = document.getElementById('ai-session-action-auto');
    const sessionActionSendBtn = document.getElementById('ai-session-action-send');
    // 会话过滤三件套（漏斗按钮 + 过滤行 + 输入框，事件接线在 ai-session-list 域内）
    const sessionFilterBtn = document.getElementById('ai-session-filter-btn');
    const sessionFilterRow = document.getElementById('ai-session-filter-row');
    const sessionFilterInput = document.getElementById('ai-session-filter');
    const sessionMoreBtn = document.getElementById('ai-session-more');

    // 设置页节点表在 ai/panel/ai-dom-refs.ts：键名与选择器见该文件（查询范围仍是 document）。
    const opt = createAISettingsDomRefs();

    // 计时器 / 定时任务 / 会话信箱弹层（kind=timers / schedules / mailbox）由各自域提供内容，
    // 这里只做转发。从 createAISubagents 的内联箭头提为模块级函数，供 aiUiPort 复用。
    let summaryPanel: AISummaryPanelHandle | null = null;
    const renderChipsPopExtra = (kind: any, host: any, opts?: {showTitle?: boolean; onNavigate?: () => void}) => {
        if (kind === 'timers') { timerMod.renderPop(host, opts); return true; }
        if (kind === 'schedules') { scheduleMod.renderSchedulePop(host, opts); return true; }
        if (kind === 'mailbox') { renderMailboxPopInto(host); return true; }
        if (kind === 'pending') { pendingAsksView.renderPop(host, opts); return true; }
        return false;
    };

    // ── 宿主界面重绘出口（D 类依赖倒置）──────────────────────
    // 20 个 AI 模块原本各收 1–9 个渲染回调（共 54 个键），去重后只有 21 个不同动作，
    // 且高度重复（renderMessages 出现在 6 个模块、renderSessionList 6 个、renderMarkdown 4 个）。
    // 现收成一个共享端口 core/ai-ui-port.ts 的 AIUiPort，各模块 Deps 只留 `ui: AIUiPort`，
    // 这里构造**一个**实例复用给所有模块；新增重绘点只改 port 定义这一处。
    // 全部用箭头延迟求值：下面这些函数多数是函数声明（提升），少部分是后置的 const，
    // 拍快照会在构造期拿到 undefined。
    const aiUiPort = {
        hasBlockingOverlay: options.hasBlockingOverlay,
        renderMessages: (...args: Parameters<typeof renderMessages>) => renderMessages(...args),
        renderMarkdown: (...args: Parameters<typeof renderMarkdown>) => renderMarkdown(...args),
        renderMermaidBlocks: (...args: Parameters<typeof renderMermaidBlocks>) => renderMermaidBlocks(...args),
        renderDiffInto: (...args: Parameters<typeof renderDiffInto>) => renderDiffInto(...args),
        renderMessage: (...args: Parameters<typeof renderMessage>) => renderMessage(...args),
        renderSessionList: (...args: Parameters<typeof renderSessionList>) => renderSessionList(...args),
        // 注：这里的 renderWindows 实为「消息渲染窗口状态表」(Map，见下方声明)，不是函数；
        // 该端口键目前无消费方（ui.renderWindows 全仓库零调用），保留原接线形态以免改动行为。
        // 也正因为它不是函数，无法走 `Parameters<typeof renderWindows>`（会解析成 never），
        // 这一处是文件里唯一「知情保留」的 as any —— 真要收敛得先决定该端口键去留。
        renderWindows: (...args: any[]) => (renderWindows as any)(...args),
        updateHeadHud: (...args: Parameters<typeof updateHeadHud>) => updateHeadHud(...args),
        renderChipsPopExtra: (...args: Parameters<typeof renderChipsPopExtra>) => renderChipsPopExtra(...args),
        onSummaryInvalidate: (kind: string) => { summaryPanel?.invalidate(kind); },
        openSummarySection: (kind: string) => summaryPanel ? summaryPanel.openFromExternal(kind) : false,
        renderMessageQueue: (...args: Parameters<typeof renderMessageQueue>) => renderMessageQueue(...args),
        updateSendState: (...args: Parameters<typeof updateSendState>) => updateSendState(...args),
        updateComposerState: (...args: Parameters<typeof updateComposerState>) => updateComposerState(...args),
        updateComposerTakeover: (...args: Parameters<typeof updateComposerTakeover>) => updateComposerTakeover(...args),
        updateSlash: (...args: Parameters<typeof updateSlash>) => updateSlash(...args),
        updateContextCount: (...args: Parameters<typeof updateContextCount>) => updateContextCount(...args),
        renderModelChip: (...args: Parameters<typeof renderModelChip>) => renderModelChip(...args),
        renderProfileSelect: (...args: Parameters<typeof renderProfileSelect>) => renderProfileSelect(...args),
        renderCtxPopover: (...args: Parameters<typeof renderCtxPopover>) => renderCtxPopover(...args),
        refreshToolWrap: (...args: Parameters<typeof refreshToolWrap>) => refreshToolWrap(...args),
        refreshPlugins: (...args: Parameters<typeof refreshPlugins>) => refreshPlugins(...args),
        renderPendingApprovalPlaceholder: (...args: Parameters<typeof renderPendingApprovalPlaceholder>) => renderPendingApprovalPlaceholder(...args),
        renderPatchApprovalBody: (...args: Parameters<typeof renderPatchApprovalBody>) => renderPatchApprovalBody(...args),
        renderThinkBody: (...args: Parameters<typeof renderThinkBody>) => renderThinkBody(...args),
        updateCtxBanner: (...args: Parameters<typeof updateCtxBanner>) => updateCtxBanner(...args),
    };

    // 首次启动创建占位会话时，createSessionData() 会读取 desktopMod 的可用性。
    // 工具定义表与权限档工具清单（阶段 3 拆出：ai-tool-defs.js）
    // MCP 客户端前端逻辑层（ai-mcp.js）：registry 只被 Go 的整代快照替换（§5.4）
    const mcpMod = createMcpModule({backend, flash});
    // 桌面控制标签页（内容区）的正文视图：下方 permissionActions 建好后赋值，onControlChange 只读它。
    let desktopOpsView: ReturnType<typeof createAIDesktopOpsView> | null = null;
    // 桌面控制（Computer Use）闸门（ai-desktop-control.js）：会话级启用（session.desktopEnabled）+ 控制模式
    // （windows_control_mode 声明）——授权按会话独立，控制模式只存内存（重启即清空）。
    const desktopMod = createAIDesktopControl({
        mcpToolDefs: () => mcpMod.mcpToolDefs(),
        // 进入 / 退出控制模式后重绘跑马灯与标题胶囊（两个都是「本会话正在控制电脑」的提示）
        onControlChange: () => {
            syncDesktopControlUI();
            updateScopeUI();
            // 标签页开着时立刻把新段 / 「控制中」徽标画出来（不等 1s 指纹轮询）
            if (desktopOpsView) desktopOpsView.syncAll();
        },
    });

    let config: ReturnType<typeof loadAIConfig> & {pluginTools?: import('../plugin/registries/plugin-tools.ts').PluginToolAuth} = loadAIConfig();

    // 会话列表的唯一写入口（方案 docs/finished-plans/ai-panel-session-registry.md）。
    // get 传箭头函数而不是 sessions 本身：注册表要与宿主共享同一个 let，不能拍快照。
    const sessionRegistry = createSessionRegistry({
        get: () => sessionList(),
        set: (next: any) => { replaceSessionList(next); },
    });

    // 个性化展示名：GUI 与注入共用同一解析（自定义名 > en > zh/auto）。
    // 历史消息气泡保留渲染时的名字，不随改名重绘；空态 / 状态条 / 会话列表等即时更新。
    function assistantName() {
        return resolveAssistantName(config.persona, config.outputLanguage).name;
    }

    // 状态条与欢迎语里写死的是品牌名：改名时统一替换，默认名（甜澄）时逐字不变。
    function personaText(text: any) {
        return String(text).replace(/甜澄/g, assistantName());
    }
    // 会话级「正在生成」注册表：每个会话各自一条流，切换会话不共享状态。后端 AISendChat 按 session.id#round
    // 独立取消，天然支持多会话并发生成。stream 只作为「当前查看会话的流」的镜像（由 syncStreamView 维护），
    // 渲染与 composer 相关的读取点直接用它；跨会话判断一律走 streams。
    const turnRuntime = createAITurnRuntime({
        current: () => currentSession(),
        clearUnread: (sess) => clearSessionUnread(sess),
        syncView: () => syncStreamView(),
        onTurnState: (turnRunning, sid, isCurrent) => onTurnStateChange && onTurnStateChange(turnRunning, sid, isCurrent),
        inner: (...a) => turnStart.startSessionTurnInner(...a),
        flushNotices: (id) => flushAgentNotices(id),
    });
    const {streams, startingTurns} = turnRuntime;
    let stream: any = null;
    // 压缩任务（oneShot）的独占槽在 ai/session/ai-compact-run.ts；「准备中」的按会话闸在 ai-compact-flow.ts
    // （租约获取是异步的，oneShot 还没挂上时用那个标志挡住同一会话重复发起），按 sessionId 隔离，
    // 避免多工作区下 A 压缩准备时误阻塞 B。重读期间禁止起新轮/压缩，避免覆盖刚 push 的消息。
    // 会话「忙不忙」的唯一口径是 createSessionBusyProbe；compactStarting 默认不判，只有起轮内核与同源守卫显式传 {includeCompactStarting: true}。
    const isSessionBusy = createSessionBusyProbe({
        streamOf,
        compactOf,
        compactStartingOf: (sessionId: any) => compactStartingOf(sessionId),
    });
    // 标题任务跨会话并行（消息发出后、首轮回复完成前就并行发起；同会话在途不重复，排队会话结束后补）。
    // 状态与四个方法由 session/ai-auto-title.ts 持有，宿主只剩 maybeAutoTitle 与 handleStreamEvent 两个入口。
    let mode = floatWindow ? 'dock' : normalizeFloatMode(settings.aiFloatMode);
    let floatCollapsed = false;
    let floatSizeBeforeCollapse: any = null;
    // 贴底意图在 ai/chat/ai-scroll-runtime.ts（S4a）。
    // 用户手势窗口：只有滚轮 / 触摸 / 滚动条拖拽 / 键盘翻页期间的变化才算「用户接管滚动」。任务清单 / 审批卡出现后
    // 消息区靠 padding-bottom 让位、底部 overlay 收起会把 scrollTop 钳小，这些布局变化会改 scrollTop 与距底距离，
    // 但都不是用户的意图（判定收在 ai-scroll-follow.js，切底 / 补底的口径见那里）。
    const scrollGesture = createScrollGesture();
    // 兜底：没有手势事件时凭「连续多次 scrollTop 减小」认出真实拖动（见 ai-scroll-follow.js）
    const shrinkBurst = createShrinkBurst();
    const thinkFoldState = new Map();
    // 消息懒加载：每会话记录当前渲染窗口起点；首屏至少覆盖约 1M tokens 上下文，上滑触顶再往前补。
    const renderWindows = new Map();
    // 已压缩会话顶部的摘要卡：展开态随
    // chat/ai-transcript-blocks.ts 自持（提交 6），清空会话时经 forgetArchivedFlow 抹掉。
    let loadingEarlier = false;
    let pendingEdit: any = null;
    let attachSeq = 0;
    // 预测下一句（docs/finished-plans/ai-next-suggestion.md）：协调器在流式对话段构造，
    // 这里先占位是因为配置写入器（更早构造）保存时要通知它作废在途预测。
    let nextSuggestion: any = null;
    let appDirPromise: any = null;
    // 上下文占用估算依赖「真正会发给模型的系统提示词」：面板重开 / 切换会话 / 注入开关变化后必须异步重建，
    // 否则会沿用旧值（显示偏小或带着旧工作区上下文）；缓存本体在 state/ai-prompt-cache-service.ts，必需项。
    const promptSvc = opts.promptCacheService;
    if (!promptSvc) throw new Error('AI 提示词缓存服务未注入：main.ts 的 aiPromptCacheSvc 经 ai-panel-deps 的 promptCacheService 传入');
    // 对外契约：面板返回面、ai-session-insight、ai-manage-dialogs 的 deps 键名都是 promptTextOf。
    // 状态所有者已换成 promptSvc，这里留同名取值口——为改键名去动两个域模块不划算。
    const promptTextOf = (sessionId: any) => promptSvc.textOf(sessionId);
    let drag: any = null;
    let slashState = {open: false, index: 0, items: []};
    // 每次创建面板仅绑定一个审批域。宿主保留 Wails、权限执行和视图端口；以下依赖按调用时读取。
    const approvals = createApprovalWorkflow({
        effects: {
            config: () => config, saveConfig: () => cfgWriter.save(), persistSessions: () => persistSessions(),
            persistApprovalMutation: (session, message) => persistApprovalMutation(session, message),
            refreshToolWrap: (session, message) => refreshToolWrap(session, message),
            renderSessionList: () => renderSessionList(), updateComposerTakeover: (force) => updateComposerTakeover(force),
            renderApprovedSettings: () => renderApprovedSettings(), flash,
            clearSessionUnread: (session) => clearSessionUnread(session),
            addCommandApprovalRule: (session, rule) => addCommandApprovalRule(session, rule),
            aiAddUnique: (list, value) => aiAddUnique(list, value),
            addProjectRule: (kind, behavior, subject) => addProjectRule(kind, behavior, subject),
            onTurnWaiting: (session, waiting) => {
                if (orchestration && typeof orchestration.onTurnWaiting === 'function') orchestration.onTurnWaiting(session, waiting);
            },
            invalidateMessage: (session, message) => {
                if (sessionStore && sessionStore.invalidateMessage) sessionStore.invalidateMessage(session, message);
            },
            localClassifier: () => localClassifierMod,
        },
        audit: {
            logActivity, renderPermissionSettings: () => renderPermissionSettings(),
            setSessionUnread: (session, status) => setSessionUnread(session, status), notifyDesktop,
            appForeground: () => appReallyForeground(), isOpen, currentSession,
            schedule: (fn, ms) => setTimeout(fn, ms),
        },
        gate: {
            note: (id, text, ttlMs) => noteForSession(id, text, undefined, ttlMs), scopeRootOf: (session) => sessionScopeRoot(session),
            ensureProjectRules: (session) => ensureProjectRules(false, session),
            managedEnvVarNames: () => managedEnvVarNames(),
            matchCommandApproval: (session, cmd, cwd) => matchCommandApproval(session, cmd, cwd),
            classifyLocal: (cmd, ctx) => localClassifierMod.classifyAll(cmd, ctx),
            getSemanticReadiness: opts.getSemanticReadiness,
        },
        classifier: {
            sendChat: backend.AISendChat ? (id, cfg, messages) => backend.AISendChat(id, cfg, messages, [], 0) : null,
            stopChat: (id) => { if (backend.AIStop) backend.AIStop(id); },
            sessionModelRef: (session) => sessionModelRef(session),
            configForProfile: (account, entry) => configForProfile(account, entry),
            displayPath: aiDisplayPath, displayRootLabel: aiDisplayRootLabel,
            recordLocalDecision: (command, allow, meta) => localClassifierMod.recordDecision(command, allow, meta),
        },
        desktop: {
            enabled: (session) => desktopMod.enabledOn(session),
            unavailableReason: async () => {
                await Promise.resolve(mcpMod.refresh()).catch(() => {});
                const avail = await refreshDesktopAvailability();
                return avail.kind === DESKTOP_AVAILABILITY.READY ? null : desktopAvailabilityMessage(avail);
            },
            activate: (session) => permissionActions.setDesktopControlEnabled(session, true, {skipConfirm: true, announce: false}),
        },
        mailbox: {change: (enabled) => backend.BridgeSetEnabled(enabled), refresh: () => externalToolsCache.refreshAfterWrite()},
        sessionById: (id) => sessionById(id), isFileDirty,
    });
    const {registerPendingApproval, requestWorktreeApproval, requestApproval, requestOrchestrationApproval,
        decideApproval, cancelPendingApprovals, requestEnvCreation, decideEnvCreation, cancelPendingEnvCreations,
        markWaitingOnUser, logPermission} = approvals;
    const {requestActionApproval, runRequestDesktopControl, runRequestBridgeMailbox} = approvals.actions;
    const {setGitFlowToken, approveCommandForRun, requestCommandApproval, cancelClassifierJobs} = approvals.commands;
    // 提问状态（在途请求 / 计时器 / 草稿 / 终态）归窗口服务 state/ai-user-questions-service.ts（main.ts 注册、经
    // ai-panel-deps 注入）；本文件只留视图侧接线——接管卡按会话查、状态条判存在、停止回合、退出收尾、倒计时刷新。
    const askService = opts.userQuestions;
    if (!askService) throw new Error('提问服务未注入：main.ts 的 ai-user-questions 经 ai-panel-deps 传入');
    // 非阻塞提问的回答投递口：应用消息 · 会话信箱插队首（忙则在下一个轮边界注入，闲则立即起一轮；
    // 判活与四条分支见 chat/ai-ask-steer.ts）。deliverAgentNotice 在后面才定义，箭头里的引用到调用时才求值。
    const deliverAsyncAnswer = createAsyncAnswerDelivery({
        deliverNotice: (session: any, notice: any) => deliverAgentNotice(session, notice),
        streamOf: (sessionId: any) => streams.get(sessionId),
        compactOf: (sessionId: any) => !!compactOf(sessionId),
    });
    const askFacade = createAIUserQuestions({
        service: askService,
        getAskSettings: () => ({timeoutSec: config.askTimeout, timeoutAction: config.askTimeoutAction}),
        persistSessions: () => persistSessions(),
        refreshTool: (session: any, toolMessage: any) => refreshToolWrap(session, toolMessage),
        // 新请求出现：当前会话整区重渲，其余会话只刷那一条（与旧 runAskQuestion 末尾同一判据）。
        refreshOpen: (session: any, toolMessage: any) => {
            if (isOpen() && currentSession() === session) renderMessages(true);
            else refreshToolWrap(session, toolMessage);
        },
        updateComposerTakeover: (...args: Parameters<typeof updateComposerTakeover>) => updateComposerTakeover(...args),
        renderSessionList: () => renderSessionList(),
        notifyAsked: (session: any, toolMessage: any) => notifyAskRequested(session, toolMessage),
        stopStream: (stream: any) => stopGeneration(stream),
        updateCountdown: (entry) => updateAskCountdown(entry),
        deliverAsyncAnswer,
        // 支线标签页的宿主刷新：异步提问卡在支线里开合后要重画那边的接管区
        refreshSide: (sessionId: any) => notifySideChatHosts(sessionId),
        flash: (...args: Parameters<typeof flash>) => flash(...args),
    });
    // 头部「待处理」胶囊与弹层（当前会话里等回答的非阻塞提问）：回到问题 / 关掉问题。
    // 弹层复用 chips-pop（kind=pending）；renderChipsPop / toggleChipsPop / hideChipsPop 定义在文件后段，
    // 这里只放惰性箭头，调用时再求值。
    const pendingAsksView = createAIPendingAsksView({
        chipHost: el.headChips,
        currentSession: () => currentSession(),
        popKind: () => chipsPopKind,
        renderPop: (kind: any) => renderChipsPop(kind),
        togglePop: (chip: any) => toggleChipsPop('pending', chip),
        hidePop: () => hideChipsPop(),
        openAsk: (message: any, session: any) => askFacade.openAsyncAsk(message, session),
        jumpToAsk: (index: any) => jumpToSessionMessage(index),
        dismissAsk: (message: any, session: any) => askFacade.dismissAsync(message, session),
        onChanged: () => summaryPanel?.invalidate('pending'),
    });
    // 提问草稿与在途请求归窗口提问服务（state/ai-user-questions-service.ts）：卡片经 ctx.draftOf 读活引用、
    // 写口走 askFacade。系统接管与 ask / 审批共用 composer 位置，但结算只回调用方、不生成喂回模型的消息。
    const systemTakeoverHost = createSystemTakeoverHost({
        onChange: () => {
            // 接管区（审批 / 询问 / 计划）出现或收起：空闲前提已变，预测预览立即作废
            if (nextSuggestion) nextSuggestion.invalidate('takeover');
            updateComposerTakeover(true);
            renderSessionList();
        },
    });
    // 思考循环卡的超时在 turn-factory 取（跟「提问超时」走，0 兜底 120 s）——别在两处各写一份。
    // 后台命令作业实时输出：jobId -> {session, message, lines, text, timer}，cmd-out 驱动追加；面板不可见时只写
    // message.bgLog，切回重渲恢复。check_command 游标：jobId -> 上次读到的逻辑字节偏移。
    let dismissedPlanApproval = '';
    // 消息排队 / 插话状态归 ai-message-queue.ts（queueMod 的 hasInterject / clearInterject / items 访问）；
    // 归档溢出提示与「自动压缩连触发」窗口在 ai-archive-notice.ts / ai-throttle.ts，本文件不持这两个 let。

    function loadAIConfig() {
        return readStoredAIConfig({isMock, mockEmpty});
    }

    const settingsLifecycle = createAISettingsLifecycle({
        backend,
        config: {get: () => config, replace: next => { config = next; }, isMock, mockEmpty},
        plugins: {accounts: pluginAIAccounts, invalidateSkillsCache: () => invalidateSkillsCache()},
        sessions: {
            listLoaded: () => isSessionListLoaded(), isOpen: () => isOpen(), current: () => currentSession(),
            list: () => sessionList(), activeId: () => activeSessionId(), lastRenderedId: () => transcriptView.lastRenderedId(),
            workspaceKey: () => activeSessionKey(getWorkspaceContext()),
        },
        ui: {
            notifyFailure, flash, adopt: () => adoptWorkspaceSession(), refreshSessionUI: () => refreshSessionUI(),
            renderMessages: keepScroll => renderMessages(keepScroll), composer: () => updateComposerState(), stickBottom: setStickBottom,
            refreshSettingsPane: () => refreshSettingsPane(), refreshChatSettings: () => refreshChatSettings(),
            refreshPromptSettings: () => refreshPromptSettings(), renderProfileSelect: () => renderProfileSelect(),
            refreshSystemPromptEstimate: force => refreshSystemPromptEstimate(force),
        },
        effects: {
            syncCatalog: () => modelCatalog.autoSync(), loadImagePolicy: () => imagePolicy.load(),
            onSaved: () => { if (nextSuggestion) nextSuggestion.invalidate('config-saved'); },
            onPersisted: () => {
                // 跨窗口配置同步：本窗写盘成功后全窗广播（只带事件名与发出窗口，不带配置内容；
                // 各窗收到后自己读盘，不把含密钥的配置经事件层转发）。
                try {
                    if (typeof opts.emitAppEvent === 'function') {
                        opts.emitAppEvent('ai-config-changed', {origin: typeof opts.windowName === 'string' ? opts.windowName : ''});
                    }
                } catch (e) { /* 忽略原因：广播失败只影响别窗晚一步重读，本窗写盘已成功 */ }
            },
        },
        window: {events: window, floating: !!floatWindow, anyStreaming: () => anyStreaming()},
    });
    const {cfgWriter, whenConfigReady, reloadAIConfigFromDisk, saveAIConfig} = settingsLifecycle;

    // 后台定时器可能被 WebView 节流；回前台时立即恢复所有尚未送达的通知。
    window.addEventListener('focus', () => {
        try { flushAllAgentNotices(); } catch { /* 投递尽力而为，不拦 focus */ }
        // 切窗口回来：输入区可能被草稿恢复程序化改过，按当前状态重画预测覆盖层
        // （有字就不显示、删空又回来——判定在 sync 里）。
        if (nextSuggestion) nextSuggestion.sync();
    });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') return;
        try { flushAllAgentNotices(); } catch { /* 投递尽力而为，不拦可见性恢复 */ }
        if (nextSuggestion) nextSuggestion.sync();
    });


    // 新会话的数据形状与模型继承归 session/ai-session-new-data.ts（B40）：会话沙盒只读 /
    // 多工作区不猜根 / 桌面默认这几条规则第一次能在 node 里跑。下面两个同名函数是提升转发
    // （端口在更早或更晚的字面量里按名取值，改成 const 解构会撞 TDZ）。
    const sessionNewData = createAISessionNewData({
        config: () => config,
        sessionModelRef: () => sessionModelRef(),
        // 活动 id 真在列表里才允许继承：删除当前会话后的兜底新建时刻 activeId 指向已删条目，
        // currentSession() 会退化成「列表第一条」（os.ReadDir 字母序的旧会话），继承它会跳到无关模型。
        activeSessionBound: () => sessionList().some((s: any) => s.id === activeSessionId()),
        workspace: () => windowWorkspacePath(),
        multiWorkspace: () => isMultiWorkspace(),
        desktopInstalled: () => desktopMod.installedCount(),
        visualModeDefault: () => settings.aiChatVisualMode,
    });

    function createSessionData(title: any, sessionOpts: any) {
        return sessionNewData.build(title, sessionOpts);
    }

    // 新建一条会话并定好它的根。根来源优先级：显式设过的（sessionOpts 里带 / 调用方随后赋值）> **调用方会话的工作区**
    // > 视图根。中间那档是关键：后台场景下 caller 与「当前视图根」可以不是同一个仓库——用户在 A 会话里干活，
    // B 会话（后台）调 ai_new_session，新会话必须落在 B 的仓库，否则 AI 工具根、AGENTS.md、记忆全跟着视图跑偏。
    // 要这个函数是因为 createSessionData 多工作区下**刻意不猜根**（windowWorkspacePath 会退化成活动文件所在目录，
    // 可能属于别的仓库），于是每个新建入口都得自己补根，漏一处那条会话就落到「未关联工作区」——用户在聚焦仓库的
    // 分组里看不到它（实测两次回归：ai_new_session 后台新建、归档/删除最后一条会话后的兜底新建）。
    function makeSessionWithRoot(title?: any, sessionOpts?: any, baseSession?: any) {
        const session = createSessionData(title, sessionOpts);
        if (isNoWorkspaceSession(session) || sessionWorkspacePath(session)) return session;
        const ws = sessionWorkspacePath(baseSession) || viewRoot();
        if (ws) session.workspace = ws;
        return session;
    }

    // ---------- 存储模式与会话加载（B35：策略归 session/ai-session-persistence.ts） ----------

    // 写盘失败提示的唯一出口：节流位与文案随控制器走，这里只保留一个提升函数名
    // （createSessionDiskStore 的 onError 在构造期按值引用它）。
    function notifySessionStoreError(error: any) {
        persistence.notifyStoreError(error);
    }

    const sessionStore = createSessionDiskStore({
        backend,
        genId: aiNowId,
        onError: notifySessionStoreError,
        // S2 上限语义反转：超限会话「打开即自动整理」成功后 toast 一次（消息中心按 key 去重）。
        onTidy: (id: any, result: any) => {
            onTidyToast(id, result);
            // 整理把归档搬进了 sidecar：本窗口旧的侧车分页缓存作废。
            archivePages.drop(id);
        },
    });
    // 会话是否已就绪：loaded / ready 在 ai-session-list-state.ts，由持久化控制器在三条启动分支置位；控制器是读盘 / 写盘 /
    // 回退 / 迁移的唯一判断处。依赖全是惰性箭头（多数别名构造在本声明之后），提前求值会撞 TDZ。
    const persistence = createAISessionPersistence({
        store: {
            loadMetas: (opts) => sessionStore.loadMetas(opts),
            toStubs: (metas: any, normalize: any) => sessionStore.toStubs(metas, normalize),
            rewriteSession: (session) => sessionStore.rewriteSession(session),
            flush: () => sessionStore.flush(),
            whenIdle: (id) => sessionStore.whenIdle(id),
            persistSession: (session) => sessionStore.persistSession(session),
            invalidateMessage: (session, message: any) => sessionStore.invalidateMessage(session, message),
        },
        registry: {
            list: () => sessionList(),
            replaceAll: (next) => { sessionRegistry.replaceAll(next); },
        },
        kv: {
            get: (key) => kvGet(key),
            getJson: (key, fallback: any) => kvGetJson(key, fallback),
            set: (key, text) => kvSet(key, text),
            setJson: (key, value: any) => kvSetJson(key, value),
            remove: (key) => kvRemove(key),
        },
        sessions: {
            activeId: () => activeSessionId(),
            byId: (id) => sessionById(id),
            current: () => currentSession(),
            isOpen: () => isOpen(),
        },
        guard: {
            // 读盘前置闸：生成 / 压缩 / 原地编辑期间不发起整份重读
            blockReload: () => anyStreaming() || !!compactRun() || !!pendingEdit,
            // 整份替换硬闸：起轮中的会话流还没注册，替换会让这一轮写进被淘汰的对象
            blockReplace: () => anyStreaming() || !!compactRun() || !!compactPreparationSessionId(),
            isStartingTurn: (id) => startingTurns.has(id),
        },
        host: {
            makeSession: () => makeSessionWithRoot(),
            // 选择兜底与旧意图作废都走第二批的提交口（唯一发布点仍是 setActiveSessionId）
            commitSelection: (id) => commitSessionSelection(id),
            // 只在持久化层提交后重绘一次；首次加载与运行期重读的投影逻辑均在 session 域。
            onBootLoaded: outcome => sessionDomain.presentation.onBootLoaded(outcome),
            onReloadApplied: result => sessionDomain.presentation.applyLoadedSessions(result),
        },
        ui: {
            flash: (text, isError) => flash(text, isError),
            failure: (title, detail, opts: any) => notifyFailure(title, detail, opts),
            showNote: (text, isError) => showNote(text, isError),
        },
        config: {save: () => cfgWriter.save()},
    });

    // 早期装配按名引用，下层控制器在 boot 前就绪；保留函数声明而非提前读取实例。
    function adoptWorkspaceSession() { return sessionDomain.activation.adoptWorkspaceSession(); }
    function syncActiveSessionUI(keepScroll?: boolean) { sessionDomain.presentation.syncActiveSessionUI(keepScroll); }
    function refreshSessionUI() { sessionDomain.presentation.refreshSessionUI(); }

    function whenSessionsReady() {
        // 共用首次加载 Promise（唯一状态在 ai-session-list-state）；控制器负责 arm 与置位
        return persistence.whenReady();
    }

    // 空会话判定 / 存量去重 / 切走即删归 session/ai-session-virgin.ts（三条规则共享同一「没动过」定义与同一份清理清单）。
    const sessionVirgin = createAISessionVirgin({
        sessions: {hasSideDraft:id=>[...sideDrafts.values()].some(s=>s.sideOf===id),
            list: () => sessionList(),
            current: () => currentSession(),
            activeId: () => activeSessionId(),
            setActiveId: (id) => setActiveSessionId(id),
        },
        registry: {
            remove: (session: any) => sessionRegistry.remove(session),
            removeWhere: (predicate: any) => sessionRegistry.removeWhere(predicate),
        },
        busy: {
            isBusy: (id) => isSessionBusy(id),
            turnStarting: (id) => startingTurns.has(id),
            compactPreparing: (id) => compactPreparationSessionId() === id,
        },
        drafts: {stash: (session: any) => stashWorkspaceDraft(session), drop: (id) => dropComposerDraft(id)},
        // 空会话只需这七项（没有桌面态与子代理），与生命周期模块的十项清理是同一族
        cleanup: {
            approvalRules: (id) => commandApprovalRules.delete(id), modelNotes: (id) => modelNotes.discard(id),
            prompt: (id) => promptSvc.forget(id), queue: (id) => clearQueueForSession(id),
            mailbox: (id) => noticesMod.dropSession(id), subAgentRecords: (id) => dropSubAgentRecordsOf(id),
            composerDraft: (id) => dropComposerDraft(id),
        },
        store: {useDisk: () => sessionUseDisk(), remove: (id) => sessionStore.removeSession(id), onError: (error: any) => notifySessionStoreError(error)},
        persist: {sessions: () => persistSessions()},
        ui: {renderList: () => renderSessionList()},
        workspace: {pathOf: (session: any) => sessionWorkspacePath(session), keyOf: (path) => aiWorkspaceKey(path)},
    });

    // 首次加载：数据部分在持久化控制器（读盘 / 迁移 / 回退 / 置位 loaded）；这里只留同名薄转发，外部调用点与「启动期不提前读盘」的约定不变。
    function bootstrapSessionStorage() {
        return persistence.whenReady();
    }

    // ---------- 会话补水与 LRU 淘汰：任务 / 访问表 / 淘汰 / 两处定时器归 ai-session-hydration-controller.ts ----------
    const hydration = createAISessionHydration({
        store: {
            hydrateSessions: (targets: any) => sessionStore.hydrateSessions(targets),
            hydrateSession: (session: any) => sessionStore.hydrateSession(session),
            canStub: (session: any) => !compactOf(session.id) && !conversationLog.hasPendingLog(session.id) && sessionStore.canStub(session),
            stubSession: (session: any) => {
                if (!sessionStore.stubSession(session)) return false;
                archivePages.drop(session.id);
                return true;
            },
            persist: (session: any) => sessionStore.persistSession(session),
        },
        useDisk: () => sessionUseDisk(),
        sessions: {
            list: () => sessionList(),
            activeId: () => activeSessionId(),
            current: () => currentSession(),
            isOpen: () => isOpen(),
        },
        protect: {
            current: () => currentSession()?.id || '', switchingTo: selection.switchId.get,
            forEachStream: (cb) => { for (const id of streams.keys()) cb(id); },
            forEachStartingTurn: (cb) => { for (const id of startingTurns) cb(id); },
            forEachCompacting: (cb) => {
                const preparing = compactPreparationSessionId();
                if (preparing) cb(preparing);
                for (const id of compactPreparationAborts().keys()) cb(id);
            },
            forEachReloading: (cb) => forEachSessionReloading(cb),
            forEachSideChat: (cb) => messageHosts.forEachId(cb),
            forEachApproval: (cb: any) => { for (const entry of approvals.pending.values()) cb(entry); },
            forEachPendingRequest: (cb) => approvals.pending.forEachSessionOf(cb),
            forEachPendingAsk: (cb) => askFacade.forEachPendingSession(cb),
            bgJobSessionIds: () => subagentsMod.bgJobSessionIds(),
            runningSubAgentCount: (id) => subagentsMod.runningBackgroundCountOf(id),
        },
        ui: {
            renderList: () => renderSessionList(),
            renderMessages: (keepScroll) => renderMessages(keepScroll),
            updateComposer: () => updateComposerState({contextUpdated: true}),
            stickBottom: (value) => setStickBottom(value),
            refreshPromptEstimate: (force) => refreshSystemPromptEstimate(force),
        },
        notify: {
            flash: (message, isError) => flash(message, isError),
            failure: (title, detail, opts: any) => notifyFailure(title, detail, opts),
        },
        dedupeVirgins: () => sessionVirgin.dedupe(),
        notifySideChats: (sessionId) => notifySideChatHosts(sessionId),
        restoreAgentRuns: (session: any) => subagentsMod.restoreAgentRuns(session),
    });
    function hydrateStartupSessions() {
        return hydration.hydrateStartup();
    }
    function ensureSessionLoaded(session: any) {
        return hydration.ensureLoaded(session);
    }
    function touchHydrated(id: any) {
        hydration.touch(id);
    }
    function scheduleEvict() {
        archivePages.trim();
        hydration.scheduleEvict();
    }

    // 归档入栈：超过 AI_ARCHIVE_LIMIT 会丢弃最旧的归档，这里主动提示，避免静默。
    // 归档溢出提示（含 30 秒节流）在 ai/session/ai-archive-notice.ts：时间戳随实现走。
    const archiveNotice = createArchiveNotice({
        ui: {
            flash,
            notifyFailure,
        },
        limits: {
            cooldownMs: AI_FAILURE_NOTICE_COOLDOWN_MS,
            archiveLimit: AI_ARCHIVE_LIMIT,
        },
    });

    // 存储模式 / 写路径 / 失败节流都在 session/ai-session-persistence.ts（B35）；下面四个是提升转发（几十处调用点与构造期按值传参的端口按原名取用，改成 const 会撞 TDZ）。
    function sessionUseDisk() {
        return persistence.useDisk();
    }

    function persistSessions() {
        persistence.persist();
    }

    // 审批正文变更：先 invalidate 再持久化（顺序在控制器里，注释与原因见 persistApproval）。
    function persistApprovalMutation(session: any, toolMessage: any) {
        persistence.persistApproval(session, toolMessage);
    }

    // 审计事件（S5）：回合边界往会话日志追加一条 turn 事件，让日志本身能回答「这一轮是正常结束、被停止、报错还是崩溃」。
    // 崩溃时进程没机会写，由载入侧（ai-session-store 的 interruptedTurnIds）识别未闭合回合后补 reason=crash。
    // 审计事件统一追加口：turn / tool / approval 三类共用（agent 由子代理桥的 auditEvent 走同一通道）。日志尚未建立时
    // 不写：append 的 allowCreate=false 挡不住「目录在、文件不在」，提前写会造出一个首行不是 header 的日志文件
    // （Go 侧分桶归属会错）。尽力而为：写失败只记诊断，绝不影响对话主流程。
    function auditEventOf(sessionId: any, event: any) {
        if (!sessionStore || !sessionId || !event) return;
        const target = sessionById(sessionId);
        if (!target || target._logCreated !== true) return;
        try {
            sessionStore.appendAuditEvent(sessionId, event).catch(() => {});
        } catch {}
    }

    function auditTurnEvent(sessionId: any, turnId: any, phase: any, reason: any) {
        if (!turnId) return;
        auditEventOf(sessionId, encodeTurnEvent(turnId, phase, reason));
    }

    // 插件插桩点（S6）：三个 waterfall 点对齐 Cordis 的 agent/pre-step、agent/request、agent/request-error。钩子可短路/改写值，
    // 但绝不能让插件异常打断回合——单点失败记诊断后原值继续。未注入总线（无插件 / 旧宿主）时零开销返回原值。
    function fireHook(name: any, value: any, payload: any) {
        const bus = hookBusOf();
        if (!bus || typeof bus.waterfall !== 'function') return value;
        try { return bus.waterfall(name, value, payload); }
        catch (e) {
            if (typeof logFrontend === 'function') {
                try { logFrontend('[hook] ' + name + ' 抛错：' + errText(e)); } catch {}
            }
            return value;
        }
    }

    // 工具调用审计（S5 事件粒度下探）：start / end 各一条，与 turn 事件共用追加通道。
    function auditToolEvent(session: any, callId: any, name: any, phase: any, ok: any) {
        if (!session) return;
        auditEventOf(session.id, encodeToolEvent(callId, name, phase, ok));
    }

    // 审批裁定审计：verdict 取 approval.actor（auto / user），未定则按 state 推。
    function auditApprovalEvent(session: any, callId: any, approval: any, toolName: any) {
        if (!session || !approval) return;
        const verdict = approval.actor === 'auto' ? 'auto'
            : approval.state === 'denied' ? 'deny'
                : approval.state === 'approved' ? 'allow' : '';
        if (!verdict) return;
        auditEventOf(session.id, encodeApprovalEvent(callId, verdict, toolName || approval.tool));
    }

    function currentSession() {
        return sessionList().find((s: any) => s.id === activeSessionId() && s.sideChatMode !== 'work' && s.sideChatMode !== 'unsupported') ||
            sessionList().find((s:any) => !s.sideOf && s.sideChatMode !== 'unsupported') || null;
    }

    // ---------- 会话级流注册表 ----------
    // 每个会话一条独立的流：A 会话在生成时切到 B 会话，B 的 composer 应该是「发送」而不是「停止」，
    // 并且可以独立发起新一轮（后端按 sessionId 隔离，互不打断）。

    // streamOf / compactOf 由 compose/turn-factory.ts 提供，主文件留 hoisted 同名薄转发——createSessionBusyProbe
    // 在构造期直收这两个函数，改成 const 解构会撞 TDZ。

    function anyStreaming() {
        return streams.size > 0;
    }

    // 把镜像 stream 对齐到「当前查看会话」的流；所有依赖 stream 的 UI 读取点先调它。
    function syncStreamView() {
        const session = currentSession();
        stream = session ? (streams.get(session.id) || null) : null;
        return stream;
    }

    // 回合运行态广播：异常必须吞掉，宿主回调不能影响流本身的生命周期。
    // 注册 / 注销会话流，并立即刷新镜像与 composer 状态。
    // ---------- 多实例回合租约 ----------
    // 拿到 lease 才能改会话/落盘；终态写盘完成后才释放。写盘失败时保持租约并定时重试释放，宁可让资源暂时不可写，
    // 也不交接半成品（详见 multi-instance-sync.md）。AP-16a：实现搬进 session/ai-session-lease.ts，
    // 连同它自持的两块状态（leaseWarned / leaseReleaseStates）一起交出——这两个容器没有第二个读者。
    // leaseOwnerLabel 例外留在宿主：它用的是 windowWorkspacePath（窗口级语义），为搬家而扩大 root-scope 守卫的白名单不值得。
    const leaseMod = createSessionLease({
        backend: backend,
        sessions: {
            store: sessionStore,
            byId: (...args: Parameters<typeof sessionById>) => sessionById(...args),
            flushNotices: (...args: Parameters<typeof flushAgentNotices>) => flushAgentNotices(...args), onIdle: hydration.scheduleEvict,
        },
        ui: {
            note: (...args: Parameters<typeof showNote>) => showNote(...args),
        },
    });
    const releaseLeaseNow = (...args: Parameters<typeof leaseMod.releaseLeaseNow>) => leaseMod.releaseLeaseNow(...args);
    const releaseTurnLease = (...args: Parameters<typeof leaseMod.releaseTurnLease>) => leaseMod.releaseTurnLease(...args);

    function leaseOwnerLabel() {
        try {
            const ws = String(windowWorkspacePath() || '').trim();
            return ws ? ('AI · ' + ws) : 'AI';
        } catch {
            return 'AI';
        }
    }

    // ---------- 多实例：目录 watch + 正文重读（订阅 id / 就绪态 / 四条入口在 session/ 域，「重读中」归 ai-session-inflight）----------
    const sessionReload = createAISessionReload({
        backend: backend,
        useDisk: () => sessionUseDisk(),
        sessions: {
            byId: (id) => sessionById(id),
            activeId: () => activeSessionId(),
            current: () => currentSession(),
            isOpen: () => isOpen(),
        },
        store: {
            ready: () => !!(sessionStore && sessionStore.sameLogStat),
            sameLogStat: (a: any, b: any) => sessionStore.sameLogStat(a, b),
            reload: (s: any) => sessionStore.reloadSession(s),
            reloadForce: (s: any) => sessionStore.reloadSessionForce(s),
            vacuumArchive: (s: any) => sessionStore.vacuumSessionArchive(s),
        },
        isBusy: (id) => isSessionBusy(id),
        ui: {
            sideVisible: id => hasHost(id), refreshSide: id => notifySideChatHosts(id),
            flash: (msg, isError) => flash(msg, isError),
            renderList: () => renderSessionList(),
            renderMessages: (keepScroll) => renderMessages(keepScroll),
            updateComposer: () => updateComposerState(),
            updateContextCount: () => updateContextCount(),
            showNote: (text) => showNote(text),
            tidyToast: (id, result: any) => onTidyToast(id, result),
        },
        flushNotices: (id) => flushAgentNotices(id),
        dropSidecarPages: (id) => archivePages.drop(id),
        ensureLoaded: (s: any) => ensureSessionLoaded(s),
    });
    function handleResourceChange(payload: any) {
        return sessionReload.handleResourceChange(payload);
    }


    // 起轮失败的用户提示（薄壳）：文案本体在 turnStartFailureText，写状态栏 + 标红。
    // opts 透传给文案函数（编辑保存传 context:'inline-edit'）。
    // ---------- 每会话系统提示词缓存 ----------
    // 缓存本体在 state/ai-prompt-cache-service.ts（promptSvc）：占用估算用的是「这一轮真会发给模型的系统提示词」，
    // A 会话的注入上下文（工作区 / 附件 / 记忆）不能拿去估 B 会话，所以缓存与 in-flight 任务都按 sessionId 分区。这两条语义现在由服务保证。

    function activeProfile() {
        const found = config.profiles.find((p: any) => p.id === config.activeProfileId);
        return found || config.profiles[0] || null;
    }

    // 当前激活的模型条目（激活账号下按 activeModelId 精确匹配，缺省首条目）。
    // ---------- 会话级模型 ----------
    // 选择属于会话（随会话持久化），没选过的回落窗口默认；解析本体与 fallback 语义见 ai-session-model-ref.ts。
    // 账号分组轮换：会话选了组节点（accountGroupId）时解析走轮换运行时当前粘住的成员，
    // 逻辑整体在 config/ai-group-host.ts（本文件只减不增）。
    const accountGroupMod = createAIAccountGroupHost({
        config: () => config,
        currentSession,
        sessionById,
        resolveRef: resolveSessionModelRef,
        configForProfile,
        appendSwitchNote: appendModelSwitchNote,
        flash,
        persistSessions,
        // 轮换切换成员会改写组内当前成员（currentMemberId）：落盘，下次启动保留
        saveConfig: () => cfgWriter.save(),
    });

    function sessionModelRef(session?: any) {
        const target = session === undefined ? currentSession() : session;
        const memberRef = accountGroupMod.sessionMemberRef(target);
        // groupId：跟随组时是该组（新会话继承 / chip 提示用）；不跟随为 ''。
        if (memberRef) return {profile: memberRef.profile, entry: memberRef.entry, pinned: true, fallback: false, groupId: memberRef.groupId};
        return {...resolveSessionModelRef(target, config), groupId: ''};
    }

    function profileOf(session: any) {
        return sessionModelRef(session).profile;
    }

    function entryOf(session: any) {
        return sessionModelRef(session).entry;
    }

    // 该会话能否接收视频内容段——read_video 下发/执行/目录的单一判定（协议 + 模态位）。
    // 用 session 解析出账号与条目，转交 ai-config-model 的纯函数；缺省会话按当前会话。
    function videoCapableOf(session: any) {
        const ref = sessionModelRef(session);
        return modelVideoInputEnabled(ref.profile, ref.entry);
    }

    // 会话自己的上下文窗口（预算 / 压缩估算用）：见 ai-session-model-ref.ts 的 sessionContextWindow
    // （R1 下沉的纯函数）；本处只保留「session 缺省取当前会话」的薄转发，config 从闭包取。
    function contextWindowOf(session: any) {
        const target = session === undefined ? currentSession() : session;
        return sessionContextWindow(target, config);
    }

    // 压缩保留预算的「输出预留」薄转发已随 B6 进城（agent-factory.ts 直接 import 同名纯函数）。

    // 窗口默认跟着「实际在用的」模型走：切换会话后把该会话的账号+条目写回 config，否则 config.active* 会一直停在
    // 最后一次显式切换的值上（新会话继承、设置页「当前」徽标、旧版本镜像全都跟实际在用的模型不一致）。
    // 写回本体在 config/ai-group-host（含「回落值 / 插件账号不写回」的判定），这里只做取值与转发。
    function syncActiveFromSession(session: any) {
        accountGroupMod.syncActiveFromSession(config, session, sessionModelRef(session));
    }

    // 激活账号的旧字段镜像 = 激活条目；写盘前同步（cfgWriter.save），
    // 旧版本 exe 回滚后仍能读到与保存时一致的一份可用配置。
    function promptById(id: any) {
        return config.prompts.find((prompt: any) => prompt.id === id) || null;
    }

    function effectiveSystemPrompt(session: any) {
        const own = aiTextOf(session && session.systemPrompt).trim();
        if (own) return own;
        const bySession = promptById(session && session.promptTemplateId);
        if (bySession && bySession.content.trim()) return bySession.content;
        const active = promptById(config.activePromptId);
        if (active && active.content.trim()) return active.content;
        return AI_DEFAULT_SYSTEM_PROMPT;
    }

    // 组装请求配置：连接字段取账号；模型字段取条目。查表与构造在 core/ai-config-model 的纯函数
    // （configForProfileRequest），这里只接线：兑现条目的回落、会话头与插件每轮补丁（prepare 只跑一次）。
    function configForProfile(profile: any, entry: any, session?: any) {
        const isActive = !!profile && profile.id === (activeProfile() && activeProfile().id);
        const fallback = profile && !entry ? fallbackEntryOf(config, profile, isActive) : null;
        // 会话覆盖的 strict 校验要对「实际会用的条目」（含 fallbackEntry）做，不能拿可能为 null
        // 的原始 entry 比对，否则 fallback 场景下所有带覆盖的会话都会被判成「模型已变更」。
        const effectiveEntry = entry || fallback;
        if (session?.reasoningOverride) entry = scopedReasoning(session, profile, effectiveEntry, catalogHitForRequest(profile, effectiveEntry, catalogLookupSource), true);
        let cfg = configForProfileRequest({
            profile, entry, fallbackEntry: fallback, idleTimeoutSec: config.idleTimeoutSec,
            catalog: catalogLookupSource,
        });
        cfg = withOpencodeSessionHeader(cfg, session || currentSession());
        return mergePluginAIRequest(cfg, {
            accountId: profile ? profile.id : '',
            sessionId: session?.id || activeSessionId() || '',
        });
    }

    // 子代理请求配置：设置里指定了专用模型（设置 → AI 助手 → 子代理 · 子代理模型）且它仍然存在时用那个模型（连同该账号的
    // 连接信息与条目参数），否则跟随派出方 profile/entry。冷唤醒重放走同一条口径，保证「同一次派单前后用同一个模型」。
    // 第三参 target 是派单点已经解析好的模型档（null = 跟随派出方）：给了就地用，避免「pin 进子代理会话的模型」
    // 与「请求配置」各读一次 config.subAgentModel 而在两次读取之间改了设置时出现会话窗口与真实请求模型不一致。
    // 省略第三参（冷唤醒 / 兜底路径）才现场解析设置。
    function subAgentConfigFor(profile: any, entry: any, target?: any, session?: any) {
        if (session?.reasoningOverride) {
            const pinned = resolveModelRefTarget(session.profileId + '|' + session.modelId, config.profiles, config.profileGroups);
            if (!pinned) throw new Error('子代理指定的模型已删除');
            return configForProfile(pinned.account, pinned.entry, session);
        }
        const resolved = arguments.length >= 3
            ? target
            : resolveModelRefTarget(config.subAgentModel, config.profiles, config.profileGroups);
        return resolved ? configForProfile(resolved.account, resolved.entry) : configForProfile(profile, entry);
    }

    // 子代理模型档的目标（null = 跟随派出方）。派遣点用它 pin 子代理会话，让上下文窗口 /
    // 视频能力 / 压缩基数与真正请求的模型同源——只在请求侧换模型会让窗口基数停在旧值。
    function subAgentModelTarget() {
        return resolveModelRefTarget(config.subAgentModel, config.profiles, config.profileGroups);
    }

    // 辅助任务模型（设置 → 模型 → 辅助任务模型）：传 kind（title / summary / suggest）时按
    // 「逐个配置」开关取对应任务模型，否则取统一 helperModel；null = 未设 / 失效，调用方回退会话模型。
    function helperModelTarget(kind?: string) {
        return resolveModelRefTarget(kind ? helperModelRefFor(config, kind) : config.helperModel, config.profiles, config.profileGroups);
    }

    function subAgentModelChoices(session?: any) {
        const keys = (target: any) => reasoningMenuKeys(target, catalogLookupSource);
        const choices = subAgentModelChoicesFrom(config.subAgentModelChoices, config.profiles, config.profileGroups)
            .map(c => ({...c, reasoning: keys(resolveModelRefTarget(c.ref, config.profiles, config.profileGroups))}));
        return Object.assign(choices, {defaultReasoning: keys(subAgentModelTarget() || {account: profileOf(session), entry: entryOf(session)})});
    }

    // spawn_agent 点名的模型 → {account, entry}。没点名返回 null（走默认档）。
    // 白名单外一律抛错并附合法清单：静默回落会让模型以为选上了，实际跑的是别的模型。
    function subAgentModelPick(raw: any) {
        const wanted = aiTextOf(raw);
        if (!wanted) return null;
        const choices = subAgentModelChoices();
        if (!choices.length) {
            throw new Error('子代理自选模型未启用：省略 model 参数（用设置里的默认子代理模型），'
                + '或让用户在 设置 → AI 助手 → 子代理 → 自选模型 里勾选候选');
        }
        const choice = matchSubAgentModelChoice(wanted, choices);
        if (!choice) {
            throw new Error('model="' + wanted + '" 不在候选清单里。可选：'
                + choices.map((item) => item.label).join(' / ')
                + '；也可以省略 model 用默认');
        }
        const target = resolveModelRefTarget(choice.ref, config.profiles, config.profileGroups);
        if (!target) throw new Error('model="' + wanted + '" 对应的模型配置已被删除，请让用户重选');
        return target;
    }



    // 自动标题的行为全在 session/ai-auto-title.ts（三个容器自持）。这里只接依赖：
    // 落标题后的落盘 / 重画 / 日志走宿主出口，模型配置优先取「辅助任务模型」，未设 / 失效时取会话自己的那份。
    const mapTask = createDlmapTask({session: currentSession, root: sessionScopeRoot, backend, authorize: (...args) => resolveReadPathWithApproval(...args),
        allowed: s => toolsForScope(currentScopeOf(s),!!s?.planMode,s).some((t:any)=>t.name==='read_file'),
        skills: (force,s) => listSkillsRaw(force,s), config: s => configForProfile(profileOf(s),entryOf(s),s)});
    const autoTitle = createAIAutoTitle({
        ui: aiUiPort,
        getConfig: () => config,
        // 后端 AISendChat 是 5 参绑定（…, tools, retryMax），Wails 调用按实参个数精确匹配：
        // 直接透传后端函数会让标题流拿到 "AISendChat expects 5 arguments, got 3" 而全部失败（实测事故）。
        // 标题流不需要工具也不重试，所以在这里补成 5 参；缺通道时传 undefined（模块按「没有后端」跳过）。
        sendChat: backend.AISendChat
            ? (id: any, cfg: any, messages: any) => backend.AISendChat(id, cfg, messages, [], 0)
            : undefined,
        sessionById: (id) => sessionById(id),
        sessionModelRef: (session: any) => sessionModelRef(session),
        configForProfile: (account: any, entry: any) => configForProfile(account, entry),
        helperModelRef: () => helperModelTarget('title'),
        persistSessions: () => persistSessions(),
        queueLogSave: (session: any) => queueLogSave(session),
        // 显式「重新生成标题」未改到标题时的反馈：状态栏一句 + 调试控制台一条 info（不再静默）。
        flash: (text: string, isError?: boolean) => flash(text, isError),
        info: (text: string) => logFrontend('info', text),
    });
    const maybeAutoTitle = (session: any) => autoTitle.maybeAutoTitle(session);

    // ---------- 面板基础渲染 ----------

    function isOpen() {
        return !panel.classList.contains('hidden');
    }

    function ensureOpen() {
        if (!isOpen()) open(true);
    }

    const messageHosts = createAIMessageHosts({visible: isOpen, current: currentSession, panel:{root:panel, messages: () => el.messages},
        watch: (id,enabled) => enabled ? backend.AISessionObserve(id) : backend.AISessionUnwatch(id)});
    const {hasHost, sideChatHostsOf, hostContainer, stickHostScroll, notifySideChatHosts} = messageHosts;
    const {showRetryNote, clearRetryNote, showQueueNote, clearQueueNote, showNote, clearNoteKind} = createAIMessageNotes({
        messages: () => el.messages, current: currentSession, stickBottomOn, scrollToBottom: smooth => scrollToBottom(smooth),
    });

    function updateEntryButtons() {
        const open = isOpen();
        for (const button of [activityButton, toolbarButton]) {
            if (!button) continue;
            button.classList.toggle('active', open);
            button.setAttribute('aria-pressed', String(open));
        }
    }


    // ---------- Todolist / 变更记录 / 授权清单 ----------

    // Todolist UI（阶段 3 拆出：ai-todos.js）
    // chat 域的装配（消息渲染与消息操作这组）在 compose/chat-factory.ts（组合工厂 B2）。
    // 七个模块的 deps 原本在这里逐键写死（约 144 行），现在只付一次端口成本；端口里除 el / panel / settings / 几个 Map
    // 之外全是惰性箭头——多数依赖指向「本模块之后才构造」的别名，提前求值会撞 TDZ（与搬迁前的写法一致）。
    const chatDomain = createChatDomain({
        el,
        panel,
        settings,
        currentSession: () => currentSession(),
        sessionById: (id) => sessionById(id),
        streamOf: (id) => streamOf(id),
        sessionsPending: () => sessionsPending(),
        anyStreaming: () => anyStreaming(),
        isOpen: () => isOpen(),
        positionOverlays,
        pending: {
            approvals: () => approvals.pending.table(),
            hasAsk: (id) => askFacade.hasPending(id),
            envCreations: () => approvals.pending.envCreationTable(),
        },
        files: {
            openPath,
            openVirtualDoc,
            getScopeRoot,
            // 会话根（批次 B）：汇总卡「撤销」的 Git 状态查询与回滚都按会话根算
            scopeRootOf: (session: any) => sessionScopeRoot(session),
            backend,
            rollbackGitPaths: (...args: Parameters<typeof opts.rollbackGitPaths>) => opts.rollbackGitPaths(...args),
            openLink: (href) => {
                if (openBrowserTab) openBrowserTab(href);
                else openExternal(href);
            },
        },
        ui: {
            syncStreamView: () => syncStreamView(),
            // 待办 / 改动列表由 chat 域自己的实例渲染（todos.renderTodos / changes.updateChangesUI），宿主不替它决定何时重绘。
            notifyStructure: () => notifyStructure(),
            scheduleOutlineSync: () => scheduleOutlineSync(),
            refreshSessionRail: () => refreshSessionRail(),
            updateContextCount: () => updateContextCount(),
            updateScrollButton: () => updateScrollButton(),
            updateComposerTakeover: () => updateComposerTakeover(),
            ensureProcessTicker: () => ensureProcessTicker(),
            renderLoadFailureCard: (session: any) => renderLoadFailureCard(session),
            emptyState: (kind) => emptyState(kind),
            profileOf: (session: any) => profileOf(session),
            // B14：窗口状态 / 分页 / 轮次块已是工厂内部实现，不再经端口
            groupTurns,
            appendInterruptedTurnNotice: (host: any, session: any) => appendInterruptedTurnNotice(host, session),
            paintRetryNote: (bar: any, note: any) => paintRetryNote(bar, note),
            paintQueueNote: (bar: any, note: any) => paintQueueNote(bar, note),
            renderMessage: (...args: Parameters<typeof renderMessage>) => renderMessage(...args),
            // B14：过程区思考块与改动汇总块已在工厂内（思考链随本批迁入、汇总块本就是本域模块）
            personaText: (text) => personaText(text),
            // 思考体渲染的三个内容增强出口（渲染器由 opts 注入，后两个是后置 const）
            renderMarkdown: (text, options: any) => renderMarkdown(text, options),
            enhanceAICodeBlocks: (...args: Parameters<typeof enhanceAICodeBlocks>) => enhanceAICodeBlocks(...args),
            resolveAIImages: (root: any) => resolveAIImages(root),
            msgHost: () => transcriptView.msgHost(),
            resetSlash: () => { slashState.open = false; },
            // B12 上下文/状态栏：多数指向本模块之后才构造的别名，一律惰性箭头。
            context: {
                buildApiMessages: (...args: Parameters<typeof buildApiMessages>) => buildApiMessages(...args),
                assembleSystemContext: (...args: Parameters<typeof assembleSystemContext>) => assembleSystemContext(...args),
                getAttachments: () => getAttachments(),
                toolsTokenEstimate: (session: any) => toolsTokenEstimate(session),
                contextWindowOf: (session: any) => contextWindowOf(session),
                entryOf: (session: any) => entryOf(session),
                estimateCurrentTokens: (...args: Parameters<typeof estimateCurrentTokens>) => estimateCurrentTokens(...args),
                // 使用本次组装的 usage 锚点，不在初始化时拍快照。
                getBuildAnchor: () => contextEstimate.anchor.get(),
                syncCtxCompactButton: () => syncCtxCompactButton(),
                showNote: (text, isError) => showNote(text, isError),
                rememberPrompt: (id: any, bundle: any) => promptSvc.remember(id, bundle),
            },
        },
        scroll: {
            stickBottomOn: () => stickBottomOn(),
            setStickBottom: (value) => setStickBottom(value),
            scrollToBottom: (smooth) => scrollToBottom(smooth),
            tickRetryNote: (bar: any) => tickRetryNote(bar),
            setScrollLastTop: (top) => viewport.setLastTop(top),
            resetScrollGesture: () => scrollGesture.reset(),
            resetShrinkBurst: () => shrinkBurst.reset(),
        },
        inlineEdit: {
            inlineEditOf: () => inlineEditOf(),
            setInlineEdit: (edit: any) => setInlineEdit(edit),
            snapshotInlineEdit: (edit: any) => snapshotInlineEdit(edit),
            restoreInlineEdit: (snap: any) => restoreInlineEdit(snap),
            canInlineEdit: (...args: Parameters<typeof canInlineEdit>) => canInlineEdit(...args),
        },
        session: {
            ensureSessionLoaded: (session: any) => ensureSessionLoaded(session),
            touchHydrated: (id) => touchHydrated(id),
            isSessionBusy: (sessionId) => isSessionBusy(sessionId),
            persistSessions: () => persistSessions(),
            sidecarStateOf: (sessionId) => archivePages.stateOf(sessionById(sessionId)),
            ensureArchivedSidecar: (session: any) => { void archivePages.ensure(session); },
            fillArchivedSidecar: (session: any, retry?: boolean) => { void (retry ? archivePages.retry(session) : archivePages.fillAll(session)); },
            openCompactSummary: (session: any) => { openCompactSummaryDoc(openVirtualDoc, session); },
            // B14：消息懒加载窗口表（宿主 Map，引用传入）与「正在补更早消息」的重入闸
            renderWindows,
            loadingEarlier: {get: () => loadingEarlier, set: (value) => { loadingEarlier = value; }},
        },
        usage: {
            turnUsageTotal: (...args: Parameters<typeof turnUsageTotal>) => turnUsageTotal(...args),
            turnUsageChip: (...args: Parameters<typeof turnUsageChip>) => turnUsageChip(...args),
            turnClockLabel: (...args: Parameters<typeof turnClockLabel>) => turnClockLabel(...args),
            matchesAnchor: (target: any) => usageMod.matchesAnchor(target),
            anchorConnected: () => usageMod.anchorConnected(),
            closePop: () => closeTurnUsagePop(),
            showPop: (target: any, message: any) => showTurnUsagePop(target, message),
        },
        msg: {
            lastAssistantIndex,
            lastUserIndex,
        },
        blocksUi: aiUiPort,
        thinkingFold: thinkFoldState,
        actions: {
            beginInlineEdit: (wrap: any, session: any, index) => beginInlineEdit(wrap, session, index),
            regenerateLast: (sessionOverride: any) => regenerateLast(sessionOverride),
            retryLast: (sessionOverride: any) => retryLast(sessionOverride),
            rewindToMessage: (session: any, index) => rewindToMessage(session, index),
            branchSessionAt: (session: any, index) => lifecycle.branchSessionAt(session, index),
            openSideChat: (opts: any) => openSideChat(opts),
            bringBackToParent: (session: any, content) => bringBackToParent(session, content),
            deliverMessageToSession: (session: any, message: any, button: any) => deliverMessageToSession(session, message),
            openDeliver: (message: any, session: any) => sessionSendMod.openDeliver(message, session),
        },
        approval: {
            decideApproval: (...args: Parameters<typeof decideApproval>) => decideApproval(...args),
            decideEnvCreation: (...args: Parameters<typeof decideEnvCreation>) => decideEnvCreation(...args),
        },
        host: {
            flash: (...args: Parameters<typeof flash>) => flash(...args),
            askConfirm: (...args: Parameters<typeof askConfirm>) => askConfirm(...args),
            showContextMenu,
            // 空会话作用域行的入口（引擎在 chat-factory 内装配）：工作区选择器 + 分支弹层（按会话根）。
            showWorkspacePicker: (anchor: any) => showWorkspacePickerForScope(anchor),
            openBranchMenu: typeof opts.openBranchMenu === 'function' ? opts.openBranchMenu : null,
            copyText: (...args: Parameters<typeof copyText>) => copyText(...args),
            addMessageQuote: (...args: Parameters<typeof addMessageQuote>) => addMessageQuote(...args),
            // 消息区右键「过程步骤样式」：复用菜单域的同一写入（menusMod 在本文件后段才构造，惰性箭头）
            setToolChainStyle: (style: string) => menusMod.setToolChainStyle(style),
            dialogs: {
                openDialog: (...args: Parameters<typeof openAIDialog>) => openAIDialog(...args),
                closeDialog: () => closeAIDialog(),
                node: (...args: Parameters<typeof dialogNode>) => dialogNode(...args),
                button: (...args: Parameters<typeof dialogButton>) => dialogButton(...args),
            },
        },
        // B14：统计行 / 上下文弹层的宿主单例（后置 const 与 let，一律惰性取）
        stats: {
            usageModule: () => usageMod,
            renderQuotaPill: (...args: Parameters<typeof renderQuotaPill>) => renderQuotaPill(...args),
            promptCache: () => promptSvc,
            hasHost: (sessionId) => hasHost(sessionId),
        },
    });
    const {
        todos: todosMod,
        changes: changesMod,
        reminders: remindersMod,
        transcriptView,
        streamTicker: streamTickerMod,
        transcriptBlocks: transcriptBlocksMod,
        messageActions,
        transcriptIncremental,
        contextSummaryText,
        paintCtxPop,
        injectionStatusText,
        noteForSession,
        // B14：消息窗口 / 常用消息操作 / 统计行 / 思考链从 chatDomain 解构沿用原名；
        // renderThinkBody / renderCtxPopover 另有提升转发（aiUiPort 在本文件更早构造）。
        renderSessionsLoading,
        renderWindowState,
        renderLoadEarlier,
        loadEarlierMessages,
        showAIMessageContextMenu,
        renderStats,
        toggleThink,
        aiThinkKey,
    } = chatDomain;
    todosMod.setSummaryListener(() => summaryPanel?.invalidate('todos'));
    const renderTodos = () => todosMod.renderTodos();

    // 变更记录 UI（阶段 3 拆出：ai-changes-ui.js）
    const updateChangesUI = () => changesMod.updateChangesUI();
    const hideChangesPopover = () => changesMod.hideChangesPopover();
    const changesSnapshot = (session: any) => changesMod.changesSnapshot(session);
    const appendChangesSummary = (session: any, mark: any) => changesMod.appendChangesSummary(session, mark);
    const renderChangesSummaryCard = (message: any, session: any) => changesMod.renderChangesSummaryCard(message, session);
    const changesSummaryBlock = (message: any, session: any) => changesMod.changesSummaryBlock(message, session);

    // session 域装配（会话列表 / 前台切换 / 回退 / 输入框草稿 / 历史查询）在 compose/session-factory.ts（B3）：五段 deps 字面量
    // 原本在这里逐键写死（197 行 / 88 个键），现在只付一次端口成本。端口里除 el / ui 端口对象 / 几个 Map 之外全是**惰性箭头**
    // ——多数依赖指向「本工厂之后才构造」的别名，提前求值会撞 TDZ（sideChatTabOutlet / chipsPopKind 两个宿主状态同理，走 getter）。
    const sessionDomain = createSessionDomain({
        el,
        els: {list: sessionListEl, filterBtn: sessionFilterBtn, filterRow: sessionFilterRow, filterInput: sessionFilterInput},
        ui: aiUiPort,
        sessions: {current: () => currentSession(), byId: (id) => sessionById(id), activeId: () => activeSessionId(), hasLiveBgJob: (...args: Parameters<typeof sessionHasLiveBgJob>) => sessionHasLiveBgJob(...args), list: () => sessionList(), armReady: (p: any) => armSessionListReady(p)},
        workspace: {
            pathOf: (session: any) => sessionWorkspacePath(session),
            windowPath: () => windowWorkspacePath(),
            useDisk: () => sessionUseDisk(),
            viewRoot: () => viewRoot(),
            open: openWorkspaceFolder, multi: isMultiWorkspace, errorText: errText,
            backing: (...args: Parameters<typeof sessionBackingWorkspace>) => sessionBackingWorkspace(...args),
        },
        view: {
            isOpen: () => isOpen(),
            ensureOpen: () => ensureOpen(),
            chipKind: () => chipsPopKind,
            group: () => groupBridge,
            chrome: {
                syncStreamView, setStreamingUI, syncRemindersUI, refreshSystemPromptEstimate,
                timers: () => timerMod.render(), schedules: () => scheduleMod.syncChip(),
                worktree: session => worktreeMod.syncChip(session), scope: updateScopeUI,
            },
            hideChipsPop: (...args: Parameters<typeof hideChipsPop>) => hideChipsPop(...args),
            setStickBottom: (value) => { setStickBottom(value); },
            // 懒加载的会话要等正文读上来才找得到待答提问；已加载的立即完成。读失败就不弹（补水路径已有提示）。
            reopenPendingAsk: (session: any) => ensureSessionLoaded(session)
                .then((ok) => ok && askFacade.openLatestAsyncAsk(session), () => false),
        },
        lifecycle: {
            ensureLoaded: (session: any) => ensureSessionLoaded(session),
            touch: (id) => touchHydrated(id),
            evict: () => scheduleEvict(),
            setActive: (id, reason) => commitSessionSelection(id, reason, true), // 导航提交已核验意图
            selection: {commitSessionSelection, setActiveSessionId, invalidatePendingSwitch},
            creation: {
                makeSessionWithRoot, add: session => sessionRegistry.add(session),
                repin: session => {
                    const inherited = sessionNewData.inheritModelTarget();
                    pinSessionModel(session, inherited.profile, inherited.entry);
                },
            },
            boot: {
                dedupe: () => sessionVirgin.dedupe(), hydrate: hydrateStartupSessions,
                replay: () => {
                    if (orchestration && typeof orchestration.refreshProjections === 'function') {
                        setTimeout(() => { try { orchestration.refreshProjections(); } catch { /* 仅尽力刷新编排视图 */ } }, 0);
                    }
                },
            },
            syncWatch: (id) => syncSessionWatch(id),
            syncModel: (session: any) => syncActiveFromSession(session),
            discardVirgin: (session: any) => sessionVirgin.discardIfVirgin(session),
        },
        runtime: {
            streams, starting: id => startingTurns.has(id),
            renderWindows,
            stopGeneration: (...args: Parameters<typeof stopGeneration>) => stopGeneration(...args),
            cancelStartingTurn: (...args: Parameters<typeof cancelStartingTurn>) => cancelStartingTurn(...args),
            compactOf: (sessionId) => compactOf(sessionId),
            cancelOneShot: (...args: Parameters<typeof cancelOneShot>) => cancelOneShot(...args),
            cancelCompactPreparation: (...args: Parameters<typeof cancelCompactPreparation>) => cancelCompactPreparation(...args),
            inboxWaiters: () => inboxWaiters,
        },
        lease: {
            releaseTurn: (...args: Parameters<typeof releaseTurnLease>) => releaseTurnLease(...args),
            releaseLeaseNow: (...args: Parameters<typeof releaseLeaseNow>) => releaseLeaseNow(...args),
            ownerLabel: () => leaseOwnerLabel(),
            sameLogStat: (a: any, b: any) => sessionStore.sameLogStat(a, b),
            reloadSession: (session: any) => sessionStore.reloadSession(session),
        },
        actions: {
            switchSession: (...args: Parameters<typeof switchSession>) => switchSession(...args),
            toggleSessionPin: (...args: Parameters<typeof lifecycle.toggleSessionPin>) => lifecycle.toggleSessionPin(...args),
            renameSession: (...args: Parameters<typeof lifecycle.renameSession>) => lifecycle.renameSession(...args),
            setSessionGroup: (...args: Parameters<typeof setSessionGroup>) => setSessionGroup(...args),
            renameSessionGroup: (...args: Parameters<typeof renameSessionGroup>) => renameSessionGroup(...args),
            dissolveSessionGroup: (...args: Parameters<typeof dissolveSessionGroup>) => dissolveSessionGroup(...args),
            newSessionInGroup: (...args: Parameters<typeof lifecycle.newSessionInGroup>) => lifecycle.newSessionInGroup(...args),
            exportSession: (...args: Parameters<typeof exportSession>) => exportSession(...args),
            showSessionDiagnostics: (...args: Parameters<typeof showSessionDiagnostics>) => showSessionDiagnostics(...args),
            archiveSession: (...args: Parameters<typeof lifecycle.archiveSession>) => lifecycle.archiveSession(...args),
            deleteSession: (...args: Parameters<typeof lifecycle.deleteSession>) => lifecycle.deleteSession(...args),
            vacuumSessionArchive: (...args: Parameters<typeof sessionReload.vacuumArchive>) => sessionReload.vacuumArchive(...args),
            regenerateTitle: (s: any) => autoTitle.refreshTitle(s),
            newSession: (...args: Parameters<typeof newSession>) => newSession(...args),
            newSessionInWorkspace: (...args: Parameters<typeof newSessionInWorkspace>) => newSessionInWorkspace(...args),
            newChatSession: () => newChatSession(),
            getVisibleSessions: () => getVisibleSessions(),
            openOrchestrationTab,
        },
        host: {
            archiveNotice, turnStartFailureText: (r: any, o: any) => turnStartFailureText(r, o),
            flash: (...args: Parameters<typeof flash>) => flash(...args),
            askConfirm: (...args: Parameters<typeof askConfirm>) => askConfirm(...args),
            copyText: (...args: Parameters<typeof copyText>) => copyText(...args),
            showContextMenu,
            workspaceMenu,
            logActivity: (...args: Parameters<typeof logActivity>) => logActivity(...args),
        },
        composer: {mod: () => composerMod, slash: () => slashMod, isVirgin: (session: any) => sessionVirgin.isVirgin(session)},
        pending: {
            switchId: selection.switchId, seq: selection.seq,
            edit: {set: (edit: any) => { pendingEdit = edit; }},
        },
        queue: {message: (sid) => flushMessageQueue(sid), clear: (sid) => clearQueueForSession(sid)},
        notify: {
            badge: (...args: Parameters<typeof onSessionBadgeChange>) => onSessionBadgeChange(...args),
            sideChatHosts: (sid) => notifySideChatHosts(sid),
        },
        // 访问表 / 保护集合 / 刷新定时器归 hydration 控制器；旧存储端口（fallback / failedAt / storageFailed）归持久化控制器。
        persist: {sessions: persistence.persist, config: () => cfgWriter.save(), queueLogSave: (session: any) => queueLogSave(session)},
        isBusy: (sessionId, opts) => isSessionBusy(sessionId, opts),
        backend,
        schedule: () => scheduleMod,
        sidechat: {mod: () => sidechatMod, outlet: () => sideChatTabOutlet},
        notices: () => noticesMod,
    });
    // 解构名与搬迁前一致（下游几十处引用）：sessionListMod / sessionHistoryMod / sessionRewind / composerDrafts / sessionNav。
    const {sessionList: sessionListMod, sessionHistory: sessionHistoryMod, sessionRewind} = sessionDomain;
    const {composerDrafts, sessionNavigation: sessionNav} = sessionDomain;
    const {defaultModelEntry, defaultProfile} = sessionDomain;
    const {pushArchivedMessages, flashTurnStartFailure} = sessionDomain;
    const renderProfileSelect = () => sessionListMod.renderProfileSelect();
    const sessionActivity = (...args: Parameters<typeof sessionListMod.sessionActivity>) => sessionListMod.sessionActivity(...args);
    const setSessionUnread = (...args: Parameters<typeof sessionListMod.setSessionUnread>) => sessionListMod.setSessionUnread(...args);
    const renderSessionList = () => sessionListMod.renderSessionList();
    // 侧栏「AI 会话」面板头部的「⋯」：会话列表级操作（新建 / 自动化 / 投递 / 搜索 / 日志目录）。
    // 单条会话的置顶 / 重命名 / 分组 / 导出 / 归档 / 删除走会话条目右键菜单（showSessionMenu），不在这里。
    function showSessionListMenu() {
        if (!sessionMoreBtn || !showContextMenu) return;
        const rect = sessionMoreBtn.getBoundingClientRect();
        showContextMenu([
            {label: '新建会话', icon: 'plus', action: () => { ensureOpen(); requestNewSession(); }},
            {label: '新建会话沙盒', icon: 'circle', action: () => { ensureOpen(); newNoWorkspaceSession(); }},
            {sep: true},
            {label: '自动化（定时任务）', icon: 'lifecycle', action: () => { ensureOpen(); openSchedulesPage(); }},
            {label: '投递：发给其他会话', icon: 'forward', action: () => { ensureOpen(); openDeliverComposer(); }},
            {label: '搜索会话', icon: 'search', action: () => { ensureOpen(); if (typeof opts.onHeadSearch === 'function') opts.onHeadSearch(); }},
            {sep: true},
            {label: '打开对话日志目录', icon: 'open-folder', action: openAILogDir},
        ], rect.left - 120, rect.bottom + 4);
    }
    const clearSessionUnread = (...args: Parameters<typeof sessionListMod.clearSessionUnread>) => sessionListMod.clearSessionUnread(...args);

    const settingsDisplay = createAISettingsDisplay({
        panel, settings, opt, fonts: () => opts.fonts || {}, saveSettings,
        view: {
            applyPanelSide: () => applyPanelSide(), isOpen, renderMessages: keepScroll => renderMessages(keepScroll),
            updateSendState, positionOverlays, renderQuotaPill: () => renderQuotaPill(),
            refreshSessionRail: () => refreshSessionRail(), refreshSystemPromptEstimate: force => refreshSystemPromptEstimate(force),
        },
    });
    const {setAIChatFont, applyPanelSettings} = settingsDisplay;

    // AI 设置页 / 管理对话框 / 定时任务 / 计时器 / 模型选择器这组装配在 compose/settings-factory.ts；端口除 el / hostUi /
    // 稳定对象外全是惰性箭头或宿主提升函数——可变 let（config / chipsPopKind / 预算锚点 / floatCollapsed）走 getter。
    const bootState: {done: boolean; scope: 'unstarted' | 'sessions' | 'settings'} = {done: false, scope: 'unstarted'};

    function readSettingsSession(): ReturnType<typeof currentSession>;
    function readSettingsSession(view: 'command-grants'): {session: ReturnType<typeof currentSession>} | null;
    function readSettingsSession(view?: 'command-grants') {
        if (view === 'command-grants') return bootState.scope === 'sessions' ? {session: currentSession()} : null;
        return currentSession();
    }
    const settingsDomain = createSettingsDomain({
        hostUi: aiUiPort,
        el, panel, settings, opt, modelCatalog, backend, flash, askConfirm, openSettings,
        getConfig: () => config,
        dialogs: {open: openAIDialog, close: closeAIDialog, node: dialogNode, button: dialogButton},
        sessions: {
            isOpen, currentSession: readSettingsSession, persistSessions, switchSession, newSession,
            writeScope: (session: any, scope) => permissionState.setScope(session, scope),
            compactOf, streamOf, sendAppMessage,
            open, sessionActivity,
            sessionTitleById: (...args: Parameters<typeof sessionTitleById>) => sessionTitleById(...args),
            getSessions: () => sessionList(),
            ensureArchivedSidecar,
        },
        ui: {
            queueLogSave, emptyState, enhanceSelect,
            setMode, showNameDialog, setAIChatFont, applyPanelSettings, positionOverlays,
            showNote, setFloatCollapsed,
            getFloatCollapsed: () => !!(floatWindow && floatCollapsed),
            onUsageQuotaUpdated: () => renderStats(),
            onSummaryInvalidate: (kind: string) => summaryPanel?.invalidate(kind),
        },
        persist: {
            saveSettings, readTextFile,
            saveAIConfig,
        },
        model: {
            activeProfile, appControlOn, defaultModelEntry, defaultProfile, configForProfile,
            switchProfile, switchModel, switchGroupMember, entryOf, sessionModelRef, setReasoningLevelFor,
            applyCtxLimit, showModelListPicker, usageQuota, queryUsageForAccount,
            config: () => config,
        },
        paths: {
            openPath, aiPathKey, aiProjectRoot,
            resolveMemoryDir, getAIAppDir, getAILogRoot, openAILogDir,
        },
        skills: {
            invalidateSkillsCache, getPluginCommandClassifiers, getPluginLoadErrors,
            getSkillsCache: () => skillScan.skillsCacheFor(currentSession()),
            listSkillsRaw: (...args: Parameters<typeof listSkillsRaw>) => listSkillsRaw(...args),
        },
        security: {
            confirmFullPermission, confirmDesktopControl,
            desktopInstalled: () => toolsFunctions.desktopInstalledForUI(),
            getPermissionAudit: () => approvals.permissionAudit(),
        },
        ctx: {
            buildApiMessages, effectiveSystemPrompt, contextWindowOf, toolsTokenEstimate,
            promptById, promptTextOf, injectionStatusText, setCtxGate,
            assembleSystemContext: (...args: Parameters<typeof assembleSystemContext>) => assembleSystemContext(...args),
            workspaceContextPreview: (...args: Parameters<typeof workspaceContextPreview>) => workspaceContextPreview(...args),
            injectionPreview: (...args: Parameters<typeof injectionPreview>) => injectionPreview(...args),
            getBuildAnchor: () => contextEstimate.anchor.get(),
        },
        cross: {
            notifyFailure, wakeSessionByTimer, windowWorkspacePath, openSchedulesPage,
            toggleChipsPop: (...args: Parameters<typeof toggleChipsPop>) => toggleChipsPop(...args),
            renderChipsPop: (...args: Parameters<typeof renderChipsPop>) => renderChipsPop(...args),
            hideChipsPop: () => hideChipsPop(),
            chipsPopKind: () => chipsPopKind,
            applyTodosCollapseDefault: () => todosMod.applyDefaultCollapse(),
            localClassifier: () => ({...localClassifierMod, getSemanticReadiness: opts.getSemanticReadiness}),
            deliverAgentNotice: (...args: Parameters<typeof noticesMod.deliverAgentNotice>) => noticesMod.deliverAgentNotice(...args),
            getAttachments: (...args: Parameters<typeof getAttachments>) => getAttachments(...args),
        },
    });
    const advisorPicker = createAIAdvisorPicker({chip: el.advisorChip, currentSession, config: () => config,
        mainModel: sessionModelRef, isBusy: id => isSessionBusy(id), persist: () => { persistSessions(); }});
    // 转发别名改由工厂返回（名字逐字保留）；commandApprovalRules 是构造期属性快照，取值时机不变。
    const {
        settingsDialog: settingsMod, schedule: scheduleMod, timer: timerMod,
        modelPicker: pickerMod, manageDialogs: dialogsMod,
        renderApprovedSettings, renderPermissionSettings, renderPreferenceSettings,
        aiAddUnique, commandRulesFor, addProjectRule, setSettingsStatus,
        refreshSettingsPane, renderPresetSelect,
        refreshPromptSettings, renderModelList, refreshUsageLine, closeModelEditor, bindSettingsPane,
        isPathApproved, addCommandApprovalRule, matchCommandApproval, projectRulesPath, hasProjectScope,
        ensureProjectRules, refreshChatSettings, refreshMemoryPath, providerLabelFor,
        commandApprovalRules,
        renderScheduleSettings, openScheduleEditor, aiDelay, handleScheduleFire,
        showPromptDialog, showMemoryDialog, showSkillsDialog, updateCtxBanner,
        showArchivedDialog, estimateCurrentTokens,
    } = settingsDomain;

    // 任务提醒域（ai-reminders.js）：自带按钮与弹层，挂在面板标题栏；数据存 session.reminders
    remindersMod.mount();
    // reminder_* 工具改完清单后同步徽标与弹层（非当前会话时跳过，切回时由 switchSession 刷新）
    function syncRemindersUI(session: any) {
        if (session && currentSession() === session) remindersMod.refresh();
    }

    // 隔离 worktree 域（ai-worktree）：工具执行 / 会话态 / 胶囊 / 启动 reconcile，装配在 compose/tools-factory.ts；
    // requestPatchApproval / patchResultText 构造于本模块之后，一律惰性转发。
    const worktreeMod = createWorktreeModule({
        backend,
        onChipSync: () => summaryPanel?.invalidate('worktree'),
        scope: {
            rootOf: (session: any) => sessionScopeRoot(session),
            current: currentSession,
            currentOf: currentScopeOf,
            snapshotRules: (session: any) => ensureProjectRules(true, session),
            snapshotDirty: opts.isFileDirty,
        },
        session: {
            list: () => [...sessionList(), ...sideDrafts.values()],
            // 子代理模块此时尚未构造：惰性箭头
            subWorktrees: (...args: Parameters<typeof subagentsMod.worktreeNamesForSession>) => subagentsMod.worktreeNamesForSession(...args),
        },
        persist: {sessions: persistSessions, approvalMutation: (...args: Parameters<typeof persistApprovalMutation>) => persistApprovalMutation(...args)},
        approval: {patch: (...args: Parameters<typeof requestPatchApproval>) => requestPatchApproval(...args), worktree: (...args: Parameters<typeof requestWorktreeApproval>) => requestWorktreeApproval(...args)},
        events: {
            recordTool: (...args: Parameters<typeof recordWorktreeToolEvent>) => recordWorktreeToolEvent(...args),
            patchResultText: (...args: Parameters<typeof patchResultText>) => patchResultText(...args),
            recordChange, notifyFileChanged,
            refreshToolWrap: (...args: Parameters<typeof refreshToolWrap>) => refreshToolWrap(...args),
            toolHalted: (...args: Parameters<typeof toolHalted>) => toolHalted(...args),
        },
        ui: {flash, isRunning: (sessionId) => isSessionBusy(sessionId)},
        logPermission,
        paths: {join: (...args: Parameters<typeof aiJoinPath>) => aiJoinPath(...args)},
        dialogs: {open: openAIDialog, close: closeAIDialog, node: dialogNode, button: dialogButton},
        dom: {dialog: el.dialog, chipWorktree: el.chipWorktree, worktreeToggle: el.worktreeToggle},
    });
    worktreeMod.mountChip();
    worktreeMod.pruneStartup();

    timerMod.syncFromBackend();
    // 头部定时任务胶囊初查（无启用任务时保持隐藏）
    scheduleMod.renderChip();

    // 生图/视频生成任务运行时（ai-gen-jobs.ts）：v3 走能力槽后端（通常是 HTTP 工具桥），
    // 同步后端直接返回 files，异步后端返回 jobId 并轮询 <tool>__status。
    // 工具卡刷新与完成唤醒经回调进本域（wakeSessionByGenDone 走 ai-agent-notices 信箱）。
    let genCallTool: ((backend: any, input: any, ctx?: any) => Promise<any>) | null = null;
    const genJobsMod = createAIGenJobs({
        callTool: (backendRef: any, input: any, ctx: any) => {
            if (!genCallTool) throw new Error('生成执行通道尚未就绪');
            return genCallTool(backendRef, input, ctx);
        },
        onJobUpdate: (job) => {
            const owner = sessionById(job.sessionId);
            if (owner && job.toolMessage) refreshToolWrap(owner, job.toolMessage);
        },
        onJobDone: (job) => {
            Promise.resolve(wakeSessionByGenDone(job)).catch((e) => {
                const detail = errText(e);
                flash('生成任务通知失败：' + detail, true);
                // A 级：生成任务完成/失败没通知到会话，用户看不到产物或失败原因。
                notifyFailure('生成任务通知失败', detail, {key: 'gen-notify', kind: 'error'});
            });
        },
    });

    // 端侧命令分类器：内置线性模型（懒加载权重）+ 插件分类器聚合、失败熔断、个性化学习。
    // 纯离线；只产出危险概率，判定在 approveCommandForRun 按严格度阈值完成。
    const localClassifierMod = createAILocalClassifier({
        getBackend: () => backend,
        getAIAppDir,
        readTextFile,
        getConfig: () => config,
        getPluginClassifiers: getPluginCommandClassifiers,
        getSemanticReadiness: opts.getSemanticReadiness,
        flash,
    });

    // 计时器到点：向启动它的会话注入系统消息并唤醒一轮（与定时任务同一投递通道）。正计时停止通知的抑制表：AI 用 stop_timer
    // 工具停止时，工具结果已带时长文本，广播回来的 ai-timer-stopped 不再重复投系统消息（用户手动停止才投）。
    // AP-15d：Set 连主人一起交给 timer-bundle 的 createCountupStopSuppressor()——工具侧（stop_timer）与事件侧（handleTimerEvent）共享**同一个实例**，不再是闭包里的裸 Set。
    const countupStopSuppressor = createCountupStopSuppressor();

    // 三路后台唤醒（正计时停止 / 计时器到点 / 生成完成）共用 session/ai-session-wake.ts：找会话 → 归档恢复 → 跨工作区拦截只有一份；
    // 事件文案、回执提示、notifyFailure 的 key 仍按各路原样由模块产出（产品语义，不是样板）。deps 全惰性箭头。
    const wake = createAISessionWake({
        sessionList: () => sessionList(),
        persistSessions: () => persistSessions(),
        renderSessionList: () => renderSessionList(),
        deliverAgentNotice: (...args: Parameters<typeof deliverAgentNotice>) => deliverAgentNotice(...args),
        flash: (...args: Parameters<typeof flash>) => flash(...args),
        notifyFailure: (...args: Parameters<typeof notifyFailure>) => notifyFailure(...args),
        isMultiWorkspace: () => isMultiWorkspace(),
        windowWorkspace: () => windowWorkspacePath(),
        workspaceKey: (path: any) => aiWorkspaceKey(path),
        marksText: (info: any) => timerMarksText(info),
    });

    // 三路唤醒保留**函数声明**：settings-factory 的 cross.wakeSessionByTimer 在更早的端口字面量里
    // 按名取值，提升语义是它被提前引用的前提（改 const 会在那一行命中 TDZ）。
    function wakeSessionByCountupStop(sessionId: any, info: any) {
        return wake.countupStop(sessionId, info);
    }

    function wakeSessionByTimer(payload: any) {
        return wake.timerFired(payload);
    }

    function wakeSessionByGenDone(job: any) {
        return wake.genDone(job);
    }

    // 空态与拒载卡片归 chat/ai-chat-placeholders.ts（纯 DOM 构造，给定状态返回子树）；两个同名函数是提升转发。
    const chatPlaceholders = createAIChatPlaceholders({
        dom: {create: (tag: any) => document.createElement(tag)},
        ui: {openSettings: (pane) => openSettings(pane), assistantName: () => assistantName()},
        recovery: {
            retryTidy: (session: any) => sessionReload.retryTidy(session),
            forceLoad: (session: any) => sessionReload.forceLoad(session),
        },
    });

    function emptyState(kind: any) {
        return chatPlaceholders.emptyState(kind);
    }

    // 归档分页的缓存与读取归 session/ai-archive-pages.ts：同一页并发共享在途 Promise（否则第二个调用会拿到空快照）。
    // 归档侧车每页条数（vacuum 后正文只存 sidecar，「更多」按钮就地追加）。
    const AI_ARCHIVE_SIDECAR_PAGE = 100;

    const archivePages = createAIArchivePages({
        readPage: (id, offset, limit) => sessionStore.readArchivePage(id, offset, limit),
        limits: { pageSize: AI_ARCHIVE_SIDECAR_PAGE },
        canRead: () => !!backend.AISessionReadArchive,
        sessions: {
            isOpen: () => isOpen(),
            currentId: () => currentSession()?.id || '',
            canEvict: id => {
                const session = sessionById(id);
                return !session || (sessionStore.canStub(session) && !hydration.protectedIds().has(id));
            },
        },
        ui: {renderMessages: (keepScroll) => renderMessages(keepScroll)},
    });

    function ensureArchivedSidecar(session: any) {
        return archivePages.ensure(session);
    }

    function renderLoadFailureCard(session: any) {
        return chatPlaceholders.loadFailureCard(session);
    }

    // toast 出口收敛（onTidy 回调与重试整理共用同一文案与 key 去重）。
    // no-op（另一窗口已整理过：movedArchived=0 且未重写）不弹——「归档 0 条、300→300 MB」只会误导。
    function onTidyToast(id: any, result: any) {
        try {
            const moved = Math.max(0, Number(result && result.movedArchived) || 0);
            if (!moved && !(result && result.changed)) return;
            const before = Math.max(0, Number(result && result.beforeBytes) || 0);
            const after = Math.max(0, Number(result && result.afterBytes) || 0);
            const mb = (bytes: any) => Math.max(1, Math.round(bytes / (1024 * 1024)));
            notifyFailure('会话已自动整理', '归档 ' + moved + ' 条移入侧车，正文 ' +
                mb(before) + '→' + mb(after) + ' MB；可正常继续对话。',
                {key: 'session-tidy:' + id, kind: 'info'});
        } catch {}
    }


    // ---------- 渲染目标（多宿主） ----------
    // 内容区「支线对话」标签页复用面板的渲染函数，但不能让它们写到面板的消息区里。实现在 chat/ai-transcript-view.ts（提交 7）：
    // renderTarget / lastRenderedId / 全量重绘与「面板外壳单例只在 forPanel 时刷新」的判定都收在那一个工厂里。deps 一律惰性箭头
    // ——这里的多数依赖是闭包靠后的 const（渲染器 / 接管区 / 滚动）。

    function msgHost() {
        return transcriptView.msgHost();
    }
    // 重绘消息区。forceFull 跳过增量判定（原地编辑那轮 DOM 还挂着编辑器，增量 keep 会留下节点）；其余调用走正常增量。
    function renderMessages(keepScroll?: any, forceFull?: any) {
        return transcriptView.renderMessages(keepScroll, forceFull === true);
    }
    // 内容区「支线对话」标签页的渲染入口：宿主给容器，面板用自己的渲染函数画进去。
    // 不调 renderMessages 外壳——那会顺手刷新面板的结构面板与大纲，跟这个会话无关。
    function renderSideChatInto(root: any, sessionId: any, keepScroll?: any) {
        return preserveEdit(root, () => transcriptView.renderSideChatInto(root, sessionId, keepScroll));
    }

    // ---------- 支线对话标签页的桥（状态 / 发送 / 停止 / 胶囊 / 会话切换通知） ----------
    // 标签页是「另一个视图」，但会话状态、流、审批登记表都在面板闭包里：桥只做薄转发，不复制任何状态。实现在
    // chat/ai-sidechat-bridge.ts（AP-4b 拆出）；deps 全用惰性箭头（被注入的多数是闭包里靠后的 const：sessionUsageTotals / takeoverMod / 各渲染器）。
    const sideChatBridge = createAISideChatBridge({
        sessionById: (id) => sessionById(id),
        currentSession: () => currentSession(),
        streamOf: (id) => streamOf(id),
        compactOf: (id) => compactOf(id),
        submit: (session,text,extra)=>submitText(text,null,extra), onOverBudget:s=>maybeAutoCompact(s),
        stopGeneration: (live: any) => stopGeneration(live, true),
        bgJobEntries: () => subagentsMod.bgJobEntries(),
        activeSubCount: id => activeSubCount(id),
        timerMod: () => timerMod,
        ensureOpen: () => ensureOpen(),
        el: () => el,
        toggleChipsPop: (kind, chip) => toggleChipsPop(kind, chip),
        switchSession: (id, reason) => switchSession(id, reason),
        promoteSideChat: (session: any) => promoteSideChat(session),
        takeoverMod: () => takeoverMod,
        handleMessageClick: (e, session) => handleMessageClick(e, session),
        desktopActive:s=>desktopMod.activeOn(s),
        sessionUsageTotals: (session) => sessionUsageTotals(session),
        estimateCurrentTokens: (session) => estimateCurrentTokens(session),
        // 支线 /compact：生成中登记排队（轮末由同一条收尾消费），否则立即压缩。
        // flashNotify 保留给立即执行路径（发起方不在面板里，提示走全局 toast）。
        startCompact: (options: any) => turnDomain.requestCompactSmart(options, {
            session: options && options.session,
            toggle: false,
        }),
        clearCurrentSession: (session) => clearCurrentSession(session),
        contextSummaryText: (session) => contextSummaryText(session),
        flash: (message, isError) => flash(message, isError),
    });


    // ---------- 中断回合横幅（进程被外部强杀的善后） ----------
    // 重建脚本 / 任务管理器杀进程时，在飞的回合没有收尾路径：meta.turnInFlight 残留，JSONL 停在「工具已执行完 / 用户消息已落盘」。
    // 横幅把这件事告诉用户并给一键续跑，不再是「莫名停止」。横幅本身不落盘（JSONL 历史保持追加式真源），显隐走内存态。
    // 渲染与续跑话术在 chat/ai-interrupt-banner.ts（AP-4a 拆出）；「继续回合」的收口留本文件（忙判定 / 重绘 / 用户可见失败的 flash），横幅点按经 deps 回调进来。
    const interruptBannerMod = createAIInterruptBanner({
        compact: {active: s => currentSession() === s && !isSessionBusy(s.id, {includeCompactStarting: true}), compact: opts => startCompact(opts),
            start: startSessionTurn, model: showModelPicker, failure: flashTurnStartFailure, resumeQueue: id => queueMod.resumeQueue(id)},
        persistSessions: () => persistSessions(),
        resumeInterruptedTurn: (session) => resumeInterruptedTurn(session),
    });
    const appendInterruptedTurnNotice = (...args: Parameters<typeof interruptBannerMod.appendInterruptedTurnNotice>) => interruptBannerMod.appendInterruptedTurnNotice(...args);

    async function resumeInterruptedTurn(session: any) {
        if (!session) return;
        if (isSessionBusy(session.id, {includeCompactStarting: true})) return;
        session._interruptNotice = false;
        if (isOpen() && currentSession() === session) renderMessages(true);
        try {
            // 续跑指令是应用代按「继续回合」发出的，不是用户手打的：走「应用消息」卡片展示，
            // 模型收到的是同一段续跑话术（AI_INTERRUPT_RESUME_PROMPT）。
            const result = await sendAppMessage({
                kind: 'interrupted',
                label: '中断续跑',
                content: AI_INTERRUPT_RESUME_PROMPT,
            });
            if (!result) {
                flash('中断回合续跑失败，请稍后再试', true);
            }
        } catch (e) {
            // 不能吞：用户点的是「恢复生成」，失败必须让他知道，否则红条已收、界面无变化， 看起来像"点了没反应"。
            flash('恢复生成失败：' + errText(e), true);
        }
    }

    // 优雅退出（--quit）的窗口侧结算：停掉本窗口全部在飞回合与压缩（走既有 stopGeneration
    // 收口：工具卡标中断、终态落盘、释放租约），等写队列排空后由 main.js ack 给 Go。
    async function settleForShutdown() {
        try { goalRuntime.dispose(); } catch (e) { console.warn('持续目标释放失败', e); }
        for (const id of desktopMod.snapshot().sessions) releaseDesktopControl({id});
        selection.dispose();
        try { hydration.dispose(); } catch {}
        archivePages.dispose();
        try { cancelOneShot(); } catch {}
        // 未结算的提问先归还：工具 Promise 不能悬空，消息里也不能留「等待用户回答…」——
        // 退出后这些请求不会再有人回答，留着只会变成重启后的过期卡。
        try { askFacade.cancelAll('应用正在退出，未回答的提问已取消'); } catch {}
        const ids = [];
        for (const stream of Array.from(streams.values())) {
            ids.push(stream.sessionId);
            try { stopGeneration(stream, false); } catch {}
        }
        // stopGeneration 的兜底 finishStream 挂在 1.2s 定时器上；等全部收尾再排空写队列。
        // Go 侧另有 6s 总超时，这里拖再久也不会卡死退出。
        const deadline = Date.now() + 2400;
        while (anyStreaming() && Date.now() < deadline) {
            await new Promise((resolve: any) => setTimeout(resolve, 100));
        }
        if (sessionStore && typeof sessionStore.whenIdle === 'function') {
            for (const id of ids) {
                try { await sessionStore.whenIdle(id); } catch {}
            }
        }
        advisorPicker?.dispose();
        summaryPanel?.dispose();
        inputBindings.dispose();
        composerExpand.dispose();
        settingsControls.dispose();
        settingsDisplay.dispose();
        settingsLifecycle.dispose();
        viewport.dispose();
        messageHosts.dispose();
        clearAppMessages();
    }


    // 思考链（aiThinkKey / 贴底 / 滚动绑定 / 思考体）在 chat-factory；这里保留同名函数声明作薄转发——
    // 函数声明的提升语义正是它敢在更早处被引用的原因。
    function renderThinkBody(body: any, message: any, streaming: any) {
        return chatDomain.renderThinkBody(body, message, streaming);
    }

    const {renderMessage, showImagePreview, openWidgetFullscreen, closeHostLightbox,
        enhanceAIFileRefs, resolveAIImages, forgetAppMessages, clearAppMessages} = createAIMessageContent({
        images: {
            backend, sessions: {current: currentSession, byId: id => sessionById(id)},
            readRootsOf, approvedReadRoots: () => config.approvedReadRoots,
        },
        files: {getWorkspaceContext: () => getWorkspaceContext(), aiResolveScopePath: (path, session, purpose) => aiResolveScopePath(path, session, purpose),
            // 限定名的反查要会话根（成员快照按主目录索引）
            scopeRootOf: (session: any) => sessionScopeRoot(session)},
        preview: {
            panel: () => panel, flash: (message, error) => flash(message, error),
            openAIDialog: (title, nodes, buttons) => openAIDialog(title, nodes, buttons),
            closeAIDialog: () => closeAIDialog(), dialogButton: (label, kind, onClick) => dialogButton(label, kind, onClick),
        },
        documents: {openAttachmentDoc: item => openAttachmentDoc(item), openTargets: openTargets ? targets => openTargets(targets) : undefined},
        cards: {
            renderChangesSummaryCard: (message, session) => renderChangesSummaryCard(message, session),
            renderToolMessage: (wrap, message, options, session) => renderToolMessage(wrap, message, options, session),
            updateAssistantElement: (wrap, message, streaming, options) => updateAssistantElement(wrap, message, streaming, options),
            appendActions: (wrap, message, index, session, target) => appendActions(wrap, message, index, session, target),
            msgHost, assistantName: () => assistantName(), openVirtualDoc, settings,
            // 来源会话跳转（跨会话用户消息标签 / 会话投递应用卡片共用）：走切会话唯一入口 switchSession。
            openSession: (id: string) => { void switchSession(id, 'source-link'); },
            sessionInfo: (id: string) => {
                const session = sessionById(id);
                return session ? {title: session.title || '', archived: !!session.archivedAt} : null;
            },
        },
        markdown: text => renderMarkdown(text),
    });



    // 看板娘文案池与轮换索引见 ai-mascot-phrases.ts（纯逻辑 + 单测护栏），此处只做接线。

    // 当前流的工作阶段：等待审批/回答 > 工具执行 > 思考 > 作答 > 往返等待。流式状态条的 ticker 与阶段文案
    // （AP-17f 拆到 chat/ai-stream-ticker.ts）：ticker 句柄随模块走，宿主只留两个薄转发（渲染时启动、轮结束时收掉）。
    const ensureProcessTicker = (...args: Parameters<typeof streamTickerMod.ensureProcessTicker>) => streamTickerMod.ensureProcessTicker(...args);
    const stopProcessTicker = (...args: Parameters<typeof streamTickerMod.stopProcessTicker>) => streamTickerMod.stopProcessTicker(...args);

    // 工具卡 / 审批卡的文字层（AP-17b 拆到 tools/ai-tool-card-text.ts，零 deps）：参数摘要 / 工具状态 / 待审批占位条 /
    // 审批来源标签全部由模块提供，ai-tool-cards.ts 仍经下面这四个绑定取用（ctx 形状不变）。
    const toolCardText = createAIToolCardText();
    const toolArgsSummary = (...args: Parameters<typeof toolCardText.toolArgsSummary>) => toolCardText.toolArgsSummary(...args);
    const toolStateText = (...args: Parameters<typeof toolCardText.toolStateText>) => toolCardText.toolStateText(...args);
    const renderPendingApprovalPlaceholder = (...args: Parameters<typeof toolCardText.renderPendingApprovalPlaceholder>) => toolCardText.renderPendingApprovalPlaceholder(...args);
    const approvalTraceNote = (...args: Parameters<typeof toolCardText.approvalTraceNote>) => toolCardText.approvalTraceNote(...args);

    // 消息区操作按钮：渲染（appendActions）与点击分发（handleMessageClick）在同一个模块里
    // ——按钮改名而点击分支没跟，表现为点了没反应，所以两者必须成对存在。

    function appendActions(wrap: any, message: any, index: any, session: any, target: any) {
        return messageActions.appendActions(wrap, message, index, session, target);
    }


    // ---------- 用量 UI 域（阶段 3 拆出：ai-usage-ui.js） ---------- 本轮用量浮层 + 统计行弹层（会话 / tokens）搬进模块；
    // ctx 弹层正文（renderCtxPopover） 依赖面板闭包（系统上下文组装 / 记忆缓存 / 附件），留守并经 ctx 注入。
    // 下方别名让 既有调用点（渲染 / 事件绑定）零改动。
    const usageMod = createAIUsageUI({
            ui: aiUiPort,
        el,
        currentSession,
    });
    const closeTurnUsagePop = (...args: Parameters<typeof usageMod.closeTurnUsagePop>) => usageMod.closeTurnUsagePop(...args);
    const showTurnUsagePop = (...args: Parameters<typeof usageMod.showTurnUsagePop>) => usageMod.showTurnUsagePop(...args);
    const hideStatsPops = (...args: Parameters<typeof usageMod.hideStatsPops>) => usageMod.hideStatsPops(...args);
    const hideCtxPop = (...args: Parameters<typeof usageMod.hideCtxPop>) => usageMod.hideCtxPop(...args);
    const positionStatsPop = (...args: Parameters<typeof usageMod.positionStatsPop>) => usageMod.positionStatsPop(...args);
    const toggleStatsPop = (...args: Parameters<typeof usageMod.toggleStatsPop>) => usageMod.toggleStatsPop(...args);
    const toggleCtxPop = (...args: Parameters<typeof usageMod.toggleCtxPop>) => usageMod.toggleCtxPop(...args);
    const sessionUsageTotals = (...args: Parameters<typeof usageMod.sessionUsageTotals>) => usageMod.sessionUsageTotals(...args);


    // 早于 usageMod 创建的聊天域只持有延迟定位端口。
    const viewport = createAIMessageViewport({
        outline: {
            currentSession, sidecarStateOf: id => archivePages.stateOf(sessionById(id)),
            onPanelStateChange, renderWindowState, renderWindows, renderMessages,
        },
        layout: {
            nodes: () => ({el, panel}),
            overlay: {statsPopKind: () => usageMod.openStatsPopKind(), positionStatsPop},
        },
        railEnabled: () => settings.aiSessionRail === true,
    });
    const {scheduleOutlineSync, notifyStructure, jumpToSessionMessage, refreshSessionRail,
        scrollToBottom, messagesBottomGap, updateScrollButton} = viewport;
    function positionOverlays() { viewport.positionOverlays(); }

    // ---------- 上下文估算 ----------

    // 预算锚点由 contextEstimate 唯一持有；附件 / 组装器 / 工具表在后面才初始化，惰性取用。
    const contextEstimate = createAIContextBudget({
        getSettings: () => settings, contextWindowOf, cache: promptSvc, modelOf: session => entryOf(session)?.model,
        tools: session => toolsForScope(currentScopeOf(session), !!session?.planMode, session),
        sessions: {current: currentSession, byId: sessionById, busy: id => isSessionBusy(id)},
        view: {
            isOpen, disposed: selection.seq.disposed, attachments: () => getAttachments(),
            assemble: (session, attachments) => opts.contextAssemblyV3 === true
                ? systemCtxMod.previewSystemContext(session, attachments) : assembleSystemContext(session, attachments),
            refresh: updateContextCount,
        },
    });

    function buildApiMessages(session: any, endIndex: any, systemText: any) {
        return contextEstimate.buildApiMessages(session, endIndex, systemText);
    }
    function toolsTokenEstimate(session: any) { return contextEstimate.toolsTokenEstimate(session); }
    function refreshSystemPromptEstimate(force?: boolean) { return contextEstimate.refreshSystemPromptEstimate(force); }

    // ---------- Composer 统计行 / 上下文弹层 ----------

    function updateContextCount() {
        // 横幅与统计读的是同一刻的会话和附件；只在这次同步刷新中共享估算。
        renderStats(updateCtxBanner());
    }

    // aiFormatCompactTokens / aiFormatExactCount / aiFormatCompactDuration 收编进 ai-usage-ui.js（import 进来，调用点零改动）。



    const statsPopEl = (...args: Parameters<typeof usageMod.statsPopEl>) => usageMod.statsPopEl(...args);

    // ctx 弹层的渲染世代仍在 ai/core/ai-seq.ts（nextCtxPopGeneration / isCurrentCtxPopGeneration）。

    // ctx 弹层的两帧渲染（renderCtxPopover）在 chat-factory：seq / 会话 id 双重校验与 paintCtxPop 同在一处；
    // 这里保留同名函数声明作薄转发（提升语义，运行期才调用）。
    async function renderCtxPopover(refreshSystem: any) {
        return chatDomain.renderCtxPopover(refreshSystem);
    }

    // ---------- 路径 / 记忆 / 技能 ----------

    // aiNormalizePath / aiWorkspaceKey 已移到 ai-session-scope.js（经上方 import 别名沿用原名）：会话工作区归一与 Go 侧分桶哈希
    // （WorkspaceBucketKey）共用同一语义，哈希向量测试两端各锁一遍（test/ai/ai-session-scope.test.ts ↔ sessionstore_test.go）。

    function aiPathDir(value: any) {
        return aiTextOf(value).replace(/[\\/][^\\/]*$/, '');
    }

    function aiIsAbsolutePath(value: any) {
        const text = aiTextOf(value);
        return /^[A-Za-z]:[\\/]/.test(text) || text.startsWith('/') || text.startsWith('\\\\') || text.startsWith('mock://');
    }

    function aiJoinPath(root: any, rel: any) {
        const base = aiTextOf(root).replace(/[\\/]+$/, '');
        if (!rel || rel === '.') return base;
        if (aiIsAbsolutePath(rel)) return rel;
        const useBackslash = base.includes('\\') && !base.startsWith('mock://');
        return base + (useBackslash ? '\\' : '/') + String(rel).replace(/^\.?[\\/]+/, '');
    }

    // 「这个会话的项目根」（记忆 / 技能 / 项目规则 / AGENTS.md 共用）。
    // sessionOverride 可选（批次 E）：会话自己的 workspace 优先，会话可能属于别的仓库， 也可能是无工作区会话的沙盒。
    // 无会话根时保持旧的三级回落（窗口工作区 → 活动文件 父目录 → getScopeRoot），老宿主 / 面板未初始化时行为不变。
    function aiProjectRoot(sessionOverride?: any) {
        const session = sessionOverride || currentSession();
        const root = sessionScopeRoot(session);
        if (root) return root;
        // noWorkspace 会话：根**只有会话沙盒一个来源**。沙盒尚未就绪（首次 IPC 在飞 / 刚失败）或取不到时必须返回空、
        // 让调用方按「无根」处理，**绝不能**回落到窗口工作区——否则记忆 / 项目规则 / AGENTS.md 会落进真实仓库（独立审查 🔴）。
        if (session && session.noWorkspace === true) return '';
        // harness 窗口下「无会话根」是确定结论（scopeRootOf 第 3 步），不许再用窗口工作区 /
        // 活动文件目录补齐——否则 AGENTS.md / 记忆 / 项目规则会读错仓库（方案核心设计 §1）。
        if (isMultiWorkspace()) return '';
        const context = getWorkspaceContext() || {};
        const workspace = aiTextOf(context.workspaceFolder);
        if (workspace) return workspace;
        if (context.activeFile && context.activeFile.path) return aiPathDir(context.activeFile.path);
        return getScopeRoot() || '';
    }

    // ---- 计划落盘（批准时写 <工作区>/.cadt/plan/plan-<会话id>.md；未批准不落盘） ----
    // 路径由会话推导（ai-plan-file.js）：同一会话永远覆盖同一个文件，继续规划的修订轮
    // 自然演进同一份文档；正文来自 session.activePlan.markdown（计划唯一真源）。

    // 计划文件被「设置 → 存储与清理 → 计划文件」删掉后的收尾（ai/session/ai-plan-cleanup.js）：
    // 本窗口会话清 activePlan（主路径），全员写墓碑（跨窗口兜底，防 openPlan 补写复活）。
    const planCleanupMod = createAIPlanCleanup({
        sessions: () => sessionList(),
        persistSessions: () => persistSessions(),
        backend: () => backend,
        flash: (message: any, isError: any) => flash(message, isError),
    });

    // 计划文件的定位 / 落盘 / 打开归 session/ai-plan-io.ts：根优先会话记下的工作区、原子写失败降级 SaveFile、
    // 墓碑拦下的计划不复活。三个同名函数是提升转发（openPlan 被工具卡宿主按名取用，批准路径用后两个）。
    const planIo = createAIPlanIo({
        sessions: {current: () => currentSession()},
        paths: {
            projectRoot: (session: any) => aiProjectRoot(session),
            join: (root, rel) => aiJoinPath(root, rel),
            normalize: (path) => aiNormalizePath(path),
            dataRoot: (session: any) => {
                const root = aiTextOf(session && session.workspace) || aiProjectRoot(session);
                return root ? workspaceDataRoot(backend, root) : Promise.resolve('');
            },
        },
        cleanup: {
            blocksOpen: (clearedAt: any, plan: any) => planCleanupMod.blocksOpen(clearedAt, plan),
            clearedAt: (id) => planCleanupMod.planClearedAt(id),
        },
        io: {
            ensureDir: backend.AIEnsureDir ? (dir: any) => backend.AIEnsureDir(dir) : null,
            save: (backend.SaveFileAtomic || backend.SaveFile)
                ? (abs: any, body: any) => (backend.SaveFileAtomic || backend.SaveFile)(abs, body, 'lf', false, 'utf-8')
                : null,
            stat: backend.GetFileStat ? (abs: any) => backend.GetFileStat(abs) : null,
        },
        open: {
            file: (abs) => openPath(abs),
            virtualDoc: openVirtualDoc ? (name: any, text: any, opts: any) => openVirtualDoc(name, text, opts) : null,
        },
        ui: {flash: (text, isError) => flash(text, isError), fileChanged: (abs) => onFileChanged(abs)},
        persist: {sessions: () => persistSessions()},
    });

    function planFileTarget(sessionOverride: any) {
        return planIo.targetOf(sessionOverride);
    }

    function writePlanFile(target: any) {
        return planIo.write(target);
    }

    function openPlan(sessionOverride: any) {
        return planIo.open(sessionOverride);
    }

    function windowWorkspacePath() {
        const context = getWorkspaceContext() || {};
        const folder = aiTextOf(context.workspaceFolder);
        if (folder) return aiNormalizePath(folder);
        if (context.activeFile && context.activeFile.path) {
            return aiNormalizePath(aiPathDir(context.activeFile.path));
        }
        return '';
    }

    function sessionWorkspacePath(session: any) {
        return session && session.workspace ? aiNormalizePath(session.workspace) : '';
    }

    // 「关闭工作区」隐藏集合：会话列表 / 会话间投递选址 / 工作区收养三处统一走这里，避免「列表里没有、却从别处被切进去」
    // 的不一致。getHiddenKeys 是活引用，广播更新后下次调用即生效；未关联工作区会话（key 为空）恒保留。
    function getVisibleSessions() {
        return visibleSessions(sessionList(), getHiddenKeys(), (session: any) => aiWorkspaceKey(sessionWorkspacePath(session)));
    }

    // 「视图根」：新建会话 / 复用空会话时用来决定「这条新会话属于谁」的根。单工作区 = 窗口工作区（既有语义，行为不变）。
    // 多工作区 = 面板当前聚焦会话的工作区（宿主经 opts.getViewRoot 注入 lastFocusedRoot）——缺了它，多工作区下新建会话的
    // workspace 为空，会让视图跳到「无工作区」把树清掉，而且新会话没有根、AI 工具直接不可用。
    // 注意与 windowWorkspacePath 的分工：那个是 activeSessionByWorkspace 的 key，多工作区必须恒空（否则会话切换↔key 变化成环）；这里只用于「新建给谁」。
    function viewRoot() {
        if (isMultiWorkspace() && typeof opts.getViewRoot === 'function') {
            return aiNormalizePath(aiTextOf(opts.getViewRoot())).replace(/\/+$/, '');
        }
        return windowWorkspacePath();
    }

    // ---- 会话根（AI 作用域的唯一取根入口）----
    // 工具路径按**会话根**：会话自己的 workspace → 会话沙盒 → （harness 未绑定会话无根）→ 窗口工作区 / 活动文件父目录。
    // 四步顺序与纯函数见 ai-session-scope.js 的 scopeRootOf。非 AI 的 UI 逻辑（树根 / 标题 / Git / 浮窗根）
    // 继续用 getScopeRoot()，不要全局替换。
    function getWindowWorkspaceForScope() {
        return (getWorkspaceContext() || {}).workspaceFolder || '';
    }

    // 返回的是**活动文件路径**（不是目录）：scopeRootOf 内部按 activeFileDir() 折算目录。
    // 沿用任务书的函数名（getActiveFileDirForScope），语义以本注释为准—— 见 .cadt/tmp/agent-host-platform/STATUS.md 偏离说明 1。
    function getActiveFileDirForScope() {
        const active = (getWorkspaceContext() || {}).activeFile;
        return (active && active.path) || '';
    }

    // 会话沙盒（noWorkspace 的根 = <appData>/ai-workspaces/<sessionId>；Go 侧校验 id、建目录、首次落礼仪 AGENTS.md）。
    // 结果按 sessionId 缓存（取根是同步高频路径，过 IPC 太贵），但**失败不永久缓存**：5 秒后才允许重试，
    // 否则该会话在本次运行内永远没有沙盒根。解析与缓存策略在 session/ai-backing-workspace.ts。
    const backingWsMod = createAIBackingWorkspace({backend: () => backend});
    const sessionBackingWorkspace = (session: any) => backingWsMod.sessionBackingWorkspace(session);

    function sessionScopeRoot(session: any) {
        const root = scopeRootOf(session || currentSession(), {
            windowWorkspace: getWindowWorkspaceForScope(),
            activeFileDir: getActiveFileDirForScope(),
            // harness 窗口标记由 bridge-ui 启动时设置（--harness 窗口不恢复工作区）
            isHarness: !!isMultiWorkspace(),
            backingWorkspaceOf: (s: any) => sessionBackingWorkspace(s),
        });
        // 数据目录未确认时先问一次宿主（仅缓存未命中才走 IPC）：.cadt/... 必须按已确认的
        // 数据根改指，凭猜测落点等于把工作区数据写回项目目录。
        if (root) void warmWorkspaceDataRoot(root);
        return root;
    }

    // 当前会话的根（供宿主 / 其它域取根，如 main.js 的 watcher 换根）。
    // 面板未初始化时不在这里暴露；调用方按「空 = 回落旧行为」处理。
    function currentSessionScopeRoot() {
        return sessionScopeRoot(currentSession());
    }

    // 数据目录确认：缓存命中直接用；缓存失效（配置变更 / 切换工作区）时向宿主重新确认。
    // 宿主拒绝 / 迁移中 / 配置损坏 → 抛错（写侧 fail-closed），绝不悄悄落回项目目录。
    async function ensureWorkspaceDataRoot(root: string): Promise<string> {
        if (!root) return '';
        if (workspaceDataRootState(root) !== 'unresolved') return workspaceDataRootSync(root);
        return workspaceDataRoot(backend, root, {fresh: true});
    }

    // 预热：会话根确定后问一次宿主（仅缓存未命中才走 IPC）。.cadt/... 的路径按已确认的
    // 数据根改指，猜测落点等于把数据写回项目目录。
    function warmWorkspaceDataRoot(root: string): Promise<string> {
        if (!root) return Promise.resolve('');
        if (workspaceDataRootState(root) !== 'unresolved') return Promise.resolve(workspaceDataRootSync(root));
        const running = dataRootWarmInFlight.get(root);
        if (running) return running;
        const task = workspaceDataRoot(backend, root)
            .catch((e: unknown) => {
                console.warn('workspace data root warm failed', e);
                return '';
            })
            .finally(() => { dataRootWarmInFlight.delete(root); });
        dataRootWarmInFlight.set(root, task);
        return task;
    }

    // 本工作区自己的数据目录（.cadt）：项目内模式在范围根内，外置模式在应用数据目录内。
    // 它是工作区的私有存储，按「工作区范围」对待（不是「应用数据目录」）。
    function isWorkspaceDataPath(root: string, path: string): boolean {
        if (!root || !path) return false;
        const dataRoot = workspaceDataRootSync(root);
        return !!dataRoot && !!workspaceDataRelativePath(path, dataRoot);
    }

    // 规则主体用的相对路径：路径落在工作区自己的数据目录内时按数据根折算成 '.cadt/…'，
    // 外置模式下才算得出与项目内模式同口径的规则文本（相对范围根会算成 ../../…）。
    function workspaceAwareRelPath(root: any, path: any): string {
        const dataRoot = workspaceDataRootSync(String(root || ''));
        const dataRel = dataRoot ? workspaceDataRelativePath(String(path || ''), dataRoot) : '';
        return dataRel || aiRelPath(root, path);
    }

    // aiResolveScopePath：把一条「声明为本地路径」的输入解析成真实绝对路径。
    // 限定路径（短名::根内路径）先分类再解析：保留原始输入，绝不先做普通归一化
    // （实测 normalizePath 会把 api::src/../../main.go 变成 main.go，前缀与越界一起丢）。
    // 解析出的真实目标仍交给原有范围判定：附加目录在范围外，照旧走越界审批链，
    // 不因多源而放宽授权。
    function aiResolveScopePath(value: any, session: any, purpose?: WorkspacePathPurpose) {
        const root = sessionScopeRoot(session || currentSession()) || '';
        let rel = aiTextOf(value).trim() || '.';
        // 隔离区（worktree）路径解析：会话登记的隔离区可能落在范围根之外（工作区数据外置时
        // 隔离区在数据根的 worktree/ 下）。指向隔离区的两种写法都归到**真实位置**：
        // 逻辑前缀 .cadt/worktree/<slug>/… 与宿主登记的真实绝对路径。隔离区是本会话被授予的
        // 唯一可写区，解析后按「在范围内」处理——不报越界（否则隔离期每次写都要走越界审批链）。
        const targetSession = session || currentSession();
        const isolationPath = isolationPathOf(normalizeWorktreeState(targetSession && targetSession.worktree), rel);
        if (isolationPath) return isolationPath;
        const source = resolveWorkspaceSourcePath(root, rel, purpose || 'file');
        if (source.code === 'REJECTED') throw new Error(source.message || '限定路径无法解析。');
        let display = rel;
        if (source.code === 'OK') {
            rel = source.absolutePath || rel;
            display = source.displayPath || rel;
        }
        const absolute = aiIsAbsolutePath(rel);
        // 工作区自己的数据目录（.cadt/...）：真实落点由宿主确认的数据根决定。
        // 项目内模式 = <项目>/.cadt（与旧行为逐字一致）；外置模式 = <应用数据>/workspaces/<id>/.cadt，
        // 绝不在项目目录里另长一个 .cadt。限定路径（短名::…）不参与——成员根下的 .cadt 属于该成员。
        let dataPath = '';
        if (source.code !== 'OK' && !absolute && root) {
            const dataRel = classifyWorkspaceDataPath(rel);
            if (dataRel.kind === 'invalid') throw new Error('数据目录路径无效：' + rel);
            if (dataRel.kind !== 'none') dataPath = workspaceDataAbsolutePath(rel, workspaceDataRootSync(root));
        }
        if (currentScopeOf(session || currentSession()) === 'full') {
            if (!root && !absolute) throw new Error('完全权限下没有工作区，请提供绝对路径');
            if (dataPath) return aiNormalizePath(dataPath);
            return absolute ? aiNormalizePath(rel) : aiNormalizePath(aiJoinPath(root, rel));
        }
        if (!root) throw new Error('当前没有工作区范围，请先打开文件或文件夹');
        // 数据目录是工作区私有存储：落在已确认的数据根内即视为工作区内（外置模式下它在应用数据目录内）。
        if (dataPath) return aiNormalizePath(dataPath);
        const path = absolute ? aiNormalizePath(rel) : aiNormalizePath(aiJoinPath(root, rel));
        if (!aiPathInside(root, path)) {
            // 读工具（read_file / list_dir）捕获该标记走授权链 resolveReadPathWithApproval；写工具经 resolveWritePath 捕获后继续走既有 diff 审批管线。
            const err: any = new Error('路径超出工作区范围：' + display);
            err.outOfWorkspace = true;
            err.absPath = path;
            throw err;
        }
        return path;
    }

    // 路径是否落在本会话的隔离区里（真实位置）。隔离区是本会话被授予的唯一可写区——
    // 外置模式下它在应用数据目录内，写侧的应用数据敏感性闸要按它**精确**豁免
    // （只放行这一个目录，不扩大到整个应用数据目录）。
    function isSessionIsolationPath(session: any, path: any) {
        const wt = normalizeWorktreeState(session && session.worktree);
        if (!wt || !wt.path) return false;
        return aiPathInside(wt.path, path);
    }

    // 写工具（write_file / edit_file / code_outline maintain）的路径解析：工作区内直接返回；工作区外捕获越界标记继续走管线
    // ——applyWorkspaceWrite 里非 full 档一律弹 diff 审批卡，auto 档绝不自动应用。写侧不做读侧的「点名直写」：
    // 用户提过路径 ≠ 授权写入。应用数据目录按档位分流：full 放行；read 硬拒；edit/auto 标记 appDataSensitive。
    async function resolveWritePath(inputPath: any, session: any) {
        let abs = '';
        let outOfWorkspace = false;
        // 写入前先确认数据目录：宿主拒绝 / 缓存失效 / 迁移中 / 配置损坏时必须拒写，
        // 不能悄悄把工作区数据落回项目目录。
        await ensureWorkspaceDataRoot(sessionScopeRoot(session || currentSession()));
        try {
            abs = aiResolveScopePath(inputPath, session);
        } catch (e) {
            // 越界错误由 aiResolveScopePath 抛出并带 absPath：这里只识别「越界」这一种，
            // 其余原样上抛（守卫不吞未知异常）。
            const out = e as {outOfWorkspace?: boolean; absPath?: string};
            if (!out || !out.outOfWorkspace) throw e;
            abs = out.absPath as string;
            outOfWorkspace = true;
        }
        // 工作区数据目录里由专用通道维护的区域（权限规则 / 认知卷 / 锁文件）不能被普通写工具
        // 绕过：即使数据根被豁免为「工作区内」，这些路径仍必须经各自专用工具/绑定修改。
        const dataScopeRoot = sessionScopeRoot(session || currentSession());
        const dataRootForProtect = workspaceDataRootSync(dataScopeRoot);
        let dataRelForProtect = dataRootForProtect ? workspaceDataRelativePath(abs, dataRootForProtect) : '';
        if (!dataRelForProtect) {
            const directRel = aiRelPath(dataScopeRoot, abs);
            if (/^\.cadt(?:\/|$)/i.test(directRel)) dataRelForProtect = directRel;
        }
        const protectedReason = protectedWorkspaceDataPath(dataRelForProtect);
        if (protectedReason) throw new Error(protectedReason);
        // 隔离区是本会话被授予的唯一可写区：外置模式下它在应用数据目录内，应用数据敏感性闸
        // 会把它当成敏感路径（edit/auto 每次弹卡、子代理直接拒）。这里按**本次隔离目录**精确
        // 豁免——范围只限这一个目录，绝不扩大到整个应用数据目录。
        const isolationWrite = isSessionIsolationPath(session, abs);
        // 工作区自己的数据目录（.cadt）：私有存储，按工作区范围对待，不走应用数据敏感性闸
        // （只放行本工作区这一个目录，绝不扩大到整个应用数据目录）。
        const dataWrite = isWorkspaceDataPath(sessionScopeRoot(session || currentSession()), abs);
        const verdict = isolationWrite || dataWrite
            ? {verdict: 'pass', reason: null}
            : appDataAccessVerdict(currentScopeOf(session), abs, await getAIAppDir(), 'write');
        if (verdict.verdict === 'deny') throw new Error(verdict.reason as any);
        return {path: abs, outOfWorkspace, appDataSensitive: verdict.verdict === 'ask'};
    }

    // 命令 cwd 解析（run_command / background_command 共用）：会话持有隔离区且未显式传 cwd 时默认落在隔离区里——
    // 隔离语义是「主根只读」，相对路径命令不应误改主根（要看主根就显式传 cwd='.'）。子代理同样按自己的隔离区取默认。
    function commandCwdOf(session: any, value: any) {
        const raw = aiTextOf(value).trim();
        const wt = normalizeWorktreeState(session && session.worktree);
        try {
            if (!raw && wt) {
                // 默认 cwd 落在隔离区（隔离语义 = 主根只读），但路径要用**真实位置**——
                // 外置模式下隔离区在数据根下，相对写法会指回主根。
                const scopeRoot = sessionScopeRoot(session || currentSession());
                return aiResolveScopePath(worktreeModelPrefix(wt, scopeRoot), session, 'directory');
            }
            return aiResolveScopePath(raw || '.', session, 'directory');
        } catch (e) {
            const hint = commandCwdHint(e);
            if (hint) throw new Error(hint);
            throw e;
        }
    }

    function readRootsOf(session: any) {
        return normalizeReadRoots(session && session.readRoots);
    }


    // 工作区外读取的授权链（createReadApprovalResolver，compose/tools-factory.ts）：判定层直取 security 纯函数，
    // 路径解析 / 已批准读根 / 审批登记 / 审计走端口；存量调用点经 toolsDomain 取同名符号（测试 ai-read-approval）。

    // 扫描类工具（search_text / glob）的起点解析经 toolsFunctions（compose/tools-functions-factory.ts）；
    // 默认起点与显式 path 都走同一条读授权链（createReadApprovalResolver）。

    function getAIAppDir() {
        if (!appDirPromise) {
            appDirPromise = Promise.resolve(backend.AIAppDir ? backend.AIAppDir() : '').catch(() => '');
        }
        return appDirPromise;
    }

    // 记忆目录的唯一解析点。sessionOverride 可选（批次 E2）：内部按**会话根**取项目根。无会话根时**不再静默回落到应用数据目录**
    // ——记忆是用户数据，回落会让「本会话」与别的会话共写同一份 MEMORY.md。返回 {dir:'', mode:'none', project:''}，调用方负责提示
    // 「本会话未绑定工作区，记忆不可用」。「应用数据记忆」仍是用户显式选的模式（config.memoryMode !== 'workspace'），不是回落。
    // 例外是聊天会话（mode=chat）：它不绑定工作区，记忆固定用应用级目录。解析规则在 session/ai-session-memory-dir.ts（纯函数）
    async function resolveMemoryDir(sessionOverride: any) {
        return resolveSessionMemoryDir({
            memoryModeOf: () => config.memoryMode, projectRootOf: (session: any) => aiProjectRoot(session),
            workspaceMemoryDir: (project: string) => workspaceDataSubPath(backend, project, 'memory'),
            appDir: () => getAIAppDir(), joinPath: aiJoinPath, normalizePath: aiNormalizePath,
        }, sessionOverride || currentSession());
    }

    // 技能扫描顺序对齐 dsh 的本地提供方：rank 越小越优先。
    // plugin=300：工作区(100/200) 之后、应用(400) 之前；插件不覆盖作者自带技能。

    // 技能来源目录：工作区两档按**会话根**扫（批次 E5），会话的仓库与当前窗口不同时
    // 读到的是本会话的技能；应用数据 / 用户目录 / 内置三档与工作区无关，照旧。

    async function readTextFile(path: any, maxChars: any, allowLarge?: any) {
        if (!backend.OpenFile) throw new Error('当前版本不支持读取文件');
        const data = await backend.OpenFile(path, 'auto');
        if (!data) throw new Error('读取失败');
        if (data.isDir) throw new Error('这是目录，不是文件');
        // code 供附件入口区分「读不了正文但路径有效」的情况（降级为路径引用），其余调用方只读 message，加 code 不影响它们。
        // allowLarge 仅供 code_outline 这类「不返回正文、只输出结构化摘要」的调用放开 10MB 闸；后端 >100MB 硬闸与二进制拒绝不受影响。
        if (data.large && !allowLarge) throw Object.assign(new Error('文件过大（>10 MB）'), {code: 'large'});
        if (data.binary) throw Object.assign(new Error('二进制文件不可作为文本读取'), {code: 'binary'});
        let text = aiTextOf(data.content);
        if (maxChars && text.length > maxChars) text = text.slice(0, maxChars) + '\n…（已截断）';
        return {text, data};
    }

    // 读不到文件时的自解释错误（纯逻辑在 ai-path-hints.js）：确认不存在 + 同名文件在工作区其它目录的位置，让模型一轮就改对
    // 路径（最常见：把 test/ 镜像位猜成 src/）。视频附件 / read_video 的读取通道：Go 侧 ReadVideoAsDataURL（mp4 白名单 +
    // ftyp 魔数 + 16 MB 上限）。技能扫描缓存：按**会话根**分桶（批次 E5）——原来是一个单槽 {at, list}，harness 下两个会话的根
    // 不同，A 会话刚扫完，B 会话就会把 A 的技能表（含 A 的 workspace 技能）当成自己的。键 = 会话根 key（aiWorkspaceKey，
    // 空根单独一格），上限 8 格（超出丢最早插入的一格）。


    // force=true 强扫；sessionOverride 可选（按会话根取缓存与工作区技能目录）。
    // 兼容把会话当第一参的写法（listSkillsRaw(session)）：对象首参按会话处理，不强扫。

    async function listSkills(force?: any, sessionOverride?: any) {
        return (await listSkillsRaw(force, sessionOverride)).filter((skill: any) => !skill.disabled);
    }

    // 斜杠补全持有自己的技能缓存（TTL 5s）：技能管理里新建 / 启停 / 隐藏后要同步失效，
    // 否则补全列表要等 TTL 过期才跟上。slashMod 构造在本模块更后面，故用惰性钩子回填。
    let slashSkillsInvalidate: any = null;

    function invalidateSkillsCache() {
        // 技能目录来自配置与磁盘（新建 / 启停 / 隐藏 / 换根都可能变）：所有会话根的桶一起丢掉，下次访问按需重建。
        // 缓存表归 ai-skill-scan.ts，这里只能走它的出口——旧写法够不到那张表。
        skillScan.clearSkillsCache();
        if (!slashSkillsInvalidate) return;
        try {
            slashSkillsInvalidate();
        } catch {
            // 尽力而为：斜杠缓存刷新失败不影响技能管理本身（TTL 过期后会自愈）
        }
    }


    // 应用操作开关（设置 → AI → 权限 → AI 工具权限）：关闭时工具从列表移除、执行器硬拒绝、app-operations 技能隐藏
    function appControlOn() {
        return config.appControlEnabled !== false;
    }

    // 动作、可见性与工具执行统一读窗口级缓存。强制刷新不复用修改前的在途读取。
    const externalToolsCache = createExternalToolsCache({
        read: () => backend.ToolsConfigGetV2(),
    });
    function loadExternalToolsConfig(force = false) {
        return externalToolsCache.load(force);
    }

    // 桌面控制可用性的真身判定：只看工具数会把「已安装但 server 启动失败」误报成「尚未安装」，
    // 而界面上没有安装按钮（开关即安装）。这里把 mcp.json 的 windows 行与 MCP 快照的 state/lastError 一起看。
    let desktopAvail: any = null;
    let desktopAvailToken = 0;
    async function refreshDesktopAvailability() {
        const token = ++desktopAvailToken;
        let configRow: any = null;
        let configKnown = false;
        if (typeof backend.MCPGetConfig === 'function') {
            try {
                const cfg = await backend.MCPGetConfig();
                const rows = (cfg && cfg.mcpServers) || {};
                configRow = Object.prototype.hasOwnProperty.call(rows, DESKTOP_MCP_SERVER) ? rows[DESKTOP_MCP_SERVER] : null;
                configKnown = true;
            } catch {
                configKnown = false; // 读盘失败：不把「读不到」当成「没装」
            }
        }
        if (token !== desktopAvailToken) return desktopAvail || desktopAvailability({configKnown: false, snapshotLoaded: false});
        const state = mcpMod.getState();
        const server = (state.servers || []).find((item: any) => item && item.name === DESKTOP_MCP_SERVER) || null;
        desktopAvail = desktopAvailability({
            configRow,
            server,
            configKnown,
            mcpEnabled: state.enabled === true,
            snapshotLoaded: state.loaded === true,
        });
        return desktopAvail;
    }

    // 同步读口 desktopInstalledForUI 在 compose/tools-functions-factory.ts；MCP 设置页装配在 tools-factory，
    // 状态仍走 mcpMod 快照
    const mcpSettingsMod = createMcpSettingsModule({
        backend,
        flash,
        confirmAction: askConfirm,
        mcp: mcpMod,
        dialogs: {open: openAIDialog, close: closeAIDialog, button: dialogButton},
        // OAuth 授权：用系统浏览器打开授权 URL（与页面里其它外链同一出口）
        openExternalUrl: (url: string) => openExternal(url),
    });
    // 插件 AI 工具（plugin/plugin-tools.js）：注册表与三层授权判定都在纯模块里，
    // 面板只提供两个读口 + 一份授权快照。宿主未注入时降级为「无插件工具」。
    const pluginToolsMod = opts.pluginTools || null;
    // 插件斜杠技能（plugin/plugin-skills.js）：注册表与求值都在纯模块里，面板只合并候选。
    const pluginSkillsMod = opts.pluginSkills || null;

    // ---------- 技能扫描（TE-SKILLS）---------- 目录解析 / 扫描合并 / 按会话根分桶的 TTL 缓存都在 ai/skill-scan.ts；
    // 槽对象按会话根稳定，设置页用同一对象就地失效（.at = 0）。
    const skillScan = createAISkillScan({
        backend,
        config: {
            // getConfig 必须活引用：config 会被 reload 整体替换，拍快照会拿到过期对象。
            get: () => config,
            appControlOn,
        },
        session: {
            current: currentSession,
            scopeRoot: sessionScopeRoot,
            projectRoot: aiProjectRoot,
        },
        dirs: {
            app: getAIAppDir,
            home: () => toolsFunctions.getAIHomeDir(),
            builtinSkills: () => toolsFunctions.getAIBuiltinSkillsDir(),
        },
        pluginSkills: pluginSkillsMod,
        readText: readTextFile,
    });
    const listSkillsRaw = (...args: Parameters<typeof skillScan.listSkillsRaw>) => skillScan.listSkillsRaw(...args);
    // 插件注入的 AI 上下文（plugin/plugin-context.js）：与工具注册表同样由宿主注入
    const pluginContextMod = opts.pluginContext || null;
    // 插件按轮求值的上下文提供者（plugin/plugin-context-provider.js）
    const pluginCtxProviderMod = opts.pluginContextProviders || null;
    // 认知索引（可选启用，默认关）：会话指纹登记 / overview 预取与轮上下文注入都在
    // ai-cognition.js；面板只提供 backend / settings / 范围根三件依赖（§5.3 注入落点约束）。
    const cognitionMod = createAICognition({
        get settings() { return settings; },
        backend,
        getScopeRoot,
        // 会话根（批次 E）：认知索引的「工作区」跟会话走，不跟当前标签走
        scopeRootOf: (session: any) => sessionScopeRoot(session),
    });
    const pluginToolAuth = () => (config && config.pluginTools && typeof config.pluginTools === 'object')
        ? config.pluginTools
        : {};
    const advisorHost = createAIAdvisorHost({config: () => config, mainModel: sessionModelRef, catalog: catalogLookupSource,
        ownsTurn: stream => turnRuntime.owns(stream), sendChat: (id, cfg, messages) => backend.AISendChat(id, cfg, messages, [], 0),
        stopChat: id => backend.AIStop(id)});
    const toolDefsMod = createAIToolDefs({
        advisorAvailable: advisorHost.available,
        appControlOn,
        // read_video 按会话视频能力裁剪：不支持的协议/模型连工具定义都不下发
        videoCapableOf,
        mcpToolDefs: () => mcpMod.mcpToolDefs(),
        // 桌面控制（Computer Use）：会话启用 + 控制模式状态经 getter 注入。toolCatalogText 从
        // toolsForScope 反推，自动跟随——不要在别处另加一层桌面过滤（单一判定源约束）
        desktopEnabledOn: (session: any) => desktopMod.enabledOn(session),
        desktopDefsForSession: (session: any) => desktopMod.defsForSession(session),
        desktopGuideFor: (session: any, names: string[]) => desktopMod.guideFor(session, names),
        // 已安装就给入口，避免未授权时模型找不到能力而转用 PowerShell 模拟键鼠。
        desktopInstalledOn: () => desktopMod.installedCount() > 0,

        // 认知索引三件：启用（settings.aiCognition）才下发（默认关，§5.2）
        cognitionOn: () => cognitionMod.isEnabled(),
        // 编排归属：Worker/审查者按会话硬裁剪工具表，仲裁者才拿到 control。
        orchestrationInfoOf: (session: any) => (orchestration && typeof orchestration.infoOf === 'function'
            ? orchestration.infoOf(session)
            : null),
        // 外部工具：按能力的实际来源（off/provider/mcp/builtin）与权限档决定是否下发
        externalToolsOn: (capability: any, scope: any, planMode: any) =>
            externalCapabilityUsable(capability, toolsFunctions.externalModeOf(capability), scope, planMode),
        // spawn_agent 的 per-call 模型档：勾了候选才把 model 参数拼进 def（见 buildSpawnAgentDef）
        subAgentModelChoices,
        // 设置里的子代理默认轮次：拼进工具描述，让模型看到真实默认值而不是写死的 50。
        // 直接读 config（工具表在 subagentsMod 之前构造，别在这里引用它的成员）。
        subAgentRounds: () => resolveSubAgentRounds(undefined, config.subAgentRounds),
        // 插件工具：下发条件（三层授权 + readOnly 的只读档子开关 + 非计划模式）由纯模块统一判定
        pluginToolDefs: (scope: any, planMode: any) => (pluginToolsMod
            ? pluginToolsMod.authorizedPluginToolDefs(pluginToolAuth(), scope, planMode)
            : []),
        // 工具目录分组：让模型知道某能力属于哪个第三方插件
        pluginToolCatalog: () => (pluginToolsMod ? pluginToolsMod.pluginToolsByPlugin() : []),
    });
    const toolsForScope = (scope: any, planMode: any, session: any) => toolDefsMod.toolsForScope(scope, planMode, session);
    // 系统提示词组装域（ai-system-context.js）：面板闭包状态经 getter 注入——config 是可变 let、
    // settings 属性可变，必须走活引用而不是值快照（splitRoot 教训）。
    const systemCtxMod = createAISystemContext({
        // 插件注入的领域上下文：带上限与来源标记，内容按数据处理（不做指令）
        pluginContextText: (session: any) => mergePluginContextText(pluginContextMod, pluginCtxProviderMod, {
            scope: currentScopeOf(session),
            sessionId: session && session.id ? session.id : '',
            // 会话根就是插件眼里的「工作区」：与技能扫描 / 认知 / 记忆同源， 不要换成窗口根（harness 下窗口根为空，插件会永远读到空串）。
            workspace: sessionScopeRoot(session) || '',
        }),
        get settings() { return settings; },
        get config() { return config; },
        // 认知索引：守则两态文案（稳定区，ai-cognition.js 纯函数）与轮上下文两块（同步消费预取缓存）
        get cognitionEnabled() { return () => cognitionMod.isEnabled(); },
        get cognitionTurnBlocks() { return cognitionMod.turnBlocks; },
        get effectiveSystemPrompt() { return effectiveSystemPrompt; },
        get aiProjectRoot() { return aiProjectRoot; },
        get readTextFile() { return readTextFile; },
        // 仓库根探测（项目约定文件分层发现的上界）：走 internal/gitinfo 的 .git 标记上溯，
        // 不跑 git 进程。绑定缺失（旧宿主）时返回空串 → 集合函数退化为「只看作用域根」= 搬家前行为。
        get repoRootOf() { return (dir: string) => (backend.GitRepoRootFor ? backend.GitRepoRootFor(dir) : ''); },
        get resolveMemoryDir() { return resolveMemoryDir; },
        get aiDisplayPath() { return aiDisplayPath; },
        get aiDisplayRootLabel() { return aiDisplayRootLabel; },
        get aiNormalizePath() { return aiNormalizePath; },
        get listSkills() { return listSkills; },
        get listEnvVarsForAI() { return listEnvVarsForAI; },
        // 用户为各 MCP server 写的「使用约定」（设置 → MCP）：接在工具目录之前，
        // 让模型先知道这个 server 的用法约束，再看到它的工具定义。
        get mcpServerNotes() { return () => mcpNotesBlock(mcpMod.getState().servers); },
        // 目录与本会话工具表都随会话裁剪（视频能力 / 聊天面）：assembleSystemContext 传入 session，read_video 不可用时同步去掉工具链；
        // 守则 / 环境变量 / MCP 约定再按这张表逐条开关
        get toolCatalogText() { return toolDefsMod.toolCatalogText; }, get toolsForScope() { return toolsForScope; },
        get currentScopeOf() { return currentScopeOf; },
        get getWorkspaceContext() { return getWorkspaceContext; },
        get getScopeRoot() { return getScopeRoot; },
        // 会话根（批次 E1）：范围根 / AGENTS.md / 记忆 / 认知守则都按发起这一轮的会话取根。
        // 与 getScopeRoot（窗口根，留给非 AI 的 UI 逻辑）并存，别混用。
        get scopeRootOf() { return (session: any) => sessionScopeRoot(session); },
        // 当前会话的根（批次 F）：宿主侧（如 main.js 的文件监听换根）需要「AI 根」时用它，
        // 不要自己组装 env。面板未初始化 / 无会话根时返回空串，调用方按空回落旧行为。
        // 支线定性块要显示主对话标题（<side_chat> 里点名「主对话：「X」」），按 id 查会话
        get sessionById() { return sessionById; },
        // 隔离 worktree 块：会话持有活跃 worktree 时每轮注入（含目录存在性校验与失效清登记）
        get worktreeBlock() { return worktreeMod.blockFor; },
        // <plan_status> 动态块判定：pending 计划的审批卡此刻是否真的显示在输入框上方。与接管区同源（planApprovalMessage 前置 +
        // dismissed 比对）：卡片被「继续规划」收起后，模型不能再宣称卡片存在或引导点「执行计划」（修订讨论轮防幻觉）。
        // getter 惰性求值，引用后置声明的 planApprovalMessage / planApprovalKey 无 TDZ 问题。
        get planApprovalCardVisible() {
            return (session: any) => {
                const plan = planApprovalMessage(session);
                if (!plan) return false;
                return dismissedPlanApproval !== planApprovalKey(session, plan);
            };
        },
    });
    const assembleSystemContext = (session: any, attachmentList: any) => systemCtxMod.assembleSystemContext(session, attachmentList);
    // 设置页注入预览（上下文注入卡下方）：与真实起轮共用 systemCtxMod 的组装路径，见 ai-system-context.ts。
    // 设置窗（bootSettings，不启动会话运行时、窗口也不绑定工作区）一律走示例模式：真实预览在那里
    // 必然只剩「（未打开工作区）」，看不出开关到底注入什么。bootState.scope 在 bootSettings 里置 'settings'。
    const previewSample = () => bootState.scope === 'settings';
    const workspaceContextPreview = (session: any) => systemCtxMod.workspaceContextPreview(session, opts.contextAssemblyV3 === true, previewSample());
    const injectionPreview = (session: any) => systemCtxMod.injectionPreview(session, opts.contextAssemblyV3 === true, previewSample());
    // planModeBlock 已是 core/ai-system-context.ts 的模块级纯函数（R1 下沉），直接 import。

    // 记忆不可用（批次 E2）：无会话根时 resolveMemoryDir 返回空目录、不再回落到应用数据目录，
    // 三个记忆工具统一用这一句回复（模型据此知道是「没绑工作区」而不是文件不存在）。
    const MEMORY_NO_ROOT_TEXT = '本会话未绑定工作区，记忆不可用（先为本会话绑定工作区，或在设置 → AI → 记忆 里切到应用数据模式）';

    // ---- 浏览器使用（每会话独立标签页 + 独立 profile）----
    // 闸与标签页生命周期在 tools/ai-browser-host.ts（browser-bundle 的 deps 来源，模块导出 + 薄转发）；审批语义
    // （read=deny / edit+auto=ask / full=allow、同 origin 记住、输入不回显）逐字保留。
    const browserHostMod = createBrowserHost({
        backend: backend,
        view: browserHost,
        appActions: {
            run: (...args: Parameters<typeof runHostAppAction>) => runHostAppAction(...args),
        },
        session: {
            persist: () => persistSessions(),
            scopeOf: (...args: Parameters<typeof currentScopeOf>) => currentScopeOf(...args),
        },
        approval: {
            request: (...args: Parameters<typeof requestActionApproval>) => requestActionApproval(...args),
        },
        autoShow: browserAutoShow,
    });
    const browserActGate = (...args: Parameters<typeof browserHostMod.browserActGate>) => browserHostMod.browserActGate(...args);
    const browserBackgroundAccess = (...args: Parameters<typeof browserHostMod.browserBackgroundAccess>) => browserHostMod.browserBackgroundAccess(...args);
    const ensureBrowserTab = (...args: Parameters<typeof browserHostMod.ensureBrowserTab>) => browserHostMod.ensureBrowserTab(...args);

    // 环境变量（AI 视角）：只取名称/描述/启用状态，值永远不出现在 AI 可见文本里
    async function listEnvVarsForAI() {
        if (!backend.GetEnvVars) return [];
        const snap = await backend.GetEnvVars();
        const vars = (snap && Array.isArray(snap.vars)) ? snap.vars : [];
        return vars
            .filter((v: any) => v && v.name)
            .map((v: any) => ({
                name: String(v.name),
                description: String(v.description || ''),
                enabled: v.enabled !== false,
            }));
    }

    // env_list 中启用中的变量名（命令审批的密钥泄漏硬拦截名单；只取名字，值不可见）。
    // 未启用的变量不注入终端子进程，引用它拿不到值，不进名单。
    async function managedEnvVarNames() {
        try {
            const vars = await listEnvVarsForAI();
            return vars.filter((v: any) => v.enabled).map((v: any) => v.name);
        } catch {
            return [];
        }
    }

    // ---------- 行 diff 与写审批 ----------
    // diff 核（LCS / 统计 / 预览裁剪）收编进 ai-diff-view.js（方案 V4，import 进来，
    // 调用点与 ai-tool-cards 的 ctx 注入零改动）。

    function aiPathKey(path: any) {
        return aiNormalizePath(path).replace(/\/+$/, '').toLowerCase();
    }


    // 给模型看的路径：工作区内用相对路径；工作区外只留文件名，避免把用户名/盘符/目录结构发出去。
    // 缺省基准是**会话根**（批次 E）：路径与相对路径必须同源，否则会话根下的路径会显示成「范围外」。
    function aiDisplayPath(value: any, root: any) {
        const full = aiNormalizePath(value);
        if (!full) return '';
        const base = aiNormalizePath(root == null ? sessionScopeRoot(currentSession()) : root).replace(/\/+$/, '');
        if (base) {
            if (full.toLowerCase() === base.toLowerCase()) return '.';
            if (full.toLowerCase().startsWith(base.toLowerCase() + '/')) return full.slice(base.length + 1);
        }
        const parts = full.split('/').filter(Boolean);
        return parts.length ? '(outside scope)' + parts[parts.length - 1] : '(outside scope)';
    }

    // 成段文本给模型看的口径：非完全权限档下把工具报错里的真实绝对路径收敛掉（Go 的 `GetFileAttributesEx D:/…` 会把盘符
    // 与目录结构一起带回模型）。单条路径走 aiDisplayPath；两者边界口径一致：只有 full 档不设边界。
    function redactToolText(text: any, session: any) {
        return redactScopePaths(text, sessionScopeRoot(session || currentSession()), currentScopeOf(session || currentSession()));
    }

    function aiDisplayRootLabel(root: any) {
        const parts = aiNormalizePath(root).replace(/\/+$/, '').split('/').filter(Boolean);
        return parts.length ? parts[parts.length - 1] : '(no workspace open)';
    }

    // 可选读文件（存在 / 缺失 / 其他错误）归 session/ai-file-probe.ts。
    const fileProbe = createFileProbe({readText: readTextFile, errText});
    const readOptionalText = fileProbe.readOptionalText;

    // resolveDeleteEntry / requestDeleteApproval 拆到 tools/ai-delete-path.js（phase5 C2），
    // 薄别名在 applyDelete 前的 deletePathMod 构造区；applyDelete 闸门执行体留守（注入面红线）。

    // ---- 后台命令（background_command）----
    // 实时输出 / 结算 / 对账的唯一写在 agent/ai-bg-jobs.ts：宿主直接操作作业表会与工具侧构成两条写路径。

    function bgLiveAppend(session: any, message: any, stream: any, data: any) {
        return subagentsMod.bgJobsAppend(session, message, stream, data);
    }

    function bgLiveFinish(jobId: any, code: any, opts: any) {
        return subagentsMod.bgJobsFinish(jobId, code, opts);
    }

    // check_command / stop_command 的结果同步回作业卡片状态
    function syncBgCardState(jobId: any, st: any) {
        return subagentsMod.bgJobsSyncCardState(jobId, st);
    }

    // 「后台终端」弹层对账（1 秒重入闸门与「不消费输出游标」的口径都在 ai-bg-jobs.ts）
    function reconcileBgJobs() {
        return subagentsMod.bgJobsReconcile();
    }

    // 倒计时进入最后 N 秒时高亮提醒（CSS .ai-ask-countdown.urgent）
    const ASK_URGENT_MS = 10000;

    // 每秒 tick 与暂停/继续都走这里：只改可见节点的文案与 urgent 类，不重建卡片。
    // 状态（deadline / paused / remainingMs）由提问服务写进 entry.ask，本函数只读。
    function updateAskCountdown(entry: any) {
        if (!entry) return;
        const sessionId = entry.session && entry.session.id;
        if (!hasHost(sessionId)) return;
        const key = entry.toolMessage.toolCallId || entry.key;
        const text = askCountdownText(entry.ask);
        // 快超时高亮：未暂停且剩余 ≤10 秒时给倒计时挂 urgent 类（CSS 变红）；暂停时移除，避免暂停中还在闪。
        const ask = entry.ask;
        const leftMs = ask.paused ? ask.remainingMs : Math.max(0, ask.deadline - Date.now());
        const urgent = !!ask.deadline && !ask.paused && leftMs > 0 && leftMs <= ASK_URGENT_MS;
        // 逐宿主更新：面板整域查（倒计时可能出现在消息区或接管区），支线标签页查各自 root
        for (const host of sideChatHostsOf(sessionId)) {
            const scope = host.isPanel ? panel : host.root;
            if (!scope || !scope.querySelectorAll) continue;
            scope.querySelectorAll('.ai-ask-countdown').forEach((node: any) => {
                if (node.dataset.askKey !== key) return;
                node.textContent = text;
                node.classList.toggle('urgent', urgent);
            });
        }
    }


    function notifyAskRequested(session: any, toolMessage: any) {
        if (config.notifyAsk === false || !toolMessage.ask) return;
        const ask = toolMessage.ask;
        const first = ask.questions[0];
        const prefix = ask.questions.length > 1 ? ask.questions.length + ' 个问题：' : '';
        notifyDesktop({
            kind: 'ask',
            title: 'AI 需要你的回答',
            body: (session.title || '会话') + ' · ' + prefix + appToastPreview(first ? first.question : '', 80),
            sessionId: session.id,
        });
    }

    function recordChange(session: any, info: any) {
        if (!session) return;
        session.changes.push({
            path: info.path,
            relPath: info.relPath,
            tool: info.tool,
            added: info.added,
            removed: info.removed,
            time: Date.now(),
        });
        if (session.changes.length > AI_CHANGES_LIMIT) {
            session.changes = session.changes.slice(-AI_CHANGES_LIMIT);
        }
        persistSessions();
        updateChangesUI();
    }

    function notifyFileChanged(path: any) {
        try {
            onFileChanged(path);
        } catch {}
    }

    // risky 判定按「会话根」折算相对路径（会话根与窗口根不同时必须同源，否则 .cadt / AGENTS.md
    // 的豁免与风险判定会跟着窗口根漂）。session 缺省时按面板当前会话取根。
    function isAutoWriteRisky(path: any, session: any) {
        // 隔离区是 AI 的草稿区（炸了不伤主根）：auto 档免逐写审批。外置模式下隔离区在数据根下、
        // 不在范围根内，相对路径判定认不出来——先按真实位置认一次。
        const wt = normalizeWorktreeState(session && session.worktree);
        if (wt && wt.path && aiPathInside(wt.path, path)) return false;
        const scopeRoot = sessionScopeRoot(session);
        // 外置模式下工作区自己的数据目录在范围根之外：按数据根折算相对路径，
        // 否则 .cadt/tmp 的免审豁免认不出来（相对范围根算出来是 ../../…）。
        const dataRoot = workspaceDataRootSync(scopeRoot);
        const dataRel = dataRoot ? workspaceDataRelativePath(path, dataRoot) : '';
        const rel = (dataRel || aiRelPath(scopeRoot, path)).toLowerCase();
        if (rel === 'agents.md' || rel.endsWith('/agents.md')) return true;
        if (rel === '.git' || rel.startsWith('.git/') || rel.includes('/.git/')) return true;
        // .cadt/worktree 是 AI 隔离 worktree（草稿区，炸了不伤主根）：auto 档免逐写审批。豁免必须精确到 worktree/ 前缀
        // ——.cadt/permissions.json、.cadt/patches/ 仍 risky。脏文件仍 risky；免审的安全债由回灌 patch 卡（全档必弹）偿还（ai-worktree.js）。
        if (rel === '.cadt/worktree' || rel.startsWith('.cadt/worktree/')) return false;
        // .cadt/tmp 是约定的临时产物区（纯文本中间产物，可被存储清理整目录回收）：auto 档免审批放行；.cadt 其余部分仍 risky
        // ——permissions.json 是 AI 自己的权限规则、patches/ 是补丁索引，都不能让 AI 免审自改。豁免必须精确到 tmp/ 前缀。
        if (rel === '.cadt/tmp' || rel.startsWith('.cadt/tmp/')) return false;
        if (rel === '.cadt' || rel.startsWith('.cadt/') || rel.includes('/.cadt/')) return true;
        if (rel === '.agents' || rel.startsWith('.agents/') || rel.includes('/.agents/')) return true;
        return false;
    }

    // 写入执行协调（闸门链 → 审批 → 落盘）在 tools/ai-write-exec.ts：搬它的理由不是行数，而是**顺序语义**——
    // 哪道闸先拦决定用户看到什么、留痕记什么、会不会把该拒的写到盘上。每一道闸都有独立测试。
    const turnReview = createTurnReview(backend, () => config.turnReview);
    const writeExecMod = createAIWriteExec({
        reviewSave: turnReview.save,
        scopeOf: (session) => currentScopeOf(session),
        isFileDirty: (path) => isFileDirty(path),
        isAutoWriteRisky: (path, session) => isAutoWriteRisky(path, session),
        projectRules: (force, session?: any) => ensureProjectRules(force, session),
        toolHalted: (toolMessage) => toolHalted(toolMessage),
        relPathOf: (root: any, path: any) => workspaceAwareRelPath(root, path),
        scopeRootOf: (session) => sessionScopeRoot(session),
        ruleSubject: (relPath) => writeRuleSubject(relPath),
        normalizeWorktree: (value: any) => normalizeWorktreeState(value),
        mainRootWriteVerdict: (worktree: any, relPath) => mainRootWriteVerdict(worktree, relPath),
        logPermission: (kind, subject, decision, source, rule) => logPermission(kind, subject, decision, source, rule),
        refreshTool: (session, toolMessage) => refreshToolWrap(session, toolMessage),
        evaluateRules: (rules, kind, subject: any) => evaluatePermissionRules(rules, kind, subject),
        subWriteVerdict: (caps: any, path) => subWriteVerdict(caps, path),
        decidePermission: (input) => decidePermission(input) as any,
        isPathApproved: (session, path) => isPathApproved(session, path),
        persistApproval: (session, toolMessage) => persistApprovalMutation(session, toolMessage),
        requestApproval: (session, toolMessage, info) => requestApproval(session, toolMessage, info),
        orchestration: () => orchestration,
        backend: () => backend,
        recordWrite: (session, path, mtime: any) => recordWrite(session, path, mtime),
        recordChange: (session, info) => recordChange(session, info),
        notifyFileChanged: (path) => notifyFileChanged(path),
    });
    const applyWorkspaceWrite = (session: any, toolMessage: any, info: any) => writeExecMod.applyWorkspaceWrite(session, toolMessage, info);


    const deletePathMod = createAIDeletePath({
        resolveWritePath: (path, session: any) => resolveWritePath(path, session),
        aiRelPath: (root, path) => aiRelPath(root, path),
        sessionScopeRoot: (session: any) => sessionScopeRoot(session),
        assertNotCognitionPath: (relPath) => assertNotCognitionPath(relPath),
        backend: () => backend,
        wipeguardRef: () => wipeguardRef(),
        isAutoWriteRisky: (path, session: any) => isAutoWriteRisky(path, session),
        isFileDirty: (path) => isFileDirty(path),
        registerPendingApproval: (...args: Parameters<typeof registerPendingApproval>) => registerPendingApproval(...args),
    });
    const resolveDeleteEntry = (...args: Parameters<typeof deletePathMod.resolveDeleteEntry>) => deletePathMod.resolveDeleteEntry(...args);
    const requestDeleteApproval = (...args: Parameters<typeof deletePathMod.requestDeleteApproval>) => deletePathMod.requestDeleteApproval(...args);

    // 删除的统一闸门与执行（delete_path 专用）：比写入更严——无「记住」通道（授权写 ≠ 授权删）、子代理确定性拒绝。
    // 整单一张卡：任一条命中项目 deny 整单拒绝；非 full 档整单弹卡（auto 档风险全干净时直接删，口径与 write 对齐）。
    // 批准后逐条 DeleteEntryRecycle（一律进回收站，不退化成直删），单条失败不中断；执行协调在 tools/ai-delete-exec.ts。
    const deleteExecMod = createAIDeleteExec({
        scopeOf: (session: any) => currentScopeOf(session),
        projectRules: (force, session?: any) => ensureProjectRules(force, session),
        toolHalted: (toolMessage: any) => toolHalted(toolMessage),
        scopeRootOf: (session: any) => sessionScopeRoot(session),
        relPathOf: (root, path) => workspaceAwareRelPath(root, path),
        ruleSubject: (relPath) => writeRuleSubject(relPath),
        normalizeWorktree: (value: any) => normalizeWorktreeState(value),
        mainRootWriteVerdict: (worktree: any, relPath) => mainRootWriteVerdict(worktree, relPath),
        logPermission: (kind, subject, decision, source, rule) => logPermission(kind, subject, decision, source, rule),
        refreshTool: (session: any, toolMessage: any) => refreshToolWrap(session, toolMessage),
        decidePermission: (input: any) => decidePermission(input) as any,
        persistApproval: (session: any, toolMessage: any) => persistApprovalMutation(session, toolMessage),
        requestDeleteApproval: (session: any, toolMessage: any, info: any) => requestDeleteApproval(session, toolMessage, info),
        orchestration: () => orchestration,
        backend: () => backend,
        notifyFileChanged: (path) => notifyFileChanged(path),
        humanSizeBytes: (size: any) => humanSizeBytes(size),
    });
    const applyDelete = (session: any, toolMessage: any, info: any) => deleteExecMod.applyDelete(session, toolMessage, info);


    // ---------- session_history：查询本会话原始历史（上下文压缩后找回早期内容） ----------
    // 执行体在 session/ai-session-history.ts（AP-8a 拆出）：数据源（磁盘 JSONL → 内存会话）、
    // 归档 sidecar 拼接、硬预算截断与翻页文案都在模块里；装配在 compose/session-factory.ts。
    const runSessionHistoryQuery = (...args: Parameters<typeof sessionHistoryMod.runSessionHistoryQuery>) => sessionHistoryMod.runSessionHistoryQuery(...args);

    // MCP / 插件 / 外部能力来源的审批与执行链（§10.2/§15.4）在 tools/ai-external-tool-exec.ts，三条不变量与来历写在该文件头——
    // 桌面闸在审批链之前、插件工具执行前重判、longRunning 不套超时；这里只留薄转发，调用点（executeToolInner 旁路）零改动。
    const externalToolMod = createExternalToolModule({
        permissions: {
            scopeOf: (...args: Parameters<typeof currentScopeOf>) => currentScopeOf(...args),
            projectRules: (...args: Parameters<typeof ensureProjectRules>) => ensureProjectRules(...args),
            commandRulesFor: (...args: Parameters<typeof commandRulesFor>) => commandRulesFor(...args),
            log: (...args: Parameters<typeof logPermission>) => logPermission(...args),
            requestCommandApproval: (...args: Parameters<typeof requestCommandApproval>) => requestCommandApproval(...args),
        },
        mcp: {
            mod: mcpMod,
            logActivity: (...args: Parameters<typeof toolsFunctions.mcpLogActivity>) => toolsFunctions.mcpLogActivity(...args),
            // 用户改绑定要立刻生效：传 getter 保活引用，不拍快照。
            config: externalToolsCache.current,
            toolNames: (...args: Parameters<typeof toolsFunctions.externalMcpToolNames>) => toolsFunctions.externalMcpToolNames(...args),
            publicNameOf: (...args: Parameters<typeof mcpMod.publicNameOf>) => mcpMod.publicNameOf(...args),
            providerHost: (...args: Parameters<typeof toolsFunctions.externalProviderHost>) => toolsFunctions.externalProviderHost(...args),
        },
        plugin: {toolsMod: pluginToolsMod, auth: (...args: Parameters<typeof pluginToolAuth>) => pluginToolAuth(...args)},
        desktop: {mod: desktopMod, hold: registerPendingApproval, flash, attachScreenshot: (...args: Parameters<typeof attachDesktopScreenshot>) => attachDesktopScreenshot(...args)},
        deliverAgentNotice: (...args: Parameters<typeof deliverAgentNotice>) => deliverAgentNotice(...args),
        sessionScopeRoot: (...args: Parameters<typeof sessionScopeRoot>) => sessionScopeRoot(...args),
        aiPathKey: (...args: Parameters<typeof aiPathKey>) => aiPathKey(...args),
    });
    const executeMcpTool = (...args: Parameters<typeof externalToolMod.executeMcpTool>) => externalToolMod.executeMcpTool(...args);
    const executePluginTool = (...args: Parameters<typeof externalToolMod.executePluginTool>) => externalToolMod.executePluginTool(...args);
    const capabilityChain = (...args: Parameters<typeof externalToolMod.capabilityChain>) => externalToolMod.capabilityChain(...args);
    const approveCapabilityChain = (...args: Parameters<typeof externalToolMod.approveCapabilityChain>) => externalToolMod.approveCapabilityChain(...args);
    const invokeBackend = (...args: Parameters<typeof externalToolMod.invokeBackend>) => externalToolMod.invokeBackend(...args);
    genCallTool = (...args: Parameters<typeof invokeBackend>) => invokeBackend(...args);
    const invokeExternalMcp = (...args: Parameters<typeof externalToolMod.invokeExternalMcp>) => externalToolMod.invokeExternalMcp(...args);
    const approveExternalProviderUpload = (...args: Parameters<typeof externalToolMod.approveExternalProviderUpload>) => externalToolMod.approveExternalProviderUpload(...args);
    const approveExternalWrite = (...args: Parameters<typeof externalToolMod.approveExternalWrite>) => externalToolMod.approveExternalWrite(...args);

    // 工具媒体（批次末落盘的图片队列 + 守卫的执行前后指纹采集）住在
    // chat/ai-tool-media-snapshot.ts：队列排到轮边界才 push，采集失败一律降级为无指纹。
    const toolMedia = createAIToolMedia({
        persist: () => persistSessions(),
        browserState: (tabId: any) => (typeof backend.BrowserState === 'function' ? backend.BrowserState(tabId) : null),
    });
    const queueSessionImage = toolMedia.queue;
    const flushToolImages = toolMedia.flush;

    // ---------- 生图/视频（generate_image / generate_video / check_gen，ai-gen-models.md §3.4） ----------
    // 执行体（参数归一 → 审批 → 提交/等待 → 回传）在 gen/ai-gen-tool.ts；**switch 与插桩顺序留在本文件**（AGENTS.md 的工具注册表红线），
    // 这里只接依赖。审批按写工具档：read / edit 弹卡、auto / full 直发，项目规则 Write(generate_image) 可覆写；prompt 与参考图会发往
    // 外部服务商、可能产生费用，所以审批卡里必须列清外传清单。
    const genTool = createAIGenTool({
        scopeRootOf: (session: any) => sessionScopeRoot(session),
        sessionById: (id) => sessionById(id),
        modelEntryOf: (session: any) => entryOf(session),
        capabilityChain: (...args: Parameters<typeof capabilityChain>) => capabilityChain(...args),
        approveCapabilityChain: (...args: Parameters<typeof approveCapabilityChain>) => approveCapabilityChain(...args),
        jobs: {
            runOrSubmit: (kind, workspace, sessionId: any, backendRef, params, toolMessage: any) =>
                genJobsMod.runOrSubmit(kind, workspace, sessionId, backendRef, params, toolMessage),
            check: (jobId) => genJobsMod.checkJob(jobId),
        },
        queueImage: (session: any, message: any) => queueSessionImage(session, message),
        refreshTool: (session: any, toolMessage: any) => refreshToolWrap(session, toolMessage),
        readImageDataURL: (path) => backend.ReadImageAsDataURL(path),
        readPathWithApproval: (ctx: any, toolName, path: any) => resolveReadPathWithApproval(ctx, toolName, path),
        logActivity: (route, name, data: any) => {
            if (!activity) return;
            activity.log(route, name, data, {actor: 'ai', noRel: true});
        },
        rootSessionIdOf: (session: any) => rootSessionIdOf(session),
    });

    // ---- MCP 配置桥（app_control：get_mcp_servers / set_mcp_server / delete_mcp_server）----
    // 与生图条目同构但边界更严：env 键可由 AI 登记（值留空）、env 值不可写、enabledTools 永远由用户勾选；新增/修改/删除每次都要
    // 用户确认本机命令。分发走 compose/tools-factory.ts 的 createMcpConfigRunner（app-bundle 注册表 mcpConfig.run 消费）；
    // 本常量留主文件——ai-app-actions 三方对账按主文件源码取 MCP_CONFIG_ACTIONS，并经 values 端口传入工厂。
    const MCP_CONFIG_ACTIONS = [
        'get_external_tools', 'set_external_source', 'delete_external_source',
        'set_capability_backends', 'add_external_preset', 'set_bridge_config',
        'set_external_options', 'sync_preset_catalog',
        'list_mcp_samples', 'install_mcp_sample',
        // 内置桌面执行器操控（开启 / 停止 / 重启 / 状态）
        'desktop_worker',
        // 旧名（v2）：静默别名
        'get_mcp_servers', 'set_mcp_server', 'delete_mcp_server',
    ];

    // 联网目标闸门 gateWebTarget 在 compose/tools-functions-factory.ts：联网开关（externalModeOf）→ 项目域名规则
    // （deny 拒 / ask 弹审批）；行为测试 test/ai/tools/ai-tools-guards.test.ts。

    // 计划模式纵深防御：名单 + mcp__ / plugin__ 前缀规则统一在 ai/tools/ai-plan-mode-guard.ts，这里只做「当前会话是否处于计划模式」
    // 的判断（避免名单与宿主判断两处漂移）。认知索引工具的公共前置（§5.2 可选启用默认关）：开关 + 后端绑定；工作区按调用现取。
    function cognitionToolGate() {
        if (!cognitionMod.isEnabled()) {
            throw new Error('认知索引未启用（设置 → AI → 上下文与记忆）');
        }
        if (!backend.CognitionRead) throw new Error('当前版本不支持认知索引（请重新构建或更新应用）');
    }
    function cognitionWorkspace(session: any) {
        // 根按会话取（批次 B）：认知卷是「每个工作区一卷」，会话根与窗口根不同时以会话为准。
        const ws = session && sessionScopeRoot(session);
        if (!ws) throw new Error('认知索引按工作区生效：当前没有打开工作区');
        return ws;
    }
    async function cognitionCall(method: any, ws: any, payload: any) {
        const raw = method === 'CognitionStatus'
            ? await backend.CognitionStatus(ws, payload === true)
            : await backend[method](ws, JSON.stringify(payload));
        return JSON.parse(raw);
    }
    // 工具连续失败熔断：主对话与子代理都走 executeTool 这一个收口（子代理经 ctx 注入），所以在这里统一记账，覆盖所有工具而非只管补丁
    // （propose_patch 的熔断表随执行体自持，见 tools/ai-patch-exec.ts）。maxAttempts 传 getter：设置页改阈值后立即生效，无需重建 guard；0 = 关闭熔断。
    const toolFailureGuard = createToolFailureGuard({
        // 总开关关闭（toolExecEnabled=false）等价 maxAttempts=0：失败熔断与重复调用拦截一并停用。
        maxAttempts: () => (config.toolExecEnabled === false ? 0 : config.toolFailureMax),
    });
    const toolDiagnostics = createToolDiagnosticsHost({
        guard: toolFailureGuard, flash: (message: string, isError?: boolean) => flash(message, isError),
    });

    // 工具循环「被拦之后」的收尾（通知节流 → 第 3 次弹接管卡 → 三条结局结算）住在
    // chat/ai-tool-loop-card.ts：新交互面不进存量超线文件，宿主只交能力出口。
    const toolLoopHost = createToolLoopCardHost({
        takeover: systemTakeoverHost,
        askTimeout: () => Math.max(0, Number(config.askTimeout) || 0),
        notifyDesktop: (o) => notifyDesktop(o),
        isViewing: (s: any) => isOpen() && currentSession() === s,
        note: (id, text, isError?: any) => noteForSession(id, text, isError),
        markFailed: (s: any) => setSessionUnread(s, 'error', {force: true}),
        stopStream: (id) => stopGeneration(streamOf(id)),
        resetBlocked: (id) => toolFailureGuard.resetBlocked(id),
    });

    /**
     * 工具执行包装层（生命周期钩子）：PreToolUse 前阻塞、PostToolUse / PostToolUseFailure 后触发。
     * 原 executeTool 的所有 case 零侵入改名成 executeToolInner 由本层调用。
     * 钩子失败一律不阻断真实工具执行（控制器已兜错，这里再兜一层）。
     */
    async function executeTool(name: any, args: any, ctx: any) {
        const privacyBlocked = guardPrivacyToolCall(name, args, defaultPrivacyToolPolicy(ctx)); if (privacyBlocked !== null) return privacyBlocked;
        if (!workSideAllowed(ctx?.session, sessionById)) return '侧聊来源不可用，已取消工具调用。';
        if (ctx?.session?.sideOf && ctx.session.sideChatMode === 'ask') return '支线追问不执行工具；需要操作时请提升为独立会话。';
        const sessionId = ctx && ctx.session && ctx.session.id; const contract = ctx?.stream?.toolContracts?.get(ctx?.toolMessage?.toolCallId);
        const prepared = prepareToolCall(name, args, (AI_TOOL_DEFS as any)[name]);
        if (!prepared.ok) {
            const invalid = toolFailureGuard.recordInvalidCall(name, args, prepared.issue, sessionId);
            toolDiagnostics.recordRejected({
                sessionId, tool: name, args, contract, issue: prepared.issue, count: invalid.count, blocked: !!invalid.hit,
            });
            if (invalid.hit) {
                await toolLoopHost.handleBlocked(name, args, sessionId, ctx, invalid.hit);
                return toolLoopHost.blockText(invalid.hit, name, args);
            }
            return toolErrorText(prepared.issue.code, formatToolArgumentMessage(prepared.issue, invalid.count), prepared.issue.retryable);
        }
        toolFailureGuard.clearArgumentErrors(name, sessionId);
        // CLI 无头运行（datalens agent）第二道闸：下发过滤之外，执行入口再复查一次白名单与根边界。
        const agentDenial = agentRunDenial(ctx && ctx.session, name, args);
        if (agentDenial) return agentDenial;
        // 硬拦只记诊断，不重复记失败；probe 投提示后必须继续执行。
        const guardHit = toolFailureGuard.checkCall(name, args, sessionId);
        if (guardHit && !guardHit.probe) {
            toolDiagnostics.recordResult({sessionId, tool: name, args, contract, blocked: true});
            await toolLoopHost.handleBlocked(name, args, sessionId, ctx, guardHit);
            return toolLoopHost.blockText(guardHit, name, args);
        }
        if (guardHit && guardHit.probe) {
            // 探测仍照常执行，提示只交给当前窗口，不能成为下一条用户指令。
            try {
                if (sessionId && !ctx.agentDepth && currentSession()?.id === sessionId) {
                    flash((guardHit.kind === 'failure' ? '换参探测' : '重复调用探测') + ' · ' + name + '，本次已放行');
                }
            } catch (error) {
                console.warn('探测状态提示失败', error);
            }
        }
        const hookCtx = {tool: name, session: ctx && ctx.session};
        await runLifecycle('pre-tool-use', {...hookCtx, blocking: true});
        // 附加媒体 / 页面状态的执行前基线：截图与浏览器动作的返回文本恒定，守卫签名必须看见
        // 增量媒体与页面变化（见 chat/ai-tool-media-snapshot.ts）。
        const toolSnap = toolMedia.begin(ctx && ctx.session);
        const startedAt = Date.now();
        let result: any;
        try {
            if (name === 'browser_batch') ctx = {...ctx,
                browserRoot: () => aiProjectRoot(ctx.session),
                browserLive: () => !!ctx.stream && streams.get(ctx.session.id) === ctx.stream,
                browserHook: (event:any,tool:string) => runLifecycle(event, {tool, session:ctx.session, blocking:event==='pre-tool-use'}),
            };
            result = await executeToolInner(name, args, ctx);
        } catch (e) {
            // 抛错与结果型失败走同一个记账入口（失败桶 + 循环桶）
            toolFailureGuard.recordCall(name, args, null, e, sessionId, ...await toolMedia.attach(name, toolSnap));
            toolDiagnostics.recordResult({
                sessionId, tool: name, args, contract, semanticArgs: prepared.semanticArgs, error: e,
                durationMs: Date.now() - startedAt, warnings: prepared.warnings,
            });
            await runLifecycle('post-tool-use-failure', hookCtx);
            throw e;
        }
        // 结果型失败（run_command 非零退出、补丁不落盘、拒绝类 tool:error 都是正常返回而非抛错）：
        // 由 recordCall 内部按 toolResultFailure 分流记失败账，不再一律清零。
        toolFailureGuard.recordCall(name, args, result, null, sessionId, ...await toolMedia.attach(name, toolSnap));
        toolDiagnostics.recordResult({
            sessionId, tool: name, args, contract, semanticArgs: prepared.semanticArgs, result,
            durationMs: Date.now() - startedAt, warnings: prepared.warnings,
        });
        await runLifecycle('post-tool-use', hookCtx);
        return result;
    }

    async function executeToolInner(name: any, args: any, ctx: any) {
        if (ctx?.stream && ctx.session) turnReview.bind(ctx.stream, ctx.toolMessage, ctx.session.id, sessionScopeRoot(ctx.session), String(name));
        const input = args && typeof args === 'object' ? args : {};
        if (ctx && ctx.session && ctx.session.planMode === true &&
            isPlanModeDeniedTool(name)) {
            // 文案只说「现在是计划模式、这一步不许做」：计划模式下往往一张计划都还没提交，
            // 写「计划还没批准」会让人以为在等一张并不存在的批准卡（实测误读率很高）。
            if (name === 'todo_write') {
                throw new Error('计划模式下禁止建立任务清单：todo_write 属于执行阶段，先用 submit_plan 提交计划，用户点「执行计划」后再建。');
            }
            throw new Error('计划模式只允许只读探索：' + name +
                ' 不可用。请先用 submit_plan 提交完整计划，用户批准后再执行。');
        }
        // MCP 转发：公开名 mcp__ 前缀走审批判定后直通 Go 路由（查表发原始名），零侵入现有 switch
        if (name.startsWith('mcp__')) return executeMcpTool(name, input, ctx);
        // 插件工具：同样零侵入 switch，审批口径与 MCP 对齐（见 plugin-tool-security.md）
        if (name.startsWith('plugin__')) return executePluginTool(name, input, ctx);
        // 档位能力表 deny-only 兜底（permission-policy-table.md P2a）：只拦「表明令禁止」的能力，allow / ask 不干预；
        // 未登记工具（MCP / 插件 / 未来新增）映射为 null，天然跳过、不被误杀。
        const catalogEntry = (AI_TOOL_CATALOG as Record<string, any>)[name];
        if (catalogEntry) {
            const policyDenied = policyDenyText(name, capabilityOfTool(name, catalogEntry.group), currentScopeOf(ctx && ctx.session));
            if (policyDenied) return policyDenied;
        }
        // 工具注册表查表（tool-action-registry P1）：注册表工具继承上方计划模式闸与 deny-only 兜底（与 switch case 同覆盖），查不到走原
        // switch/default 的「未知工具」报错——顺序不许动（守卫钉死：闸 → 旁路 → 兜底 → 查表 → 预载 → switch）。
        const regHandler = toolRegistry.get(name);
        if (regHandler) return regHandler(input, ctx);
        // 外部工具执行前确保来源配置已读入（缓存命中时只是微任务；首次失败会重试）。B9 起这五个已收编进注册表，而查表在本段之前
        // ——所以它们改由各自 bundle 的 handler 首行 `await loadConfig()` 自保；本段位置仍按插桩顺序保留（守卫钉死「查表 → 预载 → switch」）。
        if (name === 'web_search' || name === 'web_fetch' || name === 'ocr' ||
            name === 'text_to_speech' || name === 'transcribe_audio') {
            await loadExternalToolsConfig();
        }
        // B9：存量 switch case 已全部收编进 toolRegistry（外部能力五件 / 生图视频查作业 / 补丁 / 隔离区 / 子代理 / 任务提醒 / 计时器 /
        // 只读 / 记忆 / 浏览器 / 环境变量 / 待办 / 文件写 / 命令 / 计划 / app_control / 会话消息化 / 编排）。switch 只剩兜底报错：**新增
        // 工具落所属域 bundle 并入 compose/tools-factory.ts 的 bundles 数组，不要再加 case**。
        switch (name) {
            default:
                throw new Error('未知工具：' + name);
        }
    }

    // ---------- 流式对话 ----------
    // UI 门禁留在面板；单飞令牌、流注册与主回合事件路由由 turnRuntime 持有。

    // 发送门禁（上下文超过窗口 100% 才禁止发送）：updateCtxBanner 按当前会话估算回写（ai-manage-dialogs → setCtxGate），本处只消费；
    // percent 一并留存供后续展示。超过 100% 时仍允许裁剪历史后生成摘要。
    // 每次渲染/切会话都会走 updateContextCount → updateCtxBanner 刷新，无会话切换残留。
    const ctxGate = {blocked: false, compactBlocked: false, percent: 0};

    // 起轮被 busy 拒绝时的现场快照（诊断，不打扰用户）：composer 的直发门禁已与内核同源
    // （ai-composer 的 isTurnBlocked），这一行留给「还有第三个来源」的取证——用户复现一次后
    // 从 debug-console.jsonl 就能看到是哪一维把这一轮挡住了。
    function diagTurnStartFailure(result: any) {
        if (!result || result.reason !== 'busy') return;
        const id = String(((currentSession() as any) || {}).id || '');
        if (!id) return;
        console.warn('[ai-turn] busy 拒绝', {
            sessionId: id,
            inStreams: streams.has(id),
            busy: isSessionBusy(id),
            busyFull: isSessionBusy(id, {includeCompactStarting: true}),
            compactRunning: !!compactOf(id),
            compactStarting: compactStartingOf(id),
            reloading: isSessionReloading(id),
            starting: startingTurns.has(id),
            queuePaused: queueMod.isQueuePaused(id),
        });
    }

    // 普通门禁与实际超窗共用恢复条件，压缩本体仍只走 compactFlow。
    const compactPolicy = createAICompactPolicy({
        getConfig: () => config,
        sessions: {
            current: currentSession, byId: sessionById, disposed: selection.seq.disposed,
            awaitingUser: s => !!(currentPendingAskEntry() || currentPendingAskEntry(s.id) || planApprovalMessage(s) ||
                approvals.takeover.currentPendingApprovalEntry(s.id) || approvals.takeover.currentPendingEnvEntry(s.id) ||
                systemTakeoverHost.pick(s.id)),
        },
        lease: {
            busy: id => isSessionBusy(id, {includeCompactStarting: true}),
            status: id => backend.AISessionLeaseStatus?.(id),
        },
        budget: {
            window: s => profileOf(s) ? contextWindowOf(s) : 0,
            used: s => estimateCurrentTokens(s).tokens,
        },
        running: () => !!compactRun(),
        start: options => startCompact(options),
        notices: {note: (id, text) => compactFlow.notifyCompact(id, text, true)},
    });
    const {maybeAutoCompact} = compactPolicy;

    const turnDomain = createTurnDomain({
        el,
        mirror: {stream: () => stream},
        streams: {get: (id) => streams.get(id) || null, syncContext: sessionDomain.syncComposerContext},
        session: {
            current: () => currentSession(),
            isOpen: () => isOpen(),
            profileOf: (s: any) => profileOf(s),
            entryOf: (s: any) => entryOf(s),
            busy: (id, o) => isSessionBusy(id, o),
            reloading: (id) => isSessionReloading(id),
            syncView: () => syncStreamView(),
            note: (id, t, e) => noteForSession(id, t, e),
            showNote: (t, e) => showNote(t, e),
            persist: () => persistSessions(),
            flashTurnStartFailure: (r: any) => { diagTurnStartFailure(r); flashTurnStartFailure(r); },
        },
        ui: {
            composerTakeover: (...a: Parameters<typeof updateComposerTakeover>) => updateComposerTakeover(...a),
            renderMessageQueue: () => renderMessageQueue(),
            renderMessages: (k) => renderMessages(k),
            assistant: (...a: Parameters<typeof updateAssistantElement>) => updateAssistantElement(...a),
            overlays: () => positionOverlays(),
            scrollBottom: (s) => scrollToBottom(s),
            scrollBtn: () => updateScrollButton(),
            structure: () => notifyStructure(),
            outline: () => scheduleOutlineSync(),
            hostScroll: (h: any) => stickHostScroll(h),
        },
        composer: {
            attachments: () => getAttachments(),
            setAttachments: (v: any) => setAttachments(v),
            renderAttachments: () => renderAttachments(),
            resizeInput: () => resizeInput(),
            hideSlash: () => hideSlash(),
            dropDraft: (id) => dropComposerDraft(id),
        },
        compact: {
            cancelOneShot: () => cancelOneShot(),
            autoOnGateBlocked: () => { maybeAutoCompact(); },
            queuedOf: (session: any) => queuedCompactOf(session),
            queue: (session: any, options: any) => insightMod.queueCompact(session, options),
            cancelQueue: (session: any) => insightMod.cancelQueuedCompact(session),
            runPending: session => insightMod.runPendingCompact(session),
        },
        gate: ctxGate,
        turnStart: turnRuntime,
        editState: {
            pending: () => pendingEdit,
            clear: () => { pendingEdit = null; },
            attachSeq: () => attachSeq,
            setAttachSeq: (v) => { attachSeq = v; },
            planApproval: () => dismissedPlanApproval,
            setPlanApproval: (k) => { dismissedPlanApproval = k; },
        },
        stop: {
            subAgents: (...a: Parameters<typeof stopSubAgentsOf>) => stopSubAgentsOf(...a),
            classifierJobs: (id) => cancelClassifierJobs(id),
            advisorJobs: (id) => advisorHost.cancel(id),
            approvals: (r, id) => cancelPendingApprovals(r, id),
            asks: (r, id) => askFacade.cancelSession(r, id),
            envCreations: (r, id) => cancelPendingEnvCreations(r, id),
            takeover: systemTakeoverHost,
            inbox: () => inboxWaiters,
            lifecycle: (e, o: any) => runLifecycle(e, o),
            queueFallbackSteerToQueue: (id) => queueMod.fallbackSteerToQueue(id),
            queuePause: (id) => queueMod.pauseQueue(id),
            releaseDesktop: (id: string) => releaseDesktopControl(sessionById(id) || {id}),
            queueResume: (id) => queueMod.resumeQueue(id),
            flash: (t, e) => flash(t, e),
            haltGoal: (id) => goalRuntime.host.halt(id),
        },
        actions: {regenerateLast: (s: any) => regenerateLast(s)},
        backend,
        round: {
            finishStream: (s: any) => finishStream(s),
            notifyDesktop: (o) => notifyDesktop(o),
            markSessionFailed: (s: any) => setSessionUnread(s, 'error', {force: true}),
        },
        guardCfg: {timeoutSec: () => Math.max(0, Number(config.askTimeout) || 0)},
        cards: {
            toolMessage: (h, m: any, o: any, s: any) => renderToolMessage(h, m, o, s),
            sideChatInto: (r, id, k) => renderSideChatInto(r, id, k),
            hostOf: (id) => hostContainer(id),
            hasHost: (id) => hasHost(id),
            placeToolCard: (h, s: any, w, i) => transcriptIncremental.placeToolCard(h, s, w, i),
        },
    });

    // 薄转发区（B17）：下列函数体已迁 compose/turn-factory.ts。留 **hoisted 同名壳** 的原因：① 引用点遍布全文，且不少在更早处构造
    // （createSessionBusyProbe 直收 streamOf/compactOf，面板工厂直收 updateSendState/refreshToolWrap），换成 const 解构会撞 TDZ；
    // ② streamOf / compactOf / sessionById / refreshToolWrap 这类几十处引用的查询函数，改调用点不划算，留壳 diff 面最小。
    function streamOf(sessionId: any) { return turnDomain.streamOf(sessionId); }
    function compactOf(sessionId: any) { return turnDomain.compactOf(sessionId); }
    function sessionById(id: any) { return turnDomain.sessionById(id) || sideDrafts.get(id); }
    function syncCtxCompactButton() { turnDomain.syncCtxCompactButton(); }
    function setStreamingUI() { turnDomain.setStreamingUI(); }
    function setCtxGate(next: any) { turnDomain.setCtxGate(next); }
    function updateSendState() { turnDomain.updateSendState(); }
    function scheduleStreamRender(target: any) { return turnDomain.scheduleStreamRender(target); }
    function newAssistantMessage(profile: any, entry: any) { return turnDomain.newAssistantMessage(profile, entry); }
    function appendToolCard(session: any, toolMessage: any) { turnDomain.appendToolCard(session, toolMessage); }
    function refreshToolWrap(session: any, toolMessage: any) { turnDomain.refreshToolWrap(session, toolMessage); }
    function sendAppMessage(options: any) { return turnDomain.sendAppMessage(options); }
    function cancelStartingTurn(sessionId: any) { return turnDomain.cancelStartingTurn(sessionId); }
    function canAutoStartTurn(sessionId: any) { return turnDomain.canAutoStartTurn(sessionId); }
    async function startSessionTurn(session: any, text: any, options?: any) { return turnDomain.startSessionTurn(session, text, options); }
    function clearPendingEdit() { turnDomain.clearPendingEdit(); }
    async function submitText(text: any, truncateAt?: any, extra?: any) { return turnDomain.submitText(text, truncateAt, extra); }
    function patchAssistantCard(session: any, assistant: any, streaming: any) { turnDomain.patchAssistantCard(session, assistant, streaming); }
    function isPlanApprovalDismissed(key: any) { return turnDomain.isPlanApprovalDismissed(key); }
    function dismissPlanApproval(key: any) { turnDomain.dismissPlanApproval(key); }
    // syncSendStopButtons / syncModeTogglesRunning / syncArchivedBanner / beginStartingTurn /
    // endStartingTurn 只被同域函数互调，已整体迁走，不留壳。

    // 起轮 → 单轮 → 工具批次，先创建的模块只通过惰性端口调用后者。
    // UI 出口只把通知翻译为渲染动作，启动/收尾与请求所有权仍归各自的 turn 模块。
    const turnUi = createTurnUi({
        renderMessages, setStreamingUI, patchAssistantCard, appendToolCard, refreshToolWrap, flushToolImages, showNote,
    }, {
        renderTodos, setStickBottom, positionOverlays, updateContextCount, updateCtxBanner, updateScrollButton,
        refreshSystemPromptEstimate, stopProcessTicker, cancelLoopGuardPrompt,
        renderMessageQueue: () => renderMessageQueue(),
        updateComposerTakeover: force => updateComposerTakeover(force),
        renderQuotaPill: () => renderQuotaPill(),
    }, {
        renderSessionList, setSessionUnread, appendChangesSummary, activeSessionId, syncSessionWatch, notifyTurnFinished,
    });
    const turnView = {open: isOpen, session: currentSession};
    const turnBuild = {measure: contextEstimate.measure, messages: buildApiMessages, anchor: () => contextEstimate.anchor.get()};
    const turnStart = createAITurnStart({
        getConfig: () => config,
        backend,
        lease: {busy: isSessionBusy, ownerLabel: leaseOwnerLabel, releaseNow: releaseLeaseNow, releaseTurn: releaseTurnLease},
        store: {
            ready: sessionUseDisk, whenIdle: id => sessionStore.whenIdle(id), persist: x => sessionStore.persistSession(x),
            sameLogStat: (a, b) => sessionStore.sameLogStat(a, b), reload: x => sessionStore.reloadSession(x),
            reloading: isSessionReloading, ensureLoaded: ensureSessionLoaded,
        },
        lifecycle: {aiStart: lifecycleAIStart, markStarted: markLifecycleStarted, run: runLifecycle},
        streams: {get: streamOf, attach: turnRuntime.attachStream},
        sessions: {byId: sessionById, pending: () => sessionsPending(), turnToken: turnRuntime.token, clearUnread: clearSessionUnread},
        scope: {tools: toolsForScope, toolsTokens: toolsTokenEstimate},
        build: turnBuild,
        messageKit: {
            newAssistant: newAssistantMessage, normalizeApp: normalizeAppMessage, snapshotAttachments: snapshotFromAttachments,
            foldNotices: x => foldNoticesBeforeTurn(x), modelSwitchNote: (x, p, e, auto) => flushModelSwitchNote(x, p, e, auto),
            changesSnapshot, titleFromText: updateSessionTitleFromText, autoTitle: maybeAutoTitle,
        },
        persist: {sessions: persistSessions, logSave: queueLogSave},
        notices: {flash, note: noteForSession},
        workspace: {windowPath: () => windowWorkspacePath(), multi: () => isMultiWorkspace()},
        editState: {pending: () => pendingEdit, clear: clearPendingEdit},
        requestCfg: {
            forProfile: configForProfile, pinModel: pinSessionModel, imageLimits: () => imageLimits(),
            resolveModelRef: (session, cfg) => accountGroupMod.resolveModelRef(session, cfg),
            followingId: session => accountGroupMod.followingGroup(session),
        },
        prompt: {
            assemble: assembleSystemContext, turnBundle: (x, a, light) => systemCtxMod.turnContextBundle(x, a, light),
            experiment: opts.contextAssemblyV3 === true ? {
                stamp: systemCtxMod.turnAuthorityStamp, capture: systemCtxMod.captureTurnContext,
                assembleFrozen: (x, frozen, isCurrent) => systemCtxMod.assembleSystemContext(x, [], frozen, false, isCurrent),
                detach: turnRuntime.detachStream,
            } : undefined,
            lightWindows: x => toolsFunctions.lightWindows.snapshot(x, settings),
            remember: (id, b) => promptSvc.remember(id, b, 'send-prepared'), prefetch: x => cognitionMod.prefetchTurnCache(x),
            // 预算预检读缓存，避免为估算再组装一次系统提示词。
            cachedText: id => promptSvc.textOf(id),
        },
        view: turnView, ui: turnUi.start,
        startRound: (...args: Parameters<typeof startRound>) => startRound(...args),
        orchestration,
    });

    nextSuggestion = createPanelSuggestion({
        model: {recordEffect: payload => backend.AIUsageStatsRecord?.(payload),
            getConfig: () => config,
            sendChat: (id, cfg, messages, tools, retryMax) => backend.AISendChat(id, cfg, messages, tools, retryMax),
            cancelChat: id => backend.AIStop(id),
            helperModelTarget, configForProfile,
        },
        sessions: {
            sessionById, currentSession, isOpen,
            busyOrStarting: id => isSessionBusy(id, {includeCompactStarting: true}) ||
                startingTurns.has(id) || turnRuntime.token(id) !== undefined,
            agentsActive: () => subagentsMod.activeSubCount() !== 0,
        },
        composer: {
            input: el.input, suggestion: el.suggestion,
            attachmentCount: () => (getAttachments() || []).length, composing: () => inputBindings.composing(),
            onLayout: () => positionOverlays(),
        },
    });

    const roundRunner = createAIRoundRunner({
        getConfig: () => config,
        backend,
        streams: {get: streamOf, detach: turnRuntime.detachStream, anyLive: () => anyStreaming(), sealReview: turnReview.seal},
        scope: {root: session => scopeRootOf(session), tools: toolsForScope},
        sessionById, currentSession, build: turnBuild,
        queue: createRoundQueue(() => queueMod, id => flushAgentNotices(id)),
        compact: {
            afterStop: session => startCompact({session, stayPaused: true}), startBoundary: options => startCompact(options), clearLoopCounts: compactPolicy.clearLoopCounts,
            runPending: session => insightMod.runPendingCompact(session),
        },
        audit: {
            turnEvent: auditTurnEvent, usageFact: reportUsageFact, logSave: queueLogSave,
            resetToolFailures: id => toolFailureGuard.reset(id),
        },
        planApproval: {message: session => planApprovalMessage(session), isDismissed: isPlanApprovalDismissed, dismiss: dismissPlanApproval},
        nextSuggestion, fireHook, isOpen, ui: turnUi.round, releaseTurnLease, maybeAutoTitle,
        usage: {queryAccount: profile => usageQuota().queryAccountUsage(profile)},
        accountRotation: {
            onRequestError: (stream, text) => accountGroupMod.rotationFallbackCfg(stream, text),
            onSuccess: stream => accountGroupMod.onRoundSuccess(stream),
        },
        flash, persistSessions: persistence.persist, orchestration,
        goal: {afterTurn: (session, stream) => goalRuntime.host.afterTurn(session, stream)},
    });
    const goalRuntime = createContinuousGoalDomain({
        goalButton: panel.querySelector<HTMLButtonElement>('.ai-head-actions #ai-continuous-goal') || undefined,
        selection, sessionById, currentSession, activeSession: () => sessionById(activeSessionId()),
        startSessionTurn, updateComposerState, flash,
        persistence, sessionUseDisk, sessionStore, recordStat: (session, stat) => { session._logStat = stat; },
        backend, leaseMod, leaseOwnerLabel, errText, isSessionBusy, isSessionReloading,
        isStarting: id => startingTurns.has(id), compactOf, compactPreparationSessionId,
        planApprovalMessage: s => planApprovalMessage(s), currentPendingAskEntry: id => currentPendingAskEntry(id),
        askFacade, takeover: approvals.takeover, systemTakeoverHost,
        isSideChat, isArchived, streamOf, stopGeneration, redactToolText,
    });
    const startRound = (...args: Parameters<typeof roundRunner.startRound>) => roundRunner.startRound(...args);
    const finishStreamError = (...args: Parameters<typeof roundRunner.finishStreamError>) => roundRunner.finishStreamError(...args);
    const finishStream = (...args: Parameters<typeof roundRunner.finishStream>) => roundRunner.finishStream(...args);

    // wipe-guard 的 AI 活跃度（在途工具计数 + 最近活动时刻）：两个宿主 let，模块经这对动作写。
    function wipeguardToolBegin() {
        wipeguardBusyTools++;
        wipeguardLastToolAt = Date.now();
    }
    function wipeguardToolEnd() {
        wipeguardBusyTools--;
        wipeguardLastToolAt = Date.now();
    }

    // 工具执行与审批顺序仍在 executeTool → executeToolInner。
    const toolRound = createAIToolRound({
        getConfig: () => config,
        backend,
        streams: {get: streamOf}, sessions: {byId: sessionById}, view: turnView,
        scope: {tools: toolsForScope, resolvePath: aiResolveScopePath, redact: redactToolText},
        audit: {toolEvent: auditToolEvent, approvalEvent: auditApprovalEvent, activity: logActivity},
        wipeguard: {begin: wipeguardToolBegin, end: wipeguardToolEnd},
        ui: turnUi.tool,
        // B26：六个目标在本行之前已存在 → 直接引用；foldAgentNotices 靠后构造，必须惰性。
        executeTool,
        settleInterruptedTool,
        startRound,
        finishStream,
        persistSessions,
        foldAgentNotices: (...args: Parameters<typeof foldAgentNotices>) => foldAgentNotices(...args),
        newAssistantMessage,
    });

    // ---------- 桌面通知：出口 notify/ai-desktop-notify.ts，投递目标是 core/ai-notify-policy.ts 的纯函数 ----------
    const desktopNotify = createAIDesktopNotify({
        backend,
        config: () => config,
        session: {current: () => currentSession(), isOpen: () => isOpen()},
        appInForeground: () => appInForeground(),
        addMessage: typeof opts.addMessage === 'function' ? opts.addMessage : undefined,
        planAwaitingUserReply: (session: any) => planAwaitingUserReply(session),
        preview: (text: any, max) => appToastPreview(text, max),
    });
    function appReallyForeground() {
        return desktopNotify.foreground();
    }
    function notifyDesktop(options: any) {
        return desktopNotify.notifyDesktop(options);
    }
    function notifyTurnFinished(session: any, assistant: any, stopped: any) {
        return desktopNotify.notifyTurnFinished(session, assistant, stopped);
    }

    // 账号分组桥（app_control）：list / create / dissolve，与群聊分组无关。
    const accountGroupBridge = createAIAccountGroupBridge({
        config: () => config,
        saveConfig: () => cfgWriter.save(),
        renderModelList: () => renderModelList(),
        flash: (message, isError) => flash(message, isError),
    });

    // 使用统计实时上报（无 usage 当场估算直写库、不改消息 JSONL）：幂等键 = 会话 + 消息时间戳；JSONL 补漏仅手动刷新触发。
    function reportUsageFact(sessionId: any, assistant: any, estimateHint?: {promptTokens?: number, toolCalls?: any, stopped?: boolean}) {
        recordUsageFact(backend, sessionId, assistant, estimateHint);
    }

    function cancelLoopGuardPrompt(s: any, reason: any) { turnDomain.cancelLoopGuardPrompt(s, reason); }

    // 常规流与断流重试共用同一组会话、视图端口，不能退回到面板当前会话。
    const streamSessions = {current: currentSession, byId: sessionById, profileOf, entryOf, isOpen};
    const streamUi = {showNote, clearNoteKind, noteForSession, renderMessages, setStreaming: setStreamingUI};
    const streamHandlers = createStreamEventHandlers({
        sessions: streamSessions, persistSessions,
        ui: {...streamUi, updateAssistant: (...args) => updateAssistantElement(...args)},
        notes: {
            showRetry: (stream, payload) => showRetryNote(stream, payload),
            showQueue: (stream, payload) => showQueueNote(stream, payload),
            clearRetry: (stream) => clearRetryNote(stream),
            clearQueue: (stream) => clearQueueNote(stream),
        },
        turn: {
            finish: finishStream, finishError: finishStreamError, startRound, scheduleRender: scheduleStreamRender,
            reportUsage: reportUsageFact, newAssistantMessage,
            handleToolRound: (stream, calls, argErrors) => toolRound.handleToolRound(stream, calls, argErrors),
            retryTruncated: createStreamRecovery(streamSessions, streamUi, {
                owns: turnRuntime.owns, retryMax: () => config.retryMax, newAssistantMessage,
                cancelLoopGuard: cancelLoopGuardPrompt, persistSessions, startRound,
            }),
            cancelLoopGuard: cancelLoopGuardPrompt,
            handleParamAdjust: createOutputLimitFeedback({
                profiles: () => config.profiles,
                // 模型编辑器是面板外的全局对话框，不能经 el 查。
                editorOpen: () => document.getElementById('dlg-model-editor')?.classList.contains('hidden') === false,
                saveAndRefresh: () => { cfgWriter.save(); refreshSettingsPane(); refreshChatSettings(); },
                flash, showNote,
                // Anthropic 会话级覆盖的思考预算若超过服务端收紧后的输出窗口，清掉覆盖回到
                // 模型默认档，避免下一轮 scoped 预算把 max_tokens 抬回去反复触发同一 400。
                reconcileSessionOverride: (stream: any, entry: any) => {
                    const session: any = stream && stream.sessionId ? sessionById(stream.sessionId) : null;
                    const override = session && session.reasoningOverride;
                    if (!override || !entry) return '';
                    const profile: any = (config.profiles || []).find((item: any) => item && item.id === override.profileId);
                    if (!profile || profile.provider !== 'anthropic') return '';
                    const effective = scopedReasoning(session, profile, entry, null);
                    const budget = Number(effective && effective.thinkingBudget) || 0;
                    const windowCap = Number(entry.outputWindow) || 0;
                    if (!effective || effective.thinking !== true || !(windowCap > 0) || budget < windowCap) return '';
                    delete session.reasoningOverride;
                    persistSessions();
                    refreshChatSettings();
                    renderModelChip();
                    return '本会话的思考强度已恢复为跟随模型设置（原档位的思考预算超过模型的最大输出）';
                },
            }),
            handleThinkLoopGuard: (stream, delta, onScreen) => turnDomain.handleThinkLoopGuard(stream, delta, onScreen),
        },
        queue: {hasSteer: id => queueMod.hasSteer(id)},
        el: {messages: el.messages},
    });

    function handleEvent(name: any, payload: any) {
        // 辅助模型请求（预测下一句/标题/分类器/压缩）的用量旁路上报必须先于各模块认领返回。
        handleAuxUsageStreamEvent(backend, name, payload);
        if (advisorHost.handleStreamEvent(name, payload)) return;
        // 预测下一句先认领：本窗口的预测按完整 ID 消费；别窗口的预测同样静默吞掉，
        // 否则它会落进下面的 ai-param-adjust 全局提示或普通流路由。
        if (nextSuggestion && nextSuggestion.handleStreamEvent(name, payload)) return;
        // 降档事件若来自分类器 / 标题 / 子代理等非会话流，下面的 roundId 路由找不到宿主；
        // 至少给一条状态栏提示（自动降档与重试已在 Go 侧完成，非会话流不回写配置）。
        if (name === 'ai-param-adjust' && payload && payload.id) {
            if (!turnRuntime.byRound(payload.id)) {
                flash(String(payload.message || '模型参数超出服务端上限，已自动调整并重试'));
                return;
            }
        }
        // 分类器事件归属判定与判定解析都在 ai-auto-classifier.ts（它自持在飞 job）： 命中就消费掉，不命中原样往下派。
        // 原来这里内联读模块外的 classifierJob， 搬走后宿主持有的那四张表消失，只剩这一个入口（见 §12.7 第 2 条）。
        if (approvals.commands.handleStreamEvent(name, payload)) return;
        // 标题请求同样按 id 认领（在途表在模块里），命中就消费掉。
        if (autoTitle.handleStreamEvent(name, payload)) return;
        // 本轮事件内取值一次：下面四个分支共用同一个压缩上下文（同步块，无 await，引用不会中途失效）。
        if (mapTask.deliver(name,payload)) return;
        const compacting = compactRun();
        if (compacting && payload && payload.id === compacting.id) {
            if (compacting.committing || compacting.saving) return;
            if ((name === 'ai-chunk' || name === 'ai-think') && payload.delta && !compacting.watchdog.progress()) return;
            if (name === 'ai-chunk' && payload.delta) {
                const next = (compacting.buffer ?? '') + String(payload.delta);
                compacting.buffer = next;
                const viewing = currentSession();
                if (el.hint && viewing && viewing.id === compacting.sessionId) {
                    el.hint.textContent = '正在压缩上下文… 已生成 ' + next.length + ' 字符';
                }
            } else if (name === 'ai-toolcall') {
                compacting.sawTool=true;
            } else if (name === 'ai-done') {
                finishCompact(payload);
            } else if (name === 'ai-error') {
                compactFlow.failCompact(payload.id, String(payload.message || '请求失败'));
            }
            return;
        }
        // 子代理压缩事件：**必须先于 subAgents 分支**（§4.10.1）。压缩 roundId 是
        // `subId#compact-…`，落到 handleSubEvent 会因 roundId 不匹配被静默丢弃。
        if (payload && payload.id) {
            const compactJob = subCompacts.get(String(payload.id));
            if (compactJob) {
                handleSubCompactEvent(name, payload, compactJob);
                return;
            }
        }
        // 子代理事件按轮次 id 前缀路由（子会话 id 独立，不查主 stream）
        if (payload && payload.id) {
            const sub = subAgents.get(String(payload.id).split('#')[0]);
            if (sub) {
                handleSubEvent(name, payload, sub);
                return;
            }
        }
        turnRuntime.deliver(name, payload, streamHandlers);
    }

    // settleInterruptedTool / stopRunningToolMessages / stopGeneration 已迁 compose/turn-factory.ts（B17）。stopRunningToolMessages 只被
    // stopGeneration 调（同域互调），整体迁走不留壳；另外两个被 roundQueue 端口与 streamHandlers / 停止按钮引用，留 hoisted 同名薄转发。
    function settleInterruptedTool(session: any, toolMessage: any) { turnDomain.settleInterruptedTool(session, toolMessage); }
    function stopGeneration(target: any, byUser?: any, options?: any) { turnDomain.stopGeneration(target, byUser, options); }

    // ---------- 范围与附加内容 ----------

    function currentScope() {
        return currentScopeOf(currentSession());
    }

    // 渲染归 session/ai-session-permission-view.ts（对外只有 refresh，内部顺手同步桌面提示）；两个同名函数是提升转发。
    const permissionView = createAISessionPermissionView({
        nodes: () => el,
        dom: {el: (tag) => document.createElement(tag), text: (value) => document.createTextNode(value)},
        sessions: {current: () => currentSession()},
        // 「配图已禁用」提示节点：经显式端口读（节点表守卫靠 el.<键> 的字面引用认键在不在用）
        visualNotice: () => el.visualNotice,
        desktop: {
            enabledOn: (session: any) => desktopMod.enabledOn(session),
            activeOn: (session: any) => desktopMod.activeOn(session),
            activeInfo: (session: any) => desktopMod.activeInfo(session), owner:()=>sessionById(desktopMod.ownerId()),
        },
    });

    function updateScopeUI() { permissionView.refresh(); }

    // ---- 桌面控制：会话级启用 + 控制模式提示（跑马灯 / 标题胶囊）----
    // 两处提示只在「本会话已启用」/「正在控制模式」时显示；控制模式是易失状态（ai-desktop-control.ts 只存内存）。
    function syncDesktopControlUI() { permissionView.syncDesktop(); summaryPanel?.invalidate('desktop'); }
    function broadcastDesktopState(session: any) {
        if (typeof opts.emitAppEvent === 'function' && session && session.id) opts.emitAppEvent('desktop-grant-changed', {sessionId: session.id, enabled: session.desktopEnabled === true});
    }

    // 权限框外观（类名 + 标题图标）：两个 confirm 共用，DOM 细节留在宿主。
    function decoratePermissionDialog(title: any) {
        el.dialog.classList.add('ai-permission-dialog');
        if (!el.dialogTitle) return;
        el.dialogTitle.textContent = '';
        const icon = document.createElement('i');
        icon.className = 'ai-dialog-title-icon';
        icon.innerHTML = iconSvg('warn', 15);
        el.dialogTitle.append(icon, document.createTextNode(title));
    }

    // 会话级权限档 / 计划模式的唯一写入口（B37）：面板外还有定时任务与后台新建两个写口，
    // 它们改完没有 UI 出口。订阅后只在「当前查看的会话」上收敛胶囊，其他会话等切回来再刷
    // （syncActiveSessionUI 会带 updateScopeUI）。
    const permissionState = createAISessionPermission({persist: () => persistSessions()});
    permissionState.onChange((change) => {
        // 计划模式不进行下一句预测：进入 / 退出都作废该会话的建议、候选与在途请求
        // （退出后重新触发的轮次会自行建立新候选）。
        if (change.kind === 'plan' && nextSuggestion) nextSuggestion.invalidate('plan', change.sessionId);
        notifySideChatHosts(change.sessionId);
        if (change.origin === 'panel' || !isOpen()) return;
        const viewing = currentSession();
        if (!viewing || viewing.id !== change.sessionId) return;
        updateScopeUI();
        updateSendState();
    });

    // 动作半归 session/ai-session-permission-actions.ts（B39）：二次确认 / 可用性三态 /
    // 提示只弹一次的记忆 / 后台会话只落盘不刷前台。10 个同名函数是提升转发——两处端口
    // （2271 的审批卡、7474 的工具包装）在更早或更晚的位置按名取值，改成 const 会撞 TDZ。
    const permissionActions = createAISessionPermissionActions({
        sessions: {
            current: () => currentSession(),
            byId: (id) => sessionById(id),
            scopeRoot: (session: any) => sessionScopeRoot(session),
            isBusy: (id) => isSessionBusy(id),
        },
        permission: {
            setScope: (session: any, scope, origin) => permissionState.setScope(session, scope, origin),
            setPlanMode: (session: any, on, origin) => permissionState.setPlanMode(session, on, origin),
            setVisualMode: (session: any, mode, origin) => permissionState.setVisualMode(session, mode, origin),
        },
        desktop: {
            enabledOn: (session: any) => desktopMod.enabledOn(session),
            installedCount: () => desktopMod.installedCount(),
            availability: () => desktopAvail,
            refreshAvailability: () => refreshDesktopAvailability(),
            exit: (session: any) => desktopMod.exit(session),
            restartServer: (id: string) => typeof backend.MCPDesktopControl === 'function' ? backend.MCPDesktopControl(id, false)
                : (typeof backend.MCPRestartServer === 'function' ? backend.MCPRestartServer(DESKTOP_MCP_SERVER) : null),
        },
        view: {refreshScope: () => updateScopeUI(), syncDesktop: () => syncDesktopControlUI()},
        dialog: {
            node: (tag, className, text) => dialogNode(tag, className, text),
            button: (label, className, onClick) => dialogButton(label, className, onClick),
            open: (title, nodes, buttons, options) => openAIDialog(title, nodes, buttons, options),
            close: () => closeAIDialog(),
            decorate: (title) => decoratePermissionDialog(title),
            icon: (name, size) => iconSvg(name, size),
        },
        ui: {
            flash: (text, isError) => flash(text, isError),
            note: (text, isError) => showNote(text, isError),
            sendState: () => updateSendState(),
            renderMessages: (keepScroll) => renderMessages(keepScroll),
            renderMessageQueue: () => renderMessageQueue(),
            streaming: () => !!stream,
            syncStreamView: () => syncStreamView(),
            focusInput: () => { if (el.input) el.input.focus(); },
            submit: (text) => submitText(text),
        },
        persist: {sessions: () => persistSessions()},
        broadcast: {desktopState: (session: any) => broadcastDesktopState(session)},
    });

    desktopOpsView = createAIDesktopOpsView({
        sessionById, currentSession, desktop: {activeOn: desktopMod.activeOn, enabledOn: desktopMod.enabledOn, release: releaseDesktopControl, credentials: {ownerFor: desktopMod.ownerFor, dialog: {node: dialogNode, button: dialogButton, open: openAIDialog, close: closeAIDialog}, keepSecret: (o: string, a: string, r: string, l: string, v: string) => backend.MCPDesktopSecret(o, a, r, l, v), notify: (session, notice) => deliverAgentNotice(session, notice)}},
        applyEnabled: (session: any, enabled: boolean) => setDesktopControlEnabled(session, enabled, {}),
        flash, copyText,
        openTab: (spec) => (typeof opts.openDesktopOpsTab === 'function' ? opts.openDesktopOpsTab(spec) : null),
        refreshChips: () => syncDesktopControlUI(),
    });

    function setDesktopControlEnabled(session: any, enabled: any, options: any) { return permissionActions.setDesktopControlEnabled(session, enabled, options); }
    function toggleDesktopControlForCurrent() { permissionActions.toggleDesktopControlForCurrent(); }

    // 桌面控制进入前的输入闸 desktopInputGuard 已迁 compose/tools-functions-factory.ts（B16；安全路径）：
    // 旧配置缺 --no-control 一律不许进入控制模式；行为测试 test/ai/tools/ai-tools-guards.test.ts。

    function releaseDesktopControl(session: any) { return permissionActions.releaseDesktopControl(session); }
    function confirmDesktopControl(onConfirm: any, options: any) { permissionActions.confirmDesktopControl(onConfirm, options); }
    function confirmFullPermission(onConfirm: any, options: any) { permissionActions.confirmFullPermission(onConfirm, options); }
    function setScope(scope: any, target?: any) { permissionActions.setScope(scope, target); }
    function setPlanMode(on: any, announce: any, force: any, target: any) { return permissionActions.setPlanMode(on, announce, force, target); }
    function togglePlanMode() { permissionActions.togglePlanMode(); }
    function handlePlanCommand(arg: any) { permissionActions.handlePlanCommand(arg); }

    // ---------- 普通聊天设置：选择与留痕、账号用量、设置菜单 ----------
    // 普通会话的模型选择与切换留痕共用配置写入口。
    const {modelActions, modelNotes, flushModelSwitchNote} = createAIModelSelection({
        el, getConfig: () => config, appendNote: (session, note) => appendModelSwitchNote(session, note),
        session: {current: () => currentSession(), persist: () => persistence.persist(currentSession() || undefined), isOpen: () => isOpen()},
        saveConfig: () => { void saveAIConfig(); },
        maybeAutoCompact: (session: any) => maybeAutoCompact(session),
        catalogMatch: (modelId: string, profile?: any, entry?: any) => catalogHitForRequest(
            profile || null,
            entry || {model: modelId},
            catalogLookupSource,
        ),
        ui: {
            profileSelect: () => renderProfileSelect(),
            settingsPane: () => refreshSettingsPane(),
            composer: () => updateComposerState(),
            modelList: () => renderModelList(),
            messages: (keepScroll) => renderMessages(keepScroll),
            stats: () => renderStats(),
            ctxBanner: () => updateCtxBanner(),
            closePicker: () => closeModelPicker(),
            flash: (message, isError) => flash(message, isError),
            afterRender: () => advisorPicker?.render(),
        },
    });
    function renderModelChip() {
        return modelActions.renderModelChip();
    }
    function switchProfile(id: any) {
        return modelActions.switchProfile(id);
    }
    function switchModel(accountId: any, entryId: any) {
        return modelActions.switchModel(accountId, entryId);
    }
    function switchGroupMember(groupId: any, memberId: any) {
        return modelActions.switchGroupMember(groupId, memberId);
    }
    function setReasoningLevelFor(profile: any, entry: any, level: any) {
        return modelActions.setReasoningLevelFor(profile, entry, level);
    }
    function applyCtxLimit(value: any) {
        return modelActions.applyCtxLimit(value);
    }
    const settingsControls = createAISettingsControls({
        surface: {
            el, panel, settings, opt, modelCatalog, showContextMenu, currentSession, getConfig: () => config,
            view: {isOpen, renderMessages, saveSettings, applyPanelSettings},
        },
        commands: {
            layout: {
                mode: () => mode,
                floatWindow: () => floatWindow,
                setMode: (next) => setMode(next),
                toggleSide: () => panelWindow.togglePanelSide(),
            },
            permission: {
                currentScope: () => currentScope(),
                setScope: (value) => setScope(value),
                togglePlanMode: () => togglePlanMode(),
                setVisualMode: (mode) => permissionActions.setVisualMode(mode), persistSessionMeta: () => persistence.persist(),
                isSessionBusy: (id) => isSessionBusy(id),
                availability: () => desktopAvail,
                installed: () => toolsFunctions.desktopInstalledForUI(),
                activeOn: (session: any) => desktopMod.activeOn(session),
                enabledOn: (session: any) => desktopMod.enabledOn(session),
                toggle: () => toggleDesktopControlForCurrent(),
            },
            worktree: {
                normalize: normalizeWorktreeState,
                relPath: worktreeRelPath,
                openChipDialog: () => worktreeMod.openChipDialog(),
                createForSession: (session: any, note) => worktreeMod.createForSession(session, note),
            },
            sessionActions: {
                newSession: () => newSession(),
                rename: () => lifecycle.renameSession(),
                remove: () => lifecycle.deleteSession(),
                exportSession: () => exportSession(),
                diagnostics: (session: any) => showSessionDiagnostics(session),
                notifyRunning: () => notifyRunningSessions(),
            },
            // 群聊 / 支线 / Git 三个跨域对象都构造于本模块之后，一律惰性转发
            cross: {
                groupHub,
                // 槽位契约是 `(kind: string, payload) => void` 的宽形态，实现只认 'group' | 'session'；
                // 用 Parameters<typeof setPanelView> 会因参数逆变不兼容（string 不能赋给字面量联合），
                // 这里知情保留宽转发：调用方传其它值时实现按 session 兜底，行为与迁移前一致。
                setPanelView: (...args: any[]) => (setPanelView as any)(...args),
                openSideChat: (...args: Parameters<typeof openSideChat>) => openSideChat(...args),
                // 头部收起时的「Git 操作」子菜单要这份动作表（ai-settings-menus 的 deps 契约必填）；
                // 与头部 Git 按钮同一个来源（ai-git.ts 的 GIT_ACTIONS）。
                gitActions: () => GIT_ACTIONS,
                runGitAction: (id) => gitUiMod.runGitAction(id),
            },
            dialogs: {
                openSettings: (page) => openSettings(page),
                prompt: () => showPromptDialog(),
                memory: () => showMemoryDialog(),
                skills: () => showSkillsDialog(),
                openLogDir: () => openAILogDir(),
            },
        },
        models: {
            save: () => cfgWriter.save(), refreshPane: () => refreshSettingsPane(),
            renderList: () => renderModelList(), status: (text, tone) => setSettingsStatus(text, tone),
        },
        quota: {
            backend: () => backend, sessionModelRef: session => sessionModelRef(session),
            refreshUsageLine: profile => refreshUsageLine?.(profile), flash: text => flash(text),
        },
    });
    const {menusMod, renderQuotaPill} = settingsControls;
    // 函数声明（hoisted）：设置对话框在 settingsDomain 构造期就把 showModelListPicker 当依赖传进来，那时 menusMod 还没求值
    // ——转发壳必须是提升的函数声明，不能改 const。
    function showModelListPicker(profile: any, list: any, opts?: any) {
        return menusMod.showModelListPicker(profile, list, opts);
    }
    const {showPermissionMenu, showMoreMenu, showUsagePopover} = menusMod;
    function usageQuota() {
        return settingsControls.usageQuota();
    }

    // 配置读盘完成后的用量快照自愈：独立设置窗冷启动时 AI 面板首次刷新可能早于读盘完成，
    // sweep 曾拿脱敏镜像（apiKey 为空）的账号查询，把假的「API Key 未配置 / HTTP 401」写进
    // 与主窗口共享的快照缓存。实现下沉 usage 域（healUsageAuthErrors），宿主只留接线——
    // 这里不再持有「已跑过」标志：boot() 与 bootSettings() 由 bootState.done 守卫、互斥且各跑一次，
    // whenConfigReady() 也只 resolve 一次，重复执行本就不可能发生。
    function healUsageAuthErrors() {
        healUsageAuthErrorsInQuota({
            profiles: () => (config.profiles || []) as any[],
            quota: usageQuota,
            refreshLine: refreshUsageLine,
            renderPill: renderQuotaPill,
        });
    }
    function queryUsageForAccount(profile: any, anchor: any) {
        return settingsControls.queryUsageForAccount(profile, anchor);
    }

    function showModelPicker() {
        return pickerMod.showModelPicker();
    }
    function closeModelPicker() {
        return pickerMod.closeModelPicker();
    }
    // Git 快捷操作 UI：装配在 compose/tools-factory.ts（B7），仓库根仍按会话作用域根取
    const gitUiMod = createGitUiModule({
        el,
        getGitRepo,
        sessionScopeRoot,
        currentScopeOf,
        ui: {syncStreamView, flash, ensureOpen, showNote, showContextMenu, showGitMainOnlyHint: opts.showGitMainOnlyHint},
        sendAppMessage,
        currentSession,
        compactOf,
        getSettings: () => settings,
        gitFlowToken: setGitFlowToken,
    });
    const refreshGitEntry = () => gitUiMod.refreshGitEntry();
    const showGitMenu = () => gitUiMod.showGitMenu();


    function refreshContext() {
        updateScopeUI();
        updateContextCount();
        refreshMemoryPath();
        refreshSystemPromptEstimate(true);
    }

    // ---------- 常用消息操作 ----------
    // copyMessage / selectAllAIText / showAIMessageContextMenu 在 chat-factory（消息区、会话、剪贴板、右键菜单同组端口）；菜单本体仍在 chat/ai-composer.ts。

    // ---------- 输入框右键编辑菜单 ----------




    // retryLast 已迁 compose/turn-factory.ts（B17）；chat-factory 的 actions 端口引用它，
    // 留 hoisted 同名薄转发。
    function retryLast(sessionOverride: any) {
        return turnDomain.retryLast(sessionOverride);
    }

    // 回退到某条 assistant 回复：保留它及之前的消息，丢弃之后的所有轮次。安全路径四步（忙则拒 / 写权租约 / 重读后按 _mid
    // 重新定位 / 截断落盘 + finally 释放）在 session/ai-session-rewind.ts，装配在 compose/session-factory.ts。

    function rewindToMessage(session: any, index: any) {
        return sessionRewind.rewind(session, index);
    }

    const {regenerateLast, canInlineEdit, beginInlineEdit, snapshotInlineEdit, restoreInlineEdit, preserveEdit,suspendEdit,resumeEdit} = createAIMessageResubmit({
        repaintHost: (root,id) => transcriptView.renderSideChatInto(root,id,true,true),
        editor: {
            ui: aiUiPort, flash, askConfirm, currentSession, sessionById: id => sessionById(id),
            canStartTurn: (session, opts) => canStartTurn(session, opts), msgHost,
            openVirtualDoc: (name, content, opts) => openVirtualDoc(name, content, opts),
            openAttachmentDoc: item => openAttachmentDoc(item), showImagePreview: item => showImagePreview(item as any),
            openTargets: openTargets ? targets => openTargets(targets) : undefined,
        },
        attachments: {
            renderChips: (container, items, handlers) => renderAttachmentChips(container, items, handlers),
            pickFiles: opts => pickAttachmentFiles(opts),
            fromDataTransfer: (data, opts) => attachmentsFromDataTransfer(data, opts),
            fromClipboardFiles: opts => attachmentItemsFromClipboard(opts),
        },
        busy: (id, opts) => isSessionBusy(id, opts), start: (session, text, opts) => startSessionTurn(session, text, opts),
        submit: (text, index, extra) => submitText(text, index, extra),
        failure: (result, opts) => { diagTurnStartFailure(result); flashTurnStartFailure(result, opts); },
    });


    function handleMessageClick(e: any, sessionOverride: any) {
        return messageActions.handleClick(e, sessionOverride);
    }

    // 用户向投递 / 广播：交互都在 ai-session-send.js（多选 + 搜索 + 键盘），这里只转调。
    // 旧的「单选菜单」与「借输入框当通知内容」两版实现已废弃——选择器自带内容预览与计数。
    function deliverMessageToSession(session: any, message: any) {
        sessionSendMod.openDeliver(message, session);
    }

    // 不带来源消息的投递：内容由用户在面板里自己写（+ 菜单 / 侧栏「投递」/ 会话行图标共用）。这是用户全局动作：不挂会话身份，
    // 面板当前会话也作为合法目标出现在列表里。options.session 是显式指定的发起方（按会话绑定的入口）；不给就是全局入口。options.picked 预选目标。
    function openDeliverComposer(options?: any) {
        const opts = options || {};
        const sender = opts.session || null;
        sessionSendMod.openDeliver(null, sender, {
            senderless: !sender,
            picked: opts.picked || [],
        });
    }

    function notifyRunningSessions() {
        sessionSendMod.openBroadcast();
    }

    // ---------- 会话管理 ----------

    // 输入框草稿（按会话 / 按工作区）：实现在 session/ai-composer-drafts.ts（两张草稿表随模块
    // 自持），装配在 compose/session-factory.ts。
    const saveComposerDraft = (...args: Parameters<typeof composerDrafts.save>) => composerDrafts.save(...args);
    const loadComposerDraft = (...args: Parameters<typeof composerDrafts.load>) => composerDrafts.load(...args);
    const dropComposerDraft = (...args: Parameters<typeof composerDrafts.drop>) => composerDrafts.drop(...args);
    const stashWorkspaceDraft = (...args: Parameters<typeof composerDrafts.stashWorkspace>) => composerDrafts.stashWorkspace(...args);
    const setComposerDraft = (id:string,text:string,items?:any[]) => composerDrafts.setDraft(id,text,sideDrafts.has(id),items);

    // origin 只进操作记录（detail.via）：列表 / 桥 / 补水重试 / 归档兜底同形，不带来源就无法区分用户点与程序切。
    // 切换实现在 session/ai-session-navigation.ts，装配在 compose/session-factory.ts（三个宿主状态走 getter/setter）。

    // 六个切换入口都打这里：世代、草稿、支线重定向与刷新顺序实现在模块里。
    function switchSession(id: any, origin: any) {
        // 切会话的预测失效统一挂在 setActiveSessionId（选择变化的唯一发布点），
        // 这里不再重复 invalidate，避免同一次切换 bump 两次代次。
        return sessionNav.switchTo(id, origin);
    }

    // 常规新建与工作区对齐共享 activation；这里保留提升入口供构造期和特殊入口工厂取用。
    function newSession() { return sessionDomain.activation.newSession(); }

    const sessionCreateMod = createSessionCreateDomain({
        el,
        ui: {flash: (...args: Parameters<typeof flash>) => flash(...args)},
        backend,
        showContextMenu,
        view: {
            kind: () => groupBridge.getPanelView(),
            // 槽位契约是 `(kind: string, payload) => void` 的宽形态，实现只认 'group' | 'session'；
            // 用 Parameters<typeof setPanelView> 会因参数逆变不兼容（string 不能赋给字面量联合），
            // 这里知情保留宽转发：调用方传其它值时实现按 session 兜底，行为与迁移前一致。
            set: (...args: any[]) => (setPanelView as any)(...args),
            ensureOpen: () => ensureOpen(),
        },
        sessions: {
            current: () => currentSession(),
            list: () => sessionList(),
            reveal: (id, session: any) => sessionListMod.revealSession(id, session),
            activeUiSync: (...args: Parameters<typeof syncActiveSessionUI>) => syncActiveSessionUI(...args),
            setActive: (...args: Parameters<typeof commitSessionSelection>) => commitSessionSelection(...args),
            registryAdd: (session: any) => sessionRegistry.add(session),
            // 有就冲、没有就算了：判定留在宿主（工厂只当它是「落盘后回调」）
            storeFlush: () => (sessionStore && sessionStore.flush ? sessionStore.flush() : null),
            persist: () => persistSessions(),
            log: (...args: Parameters<typeof logActivity>) => logActivity(...args),
        },
        drafts: {
            save: (...args: Parameters<typeof saveComposerDraft>) => saveComposerDraft(...args),
            load: (...args: Parameters<typeof loadComposerDraft>) => loadComposerDraft(...args),
        },
        lifecycle: {
            discardVirgin: (session: any) => sessionVirgin.discardIfVirgin(session),
            create: (...args: Parameters<typeof createSessionData>) => createSessionData(...args),
            backing: (...args: Parameters<typeof sessionBackingWorkspace>) => sessionBackingWorkspace(...args),
        },
        scope: {
            viewRoot: () => viewRoot(),
            pathOf: (session: any) => sessionWorkspacePath(session),
            // 多工作区下宿主侧本就没有这个能力（工厂里先判 isMultiWorkspace 再判 typeof）
            switchRootLight: opts.switchRootLight,
        },
        pending: {
            clearEdit: () => { pendingEdit = null; },
        },
        actions: {
            newSession: () => newSession(),
            switchSession: (...args: Parameters<typeof switchSession>) => switchSession(...args),
            saveConfig: () => cfgWriter.save(),
        },
        nodes: {newMore: sessionActionNewMoreBtn, newBtn: sessionActionNewBtn, moreBtn: sessionMoreBtn},
    });
    // 工作区导航桥在 session/ai-session-workspace-nav.ts：候选池谓词（排归档 / 支线 / 无工作区）与「最近活动」排序收口，
    // 切换本体仍走 sessionNav（切会话的唯一写入口）。
    const workspaceNav = createAISessionWorkspaceNav({
        el,
        open: (force) => open(force),
        sessions: {
            list: () => sessionList(),
            activeId: () => activeSessionId(),
            current: () => currentSession(),
            visible: () => getVisibleSessions(),
            isBusy: (id) => isSessionBusy(id),
            isVirgin: (session: any) => sessionVirgin.isVirgin(session),
        },
        workspacePath: (session: any) => sessionWorkspacePath(session),
        windowWorkspace: () => windowWorkspacePath(),
        isMultiWorkspace: () => isMultiWorkspace(),
        actions: {
            jumpToMessage: (index) => jumpToSessionMessage(index),
            sideHost: hostContainer,
            switchTo: (id, reason) => switchSession(id, reason),
            reveal: (id, session: any) => sessionListMod.revealSession(id, session),
            setActive: (id) => commitSessionSelection(id),
            saveConfig: () => cfgWriter.save(),
            renderList: () => renderSessionList(),
            syncActiveUi: () => syncActiveSessionUI(),
            newNoWorkspace: () => newNoWorkspaceSession(),
            persist: () => persistSessions(),
            prefetchBacking: (session: any) => { sessionBackingWorkspace(session); },
        },
    });
    // 空会话作用域行「工作区」胶囊的选择器（Codex 式）：常驻搜索 + 最近工作区（最近使用倒序）
    // + 打开文件夹… + 不设工作区。选工作区 = 把当前空会话改绑到该根（不新建、保留草稿）并切视图根；
    // 选「不设工作区」= 把当前空会话直接改绑为会话沙盒。会话列表分组头「⋯」的管理菜单不走这里。
    function showWorkspacePickerForScope(anchor: any): void {
        if (!anchor) return;
        const session = currentSession();
        const sandbox = !!session && isNoWorkspaceSession(session);
        const currentPath = !sandbox && session ? String(sessionScopeRoot(session) || '') : '';
        const recentRaw = typeof workspaceMenu.recent === 'function' ? workspaceMenu.recent() : [];
        const recentPaths = (Array.isArray(recentRaw) ? recentRaw : [])
            .map((entry: any) => (entry && typeof entry === 'object' ? entry.path : entry));
        const sessionWorkspaces = sessionList()
            .filter((s: any) => s && !isNoWorkspaceSession(s) && !isArchived(s) && !isSideChat(s))
            .map((s: any) => ({path: sessionWorkspacePath(s), updatedAt: Number(s.updatedAt) || 0}));
        const applyWorkspace = (dir: any): void => {
            const next = String(dir || '').trim();
            if (!next) return;
            // 先改绑会话再切根：单工作区切根会走 refreshSessionList → adoptWorkspaceSession，
            // 那时会话已属新根才不会被切到我别的会话（保留当前空会话与草稿）。
            if (!workspaceNav.rebindEmptySessionToRoot(next)) return;
            if (typeof workspaceMenu.switchRoot === 'function') workspaceMenu.switchRoot(next);
        };
        showWorkspacePicker({
            anchor,
            currentPath,
            sandbox,
            recentPaths,
            sessionWorkspaces,
            onPickWorkspace: (path: string) => applyWorkspace(path),
            onOpenFolder: () => {
                if (typeof workspaceMenu.pickFolder !== 'function') return;
                Promise.resolve(workspaceMenu.pickFolder())
                    .then((dir: any) => { if (dir) applyWorkspace(dir); })
                    .catch((e: any) => flash('打开文件夹失败：' + ((e && (e.message || e)) || e), true));
            },
            onPickSandbox: () => { workspaceNav.rebindEmptySessionToSandbox(); },
        });
    }
    // 会话生命周期在 session/ai-session-lifecycle.ts：删会话的十项连带清理收口成 cleanup 端口组（漏一项就是内存残留）；
    const lifecycle = createAISessionLifecycle({
        sessions: {
            sides:{load:ensureSessionLoaded,detach:id=>sidechatMod.detach(id),failed:id=>sidechatMod.hasFailed(id)},
            draftsOf: id => [...sideDrafts.values()].filter(d=>d.sideOf===id),
            list: () => sessionList(),
            current: () => currentSession(),
            byId: (id) => sessionById(id),
            activeId: () => activeSessionId(),
            activityOf: (session: any) => sessionActivity(session),
        },
        busy: {
            isBusy: (id, opts) => isSessionBusy(id, opts),
            turnStarting: (id) => startingTurns.has(id),
            compactPreparing: (id) => compactPreparationSessionId() === id,
            compactLabel: (id) => compactOf(id),
        },
        registry: {
            add: (session: any) => sessionRegistry.add(session),
            removeById: (id) => {
                forgetAppMessages(id);
                archivePages.drop(id);
                sessionRegistry.removeById(id);
            },
        },
        store: {
            useDisk: () => sessionUseDisk(),
            remove: (id) => sessionStore.removeSession(id),
            onError: (error: any) => notifySessionStoreError(error),
            flush: () => (sessionStore && sessionStore.flush ? sessionStore.flush() : null),
        },
        persist: {
            sessions: persistence.persist,
            saveConfig: () => cfgWriter.save(),
            queueLog: (session: any) => queueLogSave(session),
        },
        cleanup: {
            approvalRules: (id) => commandApprovalRules.delete(id),
            modelNotes: (id) => modelNotes.discard(id),
            composerDraft: (id) => { sidechatMod.detach(id); dropComposerDraft(id); },
            prompt: (id) => promptSvc.forget(id),
            subAgents: (id) => stopSubAgentsOf(id),
            subAgentRecords: (id) => dropSubAgentRecordsOf(id),
            desktop: (session: any) => releaseDesktopControl(session),
            queue: (id) => clearQueueForSession(id),
            mailbox: (id) => noticesMod.dropSession(id),
            hiddenBrowser: (id) => (backend.BrowserHiddenRelease ? backend.BrowserHiddenRelease(id) : null),
        },
        ui: {
            flash: (message, isError) => flash(message, isError),
            renderList: () => renderSessionList(),
            syncActiveUi: () => syncActiveSessionUI(),
            updateComposer: () => updateComposerState(),
            confirm: (text, onOk, okLabel, title) => askConfirm(text, onOk, okLabel, title),
            nameDialog: showNameDialog,
            promptFallback: (title, value) => window.prompt(title, value) as any,
        },
        create: {
            makeWithRoot: () => makeSessionWithRoot(),
            createData: (title, opts) => createSessionData(title, opts),
            forkMessages: (session, index) => forkMessages(session, index),
            forkSettings: (session: any) => forkSettings(session),
            viewRoot: () => viewRoot(),
        },
        pending: {
            clearEdit: () => { pendingEdit = null; },
            invalidateSwitch: () => invalidatePendingSwitch(),
        },
        log: (channel, id, event: any, opts: any) => logActivity(channel, id, event, opts),
        goal: {halt: (id: string) => goalRuntime.host.halt(id)},
        workspace: {
            isMulti: () => isMultiWorkspace(),
            windowPath: () => windowWorkspacePath(),
            pathOf: (session: any) => sessionWorkspacePath(session),
        },
        notices: {flush: (id) => flushAgentNotices(id)},
    });
    lifecycle.bind({
        switch: (id: any, reason: any) => switchSession(id, reason),
        setActive: (id: any) => commitSessionSelection(id, undefined, true), // 生命周期改选前已显式作废旧意图
        isUnbound: (session: any) => isNoWorkspaceSession(session),
        saveDraft: (id: any) => saveComposerDraft(id),
        loadDraft: (id: any, session: any) => loadComposerDraft(id, session),
        discardVirgin: (session: any) => sessionVirgin.discardIfVirgin(session),
    });
    function newNoWorkspaceSession() { return sessionCreateMod.newNoWorkspaceSession(); }
    function newChatSession() { return sessionCreateMod.newChatSession(); }
    function showNewSessionMenu() { return sessionCreateMod.showNewSessionMenu(); }
    function newSessionInWorkspace(group: any) { return sessionCreateMod.newSessionInWorkspace(group); }
    function requestNewSession() { return sessionCreateMod.requestNewSession(); }
    function requestNewSessionHere(anchor: any) { return sessionCreateMod.requestNewSessionHere(anchor); }

    // 分组簿记（phase5 C3 拆到 session/ai-session-groups.js）：设置/筛选/重命名/解散，
    // 会话数组与持久化经 deps getter 注入；创建/切换会话的状态机流程留在宿主。
    const groupsMod = createAISessionGroups({
        sessions: () => sessionList(),
        currentSession: () => currentSession(),
        sessionWorkspacePath: (session) => sessionWorkspacePath(session),
        logActivity: (...args: Parameters<typeof logActivity>) => logActivity(...args),
        persistSessions: () => persistSessions(),
        renderSessionList: () => renderSessionList(),
        flash: (...args: Parameters<typeof flash>) => flash(...args),
        showNameDialog: (...args: Parameters<typeof showNameDialog>) => showNameDialog(...args),
        askConfirm: (...args: Parameters<typeof askConfirm>) => askConfirm(...args),
    });
    const setSessionGroup = (...args: Parameters<typeof groupsMod.setSessionGroup>) => groupsMod.setSessionGroup(...args);
    const renameSessionGroup = (...args: Parameters<typeof groupsMod.renameSessionGroup>) => groupsMod.renameSessionGroup(...args);
    const dissolveSessionGroup = (...args: Parameters<typeof groupsMod.dissolveSessionGroup>) => groupsMod.dissolveSessionGroup(...args);

    // 分组头「⋯」→ 在此分组新建会话：建在分组所属工作区并直接归入该分组；跨工作区分组走软切换。
    // 落盘前不写 activeSessionId，免得把外区会话登记到本窗口当前工作区的 active 记录里。
    function exportSession(target?: any) { return sessionExportMod.exportSession(target); }

    // ---------- 对话日志（自动落盘） ----------

    async function getAILogRoot() {
        const root = aiNormalizePath(await getAIAppDir());
        if (!root) throw new Error('无法定位应用数据目录');
        return aiJoinPath(root, 'ai-logs');
    }

    async function ensureAILogDir() {
        const dir = await getAILogRoot();
        if (backend.AIEnsureDir) await backend.AIEnsureDir(dir);
        return dir;
    }

    // 落盘机（Markdown 构建 / 图片归档 / 400ms 防抖按会话排队）搬进 ai-session-disk.js（方案 M3）。
    const conversationLog = createAIConversationLog({
        backend,
        getConfig: () => config,
        ensureLogDir: () => ensureAILogDir(), onIdle: hydration.scheduleEvict,
        persistSessions,
        flash,
        notifyFailure,
        // 惰性转发：ask 文案别名随工具卡模块构造（面板末尾）
        askStateLabel: (...args: Parameters<typeof askStateLabel>) => askStateLabel(...args),
        askResultText: (...args: Parameters<typeof askResultText>) => askResultText(...args),
        joinPath: (...args: Parameters<typeof aiJoinPath>) => aiJoinPath(...args),
    });
    // ── session 域「动作类」装配（组合工厂 B4）──────────────────────────
    // 导出 / 数据诊断 / 自省 / 环境自检 / 三个只读查询 / 会话命令 / 新建命令 / 编排执行会话这八组的 deps 原本在这里与文件后段逐键
    // 写死（约 160 行）。现在只付一次端口成本，由 compose/session-actions-factory.ts 集中装配；端口按「借来做什么」分组，见该文件的
    // 端口类型（每组都有名字，比 70 个平铺键好审）。端口里除 backend / aiUiPort 外全是惰性箭头：多数依赖指向本行之后才构造的别名
    // （estimateCurrentTokens / startCompact 等），提前求值会撞 TDZ。宿主状态一律 getter/setter：config 是可变 let；预算锚点
    // 被自省的跨会话统计「存 → 无锚点组装 → finally 还原」来回读写，工厂里留副本会把上下文环永久降到字符口径。
    const sessionActionsDomain = createSessionActionsDomain({
        backend,
        ui: aiUiPort,
        notices: {flash, showNote, ensureOpen},
        dialogs: {node: dialogNode, button: dialogButton, open: openAIDialog, close: closeAIDialog, copyText},
        sessions: {list: sessionList, current: currentSession, byId: sessionById, activeId: activeSessionId,
            load: ensureSessionLoaded, messageCount: sessionMessageCount},
        scope: {of: currentScopeOf, root: sessionScopeRoot, workspacePath: sessionWorkspacePath,
            workspaceKey: (session: any) => aiWorkspaceKey(sessionWorkspacePath(session)), window: windowWorkspacePath,
            write: (session: any, scope) => permissionState.setScope(session, scope)},
        context: {windowOf: contextWindowOf, tools: (session: any) => toolsTokenEstimate(session),
            estimateCurrent: (...args: Parameters<typeof estimateCurrentTokens>) => estimateCurrentTokens(...args),
            estimateMessages: (...args: Parameters<typeof estimateApiMessagesContext>) => estimateApiMessagesContext(...args)},
        messages: {build: (...args: Parameters<typeof buildApiMessages>) => buildApiMessages(...args), promptTextOf: (id) => promptTextOf(id)},
        models: {profileOf, entryOf, catalog: catalogLookupSource, pick: subAgentModelPick, pin: pinSessionModel, label: modelRefLabel,
            resolveRef: (ref) => resolveModelRefTarget(ref, config.profiles, config.profileGroups)},
        // config = ai-config.json（账号 / 模型 / 阈值）；formatSettings = settings（界面 / 瘦身开关）。
        // 两者是不同对象，别合并：会话自省的「实时瘦身」读的是后者。
        state: {config: () => config, formatSettings: () => settings, storageMode: () => persistence.effectiveMode(),
            anchor: contextEstimate.anchor},
        activity: () => (typeof opts.activityLog === 'function' ? opts.activityLog() : null),
        // queueLogSave 是函数声明（hoisted）：sessionListMod 构造期就把它当依赖传进来
        persist: {sessions: persistSessions, logSave: (session: any) => queueLogSave(session)},
        // actor='ai' 不闪 user 提示；'值相同不改'、落盘、刷列表、留痕都在 groupsMod 里
        groups: {resolveGroupName: resolveSessionGroupName, applyGroup: (target: any, value) => setSessionGroup(target, value, 'ai')},
        registry: {add: (session: any) => sessionRegistry.add(session), remove: (session: any) => sessionRegistry.remove(session)},
        turn: {start: (session: any, message, extra: any) => startSessionTurn(session, message, extra),
            stop: (stream: any) => stopGeneration(stream), stream: (id) => streamOf(id),
            compactingOf: (id) => compactOf(id), canStart: (id) => canAutoStartTurn(id).ok,
            isIdle: (target: any) => !streamOf(target && target.id) && !compactRun() && !compactPreparationSessionId(),
            isCompacting: () => !!(compactRun() || compactPreparationSessionId()),
            startCompact: (options: any) => startCompact(options), requestApproval: (...args: Parameters<typeof requestActionApproval>) => requestActionApproval(...args)},
        create: {session: (title: any, sessionOpts: any, baseSession: any) => makeSessionWithRoot(title, sessionOpts, baseSession),
            openPanel: () => open(true), newSession: () => newSession(),
            // 第三参（extra）由 submitText 并进起轮 options：新建会话的 focus 路径靠它带 crossSession 来源标记
            submit: (message, extra: any) => submitText(message, null, extra)},
        readiness: {focus: () => typeof newSession === 'function' && typeof submitText === 'function',
            background: () => typeof createSessionData === 'function' && typeof startSessionTurn === 'function'},
        // 切会话委派给宿主的 switchSession（草稿 / 订阅 / 焦点都归它）；'bridge' 是来源标记
        switchTo: (id: any) => (typeof switchSession === 'function'
            ? switchSession(id, 'bridge')
            : Promise.reject(new Error('会话桥不可用'))),
        mcp: {state: () => mcpMod.getState(), pluginErrors: () => getPluginLoadErrors()},
        desktop: {installed: () => toolsFunctions.desktopInstalledForUI(), enabledOn: (target: any) => desktopMod.enabledOn(target),
            activeOn: (target: any) => desktopMod.activeOn(target)},
        runtime: {panelOpen: () => isOpen(), mode: () => mode, appControlOn: () => appControlOn(),
            queueItems: () => currentQueueItems(), pendingCount: () => approvals.pending.size()},
        normalizeOrchestration: (value: any) => normalizeSessionOrchestration(value),
        // 无头续跑（--resume / --fork-session）需要的三个宿主能力：忙判定、跨窗租约、新会话骨架。
        cliTarget: {
            isBusy: (id) => isSessionBusy(String(id || '')),
            leaseBusy: async (id) => {
                if (!backend.AISessionLeaseStatus) return false;
                const st: any = await backend.AISessionLeaseStatus(String(id || ''));
                return !!(st && st.busy);
            },
            createData: (title) => createSessionData(String(title || ''), {}),
        },
        // 放在 conversationLog 之后：appendAskMarkdown 是 ask 文案的宿主实现，随日志工厂可见
        appendAskMarkdown: (...args: Parameters<typeof conversationLog.appendAskMarkdown>) => conversationLog.appendAskMarkdown(...args),
    });
    // 解构名与原来的局部变量一一对应（下游几十处引用），后段那批模块不再单独装配。
    const {
        sessionExport: sessionExportMod, diagnostics: sessionDiagnostics, insight: insightMod,
        health: healthReportMod, queries: sessionQueries, commands: sessionCommands,
        createCommand, orchestration: orchestrationSessions, cliSessionTarget,
    } = sessionActionsDomain;

    // 函数声明（hoisted）：sessionListMod 构造期就把 queueLogSave 当依赖传进来， 用 const 箭头会在「构造先于本行执行」时命中 TDZ。
    function queueLogSave(session: any) {
        return conversationLog.queueLogSave(session);
    }

    async function openAILogDir() {
        try {
            const dir = await ensureAILogDir();
            if (backend.ShowInFolder) await backend.ShowInFolder(dir);
            else flash('日志目录：' + dir);
        } catch (e) {
            flash('打开日志目录失败：' + errText(e), true);
        }
    }

    // 会话数据诊断（先弹对话框再填内容，每一项如实报告）的装配也在上文的 sessionActionsDomain：长会话读取 / 重放要几秒，
    // 点完没反应会被当成没点上，这条交互契约在 session/ai-session-diagnostics.ts 里。

    function showSessionDiagnostics(session: any) {
        return sessionDiagnostics.show(session);
    }

    // ---------- 管理对话框 / 提示词 / 记忆 / 技能 ----------

    // 对话框基建（openAIDialog / closeAIDialog / dialogNode / dialogButton）搬进
    // ai-manage-dialogs.js（方案 M4）。函数声明（hoisted）保持既有调用点与 ctx 转发不变。
    function openAIDialog(...args: any[]) { return dialogsMod.openAIDialog(...args); }
    function closeAIDialog() { return dialogsMod.closeAIDialog(); }
    function dialogNode(...args: any[]) { return dialogsMod.dialogNode(...args); }
    function dialogButton(...args: any[]) { return dialogsMod.dialogButton(...args); }

    // 权限概览（app_control 的 get_permissions）：探针表与文本在 security/ai-permissions-report.js。
    const permissionReportMod = createAIPermissionsReport({
        decidePermission, resolveScopePolicy, currentScopeOf,
        getConfig: () => config,
    });

    // 环境自检（get_health）的装配同样在上文的 createSessionActionsDomain（B4）。

    // 压缩转录与请求组装已归位 ai-compact.js（主会话与子代理共用一份）。压缩生命周期（发起 → 等写盘 → 租约 / 重读 → 请求 → 收尾结算）
    // 在 ai/session/ai-compact-flow.ts（S7）。这里只留接线与薄转发。deps 一律箭头透传：flushMessageQueue / flushAgentNotices /
    // updateComposerTakeover 等依赖定义在更晚处，构造期做值快照会撞 TDZ。压缩模块的 UI 出口（R6）：与两个 turn 模块同构，但
    // streaming-ui 带 on（压缩起止各一次）。
    const compactUiDispatch = {
        'messages-dirty': (e: any) => renderMessages(e.keepScroll),
        'streaming-ui': (e: any) => (setStreamingUI as any)(e.on),
        'send-state-dirty': () => updateSendState(),
        'context-count-dirty': () => updateContextCount(),
        'composer-takeover-dirty': () => updateComposerTakeover(true),
    };
    const compactUi = {notify: (event: any) => (compactUiDispatch as Record<string, any>)[event.type] && (compactUiDispatch as Record<string, any>)[event.type](event)};

    // 压缩模块的兄弟域契约（R6）：一行一个端口，按「模块借来做什么」分组。
    const compactLease = {releaseNow: (id: any) => releaseLeaseNow(id), releaseTurn: (id: any, cb: any) => releaseTurnLease(id, cb), ownerLabel: () => leaseOwnerLabel()};
    const compactStore = {ready: () => sessionUseDisk(), whenIdle: (id: any) => sessionStore.whenIdle(id), persist: (x: any) => sessionStore.persistSession(x), sameLogStat: (a: any, b: any) => sessionStore.sameLogStat(a, b), reload: (x: any) => sessionStore.reloadSession(x), commit: sessionStore.commitCompact};
    const compactNotices = {renderedSessionId: transcriptView.lastRenderedId, note: showNote, clearNoteKind, flash, desktop: (o: any) => notifyDesktop(o),
        retry: (id: string, instruction: string) => turnDomain.requestCompactSmart({instruction}, {session: sessionById(id), toggle: false})};
    const compactQueue = {paused: (id: string) => queueMod.isQueuePaused(id), waiting: (id: string) => !!queueMod.itemsForSession(id).length, flush: (id: any) => flushMessageQueue(id), notices: (id: any) => flushAgentNotices(id), allNotices: (o: any) => flushAllAgentNotices(o)};
    const compactPersist = {sessions: () => persistSessions(), logSave: (x: any) => queueLogSave(x), archived: (x: any, m: any) => pushArchivedMessages(x, m)};
    const compactSessions = {wakePending: () => sessionList().some((s: any) => s.pendingCompact?.waitingForSlot && !streamOf(s.id) && insightMod.runPendingCompact(s)), current: () => currentSession(), byId: (id: any) => sessionById(id)};
    const compactStreams = {get: (id: any) => streamOf(id)};
    const compactRequestCfg = {measure: (s: any) => contextEstimate.measure(s, null, promptSvc.textOf(s.id) || effectiveSystemPrompt(s)) + toolsTokenEstimate(s), forProfile: (p: any, e: any) => configForProfile(p, e), currentTokens: (x: any) => estimateCurrentTokens(x), helperTarget: () => helperModelTarget('summary')};

    const compactFlow = createAICompactFlow({
        getConfig: () => config,
        backend,
        lease: compactLease,
        store: compactStore,
        notices: compactNotices,
        queue: compactQueue,
        persist: compactPersist,
        sessions: compactSessions,
        streams: compactStreams,
        requestCfg: compactRequestCfg,
        ui: compactUi,
        isOpen,
        notifySideChatHosts,
    });
    const startCompact = (...args: Parameters<typeof compactFlow.startCompact>) => {
        if (nextSuggestion) nextSuggestion.invalidate('compact');
        return compactFlow.startCompact(...args);
    };
    const finishCompact = (...args: Parameters<typeof compactFlow.finishCompact>) => {
        const result = compactFlow.finishCompact(...args);
        if (nextSuggestion) nextSuggestion.sync();
        return result;
    };
    const cancelOneShot = (...args: Parameters<typeof compactFlow.cancelOneShot>) => compactFlow.cancelOneShot(...args);
    const cancelCompactPreparation = (...args: Parameters<typeof compactFlow.cancelCompactPreparation>) => compactFlow.cancelCompactPreparation(...args);


    // 用户手点的隔离区操作（pill / 菜单 / /worktree / 胶囊丢弃）没有 AI 工具调用可落历史，合成一条 worktree_manage 的 assistant+tool
    // 消息对写进会话历史（同 /init 的做法）——重启后对话里仍能看到「这个隔离区是什么时候建的、什么时候丢的」（对齐 ZCode 的
    // 「已创建 worktree」timeline part）。
    function recordWorktreeToolEvent(session: any, argsObj: any, content: any) {
        if (!session) return;
        const callId = aiNowId('wt-');
        const args = JSON.stringify(argsObj);
        session.messages.push({
            role: 'assistant',
            content: '',
            reasoning: '',
            thinkingSignature: '',
            toolCalls: [{id: callId, name: 'worktree_manage', arguments: args}],
            model: '',
            status: 'done',
            ts: Date.now(),
        });
        session.messages.push({
            role: 'tool',
            toolCallId: callId,
            name: 'worktree_manage',
            arguments: args,
            content,
            status: 'done',
            ts: Date.now(),
        });
        if (isOpen() && currentSession() === session) renderMessages(true);
        persistSessions();
    }

    // /init 的流程体在 agent/ai-init-agents-md.ts（B36）：忙拒绝 / 无工作区 / 已存在 /
    // 首次创建 / 写后收尾五条分支可在 node 里跑；面板只给工作区事实、标准写闸与持久化出口。
    const initAgentsMd = createAIInitAgentsMd({
        sessions: {current: () => currentSession(), isOpen: () => isOpen()},
        // syncStreamView 仍在这里调用：它顺带把镜像 stream 对齐到当前会话（读之前必须对齐）
        guard: {busy: () => syncStreamView() || compactOf((currentSession() || {}).id)},
        workspace: {projectRoot: () => aiProjectRoot(), join: (root, rel) => aiJoinPath(root, rel)},
        files: {readText: (path, limit) => readTextFile(path, limit)},
        write: {apply: (session: any, toolMessage: any, info: any) => applyWorkspaceWrite(session, toolMessage, info)},
        persist: {sessions: () => persistSessions(), log: (session: any) => queueLogSave(session)},
        ui: {note: (text, isError) => showNote(text, isError), renderMessages: (keepScroll) => renderMessages(keepScroll)},
    });
    function runInitAgentsMd() {
        return initAgentsMd.run();
    }

    // 斜杠命令（阶段 3 拆出：ai-slash.ts；slashState 与输入区共享同一对象）
    const slashMod = createAISlash({
        workspace: {
            sessionId: () => currentSession()?.id || '', scopeRoot: currentSessionScopeRoot, joinPath: aiJoinPath,
            findFiles: (root, pattern) => backend.FindFiles(root, pattern, 16),
            createWorktree: (label: string, opts?: {provider: 'snapshot'}) => worktreeMod.createForSession(currentSession(), label, opts),
        },
        ui: {...aiUiPort, openSide: question => {
            if (pendingEdit || groupBridge.getPanelView() === 'group') return false;
            return !!openSideChat({question});
        }},
        el,
        slashState,
        positionOverlays,
        resizeInput: (...args: Parameters<typeof resizeInput>) => resizeInput(...args),
        contextSummaryText,
        // /compact：生成中登记排队；已排队时覆盖合并（toggle:false——命令要的是「压」不是取消）
        startCompact: (opts?: {instruction?: string}) => turnDomain.requestCompactSmart(opts, {toggle: false}),
        clearCurrentSession,
        showNote,
        showModelPicker,
        exportSession,
        showMemoryDialog,
        openSettings,
        // /schedule 走定时任务应用页面标签页（悬浮窗降级回对话框）
        openSchedulesPage,
        attachSkillByName: (...args: Parameters<typeof attachSkillByName>) => attachSkillByName(...args),
        showSkillsDialog,
        handlePlanCommand,
        runInitAgentsMd,
        listSkills: (...args: Parameters<typeof listSkills>) => listSkills(...args),
        addAttachment: (...args: Parameters<typeof addAttachment>) => addAttachment(...args),
        sendComposerMessage: (text) => composerMod.sendComposerMessage(text),
        sendBridgeMessage: (participant, content, replyTo) => sendBridgeMessageFromSession({backend, session: currentSession(), pending: sessionsPending(), participant, content, replyTo}),
    });
    const hideSlash = () => slashMod.hideSlash();
    const updateSlash = () => slashMod.updateSlash();
    const runSlashCommand = (command: any) => slashMod.runSlashCommand(command);
    const handleSlashText = (text: any) => slashMod.handleSlashText(text);
    // 技能缓存失效的斜杠侧出口（上方 invalidateSkillsCache 经它同步清空补全缓存）
    slashSkillsInvalidate = () => slashMod.invalidateSkills();

    // sessionOverride：支线标签页的 /clear 清的是标签页里的会话（面板没显示它）。
    // 无参调用 = 面板当前会话，行为不变。
    function clearCurrentSession(sessionOverride?: any) {
        const session = sessionOverride || currentSession();
        if (!session) return;
        const notify = sessionOverride ? flash : showNote;
        if (isSessionBusy(session.id)) {
            notify('请先停止当前生成，再清空会话。', true);
            return;
        }
        askConfirm('清空当前会话的全部消息？', () => {
            // 正文没载入时既不能清（内存里是空的）也不能重置日志（会被护栏拦下）
            if (session._stub) {
                notify('这个会话还没载入，稍等一下再试', true);
                return;
            }
            const doClear = () => {
                session.messages = [];
                commandApprovalRules.delete(session.id);
                modelNotes.discard(session.id);
                // 清空会话 = 这轮对话换来的临时授权一起作废：后台浏览器 / 站点 / 脚本指纹
                // 全部恢复逐次询问（否则 /clear 后同一脚本仍会静默执行）。
                session.browserBackgroundGrant = false;
                session.browserScriptAllow = [];
                session.browserActAllowOrigins = [];
                session.summary = null; delete session.sideSource;
                session.archived = [];
                // 清空会话也要抹掉压缩累计用量，否则统计行残留旧 token（审查 M1）
                session.archivedUsage = null;
                // 显式清空：写盘兜底据此放行 null（否则归档段旧值会被塞回来）
                session._archivedUsageCleared = true;
                // 清空要真正抹掉磁盘上的历史，而不是追加 reset 事件继续留着明文。
                if (sessionUseDisk()) sessionStore.resetSession(session);
                session._loadError = '';
                session._mids = [];
                session._archivedMids = [];
                persistSessions();
                notifySideChatHosts(session.id);
                if (currentSession() === session) {
                    renderMessages();
                    updateComposerState({contextUpdated: true});
                    // 退场后空态淡入，避免长消息瞬间变成空态的硬切换
                    const emptyEl = el.messages && el.messages.querySelector('.ai-empty');
                    if (emptyEl) emptyEl.classList.add('ai-clear-enter');
                }
            };
            // 面板当前会话且有消息：先让旧消息淡出上移，动画结束再真正清空。
            // 支线标签页的 /clear 由宿主自己渲染，不加面板动画；系统开了「减少动画」直接清空。
            const host = el.messages;
            const reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
            if (currentSession() === session && host && host.children.length && !reduceMotion) {
                host.classList.add('ai-clearing');
                setTimeout(() => {
                    host.classList.remove('ai-clearing');
                    doClear();
                }, 190);
            } else {
                doClear();
            }
        }, '清空', '清空会话');
    }


    // ---------- 内容视图：会话 | 群聊（视图状态与挂载在 group/ai-group-bridge.ts，本闭包只留薄转发） ----------
    const groupBridge = createAIGroupBridge({
        panel,
        el,
        open,
        flash,
        get onViewChange() { return onViewChange; },
        get mountGroupChatView() { return mountGroupChatView; },
    });
    const setPanelView = (...args: Parameters<typeof groupBridge.setPanelView>) => groupBridge.setPanelView(...args);

    // ---------- 显示方式与几何 ----------
    // 函数体在 compose/panel-factory.ts（B15）。下面三个是提升转发：宿主仍有按值取用的调用点（setMode、构造期
    // refreshDockFill、init / open 的 applyMode），改成 const 会在构造期命中 TDZ。
    function refreshDockFill() { return panelWindow.refreshDockFill(); }
    function applyMode(nextMode: any, persist: any) { return panelWindow.applyMode(nextMode, persist); }
    function setMode(next: any) { return panelWindow.setMode(next); }

    // ---------- 悬浮窗专用：全屏 / 收起（只保留标题栏） ----------
    // setFloatCollapsed 在设置域端口里按值传（构造期取值），留着提升转发壳。
    function setFloatCollapsed(next: any) { return panelWindow.setFloatCollapsed(next); }


    function reloadStoredAIState() {
        if (floatWindow) return;
        if (!cfgWriter.useDisk()) {
            config = loadAIConfig();
        } else if (cfgWriter.isLoaded()) {
            reloadAIConfigFromDisk();
        }
        // 会话侧的读盘策略（节流 / 模式 / 保护闸 / meta 快速比较 / flush 后重读 / overlay 合并）
        // 全在持久化控制器；这里只按结果决定要不要重画。
        persistence.reloadOnOpen().then((result: any) => {
            // replaced 已由 onReloadApplied 同步收尾，不能在 Promise 返回后再同步一次。
            if (result?.status === 'unchanged') renderSessionList();
        }).catch(() => {});
    }

    function open(force: any) {
        const show = floatWindow ? true : (typeof force === 'boolean' ? force : !isOpen());
        // 面板开合都让预测预览失效：关掉再打开不能看到上一轮的建议。
        if (show !== isOpen() && nextSuggestion) nextSuggestion.invalidate('panel-toggle');
        if (show) {
            if (!floatWindow) {
                if (anyStreaming() || compactRun()) renderSessionList();
                else reloadStoredAIState();
            } else if (!anyStreaming()) {
                // 浮窗：只重读配置（不动会话），主窗口改完设定后切回来就能拿到新名字 / 新风格
                reloadAIConfigFromDisk();
            }
            // 打开 AI 不改变用户选择的侧栏；窄窗仍可由活动栏或收起按钮手动切换。
            panel.classList.remove('hidden');
            applyMode(mode, false);
            if (groupBridge.getPanelView() === 'group') {
                // 群聊视图接管面板：会话列表 / 消息渲染 / 输入聚焦都跳过，聚焦群聊输入框
                positionOverlays();
                setTimeout(() => { const focus = groupBridge.getGroupViewFocus(); if (focus) focus(); }, 0);
            } else {
                // 面板重新可见时，当前会话视为已查看。
                clearSessionUnread(currentSession());
                renderSessionList();
                renderProfileSelect();
                setStickBottom(true);
                // 启动后几秒内点开面板时可能还在读盘：renderMessages 会自己退成加载态
                renderMessages(false);
                updateComposerState({contextUpdated: true});
                refreshSystemPromptEstimate();
                positionOverlays();
                refreshMemoryPath();
                refreshGitEntry();
                setTimeout(() => {
                    if (el.input) el.input.focus();
                    if (stickBottomOn()) scrollToBottom(false);
                }, 0);
            }
        } else {
            panel.classList.add('hidden');
            if (dockParent) dockParent.classList.remove('ai-dock-fill');
            hideSlash();
            hideCtxPop();
            closeTurnUsagePop();
            closeAIDialog();
            closeHostLightbox(panel);
        }
        if (!floatWindow) {
            settings.aiPanelOpen = show;
            saveSettings();
        }
        updateEntryButtons();
        updateContextCount();
        onLayout();
        notifyStructure();
        // 面板重新打开：按当前状态重画预览（该会话有常驻建议、输入区空着就显示）。
        if (show && typeof nextSuggestion !== 'undefined' && nextSuggestion) nextSuggestion.sync();
    }

    function toggle(force?: any) {
        open(force);
    }

    // ---------- 停靠分屏的左右互换 ----------
    // 左右互换与尺寸拖拽在 compose/panel-factory.ts：拖拽四个入口由工厂自己挂到 bind() 上，主文件不经 resize 端口转手。
    function applyPanelSide() { return panelWindow.applyPanelSide(); }


    // ---------- 设置页 ----------


    // ---------- 绑定面板交互 ----------


    // 悬浮窗强制退出：优先 ForceClose（后端置 forceClose 后关掉当前窗口，不受
    // dirty/aiRunning 的 beforeClose 拦截影响）；绑定不可用时只关当前窗口。
    function forceQuitFloatWindow() {
        try {
            if (backend.ForceClose) {
                backend.ForceClose();
                return;
            }
        } catch {}
        try {
            // v3 的 runtime.Quit 是应用级退出——浮窗只能关自己。
            if (window.runtime && window.runtime.WindowClose) window.runtime.WindowClose();
        } catch {}
    }

    // panel 域的装配（三个绑定工厂 + 消息区绑定 + 面板右键 + 回底按钮 + 拖拽手柄）在
    // compose/panel-factory.ts。主文件只给端口：这批绑的是面板骨架，换掉 chat 域实现也不用改。
    const panelDomain = createPanelDomain({
        el,
        panel,
        document,
        window,
        currentSession: () => currentSession(),
        nodes: {
            activityButton,
            toolbarButton,
            sessionActionNewBtn,
            sessionActionNewChev,
            sessionActionNewMoreBtn,
            sessionActionAutoBtn,
            sessionActionSendBtn,
            sessionMoreBtn,
        },
        windowCtl: {
            toggle: () => toggle(),
            open: (value) => open(value),
            ensureOpen: () => ensureOpen(),
            floatWindow: () => !!floatWindow,
            hasRunningTurn: () => streams.size > 0 || !!compactRun(),
            forceQuitFloatWindow: () => forceQuitFloatWindow(),
            dialogs: {
                node: (...args: Parameters<typeof dialogNode>) => dialogNode(...args),
                button: (...args: Parameters<typeof dialogButton>) => dialogButton(...args),
                open: (...args: Parameters<typeof openAIDialog>) => openAIDialog(...args),
                close: () => closeAIDialog(),
            },
        },
        sessionActions: {
            requestNew: () => requestNewSession(),
            requestNewHere: (anchor: any) => requestNewSessionHere(anchor),
            showMenu: () => showNewSessionMenu(),
            openSchedules: () => openSchedulesPage(),
            openDeliver: () => openDeliverComposer(),
        },
        menus: {
            showMoreMenu: () => showMoreMenu(),
            showAttachMenu: () => showAttachMenu(),
            openExpandEditor: () => composerMod.openExpandEditor(),
            showPermissionMenu: () => showPermissionMenu(),
            desktopEntry: {
                toggle: () => setDesktopControlEnabled(sessionById(desktopMod.ownerId()),false,{}),
                // 标题胶囊改走这里：打开内容区「桌面控制」标签页（跑马灯仍是立即收回）
                openTab: () => desktopMod.ownerId() && desktopMod.ownerId() !== currentSession()?.id ? switchSession(desktopMod.ownerId(),'desktop') : desktopOpsView?.openTabForCurrent(),
            },
            togglePlanMode: () => togglePlanMode(),
            showModelPicker: () => showModelPicker(),
            showSessionListMenu: () => showSessionListMenu(),
            // 上下文胶囊 + 弹层共用的手动压缩入口：生成中排队、再点取消（turn 域统一语义）
            startCompact: (options?: any) => turnDomain.requestCompactSmart(options),
            dismissCtxBanner: () => dialogsMod.dismissCtxBanner(),
            archiveSession: (session: any, archived) => lifecycle.archiveSession(session, archived),
            showGitMenu: () => showGitMenu(),
        },
        popovers: {
            quota: {
                peek: (profileId) => usageQuota().peek(profileId),
                query: (profile: any, event: any) => queryUsageForAccount(profile, event),
                show: (profile: any, snapshot: any, anchor: any) => showUsagePopover(profile, snapshot, anchor),
            },
            statsPop: {
                toggle: (kind) => toggleStatsPop(kind),
                elementOf: (kind) => statsPopEl(kind),
                hideAll: () => hideStatsPops(),
                openKind: () => usageMod.openStatsPopKind(),
            },
            ctxPop: {toggle: () => toggleCtxPop(), hide: () => hideCtxPop()},
            changesPop: {hide: () => hideChangesPopover()},
        },
        sessionModelRef: (session: any) => sessionModelRef(session),
        transcript: {
            handleMessageClick,
            openTargets: openTargets ? (...args: Parameters<typeof openTargets>) => openTargets(...args) : undefined,
            showAIMessageContextMenu,
            scrollToBottom,
            updateScrollButton,
            loadEarlierMessages,
            scheduleOutlineSync,
            messagesBottomGap,
            scrollGesture,
            shrinkBurst,
            getScrollLastTop: () => viewport.lastTop(),
            setScrollLastTop: (top) => viewport.setLastTop(top),
        },
        showAIEditMenu: (event: any, target: any) => showAIEditMenu(event, target),
        editorCollapse: opts.editorCollapse || {collapse: () => {}, isCollapsed: () => false}, // 缺省兜底仅 float 窗 / 测试用；停靠窗口宿主必传
        // 窗口形态与几何（B15）：函数体在工厂里，主文件只给可变 let 的读写口与宿主重排出口。
        // mode / floatCollapsed / floatSizeBeforeCollapse / drag 都是 let，一律 getter/setter。
        geom: {
            mode: () => mode,
            setMode: (next) => { mode = next; },
            settings,
            dockParent,
            overlayParent,
            backend,
            flash: (...args: Parameters<typeof flash>) => flash(...args),
            floatCollapsed: () => floatCollapsed,
            setFloatCollapsed: (next) => { floatCollapsed = next; },
            sizeBeforeCollapse: {get: () => floatSizeBeforeCollapse, set: (value: any) => { floatSizeBeforeCollapse = value; }},
            drag: {get: () => drag, set: (value: any) => { drag = value; }},
            cursor: (value) => setDragCursor(value),
            saveSettings: () => saveSettings(),
            onLayout: () => onLayout(),
            notifyStructure: () => notifyStructure(),
            positionOverlays: () => positionOverlays(),
            refreshRail: () => refreshSessionRail(),
            stickBottom: () => stickBottomOn(),
            scrollToBottom: (...args: Parameters<typeof scrollToBottom>) => scrollToBottom(...args),
            updateScrollButton: () => updateScrollButton(),
            openPanel: (force) => open(force),
            isOpen: () => isOpen(),
            workspaceContext: () => getWorkspaceContext(),
            sessionScopeRoot: (...args: Parameters<typeof sessionScopeRoot>) => sessionScopeRoot(...args),
            side: () => (settings.aiPanelSide === 'right' ? 'right' : 'left'),
            setSide: (next) => { settings.aiPanelSide = next; },
        },
    });
    // 窗口形态与几何的出口：上面四个提升转发壳与 init / open 里的调用都指向它。
    const panelWindow = panelDomain.window;

    // 窗口关闭 / 重载（pagehide）：尽力取消本页所有在飞 search_text。
    // requestId 挂在正在运行的 tool 消息上；取消失败不阻塞卸载（Go 侧应用退出另有
    // CancelAllSearches 兜底，搜索任务结束/取消后注册表自动清空）。
    function cancelPageSearchRequests() {
        try {
            for (const session of sessionList() as any[]) {
                for (const msg of ((session && session.messages) || []) as any[]) {
                    if (!msg || msg.role !== 'tool' || !msg.searchRequestId) continue;
                    const requestId = String(msg.searchRequestId);
                    msg.searchRequestId = '';
                    try {
                        const pending = backend.CancelSearch ? backend.CancelSearch(requestId) : null;
                        if (pending && typeof (pending as any).catch === 'function') {
                            // 忽略原因：窗口正在销毁，取消失败不阻塞卸载
                            (pending as any).catch((e: any) => { console.warn('取消搜索失败', e); });
                        }
                    } catch (e) {
                        console.warn('取消搜索调用失败', e);
                    }
                }
            }
        } catch (e) {
            console.warn('关闭前取消搜索失败', e);
        }
    }

    function bindPanelInteractions() {
        panelDomain.bind();
        advisorPicker?.render();
        // 关窗 / 重载前把还没落盘的会话再冲一次：工具结果、轮次收尾这些消息都是异步追加的，用户刚看到结果就退出时不能只留在内存里
        // （磁盘模式才有意义，legacy 走 localStorage）。留在主文件而不进 panel 工厂：它读的是存储模式与会话加载状态，属持久化策略而非面板绑定。
        window.addEventListener('pagehide', () => {
            cancelPageSearchRequests();
            for (const id of desktopMod.snapshot().sessions) releaseDesktopControl({id});
            persistence.flushOnPageHide();
        });
        inputBindings.mount();
    }

    // ---------- 底部 composer 接管：提问 / 计划批准 ----------

    // 共享回合/审批状态保留原写入入口；输入区仅读会话、转发决策。
    const planDismissal = {
        getDismissedPlanApproval: () => dismissedPlanApproval,
        setDismissedPlanApproval: (value: string) => { dismissedPlanApproval = value; },
    };
    const {takeoverMod, currentPendingAskEntry} = createAIInputTakeover({
        view: {ui: aiUiPort, el, flash, positionOverlays, scrollToBottom, openPath},
        sessions: {compactOf, currentSession, sessionById, currentScopeOf, persistSessions, setScope, streamOf},
        approvals: approvals.takeover, questions: askFacade, systemTakeoverHost,
        plans: {openPlan, projectRulesPath, hasProjectScope, ...planDismissal, acceptPlan: (...args) => acceptPlan(...args)},
        decisions: {
            decideApproval, decideEnvCreation,
            toolMeta: (...args) => toolMeta(...args),
            notifyWaiting: (...args: Parameters<typeof markWaitingOnUser>) => markWaitingOnUser(...args),
        },
    });
    const {requestPatchApproval, renderPatchApprovalBody, updateComposerTakeover, planApprovalMessage, planApprovalKey} = takeoverMod;

    // propose_patch 执行体（预检 → 保存 → 审批 → 应用 → 熔断）；熔断表随模块自持。
    // 放在 requestPatchApproval 之后：补丁审批卡由 takeover 域提供，构造晚于本行。
    const patchExec = createAIPatchExec({
        backend,
        scopeRootOf: (session: any) => sessionScopeRoot(session),
        requestApproval: (...args: Parameters<typeof requestPatchApproval>) => requestPatchApproval(...args) as any,
        toolHalted: (...args: Parameters<typeof toolHalted>) => toolHalted(...args),
        refreshToolWrap: (...args: Parameters<typeof refreshToolWrap>) => refreshToolWrap(...args),
        recordChange,
        notifyFileChanged,
        joinPath: (...args: Parameters<typeof aiJoinPath>) => aiJoinPath(...args),
    });

    // 图片三层限制的投影消费端：启动时拉一次，composer / startSessionTurn 共用同一份。
    // 后端未就绪时回落 ai-image-policy.js 的内置快照（与 Go 侧数值镜像）。
    const imagePolicy = createImagePolicyStore({backend});
    const imageLimits = () => imagePolicy.get();

    const inputStack = createAIInputStack({
        view: {
            ui: aiUiPort, el, settings, showContextMenu, showNote, flash, notifyFailure, positionOverlays,
            updateSendState, updateContextCount,
        },
        files: {
            backend, getSelection, getWorkspaceContext, listSkills, pickFiles, readTextFile,
            readVideoFile: path => toolsFunctions.readVideoFile(path), showImagePreview: item => showImagePreview(item as Parameters<typeof showImagePreview>[0]),
            imageLimits, getScopeRoot: currentSessionScopeRoot, nextAttachSeq: () => ++attachSeq, openVirtualDoc, openTargets,
        },
        turn: {
            compactOf, currentSession, sessionById, syncStreamView, stopGeneration, entryOf,
            submitText, dropComposerDraft, isSessionBusy, streams, getStream: () => stream,
            startSessionTurn, setSessionUnread, onQueueOverBudget: session => { maybeAutoCompact(session); },
            videoSteerAllowed: (session) => modelVideoInputEnabled(profileOf(session), entryOf(session)),
        },
        commands: {
            hideSlash, moveSlashSelection: delta => slashMod.moveSlashSelection(delta),
            runSlashCommand, handleSlashText, slashState, suggestion: nextSuggestion,
        },
        pending: {...planDismissal, planApprovalMessage, hasPendingAsk: id => askFacade.hasPending(id)},
        mailbox: {
            notices: {listPending: () => noticesMod.listPending()},
            setChipCount: (chip, count, level) => setChipCount(chip, count, level),
            popKind: () => chipsPopKind, renderPop: kind => renderChipsPop(kind),
            hidePop: () => hideChipsPop(), switchSession: (id, reason) => switchSession(id, reason),
        },
        menu: {
            canExpand: () => !!openComposerExpandTabOutlet,
            createTimer: s => timerMod.openCreateDialog(undefined,s.id), createReminder: s => remindersMod.openCreateDialog(s),
            openDeliverComposer: session => openDeliverComposer({session}), openSideChat: (session,question) => openSideChat({session,question}),
            requestCompact: () => turnDomain.requestCompactSmart(), runInitAgentsMd: session => initAgentsMd.run({session,root:sessionScopeRoot(session),valid:()=>sessionById(session.id)===session && !sideDrafts.has(session.id) && !isSessionBusy(session.id) && !session.archivedAt}),
            showPromptDialog: target => showPromptDialog(target,()=>sessionById(target.id)===target, target.sideOf ? composerDrafts.readItems(target.id) : undefined), showMemoryDialog: () => showMemoryDialog(),
            showSkillsDialog, chatControls: {workspace: showWorkspacePickerForScope, canRebind: s => sessionVirgin.isVirgin(s) && !isSessionBusy(s.id)},
        },
        expand: {
            openComposerExpandTab: spec => openComposerExpandTabOutlet ? openComposerExpandTabOutlet(spec) : null,
            notifyComposerExpandPage: (id: string) => composerExpand.notifyHosts(id),
        },
    });
    const {composerMod, queueMod, inboxWaiters, showAttachMenu, openAttachmentDoc,
        renderMessageQueue, updateMailboxChip, renderMailboxPopInto} = inputStack;
    const composerExpand = createAIComposerExpandDomain(inputStack.expanded);
    const {flushMessageQueue, clearQueueForSession} = queueMod;
    const {renderAttachments, addAttachment, showAIEditMenu, attachPath, attachElement, attachImageDataUrl,
        attachSelection, referencePath, referenceSelection, addMessageQuote, attachSkillByName, resizeInput,
        currentQueueItems, pickAttachmentFiles, attachmentItemsFromClipboard,
        attachmentsFromDataTransfer, getAttachments, setAttachments} = composerMod;
    const attachPaths = (...args: Parameters<typeof composerMod.attachPaths>) => composerMod.attachPaths(...args);

    const inputBindings = createAIInputBindings({
        el, composer: composerMod,
        layout: {
            positionOverlays, scrollToBottom, updateSendState, updateSlash, hideSlash,
            toggleMailbox: () => toggleChipsPop('mailbox', el.chipQueue),
        },
        invalidateSuggestion: why => nextSuggestion?.invalidate(why),
        stop: {
            stopGeneration: (...args) => stopGeneration(...args),
            runningBackgroundCountOf: (id) => subagentsMod.runningBackgroundCountOf(id),
            currentSessionId: () => (currentSession() || {}).id || '',
            hasLiveStream: () => !!streamOf((currentSession() || {}).id),
        },
    });

    function updateComposerState(options?: {contextUpdated?: boolean}) {
        renderProfileSelect();
        updateScopeUI();
        updateSendState();
        if (!options?.contextUpdated) updateContextCount();
        updateSlash();
        updateComposerTakeover();
        renderMessageQueue();
    }

    // ---------- 初始化 ----------

    function init() {
        // 会话还没从磁盘读出来时不要替用户决定「当前会话」：占位列表的第一项不是上次打开的
        // 会话，写进 activeSessionId 会造成启动瞬间串台（真正的会话要等读盘完成才出现）。
        if (!sessionsPending() && (!activeSessionId() || !sessionList().some((s: any) => s.id === activeSessionId()))) {
            setActiveSessionId(currentSession()?.id || '');
            cfgWriter.save();
        }
        // 上面只保证「会话还在」，不保证它属于本窗口的工作区（多窗口共享 activeSessionId）
        adoptWorkspaceSession();
        renderSessionList();
        renderProfileSelect();
        renderAttachments();
        updateScopeUI();
        applyMode(mode, false);
        bindPanelInteractions();
        bindSettingsPane();
        applyPanelSettings();
        // 首次读盘没完成时 renderMessages 内部会画加载态，读盘结束后再画真内容；
        // 按选中的会话统一刷新流式按钮、提醒、计时和隔离芯片。
        syncActiveSessionUI();
        panel.classList.toggle('hidden', floatWindow ? false : !settings.aiPanelOpen);
        refreshDockFill();
        updateEntryButtons();
        // MCP 工具清单兜底拉取：防错过启动早期事件；Go 侧 MCPSnapshot 会触发惰性启动。
        // 尽力而为路径：旧后端 / MCP 未启用时 registry 留空，失败不影响面板初始化。
        Promise.resolve(mcpMod.refresh()).catch(() => {});
        // 桌面控制的可用性态（配置行 + 快照 state）：菜单与权限面板要按它区分「没装」与
        // 「装了没起来」。先算一次，之后随 MCP 快照事件刷新。
        void refreshDesktopAvailability();
        // 外部工具来源：工具可见性依赖它，尽早拉一次；失败保留默认值
        void loadExternalToolsConfig();
        if (floatWindow || settings.aiPanelOpen) {
            setStickBottom(true);
            refreshSystemPromptEstimate(true);
            setTimeout(() => {
                if (el.input) el.input.focus();
                scrollToBottom(false);
            }, 0);
        }
    }

    function paletteActions() {
        const actions = [
            {label: 'AI： 新建会话', action: () => { open(true); newSession(); }},
            {label: 'AI： 上下文统计（/context）', action: () => { open(true); contextSummaryText().then(showNote).catch((e) => showNote('上下文统计失败：' + errText(e), true)); }},
            {label: 'AI： 清空当前会话（/clear）', action: () => { open(true); clearCurrentSession(); }},
            {label: 'AI： 会话提示词…', action: () => { open(true); showPromptDialog(); }},
            {label: 'AI： 记忆管理…', action: () => { open(true); showMemoryDialog(); }},
            {label: 'AI： 技能管理…', action: () => { open(true); showSkillsDialog(); }},
            {label: 'AI： 个性化设置（/persona）', action: () => { open(true); openSettings('persona'); }},
            {label: 'AI： 压缩上下文（/compact）', action: () => { open(true); turnDomain.requestCompactSmart(); }},
            {label: 'AI： 查看已归档消息', action: () => { open(true); showArchivedDialog(); }},
            {label: 'AI： 生成 AGENTS.md（/init）', action: () => { open(true); runInitAgentsMd(); }},
            {label: 'AI： 导出会话为 Markdown', action: () => { open(true); exportSession(); }},
            {label: 'AI： 打开对话日志目录', action: openAILogDir},
        ];
        for (const profile of config.profiles) {
            const entry = fallbackEntryOf(config, profile, false);
            actions.push({
                label: 'AI： 切换账号 ' + profile.name + (entry && entry.model ? '（' + entry.model + '）' : ''),
                action: () => switchProfile(profile.id),
            });
        }
        return actions;
    }

    // 会话信箱 / 后台注入通道（阶段 B：docs/finished-plans/session-messaging.md §4.4）。一条管道 N 个发送方：子代理结算与提问、
    // 支线带回、会话间投递、定时任务与计时器。三态投递（忙→排队 / 压缩中→排队 / 空闲→startSessionTurn 唤醒）都在模块内部，
    // panel 只保留三个消费点与工具执行处的薄调用。**装配在 compose/agent-factory.ts（组合工厂 B6）**：信箱与子代理共用同一批
    // 会话 / 信箱能力，两份端口合成「子代理域」那一处的工厂调用（noticesMod 的构造点因此也移到了那里）；下面六个转发壳都是惰性箭头，
    // 构造点之后才被调用，不受构造位置影响。
    const deliverAgentNotice = (...args: Parameters<typeof noticesMod.deliverAgentNotice>) => noticesMod.deliverAgentNotice(...args);
    const foldAgentNotices = (...args: Parameters<typeof noticesMod.foldNotices>) => noticesMod.foldNotices(...args);
    const flushAgentNotices = (...args: Parameters<typeof noticesMod.flushNotices>) => noticesMod.flushNotices(...args);
    // 冲刷所有尚未送达的通知会话：压缩结束/失败、回前台等全局事件用。
    // 正确性由信箱状态机的持续低频重试保证，这里只负责即时恢复。
    const flushAllAgentNotices = (opts?: any) => noticesMod.flushAllPending(opts);
    const foldNoticesBeforeTurn = (...args: Parameters<typeof noticesMod.foldBeforeTurn>) => noticesMod.foldBeforeTurn(...args);

    // 会话投递的选择器 UI（ai-session-send.js）：多选 + 搜索 + 键盘 + 内容预览。
    // 传输仍走上面的信箱（deliverToSessions），本模块只管「选谁、写什么、回执怎么说」。
    const sessionSendMod = createAISessionSend({
        openDialog: (...args: Parameters<typeof openAIDialog>) => openAIDialog(...args),
        closeDialog: () => closeAIDialog(),
        node: (...args: Parameters<typeof dialogNode>) => dialogNode(...args),
        flash,
        // 用户主动投递不受「同工作区」限制（跨工作区也能投），行上会标出工作区名。
        // excludeSessionId 由选择器按入口传入：会话发起传发起方 id，全局入口传 null（不排除）。
        listSessions: (sendOptions: any) => noticesMod.listSessionsForSend(
            Object.assign({allWorkspaces: true}, sendOptions || {})),
        stateOf: (session: any) => (streamOf(session.id) ? 'streaming' : (compactOf(session.id) ? 'compacting' : 'idle')),
        workspaceName: (path: any) => (path ? aiWorkspaceName(path) : ''),
        deliverToSessions: (...args: Parameters<typeof noticesMod.deliverToSessions>) => noticesMod.deliverToSessions(...args),
        getComposerText: () => (el.input ? el.input.value : ''),
        clearComposer: () => {
            if (!el.input) return;
            el.input.value = '';
            resizeInput();
            updateSendState();
        },
    });

    // 支线对话域（阶段 F：普通持久化会话 + sideOf 元数据；动作在 ai-sidechat.js，列表缩进/徽标与排序在 ai-session-list.js，
    // 结论带回走上面的信箱通道）。支线对话在内容区标签页打开；悬浮窗没有内容区，置 null 让调用方退回面板内切换（不动面板形态）。
    sideChatTabOutlet = !openSideChatTab || window.__aiFloatWindow ? null : (spec: any) => openSideChatTab(spec);
    // 展开编辑出口：浮窗没有内容区，置 null（入口按钮与 + 菜单项都不显示）
    openComposerExpandTabOutlet = !openComposerExpandTab || window.__aiFloatWindow ? null : (spec: any) => openComposerExpandTab(spec);

    const sidechatMod = createAISidechat({
        registry: sessionRegistry,
        drafts: sideDrafts, hydrate:ensureSessionLoaded, changingIsolation:worktreeMod.changing, busy:isSessionBusy,
        getSessions: () => sessionList(),
        sessionById,
        currentSession,
        createSessionData: createSessionData as any,
        persistSessions,
        switchSession,
        renderSessionList,
        setDraft: setComposerDraft, readItems:composerDrafts.readItems,
        appendParentDraft: (id, text) => {
            const active = currentSession()?.id === id && groupBridge.getPanelView() !== 'group' && !!el.input;
            if (active && pendingEdit) return false;
            composerDrafts.appendText(id, text, active);
            return true;
        },
        flash,
        logActivity,
        // 在内容区标签页打开（返回 null 表示无内容区可用，调用方退回 switchSession）
        openSideChatTab: (spec: any) => (sideChatTabOutlet ? sideChatTabOutlet(spec) : null),
    });
    const openSideChat = (...args: Parameters<typeof sidechatMod.openSideChat>) => sidechatMod.openSideChat(...args);
    const bringBackToParent = (...args: Parameters<typeof sidechatMod.bringBackToParent>) => sidechatMod.bringBackToParent(...args);
    const promoteSideChat = (...args: Parameters<typeof sidechatMod.promoteSideChat>) => sidechatMod.promoteSideChat(...args);

    // B16：tools 域**函数体**工厂（读授权链 / MCP 配置动作 / 外部模式判定 / 联网闸 / 扫描根 / 桌面闸 / agent 分发等实现都在这里）。
    // 构造先于 createToolsDomain：工厂之间零 import（compose-boundary ①），成品经 `functions` 端口传进装配工厂。
    const toolsFunctions = createToolsFunctionsDomain({
        backend, flash,
        mcp: () => mcpMod,
        mcpSettings: () => mcpSettingsMod,
        // 外部配置和桌面可用性随设置变化：getter 保活，不拍快照
        externalToolsConfig: externalToolsCache.current,
        desktopAvail: () => desktopAvail,
        desktopInstalledCount: () => desktopMod.installedCount(),
        requestCommandApproval: (...args: Parameters<typeof requestCommandApproval>) => requestCommandApproval(...args),
        currentScopeOf: (...args: Parameters<typeof currentScopeOf>) => currentScopeOf(...args),
        sessionById: (...args: Parameters<typeof sessionById>) => sessionById(...args),
        // 闭包函数，bare 引用即活引用（B11 口径沿用）
        aiResolveScopePath,
        getAIAppDir,
        // 读侧同样要先确认工作区自己的数据目录（.cadt）：外置模式它在应用数据目录内，
        // 按工作区私有存储对待（精确到这一个目录，不放开整个应用数据目录）。
        // 端口契约是 (session) => Promise<dataRoot>（读授权链按会话取根），不是路径字符串：
        // 直接透传会把 session 对象当路径传给 WorkspaceDataRoots（真实应用读工具全报
        // 「工作区配置参数无效」），必须在这里按会话根解析一次。
        ensureWorkspaceDataRoot: (session: any) => ensureWorkspaceDataRoot(sessionScopeRoot(session)),
        readAccess: {appControlOn, aiDisplayPath, approvedReadRoots: () => config.approvedReadRoots},
        registerPendingApproval,
        ensureProjectRules,
        logPermission,
        sessionScopeRoot: (...args: Parameters<typeof sessionScopeRoot>) => sessionScopeRoot(...args),
        commandRulesFor: (...args: Parameters<typeof commandRulesFor>) => commandRulesFor(...args),
        aiPathKey,
        activity: () => activity,
        // 子代理 / 信箱模块构造在本调用之后：getter 保活，禁止构造期求值
        notices: () => noticesMod,
        subagents: () => subagentsMod,
    });
    // 工具执行注册表（tool-action-registry P1）：bundles 与注册顺序在 compose/tools-factory.ts（B7），
    // executeToolInner 的五段插桩顺序不动；这里只把宿主能力交给工厂。
    const {toolRegistry, resolveReadPathWithApproval, attachDesktopScreenshot} = createToolsDomain({
        backend,
        uiPort: aiUiPort,
        ui: {
            renderMessages: (...args: Parameters<typeof renderMessages>) => renderMessages(...args),
            renderTodos: () => renderTodos(),
            renderScheduleSettings: () => renderScheduleSettings(),
            refreshToolWrap: (...args: Parameters<typeof refreshToolWrap>) => refreshToolWrap(...args),
            flash: (...args: Parameters<typeof flash>) => flash(...args),
            isOpen: () => isOpen(),
        },
        host: {
            advisorAvailable: advisorHost.available,
            consultAdvisor: advisorHost.consult,
            persistSessions: () => persistSessions(),
            currentSession,
            sessionById: (...args: Parameters<typeof sessionById>) => sessionById(...args),
            sessionScopeRoot: (...args: Parameters<typeof sessionScopeRoot>) => sessionScopeRoot(...args),
            currentScopeOf: (...args: Parameters<typeof currentScopeOf>) => currentScopeOf(...args),
            entryOf: (...args: Parameters<typeof entryOf>) => entryOf(...args),
            wipeguardRef: () => wipeguardRef(),
            aiRelPath: (...args: Parameters<typeof aiRelPath>) => aiRelPath(...args),
            aiProjectRoot: (...args: Parameters<typeof aiProjectRoot>) => aiProjectRoot(...args),
            readTextFile: (...args: Parameters<typeof readTextFile>) => readTextFile(...args),
            readOptionalText: (...args: Parameters<typeof readOptionalText>) => readOptionalText(...args),
            assertNotCognitionPath: (...args: Parameters<typeof assertNotCognitionPath>) => assertNotCognitionPath(...args),
            resolveWritePath: (...args: Parameters<typeof resolveWritePath>) => resolveWritePath(...args),
            applyWorkspaceWrite: (...args: Parameters<typeof applyWorkspaceWrite>) => applyWorkspaceWrite(...args),
            applyDelete: (...args: Parameters<typeof applyDelete>) => applyDelete(...args),
            resolveDeleteEntry: (...args: Parameters<typeof resolveDeleteEntry>) => resolveDeleteEntry(...args),
            sessionTitleById: (...args: Parameters<typeof sessionTitleById>) => sessionTitleById(...args),
            stringList: toolsFunctions.stringList,
            aiNowId,
            syncRemindersUI,
            toolHalted: (...args: Parameters<typeof toolHalted>) => toolHalted(...args),
            persistApprovalMutation: (...args: Parameters<typeof persistApprovalMutation>) => persistApprovalMutation(...args),
            listSkillsRaw,
            runSessionHistoryQuery,
            listEnvVarsForAI: (...args: Parameters<typeof listEnvVarsForAI>) => listEnvVarsForAI(...args),
            rootSessionIdOf: (...args: Parameters<typeof rootSessionIdOf>) => rootSessionIdOf(...args),
            syncBgCardState: (...args: Parameters<typeof syncBgCardState>) => syncBgCardState(...args),
            bgLiveAppend: (...args: Parameters<typeof bgLiveAppend>) => bgLiveAppend(...args),
            bgLiveFinish: (...args: Parameters<typeof bgLiveFinish>) => bgLiveFinish(...args),
            notifyBackgroundActivity: () => notifyBackgroundActivity(),
            // 后台浏览器读取起止 → HUD「终端」联动（subagentsMod 在本块之后构造，运行时才求值）
            notifyHiddenBrowserActivity: (phase: 'start' | 'end') => subagentsMod.noteHiddenBrowserActivity(phase),
            commandOutput,
            commandCwdOf: (...args: Parameters<typeof commandCwdOf>) => commandCwdOf(...args),
            subSandboxPolicy: (...args: Parameters<typeof subSandboxPolicy>) => subSandboxPolicy(...args),
            nextShellRunSeq: () => nextShellRunSeq(),
            terminalHostOf: () => terminalHostOf(),
            setPlanMode: (...args: Parameters<typeof setPlanMode>) => setPlanMode(...args),
            releaseDesktopControl: (...args: Parameters<typeof releaseDesktopControl>) => releaseDesktopControl(...args),
            desktopInputGuard: () => toolsFunctions.desktopInputGuard() as any,
            refreshDesktopAvailability: () => refreshDesktopAvailability(),
            prepareImagePayload: (...args: Parameters<typeof prepareImagePayload>) => prepareImagePayload(...args),
            queueSessionImage: (...args: Parameters<typeof queueSessionImage>) => queueSessionImage(...args),
            ensureBrowserTab: (...args: Parameters<typeof ensureBrowserTab>) => ensureBrowserTab(...args),
            browserActGate: (...args: Parameters<typeof browserActGate>) => browserActGate(...args),
            browserBackgroundAccess: (...args: Parameters<typeof browserBackgroundAccess>) => browserBackgroundAccess(...args),
            cognitionToolGate: () => cognitionToolGate() as any,
            cognitionWorkspace,
            cognitionCall: (...args: Parameters<typeof cognitionCall>) => cognitionCall(...args),
            agentToolHandler: toolsFunctions.agentToolHandler,
            // 偏好三件：写必须经宿主 mutate（落盘 + 重绘），模块拿不到 config 对象
            prefsList: () => config.preferences || [],
            prefsWorklogEnabled: () => config.worklogEnabled !== false,
            prefsMutate: (mutator: any) => {
                const result = mutator(config.preferences || []);
                cfgWriter.save();
                renderPreferenceSettings();
                return result;
            },
            addMessage: (...args: any[]) => (typeof opts.addMessage === 'function' ? opts.addMessage(...args) : undefined),
        },
        fs: {
            resolveMemoryDir: (...args: Parameters<typeof resolveMemoryDir>) => resolveMemoryDir(...args),
            resolveScanRoot: toolsFunctions.resolveScanRoot,
            formatOutlineText: (...args: Parameters<typeof formatOutlineText>) => formatOutlineText(...args),
            redactToolText: (...args: Parameters<typeof redactToolText>) => redactToolText(...args),
            gateWebTarget: toolsFunctions.gateWebTarget,
            gateWebRule: toolsFunctions.gateWebRule,
            videoCapableOf: (...args: Parameters<typeof videoCapableOf>) => videoCapableOf(...args),
            imageLimits: (...args: Parameters<typeof imageLimits>) => imageLimits(...args),
            fileNameOf: toolsFunctions.fileNameOf,
        },
        approval: {
            ensureProjectRules: (...args: Parameters<typeof ensureProjectRules>) => ensureProjectRules(...args),
            approveCommandForRun: (...args: Parameters<typeof approveCommandForRun>) => approveCommandForRun(...args),
            requestActionApproval: (...args: Parameters<typeof requestActionApproval>) => requestActionApproval(...args),
            requestEnvCreation: (...args: Parameters<typeof requestEnvCreation>) => requestEnvCreation(...args),
            runAskQuestion: (...args: Parameters<typeof askFacade.ask>) => askFacade.ask(...args),
            // 非阻塞提问（ask_user_async）：提问与撤回
            runAskQuestionAsync: (...args: Parameters<typeof askFacade.askAsync>) => askFacade.askAsync(...args),
            cancelAsyncQuestion: (...args: Parameters<typeof askFacade.cancelAsync>) => askFacade.cancelAsync(...args),
        },
        actions: {
            runHostAppAction: (...args: Parameters<typeof runHostAppAction>) => runHostAppAction(...args),
            hostAppActions: () => hostAppActions(),
            appControlOn: () => appControlOn(),
            runRequestDesktopControl: (...args: Parameters<typeof runRequestDesktopControl>) => runRequestDesktopControl(...args),
            runRequestBridgeMailbox: (...args: Parameters<typeof runRequestBridgeMailbox>) => runRequestBridgeMailbox(...args),
            // 外部能力来源（B9 收编五工具）：config 是 let，getter 保活引用不拍快照。
            externalModeOf: toolsFunctions.externalModeOf,
            externalProviderHost: toolsFunctions.externalProviderHost,
            externalConfig: externalToolsCache.current,
            loadExternalConfig: () => loadExternalToolsConfig(),
            invokeExternalMcp: (...args: Parameters<typeof invokeExternalMcp>) => invokeExternalMcp(...args),
            capabilityChain: (...args: Parameters<typeof capabilityChain>) => capabilityChain(...args),
            approveCapabilityChain: (...args: Parameters<typeof approveCapabilityChain>) => approveCapabilityChain(...args),
            invokeBackend: (...args: Parameters<typeof invokeBackend>) => invokeBackend(...args),
            approveProviderUpload: (...args: Parameters<typeof approveExternalProviderUpload>) => approveExternalProviderUpload(...args),
            approveExternalWrite: (...args: Parameters<typeof approveExternalWrite>) => approveExternalWrite(...args),
        },
        // B16：tools 域函数体成品（读授权链 / MCP 配置动作 / 外部模式判定 / 联网闸 /
        // 扫描根 / 桌面闸 / agent 分发……），实现在 compose/tools-functions-factory.ts。
        functions: toolsFunctions,
        mods: {
            subagents: () => subagentsMod,
            todos: () => todosMod,
            timer: () => timerMod,
            cognition: () => cognitionMod,
            insight: () => insightMod,
            health: () => healthReportMod,
            permissionsReport: () => permissionReportMod,
            desktop: () => desktopMod,
            orchestration: () => orchestration,
            gen: () => genTool,
            patch: () => patchExec,
            worktree: () => worktreeMod,
        },
        values: {
            browserHost,
            memoryNoRootText: MEMORY_NO_ROOT_TEXT,
            mcpConfigActions: MCP_CONFIG_ACTIONS,
            countupStopSuppressor,
        },
        goalCompletion: (input: any, ctx: any) => goalRuntime.host.submit(input, ctx),
    });

    // 子代理域（阶段 3 拆出：ai-subagents.js）＋ 会话信箱（ai-agent-notices.js）：装配在 compose/agent-factory.ts（组合工厂 B6），
    // 端口按宿主能力分组（session / inbox / spawn / tree / hud / tools）。可变状态一律 getter 读活值；跨域能力（toolCardsMod 的增强链与
    // toolMeta）由这里的惰性箭头转发——工厂不 import 别域（compose-boundary 守卫 ①）。
    const agentDomain = createAgentDomain({
        el, panel, backend, ui: aiUiPort, flash,
        session: {
            currentSession, sessionById, persistSessions, isOpen, streamOf, compactOf, setSessionUnread, useDisk:sessionUseDisk,
            ensureSessionLoaded, getSessions: () => sessionList(), getPendingEdit: () => pendingEdit,
            queueItemsOf: (id) => queueMod.itemsForSession(id), auditStore: () => sessionStore,
        },
        inbox: {
            inboxWaiters, canAutoStartTurn, startSessionTurn, notifyDesktop, logFrontend,
            onOverBudget: (session: any) => maybeAutoCompact(session),
            workspaceKeyOf: (value: any) => aiWorkspaceKey(typeof value === 'string' ? value : sessionWorkspacePath(value)),
            onChanged: () => updateMailboxChip(),
        },
        spawn: {
            getScopeRoot, requestActionApproval, openTermTab, executeTool, flushToolImages, buildApiMessages,
            newAssistantMessage, configForProfile, subAgentConfigFor, subAgentModelTarget, subAgentModelPick, catalog: catalogLookupSource,
            subAgentModelChoices,
            // 后台浏览器行点击 → 在内容区可见标签页打开地址（悬浮窗没有内容区，注入 null 后点击提示降级）
            openBrowserTab: !openBrowserTab || window.__aiFloatWindow ? null : (url: string) => panelWindow.revealBrowserFromHud(openBrowserTab(url)),
            // 会话自己的浏览器标签页：切到内容区查看 / 关闭 / 撤销后台授权。
            // 有 doc 的标签页直接切过去；mode=background 的实例没有 doc，由宿主适配成可见标签页。
            activateBrowserTab: window.__aiFloatWindow ? null : (showBrowserTab
                ? (tabId: string, info?: any) => panelWindow.revealBrowserFromHud(showBrowserTab(tabId, info))
                : (tabId: string) => runHostAppAction('activate_tab', {id: tabId})),
            closeBrowserTab: window.__aiFloatWindow ? null : (closeBrowserTab
                ? (tabId: string) => closeBrowserTab(tabId)
                : (tabId: string) => runHostAppAction('close_browser_tab', {id: tabId})),
            revokeBrowserGrant: (sessionId: string) => {
                const target = sessionById(String(sessionId || ''));
                if (!target) return Promise.reject(new Error('会话不存在或已删除'));
                target.browserBackgroundGrant = false;
                if (target.browserTabId && backend.BrowserConfigureActions)
                    void backend.BrowserConfigureActions(target.browserTabId,false,false).catch(()=>{});
                persistSessions();
                return Promise.resolve();
            },
            // HUD 关闭会话标签页后清掉绑定：否则每 3s 会拿失效 id 反复查 BrowserState
            forgetBrowserTab: (sessionId: string) => {
                const target = sessionById(String(sessionId || ''));
                if (!target) return Promise.resolve();
                target.browserTabId = '';
                target.browserTabAdopted = false;
                target.browserTabPersist = false;
                persistSessions();
                return Promise.resolve();
            },
            // 详情开内容区标签页；悬浮窗没有内容区 → null，调用方退回面板内覆盖层
            openAgentTab: !openAgentTab || window.__aiFloatWindow ? null : (spec: any) => openAgentTab(spec),
            // 团队详情同样只在有内容区时开标签页（HUD 弹层「智能体团队 → 查看详情」）
            openAgentTeamTab: !openAgentTeamTab || window.__aiFloatWindow ? null : (spec: {sessionId: string; title: string}) => openAgentTeamTab(spec),
            isFloatWindow: () => !!window.__aiFloatWindow,
        },
        tree: {
            entryOf, profileOf, videoCapableOf, logActivity, notifyFailure,
            getChipsPopKind: () => chipsPopKind, setChipsPopKind: (value: any) => { chipsPopKind = value; },
        },
        hud: {
            contextWindowOf,
            getConfig: () => config, getBuildAnchor: () => contextEstimate.anchor.get(),
            enhanceAnswerBody: (...args: Parameters<typeof toolCardsMod.enhanceAnswerBody>) => toolCardsMod.enhanceAnswerBody(...args),
            toolMeta: (...args: Parameters<typeof toolCardsMod.toolMeta>) => toolCardsMod.toolMeta(...args),
        },
        tools: {
            aiDelay, cognitionOn: () => cognitionMod.isEnabled(),
            pluginTools: () => pluginToolsMod, pluginToolAuth: () => pluginToolAuth(),
        },
    });
    const noticesMod = agentDomain.notices;
    // 跨 harness 消息信箱（入站消费端）：Go 侧认领 + 回执，这里只把消息送进既有 notices 管道。
    // 开关镜像读 externalToolsConfig；关掉时本分支直接返回，不打后端。
    const bridgeMailbox = createAIBridgeMailbox({
        enabled: () => externalToolsCache.current().bridgeMailboxEnabled === true,
        ownedSessionIds: () => sessionList().map((s: any) => s.id),
        take: (ids) => backend.BridgeTake(ids),
        ack: (id, status) => backend.BridgeAck(id, status), autoReply: (sid, participant, id, text) => backend.BridgeOutbound(participant, text, id, sid),
        deliverAgentNotice: noticesMod.deliverAgentNotice,
        sessionById,
        log: (...args) => logFrontend('[bridge] ' + args.map(String).join(' ')),
    });
    const subagentsMod = agentDomain.subagents;
    const activeSubCount = (...args: Parameters<typeof subagentsMod.activeSubCount>) => subagentsMod.activeSubCount(...args);
    const sessionTitleById = (...args: Parameters<typeof subagentsMod.sessionTitleById>) => subagentsMod.sessionTitleById(...args);
    const rootSessionIdOf = (...args: Parameters<typeof subagentsMod.rootSessionIdOf>) => subagentsMod.rootSessionIdOf(...args);
    const sessionHasLiveBgJob = (...args: Parameters<typeof subagentsMod.sessionHasLiveBgJob>) => subagentsMod.sessionHasLiveBgJob(...args);
    const setChipCount = (...args: Parameters<typeof subagentsMod.setChipCount>) => subagentsMod.setChipCount(...args);
    const notifyBackgroundActivity = (...args: Parameters<typeof subagentsMod.notifyBackgroundActivity>) => subagentsMod.notifyBackgroundActivity(...args);
    const updateHeadHud = (...args: Parameters<typeof subagentsMod.updateHeadHud>) => {
        const out = subagentsMod.updateHeadHud(...args);
        sessionDomain.syncComposerContext(); // 后台起停仅刷新列表，不一定重画发送区。
        pendingAsksView.updateChip();
        return out;
    };
    const hideChipsPop = (...args: Parameters<typeof subagentsMod.hideChipsPop>) => subagentsMod.hideChipsPop(...args);
    const renderChipsPop = (...args: Parameters<typeof subagentsMod.renderChipsPop>) => subagentsMod.renderChipsPop(...args);
    const toggleChipsPop = (...args: Parameters<typeof subagentsMod.toggleChipsPop>) => subagentsMod.toggleChipsPop(...args);
    const mountAgentView = (...args: Parameters<typeof subagentsMod.mountAgentView>) => subagentsMod.mountAgentView(...args);
    const unmountAgentView = (...args: Parameters<typeof subagentsMod.unmountAgentView>) => subagentsMod.unmountAgentView(...args);
    const mountTeamView = (...args: Parameters<typeof subagentsMod.mountTeamView>) => subagentsMod.mountTeamView(...args);
    const unmountTeamView = (...args: Parameters<typeof subagentsMod.unmountTeamView>) => subagentsMod.unmountTeamView(...args);
    summaryPanel = createAiSummaryPanel({
        elements: {panel, root: el.summaryPanel || panel, toggleBtn: el.summaryBtn || panel},
        settings, persistLight: typeof opts.persistSettingsLight === 'function' ? opts.persistSettingsLight : () => saveSettings(),
        currentSession: () => currentSession(),
        subagents: {
            hudSummaryStats: () => subagentsMod.hudSummaryStats(),
            renderChipsPop: (kind, opts) => subagentsMod.renderChipsPop(kind, opts),
            prepareSummaryTerms: () => subagentsMod.prepareSummaryTerms(),
            hideChipsPop: () => subagentsMod.hideChipsPop(),
        },
        timers: {renderPop: (h, o) => timerMod.renderPop(h, o), unmountPop: h => timerMod.unmountPop(h), summaryState: () => timerMod.summaryState()},
        schedules: {renderSchedulePop: (h, o) => scheduleMod.renderSchedulePop(h, o), summaryState: () => scheduleMod.summaryState(), renderChip: () => scheduleMod.renderChip()},
        mailbox: {count: () => inputStack.mailboxView.count(), renderInto: host => renderMailboxPopInto(host)},
        pending: {list: () => pendingAsksView.list(), renderPop: (h, o) => pendingAsksView.renderPop(h, o)},
        changes: {updateChangesUI: () => changesMod.updateChangesUI(), renderChangesListInto: h => changesMod.renderChangesListInto(h), setChangesViewListener: fn => changesMod.setChangesViewListener(fn)},
        worktree: {openChipDialog: () => worktreeMod.openChipDialog()},
        desktop: {
            enabledOn: s => desktopMod.enabledOn(s), activeOn: s => desktopMod.activeOn(s),
            openTab: () => desktopMod.ownerId() && desktopMod.ownerId() !== currentSession()?.id ? switchSession(desktopMod.ownerId(),'desktop') : desktopOpsView?.openTabForCurrent(),
            toggle: () => toggleDesktopControlForCurrent(),
        },
        hideLegacyOverlays: () => { subagentsMod.hideChipsPop(); hideStatsPops(); hideCtxPop(); hideSlash(); hideChangesPopover(); },
        onLayout: () => positionOverlays(),
    });
    // 团队详情标签页的主代理信息：标题 / 模型标签 / 权限档 / 生成状态（流注册表在面板闭包）
    function mainAgentInfoOf(sessionId: any) {
        const session = sessionById(String(sessionId || ''));
        if (!session) return null;
        const ref = sessionModelRef(session);
        const compacting = !!compactOf(session.id);
        const streaming = !!streamOf(session.id);
        return {
            title: session.title || '新会话',
            modelLabel: ref && ref.profile ? modelNotes.label(ref.profile, ref.entry) : '',
            scopeLabel: scopeLabel(session.scope),
            state: compacting ? 'compacting' : (streaming ? 'streaming' : 'idle'),
        };
    }
    const handleSubEvent = (...args: Parameters<typeof subagentsMod.handleSubEvent>) => subagentsMod.handleSubEvent(...args);
    const stopSubAgentsOf = (...args: Parameters<typeof subagentsMod.stopSubAgentsOf>) => subagentsMod.stopSubAgentsOf(...args);
    const subAgents = subagentsMod.subAgents;
    const dropSubAgentRecordsOf = (...args: Parameters<typeof subagentsMod.dropSubAgentRecordsOf>) => subagentsMod.dropSubAgentRecordsOf(...args);
    const handleSubCompactEvent = (...args: Parameters<typeof subagentsMod.handleSubCompactEvent>) => subagentsMod.handleSubCompactEvent(...args);
    const subCompacts = subagentsMod.subCompacts;
    const bgJobSnapshot = (...args: Parameters<typeof subagentsMod.bgJobSnapshot>) => subagentsMod.bgJobSnapshot(...args);
    const bridgeStopBgJob = (...args: Parameters<typeof subagentsMod.bridgeStopBgJob>) => subagentsMod.bridgeStopBgJob(...args);
    const agentViewSnapshot = (...args: Parameters<typeof subagentsMod.agentViewSnapshot>) => subagentsMod.agentViewSnapshot(...args);

    // 工具卡 / 审批卡渲染（阶段 3 拆出：ai-tool-cards.js；构造置于 init 之前（init 的渲染路径会触达工具卡与 HUD 别名））
    // 工具卡 / 审批卡渲染：装配在 compose/tools-factory.ts（B7）
    const toolCardsMod = createToolCardsModule({
        uiPort: aiUiPort,
        backend,
        mod: {genJobs: genJobsMod, subagents: subagentsMod, takeover: () => takeoverMod},
        host: {
            copyText, flash, renderMarkdown, renderMermaidBlocks, openExternal, openTargets,
            openWidgetFullscreen,
            openModelPreview: openModelPreview ? (...args: any[]) => openModelPreview(...args) : null,
            openPlan: (...args: Parameters<typeof openPlan>) => openPlan(...args),
            // 对话区异步提问卡的「回答」：把待答提问送回接管区
            openAsyncAsk: (...args: Parameters<typeof askFacade.openAsyncAsk>) => askFacade.openAsyncAsk(...args),
            settings, getScopeRoot,
            currentSession, currentScopeOf, persistSessions, renderMessages,
            submitText, streamOf, updateScopeUI,
            addCommandApprovalRule, appendActions,
            renderPatchApprovalBody, renderPendingApprovalPlaceholder, renderThinkBody,
            aiThinkKey, aiThinkLabel, resolveAIImages: (root: any) => resolveAIImages(root), enhanceAIFileRefs, toggleThink,
            toolArgsSummary, toolStateText, approvalTraceNote, renderMessageQueue,
            readOptionalText, computeLineDiff, thinkFoldState,
            // 宿主 let：setter 写回，工厂不存副本
            setDismissedPlanApproval: (value: any) => { dismissedPlanApproval = value; },
            assistantName,
            sessionScopeRoot: (...args: Parameters<typeof sessionScopeRoot>) => sessionScopeRoot(...args),
        },
    });
    const renderDiffInto = (...args: Parameters<typeof toolCardsMod.renderDiffInto>) => toolCardsMod.renderDiffInto(...args);
    const renderToolMessage = (...args: Parameters<typeof toolCardsMod.renderToolMessage>) => toolCardsMod.renderToolMessage(...args);
    const updateAssistantElement = (...args: Parameters<typeof toolCardsMod.updateAssistantElement>) => toolCardsMod.updateAssistantElement(...args);
    // toolMeta / acceptPlan：随工具卡提取段带入的相邻函数（接管区审批卡与计划批准在用）
    const toolMeta = (...args: Parameters<typeof toolCardsMod.toolMeta>) => toolCardsMod.toolMeta(...args);
    const acceptPlan = async (session: any, grantItems: any, opts: any) => {
        // 批准意图明确：模型若还在收尾输出（提示词要求它提交后停轮，但可能没停干净），
        // 直接停掉再批准——否则用户点按钮无反应，只能干等或手动停止。
        const live = session && streamOf(session.id);
        if (live) stopGeneration(live);
        // 「在隔离区中执行」：落盘前先建隔离区。放在写盘前是为了让失败可回滚——一旦 planIo.writeForApproval 把 activePlan 置成 approved，
        // 审批卡就消失、无法重试。批准卡本身已是一次确认，传 skipConfirm 免二次弹窗；流刚 stop、streams 尚未摘除，传 allowRunning。
        if (opts && opts.inWorktree) {
            const added = await worktreeMod.createForSession(session, 'plan', {skipConfirm: true, allowRunning: true});
            if (!added) {
                flash('隔离工作区未创建，计划未开始执行（可取消开关后重试）', true);
                return;
            }
        }
        // 落盘失败就到此为止：内层 acceptPlan 假定「已落盘且已置 approved」，会直接清 planMode 并
        // 发出执行指令——放它进去就是「计划没写盘却开始执行」（B44 修）。
        if (!await planIo.writeForApproval(session)) return false;
        return toolCardsMod.acceptPlan(session, grantItems, opts);
    };
    const askStateLabel = (...args: Parameters<typeof toolCardsMod.askStateLabel>) => toolCardsMod.askStateLabel(...args);
    const askResultText = (...args: Parameters<typeof toolCardsMod.askResultText>) => toolCardsMod.askResultText(...args);
    const enhanceAICodeBlocks = (...args: Parameters<typeof toolCardsMod.enhanceAICodeBlocks>) => toolCardsMod.enhanceAICodeBlocks(...args);

    // 构造期零副作用：首屏渲染、读盘、订阅一律等宿主调 boot()（装配期同步渲染读到未声明的 const 会直接崩启动）。
    function boot() {
        if (bootState.done) return;
        bootState.done = true;
        // 首批会话由持久化控制器同步准备（旧缓存 + 空列表兜底），磁盘真源随后由 whenSessionsReady 替换。
        initSessionList(persistence.loadInitialSessions());
        bootState.scope = 'sessions';
        init();
        whenConfigReady().then(healUsageAuthErrors, () => {});
        // 排队消息快照恢复：读盘完成后一次（按 id 校验过滤已删 / 归档）；渲染走 queue 模块内部，胶囊角标在这里手动刷一次。
        whenSessionsReady().then(() => {
            queueMod.restorePersistedQueue((id: any) => {
                const session = sessionById(id);
                return session && !session.archivedAt ? session : null;
            });
            updateMailboxChip();
        });
        subagentsMod.initHud();
    }

    // 设置窗专用启动（宿主 window-ai 的 settingsOnly 分支调用）：只做设置域需要的那一片。
    // 刻意不跑 boot() 的会话运行时——initSessionList / adoptWorkspaceSession（会改写并保存
    // active 会话配置）/ 队列恢复 / 子代理 HUD 一律不执行，设置窗因此不持有会话、不挂会话监听，
    // 也不再参与定时任务的跨窗口抢占。
    function bootSettings() {
        if (bootState.done) return;
        bootState.done = true;
        bootState.scope = 'settings';
        bindSettingsPane();
        whenConfigReady().then(healUsageAuthErrors, () => {});
        // 设置页三张表（MCP 工具 / 外部工具来源 / 桌面控制可用性）的数据来源，与会话无关。
        // 忽略原因：MCP 清单拉取失败不影响设置页，世代事件 mcp-status-changed 会补推
        Promise.resolve(mcpMod.refresh()).catch(() => {});
        void refreshDesktopAvailability();
        void loadExternalToolsConfig();
    }

    // 群聊成员模型解析（ai-group-* 域经 aiGroupApi.resolveModel 调用）：
    // '账号id|模型id' → {account, entry, profileCfg, label}；失效返回 null，不静默回退。
    function resolveChatModelRef(ref: any) {
        const resolved = resolveModelRef(ref, config.profiles);
        if (!resolved) return null;
        const sep = resolved.indexOf('|');
        const account = config.profiles.find((p: any) => p && p.id === resolved.slice(0, sep));
        const entry = findModelEntry(account, resolved.slice(sep + 1));
        if (!account || !entry) return null;
        return {
            account,
            entry,
            profileCfg: configForProfile(account, entry),
            label: modelRefLabel(account, entry) || (entry.model || ''),
        };
    }

    // 群成员只读工具执行体在 group/ai-group-member-tools.ts：成员工具是「另一个执行上下文」，与主代理的
    // executeToolInner 分开更安全；白名单 / 工作区限制 / 应用数据目录拦截都在模块里，宿主只提供成品能力。
    const groupMemberTools = createAIGroupMemberTools({
        backend: () => backend,
        resolveWithinRoot: (root, rel, binding) => resolveWithinRoot(root, rel, binding),
        appDataAccessVerdict: (kind: any, path: any, appDir: any, scope: any, opts: any) => appDataAccessVerdict(kind, path, appDir, scope, opts),
        appDataDir: () => getAIAppDir(),
        readTextFile: (path, encoding: any) => readTextFile(path, encoding),
        missingFileHint: (err: any, inputPath, absPath, opts: any) => missingFileHint(err, inputPath, absPath, opts) as any,
        readWindowOf: (text, win: any) => readWindowOf(text, win),
        normalizeReadWindow: (input: any) => normalizeReadWindow(input),
        dirTreeLines: (children: any) => renderDirTreeText(children),
        humanSizeBytes: (size: any) => humanSizeBytes(size),
        normalizeSearchOptions: (input: any) => normalizeSearchOptions(input),
        filterSearchResult: (result: any, pattern, rootNorm, globMatch: any) => filterSearchResult(result, pattern, rootNorm, globMatch),
        globMatchPath,
        formatSearchAnswer: (result: any, opts: any, ctx: any) => formatSearchAnswer(result, opts, ctx),
        normalizePath: (path: any) => aiNormalizePath(path),
    });
    const execMemberTool = (name: any, argsJson: any, workspace: any, owner?: any) => groupMemberTools.execMemberTool(name, argsJson, workspace, owner);

    // 桌面执行器急停 / 异常停止：立即退出控制模式、给会话投递应用消息、通知用户（去重在模块内）。
    const desktopEmergency = createDesktopEmergencyNotifier({
        liveSessionIds: () => desktopMod.snapshot().sessions.map((id: any) => String(id)),
        sessionById: (id: string) => sessionById(id),
        release: (session: any) => releaseDesktopControl(session),
        notifySession: (session: any, notice) => deliverAgentNotice(session, notice),
        notifyDesktop: (options: any) => notifyDesktop(options),
        flash: (text: string, isError?: boolean) => flash(text, isError),
    });

    // 三个会话 / 工作区只读查询（bridge*）、会话命令、新建命令与编排执行会话这四组的装配，都在上文的 createSessionActionsDomain
    // （compose/session-actions-factory.ts，B4）。构造点在返回对象之前即可（模块只读不写状态、事实全部调用时现取），因此统一提前装配。

    return {
        // 第二段启动（渲染 / 读盘 / 订阅）：构造期不调用，由宿主在装配完成后触发。
        boot,
        // 设置窗专用启动：只装配设置域，不启动会话运行时。
        bootSettings,
        toggle,
        open,
        isOpen,
        // 当前会话的作用域根（AI 工具「以哪个目录为根」）。main.js 的 wipe-guard watcher 订阅、snapshotTick、周期校准都靠它取根：
        // 这里若不导出，那边的 typeof 守卫会恒假、回落到 window.workspaceFolder —— harness 下两者皆空，防护的主信号与长驻保护会一起
        // 静默失效（预审 §🔴1）。函数名与内部实现同名，直接简写导出。
        currentSessionScopeRoot,
        // Fixed, source-window-only editor; never forwards a session file or data port.
        showMemoryDialog: () => showMemoryDialog({top: true}),
        // Narrow owner-verified session actions delegated from the settings window.
        settingsOwnerSession: () => {
            const session = currentSession();
            if (!session || !session.id) return null;
            return {id: String(session.id), root: String(sessionScopeRoot(session) || ''), title: String(session.title || '')};
        },
        settingsOwnerClearGrants: (id: string, root: string) => {
            const session = currentSession();
            if (!session || String(session.id) !== id || String(sessionScopeRoot(session) || '') !== root) {
                return {status: 'rejected', message: '目标会话已变化，请重新发起'};
            }
            const had = commandApprovalRules.delete(session.id);
            return {status: 'ok', message: had ? '已清除当前会话的命令授权' : '当前会话没有可清除的命令授权'};
        },
        settingsOwnerClearTurnReview: async (id: string, root: string) => {
            const session = currentSession();
            if (!session || String(session.id) !== id || String(sessionScopeRoot(session) || '') !== root) {
                return {status: 'rejected', message: '目标会话已变化，请重新发起'};
            }
            if (!root) return {status: 'rejected', message: '当前会话未绑定工作区，无法清理差异正文'};
            if (isSessionBusy(session.id)) return {status: 'busy', message: '当前会话正在运行，请先停止回合再清理差异正文'};
            if (!backend.AITurnReviewClear) return {status: 'failed', message: '当前版本不支持清理会话差异正文'};
            try {
                await backend.AITurnReviewClear(id, root);
                return {status: 'ok', message: '已清理当前会话的差异正文'};
            } catch (error) {
                return {status: 'failed', message: '未能清理当前会话的差异正文：' + String((error as any)?.message || error)};
            }
        },
        // wipe-guard（工作区破坏防护）：某个根上「有没有正在跑的 AI」——main.js 的 wipeguard 控制器用它判 critical 要不要插队投递，
        // 以及 LRU 淘汰时的「活跃根」标记。语义是**按根查询**，不是拿当前会话去比对：A 会话在 A 根删文件、用户已切到 B 会话时，
        // fireAlarm 传的仍是 A 根——若按「当前会话根」比对会得出 false，告警投不出去、A 根还会被当成空闲根优先淘汰（方案 §6.1 D3 的验收场景）。
        wipeguardIsAIActive: (root: any) => {
            const want = aiWorkspaceKey(root || '') || aiWorkspaceKey(sessionScopeRoot(currentSession()));
            if (!want) return false;
            // ① 该根上有会话在飞 / 正在压缩：活跃的常态（用户切走不影响判定）
            for (const sess of sessionList()) {
                if (!isSessionBusy(sess.id)) continue;
                if (aiWorkspaceKey(sessionScopeRoot(sess)) === want) return true;
            }
            // ② 本窗口此刻有工具在跑：写效应还没落盘，归属算不准（会话可能刚被切走/删除），
            // 宁可多投一条告警（只是插队一条消息，不停会话），也不要漏。
            if (wipeguardBusyTools > 0) return true;
            // ③ 工具刚跑完的 60 秒内仍按活跃处理：watcher 的 settling 事件常在工具返回之后才到。已知边界（独立审查 🟢）：这两个计数器是
            // **窗口级**的（不按会话/根分），所以只有「当前会话根 == 查询根」时才算得准；A 会话工具刚跑完、用户已切到 B 时，查 A 根走不到
            // 这一层。取舍：宁可少投一次会话提醒（红条与运行日志照常写），也不引入「按会话记时间戳」的额外状态——失效方式最多漏投一条告警。
            if (aiWorkspaceKey(sessionScopeRoot(currentSession())) === want) {
                return Date.now() - wipeguardLastToolAt < WIPEGUARD_AI_ACTIVE_MS;
            }
            return false;
        },
        // wipe-guard critical 处置（不自动停会话）：以应用消息插队投递给挂在该工作区、正在运行的会话，让它自己判断相关性；
        // 空闲会话不唤醒（白烧 token）。正文由 buildGuardNotice 拼：只带截断样例 + 快照/备份恢复提示；返回实际投递数。
        wipeguardNotifyForWorkspace: async (root: any, info: any) => {
            const key = root ? aiWorkspaceKey(root) : '';
            let hint = '';
            try {
                const ctrl = wipeguardRef();
                if (ctrl && typeof ctrl.recoveryHint === 'function') hint = await ctrl.recoveryHint(root);
            } catch {
                hint = '';
            }
            const content = buildGuardNotice(info, hint);
            let notified = 0;
            for (const stream of Array.from(streams.values())) {
                const sess = sessionById(stream.sessionId);
                if (!sess) continue;
                // 归属用**会话根**（不是 sess.workspace 原字段）：会话沙盒 / noWorkspace 会话的原字段为空，用旧写法会因「两边的 key 都为空」
                // 而绕过比对，让沙盒会话收到所有真实仓库的告警。沙盒根 ≠ 真实仓库根，下面自然被跳过。
                const sessKey = aiWorkspaceKey(sessionScopeRoot(sess));
                // 只投给被告警的那个工作区：别的后台会话不该被牵连。 被告警的根未知时不投（宁缺勿滥——不知道该唤醒谁）。
                if (!key) continue;
                if (sessKey !== key) continue;
                const receipt = noticesMod.deliverAgentNotice(sess, {
                    kind: 'wipeguard',
                    label: '工作区防护 · 大面积文件消失',
                    content,
                    urgent: true, // 插队首：下一个轮边界最先注入
                });
                if (receipt && receipt.ok) notified++;
            }
            return notified;
        },
        // 消息中心 / 系统通知点击跳会话用（main.js focusSession）：不导出的话调用抛
        // TypeError 被 try/catch 吞掉，面板开了却永远停在原会话——「toast 点了没反应」的根因
        switchSession,
        // 活动栏会话图标状态点：宿主在工作区切换后主动重算（会话列表域统一计算并推回调）
        refreshSessionBadge: () => sessionListMod.refreshBadge(),
        // 计划文件清除后的会话侧收尾（设置 → 存储与清理 → 计划文件）：清 activePlan + 写墓碑。
        // 会话内存态只有本窗口摸得到，所以这一步必须由面板提供，settings 域经 deps 调进来。
        planCleanup: planCleanupMod,
        // 设置窗只启动了设置域：等会话就绪会反过来触发读盘启动，那里只等配置。
        whenReady: () => Promise.all([whenConfigReady(), bootState.scope === 'settings' ? Promise.resolve([]) : whenSessionsReady()]).then(() => undefined),
        // 跨窗口配置同步：别窗写盘后由宿主（main.ts 的 ai-config-changed 订阅）转调，强制从磁盘重读
        // （force 绕过 reload 的 2s 新鲜节流——事件到达意味着磁盘已被别的窗口改过）。
        reloadConfigFromDisk: (force?: boolean) => reloadAIConfigFromDisk(force ? {force: true} : undefined),
        harnessPreferences: createAIHarnessPreferences({
            ready: reloadAIConfigFromDisk,
            getConfig: () => config,
            save: (changes) => {
                Object.assign(config, changes);
                refreshChatSettings();
                return saveAIConfig();
            },
        }),
        setMode,
        applySettings: applyPanelSettings,
        refreshSettings: () => {
            refreshSettingsPane();
            refreshChatSettings();
            refreshPromptSettings();
            renderPresetSelect();
            renderModelList();
            refreshMemoryPath();
            mcpSettingsMod.render();
            // 来源矩阵在设置页可能刚被改过：重读一次，保证下一轮工具可见性正确
            void loadExternalToolsConfig(true);
        },
        // 外部工具（应用页面 → 外部工具 / 能力来源路由）
        getMcpToolDefs: () => mcpMod.mcpToolDefs(),
        getExternalToolsConfig: externalToolsCache.current,
        refreshExternalTools: () => loadExternalToolsConfig(true),
        refreshMcpConfig: () => Promise.resolve(mcpMod.refresh()).then(() => {
            // render() 含 loadConfig（重读 mcp.json）：安装示例 / 桌面配置写盘后必须走它，
            // renderAll() 只读内存旧 config，新 server 不会出现（用户实测「要退出重进」）。
            if (mcpSettingsMod) mcpSettingsMod.render();
        }).catch(() => {}),
        // 外部工具页 mount 时按 mcp.json 重绘 MCP 组：refreshSettings 只在设置页触发，没人调 render() 时总开关与列表停在静态初值（「看不到工具」）。
        renderMcpSettings: () => mcpSettingsMod.render(),
        // 插件中心「插件配置」段里的「授权与下发」卡片同理（从设置 pane 并入）：
        // 列表吃运行时插件注册表 + AI 配置，页面自己开局必须按当前配置画一次。
        renderPluginToolAuth: () => settingsDomain.settingsDialog.renderPluginToolSettings(),
        // AI 群聊域（ai-group-*）薄 API：配置读取 / 渲染链 / 模型解析 / 会话投递 / 弹窗三件套。
        // 方案 docs/finished-plans/ai-group-chat.md §9.3——群聊逻辑全在新模块，面板只给这些面。
        aiGroupApi: {
            getConfig: () => config,
            saveConfig: () => cfgWriter.save(),
            renderMarkdown,
            enhanceAnswerBody: (...args: Parameters<typeof toolCardsMod.enhanceAnswerBody>) => toolCardsMod.enhanceAnswerBody(...args),
            deliverToSessions: (...args: Parameters<typeof noticesMod.deliverToSessions>) => noticesMod.deliverToSessions(...args),
            resolveModel: (ref: any) => resolveChatModelRef(ref),
            // 群成员只读工具执行体（G5 落地）：路径钳在群工作区内，无审批无提权
            execMemberTool: (name: any, argsJson: any, workspace: any, owner?: any) => execMemberTool(name, argsJson, workspace, owner),
            openDialog: (...args: Parameters<typeof openAIDialog>) => openAIDialog(...args),
            closeDialog: () => closeAIDialog(),
            node: (tag: any, className: any, text: any) => dialogNode(tag, className, text),
            button: (label: any, className: any, onClick: any) => dialogButton(label, className, onClick),
        },
        // G6 面板化：内容视图切换（会话 ↔ 群聊）。侧栏群行 / 更多菜单 / AI 代建群都走这里。
        bridgeShowGroupView: (spec: any) => setPanelView('group', spec),
        bridgeShowSessionView: () => setPanelView('session'),
        bridgePanelView: () => groupBridge.getBridgePanelView(),
        handleEvent,
        // 多实例：别的窗口写了当前会话时由 main.js 的 resource-changed 转发进来
        handleResourceChange,
        // 跨 harness 消息信箱（kind='bridge-mailbox'）：与上一条并列，各自按 kind 过滤
        handleBridgeResourceChange: bridgeMailbox.onResourceChanged,
        // localClassifierMod 不再进 return（红队链C）：经 main.js 的 window.__lens.aiPanel 会把 recordDecision / classifyAll 连带暴露给
        // 插件运行时同窗 JS，可伪造 source 灌样本；设置页走注入的 localClassifier() getter，不需要这个引用。触发执行后刷新头部定时
        // 任务胶囊（once 任务触发后停用、lastResult 更新）
        handleScheduleFire: (fire: any) => {
            Promise.resolve(handleScheduleFire(fire)).catch(() => {}).then(() => scheduleMod.renderChip());
        },
        // 计时器事件（ai-timer-fired / ai-timer-stopped）：main.js 从 Go 侧广播转发进来
        handleTimerEvent: (name: any, info: any) => {
            if (!timerMod) return;
            if (name === 'ai-timer-fired') {
                timerMod.onFired(info);
                return;
            }
            if (name === 'ai-timer-stopped') {
                // 正计时停止：归属会话在此窗口才投递（其他窗口无归属，天然去重）；
                // AI 工具停止已在工具结果里带时长，抑制不重复投
                const owner = timerMod.onStopped(info);
                if (owner && info && info.mode === 'countup' && countupStopSuppressor.consume(info.id)) {
                    Promise.resolve(wakeSessionByCountupStop(owner, info)).catch((e) => {
                        flash('正计时停止通知失败：' + errText(e), true);
                    });
                }
            }
        },
        // MCP 事件（mcp-tools-changed / mcp-status-changed，都携带全量快照）：整表替换 + 设置页状态灯刷新
        handleMcpEvent: (snapshot: any) => {
            mcpMod.applySnapshot(snapshot);
            mcpSettingsMod.renderAll();
            updateScopeUI(); // 桌面 pill 的注册数与显隐随快照变化
            // 快照带 windows server 的 state / lastError：桌面控制文案要跟着变（启动中 →
            // connected / failed），不刷新就会一直按旧结论误导用户。
            void refreshDesktopAvailability();
            // 用户按 Ctrl+Alt+F10 急停 / 执行器异常停止：立即退出控制模式、通知使用中的会话与用户。
            try { desktopEmergency.handleSnapshot(snapshot); } catch (e) { console.warn('桌面急停收尾失败', e); }
        },
        handleDesktopGrantEvent: (payload: any) => {
            if (payload?.enabled === false && payload.sessionId) releaseDesktopControl({id: payload.sessionId});
            syncDesktopControlUI(); updateScopeUI();
        },
        // 计时器注册表（调试 / 插件作者可经 window.__lens.aiPanel.timerMod 驱动）
        timerMod,
        // 定时任务域（调试驱动：renderChip / openAutomationDialog / renderScheduleSettings）
        scheduleMod,
        // 任务提醒域（调试驱动：openCreateDialog / refresh）
        remindersMod,
        // 端侧分类器不进 return：经 window.__lens.aiPanel 会把 recordDecision/classifyAll 暴露给同窗 JS（红队链C，可伪造 source 灌样本）；设置页走注入的 localClassifier() getter。
        refreshScheduleSettings: renderScheduleSettings,
        refreshContext,
        closeModelEditor,
        attachPath,
        // 外部拖放：整块 AI 面板作为落点，一次可拖多个文件进输入区附件条
        attachPaths, attachSidePaths:sidechatMod.attachSidePaths,
        attachSelection,
        referencePath,
        referenceSelection,
        addMessageQuote,
        attachElement,
        attachImageDataUrl,
        // 元素拾取桥用：只在输入区为空时预填提示，避免覆盖用户已经写的内容
        getDraft: () => (el.input ? String(el.input.value || '') : ''),
        paletteActions,
        getMode: () => mode,
        // 是否有会话正在生成/压缩（关窗二次确认依据，main.js 轮询后经 SetAIRunning 同步给 Go）
        hasActiveTurn: () => streams.size > 0 || !!compactRun(),
        // 优雅退出（--quit）的窗口侧结算：停掉在飞回合、落盘、释放租约；main.js 在
        // app-graceful-quit 事件里调用，完成后 ack（AppGracefulQuitAck）
        settleForShutdown,
        // AI 创建的终端 shell 退出（main.js 的 term-exit）：经会话信箱唤醒发起会话。terminal 只挂主会话（子代理白名单无它），会话已删则放弃。
        notifyAITerminalExit: (sessionId: any, termId: any, code: any) => {
            const session = sessionId ? sessionById(sessionId) : null;
            if (!session) return;
            // 空闲时正常关闭 shell 不另起模型轮。活动会话仍可能在等待终端。
            if ((code === 0 || code === '0') && !streamOf(sessionId)) return;
            deliverAgentNotice(session, buildTerminalExitNotice({termId, code}));
        },
        refreshDockFill,
        refreshSessionList: () => {
            // 工作区变了（main.js 的 openFolderWorkspace / closeFolder 都调这里）：先按新
            // 工作区对齐当前会话，换过就把面板一起刷，只动列表会把旧对话留在主区
            if (adoptWorkspaceSession()) { refreshSessionUI(); return; }
            // 多工作区：窗口不绑定工作区，adoptWorkspaceSession 早退；空会话跟着新根走
            // （覆盖面板惰性初始化：打开文件夹可能发生在面板构造之前）
            if (isMultiWorkspace() && workspaceNav.adoptEmptySessionToRoot(viewRoot())) return;
            renderSessionList();
        },
        refreshGitEntry,
        sendAppMessage,
        getScope: currentScope,
        // ---- 编排宿主桥（orchestration/ 域通过 main.js 注入使用）----
        bridgeOrchestrationInfoOf: (sessionOrId: any) => {
            const session = typeof sessionOrId === 'string' ? sessionById(sessionOrId) : sessionOrId;
            return session && session.orchestration ? Object.assign({}, session.orchestration) : null;
        },
        // 编排执行会话的生命周期（建 / 挂 / 弃 / 起轮 / 批量停）在 session/ai-orchestration-sessions.ts，宿主各留一行转发。
        bridgeCreateOrchestrationSession: (opts2: any) => orchestrationSessions.create(opts2),
        bridgeAttachOrchestrationSession: (sessionId: any, info: any, executionToken: any) =>
            orchestrationSessions.attach(sessionId, info, executionToken),
        // 起轮前基础设施失败：刚建、尚未起轮的占位会话直接摘掉，避免列表里留垃圾。
        bridgeDiscardOrchestrationSession: (sessionId: any) => orchestrationSessions.discard(sessionId),
        // 编排计划审批走 composer 接管区：正文编辑器由 orchestration 域提供，
        // 这里只登记 pendingApprovals（复用审批的阻塞、停止、审计与通知语义）。
        bridgeRequestOrchestrationPlanApproval: (session: any, toolMessage: any, editor: any) =>
            requestOrchestrationApproval(session, toolMessage, editor, 'plan'),
        bridgeRequestOrchestrationControlApproval: (session: any, toolMessage: any, editor: any) =>
            requestOrchestrationApproval(session, toolMessage, editor, 'control'),
        bridgeOrchestrationStartTurn: (sessionId: any, prompt: any) => orchestrationSessions.startTurnOn(sessionId, prompt),
        // CLI 无头运行：白名单登记 / 收口与回合读数（实现在 session/ai-agent-run-guard.ts，这里只接线）。
        bridgeAgentRun: {
            register: (spec: any) => registerAgentRun(spec),
            unregister: (sessionId: any) => unregisterAgentRun(sessionId),
            // 基线与读数都基于「会话里的消息事实」：短回合的 busy 窗口可能落在两次轮询之间，
            // 只看忙闲边沿会把已经收口的回合等成超时（实测 fork 回合 837ms 就落了盘）。
            turnBaseline: (sessionId: any) => agentTurnBaseline(sessionById(sessionId)),
            turnState: (sessionId: any, baseline?: any) => agentRunTurnState(sessionById(sessionId), isSessionBusy(sessionId), baseline),
        },
        bridgeOrchestrationTokenOf: (sessionId: any) => {
            const session = sessionById(String(sessionId || ''));
            return session ? String(session._orchestrationToken || '') : '';
        },
        // 编排 awaiting_user 的超时默认值与 ask_user 同源（设置里的 askTimeout / askTimeoutAction）。
        bridgeAskTimeoutDefaults: () => ({
            timeoutSec: Number(config.askTimeout) || 0,
            timeoutAction: String(config.askTimeoutAction || ''),
        }),
        // 投影字段和归档交给编排会话 owner。每次读取当前活跃会话，不缓存面板状态。
        bridgeApplyOrchestrationSnapshot: (orchestrationId: unknown, parentSessionId: unknown, summary: unknown, batches: unknown) =>
            orchestrationSessions.applySnapshot({orchestrationId, parentSessionId, summary, batches}, {
                activeId: () => activeSessionId(),
                isBusy: (id) => isSessionBusy(id),
                clearMailbox: (id) => noticesMod.clearMailbox(id),
            }),
        // 编排看板「子代理」区：复用 HUD 的同源列表（不重写树构建）。
        bridgeOrchestrationAgents: (sessionId: any) => {
            try {
                return subagentsMod.listAgentsForHud(String(sessionId || '')) || [];
            } catch {
                return [];
            }
        },
        bridgeSessionModelRef: (sessionId: any) => sessionQueries.sessionModelRef(sessionId),
        // 无头运行的会话落点解析（P3）：归属 / 档位宽窄 / 占用 / 读盘 / 分叉五道判定都在模块里。
        // 工作区键在宿主侧算（aiWorkspaceKey 是唯一实现），桥接层只传原始 cwd。
        bridgeCliSessionTarget: (req: any) => cliSessionTarget.resolve({
            ...(req || {}),
            workspaceKey: aiWorkspaceKey(String((req && req.workspace) || '')),
        }),
        // 编排 L2 事件：进信箱并唤醒当前仲裁者；正文自带批次上下文与可执行动作。
        bridgeDeliverOrchestrationEvent: (sessionId: any, text: any, eventId: any) => {
            const session = sessionById(String(sessionId || ''));
            if (!session) return {ok: false, reason: 'not_found'};
            return deliverAgentNotice(session, {
                kind: 'orchestration',
                label: '编排事件',
                content: String(text || ''),
                messageId: eventId ? 'orch-' + eventId : undefined,
                urgent: true,
            });
        },
        // 统一停止：停的是会话当前回合；子代理子树 / 命令进程树由宿主停止接口另接。
        // 逐条返回结果（一条失败不影响其它条）——实现随生命周期一起进了模块。
        bridgeStopOrchestrationSessions: (sessionIds: any) => orchestrationSessions.stopSessions(sessionIds),
        bridgeSessionUsage: (sessionId: any) => sessionQueries.sessionUsage(sessionId),
        // 新建会话实现在 session/ai-session-create-command.ts：两支路、权限、归属都在那边。
        bridgeNewSession: (opts2: any) => createCommand.createSession(opts2),
        bridgeSwitchSession: (id: any) => sessionCommands.switchTo(id),
        // 搜索专用判别结果；公共桥形状与补水异常不变
        bridgeSwitchSessionDetailed: (id: any) => sessionCommands.switchToDetailed(id),
        // 会话命令实现在 session/ai-session-commands.ts：目标选择规则唯一实现 + 行为测试。
        bridgeRenameSession: (id: any, title: any, callerSessionId: any) => sessionCommands.rename(id, title, callerSessionId),
        // app_control ai_set_session_group：改会话的自定义分组。不传 id 改调用者自己的会话
        //（与 ai_rename_session 同口径，后台会话不会误改前台）。空 group = 移出分组。
        bridgeSetSessionGroup: (id: any, group: any, callerSessionId: any) => sessionCommands.setGroup(id, group, callerSessionId),
        // ---------- 生成条目桥（app_control）----------
        // 在 gen/ai-gen-model-bridge.ts：回显不含密钥、upsert 的密钥只来自 existing、已填 Key 的条目 AI 不可删；
        // 写入顺序（改列表 → 落盘 → 刷新 → 提示）固定在模块里。
        // ---------- 账号分组桥（app_control，自动轮换域）----------
        // 在 config/ai-account-group-bridge.ts：list 回显不含密钥、create 的副本密钥留空由用户填、
        // dissolve 只解除分组关系不删账号。写入顺序（改配置 → 落盘 → 刷新 → 提示）固定在模块里。
        bridgeAccountGroupsList: () => accountGroupBridge.list(),
        bridgeAccountGroupCreate: (p: any) => accountGroupBridge.create(p),
        bridgeAccountGroupDissolve: (p: any) => accountGroupBridge.dissolve(p),
        // 全局搜索跳转：按 mid（优先）/ liveIndex 兜底定位当前会话里的消息并滚动高亮。
        // 返回 false 表示没定位到（索引滞后或消息已变），调用方自行提示。
        bridgeLocateMessage: (mid: any, liveIndex: any, sessionId: any) => workspaceNav.locateMessage(mid, liveIndex, sessionId),
        // 只把文本放进输入框，不自动发送：外部功能（如运行面板「发给 AI 分析」）用。
        // 触发原生 input 事件让自动高度 / 发送按钮 / 斜杠命令提示跟着更新。
        bridgeSetDraft: (text: any) => workspaceNav.setDraft(text),
        // 后台终端标签页（内容区）用的桥：快照 / 输出订阅 / 停止
        bridgeBgJob: (jobId: any) => bgJobSnapshot(String(jobId || '')),
        // 子代理详情标签页（内容区）用的桥：挂载/卸载视图根节点。正文渲染留在面板内，
        // 因为运行态、收件箱与插话输入行都在面板闭包里（标签页只提供容器与标签）。
        bridgeMountAgentView: (root: any, spec: any) => mountAgentView(root, spec),
        bridgeUnmountAgentView: (root: any) => unmountAgentView(root),
        // 子代理详情标签页的运行态快照与状态订阅（仿后台终端的 bridgeBgJob / bridgeOnBgUpdate）
        bridgeAgentViewSnapshot: (key: any) => agentViewSnapshot(String(key || '')),
        bridgeAgentViewRuntimeText: (snapshot: any) => agentViewRuntimeText(snapshot),
        bridgeOnAgentViewUpdate: (cb: any) => {
            if (typeof cb !== 'function') return () => {};
            subagentsMod.agentViewListeners.add(cb);
            return () => subagentsMod.agentViewListeners.delete(cb);
        },
        // 智能体团队详情标签页（内容区）用的桥：主代理的标题 / 模型 / 权限档 / 生成状态
        // 都在面板闭包里，注入给团队视图；标签页本身只提供容器。
        bridgeMountAgentTeamView: (root: any, spec: any) => mountTeamView(root, spec, {getMainAgent: mainAgentInfoOf}),
        bridgeUnmountAgentTeamView: (root: any) => unmountTeamView(root),
        // 定时任务应用页面标签页（内容区）用的桥：任务列表渲染与 CRUD 都留在面板闭包里
        // （CRUD 后要刷新头部胶囊与弹层缓存），标签页只提供容器。
        bridgeMountSchedules: (root: any) => scheduleMod.mountSchedules(root),
        // 智能体应用页面标签页（内容区）用的桥：列表与编辑器都在 ai-agent-settings 闭包里
        // （DOM 停靠 index.html 尾部 #agents-park，搬运保持节点身份），标签页只提供容器。
        bridgeMountAgents: (root: any) => settingsMod.mountAgentsPane(root),
        // 工具诊断应用页面标签页：记录与挂载都在 ai/diagnostics 内，这里只做转发。
        bridgeMountToolDiagnostics: (root: any) => toolDiagnostics.bridgeMountToolDiagnostics(root),
        prepareDlmap: mapTask.prepare,
        // AI create_agent 落盘后标签开着就即时重绘（saveAIConfig 不广播）
        bridgeRefreshAgents: () => settingsMod.refreshAgentsPane(),
        bridgeSideQueue: queueMod.queueSide,
        bridgeRenderSideChat: (root: any, sessionId: any) => renderSideChatInto(root, sessionId),
        bridgeSessionListReady:sessionListReady, bridgeLoadSide: (id:string) => sessionById(id)?._stub ? ensureSessionLoaded(sessionById(id)) : undefined,
        bridgeSideChatState: (id: any) => ({...sideChatBridge.sideChatState(id), draft:sideDrafts.has(id), stub:!!sessionById(id)?._stub,
            starting:startingTurns.has(id), scopeLabel:scopeLabel(sessionById(id)?.scope || 'read'), ctrlEnter:settings.aiSendKey === 'ctrl-enter', queued:queueMod.itemsForSession(id).length, paused:queueMod.isQueuePaused(id)}),
        bridgeSideChatDraft: (id: string) => composerDrafts.readText(id),
        bridgeSaveSideChatDraft: sidechatMod.saveDraft,
        bridgeSideChatSend: (id: string, text: string, options: any) =>
            sidechatMod.submitSide(id, text, () => sideChatBridge.sendSideChatMessage(id, text, options)),
        bridgeSideInput: (id:string, host:any) => sidechatMod.mountInput(id,host,
            {inputStack, modelActions,persist:persistSessions,createWorktree:(s,label,opts)=>worktreeMod.createForSession(s,label,opts), exportSession, handlePlanCommand:permissionActions.handlePlanCommand, nextSuggestion, pickerMod, showPermissionMenu, slashMod, composerExpand, cancelStartingTurn, cancelOneShot, sessionScopeRoot, runningBackgroundCountOf: subagentsMod.runningBackgroundCountOf}),
        bridgeSideOptions: (id: string, key?: string, value?: string) =>
            sidechatMod.settings(id, key, value, {permissionActions, isSessionBusy, host:hostContainer, refresh:notifySideChatHosts}),
        bridgeSideDraftClosed: (id: string) => sidechatMod.closeDraft(id, composerDrafts.readText(id)),
        bridgeSideChatStop: (id: any) => sideChatBridge.stopSideChatMessage(id),
        bridgeSideChatChips: (id: any) => sideChatBridge.sideChatChipsOf(id),
        bridgeSideChatChip: (kind: any) => sideChatBridge.openSideChatChip(kind),
        bridgeSideChatReturnToOwner: (id: any) => sideChatBridge.returnToSideChatOwner(id),
        bridgeSideUpgrade:sidechatMod.upgrade, bridgeSideChatPromote: (id: any) => sideChatBridge.promoteSideChatFromTab(id),
        bridgeSideChatTakeover: (root: any, id: any) => sideChatBridge.renderSideChatTakeover(root, id),
        bridgeSideChatClick: (e: any, id: any) => sideChatBridge.sideChatClick(e, id),
        // 宿主登记（viewHosts 真表）：增量更新（工具卡 / ask 倒计时）与数据改动通知按此路由
        bridgeSuspendEdit:suspendEdit, bridgeResumeEdit:resumeEdit, bridgeSideChatHostRegister: (id: any, host: any) => messageHosts.registerSideChatHost(id, host),
        bridgeSideChatHostUnregister: (id: any, host: any) => messageHosts.unregisterSideChatHost(id, host),
        // 工作侧聊由共享命令控制器分派；旧问答仅使用桥的只读命令。
        bridgeSideChatStats: (id: any) => sideChatBridge.sideChatStatsOf(id),
        bridgeSideChatSlash: (id: any, name: any) => sideDrafts.has(id) && /^\/(clear|compact)(?:\s|$)/i.test(name.trim()) ? {message:'首次发送后可使用此命令'} : sideChatBridge.sideChatSlash(id, name),
        // 输入区展开编辑标签页（转发表在 compose/composer-expand-factory.ts）
        ...composerExpand.bridgeMethods,
        // 桌面控制标签页（正文视图在 desktop/ai-desktop-ops-view.ts）
        ...(desktopOpsView ? desktopOpsView.bridgeMethods : {}),
        // 面板切换会话（支线标签页据此判定在位 / 失联）；返回取消订阅
        bridgeOnSessionSwitch: selection.subscribe, bridgeOnSideDetach: sidechatMod.onDetach,
        bridgeOnBgUpdate: (cb: any) => {
            if (typeof cb !== 'function') return () => {};
            return subagentsMod.subscribeBgJobs(cb);
        },
        bridgeStopBgJob: async (jobId: any) => bridgeStopBgJob(String(jobId || '')),
        // 「切换到此工作区」后把面板会话也对齐：不切的话主区显示的是**别的仓库**的会话，
        // 而树/面包屑已经换到新仓库，两处不一致（用户实测觉得歧义）。
        // 只在该工作区确有会话时才切；没有就返回 false，由调用方提示，不擅自新建。
        bridgeSwitchToWorkspaceSession: (path: any) => workspaceNav.switchToWorkspace(path),
        // 多工作区「打开 / 切换到新工作区」后把**空会话**改绑到该根（返回是否改绑）。只认没动过的空会话；
        // 判定与理由见 session/ai-session-scope.ts 的 virginRetargetRootOf。
        bridgeAdoptEmptySessionToRoot: (path: any) => workspaceNav.adoptEmptySessionToRoot(path),
        // 多工作区窗口带显式目录启动时：让面板聚焦该目录自己的会话（不切视图根，不动别的窗口的会话）。
        bridgeFocusStartupWorkspace: (root: any) => sessionCreateMod.focusStartupWorkspace(root),
        // 关闭工作区后：若当前会话归属被隐藏的工作区，切到第一条可见会话；一条可见会话都没有就新建一条「无工作区沙盒」
        // ——绝不 newSession()，否则它的根可能仍是刚隐藏的目录（活动文件父目录 / 多工作区焦点根），建出来立刻又被过滤掉。
        bridgeEnsureVisibleSession: () => workspaceNav.ensureVisible(),
        // 把「当前会话」带到切换后的槽位。切模式会换 activeSession 的 key（多工作区用全局回退 config.activeSessionId，
        // 单工作区用 map[工作区hash]），不搬运的话两边各读各的历史值：多→单 会跳回「上次单工作区的会话」，再切回多又跳回
        // 多工作区那条（用户实测的「很抽象的 Bug」）。校验：单工作区下只恢复属于本工作区的会话，避免面板停在别的仓库的对话上。
        bridgeRestoreActiveSession: (id: any) => workspaceNav.restoreActive(id),
        // 让**当前会话**在列表里可见（切模式后排序规则变了，当前会话可能被排出滚动区）。
        // 与 revealSession 同源：展开它所在分组 + 滚进视野，已在视野内则不动。
        bridgeRevealActiveSession: () => workspaceNav.revealActive(),
        bridgeListSessions: (callerSessionId?: string) => sessionQueries.listSessions(callerSessionId),
        // get_state 专用：身份会话（调用者自己 + 面板当前查看，最多 2 条）+ 运行中会话（streaming/compacting，最多 20 条），
        // 去重、带 state、合计上限 22 防无界。字段瘦身到最小集；全量列表仍走 bridgeListSessions（orchestration 等在用）。
        bridgeListSessionsBrief: (callerSessionId: any) => sessionQueries.listSessionsBrief(callerSessionId),
        // get_state 专用：会话涉及的工作区去重聚合（按最近更新排序、上限 8），
        // 让模型知道「有哪些根可用」而不必背下整张会话表。current=本窗口工作区，active=面板当前会话所在根。
        bridgeListWorkspaces: () => sessionQueries.listWorkspaces(),
        // AI 弹窗已进全局弹层栈（openAIDialog/closeAIDialog 注册），Esc 层序由栈分发。
        // get_state 的完整投影在 session/ai-session-queries.ts：语义记在那边，宿主只转发。
        bridgeGetState: (callerSessionId?: string) => sessionQueries.getState(callerSessionId),
        // 浏览器自动回收的会话快照（main.js 的 shell/sessions/browser-idle-reaper.ts）：
        // 只给有浏览器绑定的会话；会话停了（idle）且没有计时器 / 定时任务 / 排队消息 /
        // 活跃后台作业时，回收它的非持久浏览器实例（persist=true 的不回收、不占名额）。
        bridgeBrowserReapSessions: () => {
            const out = [];
            for (const s of sessionList()) {
                const sid = String((s && s.id) || '');
                const tabId = String((s && s.browserTabId) || '');
                if (!sid || !tabId) continue;
                const queueItems = queueMod && typeof queueMod.itemsForSession === 'function' ? queueMod.itemsForSession(sid) : [];
                out.push({
                    id: sid,
                    state: sessionQueries.stateOf(s),
                    browserTabId: tabId,
                    persist: (s && s.browserTabPersist) === true,
                    adopted: (s && s.browserTabAdopted) === true,
                    hasTimer: !!(timerMod && typeof timerMod.hasSessionTimer === 'function' && timerMod.hasSessionTimer(sid)),
                    hasSchedule: !!(scheduleMod && typeof scheduleMod.tasksOf === 'function' && scheduleMod.tasksOf(sid).length > 0),
                    hasQueue: Array.isArray(queueItems) && queueItems.length > 0,
                    hasBgJob: !!(typeof sessionHasLiveBgJob === 'function' && sessionHasLiveBgJob(sid)),
                });
            }
            return out;
        },
        // 自动回收后清会话绑定：仅当会话仍指向这个 tabId 时清（期间可能又建了新浏览器）。
        bridgeForgetSessionBrowser: (sessionId: any, tabId: any) => {
            const target = sessionById(String(sessionId || ''));
            if (!target) return false;
            if (String(target.browserTabId || '') !== String(tabId || '')) return false;
            target.browserTabId = '';
            target.browserTabPersist = false;
            persistSessions();
            return true;
        },
        // 计划文档（虚拟只读标签）预览里的可视化卡片：与主回答同一条 enhanceWidgets（toolCards 内有全部宿主闭包，
        // 由 main.ts 经 editor deps 调用）
        enhancePlanWidgets: (root: any, planDocId: any) => toolCardsMod.enhancePlanWidgets(root, String(planDocId || '')),
    };
}
