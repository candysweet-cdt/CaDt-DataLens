// ai-panel.ts：右侧 AI 助手面板（批次 2–6：会话 / 流式聊天 / 思考链 / 三形态 / 工具桥 / 记忆 / 技能 / 写审批 / Todolist / 变更记录 / 提示词 / 压缩 / 设置）
// 2026-12 由 .js 迁 .ts（全仓前端最后一块）：只补类型标注，运行时代码未改；`@ts-check` 时代结束，
// 现在 tsconfig.check.json 的 strict 就是它的类型门。
// 设计文档见 docs/finished-plans/ai-panel.md。文件约 7.6 千行，按 `// ---------- xxx ----------` 分节。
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
import {formatOutlineText} from '../core/file-outline.ts';

import {mergePluginAIRequest, pluginAIAccounts} from '../plugin/registries/plugin-ai-providers.ts';
import {mergePluginContextText} from './ai-plugin-context-merge.ts';

import {kvGet, kvGetJson, kvRemove, kvSet, kvSetJson} from '../core/kv-store.ts';

import {createSessionOutlineController} from './session/session-outline.ts';
import {createSessionRail} from './session/session-rail.ts';
import {openCompactSummaryDoc} from './session/ai-compact-summary-doc.ts';
import {createAISessionWake} from './session/ai-session-wake.ts';
import {createSessionDiskStore, createAIConversationLog} from './session/ai-session-disk.ts';

import {createAIConfigWriter} from './config/ai-config-writer.ts';
import {normalizeClassifyInfo} from './chat/ai-message-normalize.ts';
import {normalizeSession} from './session/ai-session-normalize.ts';
import {nextShellRunSeq, nextNoteSeq} from './core/ai-seq.ts';
import {takeCompactLoopWarnSlot, takeBgReconcileSlot} from './core/ai-throttle.ts';
import {createArchiveNotice} from './session/ai-archive-notice.ts';
import {isPlanModeDeniedTool} from './tools/ai-plan-mode-guard.ts';
import {stickBottomOn, setStickBottom} from './chat/ai-scroll-runtime.ts';
import {setBuildSavedTokens, setBuildShrinkPressure, setBuildShrinkRatio} from './chat/ai-build-metrics.ts';
import {skillSourceLabel} from './skills/ai-skill-scan.ts';
import {assertNotCognitionPath} from './settings/ai-cognition.ts';
// 纯格式化函数（零依赖）
import {aiThinkLabel, turnClockLabel, turnStartFailureText} from './panel/pure-format.ts';
// 纯工具函数（已迁出本文件，零依赖）
import {appInForeground, appToastPreview, appendModelSwitchNote, attachmentsFromImages, attachmentsFromVideos, autoGrowInline, normalizeFloatMode, pinSessionModel, scopeIcon, scopeLabel, sessionMessageCount, updateSessionTitleFromText} from './panel/pure-misc.ts';
// 纯函数（已迁出本文件，仅依赖少量 import）
import {aiPathInside, aiRelPath, aiWorkspaceName, askCountdownText, lastUserIndex, paintQueueNote, sessionMetaMatches, sessionsPending} from './panel/pure-imports.ts';
import {createModelCatalogStore} from './core/model-catalog.ts';
import {normalizeSessionGroup, resolveSessionGroupName, encodeTurnEvent, encodeToolEvent, encodeApprovalEvent, normalizeSessionOrchestration} from './session/ai-session-store.ts';
import {createAIBackingWorkspace} from './session/ai-backing-workspace.ts';
import {resolveSessionModelRef, sessionContextWindow} from './session/ai-session-model-ref.ts';
import {createAISessionGroups} from './session/ai-session-groups.ts';

import {compactRun} from './session/ai-compact-run.ts';
import {isSessionReloading, forEachSessionReloading, startingTurnSessions, compactPreparationAborts, nextSwitchSeq} from './session/ai-session-inflight.ts';
import {createAISessionReload, createAISessionWatch} from './session/ai-session-reload.ts';
import {createAISessionHydration} from './session/ai-session-hydration-controller.ts';
import {createAISessionPersistence} from './session/ai-session-persistence.ts';
import {createAIInitAgentsMd} from './agent/ai-init-agents-md.ts';
import {createAISessionPermission} from './session/ai-session-permission.ts';
import {createApprovalObserve} from './session/ai-approval-observe.ts';
import {createFileProbe} from './session/ai-file-probe.ts';
import {createAIBridgeMailbox, sendBridgeMessageFromSession} from './agent/ai-bridge-mailbox.ts';
import {createAISessionPermissionView} from './session/ai-session-permission-view.ts';
import {createAIDesktopOpsView} from './desktop/ai-desktop-ops-view.ts';
import {createAISessionPermissionActions} from './session/ai-session-permission-actions.ts';
import {createAISessionNewData} from './session/ai-session-new-data.ts';
import {createAIPlanIo} from './session/ai-plan-io.ts';
import {createAIConfigBoot} from './config/ai-config-boot.ts';
import {createAIHarnessPreferences} from './config/ai-harness-preferences.ts';
import {createAISessionVirgin} from './session/ai-session-virgin.ts';
import {createAIArchivePages} from './session/ai-archive-pages.ts';
import {createAIChatPlaceholders} from './chat/ai-chat-placeholders.ts';
import {createAIScrollLayout} from './chat/ai-scroll-layout.ts';
// 工具卡渲染仍用行 diff（B36 后 /init 不再需要 diff 统计，只保留这一处）
import {computeLineDiff} from './chat/ai-diff-view.ts';
import {createAISessionWorkspaceNav} from './session/ai-session-workspace-nav.ts';
import {createAISessionLifecycle} from './session/ai-session-lifecycle.ts';
import {createAIImageView} from './chat/ai-image-view.ts';
import {createAIModelActions, createAIModelSwitchNotes} from './settings/ai-model-actions.ts';
import {createAIMailboxView} from './chat/ai-mailbox-view.ts';
import {createAIDesktopNotify} from './notify/ai-desktop-notify.ts';
import {recordUsageFact} from './usage/ai-usage-record.ts';
import {createAIAccountGroupBridge} from './config/ai-account-group-bridge.ts';
import {createAICompactFlow, compactPreparationSessionId, compactStartingOf} from './session/ai-compact-flow.ts';
import {createAIRoundRunner} from './turn/ai-round-runner.ts';
import {createAINextSuggestion} from './chat/ai-next-suggestion.ts';
import {createAISuggestionOverlay} from './chat/ai-suggestion-overlay.ts';
import {createAIToolRound} from './turn/ai-tool-round.ts';
import {createAITurnStart} from './turn/ai-turn-start.ts';
import {createAISkillScan} from './skills/ai-skill-scan.ts';
import {initSessionList, sessionList, replaceSessionList, isSessionListLoaded, markSessionListLoaded, sessionListReady, armSessionListReady} from './session/ai-session-list-state.ts';
import {buildGuardNotice, WIPEGUARD_AI_ACTIVE_MS} from './security/ai-wipeguard.ts';
import {registerAgentRun, unregisterAgentRun, agentRunDenial, agentRunTurnState, agentTurnBaseline} from './session/ai-agent-run-guard.ts';
import {decideSessionForWorkspace, activeSessionIdFor, activeSessionKey, activeIdAfterConfigReload, rememberActiveSession, isTransientSession, isNoWorkspaceSession, isUnboundSession, AI_TEMP_SESSION_TITLE, isWorkspaceEligibleSession, normalizePath as aiNormalizePath, workspaceKey as aiWorkspaceKey, scopeRootOf, createSessionBusyProbe, canStartTurn} from './session/ai-session-scope.ts';

import {createAIContextEstimate} from './chat/ai-context-estimate.ts';

import {isBlockingEvent} from '../core/lifecycle-hooks.ts';

import {friendlyRetryReason} from './tools/ai-terminal-tools.ts';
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
import {redactScopePaths} from './security/ai-scope-redact.ts';
import {
    createToolFailureGuard,
    toolProbeNotice,
} from './chat/ai-tool-failure-guard.ts';
import {createToolLoopCardHost} from './chat/ai-tool-loop-card.ts';
import {createAIToolMedia} from './chat/ai-tool-media-snapshot.ts';
import {createImagePolicyStore} from './tools/ai-image-policy.ts';

import {createSystemTakeoverHost} from './core/ai-system-takeover.ts';
import {buildNotifyActivationPayload, desktopNotifyTargets} from './core/ai-notify-policy.ts';
import {prepareImagePayload} from './tools/ai-image-encode.ts';
import {
    defaultExternalToolsConfig,
    externalCapabilityUsable,
    normalizeExternalToolsConfig,
} from './tools/ai-external-tools.ts';

// isArtifactPath / normalizeReadRoot / userNamedPath 已随读授权链迁
// compose/tools-factory.ts（B11），主文件不再直接使用（import 列表里不许夹注释——
// import-symbol-guard 按逗号切分导入名，注释会把相邻名字粘进去）。
import {
    addReadRoot,
    appDataAccessVerdict,
    normalizeReadRoots,
    readRootCoversAny,
} from './security/ai-read-roots.ts';
import {
    matchCommandRule,
} from './security/ai-command-rules.ts';
import {
    decidePermission,
    evaluatePermissionRules,
    normalizeDefaultScope,
    permissionAuditActor,
    scopeUpgradedToFull,
    writeRuleSubject,
} from './security/ai-permissions.ts';
import {createAILocalClassifier} from './security/ai-local-classifier.ts';
import {capabilityOfTool, policyDenyText, resolveScopePolicy} from './security/permission-policy.ts';
import {createAIPermissionsReport} from './security/ai-permissions-report.ts';

import {buildActionApprovalSpec} from '../core/action-approval-spec.ts';
// 自动审批分类器的状态簇（job / queue / cache / inflight）在模块自持，宿主只用三个入口；
// 判定解析（parseClassifierVerdict）也只在那边用，本文件不再导入。
import {createAIAutoClassifier} from './security/ai-auto-classifier.ts';
// Git 快捷操作的一次性窄豁免令牌表（同样自持状态）。
import {createGitFlowTokens} from './security/ai-git-flow-token.ts';
// 自动会话标题的生成队列（titleJobs / titleAttempts / pendingTitleSessions 自持）。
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
import {createAISettingsMenus} from './settings/ai-settings-menus.ts';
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
import {projectOrchestrationSnapshot} from './session/ai-orchestration-projection.ts';
// 用户消息原地编辑的交互与保存流程（提交 5）
import {createAIInlineEditController} from './chat/ai-inline-edit-controller.ts';



// 群成员只读工具的执行体（第二阶段切口）
import {createAIGroupMemberTools} from './group/ai-group-member-tools.ts';
// 写入执行协调（闸门链 → 审批 → 落盘）
import {createAIWriteExec} from './tools/ai-write-exec.ts';
// 删除执行协调（闸门链 → 审批 → 逐条删除）
import {createAIDeleteExec} from './tools/ai-delete-exec.ts';
// propose_patch 执行体（预检 → 保存 .patch → 审批 → 应用 → 熔断）；patchResultText 一并随模块导出
import {createAIPatchExec, patchResultText} from './tools/ai-patch-exec.ts';
// 面板 DOM 引用表（94 个节点，构造搬出后引用点一处未改）
import {createAIDomRefs, createAISettingsDomRefs} from './panel/ai-dom-refs.ts';
// 待审批登记簿（登记 / 裁定 / 取消的唯一所有者）+ 提问适配器（状态在窗口提问服务里，B21）
import {createAICommandGate, createAIPendingRegistry, createAIPendingRequests, createAIUserQuestions} from './approval/index.ts';
// 消息区操作按钮（渲染 + 点击分发）：两者必须成对，故同模块

// 生图 / 视频工具的执行体（switch 与插桩顺序仍留在本文件）。
import {createAIGenTool} from './gen/ai-gen-tool.ts';

import {normalizeAppMessage} from './security/ai-app-message.ts';
import {normalizeActionApprovalSpec} from './security/ai-app-approval.ts';

import {createAIDeletePath} from './tools/ai-delete-path.ts';

import {createCountupStopSuppressor} from './tools/bundles/timer-bundle.ts';

import {createSessionLease} from './session/ai-session-lease.ts';
import {createSessionRegistry} from './session/ai-session-registry.ts';
import {createBrowserHost} from './tools/ai-browser-host.ts';

import {
    applyOutputWindowLimit,
    configForModel,
    effectiveContextWindow,
    findModelEntry,
    formatTokenAmount,
    modelEntryOf,
    modelRefLabel,
    modelVideoInputEnabled,
    newOpencodeSessionId,
    normalizeCtxLimit,
    reasoningLevelInfo,
    redactAIConfigMirror,
    resolveModelRef,
    resolveModelRefTarget,
    matchSubAgentModelChoice,
    subAgentModelChoicesFrom,
    withOpencodeSessionHeader,
} from './core/ai-config-model.ts';
import {createAIGenJobs} from './gen/ai-gen-jobs.ts';
// 账号分组轮换（rotation 方案）：解析与切换逻辑在 config/ai-group-host.ts，本文件只留端口薄转发
import {createAIAccountGroupHost} from './config/ai-group-host.ts';
import {fallbackEntryOf, rememberEffectiveModelId} from './config/ai-account-groups.ts';
// 智能体（群聊成员）归一化：agents[] 存 ai-config.json，群聊域读它组上下文
import {createInboxWaiters} from './chat/ai-inbox-wait.ts';

import {createAIGroupBridge} from './group/ai-group-bridge.ts';
import {normalizeAIConfig} from './config/ai-config-normalize.ts';

// 会话落盘 / 审批 / 清单的归一层（2026-12 P2 从本文件搬出，纯函数）

// 指标 / 计时 / 计数（2026-12 P2 从本文件搬出，纯函数）
import {
    sessionImageBytes,
    timerMarksText,
    groupTurns,
    turnUsageChip,
    lastAssistantIndex,
    commitThinkTime,
    commitRoundTiming,
    noteRoundId,
    paintRetryNote,
    tickRetryNote,
    toolHalted,
} from './panel/pure-metrics.ts';
import {
    AI_CONFIG_KEY,
    AI_CONFIG_MODE_KEY,
    AI_ARCHIVE_LIMIT,
    AI_FAILURE_NOTICE_COOLDOWN_MS,
    AI_CHANGES_LIMIT,
    AI_SCOPES,
    AI_DEFAULT_SYSTEM_PROMPT,
    aiClampInt,
    aiNowId,
    aiTextOf,
    aiImageSrc,
    aiFindAttachedImageByRef,
    aiScopeOf as currentScopeOf,
    aiEstimateToolsTokens,
} from './core/ai-constants.ts';
import {recordWrite} from './security/ai-write-guard.ts';
import {createAIToolDefs, AI_TOOL_CATALOG, AI_TOOL_DEFS} from './tools/ai-tool-defs.ts';
import {missingRequiredParams} from './tools/ai-tool-args.ts';
import {createAISystemContext} from './core/ai-system-context.ts';
import {createAICognition} from './settings/ai-cognition.ts';
import {normalizeWorktreeState, worktreeRelPath, mainRootWriteVerdict} from './tools/ai-worktree.ts';
import {subWriteVerdict} from './agent/agent-capabilities.ts';

import {createScrollGesture, createShrinkBurst} from './chat/ai-scroll-follow.ts';

import {createAIUsageUI, turnUsageTotal} from './usage/ai-usage-ui.ts';
import {createAIUsageQuota} from './usage/ai-usage-quota.ts';
import {createAIUsageRender} from './usage/ai-usage-render.ts';
import {commandCwdHint, missingFileHint} from './tools/ai-path-hints.ts';
import {aiStreamRetryBudget, shouldAutoRetryStream} from './chat/ai-stream-retry.ts';
import {createStreamEventHandlers} from './chat/ai-stream-event-handlers.ts';
import {queuedCompactOf} from './session/ai-session-insight.ts';

import {createAISlash} from './chat/ai-slash.ts';
import {createAIMessageQueue} from './chat/ai-message-queue.ts';
import type {QueueItem} from './chat/ai-message-queue.ts';
import {getHiddenKeys, visibleSessions} from './session/hidden-workspaces.ts';
import {createAIComposer, renderAttachmentChips} from './chat/ai-composer.ts';
import {createStopOptions} from './chat/ai-stop-options.ts';
import {normalizeMessageAttachments, snapshotFromAttachments} from './chat/ai-inline-edit.ts';
import {inlineEditOf, setInlineEdit} from './chat/ai-inline-edit-state.ts';

import {splitTurnReminderPrefix} from './chat/ai-turn-reminder.ts';

import {createAITakeover} from './chat/ai-takeover.ts';
import {createAIInterruptBanner, AI_INTERRUPT_RESUME_PROMPT} from './chat/ai-interrupt-banner.ts';
import {createAIAppMessageRender} from './chat/ai-app-message-render.ts';
import {createAISideChatBridge} from './chat/ai-sidechat-bridge.ts';
import {createAIComposerExpandDomain} from './compose/composer-expand-factory.ts';
import {createAIMessageRender} from './chat/ai-message-render.ts';
import {createAIImagePreview} from './chat/ai-image-preview.ts';

import {markLifecycleStarted} from './session/ai-lifecycle-started.ts';
import {createAIFileRefEnhance} from './tools/ai-file-ref-enhance.ts';
import {createAIToolCardText} from './tools/ai-tool-card-text.ts';
import {createAIMessageAttachments} from './chat/ai-message-attachments.ts';
import {
    PLAN_DIR_REL,
    planFileBody,
    planFileRelPath,
    planAwaitingUserReply,
} from './core/ai-plan-file.ts';
import {estimateApiMessagesContext} from './chat/ai-token-estimate.ts';
import {planApprovalKey} from './chat/ai-plan-approval.ts';
// 子代理 / 信箱的装配在 compose/agent-factory.ts；这里只留仍被主文件直接使用的纯函数。
import {subSandboxPolicy, resolveSubAgentRounds, agentViewTabName, agentViewRuntimeText} from './agent/ai-subagents.ts';
import {buildTerminalExitNotice} from './agent/ai-agent-notices.ts';
import {createAgentDomain} from './compose/agent-factory.ts';
import {createAISidechat} from './chat/ai-sidechat.ts';
import {forkMessages, forkSettings} from './session/ai-session-fork.ts';
import {createAISessionSend} from './session/ai-session-send.ts';
import {createAIPlanCleanup} from './session/ai-plan-cleanup.ts';
import {compactThresholdOf} from './chat/ai-compact.ts';
import {mcpNotesBlock} from './tools/ai-mcp.ts';
import {createAIDesktopControl, DESKTOP_MCP_SERVER, DESKTOP_AVAILABILITY, desktopAvailability, desktopAvailabilityMessage} from './tools/ai-desktop-control.ts'; // summary 随动作半迁走（B39）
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
    panel: HTMLElement;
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
        : (text: any) => '<pre>' + String(text || '').replace(/[&<>]/g, (c: any) => (({'&': '&amp;', '<': '&lt;', '>': '&gt;'} as Record<string, string>)[c])) + '</pre>';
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
    const onTurnStateChange = typeof opts.onTurnStateChange === 'function' ? opts.onTurnStateChange : null;
    const getWorkspaceContext = typeof opts.getWorkspaceContext === 'function' ? opts.getWorkspaceContext : () => ({workspaceFolder: '', activeFile: null, openFiles: []});
    const getGitRepo = typeof opts.getGitRepo === 'function' ? opts.getGitRepo : () => null;
    const openWorkspaceFolder = typeof opts.openWorkspaceFolder === 'function' ? opts.openWorkspaceFolder : null;
    // 工作区管理菜单的宿主能力（main.js 注入）：分组头「⋯」菜单的「资源管理器显示 /
    // 复制路径 / 新窗口打开 / 打开文件夹 / 最近打开 / 关闭工作区」等动作都转发给它。
    const workspaceMenu = typeof opts.workspaceMenu === 'object' && opts.workspaceMenu ? opts.workspaceMenu : {};
    const getScopeRoot = typeof opts.getScopeRoot === 'function' ? opts.getScopeRoot : () => '';
    const getSelection = typeof opts.getSelection === 'function' ? opts.getSelection : () => null;
    // 内置浏览器元素拾取（main.js 注入）：当前激活的浏览器标签页 → 打开拾取态。
    const pickBrowserElement = typeof opts.pickBrowserElement === 'function' ? opts.pickBrowserElement : null;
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
    // 9 事件通用钩子（main.js 透传 shell/lifecycle-hooks.ts 控制器）：blocking=true 的 await 跑完才继续，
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
    // 支线对话的宿主出口（main.js 的 openSideChatTab）：完整会话渲染在内容区标签页，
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
    let sideChatTabOutlet: any = null;
    // 展开编辑标签页出口（构造时才赋值，浮窗置 null）；提前声明避开初始化路径的 TDZ
    let openComposerExpandTabOutlet: any = null;
    const sessionSwitchListeners = new Set<any>();
    // 最近一次有效解析的当前会话 id（粘滞值）：ownKey 无条目时运行期读数回落到它，不吃全局 activeSessionId
    // ——全局值是多窗口共享的「最后写入者」状态，且窗口没绑工作区时 ownKey 跟着活动文件目录变，解析结果会随
    // 切标签静默翻到别的会话。与 sessionSwitchListeners 同理提前声明：activeSessionId 在初始化路径就会被调用。
    let lastActiveId = '';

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
    // 内部 ⌄ = 选工作区新建（最近工作区 / 打开文件夹 / 会话沙盒）； 右侧「⋯」= 其它新建方式（临时会话等）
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
    const renderChipsPopExtra = (kind: any, host: any) => {
        if (kind === 'timers') { timerMod.renderPop(host); return true; }
        if (kind === 'schedules') { scheduleMod.renderSchedulePop(host); return true; }
        if (kind === 'mailbox') { renderMailboxPopInto(host); return true; }
        return false;
    };

    // ── 宿主界面重绘出口（D 类依赖倒置，2026-12）──────────────────────
    // 20 个 AI 模块原本各收 1–9 个渲染回调（共 54 个键），去重后只有 21 个不同动作，
    // 且高度重复（renderMessages 出现在 6 个模块、renderSessionList 6 个、renderMarkdown 4 个）。
    // 现收成一个共享端口 core/ai-ui-port.ts 的 AIUiPort，各模块 Deps 只留 `ui: AIUiPort`，
    // 这里构造**一个**实例复用给所有模块；新增重绘点只改 port 定义这一处。
    // 全部用箭头延迟求值：下面这些函数多数是函数声明（提升），少部分是后置的 const，
    // 拍快照会在构造期拿到 undefined。
    const aiUiPort = {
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

    let config = loadAIConfig();

    // 2026-12：会话列表的唯一写入口（方案 docs/finished-plans/ai-panel-session-registry.md）。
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
    const streams = new Map();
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
    // 两档渲染预算见 panel/pure-misc.ts（AI_RENDER_INITIAL_TOKENS / AI_RENDER_STEP_TOKENS）：面板与
    // compose/chat-factory.ts 共用同一份，不在两处各写一个常数。已压缩会话顶部的摘要卡：展开态随
    // chat/ai-transcript-blocks.ts 自持（提交 6），清空会话时经 forgetArchivedFlow 抹掉。
    let loadingEarlier = false;
    let pendingEdit: any = null;
    let attachSeq = 0;
    // 预测下一句（docs/finished-plans/ai-next-suggestion.md）：协调器在流式对话段构造，
    // 这里先占位是因为配置写入器（更早构造）保存时要通知它作废在途预测。
    let nextSuggestion: any = null;
    // 输入法组字态：组字期间不能发预测，也不能按 Tab 采纳（候选词确认优先）。
    let inputComposing = false;
    let appDirPromise: any = null;
    // 上下文占用估算依赖「真正会发给模型的系统提示词」：面板重开 / 切换会话 / 注入开关变化后必须异步重建，
    // 否则会沿用旧值（显示偏小或带着旧工作区上下文）；缓存本体在 state/ai-prompt-cache-service.ts，必需项。
    const promptSvc = opts.promptCacheService;
    if (!promptSvc) throw new Error('AI 提示词缓存服务未注入：main.ts 的 aiPromptCacheSvc 经 ai-panel-deps 的 promptCacheService 传入');
    // 对外契约：面板返回面、ai-session-insight、ai-manage-dialogs 的 deps 键名都是 promptTextOf。
    // 状态所有者已换成 promptSvc，这里留同名取值口——为改键名去动两个域模块不划算。
    const promptTextOf = (sessionId: any) => promptSvc.textOf(sessionId);
    let drag: any = null;
    let fontSaveTimer = 0;
    let lastApplied: any = {font: 0, thinking: null, usage: null, widgets: null};
    let slashState = {open: false, index: 0, items: []};
    // 提示条序号见 ai/core/ai-seq.ts 的 nextNoteSeq。待审批登记簿（登记 / 裁定 / 取消的唯一所有者）：
    // 实现在 approval/pending-registry.ts。deps 全惰性箭头——多数依赖是闭包靠后的 const（配置写入器 / 接管区 /
    // 分类器 / 列表），而这三个入口都在用户交互或工具执行时才会被调用，晚于初始化。
    const pendingRegistry = createAIPendingRegistry({
        config: () => config,
        saveConfig: () => cfgWriter.save(),
        persistSessions: () => persistSessions(),
        persistApprovalMutation: (...args: Parameters<typeof persistApprovalMutation>) => persistApprovalMutation(...args),
        refreshToolWrap: (...args: Parameters<typeof refreshToolWrap>) => refreshToolWrap(...args),
        renderSessionList: () => renderSessionList(),
        updateComposerTakeover: (...args: Parameters<typeof updateComposerTakeover>) => updateComposerTakeover(...args),
        renderApprovedSettings: () => renderApprovedSettings(),
        toolHalted: (...args: Parameters<typeof toolHalted>) => toolHalted(...args),
        logPermission: (...args: Parameters<typeof logPermission>) => logPermission(...args),
        flash: (...args: Parameters<typeof flash>) => flash(...args),
        clearSessionUnread: (...args: Parameters<typeof clearSessionUnread>) => clearSessionUnread(...args),
        markWaitingOnUser: (...args: Parameters<typeof markWaitingOnUser>) => markWaitingOnUser(...args),
        addCommandApprovalRule: (...args: Parameters<typeof addCommandApprovalRule>) => addCommandApprovalRule(...args),
        aiAddUnique: (...args: Parameters<typeof aiAddUnique>) => aiAddUnique(...args),
        addProjectRule: (...args: Parameters<typeof addProjectRule>) => addProjectRule(...args),
        addReadRoot,
        onTurnWaiting: (session: any, waiting: any) => {
            if (orchestration && typeof orchestration.onTurnWaiting === 'function') orchestration.onTurnWaiting(session, waiting);
        },
        invalidateMessage: (session: any, toolMessage: any) => {
            if (sessionStore && sessionStore.invalidateMessage) sessionStore.invalidateMessage(session, toolMessage);
        },
        localClassifier: () => localClassifierMod,
        resetTakeoverState: () => { approvalTakeoverKey = ''; approvalTakeoverCollapsed = false; },
        orchestrationEditorOf: (key: any) => orchestrationApprovals.get(key),
        dropOrchestrationEditor: (key: any) => { orchestrationApprovals.delete(key); },
        newKey: (prefix: any) => aiNowId(prefix),
    });
    // 编排计划审批的富编辑器（toolCallId -> record）：卡片主体由 orchestration 域提供，
    // ai/ 只负责把 pendingApprovals 通道与 composer 接管区借给它，不反向 import 编排域。
    const orchestrationApprovals = new Map();
    // 环境变量填写表在 approval/pending-requests.ts（与审批表同族）：宿主不持 Map，登记 / 取回 / 取消都走它的方法。
    const pendingRequests = createAIPendingRequests();
    // 提问状态（在途请求 / 计时器 / 草稿 / 终态）归窗口服务 state/ai-user-questions-service.ts（main.ts 注册、经
    // ai-panel-deps 注入）；本文件只留视图侧接线——接管卡按会话查、状态条判存在、停止回合、退出收尾、倒计时刷新。
    const askService = opts.userQuestions;
    if (!askService) throw new Error('提问服务未注入：main.ts 的 ai-user-questions 经 ai-panel-deps 传入');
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
        updateCountdown: (entry: any) => updateAskCountdown(entry),
        flash: (...args: Parameters<typeof flash>) => flash(...args),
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
    let autoCompactCount = new Map();
    // 上下文溢出恢复计数（sessionId → {count, at}）：60s 窗口内最多自动恢复 2 次，
    // 防止「压缩后仍然超窗」时反复压缩-重试把请求预算烧光。
    let overflowRecoveryCount = new Map();

    function loadAIConfig() {
        const stored = kvGetJson(AI_CONFIG_KEY, {}) || {};
        return normalizeAIConfig(stored, {isMock, mockEmpty});
    }

    // 镜像去密钥：实现已下沉到 ai-config-model 的纯函数（可单测），这里只保留调用点的语义说明——
    // apiKey / extraHeaders / usage.extraFields / 代理 userinfo 一律不落 localStorage 镜像。
    const mirrorWithoutKeys = redactAIConfigMirror;

    // 写盘形态：插件虚拟账号只在内存里，绝不写进磁盘配置 / localStorage 镜像。
    function configForSave() {
        return config.profiles.some((p: any) => p.pluginAI)
            ? {...config, profiles: config.profiles.filter((p: any) => !p.pluginAI)}
            : config;
    }


    // 配置落盘路径（比较-交换 / sealed 留档 / 镜像去密钥 / 世代号）在
    // ai/config/ai-config-writer.ts；这里只注入宿主能力，config 值本身与启动编排仍在本闭包。
    const cfgWriter = createAIConfigWriter({
        backend,
        store: {
            readKey: (key: any) => kvGet(key),
            writeMirror: (text: any) => kvSet(AI_CONFIG_KEY, text),
            redactMirror: mirrorWithoutKeys,
        },
        config: {
            // getConfig 必须活引用：config 会被 reload 整体替换。
            get: () => config,
            // normalize 依赖 mock 上下文（isMock / mockEmpty），不是纯转发，保留。
            normalize: (raw: any) => normalizeAIConfig(raw, {isMock, mockEmpty}),
            replace: (next: any) => { config = next; },
            snapshotForSave: () => configForSave(),
            cooldownMs: AI_FAILURE_NOTICE_COOLDOWN_MS,
            legacyModeKey: AI_CONFIG_MODE_KEY,
        },
        ui: {
            notifyFailure,
            flash,
        },
        hooks: {
            syncPluginAccounts: () => syncPluginAIAccounts(),
            onReplaced: () => applyLoadedAIConfig(),
        },
        workspaceKey: () => activeSessionKey(getWorkspaceContext()),
    });

    // 插件启用/禁用后原位增删虚拟账号，不动用户已保存的配置。
    function syncPluginAIAccounts() {
        const keep = config.profiles.filter((p: any) => !p.pluginAI);
        const seen = new Set(keep.map((p: any) => p.id));
        for (const account of pluginAIAccounts()) {
            if (seen.has(account.id)) continue;
            keep.push(account);
            seen.add(account.id);
        }
        const changed = keep.length !== config.profiles.length ||
            keep.some((p: any, i: any) => p !== config.profiles[i]);
        config.profiles = keep;
        if (!keep.some((p: any) => p.id === config.activeProfileId)) {
            const first = keep[0];
            config.activeProfileId = first ? first.id : '';
            config.activeModelId = first && first.models[0] ? first.models[0].id : '';
        }
        return changed;
    }

    function applyLoadedAIConfig() {
        syncPluginAIAccounts();
        refreshSettingsPane();
        refreshChatSettings();
        refreshPromptSettings();
        renderProfileSelect();
        updateComposerState();
        refreshSystemPromptEstimate(true);
        // 模型配置表：先读磁盘缓存，过期才静默同步；拿到后刷新一次模型页（状态行 + 命中提示）
        modelCatalog.autoSync().then(() => refreshSettingsPane()).catch(() => {});
        // 图片三层限制：拉一次投影（失败静默回落内置快照，不打扰用户）
        imagePolicy.load().catch(() => {});
    }

    // 插件加载常晚于首次配置读取；注册表重建后按当前启用列表刷新虚拟账号。
    // 磁盘配置尚未就绪时不动，bootstrapAIConfig 走到 applyLoadedAIConfig 会合并一次。
    window.addEventListener('cadt-plugins-loaded', () => {
        if (cfgWriter.useDisk() && !cfgWriter.isLoaded()) return;
        if (!syncPluginAIAccounts()) return;
        renderProfileSelect();
        updateComposerState();
    });

    // 插件技能随插件启用/禁用增减：加载完成事件到达时立即失效技能缓存（面板 + 斜杠两处），不等 5 秒 TTL——
    // 否则禁用插件后补全仍返回旧技能。invalidateSkillsCache 是函数声明，此处可安全引用（回调执行时其依赖的 slashSkillsInvalidate 早已初始化）。
    window.addEventListener('cadt-plugins-loaded', () => {
        try { invalidateSkillsCache(); } catch {}
    });

    const configBoot = createAIConfigBoot({
        writer: cfgWriter,
        config: {
            get: () => config,
            replace: (next: any) => { config = next; },
            normalize: (raw: any) => normalizeAIConfig(raw, {isMock, mockEmpty}),
            snapshotForSave: () => configForSave(),
        },
        backend: {readConfig: () => backend.AIConfigRead()},
        sessions: {
            listLoaded: () => isSessionListLoaded(),
            isOpen: () => isOpen(),
            current: () => currentSession(),
            list: () => sessionList(),
            activeId: () => activeSessionId(),
            lastRenderedId: () => transcriptView.lastRenderedId(),
            workspaceKey: () => activeSessionKey(getWorkspaceContext()),
            rememberActive: (cfg: any, key: any, id: any) => rememberActiveSession(cfg, key, id),
        },
        ui: {
            applyLoaded: () => applyLoadedAIConfig(),
            adopt: () => adoptWorkspaceSession(),
            refreshSessionUI: () => refreshSessionUI(),
            renderMessages: (keepScroll: any) => renderMessages(keepScroll),
            composer: () => updateComposerState(),
            stickBottom: (on: any) => setStickBottom(on),
            flash: (text: any, isError: any) => flash(text, isError),
        },
    });

    function bootstrapAIConfig() {
        return configBoot.bootstrap();
    }

    function whenConfigReady() {
        return configBoot.whenReady();
    }

    function reloadAIConfigFromDisk() {
        return configBoot.reload();
    }

    function notifyAIConfigSaved() {
        if (nextSuggestion) nextSuggestion.invalidate('config-saved');
    }

    function saveAIConfig() {
        cfgWriter.save();
        notifyAIConfigSaved();
        return cfgWriter.waitForWrites();
    }

    // 浮窗是独立进程（ai_float.go 用 --new-window --ai-float 起 exe），配置各存一份内存。
    // 主窗口「打开面板即重读」由 open() 的 reloadStoredAIState 分支覆盖，但那条路对浮窗硬短路，
    // 所以这里给浮窗补一条：窗口重新聚焦时按 2s 节流重读磁盘配置（个性化设定 / 模型设置都跟着更新）。
    if (floatWindow) {
        window.addEventListener('focus', () => {
            if (!anyStreaming()) reloadAIConfigFromDisk();
        });
    }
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


    // 新会话的数据形状与模型继承归 session/ai-session-new-data.ts（B40）：临时 / 无工作区 /
    // 多工作区不猜根 / 桌面默认这四条规则第一次能在 node 里跑。下面两个同名函数是提升转发
    // （端口在更早或更晚的字面量里按名取值，改成 const 解构会撞 TDZ）。
    const sessionNewData = createAISessionNewData({
        config: () => config,
        sessionModelRef: () => sessionModelRef(),
        workspace: () => windowWorkspacePath(),
        multiWorkspace: () => isMultiWorkspace(),
        desktopInstalled: () => desktopMod.installedCount(),
    });

    function inheritModelTarget() {
        return sessionNewData.inheritModelTarget();
    }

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
        if (isUnboundSession(session) || sessionWorkspacePath(session)) return session;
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
            loadMetas: (opts: any) => sessionStore.loadMetas(opts),
            toStubs: (metas: any, normalize: any) => sessionStore.toStubs(metas, normalize),
            rewriteSession: (session: any) => sessionStore.rewriteSession(session),
            flush: () => sessionStore.flush(),
            whenIdle: (id: any) => sessionStore.whenIdle(id),
            persistSession: (session: any) => sessionStore.persistSession(session),
            invalidateMessage: (session: any, message: any) => sessionStore.invalidateMessage(session, message),
        },
        registry: {
            list: () => sessionList(),
            replaceAll: (next: any) => { sessionRegistry.replaceAll(next); },
        },
        kv: {
            get: (key: any) => kvGet(key),
            getJson: (key: any, fallback: any) => kvGetJson(key, fallback),
            set: (key: any, text: any) => kvSet(key, text),
            setJson: (key: any, value: any) => kvSetJson(key, value),
            remove: (key: any) => kvRemove(key),
        },
        sessions: {
            activeId: () => activeSessionId(),
            byId: (id: any) => sessionById(id),
            current: () => currentSession(),
            isOpen: () => isOpen(),
        },
        guard: {
            // 读盘前置闸：生成 / 压缩 / 原地编辑期间不发起整份重读
            blockReload: () => anyStreaming() || !!compactRun() || !!pendingEdit,
            // 整份替换硬闸：起轮中的会话流还没注册，替换会让这一轮写进被淘汰的对象
            blockReplace: () => anyStreaming() || !!compactRun() || !!compactPreparationSessionId(),
            isStartingTurn: (id: any) => startingTurns.has(id),
        },
        host: {
            makeSession: () => makeSessionWithRoot(),
            // 选择兜底与旧意图作废都走第二批的提交口（唯一发布点仍是 setActiveSessionId）
            commitSelection: (id: any) => commitSessionSelection(id),
            // 启动数据就绪后的宿主动作次序（原 bootstrapSessionStorage 尾部，顺序不许换）：
            // 磁盘 → 空会话去重 → 工作区对齐 → 画 UI → 启动补水 → 编排投影重放
            // legacy → 只对齐 + 画；失败回退 → 只画（加载态必须退出，不猜工作区）
            onBootLoaded: (outcome: any) => {
                if (outcome.source === 'disk') {
                    sessionVirgin.dedupe();
                    adoptWorkspaceSession();
                    refreshSessionUI();
                    hydrateStartupSessions();
                    if (orchestration && typeof orchestration.refreshProjections === 'function') {
                        setTimeout(() => { try { orchestration.refreshProjections(); } catch {} }, 0);
                    }
                } else if (outcome.source === 'legacy') {
                    adoptWorkspaceSession();
                    refreshSessionUI();
                } else {
                    refreshSessionUI();
                }
            },
            // 重读结果已同步提交：只剩视图收尾（未读、列表、会话级 chrome、淘汰）
            onReloadApplied: (result: any) => applyLoadedSessions(result),
        },
        ui: {
            flash: (text: any, isError: any) => flash(text, isError),
            failure: (title: any, detail: any, opts: any) => notifyFailure(title, detail, opts),
            showNote: (text: any, isError: any) => showNote(text, isError),
        },
        config: {save: () => cfgWriter.save()},
    });

    // 上一次真正画进面板的会话 id 随渲染器走（chat/ai-transcript-view.ts）：
    // 配置从磁盘读回后用它判断「视图是不是还留在旧会话上」。


    // 本窗口的当前会话 id：按**窗口绑定**工作区各记一条（config.activeSessionByWorkspace），单值 activeSessionId
    // 只在启动恢复窗口兜底。不要直接动 config.activeSessionId——多窗口会互相把对方的视图切走。key 只认绑定工作区；
    // 运行期无条目时粘滞 lastActiveId、不回退全局值（全局是别的窗口最后写入的指向）。两条都是跳会话的根因。
    function activeSessionId() {
        const ownKey = activeSessionKey(getWorkspaceContext());
        const keyed = activeSessionIdFor(config, ownKey, {noGlobalFallback: true});
        if (keyed) {
            lastActiveId = keyed;
            return keyed;
        }
        if (!isSessionListLoaded()) {
            // 启动恢复窗口：老配置只有全局值，按既有恢复语义回退，并把它当作粘滞初值。
            const fallback = activeSessionIdFor(config, ownKey);
            lastActiveId = fallback;
            return fallback;
        }
        return lastActiveId;
    }

    function setActiveSessionId(id: any, origin?: any) {
        const prev = activeSessionId();
        rememberActiveSession(config, activeSessionKey(getWorkspaceContext()), id);
        lastActiveId = aiTextOf(id);
        // 选择变化的**唯一发布点**：A→B 时支线标签页与多工作区视图各收到一次。导航收尾的二次广播已删除。
        if (id !== prev) {
            // 会话改指（列表点击 / 新建 / 桥接 / 工作区对齐 / 删除兜底）都经这里：
            // 预测预览与在途请求必须立即失效，不能把 A 会话的建议贴到 B 的输入框。
            // （typeof 守卫：会话切换的纯函数被测试单独 eval，那里没有这个闭包变量。）
            if (typeof nextSuggestion !== 'undefined' && nextSuggestion) nextSuggestion.invalidate('switch-session');
            notifySessionSwitchListeners(id);
            // 这些来源有自己的专项记录（op switch / create / branch）；其余**静默改指**路径（工作区对齐 / 重读兜底 / 空会话去重 / 删除兜底 / 模式恢复）此前不进操作记录，
            // 「视图被偷走」类故障无法归因，在这里补上。
            const hasOwnLog = origin === 'switch-session' || origin === 'new-session' || origin === 'fork';
            if (!hasOwnLog) {
                logActivity('ai.session', id, {op: 'adopt', from: prev || ''}, {actor: 'system', source: 'system'});
            }
        } else if (id) {
            // 同 id 重开不发布选择变化；视图仍可能需要重算，走已有显式刷新动作（不是订阅通知）
            notifySideChatHosts(id);
        }
        // 切回某个会话：这条会话若已有建议就显示出来（记录常驻，显示只看当前会话 / 输入区）。
        if (typeof nextSuggestion !== 'undefined' && nextSuggestion) nextSuggestion.sync();
    }

    // 支线标签页的会话切换通知（在位/失联重算）。所有改指入口都经 setActiveSessionId，
    // 这里统一分发，别在别处再手写一份。
    function notifySessionSwitchListeners(id: any) {
        for (const cb of sessionSwitchListeners) {
            try { cb(id); } catch {} // 监听器异常不能影响切换主流程
        }
    }

    // 当前会话是否属于本窗口的工作区。activeSessionId 存在全局 ai-config.json（多窗口共享），新窗口打开另一个工作区时
    // 会沿用上一个工作区那个会话——面板直接恢复成别人的对话，之后还会经 syncWorkspaceToSession 把工作区切回去。
    // 判定是纯函数（ai-session-scope.js），这里只做副作用：绑定工作区 / 切换到本工作区的会话 / 新建空会话。
    // 调用点：会话读完盘、面板 init、工作区变化（main.js 的 openFolderWorkspace 会调 refreshSessionList）三处，
    // 漏一处就会有一种启动顺序串台。
    function adoptWorkspaceSession() {
        if (sessionsPending()) return false;
        // 多工作区：窗口不绑定工作区，压根没有「把会话收养进本窗口工作区」这件事。这个早退必须写在 ownKey 之前——
        // 下面那句 `if (!ownKey) return false` 拦不住：windowWorkspacePath() 在没有窗口工作区时会退化成「活动文件所在目录」，
        // 于是随手打开一个文件就可能把当前会话绑到那个仓库，或者把面板静默切走/新建。
        if (isMultiWorkspace()) return false;
        const ownKey = aiWorkspaceKey(windowWorkspacePath());
        if (!ownKey) return false;
        const current = currentSession();
        // 临时 / 无工作区会话不绑工作区（decision 会判成 bind 并写入 workspace，把会话收养进工作区）
        if (isUnboundSession(current)) return false;
        const busy = !!(current && isSessionBusy(current.id));
        const decision = decideSessionForWorkspace(
            current, ownKey, getVisibleSessions(),
            (session: any) => aiWorkspaceKey(sessionWorkspacePath(session)),
            {busy},
        );
        if (decision.action === 'bind') {
            current.workspace = windowWorkspacePath();
            // 把这条会话记到本工作区名下：老配置只有一个全局 activeSessionId， 谁先打开谁「收养」它，之后各工作区各记各的，不再互相改写。
            setActiveSessionId(current.id);
            cfgWriter.save();
            return false;
        }
        if (decision.action !== 'switch' && decision.action !== 'create') return false;
        const next = decision.session || makeSessionWithRoot();
        if (!decision.session) sessionRegistry.add(next);
        // 工作区对齐改指：commitSessionSelection 统一作废按旧工作区算的在飞意图
        commitSessionSelection(next.id);
        cfgWriter.save();
        return true;
    }

    // 当前查看会话的 chrome 统一刷新：消息区 / 输入区 / 发送停止 / 提醒徽标 / 计时胶囊 / 隔离芯片 / 提示词估算
    // 全是「跟着当前会话走」的显示状态。凡是当前会话可能变化的路径一律走这里，不许各自手写清单——漏一项就
    // 残留上一个会话的显示（隔离芯片残留即此因：newSession 不走 switchSession，芯片漏刷一行）。
    // renderSessionList 不在这里（面板关闭也要刷，见 refreshSessionUI）；timerMod / worktreeMod / scheduleMod 构造在后，调用都发生在构造完成以后。
    function syncActiveSessionUI(keepScroll?: any) {
        const session = currentSession();
        syncStreamView();
        renderMessages(keepScroll === true);
        updateComposerState();
        // 目标会话自己的流决定「发送 / 停止」与占位文案，其他会话在跑不干扰
        setStreamingUI();
        // 写入徽标与任务提醒徽标随目标会话刷新（后台会话的写入不在这里闪）
        syncRemindersUI(session);
        // 计时胶囊按目标会话重新过滤（显示与上限都是会话隔离的）
        timerMod.render();
        // 定时任务胶囊同为「绑定当前会话」口径，切会话必须重算，否则残留上一个会话的任务数
        scheduleMod.syncChip();
        // 隔离 worktree 胶囊随目标会话切换（显示 / 隐藏 / 名称）
        worktreeMod.syncChip(session);
        refreshSystemPromptEstimate(true);
    }

    function refreshSessionUI() {
        renderSessionList();
        if (isOpen()) syncActiveSessionUI(true);
        updateScopeUI();
        updateSendState();
        if (activeSessionId()) syncSessionWatch(activeSessionId());
    }

    function whenSessionsReady() {
        // 共用首次加载 Promise（唯一状态在 ai-session-list-state）；控制器负责 arm 与置位
        return persistence.whenReady();
    }

    // 空会话判定 / 存量去重 / 切走即删归 session/ai-session-virgin.ts（三条规则共享同一「没动过」定义与同一份清理清单）。
    const sessionVirgin = createAISessionVirgin({
        sessions: {
            list: () => sessionList(),
            current: () => currentSession(),
            activeId: () => activeSessionId(),
            setActiveId: (id: any) => setActiveSessionId(id),
        },
        registry: {
            remove: (session: any) => sessionRegistry.remove(session),
            removeWhere: (predicate: any) => sessionRegistry.removeWhere(predicate),
        },
        busy: {
            isBusy: (id: any) => isSessionBusy(id),
            turnStarting: (id: any) => startingTurns.has(id),
            compactPreparing: (id: any) => compactPreparationSessionId() === id,
        },
        drafts: {stash: (session: any) => stashWorkspaceDraft(session), drop: (id: any) => dropComposerDraft(id)},
        // 空会话只需这七项（没有桌面态与子代理），与生命周期模块的十项清理是同一族
        cleanup: {
            approvalRules: (id: any) => commandApprovalRules.delete(id), modelNotes: (id: any) => modelNotes.discard(id),
            prompt: (id: any) => promptSvc.forget(id), queue: (id: any) => clearQueueForSession(id),
            mailbox: (id: any) => noticesMod.dropSession(id), subAgentRecords: (id: any) => dropSubAgentRecordsOf(id),
            composerDraft: (id: any) => dropComposerDraft(id),
        },
        store: {useDisk: () => sessionUseDisk(), remove: (id: any) => sessionStore.removeSession(id), onError: (error: any) => notifySessionStoreError(error)},
        persist: {sessions: () => persistSessions()},
        ui: {renderList: () => renderSessionList()},
        workspace: {pathOf: (session: any) => sessionWorkspacePath(session), keyOf: (path: any) => aiWorkspaceKey(path)},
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
            canStub: (session: any) => sessionStore.canStub(session),
            stubSession: (session: any) => sessionStore.stubSession(session),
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
            current: () => { const viewing = currentSession(); return viewing ? viewing.id : ''; },
            forEachStream: (cb: any) => { for (const id of streams.keys()) cb(id); },
            forEachStartingTurn: (cb: any) => { for (const id of startingTurns) cb(id); },
            forEachCompacting: (cb: any) => {
                const preparing = compactPreparationSessionId();
                if (preparing) cb(preparing);
                for (const id of compactPreparationAborts().keys()) cb(id);
            },
            forEachReloading: (cb: any) => forEachSessionReloading(cb),
            forEachSideChat: (cb: any) => { for (const id of sideChatHosts.keys()) cb(id); },
            forEachApproval: (cb: any) => { for (const entry of pendingRegistry.values()) cb(entry); },
            forEachPendingRequest: (cb: any) => pendingRequests.forEachSessionOf(cb),
            forEachPendingAsk: (cb: any) => askFacade.forEachPendingSession(cb),
            bgJobSessionIds: () => subagentsMod.bgJobSessionIds(),
            runningSubAgentCount: (id: any) => subagentsMod.runningBackgroundCountOf(id),
        },
        ui: {
            renderList: () => renderSessionList(),
            renderMessages: (keepScroll: any) => renderMessages(keepScroll),
            updateComposer: () => updateComposerState(),
            stickBottom: (value: any) => setStickBottom(value),
            refreshPromptEstimate: (force: any) => refreshSystemPromptEstimate(force),
        },
        notify: {
            flash: (message: any, isError: any) => flash(message, isError),
            failure: (title: any, detail: any, opts: any) => notifyFailure(title, detail, opts),
        },
        dedupeVirgins: () => sessionVirgin.dedupe(),
        notifySideChats: (sessionId: any) => notifySideChatHosts(sessionId),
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
        return sessionList().find((s: any) => s.id === activeSessionId()) || sessionList()[0] || null;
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
    // 也不交接半成品（详见 multi-instance-sync.md）。2026-12 AP-16a：实现搬进 session/ai-session-lease.ts，
    // 连同它自持的两块状态（leaseWarned / leaseReleaseStates）一起交出——这两个容器没有第二个读者。
    // leaseOwnerLabel 例外留在宿主：它用的是 windowWorkspacePath（窗口级语义），为搬家而扩大 root-scope 守卫的白名单不值得。
    const leaseMod = createSessionLease({
        backend: backend,
        sessions: {
            store: sessionStore,
            byId: (...args: Parameters<typeof sessionById>) => sessionById(...args),
            flushNotices: (...args: Parameters<typeof flushAgentNotices>) => flushAgentNotices(...args),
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
    const sessionWatch = createAISessionWatch({backend: backend, useDisk: () => sessionUseDisk()});
    const sessionReload = createAISessionReload({
        backend: backend,
        useDisk: () => sessionUseDisk(),
        sessions: {
            byId: (id: any) => sessionById(id),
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
        isBusy: (id: any) => isSessionBusy(id),
        ui: {
            flash: (msg: any, isError: any) => flash(msg, isError),
            renderList: () => renderSessionList(),
            renderMessages: (keepScroll: any) => renderMessages(keepScroll),
            updateComposer: () => updateComposerState(),
            updateContextCount: () => updateContextCount(),
            showNote: (text: any) => showNote(text),
            tidyToast: (id: any, result: any) => onTidyToast(id, result),
        },
        flushNotices: (id: any) => flushAgentNotices(id),
        dropSidecarPages: (id: any) => archivePages.drop(id),
        ensureLoaded: (s: any) => ensureSessionLoaded(s),
    });
    function syncSessionWatch(sessionId: any) {
        sessionWatch.sync(sessionId);
    }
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

    // 组装请求配置：连接字段取账号；模型字段取条目。激活账号用 activeModelId，其他账号（如分类器引用）用其 lastModelId 记住的条目。
    // session 可选：传入时注入 OpenCode 稳定会话头（x-opencode-session），缺省用当前会话。
    function configForProfile(profile: any, entry: any, session?: any) {
        let cfg: any;
        const idleSec = config.idleTimeoutSec;
        if (!profile) cfg = configForModel(null, null, idleSec);
        else if (entry) cfg = configForModel(profile, entry, idleSec);
        else {
            const isActive = profile.id === (activeProfile() && activeProfile().id);
            cfg = configForModel(profile, fallbackEntryOf(config, profile, isActive), idleSec);
        }
        const targetSession = session || currentSession();
        cfg = withOpencodeSessionHeader(cfg, targetSession);
        // 插件 provider 的每轮动态补丁（请求头 / 请求体）在这里统一合并；
        // 普通账号原样返回，prepare 抛异常时插件模块内部降级忽略。
        return mergePluginAIRequest(cfg, {
            accountId: profile ? profile.id : '',
            sessionId: activeSessionId() || '',
        });
    }

    // 子代理请求配置：设置里指定了专用模型（设置 → AI 助手 → 子代理 · 子代理模型）且它仍然存在时用那个模型（连同该账号的
    // 连接信息与条目参数），否则跟随派出方 profile/entry。冷唤醒重放走同一条口径，保证「同一次派单前后用同一个模型」。
    // 第三参 target 是派单点已经解析好的模型档（null = 跟随派出方）：给了就地用，避免「pin 进子代理会话的模型」
    // 与「请求配置」各读一次 config.subAgentModel 而在两次读取之间改了设置时出现会话窗口与真实请求模型不一致。
    // 省略第三参（冷唤醒 / 兜底路径）才现场解析设置。
    function subAgentConfigFor(profile: any, entry: any, target?: any) {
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

    // 辅助任务模型（设置 → AI → 辅助任务模型）：自动标题、上下文摘要等后台小任务用它。
    // null = 未设置或引用已失效（账号 / 条目被删），调用方回退到会话自己的模型。
    // 后续的「预测下一句」等辅助请求也走这一个入口，别各自解析配置。
    function helperModelTarget() {
        return resolveModelRefTarget(config.helperModel, config.profiles, config.profileGroups);
    }

    // 自选模型候选清单（设置里的白名单）：spawn_agent 的 def 与孙代理共用同一份。
    function subAgentModelChoices() {
        return subAgentModelChoicesFrom(config.subAgentModelChoices, config.profiles);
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
                + choices.map((item: any) => item.label).join(' / ')
                + '；也可以省略 model 用默认');
        }
        const target = resolveModelRefTarget(choice.ref, config.profiles, config.profileGroups);
        if (!target) throw new Error('model="' + wanted + '" 对应的模型配置已被删除，请让用户重选');
        return target;
    }



    // 自动标题的行为全在 session/ai-auto-title.ts（三个容器自持）。这里只接依赖：
    // 落标题后的落盘 / 重画 / 日志走宿主出口，模型配置优先取「辅助任务模型」，未设 / 失效时取会话自己的那份。
    const autoTitle = createAIAutoTitle({
        ui: aiUiPort,
        getConfig: () => config,
        // 后端 AISendChat 是 5 参绑定（…, tools, retryMax），Wails 调用按实参个数精确匹配：
        // 直接透传后端函数会让标题流拿到 "AISendChat expects 5 arguments, got 3" 而全部失败（实测事故）。
        // 标题流不需要工具也不重试，所以在这里补成 5 参；缺通道时传 undefined（模块按「没有后端」跳过）。
        sendChat: backend.AISendChat
            ? (id: any, cfg: any, messages: any) => backend.AISendChat(id, cfg, messages, [], 0)
            : undefined,
        sessionById: (id: any) => sessionById(id),
        sessionModelRef: (session: any) => sessionModelRef(session),
        configForProfile: (account: any, entry: any) => configForProfile(account, entry),
        helperModelRef: () => helperModelTarget(),
        persistSessions: () => persistSessions(),
        queueLogSave: (session: any) => queueLogSave(session),
    });
    const maybeAutoTitle = (session: any) => autoTitle.maybeAutoTitle(session);

    // ---------- 面板基础渲染 ----------

    function isOpen() {
        return !panel.classList.contains('hidden');
    }

    function ensureOpen() {
        if (!isOpen()) open(true);
    }

    // ---------- 会话视图宿主 ----------
    // 会话内容视图可以同时被多个宿主渲染（面板 / 支线标签页）：渲染是否落到 DOM 的判定收敛到 hasHost()，
    // 不要假设「面板当前查看的会话是唯一渲染目标」（旧守卫会让面板显示母会话时吞掉支线的流式块）。
    // 面板当前会话永远是第一宿主、查询时现算不进表；支线标签页挂载时登记、卸载时注销（bridge/bridge-sidechat-view.js）。
    const sideChatHosts = new Map(); // sessionId -> Set<host>
    function registerSideChatHost(sessionId: any, host: any) {
        if (!sessionId || !host || !host.body) return;
        let set = sideChatHosts.get(sessionId);
        if (!set) {
            set = new Set();
            sideChatHosts.set(sessionId, set);
        }
        set.add(host);
    }
    function unregisterSideChatHost(sessionId: any, host: any) {
        const set = sessionId ? sideChatHosts.get(sessionId) : null;
        if (!set) return;
        set.delete(host);
        if (!set.size) sideChatHosts.delete(sessionId);
    }
    // 该会话的宿主对象列表（面板在前）：倒计时这类「整个宿主范围找节点」的更新逐宿主落。
    // 面板伪宿主带 isPanel 标记（root=panel 整域查，body=消息区）；标签页宿主带 refresh 回调。
    function sideChatHostsOf(sessionId: any) {
        const list = [];
        if (isOpen()) {
            const viewed = currentSession();
            if (viewed && viewed.id === sessionId) list.push({isPanel: true, root: panel, body: el.messages});
        }
        const set = sessionId ? sideChatHosts.get(sessionId) : null;
        if (set) for (const host of set) list.push(host);
        return list;
    }
    // 增量更新（工具卡挂载 / 原位刷新）的落点：面板正在看就落面板，否则落第一个支线标签页
    function hostContainer(sessionId: any) {
        const hosts = sideChatHostsOf(sessionId);
        return hosts.length ? hosts[0].body : null;
    }
    // 支线标签页宿主的贴底跟随：距底 80px 内算「在看尾部」，增量内容落进来就跟到底；
    // 上翻阅读时保持原位（与宿主全量渲染的 nearBottom 判定同口径）
    function stickHostScroll(host: any) {
        const gap = host.scrollHeight - host.scrollTop - host.clientHeight;
        if (gap <= 80) host.scrollTop = host.scrollHeight;
    }
    function hasHost(sessionId: any) {
        return sideChatHostsOf(sessionId).length > 0;
    }
    // 会话数据在宿主外被改动（清空 / 回退确认 / 压缩收尾）时通知各支线标签页重绘
    function notifySideChatHosts(sessionId: any) {
        const set = sessionId ? sideChatHosts.get(sessionId) : null;
        if (!set) return;
        for (const host of set) {
            try {
                if (typeof host.refresh === 'function') host.refresh();
            } catch {} // 宿主已卸载等尽力而为通知，失败不阻塞主流程
        }
    }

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
        sessionById: (id: any) => sessionById(id),
        streamOf: (id: any) => streamOf(id),
        sessionsPending: () => sessionsPending(),
        anyStreaming: () => anyStreaming(),
        isOpen: () => isOpen(),
        positionOverlays,
        pending: {
            approvals: () => pendingRegistry.table(),
            hasAsk: (id: any) => askFacade.hasPending(id),
            envCreations: () => pendingRequests.envCreationTable(),
        },
        files: {
            openPath,
            openVirtualDoc,
            getScopeRoot,
            // 会话根（批次 B）：汇总卡「撤销」的 Git 状态查询与回滚都按会话根算
            scopeRootOf: (session: any) => sessionScopeRoot(session),
            backend,
            rollbackGitPaths: (...args: Parameters<typeof opts.rollbackGitPaths>) => opts.rollbackGitPaths(...args),
            openLink: (href: any) => {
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
            emptyState: (kind: any) => emptyState(kind),
            profileOf: (session: any) => profileOf(session),
            // B14：窗口状态 / 分页 / 轮次块已是工厂内部实现，不再经端口
            groupTurns: (session: any, start: any) => groupTurns(session, start),
            appendInterruptedTurnNotice: (host: any, session: any) => appendInterruptedTurnNotice(host, session),
            paintRetryNote: (bar: any, note: any) => paintRetryNote(bar, note),
            paintQueueNote: (bar: any, note: any) => paintQueueNote(bar, note),
            renderMessage: (...args: Parameters<typeof renderMessage>) => renderMessage(...args),
            // B14：过程区思考块与改动汇总块已在工厂内（思考链随本批迁入、汇总块本就是本域模块）
            personaText: (text: any) => personaText(text),
            // 思考体渲染的三个内容增强出口（渲染器由 opts 注入，后两个是后置 const）
            renderMarkdown: (text: any, options: any) => renderMarkdown(text, options),
            enhanceAICodeBlocks: (...args: Parameters<typeof enhanceAICodeBlocks>) => enhanceAICodeBlocks(...args),
            resolveAIImages: (root: any) => imageViews.resolve(root),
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
                // lastBuildAnchor 是宿主 let：活引用 getter，不拍快照
                getBuildAnchor: () => lastBuildAnchor,
                syncCtxCompactButton: () => syncCtxCompactButton(),
                showNote: (text: any, isError: any) => showNote(text, isError),
                rememberPrompt: (id: any, bundle: any) => promptSvc.remember(id, bundle),
            },
        },
        scroll: {
            stickBottomOn: () => stickBottomOn(),
            setStickBottom: (value: any) => setStickBottom(value),
            scrollToBottom: (smooth: any) => scrollToBottom(smooth),
            tickRetryNote: (bar: any) => tickRetryNote(bar),
            setScrollLastTop: (top: any) => scrollLayout.setLastTop(top),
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
            touchHydrated: (id: any) => touchHydrated(id),
            isSessionBusy: (sessionId: any) => isSessionBusy(sessionId),
            persistSessions: () => persistSessions(),
            sidecarStateOf: (sessionId: any) => archivePages.stateOf(sessionId),
            ensureArchivedSidecar: (session: any) => { void archivePages.ensure(session); },
            fillArchivedSidecar: (session: any) => { void archivePages.fillAll(session); },
            openCompactSummary: (session: any) => { openCompactSummaryDoc(openVirtualDoc, session); },
            // B14：消息懒加载窗口表（宿主 Map，引用传入）与「正在补更早消息」的重入闸
            renderWindows,
            loadingEarlier: {get: () => loadingEarlier, set: (value: any) => { loadingEarlier = value; }},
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
            beginInlineEdit: (wrap: any, session: any, index: any) => beginInlineEdit(wrap, session, index),
            regenerateLast: (sessionOverride: any) => regenerateLast(sessionOverride),
            retryLast: (sessionOverride: any) => retryLast(sessionOverride),
            rewindToMessage: (session: any, index: any) => rewindToMessage(session, index),
            branchSessionAt: (session: any, index: any) => lifecycle.branchSessionAt(session, index),
            openSideChat: (opts: any) => openSideChat(opts),
            bringBackToParent: (session: any, content: any) => bringBackToParent(session, content),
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
            // 空会话作用域行的三个入口（引擎在 chat-factory 内装配）：工作区菜单复用会话列表域，分支弹层由宿主注入（按会话根）。
            workspaceMenu,
            showWorkspaceMenu: (group: any, x: any, y: any) => sessionListMod.showWorkspaceMenu(group, x, y),
            openBranchMenu: typeof opts.openBranchMenu === 'function' ? opts.openBranchMenu : null,
            copyText: (...args: Parameters<typeof copyText>) => copyText(...args),
            addMessageQuote: (...args: Parameters<typeof addMessageQuote>) => addMessageQuote(...args),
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
            hasHost: (sessionId: any) => hasHost(sessionId),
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

    const renderTodos = () => todosMod.renderTodos();

    // 变更记录 UI（阶段 3 拆出：ai-changes-ui.js）
    const updateChangesUI = () => changesMod.updateChangesUI();
    const showChangesPopover = () => changesMod.showChangesPopover();
    const hideChangesPopover = () => changesMod.hideChangesPopover();
    const changesSnapshot = (session: any) => changesMod.changesSnapshot(session);
    const appendChangesSummary = (session: any, mark: any) => changesMod.appendChangesSummary(session, mark);
    const renderChangesSummaryCard = (message: any, session: any) => changesMod.renderChangesSummaryCard(message, session);
    const changesSummaryBlock = (message: any, session: any) => changesMod.changesSummaryBlock(message, session);

    // session 域装配（会话列表 / 前台切换 / 回退 / 输入框草稿 / 历史查询）在 compose/session-factory.ts（B3）：五段 deps 字面量
    // 原本在这里逐键写死（197 行 / 88 个键），现在只付一次端口成本。端口里除 el / ui 端口对象 / 几个 Map 之外全是**惰性箭头**
    // ——多数依赖指向「本工厂之后才构造」的别名，提前求值会撞 TDZ（sideChatTabOutlet / chipsPopKind / pendingSwitchId 三个宿主状态同理，走 getter）。
    const sessionDomain = createSessionDomain({
        el,
        els: {list: sessionListEl, filterBtn: sessionFilterBtn, filterRow: sessionFilterRow, filterInput: sessionFilterInput},
        ui: aiUiPort,
        sessions: {current: () => currentSession(), byId: (id: any) => sessionById(id), activeId: () => activeSessionId(), hasLiveBgJob: (...args: Parameters<typeof sessionHasLiveBgJob>) => sessionHasLiveBgJob(...args), list: () => sessionList(), armReady: (p: any) => armSessionListReady(p)},
        workspace: {
            pathOf: (session: any) => sessionWorkspacePath(session),
            windowPath: () => windowWorkspacePath(),
            useDisk: () => sessionUseDisk(),
            viewRoot: () => viewRoot(),
            syncTo: (session: any) => syncWorkspaceToSession(session),
            adopt: () => adoptWorkspaceSession(),
            backing: (...args: Parameters<typeof sessionBackingWorkspace>) => sessionBackingWorkspace(...args),
        },
        view: {
            isOpen: () => isOpen(),
            ensureOpen: () => ensureOpen(),
            chipKind: () => chipsPopKind,
            group: () => groupBridge,
            syncActiveUi: (...args: Parameters<typeof syncActiveSessionUI>) => syncActiveSessionUI(...args),
            refreshUi: () => refreshSessionUI(),
            hideChipsPop: (...args: Parameters<typeof hideChipsPop>) => hideChipsPop(...args),
            setStickBottom: (value: any) => { setStickBottom(value); },
        },
        lifecycle: {
            ensureLoaded: (session: any) => ensureSessionLoaded(session),
            touch: (id: any) => touchHydrated(id),
            evict: () => scheduleEvict(),
            setActive: (id: any, reason: any) => commitSessionSelection(id, reason, true), // 导航提交已核验意图
            syncWatch: (id: any) => syncSessionWatch(id),
            syncModel: (session: any) => syncActiveFromSession(session),
            discardVirgin: (session: any) => sessionVirgin.discardIfVirgin(session),
        },
        runtime: {
            streams,
            renderWindows,
            stopGeneration: (...args: Parameters<typeof stopGeneration>) => stopGeneration(...args),
            cancelStartingTurn: (...args: Parameters<typeof cancelStartingTurn>) => cancelStartingTurn(...args),
            compactOf: (sessionId: any) => compactOf(sessionId),
            syncView: () => syncStreamView(), onTurnState: (running: any, sid: any, isCurrent: any) => onTurnStateChange && onTurnStateChange(running, sid, isCurrent), clearUnread: (sess: any) => clearSessionUnread(sess),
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
            switchId: {get: () => pendingSwitchId, set: (sid: any) => { pendingSwitchId = sid; }},
            edit: {set: (edit: any) => { pendingEdit = edit; }},
        },
        queue: {message: (sid: any) => flushMessageQueue(sid), clear: (sid: any) => clearQueueForSession(sid)},
        notify: {
            badge: (...args: Parameters<typeof onSessionBadgeChange>) => onSessionBadgeChange(...args),
            sideChatHosts: (sid: any) => notifySideChatHosts(sid),
        },
        // 访问表 / 保护集合 / 刷新定时器归 hydration 控制器；旧存储端口（fallback / failedAt / storageFailed）归持久化控制器。
        persist: {sessions: () => persistSessions(), config: () => cfgWriter.save(), queueLogSave: (session: any) => queueLogSave(session)},
        isBusy: (sessionId: any, opts: any) => isSessionBusy(sessionId, opts),
        backend,
        schedule: () => scheduleMod,
        sidechat: {mod: () => sidechatMod, outlet: () => sideChatTabOutlet},
        notices: () => noticesMod,
    });
    // 解构名与搬迁前一致（下游几十处引用）：sessionListMod / sessionHistoryMod / sessionRewind / composerDrafts / sessionNav。
    const {sessionList: sessionListMod, sessionHistory: sessionHistoryMod, sessionRewind} = sessionDomain;
    const {composerDrafts, sessionNavigation: sessionNav} = sessionDomain;
    const {defaultModelEntry, defaultProfile} = sessionDomain;
    const {pushArchivedMessages, notifyTurnState, attachStream, detachStream, flashTurnStartFailure} = sessionDomain;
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
            {label: '新建临时会话', icon: 'clock', action: () => { ensureOpen(); newTempSession(); }},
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

    // AI 设置页 / 管理对话框 / 定时任务 / 计时器 / 模型选择器这组装配在 compose/settings-factory.ts；端口除 el / hostUi /
    // 稳定对象外全是惰性箭头或宿主提升函数——可变 let（config / chipsPopKind / lastBuildAnchor / floatCollapsed）走 getter。
    const settingsDomain = createSettingsDomain({
        hostUi: aiUiPort,
        el, panel, settings, opt, modelCatalog, backend, flash, askConfirm, openSettings,
        getConfig: () => config,
        dialogs: {open: openAIDialog, close: closeAIDialog, node: dialogNode, button: dialogButton},
        sessions: {
            isOpen, currentSession, persistSessions, switchSession, newSession,
            writeScope: (session: any, scope: any) => permissionState.setScope(session, scope),
            createSessionData, makeSessionWithRoot, compactOf, streamOf, sendAppMessage,
            open, sessionActivity,
            sessionTitleById: (...args: Parameters<typeof sessionTitleById>) => sessionTitleById(...args),
            setSessions: (value: any) => { replaceSessionList(value); },
            getSessions: () => sessionList(),
            ensureArchivedSidecar,
        },
        ui: {
            queueLogSave, emptyState, enhanceSelect,
            setMode, showNameDialog, setAIChatFont, applyPanelSettings, positionOverlays,
            showNote, setFloatCollapsed,
            getFloatCollapsed: () => !!(floatWindow && floatCollapsed),
            onUsageQuotaUpdated: () => renderStats(),
        },
        persist: {
            saveSettings, readTextFile, sessionStore, sessionUseDisk,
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
            getPermissionAudit: () => approvalObserve.snapshot(),
        },
        ctx: {
            buildApiMessages, effectiveSystemPrompt, contextWindowOf, toolsTokenEstimate,
            promptById, promptTextOf, injectionStatusText, setCtxGate,
            assembleSystemContext: (...args: Parameters<typeof assembleSystemContext>) => assembleSystemContext(...args),
            workspaceContextPreview: (...args: Parameters<typeof workspaceContextPreview>) => workspaceContextPreview(...args),
            injectionPreview: (...args: Parameters<typeof injectionPreview>) => injectionPreview(...args),
            getBuildAnchor: () => lastBuildAnchor,
        },
        cross: {
            notifyFailure, wakeSessionByTimer, windowWorkspacePath, openSchedulesPage,
            toggleChipsPop: (...args: Parameters<typeof toggleChipsPop>) => toggleChipsPop(...args),
            renderChipsPop: (...args: Parameters<typeof renderChipsPop>) => renderChipsPop(...args),
            hideChipsPop: () => hideChipsPop(),
            chipsPopKind: () => chipsPopKind,
            clearMessageQueue: () => queueMod.clearAll(),
            applyTodosCollapseDefault: () => todosMod.applyDefaultCollapse(),
            localClassifier: () => localClassifierMod,
            deliverAgentNotice: (...args: Parameters<typeof noticesMod.deliverAgentNotice>) => noticesMod.deliverAgentNotice(...args),
            getAttachments: (...args: Parameters<typeof getAttachments>) => getAttachments(...args),
        },
    });
    // 转发别名改由工厂返回（名字逐字保留）；commandApprovalRules 是构造期属性快照，取值时机不变。
    const {
        settingsDialog: settingsMod, schedule: scheduleMod, timer: timerMod,
        modelPicker: pickerMod, manageDialogs: dialogsMod,
        renderApprovedSettings, renderPermissionSettings, renderPreferenceSettings,
        aiAddUnique, commandRulesFor, addProjectRule, setSettingsStatus,
        clampThinkingBudget, refreshSettingsPane, renderPresetSelect,
        refreshPromptSettings, renderModelList, refreshUsageLine, closeModelEditor, bindSettingsPane,
        isPathApproved, addCommandApprovalRule, matchCommandApproval, projectRulesPath,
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
        scope: {
            rootOf: (session: any) => sessionScopeRoot(session),
            current: currentSession,
            currentOf: currentScopeOf,
        },
        session: {
            list: () => sessionList(),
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
        ui: {flash, isRunning: (sessionId: any) => isSessionBusy(sessionId)},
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
        onJobUpdate: (job: any) => {
            const owner = sessionById(job.sessionId);
            if (owner && job.toolMessage) refreshToolWrap(owner, job.toolMessage);
        },
        onJobDone: (job: any) => {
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
        flash,
    });

    // 计时器到点：向启动它的会话注入系统消息并唤醒一轮（与定时任务同一投递通道）。正计时停止通知的抑制表：AI 用 stop_timer
    // 工具停止时，工具结果已带时长文本，广播回来的 ai-timer-stopped 不再重复投系统消息（用户手动停止才投）。
    // 2026-12 AP-15d：Set 连主人一起交给 timer-bundle 的 createCountupStopSuppressor()——工具侧（stop_timer）与事件侧（handleTimerEvent）共享**同一个实例**，不再是闭包里的裸 Set。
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
        ui: {openSettings: (pane: any) => openSettings(pane), assistantName: () => assistantName()},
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
        readPage: (id: any, offset: any, limit: any) => sessionStore.readArchivePage(id, offset, limit),
        pageSize: AI_ARCHIVE_SIDECAR_PAGE,
        canRead: () => !!backend.AISessionReadArchive,
        sessions: {isOpen: () => isOpen(), currentId: () => {
            const session = currentSession();
            return session ? session.id : '';
        }},
        ui: {renderMessages: (keepScroll: any) => renderMessages(keepScroll)},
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
        return transcriptView.renderSideChatInto(root, sessionId, keepScroll);
    }

    // ---------- 支线对话标签页的桥（状态 / 发送 / 停止 / 胶囊 / 会话切换通知） ----------
    // 标签页是「另一个视图」，但会话状态、流、审批登记表都在面板闭包里：桥只做薄转发，不复制任何状态。实现在
    // chat/ai-sidechat-bridge.ts（AP-4b 拆出）；deps 全用惰性箭头（被注入的多数是闭包里靠后的 const：sessionUsageTotals / takeoverMod / 各渲染器）。
    const sideChatBridge = createAISideChatBridge({
        sessionById: (id: any) => sessionById(id),
        currentSession: () => currentSession(),
        streamOf: (id: any) => streamOf(id),
        compactOf: (id: any) => compactOf(id),
        startSessionTurn: (session: any, text: any, options: any) => startSessionTurn(session, text, options),
        stopGeneration: (live: any) => stopGeneration(live),
        bgJobEntries: () => subagentsMod.bgJobEntries(),
        activeSubCount: () => activeSubCount(),
        timerMod: () => timerMod,
        ensureOpen: () => ensureOpen(),
        el: () => el,
        toggleChipsPop: (kind: any, chip: any) => toggleChipsPop(kind, chip),
        switchSession: (id: any, reason: any) => switchSession(id, reason),
        promoteSideChat: (session: any) => promoteSideChat(session),
        takeoverMod: () => takeoverMod,
        handleMessageClick: (e: any, session: any) => handleMessageClick(e, session),
        isSessionBusy: (id: any) => isSessionBusy(id),
        lastUserIndex: (session: any) => lastUserIndex(session),
        attachmentsFromImages: (images: any) => attachmentsFromImages(images),
        attachmentsFromVideos: (videos: any) => attachmentsFromVideos(videos),
        sessionUsageTotals: (session: any) => sessionUsageTotals(session),
        estimateCurrentTokens: (session: any) => estimateCurrentTokens(session),
        // 支线 /compact：生成中登记排队（轮末由同一条收尾消费），否则立即压缩。
        // flashNotify 保留给立即执行路径（发起方不在面板里，提示走全局 toast）。
        startCompact: (options: any) => turnDomain.requestCompactSmart(options, {
            session: options && options.session,
            toggle: false,
        }),
        clearCurrentSession: (session: any) => clearCurrentSession(session),
        contextSummaryText: (session: any) => contextSummaryText(session),
        flash: (message: any, isError: any) => flash(message, isError),
    });

    // 输入区展开编辑桥（真源仍在 composer；桥与宿主表在 compose/composer-expand-factory.ts，本文件只装配）
    const composerExpand = createAIComposerExpandDomain({currentSession: () => currentSession(), readComposerText: () => (el.input ? String(el.input.value || '') : ''), writeComposerText: (text: string) => { if (!el.input) return; el.input.value = text; resizeInput(); updateSendState(); updateContextCount(); }, getAttachments: () => composerMod.getAttachments(), addAttachment: (item: unknown) => composerMod.addAttachment(item), removeAttachmentById: (id: unknown) => composerMod.removeAttachmentById(id), attachmentsFromDataTransfer: (data: unknown) => composerMod.attachmentsFromDataTransfer(data), pickAttachmentFiles: (opts?: {currentImages?: unknown[]}) => composerMod.pickAttachmentFiles(opts), clipboardAttachmentItems: (opts?: {currentImages?: unknown[]}) => composerMod.attachmentItemsFromClipboard(opts), openAttachmentDoc: (item: unknown) => openAttachmentDoc(item), showImagePreview: (item: unknown) => showImagePreview(item as any), openVirtualDoc, openTargets: openTargets ? (targets: any) => openTargets(targets) : undefined, renderAttachmentsInto: (container: HTMLElement, handlers: any) => composerMod.renderAttachmentsInto(container, handlers)});

    // ---------- 中断回合横幅（进程被外部强杀的善后） ----------
    // 重建脚本 / 任务管理器杀进程时，在飞的回合没有收尾路径：meta.turnInFlight 残留，JSONL 停在「工具已执行完 / 用户消息已落盘」。
    // 横幅把这件事告诉用户并给一键续跑，不再是「莫名停止」。横幅本身不落盘（JSONL 历史保持追加式真源），显隐走内存态。
    // 渲染与续跑话术在 chat/ai-interrupt-banner.ts（AP-4a 拆出）；「继续回合」的收口留本文件（忙判定 / 重绘 / 用户可见失败的 flash），横幅点按经 deps 回调进来。
    const interruptBannerMod = createAIInterruptBanner({
        persistSessions: () => persistSessions(),
        resumeInterruptedTurn: (session: any) => resumeInterruptedTurn(session),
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
        for (const id of desktopMod.snapshot().sessions) releaseDesktopControl({id});
        try { sessionWatch.dispose(); } catch {}
        try { hydration.dispose(); } catch {}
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
    }


    // 思考链（aiThinkKey / 贴底 / 滚动绑定 / 思考体）在 chat-factory；这里保留同名函数声明作薄转发——
    // 函数声明的提升语义正是它敢在更早处被引用的原因。
    function renderThinkBody(body: any, message: any, streaming: any) {
        return chatDomain.renderThinkBody(body, message, streaming);
    }

    // 图片局部视图在 chat/ai-image-view.ts：越界图片的放行闸（已批准读根）收在模块内——渲染时机没有轮次
    // 上下文，不弹审批；敏感目录判定只在读取链路做。
    const imageViews = createAIImageView({
        backend,
        resolvePath: (value: any, session: any) => aiResolveScopePath(value, session),
        sessions: {
            current: () => currentSession(),
            byId: (id: any) => sessionById(id),
        },
        readRootCovers: (roots: any, raw: any) => readRootCoversAny(roots, raw),
        readRootsOf: (session: any) => readRootsOf(session),
        approvedReadRoots: () => config.approvedReadRoots,
        openMarkdownImage: (img: any) => openMarkdownImage(img),
        showPreview: (image: any) => showImagePreview(image),
    });

    // ---------- 文件引用链接 ----------
    // 执行体在 tools/ai-file-ref-enhance.ts（AP-17g 拆出）：形状判定 → 取根解析 →
    // stat 校验（结果按路径缓存，上限 512）→ 交给 ai-file-refs 上 chip。宿主只注入四个读入口。
    const fileRefEnhanceMod = createAIFileRefEnhance({
        getWorkspaceContext: () => getWorkspaceContext(),
        aiResolveScopePath: (path: any, session: any) => aiResolveScopePath(path, session),
        currentSession: () => currentSession(),
        backend: () => backend,
    });
    const enhanceAIFileRefs = (...args: Parameters<typeof fileRefEnhanceMod.enhanceAIFileRefs>) => fileRefEnhanceMod.enhanceAIFileRefs(...args);



    // 看板娘文案池与轮换索引见 ai-mascot-phrases.ts（纯逻辑 + 单测护栏），此处只做接线。

    // 当前流的工作阶段：等待审批/回答 > 工具执行 > 思考 > 作答 > 往返等待。流式状态条的 ticker 与阶段文案
    // （AP-17f 拆到 chat/ai-stream-ticker.ts）：ticker 句柄随模块走，宿主只留两个薄转发（渲染时启动、轮结束时收掉）。
    const ensureProcessTicker = (...args: Parameters<typeof streamTickerMod.ensureProcessTicker>) => streamTickerMod.ensureProcessTicker(...args);
    const stopProcessTicker = (...args: Parameters<typeof streamTickerMod.stopProcessTicker>) => streamTickerMod.stopProcessTicker(...args);

    // 图片预览 / 全屏灯箱 / 右键菜单（AP-17e 拆到 chat/ai-image-preview.ts）：
    // 两份内存态（预览菜单单例、各宿主灯箱 WeakMap）随模块走，宿主只注入面板容器与对话框三件。
    const imagePreviewMod = createAIImagePreview({
        panel: () => panel,
        flash: (message: any, isError: any) => flash(message, isError),
        backend: () => backend,
        openAIDialog: (title: any, nodes: any, buttons: any) => openAIDialog(title, nodes, buttons),
        closeAIDialog: () => closeAIDialog(),
        dialogButton: (label: any, className: any, onClick: any) => dialogButton(label, className, onClick),
    });
    const showImagePreview = (...args: Parameters<typeof imagePreviewMod.showImagePreview>) => imagePreviewMod.showImagePreview(...args);
    const openWidgetFullscreen = (...args: Parameters<typeof imagePreviewMod.openWidgetFullscreen>) => imagePreviewMod.openWidgetFullscreen(...args);
    const openMarkdownImage = (...args: Parameters<typeof imagePreviewMod.openMarkdownImage>) => imagePreviewMod.openMarkdownImage(...args);
    const closeHostLightbox = (...args: Parameters<typeof imagePreviewMod.closeHostLightbox>) => imagePreviewMod.closeHostLightbox(...args);

    // 用户消息的三类附件渲染（AP-17c 拆到 chat/ai-message-attachments.ts）：
    // 图片条 / 视频 chip / 文本附件卡，宿主只注入缩略图条与只读预览两个入口。
    const messageAttachMod = createAIMessageAttachments({
        buildImageStrip: (images: any, stripClass: any, imgClass: any) => imageViews.strip(images, stripClass, imgClass),
        openAttachmentDoc: (item: any) => openAttachmentDoc(item),
        showImagePreview: (item: any) => showImagePreview(item),
        openTargets: openTargets ? (targets: any) => openTargets(targets) : undefined,
    });
    const appendUserImages = (...args: Parameters<typeof messageAttachMod.appendUserImages>) => messageAttachMod.appendUserImages(...args);
    const appendUserVideos = (...args: Parameters<typeof messageAttachMod.appendUserVideos>) => messageAttachMod.appendUserVideos(...args);
    const appendUserAttachmentCards = (...args: Parameters<typeof messageAttachMod.appendUserAttachmentCards>) => messageAttachMod.appendUserAttachmentCards(...args);

    // 对话内模型切换记录只留分隔线与文案（info 图标按用户反馈去掉）。消息分发渲染（role/kind 路由、用户气泡、
    // 引用块、超长折叠、分隔线文案）在 chat/ai-message-render.ts，宿主注入渲染器本体。
    const messageRenderMod = createAIMessageRender({
        renderChangesSummaryCard: (message: any, session: any) => renderChangesSummaryCard(message, session),
        renderToolMessage: (wrap: any, message: any, options: any, session: any) => renderToolMessage(wrap, message, options, session),
        updateAssistantElement: (wrap: any, message: any, streaming: any, options: any) => updateAssistantElement(wrap, message, streaming, options),
        renderAppMessage: (wrap: any, message: any, index: any, session: any) => renderAppMessage(wrap, message, index, session),
        appendUserImages: (bubble: any, images: any) => appendUserImages(bubble, images),
        appendUserVideos: (bubble: any, videos: any) => appendUserVideos(bubble, videos),
        appendUserAttachmentCards: (bubble: any, message: any) => appendUserAttachmentCards(bubble, message),
        appendActions: (wrap: any, message: any, index: any, session: any, target: any) => appendActions(wrap, message, index, session, target),
        msgHost: () => msgHost(),
        // 跨会话来源标签的文案用当前助手名（个性化改名后重渲染即跟着变）
        assistantName: () => assistantName(),
        // 直传（可能为 null）：模块里靠 typeof 判定，包成箭头会让「无主窗注入」变成运行时炸
        openVirtualDoc,
        settings,
    });
    const renderMessage = (...args: Parameters<typeof messageRenderMod.renderMessage>) => messageRenderMod.renderMessage(...args);

    // 轮次块（一轮对话的外壳 + 压缩摘要卡）：实现在 chat/ai-transcript-blocks.ts（提交 6）。
    // 放在 renderMessage 之后构造：块渲染要调它，早于本行会撞 TDZ。

    // 应用注入的消息（Git 快捷操作 / 定时任务）：全宽卡片 + 来源标识，不用用户胶囊；指令全文默认收起，点「查看指令」展开。
    // 应用注入消息卡（AP-17a 拆到 chat/ai-app-message-render.ts）：卡片结构 / 收起展开 / 渲染↔原文切换 / Markdown 懒渲染
    // 缓存都在模块里，三份内存态随模块走（宿主不读也不清）。
    const appMessageRenderMod = createAIAppMessageRender({
        appendUserVideos: (container: any, videos: any) => appendUserVideos(container, videos),
        buildImageStrip: (images: any, stripClass: any, imgClass: any) => imageViews.strip(images, stripClass, imgClass),
        renderMarkdown: (text: any) => renderMarkdown(text),
    });
    const renderAppMessage = (...args: Parameters<typeof appMessageRenderMod.renderAppMessage>) => appMessageRenderMod.renderAppMessage(...args);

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


    // ---------- 会话消息导航滑轨（session rail） ---------- 控制器在 session-outline.js：数据快照 / 视口吸附 / 跳转与高亮通知。
    // 结构面板的「会话结构」来源已下线，滑轨是会话导航的唯一呈现，复用同一 controller 的 snapshot / jumpTo；active 变化
    // 经回调同步高亮。下方函数声明保持既有调用点不变。railMod 先声明再赋值——controller 的 onActiveChange 在初始化期就可能触发，惰性引用避免 TDZ。
    let railMod: any = null;
    const outlineMod = createSessionOutlineController({
        el,
        currentSession,
        // 侧车归档也是正文：滑轨把压缩前的原文一并计入定位项（索引接在 live 之后）。
        sidecarStateOf: (id: any) => archivePages.stateOf(id),
        onPanelStateChange,
        renderWindowState,
        renderWindows,
        renderMessages,
        onActiveChange: (index: any) => {
            if (railMod) railMod.syncActive(index);
        },
    });
    if (panel) {
        railMod = createSessionRail({
            panel,
            onJump: (index: any) => outlineMod.jumpTo(index),
        });
    }

    function scheduleOutlineSync() {
        return outlineMod.scheduleSync();
    }

    function notifyStructure() {
        return outlineMod.notify();
    }

    function jumpToSessionMessage(index: any) {
        return outlineMod.jumpTo(index);
    }

    // 滑轨按会话轮次、设置开关和面板宽度决定是否显示。
    // 宿主在设置变更（applyPanelSettings）、形态切换、拖宽、窗口缩放、会话切换时调用。
    function refreshSessionRail() {
        if (!railMod) return;
        railMod.render(outlineMod.snapshot());
        // 宽度取 clientWidth：offsetWidth 含左右 1px 边框，会把阈值提前 2px
        railMod.syncVisibility(settings.aiSessionRail === true, panel ? panel.clientWidth : 0);
    }

    // 滚动与布局几何归 chat/ai-scroll-layout.ts（B48）：贴底滚动 / 槽宽 / 留白补底 / 浮层定位
    // 六个函数 + 两个帧句柄状态（scrollLastTop / underflowResyncRaf）整簇搬走，共用同一套贴底
    // 口径（ai-scroll-runtime）。下面六个是提升转发——chat-factory 端口与十几处调用点按名取用；
    // scrollLastTop 经 lastTop / setLastTop 读写，面板不再持有这份状态。
    const scrollLayout = createAIScrollLayout({
        nodes: () => ({el, panel}),
        overlay: {statsPopKind: () => usageMod.openStatsPopKind(), positionStatsPop},
    });

    function syncScrollbarGutter() {
        scrollLayout.syncScrollbarGutter();
    }

    function scrollToBottom(smooth: any) {
        scrollLayout.scrollToBottom(smooth);
    }

    function messagesBottomGap() {
        return scrollLayout.messagesBottomGap();
    }

    function updateScrollButton() {
        scrollLayout.updateScrollButton();
    }

    function positionOverlays() {
        scrollLayout.positionOverlays();
    }

    function syncMessagesUnderflow() {
        scrollLayout.syncMessagesUnderflow();
    }
    syncMessagesUnderflow();

    // ---------- 上下文估算 ----------

    // 最近一次组装的省量 / 应急收缩标记 / 占用百分比与「留痕冷却」都在 ai/chat/ai-build-metrics.ts（S0-5：它们描述的是同一件事
    // ——这次组装发生了什么）。最近一次 buildApiMessages 产出的「实测 usage 锚点」：最后一条带 usage 的 assistant 在发送数组里的
    // 下标 + 它的用量。上下文占用 = 实测值 + 其后的增量估算（六份参照 harness 同口径），纯字符估算独自用会系统性偏低。
    let lastBuildAnchor: any = null;

    // 上下文估算：settings/contextWindowOf 与 4 个输出状态经 getter/setter 注入。
    const contextEstimate = createAIContextEstimate({
        getSettings: () => settings,
        contextWindowOf,
        setAnchor: (v: any) => { lastBuildAnchor = v; },
        setSavedTokens: setBuildSavedTokens,
        setShrinkPressure: setBuildShrinkPressure,
        setShrinkRatio: setBuildShrinkRatio,
    });

    // 组装 apiMessages 的执行体在 chat/ai-context-estimate.ts；4 个输出状态（anchor/savedTokens/shrinkPressure/
    // shrinkRatio）仍留本闭包，经 setter 写回。
    function buildApiMessages(session: any, endIndex: any, systemText: any) {
        return contextEstimate.buildApiMessages(session, endIndex, systemText);
    }


    function updateContextCount() {
        updateCtxBanner();
        renderStats();
    }

    // 重开面板 / 切会话 / 注入开关变化后，按当前环境重建系统提示词并刷新占用估算。
    // 生成中不重建：本轮请求用的是 stream.systemPrompt，避免覆盖为下一轮的估算。
    function refreshSystemPromptEstimate(force?: any) {
        const session = currentSession();
        if (!session) return Promise.resolve();
        const sessionId = session.id;
        // 本会话正在生成/压缩时跳过：本轮用的是它自己的快照，不会被这次估算覆盖
        if (isSessionBusy(sessionId) || !isOpen()) return Promise.resolve();
        if (!force && Date.now() - promptSvc.cachedAt(sessionId) < 2000) return Promise.resolve();
        // in-flight 也按会话去重：A 的估算在飞不该让 B 直接复用它
        const running = promptSvc.jobOf(sessionId);
        if (running) return running;
        const job = Promise.resolve()
            .then(() => assembleSystemContext(session, getAttachments()))
            .then((bundle: any) => {
                if (isSessionBusy(sessionId)) return;
                promptSvc.remember(sessionId, bundle);
                const viewing = currentSession();
                if (!viewing || viewing.id !== sessionId) return;
                updateContextCount();
            })
            .catch(() => {})
            .then(() => {
                promptSvc.dropJob(sessionId, job);
            });
        promptSvc.setJob(sessionId, job);
        return job;
    }

    // ---------- Composer 统计行 / 上下文弹层 ----------

    function toolsTokenEstimate(session: any) {
        return aiEstimateToolsTokens(toolsForScope(currentScopeOf(session), !!(session && session.planMode), session));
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
            join: (root: any, rel: any) => aiJoinPath(root, rel),
            normalize: (path: any) => aiNormalizePath(path),
        },
        cleanup: {
            blocksOpen: (clearedAt: any, plan: any) => planCleanupMod.blocksOpen(clearedAt, plan),
            clearedAt: (id: any) => planCleanupMod.planClearedAt(id),
        },
        io: {
            ensureDir: backend.AIEnsureDir ? (dir: any) => backend.AIEnsureDir(dir) : null,
            save: (backend.SaveFileAtomic || backend.SaveFile)
                ? (abs: any, body: any) => (backend.SaveFileAtomic || backend.SaveFile)(abs, body, 'lf', false, 'utf-8')
                : null,
            stat: backend.GetFileStat ? (abs: any) => backend.GetFileStat(abs) : null,
        },
        open: {
            file: (abs: any) => openPath(abs),
            virtualDoc: openVirtualDoc ? (name: any, text: any, opts: any) => openVirtualDoc(name, text, opts) : null,
        },
        ui: {flash: (text: any, isError: any) => flash(text, isError), fileChanged: (abs: any) => onFileChanged(abs)},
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

    // 打开/切换到某个会话时对齐应用工作区：会话有工作区就切过去， 老会话没有工作区则绑定到当前工作区（只绑定一次）。
    async function syncWorkspaceToSession(session: any) {
        if (!session) return '';
        // 临时 / 无工作区会话没有工作区归属，也不该被「绑到当前工作区」：切过去就只是换个对话
        if (isUnboundSession(session)) return '';
        // 多工作区模式：**切会话只是换对话，不换窗口工作区**。这里直接返回，既不把当前会话绑到目标工作区，也不调
        // openWorkspaceFolder（那会把树/监听/标题切走，表现为「点一个会话，工作区被清空/换掉」）。视图跟随由 main.js 的
        // followSessionWorkspace 负责（只更新树/监听/面包屑，不写 workspaceFolder）。注意不能改成让 windowWorkspacePath() 返回
        // 会话工作区——它是 activeSessionByWorkspace 的 key，依赖当前会话会形成「会话切换↔key 变化」的循环（栈溢出）。
        if (isMultiWorkspace()) return '';
        const target = sessionWorkspacePath(session);
        if (!target) {
            const current = windowWorkspacePath();
            if (!current) return '';
            session.workspace = current;
            return 'assigned';
        }
        const current = windowWorkspacePath();
        if (current && aiWorkspaceKey(current) === aiWorkspaceKey(target)) return '';
        if (!openWorkspaceFolder) return '';
        try {
            const result = await openWorkspaceFolder(target, session.id);
            if (result === false) return '';
            if (result === 'reused') {
                // 目标工作区已开在别的存活窗口：那个窗口会切到该会话并前置，本窗口不动。
                flash('已在另一个窗口打开该会话');
                return 'window'; // 复用 switchSession 的 'window' 短路：本窗口不落地切换
            }
            if (result === 'window') {
                flash('已在新窗口打开工作区：' + (aiWorkspaceName(target) || target) + '（会话将在该窗口继续）');
                return 'window';
            }
            flash('已切换到工作区：' + (aiWorkspaceName(target) || target));
            return 'switched';
        } catch (e) {
            flash('切换工作区失败：' + errText(e), true);
            return '';
        }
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
        return scopeRootOf(session || currentSession(), {
            windowWorkspace: getWindowWorkspaceForScope(),
            activeFileDir: getActiveFileDirForScope(),
            // harness 窗口标记由 bridge-ui 启动时设置（--harness 窗口不恢复工作区）
            isHarness: !!isMultiWorkspace(),
            backingWorkspaceOf: (s: any) => sessionBackingWorkspace(s),
        });
    }

    // 当前会话的根（供宿主 / 其它域取根，如 main.js 的 watcher 换根）。
    // 面板未初始化时不在这里暴露；调用方按「空 = 回落旧行为」处理。
    function currentSessionScopeRoot() {
        return sessionScopeRoot(currentSession());
    }

    function aiResolveScopePath(value: any, session: any) {
        const root = sessionScopeRoot(session || currentSession()) || '';
        const rel = aiTextOf(value).trim() || '.';
        const absolute = aiIsAbsolutePath(rel);
        if (currentScopeOf(session || currentSession()) === 'full') {
            if (!root && !absolute) throw new Error('完全权限下没有工作区，请提供绝对路径');
            return absolute ? aiNormalizePath(rel) : aiNormalizePath(aiJoinPath(root, rel));
        }
        if (!root) throw new Error('当前没有工作区范围，请先打开文件或文件夹');
        const path = absolute ? aiNormalizePath(rel) : aiNormalizePath(aiJoinPath(root, rel));
        if (!aiPathInside(root, path)) {
            // 读工具（read_file / list_dir）捕获该标记走授权链 resolveReadPathWithApproval；写工具经 resolveWritePath 捕获后继续走既有 diff 审批管线。
            const err: any = new Error('路径超出工作区范围：' + rel);
            err.outOfWorkspace = true;
            err.absPath = path;
            throw err;
        }
        return path;
    }

    // 写工具（write_file / edit_file / code_outline maintain）的路径解析：工作区内直接返回；工作区外捕获越界标记继续走管线
    // ——applyWorkspaceWrite 里非 full 档一律弹 diff 审批卡，auto 档绝不自动应用。写侧不做读侧的「点名直写」：
    // 用户提过路径 ≠ 授权写入。应用数据目录按档位分流：full 放行；read 硬拒；edit/auto 标记 appDataSensitive。
    async function resolveWritePath(inputPath: any, session: any) {
        let abs = '';
        let outOfWorkspace = false;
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
        const verdict = appDataAccessVerdict(currentScopeOf(session), abs, await getAIAppDir(), 'write');
        if (verdict.verdict === 'deny') throw new Error(verdict.reason as any);
        return {path: abs, outOfWorkspace, appDataSensitive: verdict.verdict === 'ask'};
    }

    // 命令 cwd 解析（run_command / background_command 共用）：会话持有隔离区且未显式传 cwd 时默认落在隔离区里——
    // 隔离语义是「主根只读」，相对路径命令不应误改主根（要看主根就显式传 cwd='.'）。子代理同样按自己的隔离区取默认。
    function commandCwdOf(session: any, value: any) {
        const raw = aiTextOf(value).trim();
        const wt = normalizeWorktreeState(session && session.worktree);
        try {
            if (!raw && wt) return aiResolveScopePath(worktreeRelPath(wt.name), session);
            return aiResolveScopePath(raw || '.', session);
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
    async function resolveMemoryDir(sessionOverride: any) {
        const project = aiProjectRoot(sessionOverride || currentSession());
        if (config.memoryMode === 'workspace') {
            if (!project) return {dir: '', mode: 'none', project: ''};
            return {dir: aiNormalizePath(aiJoinPath(project, '.cadt/memory')), mode: 'workspace', project};
        }
        const app = aiNormalizePath(await getAIAppDir());
        if (!app) throw new Error('无法定位应用数据目录');
        return {dir: aiNormalizePath(aiJoinPath(app, 'ai-memory')), mode: 'app', project};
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

    // ---- 外部工具来源（应用页面 → 外部工具；config 真源在 Go 的 external-tools.json）----
    // 工具可见性与执行路由共用这一份缓存：provider 缺 key / MCP 绑定失效都按 off 处理。
    let externalToolsConfig = defaultExternalToolsConfig();
    let externalToolsConfigLoaded = false;
    let externalToolsConfigPending: any = null;

    async function loadExternalToolsConfig(force = false) {
        if (!force && externalToolsConfigLoaded) return externalToolsConfig;
        if (!externalToolsConfigPending) {
            externalToolsConfigPending = (async () => {
                try {
                    if (typeof backend.ToolsConfigGetV2 === 'function') {
                        externalToolsConfig = normalizeExternalToolsConfig(await backend.ToolsConfigGetV2());
                        externalToolsConfigLoaded = true;
                    }
                } catch {
                    // 读取失败保留默认值（搜索/抓取内置、其余关闭），不阻塞面板
                } finally {
                    externalToolsConfigPending = null;
                }
                return externalToolsConfig;
            })();
        }
        return externalToolsConfigPending;
    }

    // 外部能力来源的三个读口经 toolsFunctions（compose/tools-functions-factory.ts）：externalToolsConfig 是 let，
    // 工厂内仍经 getter 读，用户改绑定的开关立刻生效。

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
    const toolDefsMod = createAIToolDefs({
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
        // 目录随会话视频能力裁剪：assembleSystemContext 传入 session，read_video 不可用时同步去掉工具链
        get toolCatalogText() { return (scope: any, planMode: any, session: any) => toolDefsMod.toolCatalogText(scope, planMode, session); },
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
    // 设置页注入预览（上下文注入卡下方）：与真实起轮共用 systemCtxMod 的组装路径，见 ai-system-context.ts
    const workspaceContextPreview = (session: any) => systemCtxMod.workspaceContextPreview(session);
    const injectionPreview = (session: any) => systemCtxMod.injectionPreview(session);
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

    // 审计环与「等用户拍板」提醒归 session/ai-approval-observe.ts（状态由模块持有）。
    // 下面两个是 hoisted 薄转发：端口在更早的字面量里按名取用，改成 const 会撞 TDZ。
    const approvalObserve = createApprovalObserve({
        now: () => Date.now(),
        logActivity,
        actorOfSource: permissionAuditActor,
        renderPermissionSettings,
        setSessionUnread,
        notifyDesktop,
        appForeground: () => appReallyForeground(),
        isOpen,
        currentSession,
        notifyApproveEnabled: () => config.notifyApprove !== false,
        schedule: (fn, ms) => setTimeout(fn, ms),
    });
    function logPermission(...args: Parameters<typeof approvalObserve.log>) {
        return approvalObserve.log(...args);
    }

    // 用户裁定的留痕要带审批卡上下文（端侧 score / 远程复核结论）：否则「拒绝」这条学习信号不可追溯。
    // approvalAuditRule 与审计参数一起在 approval/decide-result.ts。

    // 可选读文件（存在 / 缺失 / 其他错误）归 session/ai-file-probe.ts。
    const fileProbe = createFileProbe({readText: readTextFile, errText});
    const readOptionalText = fileProbe.readOptionalText;

    // 等待用户拍板的统一提醒：实现在 ai-approval-observe.ts（未读 / 通知 / 60 秒催办三条分支）。
    function markWaitingOnUser(...args: Parameters<typeof approvalObserve.waiting>) {
        return approvalObserve.waiting(...args);
    }

    // 审批登记的公共路径（write / read / 动作 / worktree / 编排共用）：实现在
    // approval/pending-registry.ts。后台轮次的未读、桌面通知与 60 秒再提醒也在那边（**不自动放行**）。
    function registerPendingApproval(session: any, toolMessage: any, approval: any, notifyBody: any) {
        return pendingRegistry.hold(session, toolMessage, approval, notifyBody);
    }

    // 隔离工作区动作审批（AI 主动 create / discard）：接管 composer 的审批卡，而不是居中二次确认弹窗。与写/命令审批共用
    // pendingApprovals 通道；**全档必弹**（含完全权限）——创建/丢弃是会话级状态变更 + 磁盘级增删，不随逐写档位静默执行。
    async function requestWorktreeApproval(session: any, toolMessage: any, info: any) {
        // 停止竞态：弹卡前若本工具已被停止（如 discard 前等 GitWorktreeStat 的窗口），
        // 绝不能再注册一张「已死轮次」的 pending 卡——它会永久待审批并顶掉下一轮的审批。
        if (toolHalted(toolMessage)) return {approved: false, cancelled: true};
        const approval = {
            kind: 'worktree',
            state: 'pending',
            action: info && info.action === 'discard' ? 'discard' : 'create',
            name: aiTextOf(info && info.name),
            label: aiTextOf(info && info.label),
            relPath: aiTextOf(info && info.relPath),
            branch: aiTextOf(info && info.branch),
            stat: aiTextOf(info && info.stat),
            carry: !!(info && info.carry),
            slug: aiTextOf(info && info.slug),
            // 必填原因（create / discard）：审批卡首要信息，让用户看到「为什么」而不只是「做什么」
            reason: aiTextOf(info && info.reason),
        };
        const summary = approval.action === 'discard'
            ? 'AI 请求丢弃隔离工作区 ' + (approval.name || '')
            : 'AI 请求创建隔离工作区' + (approval.label ? '（' + approval.label + '）' : '');
        return registerPendingApproval(session, toolMessage, approval,
            (session.title || '会话') + ' · ' + summary);
    }

    // AI 申请启用桌面控制（app_control 的 request_desktop_control）：走动作审批卡（危险卡），**全档必弹**（含完全权限）
    // ——桌面控制等于让 AI 接管键鼠，逐写档位不能静默放行。批准后只置本会话的 session.desktopEnabled；AI 仍需 windows_control_mode 才能动手。
    async function runRequestDesktopControl(ctx: any, params: any) {
        const session = ctx && ctx.session;
        if (!session) throw new Error('request_desktop_control 缺少会话上下文');
        if (desktopMod.enabledOn(session)) {
            return '本会话已启用桌面控制：调用 windows_control_mode（action=enter）进入控制模式即可使用桌面工具。';
        }
        // 先拉一次最新状态再判定：工具数为 0 有两种原因——「没装」与「装了但 server 启动失败」；旧代码一律回「尚未安装…点安装」，
        // 而后者界面上没有安装按钮（已安装 + 开关已开 + 工具全勾，仍被这么说）。
        await Promise.resolve(mcpMod.refresh()).catch(() => {});
        const avail = await refreshDesktopAvailability();
        if (avail.kind !== DESKTOP_AVAILABILITY.READY) {
            return desktopAvailabilityMessage(avail);
        }
        const reason = aiTextOf(params && params.reason).slice(0, 300);
        // 文案与风险在 ai/security/ai-action-specs.js（P4 第 4 步）
        const answer = await requestActionApproval(session, ctx.toolMessage, buildActionApprovalSpec('request_desktop_control', {
            sessionTitle: session.title || '',
            reason,
        }));
        if (answer.error) return '桌面控制申请失败：' + answer.error;
        if (!answer.approved) {
            return answer.cancelled ? '用户已停止生成，桌面控制未开启。' : '用户拒绝了桌面控制授权：本会话不会操作桌面。';
        }
        // 走唯一写口（B46）：它内部按 id 取「内存里的真身」（ctx.session 可能是本轮开始时的副本，
        // 直接改它会让 windows_control_mode 按 id 重查时看到旧值），并统一落盘 / 跨窗广播 / 刷新胶囊。
        // skipConfirm：审批卡本身已是一次确认；announce:false：结果由本工具回给模型，不再弹用户提示。
        if (!permissionActions.setDesktopControlEnabled(session, true, {skipConfirm: true, announce: false})) {
            return '桌面控制当前不可用，未开启（可到 应用页面 → 外部工具 → 桌面控制 检查）。';
        }
        return '用户已批准本会话的桌面控制。调用 windows_control_mode（action=enter）进入控制模式后即可使用桌面工具；任务结束请 action=exit。';
    }

    // 跨 harness 消息信箱开关（app_control）：全档必弹，含完全权限。开关真源在 Go 侧
    // external-tools.json；批准后走 BridgeSetEnabled（落盘 + 本窗口 watcher 注册/注销）。
    async function runRequestBridgeMailbox(ctx: any, params: any) {
        const session = ctx && ctx.session;
        if (!session) throw new Error('request_bridge_mailbox 缺少会话上下文');
        const enabled = !!(params && params.enabled === true);
        const reason = aiTextOf(params && params.reason).slice(0, 300);
        const answer = await requestActionApproval(session, ctx.toolMessage, buildActionApprovalSpec('request_bridge_mailbox', {
            sessionTitle: session.title || '',
            reason,
            enabled,
        }));
        if (answer.error) return '跨 harness 消息开关申请失败：' + answer.error;
        if (!answer.approved) {
            return answer.cancelled
                ? '用户已停止生成，跨 harness 消息开关未改变。'
                : '用户拒绝了本次' + (enabled ? '开启' : '关闭') + '，跨 harness 消息开关未改变。';
        }
        try {
            await backend.BridgeSetEnabled(enabled);
        } catch (e) {
            return '开关未改变：' + ((e as Error)?.message || e);
        }
        externalToolsConfig = normalizeExternalToolsConfig(await backend.ToolsConfigGetV2());
        return enabled
            ? '用户已批准：跨 harness 消息已开启（应用页面 → 外部工具 可随时关闭）。'
            : '用户已批准：跨 harness 消息已关闭。';
    }

    // 动作审批（app_control 高危动作：改危险设置 / 装删插件）：与写/命令审批共用 pendingApprovals
// 与 composer 接管区；一次性授权，不写任何长期放行规则。面板字段见 ai-takeover 的 action 卡。
async function requestActionApproval(session: any, toolMessage: any, info: any) {
    if (!session || !toolMessage) return {approved: false, error: '缺少会话上下文，无法发起动作审批'};
    const normalized = normalizeActionApprovalSpec(info);
    if (!normalized.ok) return {approved: false, error: normalized.error};
    const spec = normalized.spec;
    const approval = {
        state: 'pending',
        kind: 'action',
        actionName: spec.action,
        actionTitle: spec.title,
        target: spec.target,
        oldValue: spec.oldValue,
        newValue: spec.newValue,
        risk: spec.risk,
        warnings: spec.warnings,
        origin: spec.source,
        locate: spec.locate,
        scriptHash: spec.scriptHash,
        scriptText: spec.scriptText,
        rememberLabel: spec.rememberLabel,
        rememberPayload: spec.rememberPayload,
        sessionId: session.id,
        remember: '',
    };
    return registerPendingApproval(session, toolMessage, approval,
        (session.title || '会话') + ' · ' + normalized.spec.title + ' 需要你确认');
}

async function requestApproval(session: any, toolMessage: any, info: any) {
        const approval = {
            state: 'pending',
            tool: info.tool,
            path: info.path,
            relPath: info.relPath,
            added: info.added,
            removed: info.removed,
            newFile: info.newFile,
            dirty: isFileDirty(info.path),
            truncated: info.truncated,
            diff: info.diff,
            outOfWorkspace: !!info.outOfWorkspace,
            remember: '',
        };
        return registerPendingApproval(session, toolMessage, approval,
            (session.title || '会话') + ' · ' + (info.relPath || info.tool || '操作') + ' 需要你确认');
    }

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

    // ---------- Git 快捷操作一次性窄豁免 ----------
    // 令牌表随 security/ai-git-flow-token.ts 自持（TTL 15 分钟、按会话、不持久化），宿主只有 set / get 两个口。
    const gitFlowTokens = createGitFlowTokens();
    const setGitFlowToken = (sessionId: any, root: any) => gitFlowTokens.set(sessionId, root);
    const gitFlowTokenFor = (sessionId: any) => gitFlowTokens.get(sessionId);


    // run_command / background_command 共用审批：项目规则 → 危险命令单次确认 → 会话/项目放行 → 完全权限 → 自动审批
    // （只读命令 / 已知命令族 / Git 快捷操作豁免 / 可选分类器）→ 逐次询问。命令审批判定链（静态判定 → 端侧分类器 → 远程复核 /
    // 转人工）实现在 approval/command-run-gate.ts。判定本身全用 ai/security 的纯函数，这里只接宿主的副作用（审计 / 审批卡 / 落盘）。
    const commandGate = createAICommandGate({
        note: (sessionId: any, text: any) => noteForSession(sessionId, text),
        scopeOf: (session: any) => currentScopeOf(session),
        scopeRootOf: (session: any) => sessionScopeRoot(session),
        ensureProjectRules: () => ensureProjectRules(false),
        managedEnvVarNames: () => managedEnvVarNames(),
        matchCommandApproval: (session: any, cmd: any, cwd: any) => matchCommandApproval(session, cmd, cwd),
        gitFlowTokenFor: (sessionId: any) => gitFlowTokenFor(sessionId),
        autoClassifier: () => config.autoClassifier === true,
        logPermission: (...args: Parameters<typeof logPermission>) => logPermission(...args),
        persistApprovalMutation: (...args: Parameters<typeof persistApprovalMutation>) => persistApprovalMutation(...args),
        refreshToolWrap: (...args: Parameters<typeof refreshToolWrap>) => refreshToolWrap(...args),
        classifyLocal: (cmd: any, ctx: any) => localClassifierMod.classifyAll(cmd, ctx),
        classifyRemote: (session: any, cmd: any, cwd: any, hint: any) => classifyCommandForAuto(session, cmd, cwd, hint),
        markAutoApproved: (...args: Parameters<typeof markCommandAutoApproved>) => markCommandAutoApproved(...args),
        requestApproval: (...args: Parameters<typeof requestCommandApproval>) => requestCommandApproval(...args),
    });

    // run_command / terminal 的执行前闸门：判定链在模块里，宿主只转发（调用点零改动）。
    function approveCommandForRun(session: any, toolMessage: any, command: any, cwd: any, toolName: any, shell: any) {
        return commandGate.approve(session, toolMessage, command, cwd, toolName, shell);
    }

    const COMMAND_AUTO_LABELS = {
        readonly: '自动审批已放行（只读命令）',
        family: '自动审批已放行（已知命令族）',
        classifier: '自动审批已放行（AI 分类器）',
        'local-classifier': '自动审批已放行（端侧分类器）',
        'git-flow': '自动审批已放行（Git 快捷操作一次性豁免）',
        session: '已按本会话授权，正在执行…',
        project: '已按项目权限规则放行，正在执行…',
        full: '完全权限，直接执行…',
    };

    // ---------- 自动审批分类器（默认关闭；失败 / 超时一律回退人工审批） ----------
    // 2026-12 依赖倒置「按分节搬」第 1 例：job / queue / cache / inflight 四个容器连同方法整体搬进
    // security/ai-auto-classifier.ts，状态由模块自持——宿主不再持有那四张表，只经 classify / cancelSession / handleStreamEvent 三个入口使用（判据见 arch-policy）。
    const autoClassifier = createAIAutoClassifier({
        // backend.AISendChat 在这里判「通道在不在」：缺通道时模块按「分类器不可用」fail-closed，
        // 与搬动前 `!backend.AISendChat → fallback` 同一结论、同一文案。
        sendChat: backend.AISendChat
            ? (id: any, cfg: any, messages: any) => backend.AISendChat(id, cfg, messages, [], 0)
            : null,
        stopChat: (id: any) => { if (backend.AIStop) backend.AIStop(id); },
        note: (sessionId: any, text: any) => noteForSession(sessionId, text),
        getConfig: () => config,
        sessionModelRef: (session: any) => sessionModelRef(session),
        configForProfile: (account: any, entry: any) => configForProfile(account, entry),
        scopeRootOf: (session: any) => sessionScopeRoot(session) || '',
        displayPath: (value: any, root: any) => aiDisplayPath(value, root),
        displayRootLabel: (root: any) => aiDisplayRootLabel(root),
        recordLocalDecision: (command: any, allow: any, meta: any) => localClassifierMod.recordDecision(command, allow, meta),
    });

    // 旧名保留给宿主侧调用点（审批链两处 classify、停止生成一处 cancel）：语义一比一转发。
    function classifyCommandForAuto(session: any, command: any, cwd: any, localContext: any) {
        return autoClassifier.classify(session, command, cwd, localContext);
    }

    function cancelClassifierJobs(sessionId: any) {
        autoClassifier.cancelSession(sessionId);
    }

    function markCommandAutoApproved(session: any, toolMessage: any, command: any, cwd: any, toolName: any, source: any, detail: any, shell: any) {
        toolMessage.approval = {
            state: 'approved',
            kind: 'command',
            tool: toolName || 'run_command',
            command,
            cwd,
            // 显式指定的 shell（空串 = 自动档）；卡片头部据此如实显示语言环境
            shell: aiTextOf(shell),
            remember: 'pre',
            autoRule: source,
            actor: 'auto',
        };
        if (toolHalted(toolMessage)) {
            // 停止后才回来的自动放行（分类器 / 规则 await 期间用户按了停止）：
            // 审批记录照写（审计要用），但绝不把卡片点回 running —— 见 toolHalted 注释。
            persistApprovalMutation(session, toolMessage);
            refreshToolWrap(session, toolMessage);
            return;
        }
        toolMessage.status = 'running';
        let text = (COMMAND_AUTO_LABELS as Record<string, string>)[source] || '自动审批已放行，正在执行…';
        if (source === 'classifier' || source === 'local-classifier') {
            const reason = aiTextOf(detail).replace(/\s+/g, ' ').slice(0, 80);
            const label = source === 'classifier' ? 'AI 分类器' : '端侧分类器';
            text = reason ? '自动审批已放行（' + label + '：' + reason + '）' : '自动审批已放行（' + label + '）';
        }
        toolMessage.content = text;
        // 消息可能已被排队中的持久化任务以「未审批」状态落盘：标记重写，保住放行来源。
        persistApprovalMutation(session, toolMessage);
        refreshToolWrap(session, toolMessage);
    }

    function requestCommandApproval(session: any, toolMessage: any, info: any) {
        // 已停止的轮不再弹审批接管：停止之后迟到的分类器 / 规则结论一律按「取消」处理，
        // 否则用户先看到「已停止」，几秒后又冒出待审批卡片。
        if (toolHalted(toolMessage)) return Promise.resolve({approved: false, cancelled: true});
        // 档位竞态：判定发起后、卡片弹出前用户可能已把档位提升到完全权限（分类器最长等 12s）。只有命令通道会带 source
        // （project / dangerous / classifier / scope…）；项目 ask 规则有意压过 full，其余来源在 full 下一律按当前档位直接放行。
        if (scopeUpgradedToFull(currentScopeOf(session), info.source)) {
            logPermission('command', info.command || '', 'allow', 'full',
                '审批等待期间已提升到完全权限');
            flash('审批等待期间已切换到完全权限，命令自动放行');
            return Promise.resolve({approved: true});
        }
        const danger = info.danger && info.danger.dangerous
            ? {ruleId: info.danger.ruleId, label: info.danger.label || info.danger.ruleId}
            : null;
        const approval = {
            state: 'pending',
            kind: 'command',
            tool: info.tool || 'run_command',
            // 网络类审批（web_fetch / read_image 网图）：审批卡按「访问网址」渲染，审计记 kind web
            web: info.web === true,
            command: info.command,
            cwd: info.cwd,
            // 显式指定的 shell（空串 = 自动档）：审批卡如实显示要在哪个语言环境里跑
            shell: aiTextOf(info.shell),
            remember: '',
            danger,
            singleUse: info.singleUse === true || !!danger,
            classifyNote: aiTextOf(info.classifyNote),
            classifyInfo: normalizeClassifyInfo(info.classifyInfo),
            // 端侧分类器转人工的来源标记（审计与导出用；用户裁定已不再回流学习）
            askSource: aiTextOf(info.askSource),
            classifyScore: Number(info.classifyScore) || 0,
        };
        toolMessage.approval = approval;
        toolMessage.status = 'pending';
        toolMessage.content = '等待用户审批命令…';
        persistSessions();
        refreshToolWrap(session, toolMessage);
        const key = toolMessage.toolCallId || aiNowId('approval-');
        const entry = {session, toolMessage, resolve: null, approval};
        pendingRegistry.register(key, entry);
        updateComposerTakeover(true);
        renderSessionList();
        markWaitingOnUser(session, approval, 'AI 待审批',
            (session.title || '会话') + ' · 命令待批准：' + appToastPreview(info.command || '', 60));
        return new Promise((resolve: any) => {
            entry.resolve = resolve;
        });
    }

    // 用户裁定（允许 / 拒绝）：表操作、授权落盘（approvedPaths / readRoots / 项目规则）、文案与审计、结算顺序全在
    // approval/pending-registry.ts（18 种 state 组合的文案另有 approval/decide-result.ts 的测试）。这里只留一行转发，调用点零改动。
    function decideApproval(toolMessage: any, approved: any, remember: any, extra: any) {
        return pendingRegistry.decide(toolMessage, approved, remember, extra);
    }

    // sessionId 提供时只取消该会话的待审批：多会话并发生成时停 A 不能连坐 B。
    // 实现（结案 / 编排编辑器收尾 / 失效消息 / 落盘）在 approval/pending-registry.ts。
    function cancelPendingApprovals(reason: any, sessionId: any) {
        return pendingRegistry.cancel(reason, sessionId);
    }

    // ---- env_create：AI 提供名称与描述，值由用户在卡片里亲自填写（值不进对话） ----

    function requestEnvCreation(session: any, toolMessage: any, info: any) {
        const envAsk = {
            state: 'pending',
            name: info.name,
            description: info.description || '',
        };
        toolMessage.envAsk = envAsk;
        toolMessage.status = 'pending';
        toolMessage.content = '等待用户填写变量值…';
        persistSessions();
        refreshToolWrap(session, toolMessage);
        const key = toolMessage.toolCallId || aiNowId('env-ask-');
        const entry: any = {session, toolMessage, resolve: null};
        pendingRequests.registerEnvCreation(key, entry);
        // 先登记再刷新接管区：查找逻辑依赖表里已有条目。
        updateComposerTakeover(true);
        renderSessionList();
        markWaitingOnUser(session, envAsk, 'AI 待填写',
            (session.title || '会话') + ' · 需要你填写环境变量 ' + (info.name || '') + ' 的值');
        return new Promise((resolve: any) => {
            entry.resolve = resolve;
        });
    }

    function decideEnvCreation(toolMessage: any, approved: any, value: any) {
        if (!toolMessage) return;
        const entry = pendingRequests.takeEnvCreation(toolMessage.toolCallId);
        if (!entry) return;
        const envAsk = toolMessage.envAsk;
        if (envAsk) envAsk.state = approved ? 'approved' : 'cancelled';
        toolMessage.status = 'running';
        toolMessage.content = approved ? '正在创建变量…' : '用户取消了变量创建';
        persistSessions();
        refreshToolWrap(entry.session, toolMessage);
        // value 只经此 Promise 传给执行器，不写入 toolMessage / 会话持久化
        entry.resolve({approved: !!approved, value: approved ? String(value == null ? '' : value) : ''});
        updateComposerTakeover(true);
        renderSessionList();
    }

    function cancelPendingEnvCreations(reason: any, sessionId: any) {
        for (const [key, entry] of pendingRequests.envCreationEntries()) {
            if (sessionId && !(entry.session && entry.session.id === sessionId)) continue;
            if (entry.toolMessage.envAsk) entry.toolMessage.envAsk.state = 'cancelled';
            entry.toolMessage.status = 'done';
            entry.toolMessage.content = reason || '变量创建已取消';
            pendingRequests.takeEnvCreation(key);
            entry.resolve({approved: false, cancelled: true});
            refreshToolWrap(entry.session, entry.toolMessage);
        }
        if (!sessionId && pendingRequests.envCreationSize()) pendingRequests.clearEnvCreations();
        persistSessions();
        updateComposerTakeover(true);
        renderSessionList();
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
        const rel = aiRelPath(sessionScopeRoot(session), path).toLowerCase();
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
    const writeExecMod = createAIWriteExec({
        scopeOf: (session: any) => currentScopeOf(session),
        isFileDirty: (path: any) => isFileDirty(path),
        isAutoWriteRisky: (path: any, session: any) => isAutoWriteRisky(path, session),
        projectRules: (force: any) => ensureProjectRules(force),
        toolHalted: (toolMessage: any) => toolHalted(toolMessage),
        relPathOf: (root: any, path: any) => aiRelPath(root, path),
        scopeRootOf: (session: any) => sessionScopeRoot(session),
        ruleSubject: (relPath: any) => writeRuleSubject(relPath),
        normalizeWorktree: (value: any) => normalizeWorktreeState(value),
        mainRootWriteVerdict: (worktree: any, relPath: any) => mainRootWriteVerdict(worktree, relPath),
        logPermission: (kind: any, subject: any, decision: any, source: any, rule: any) => logPermission(kind, subject, decision, source, rule),
        refreshTool: (session: any, toolMessage: any) => refreshToolWrap(session, toolMessage),
        evaluateRules: (rules: any, kind: any, subject: any) => evaluatePermissionRules(rules, kind, subject),
        subWriteVerdict: (caps: any, path: any) => subWriteVerdict(caps, path),
        decidePermission: (input: any) => decidePermission(input) as any,
        isPathApproved: (session: any, path: any) => isPathApproved(session, path),
        persistApproval: (session: any, toolMessage: any) => persistApprovalMutation(session, toolMessage),
        requestApproval: (session: any, toolMessage: any, info: any) => requestApproval(session, toolMessage, info),
        orchestration: () => orchestration,
        backend: () => backend,
        pathDir: (path: any) => aiPathDir(path),
        recordWrite: (session: any, path: any, mtime: any) => recordWrite(session, path, mtime),
        recordChange: (session: any, info: any) => recordChange(session, info),
        notifyFileChanged: (path: any) => notifyFileChanged(path),
    });
    const applyWorkspaceWrite = (session: any, toolMessage: any, info: any) => writeExecMod.applyWorkspaceWrite(session, toolMessage, info);


    const deletePathMod = createAIDeletePath({
        resolveWritePath: (path: any, session: any) => resolveWritePath(path, session),
        aiRelPath: (root: any, path: any) => aiRelPath(root, path),
        sessionScopeRoot: (session: any) => sessionScopeRoot(session),
        assertNotCognitionPath: (relPath: any) => assertNotCognitionPath(relPath),
        backend: () => backend,
        wipeguardRef: () => wipeguardRef(),
        isAutoWriteRisky: (path: any, session: any) => isAutoWriteRisky(path, session),
        isFileDirty: (path: any) => isFileDirty(path),
        registerPendingApproval: (...args: Parameters<typeof registerPendingApproval>) => registerPendingApproval(...args),
    });
    const resolveDeleteEntry = (...args: Parameters<typeof deletePathMod.resolveDeleteEntry>) => deletePathMod.resolveDeleteEntry(...args);
    const requestDeleteApproval = (...args: Parameters<typeof deletePathMod.requestDeleteApproval>) => deletePathMod.requestDeleteApproval(...args);

    // 删除的统一闸门与执行（delete_path 专用）：比写入更严——无「记住」通道（授权写 ≠ 授权删）、子代理确定性拒绝。
    // 整单一张卡：任一条命中项目 deny 整单拒绝；非 full 档整单弹卡（auto 档风险全干净时直接删，口径与 write 对齐）。
    // 批准后逐条 DeleteEntryRecycle（一律进回收站，不退化成直删），单条失败不中断；执行协调在 tools/ai-delete-exec.ts。
    const deleteExecMod = createAIDeleteExec({
        scopeOf: (session: any) => currentScopeOf(session),
        projectRules: (force: any) => ensureProjectRules(force),
        toolHalted: (toolMessage: any) => toolHalted(toolMessage),
        scopeRootOf: (session: any) => sessionScopeRoot(session),
        relPathOf: (root: any, path: any) => aiRelPath(root, path),
        ruleSubject: (relPath: any) => writeRuleSubject(relPath),
        normalizeWorktree: (value: any) => normalizeWorktreeState(value),
        mainRootWriteVerdict: (worktree: any, relPath: any) => mainRootWriteVerdict(worktree, relPath),
        logPermission: (kind: any, subject: any, decision: any, source: any, rule: any) => logPermission(kind, subject, decision, source, rule),
        refreshTool: (session: any, toolMessage: any) => refreshToolWrap(session, toolMessage),
        decidePermission: (input: any) => decidePermission(input) as any,
        persistApproval: (session: any, toolMessage: any) => persistApprovalMutation(session, toolMessage),
        requestDeleteApproval: (session: any, toolMessage: any, info: any) => requestDeleteApproval(session, toolMessage, info),
        orchestration: () => orchestration,
        backend: () => backend,
        notifyFileChanged: (path: any) => notifyFileChanged(path),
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
            // externalToolsConfig 是 let（用户改绑定要立刻生效）：传 getter 保活引用，不拍快照。
            config: () => externalToolsConfig,
            toolNames: (...args: Parameters<typeof toolsFunctions.externalMcpToolNames>) => toolsFunctions.externalMcpToolNames(...args),
            publicNameOf: (...args: Parameters<typeof mcpMod.publicNameOf>) => mcpMod.publicNameOf(...args),
            providerHost: (...args: Parameters<typeof toolsFunctions.externalProviderHost>) => toolsFunctions.externalProviderHost(...args),
        },
        plugin: {toolsMod: pluginToolsMod, auth: (...args: Parameters<typeof pluginToolAuth>) => pluginToolAuth(...args)},
        desktop: {mod: desktopMod, attachScreenshot: (...args: Parameters<typeof attachDesktopScreenshot>) => attachDesktopScreenshot(...args)},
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
        sessionById: (id: any) => sessionById(id),
        modelEntryOf: (session: any) => entryOf(session),
        capabilityChain: (...args: Parameters<typeof capabilityChain>) => capabilityChain(...args),
        approveCapabilityChain: (...args: Parameters<typeof approveCapabilityChain>) => approveCapabilityChain(...args),
        jobs: {
            runOrSubmit: (kind: any, workspace: any, sessionId: any, backendRef: any, params: any, toolMessage: any) =>
                genJobsMod.runOrSubmit(kind, workspace, sessionId, backendRef, params, toolMessage),
            check: (jobId: any) => genJobsMod.checkJob(jobId),
        },
        queueImage: (session: any, message: any) => queueSessionImage(session, message),
        refreshTool: (session: any, toolMessage: any) => refreshToolWrap(session, toolMessage),
        readImageDataURL: (path: any) => backend.ReadImageAsDataURL(path),
        readPathWithApproval: (ctx: any, toolName: any, path: any) => resolveReadPathWithApproval(ctx, toolName, path),
        logActivity: (route: any, name: any, data: any) => {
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
        // 旧名（v2）：静默别名
        'get_mcp_servers', 'set_mcp_server', 'delete_mcp_server',
    ];

    // 联网目标闸门 gateWebTarget 在 compose/tools-functions-factory.ts：联网开关（externalModeOf）→ 项目域名规则
    // （deny 拒 / ask 弹审批）；行为测试 test/ai/tools/ai-tools-guards.test.ts。

    // 计划模式纵深防御：名单 + mcp__ / plugin__ 前缀规则统一在 ai/tools/ai-plan-mode-guard.ts，这里只做「当前会话是否处于计划模式」
    // 的判断（避免名单与宿主判断两处漂移）。认知索引工具的公共前置（§5.2 可选启用默认关）：开关 + 后端绑定；工作区按调用现取。
    function cognitionToolGate() {
        if (!cognitionMod.isEnabled()) {
            throw new Error('认知索引未启用（设置 → AI → 上下文与记忆）：可建议用户经 app_control 的 cognition_toggle 审批开启');
        }
        if (!backend.CognitionRead) throw new Error('当前版本不支持认知索引（请重新构建或更新应用）');
    }
    function cognitionWorkspace() {
        // 根按会话取（批次 B）：认知卷是「每个工作区一卷」，会话根与窗口根不同时以会话为准。
        // 该工具无 ctx 参数（cognition_edit/read/status 都由当前回合发起），用当前会话即可。
        const ws = sessionScopeRoot(currentSession());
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
        maxAttempts: () => config.toolFailureMax,
    });

    // 工具循环「被拦之后」的收尾（通知节流 → 第 3 次弹接管卡 → 三条结局结算）住在
    // chat/ai-tool-loop-card.ts：新交互面不进存量超线文件，宿主只交能力出口。
    const toolLoopHost = createToolLoopCardHost({
        takeover: systemTakeoverHost,
        askTimeout: () => Math.max(0, Number(config.askTimeout) || 0),
        notifyDesktop: (o: any) => notifyDesktop(o),
        isViewing: (s: any) => isOpen() && currentSession() === s,
        note: (id: any, text: any, isError?: any) => noteForSession(id, text, isError),
        markFailed: (s: any) => setSessionUnread(s, 'error', {force: true}),
        stopStream: (id: any) => stopGeneration(streamOf(id)),
        resetBlocked: (id: any) => toolFailureGuard.resetBlocked(id),
        // 通知通道是可选能力（子代理 / 无头运行可能没有信箱）：缺了就只回 tool 文本，
        // 绝不让投递本身把拦截路径抛出去（否则会被记成又一次工具失败）。
        deliverNotice: (s: any, n: any) => {
            if (typeof deliverAgentNotice === 'function') deliverAgentNotice(s, n);
        },
    });

    // 必填参数白名单（先只开写入/派单三个工具，其余工具有意容忍缺参，观察一轮再扩面）。
    const REQUIRED_PARAM_CHECK_TOOLS = new Set(['write_file', 'edit_file', 'spawn_agent']);

    /** 缺必填参数就抛错，绝不带着 undefined 进执行体（否则按零值跑：edit_file 曾静默删行）。 */
    function assertRequiredToolParams(name: any, args: any) {
        if (!REQUIRED_PARAM_CHECK_TOOLS.has(String(name))) return;
        const missing = missingRequiredParams((AI_TOOL_DEFS as any)[name], args);
        if (!missing.length) return;
        throw new Error('缺少必填参数：' + missing.join('、') + '（参数名区分大小写，按 camelCase 传，例如 newString）。工具未执行。');
    }

    /**
     * 工具执行包装层（生命周期钩子）：PreToolUse 前阻塞、PostToolUse / PostToolUseFailure 后触发。
     * 原 executeTool 的所有 case 零侵入改名成 executeToolInner 由本层调用。
     * 钩子失败一律不阻断真实工具执行（控制器已兜错，这里再兜一层）。
     */
    async function executeTool(name: any, args: any, ctx: any) {
        assertRequiredToolParams(name, args);
        // CLI 无头运行（datalens agent）第二道闸：下发过滤之外，执行入口再复查一次白名单与根边界。
        const agentDenial = agentRunDenial(ctx && ctx.session, name, args);
        if (agentDenial) return agentDenial;
        const sessionId = ctx && ctx.session && ctx.session.id;
        // 执行前三判据（失败熔断 → 结果重复 → 参数兜底），命中即拦在这里、不再往下执行。
        // `probe` 是「探测放行」：投提示但**照常执行**，绝不能在这里 return——被拦的调用不执行
        // 就永远学不到「文件被别的会话改了」，结果层会退化成硬锁本回合。
        // 不 throw：throw 会被调用方记成工具失败，模型更容易照着错误再试一次。
        const guardHit = toolFailureGuard.checkCall(name, args, sessionId);
        if (guardHit && !guardHit.probe) {
            await toolLoopHost.handleBlocked(name, args, sessionId, ctx, guardHit);
            return toolLoopHost.blockText(guardHit);
        }
        if (guardHit && guardHit.probe) {
            // 第 4 次同结果：只提示不阻断。子代理不投主会话信箱（有自己的收件箱，避免串台）。
            if (sessionId && !(Number(ctx && ctx.agentDepth) > 0) && typeof deliverAgentNotice === 'function') {
                try {
                    deliverAgentNotice(ctx.session, toolProbeNotice(name, guardHit.count, guardHit.kind));
                } catch {
                    // 投递失败不影响本次执行
                }
            }
        }
        const hookCtx = {tool: name, session: ctx && ctx.session};
        await runLifecycle('pre-tool-use', {...hookCtx, blocking: true});
        // 附加媒体 / 页面状态的执行前基线：截图与浏览器动作的返回文本恒定，守卫签名必须看见
        // 增量媒体与页面变化（见 chat/ai-tool-media-snapshot.ts）。
        const toolSnap = toolMedia.begin(ctx && ctx.session);
        let result: any;
        try {
            result = await executeToolInner(name, args, ctx);
        } catch (e) {
            // 抛错与结果型失败走同一个记账入口（失败桶 + 循环桶）
            toolFailureGuard.recordCall(name, args, null, e, sessionId, ...await toolMedia.attach(name, toolSnap));
            await runLifecycle('post-tool-use-failure', hookCtx);
            throw e;
        }
        // 结果型失败（run_command 非零退出、补丁不落盘、拒绝类 tool:error 都是正常返回而非抛错）：
        // 由 recordCall 内部按 toolResultFailure 分流记失败账，不再一律清零。
        toolFailureGuard.recordCall(name, args, result, null, sessionId, ...await toolMedia.attach(name, toolSnap));
        await runLifecycle('post-tool-use', hookCtx);
        return result;
    }

    async function executeToolInner(name: any, args: any, ctx: any) {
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
    // B17：函数体迁进 compose/turn-factory.ts；宿主状态（ctxGate / startingTurns / startingTurnTokens）仍在这里，
    // 工厂经端口引用（容器直传、靠后 const 函数惰性）。

    // 发送门禁（上下文超过窗口 90% 即禁止发送）：updateCtxBanner 按当前会话估算回写（ai-manage-dialogs → setCtxGate），本处只消费；
    // percent 一并留存供后续展示。compactBlocked（估算 ≥100%）：压缩请求也发不出去，UI 各处按档区分出口文案。
    // 每次渲染/切会话都会走 updateContextCount → updateCtxBanner 刷新，无会话切换残留。
    const ctxGate = {blocked: false, compactBlocked: false, percent: 0};

    // 会话级启动内核（阶段 A 抽取，纯重构）：给定会话直接起一轮——不读 currentSession、不碰输入区 / 附件快照 / 滑出菜单，后台注入
    // （定时任务、计时器、通知唤醒、支线带回）全部走这条路径。submitText 只保留 UI 部分（读输入区附件、清空、渲染当前会话）后转调。
    // 返回 {ok, reason, run, ended}：reason 供调用方决定提示文案（内核不 flash 校验类错误）。
    // 起轮中（startSessionTurn 已进入、尚未 attachStream）的会话 id。这个窗口里流还没注册，applyLoadedSessions 的 anyStreaming 守卫看不见它
    // ——若此时磁盘重读整体替换 sessions 数组，起轮流程会继续往被淘汰的对象上写用户消息与 assistant 占位（界面看不见、persistSessions 也遍历不到）。登记后由 applyLoadedSessions 保留内存版本。
    const startingTurns = startingTurnSessions();
    const startingTurnTokens = new Map(); // 令牌表仍随起轮流程（见 S3 说明）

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

    const turnDomain = createTurnDomain({
        el,
        mirror: {stream: () => stream},
        streams: {get: (id: any) => streams.get(id) || null, size: () => streams.size},
        session: {
            current: () => currentSession(),
            isOpen: () => isOpen(),
            profileOf: (s: any) => profileOf(s),
            entryOf: (s: any) => entryOf(s),
            busy: (id: any, o: any) => isSessionBusy(id, o),
            reloading: (id: any) => isSessionReloading(id),
            syncView: () => syncStreamView(),
            note: (id: any, t: any, e: any) => noteForSession(id, t, e),
            showNote: (t: any, e: any) => showNote(t, e),
            persist: () => persistSessions(),
            inner: (...a: Parameters<typeof turnStart.startSessionTurnInner>) => turnStart.startSessionTurnInner(...a),
            flashTurnStartFailure: (r: any) => { diagTurnStartFailure(r); flashTurnStartFailure(r); },
        },
        ui: {
            composerTakeover: (...a: Parameters<typeof updateComposerTakeover>) => updateComposerTakeover(...a),
            renderMessageQueue: () => renderMessageQueue(),
            renderMessages: (k: any) => renderMessages(k),
            assistant: (...a: Parameters<typeof updateAssistantElement>) => updateAssistantElement(...a),
            overlays: () => positionOverlays(),
            scrollBottom: (s: any) => scrollToBottom(s),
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
            dropDraft: (id: any) => dropComposerDraft(id),
        },
        compact: {
            cancelOneShot: () => cancelOneShot(),
            autoOnGateBlocked: () => autoCompactOnGateBlocked(),
            counts: {auto: () => autoCompactCount, overflow: () => overflowRecoveryCount},
            // 手动压缩排队：登记 / 取消在 insight 域（纯逻辑），立即执行仍是 compactFlow.startCompact。
            // 三个惰性箭头——insightMod 在 session-actions 解构、startCompact 在本文件后段才构造。
            queuedOf: (session: any) => queuedCompactOf(session),
            queue: (session: any, options: any) => insightMod.queueCompact(session, options),
            cancelQueue: (session: any) => insightMod.cancelQueuedCompact(session),
            start: (options: any) => startCompact(options),
        },
        gate: ctxGate,
        turnStart: {startingTurns, tokens: startingTurnTokens, flushNotices: (id: any) => flushAgentNotices(id)},
        editState: {
            pending: () => pendingEdit,
            clear: () => { pendingEdit = null; },
            attachSeq: () => attachSeq,
            setAttachSeq: (v: any) => { attachSeq = v; },
            planApproval: () => dismissedPlanApproval,
            setPlanApproval: (k: any) => { dismissedPlanApproval = k; },
        },
        stop: {
            subAgents: (...a: Parameters<typeof stopSubAgentsOf>) => stopSubAgentsOf(...a),
            classifierJobs: (id: any) => cancelClassifierJobs(id),
            approvals: (r: any, id: any) => cancelPendingApprovals(r, id),
            asks: (r: any, id: any) => askFacade.cancelSession(r, id),
            envCreations: (r: any, id: any) => cancelPendingEnvCreations(r, id),
            takeover: systemTakeoverHost,
            inbox: () => inboxWaiters,
            lifecycle: (e: any, o: any) => runLifecycle(e, o),
            queueFallbackSteerToQueue: (id: any) => queueMod.fallbackSteerToQueue(id),
            queuePause: (id: any) => queueMod.pauseQueue(id),
            releaseDesktop: (id: string) => releaseDesktopControl(sessionById(id) || {id}),
            queueResume: (id: any) => queueMod.resumeQueue(id),
            flash: (t: any, e: any) => flash(t, e),
        },
        actions: {regenerateLast: (s: any) => regenerateLast(s)},
        backend,
        round: {
            finishStream: (s: any) => finishStream(s),
            notifyDesktop: (o: any) => notifyDesktop(o),
            markSessionFailed: (s: any) => setSessionUnread(s, 'error', {force: true}),
        },
        guardCfg: {timeoutSec: () => Math.max(0, Number(config.askTimeout) || 0)},
        cards: {
            toolMessage: (h: any, m: any, o: any, s: any) => renderToolMessage(h, m, o, s),
            sideChatInto: (r: any, id: any, k: any) => renderSideChatInto(r, id, k),
            hostOf: (id: any) => hostContainer(id),
            hasHost: (id: any) => hasHost(id),
            placeToolCard: (h: any, s: any, w: any, i: any) => transcriptIncremental.placeToolCard(h, s, w, i),
        },
    });

    // 薄转发区（B17）：下列函数体已迁 compose/turn-factory.ts。留 **hoisted 同名壳** 的原因：① 引用点遍布全文，且不少在更早处构造
    // （createSessionBusyProbe 直收 streamOf/compactOf，面板工厂直收 updateSendState/refreshToolWrap），换成 const 解构会撞 TDZ；
    // ② streamOf / compactOf / sessionById / refreshToolWrap 这类几十处引用的查询函数，改调用点不划算，留壳 diff 面最小。
    function streamOf(sessionId: any) { return turnDomain.streamOf(sessionId); }
    function compactOf(sessionId: any) { return turnDomain.compactOf(sessionId); }
    function sessionById(id: any) { return turnDomain.sessionById(id); }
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
    function clearCompactLoopCounts(sessionId: any) { turnDomain.clearCompactLoopCounts(sessionId); }
    // syncSendStopButtons / syncModeTogglesRunning / syncArchivedBanner / beginStartingTurn /
    // endStartingTurn 只被同域函数互调，已整体迁走，不留壳。

    // ---------- 起轮编排（TE4）----------
    // 校验 → 懒加载 → 门禁 → 等写盘 → 抢写权 → 交接重读 → 生命周期钩子 → 落消息 → 发首轮，全在 ai/turn/ai-turn-start.ts。宿主只提供依赖；
    // 取消令牌与「sessions 可能整体替换」两道防线在模块内，改这里之前先读它头部的注释。deps 里的对象都是本行之前初始化的 const
    // （promptSvc / systemCtxMod / cognitionMod），函数一律直传（声明提升），可变容器一律收成方法（Map/Set 不进 deps）。
    // 起轮模块的 UI 出口（R5-2）：与回合执行器同构，但事件清单独立——两边的 messages-dirty 语义不同（起轮侧 keepScroll 可缺省，收尾按 preserveScroll 分支）。
    const turnStartUiDispatch = {
        'messages-dirty': (e: any) => renderMessages(e.keepScroll),
        'todos-dirty': () => renderTodos(),
        'session-list-dirty': () => renderSessionList(),
        'streaming-ui': () => setStreamingUI(),
        'stick-bottom': () => setStickBottom(true),
        'overlays-position': () => positionOverlays(),
        'context-count-dirty': () => updateContextCount(),
        'context-banner-dirty': () => updateCtxBanner(),
    };
    const turnStartUi = {notify: (event: any) => (turnStartUiDispatch as Record<string, any>)[event.type] && (turnStartUiDispatch as Record<string, any>)[event.type](event)};

    // 起轮模块的同域端口（R5-3）：只露模块实际调用的方法；一行一个端口，便于和契约类型对照。
    const turnStartLease = {busy: (id: any, o: any) => isSessionBusy(id, o), ownerLabel: () => leaseOwnerLabel(), releaseNow: (id: any) => releaseLeaseNow(id), releaseTurn: (id: any) => releaseTurnLease(id)};
    const turnStartStore = {ready: () => sessionUseDisk(), whenIdle: (id: any) => sessionStore.whenIdle(id), persist: (x: any) => sessionStore.persistSession(x), sameLogStat: (a: any, b: any) => sessionStore.sameLogStat(a, b), reload: (x: any) => sessionStore.reloadSession(x), reloading: (id: any) => isSessionReloading(id), ensureLoaded: (x: any) => ensureSessionLoaded(x)};
    const turnStartLifecycle = {aiStart: lifecycleAIStart, markStarted: (id: any) => markLifecycleStarted(id), run: (n: any, pl: any) => runLifecycle(n, pl)};
    const turnStartStreams = {get: (id: any) => streamOf(id), attach: (init: any) => attachStream(init)};

    // 起轮模块的兄弟域契约（R5-4）：一行一个，按「模块借来做什么」分组。
    const turnStartSessions = {byId: (id: any) => sessionById(id), pending: () => sessionsPending(), turnToken: (id: any) => startingTurnTokens.get(id), clearUnread: (x: any) => clearSessionUnread(x)};
    const turnStartScope = {tools: (...a: Parameters<typeof toolsForScope>) => toolsForScope(...a), toolsTokens: (x: any) => toolsTokenEstimate(x)};
    const turnStartBuild = {messages: (x: any, i: any, t: any) => buildApiMessages(x, i, t), anchor: () => lastBuildAnchor};
    const turnStartMessageKit = {
        newAssistant: (p: any, e: any) => newAssistantMessage(p, e), normalizeApp: (a: any) => normalizeAppMessage(a),
        snapshotAttachments: (t: any) => snapshotFromAttachments(t), foldNotices: (x: any) => foldNoticesBeforeTurn(x),
        modelSwitchNote: (x: any, p: any, e: any, auto: any) => flushModelSwitchNote(x, p, e, auto), changesSnapshot: (x: any) => changesSnapshot(x),
        titleFromText: (x: any, t: any) => updateSessionTitleFromText(x, t), autoTitle: (x: any) => maybeAutoTitle(x),
    };
    const turnStartPersist = {sessions: () => persistSessions(), logSave: (x: any) => queueLogSave(x)};
    const turnStartNotices = {flash: (t: any, e: any) => flash(t, e), note: (id: any, t: any, e: any) => noteForSession(id, t, e)};
    const turnStartWorkspace = {windowPath: () => windowWorkspacePath(), multi: () => isMultiWorkspace()};
    const turnStartEditState = {pending: () => pendingEdit, clear: () => clearPendingEdit()};
    const turnStartRequestCfg = {forProfile: (p: any, e: any) => configForProfile(p, e), pinModel: (x: any, p: any, e: any) => pinSessionModel(x, p, e), imageLimits: () => imageLimits(),
        // 账号分组轮换（rotation 方案 §3.5，可选方法）：跟随组的会话在起轮时解析当前粘住的成员
        resolveModelRef: (session: any, cfg: any) => accountGroupMod.resolveModelRef(session, cfg),
        followingId: (session: any) => accountGroupMod.followingGroup(session)};
    const turnStartPrompt = {
        assemble: (x: any, a: any) => assembleSystemContext(x, a), turnBundle: (x: any, a: any) => systemCtxMod.turnContextBundle(x, a),
        remember: (id: any, b: any) => promptSvc.remember(id, b), prefetch: (x: any) => cognitionMod.prefetchTurnCache(x),
        // 预算预检只需一个数量级正确的提示词正文：用最近一次组装缓存（缺省兜底提示词），
        // 别为了估算再跑一遍完整的 assembleSystemContext。
        cachedText: (id: any) => promptSvc.textOf(id),
    };
    const turnStartView = {open: () => isOpen(), session: () => currentSession()};

    // ---------- 账号分组：端口薄转发（逻辑在 config/ai-group-host.ts） ----------
    const roundRotationPort = {
        onRequestError: (stream: any, errorText: any) => accountGroupMod.rotationFallbackCfg(stream, errorText),
        onSuccess: (stream: any) => accountGroupMod.onRoundSuccess(stream),
    };

    const turnStart = createAITurnStart({
        getConfig: () => config,
        backend,
        lease: turnStartLease,
        store: turnStartStore,
        lifecycle: turnStartLifecycle,
        streams: turnStartStreams,
        sessions: turnStartSessions,
        scope: turnStartScope,
        build: turnStartBuild,
        messageKit: turnStartMessageKit,
        persist: turnStartPersist,
        notices: turnStartNotices,
        workspace: turnStartWorkspace,
        editState: turnStartEditState,
        requestCfg: turnStartRequestCfg,
        prompt: turnStartPrompt,
        view: turnStartView,
        ui: turnStartUi,
        startRound: (...args: Parameters<typeof startRound>) => startRound(...args),
        orchestration,
    });


    // submitText / patchAssistantCard / isPlanApprovalDismissed / dismissPlanApproval / clearCompactLoopCounts 由 turn-factory 提供，壳在「流式对话」节。

    // ---------- 回合执行器（TE1/TE2）----------
    // 一轮的「发请求 / 错误收尾 / 正常收尾」在 ai/turn/ai-round-runner.ts。这里只接线：事件分发（handleEvent）留在主文件——它是六域共用的
    // 总线，不是回合逻辑。放在 queueMod 之后构造：deps 里的对象（queueMod / insightMod / toolFailureGuard）都是 const，早于它们初始化去取
    // 会撞 TDZ；函数依赖都是声明（提升），不受位置影响。
    // 回合执行器的 UI 出口（R2）：模块只报「发生了什么」（RoundUiEvent），这张表决定「谁去改」。表本身也是价值——19 个通知点从散在模块里
    // 各调一次，变成一处可枚举的清单；以后想知道「回合结束会动哪些 UI」，看这里就够。新增事件必须两边同时登记，守卫在
    // test/ai/turn/round-ui-events.test.ts（表与联合类型对账，漏一条就红）。表里的函数都是箭头惰性引用：renderMessageQueue /
    // updateComposerTakeover 等是 const，定义在本行之后，构造期只存引用不会撞 TDZ。
    const roundUiDispatch = {
        'messages-dirty': () => renderMessages(true),
        'message-queue-dirty': () => renderMessageQueue(),
        'assistant-patch': (e: any) => patchAssistantCard(e.session, e.assistant, e.streaming),
        'streaming-ui': () => setStreamingUI(),
        'context-count-dirty': () => updateContextCount(),
        'scroll-button-dirty': () => updateScrollButton(),
        'composer-takeover-dirty': () => updateComposerTakeover(true),
        'system-prompt-estimate-dirty': () => refreshSystemPromptEstimate(true),
        'session-list-dirty': () => renderSessionList(),
        'quota-pill-dirty': () => renderQuotaPill(),
        'session-unread': (e: any) => setSessionUnread(e.session, e.status),
        'loop-guard-prompt-cancel': (e: any) => cancelLoopGuardPrompt(e.stream, e.reason),
        'think-time-commit': (e: any) => commitThinkTime(e.stream),
        'round-timing-commit': (e: any) => commitRoundTiming(e.stream),
        'process-ticker-stop': () => stopProcessTicker(),
        'changes-summary': (e: any) => appendChangesSummary(e.session, e.mark),
        // 「是不是活动会话」在宿主判断——两侧都握着这个事实，没必要让模块读一次再比。
        'session-watch': (e: any) => { if (activeSessionId() === e.sessionId) syncSessionWatch(e.sessionId); },
        'turn-finished': (e: any) => notifyTurnFinished(e.session, e.assistant, e.stopped),
    };
    const roundUi = {notify: (event: any) => (roundUiDispatch as Record<string, any>)[event.type] && (roundUiDispatch as Record<string, any>)[event.type](event)};

    // E 类小契约（R4）：每块只露模块实际调用的方法，不把整块域对象塞进去——
    // 契约越窄，将来替换实现越容易，也能一眼看出「回合引擎到底借了队列哪些能力」。
    const roundBuild = {
        messages: (session: any, endIndex: any, systemText: any) => buildApiMessages(session, endIndex, systemText),
        anchor: () => lastBuildAnchor,
    };
    const roundQueue = {
        hasSteer: (id: any) => queueMod.hasSteer(id),
        drainSteer: (id: any) => queueMod.drainSteer(id),
        restoreItems: (items: any, kind: any) => queueMod.restoreItems(items, kind),
        clearSteer: (id: any) => queueMod.clearSteer(id),
        fallbackSteerToQueue: (id: any) => queueMod.fallbackSteerToQueue(id),
        hasInterject: (id: any) => queueMod.hasInterject(id),
        itemsForSession: (id: any) => queueMod.itemsForSession(id),
        clearInterject: (id: any) => queueMod.clearInterject(id),
        currentItems: () => currentQueueItems(),
        flush: (id: any) => flushMessageQueue(id),
        flushNotices: (id: any) => flushAgentNotices(id),
        render: () => queueMod.renderMessageQueue(),
        isPaused: (id: any) => queueMod.isQueuePaused(id),
        pause: (id: any) => queueMod.pauseQueue(id),
    };
    const roundCompact = {
        maybeAuto: (session: any) => maybeAutoCompact(session),
        clearLoopCounts: (id: any) => clearCompactLoopCounts(id),
        runPending: (session: any) => insightMod.runPendingCompact(session),
        recoverOverflow: (session: any) => recoverContextOverflow(session),
    };
    const roundAudit = {
        turnEvent: (sessionId: any, roundKey: any, kind: any, reason: any) => auditTurnEvent(sessionId, roundKey, kind, reason),
        usageFact: (sessionId: any, assistant: any) => reportUsageFact(sessionId, assistant),
        logSave: (session: any) => queueLogSave(session),
        resetToolFailures: (sessionId?: any) => toolFailureGuard.reset(sessionId),
    };
    const roundPlanApproval = {
        message: (session: any) => planApprovalMessage(session),
        isDismissed: (key: any) => isPlanApprovalDismissed(key),
        dismiss: (key: any) => dismissPlanApproval(key),
    };

    // ---------- 预测下一句（主动推荐） ----------
    // 逻辑全在 ai/chat/ai-next-suggestion.ts（状态与判定）与 ai/chat/ai-suggestion-overlay.ts
    // （覆盖层 DOM）；这里只提供宿主端口。
    // 「能不能发」只判：会话在且没被归档 / 兜底占位、本会话没有在跑的新一轮、没有压缩、
    // 没有子代理在跑（有工具/子代理在途就先不抢网关）。不看面板开没开、是不是当前会话——
    // 后台会话照样发，切过去就能看到。
    const suggestionOverlay = createAISuggestionOverlay({suggestion: el.suggestion, input: el.input});

    nextSuggestion = createAINextSuggestion({
        getConfig: () => config,
        sendChat: (id: any, cfg: any, messages: any, tools: any, retryMax: any) =>
            backend.AISendChat(id, cfg, messages, tools, retryMax),
        cancelChat: (id: any) => backend.AIStop(id),
        helperModelTarget,
        configForProfile,
        sessionById,
        currentSession,
        isOpen,
        sourceModelRef: (session: any) => resolveSessionModelRef(session, config),
        inputState: () => ({
            empty: !(el.input && String(el.input.value || '').trim()),
            attachments: (getAttachments() || []).length,
            composing: inputComposing,
        }),
        canSuggest: (sessionId: any) => {
            const session: any = sessionById(sessionId);
            if (!session || session.archivedAt || session._loadError || session._stub) return false;
            // 起轮占位（startingTurns / startingTurnTokens）不在 busy 探针里，单独补判。
            if (isSessionBusy(sessionId, {includeCompactStarting: true})) return false;
            if (startingTurns.has(sessionId) || startingTurnTokens.has(sessionId)) return false;
            return subagentsMod.activeSubCount() === 0;
        },
        contextWindowOf: (target: any) => {
            const entry = target && target.entry;
            const account = target && target.account;
            return Number(entry && entry.contextWindow) || Number(account && account.contextWindow) || 0;
        },
        estimateTokens: (messages: any, tools: any) =>
            estimateApiMessagesContext(messages, null).tokens + aiEstimateToolsTokens(tools),
        ui: {show: suggestionOverlay.show, clear: suggestionOverlay.clear},
        warn: (text: any) => console.warn(text),
    });

    const roundRunner = createAIRoundRunner({
        getConfig: () => config,
        backend,
        // 流表与作用域各收成一个端口（R4b）：同一件事的三个读口不必平铺成三个键。
        streams: {get: (id: any) => streamOf(id), detach: (stream: any) => detachStream(stream), anyLive: () => anyStreaming()},
        scope: {root: (session: any) => scopeRootOf(session), tools: (...args: Parameters<typeof toolsForScope>) => toolsForScope(...args)},
        sessionById,
        currentSession,
        build: roundBuild,
        queue: roundQueue,
        compact: roundCompact,
        audit: roundAudit,
        planApproval: roundPlanApproval,
        nextSuggestion,
        fireHook,
        isOpen,
        ui: roundUi,
        releaseTurnLease,
        maybeAutoTitle,
        // 用量只露「按账号补查」一个口；整个用量域对象不进模块。
        usage: {queryAccount: (profile: any) => usageQuota().queryAccountUsage(profile)},
        // 账号分组轮换（可选端口）：错误现场换成员重发；缺省时行为与改动前一致
        accountRotation: roundRotationPort,
        flash,
        persistSessions,
        orchestration,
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

    // ---------- 工具批次执行（TE3）---------- 分批 / 并发 / 落卡片 / 审计在 ai/turn/ai-tool-round.ts；
    // 工具执行体仍在 executeTool → executeToolInner（插桩顺序是 AGENTS.md 的硬规则）。
    // deps 一律箭头透传：toolArgsSummary / foldAgentNotices 是 const，且定义在本行之后。
    // 工具批次的 UI 出口（R7）与同域端口：一行一个，与契约类型对照。
    const toolRoundUiDispatch = {
        'messages-dirty': (e: any) => renderMessages(e.keepScroll),
        'streaming-ui': () => setStreamingUI(),
        'tool-card-appended': (e: any) => appendToolCard(e.session, e.toolMessage),
        'tool-wrap-refreshed': (e: any) => refreshToolWrap(e.session, e.toolMessage),
        'tool-images-flushed': (e: any) => flushToolImages(e.session),
        'think-time-commit': (e: any) => commitThinkTime(e.stream),
        // 事件里不带会话信息，按当前消息区提示。原写作 `notify(...)`——闭包里从来没有这个
        // 声明（只有 startCompact 内的同名局部量），属 ReferenceError，靠本轮的未定义引用检查抓到。
        'notify': (e: any) => showNote(e.text, e.isError),
    };
    const toolRoundUi = {notify: (event: any) => (toolRoundUiDispatch as Record<string, any>)[event.type] && (toolRoundUiDispatch as Record<string, any>)[event.type](event)};
    const toolRoundStreams = {get: (id: any) => streamOf(id)};
    const toolRoundSessions = {byId: (id: any) => sessionById(id)};
    const toolRoundView = {open: () => isOpen(), session: () => currentSession()};
    const toolRoundScope = {tools: (...a: Parameters<typeof toolsForScope>) => toolsForScope(...a), resolvePath: (v: any, x: any) => aiResolveScopePath(v, x), redact: (t: any, x: any) => redactToolText(t, x)};
    const toolRoundAudit = {
        toolEvent: (x: any, id: any, name: any, kind: any, ok: any) => auditToolEvent(x, id, name, kind, ok),
        approvalEvent: (x: any, id: any, ap: any, name: any) => auditApprovalEvent(x, id, ap, name),
        activity: (k: any, t: any, m: any) => logActivity(k, t, m),
    };
    const toolRoundWipeguard = {begin: () => wipeguardToolBegin(), end: () => wipeguardToolEnd()};

    const toolRound = createAIToolRound({
        getConfig: () => config,
        backend,
        streams: toolRoundStreams,
        sessions: toolRoundSessions,
        view: toolRoundView,
        scope: toolRoundScope,
        audit: toolRoundAudit,
        wipeguard: toolRoundWipeguard,
        ui: toolRoundUi,
        // B26：六个目标在本行之前已存在 → 直接引用；foldAgentNotices 靠后构造，必须惰性。
        executeTool,
        settleInterruptedTool,
        startRound,
        finishStream,
        persistSessions,
        foldAgentNotices: (...args: Parameters<typeof foldAgentNotices>) => foldAgentNotices(...args),
        newAssistantMessage,
    });



    // 等「本进程不再持有、也没有别的窗口占用」再继续：回合 / 压缩租约都是异步释放的，立刻起下一步会被 AISessionLeaseAcquire 判成 busy
    // （表现为「另一窗口正在运行」）。tries = 轮询次数（每次 200ms），耗尽即放弃（调用方不必再处理）。
    function whenSessionLeaseFree(sessionId: any, run: any, tries: any) {
        const left = Number(tries) || 0;
        if (isSessionBusy(sessionId, {includeCompactStarting: true})) {
            if (left > 0) setTimeout(() => whenSessionLeaseFree(sessionId, run, left - 1), 200);
            return;
        }
        const status = backend.AISessionLeaseStatus
            ? backend.AISessionLeaseStatus(sessionId)
            : Promise.resolve({busy: false, acquired: false});
        Promise.resolve(status).then((st: any) => {
            if (st && (st.busy || st.acquired)) {
                if (left > 0) setTimeout(() => whenSessionLeaseFree(sessionId, run, left - 1), 200);
                return;
            }
            run();
        }).catch(() => {});
    }

    // 上下文溢出恢复：provider 报超窗 → 强制压缩一次 → 重发本轮（不新增用户消息）。
    // 没有这条分支时，「估算没到阈值但实际已超窗」的会话会卡在错误卡上，只能手动 /compact。
    function recoverContextOverflow(session: any, attempt?: any) {
        if (!session) return;
        const tries = Number(attempt) || 0;
        if (tries === 0) {
            const now = Date.now();
            const last = overflowRecoveryCount.get(session.id);
            const recent = last && now - last.at < 60000;
            if (recent && last.count >= 2) {
                flash('上下文连续溢出，已停止自动恢复：请切换更大上下文的模型，或开启新会话', true);
                return;
            }
            overflowRecoveryCount.set(session.id, {count: (recent ? last.count : 0) + 1, at: now});
            if (isOpen() && currentSession() === session) {
                showNote('上下文超出模型窗口，正在压缩并自动重试本轮…');
            }
        }
        whenSessionLeaseFree(session.id, () => {
            const userIndex = lastUserIndex(session);
            const userMessage = userIndex >= 0 ? session.messages[userIndex] : null;
            const retryAnchor = userMessage ? {
                mid: userMessage._mid || '',
                turnStartedAt: Number(userMessage.turnStartedAt) || 0,
                role: userMessage.role || '',
                content: String(userMessage.content || ''),
            } : {};
            const started = startCompact({auto: true, force: true, session, retryAfter: retryAnchor});
            if (!started && tries < 3) setTimeout(() => recoverContextOverflow(session, tries + 1), 400);
        }, 8);
    }

    // 流中途被网关掐断（ai-error.retryable）的自动重试：把本轮已收到的半截正文 / 思考 / 工具参数整轮作废，换一条空 assistant 就地重发
    // ——走的是与「空回复自动重试」相同的路，不新增用户消息。预算与开关见 ai-stream-retry.js（retryMax=0 视为关闭）。普通接口错误
    // （401/400 等）不带 retryable，照旧走错误卡。
    function retryTruncatedRound(current: any, payload: any) {
        const budget = aiStreamRetryBudget(config.retryMax);
        const retryable = !!(payload && payload.retryable);
        if (!shouldAutoRetryStream({retryable, stopped: !!current.stopped, retried: current.streamRetried, budget})) {
            return false;
        }
        const session = sessionById(current.sessionId);
        if (!session) return false;
        const idx = session.messages.indexOf(current.assistant);
        if (idx < 0) return false;
        current.streamRetried = (current.streamRetried || 0) + 1;
        // 半截内容作废：旧 assistant 整条移除，否则重试内容会接在断点后面
        session.messages.splice(idx, 1);
        const assistant = newAssistantMessage(profileOf(session), entryOf(session));
        session.messages.push(assistant);
        current.assistant = assistant;
        current.thinkStartedAt = 0;
        current.firstTokenAt = 0;
        current.roundStartedAt = Date.now();
        if (current.renderTimer) {
            clearTimeout(current.renderTimer);
            current.renderTimer = 0;
        }
        cancelLoopGuardPrompt(current, 'round-ended');
        persistSessions();
        if (isOpen() && currentSession() === session) {
            renderMessages(true);
            showNote('流式连接被中断，正在自动重试（' + current.streamRetried + '/' + budget + '）…');
        }
        setStreamingUI();
        startRound(current);
        return true;
    }



    // ---------- 桌面通知：出口 notify/ai-desktop-notify.ts，投递目标是 core/ai-notify-policy.ts 的纯函数 ----------
    const desktopNotify = createAIDesktopNotify({
        backend,
        config: () => config,
        session: {current: () => currentSession(), isOpen: () => isOpen()},
        appInForeground: () => appInForeground(),
        addMessage: typeof opts.addMessage === 'function' ? opts.addMessage : undefined,
        planAwaitingUserReply: (session: any) => planAwaitingUserReply(session),
        preview: (text: any, max: any) => appToastPreview(text, max),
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
        flash: (message: any, isError: any) => flash(message, isError),
    });

    // 使用统计的静默上报：写入 usage/ai-usage-record.ts，幂等键 = 会话 + 消息时间戳；后台兜底扫 JSONL 补漏，后端按键去重。
    function reportUsageFact(sessionId: any, assistant: any) {
        recordUsageFact(backend, sessionId, assistant);
    }

    // 请求重试 / 本地排队提示：元数据挂在所属 stream 上（按 sessionId 隔离），DOM 只是投影。重绘（切会话 / 换模型 / 资源变更）
    // 换掉 bar 节点时只按状态重画，绝不清除状态；只有收到数据 / 结束 / 错误等权威事件才清。retryAt 是绝对时刻，重绘后倒计时接着走。
    // 多会话并发：事件先按 payload.id（roundId）路由到具体流，再按「当前查看会话」决定是否落 DOM，后台会话的提示不会画到别人会话的
    // bar 上（切回去时由 transcriptView 从状态恢复）。

    function viewedStream(target: any) {
        const session = currentSession();
        return !!(target && session && session.id === target.sessionId);
    }

    function panelBar() {
        return el.messages && el.messages.querySelector('.ai-streaming-bar');
    }


    // 提示的归属由调用方显式传入（handleEvent 按 roundId 命中的那条流）：不设隐式路由变量，
    // 也不用「当前查看会话」兜底——否则后台会话的权威事件会清掉前台会话的提示。
    // 事件入口：先写流状态，DOM 投影只在目标会话正显示时做
    function showRetryNote(current: any, payload: any) {
        if (!current) return;
        const attempt = Math.max(1, Math.round(Number(payload && payload.attempt) || 1));
        const max = Math.max(1, Math.round(Number(payload && payload.max) || 1));
        const delayMs = Math.max(0, Number(payload && payload.delayMs) || 0);
        // 原始 reason 是「HTTP 429」这类协议描述：进 UI 前翻译成用户能懂的说法，状态里
        // 存的也是翻译结果，倒计时刷新直接复用（原始值只在这里看一次）。
        current.retryNote = {
            reason: friendlyRetryReason(payload && payload.reason),
            attempt, max,
            retryAt: Date.now() + delayMs,
            roundId: noteRoundId(payload, current),
        };
        if (viewedStream(current)) paintRetryNote(panelBar(), current.retryNote);
    }

    // waitMs=0 是 Go 侧「已放行」的清除信号，必须清状态而不只是摘 DOM
    function showQueueNote(current: any, payload: any) {
        if (!current) return;
        const waitMs = Math.max(0, Number(payload && payload.waitMs) || 0);
        if (waitMs <= 0) {
            clearQueueNote(current);
            return;
        }
        current.queueNote = {
            kind: String((payload && payload.kind) || '').trim() === 'frozen' ? 'frozen' : 'rpm',
            waitMs,
            roundId: noteRoundId(payload, current),
        };
        if (viewedStream(current)) paintQueueNote(panelBar(), current.queueNote);
    }

    // 权威清除：状态无条件清（后台会话也要清），DOM 只在目标会话正显示时摘
    function clearRetryNote(current: any) {
        if (current) current.retryNote = null;
        if (!viewedStream(current)) return;
        const bar = panelBar();
        const note = bar && bar.querySelector('.ai-retry-note');
        if (note) note.remove();
    }

    function clearQueueNote(current: any) {
        if (current) current.queueNote = null;
        if (!viewedStream(current)) return;
        const bar = panelBar();
        const note = bar && bar.querySelector('.ai-queue-note');
        if (note) note.remove();
    }

    // 服务端参数校验给出上限时（如 max_tokens 超模型上限），Go 侧已自动收敛并重试一次；
    // 这里给出可见提示，并把本轮实际使用的模型条目的输出窗口回写，避免下次继续触雷。
    function handleParamAdjust(current: any, payload: any, onScreen: any) {
        const message = String((payload && payload.message) || '').trim()
            || '模型参数超出服务端上限，已自动调整并重试';
        const model = String((payload && payload.model) || '').trim();
        const entry = current && current.modelEntry;
        // #dlg-model-editor 是全局对话框（不在 ai-panel 内），不经 el 表查。曾按 el.modelEditor 判 editorOpen（该键从未进表、
        // 保护恒失效）；改为按真实元素判断。
        const modelEditorEl = document.getElementById('dlg-model-editor');
        const editorOpen = !!(modelEditorEl && !modelEditorEl.classList.contains('hidden'));
        // 编辑器开着时用户可能有在途输入，别把旧值写回去覆盖编辑；条目被删掉同理。
        const linked = entry && entry.model === model &&
            config.profiles.some((p: any) => Array.isArray(p.models) && p.models.includes(entry));
        const saved = !editorOpen && !!linked && applyOutputWindowLimit(entry, payload && payload.value);
        if (saved) {
            cfgWriter.save();
            refreshSettingsPane();
            refreshChatSettings();
        }
        const text = saved
            ? message + '；设置里该模型的「最大输出」已更新。'
            : message + '（设置未改动，可在模型设置里手动调整「最大输出」）';
        flash(text);
        if (onScreen) showNote(text);
    }

    // ---------- 思考循环守卫 ----------
    // 四个函数体已迁 compose/turn-factory.ts（B17）。requestLoopGuardTakeover / applyLoopGuardOutcome 只被同域互调，整体迁走不留壳；
    // cancelLoopGuardPrompt 被 roundUiDispatch 与 streamHandlers 引用、handleThinkLoopGuard 被 streamHandlers 引用，留 hoisted 同名薄转发
    // （引用点在本行之前构造，const 解构会撞 TDZ）。
    function cancelLoopGuardPrompt(s: any, reason: any) { turnDomain.cancelLoopGuardPrompt(s, reason); }
    function handleThinkLoopGuard(s: any, delta: any, onScreen: any) { turnDomain.handleThinkLoopGuard(s, delta, onScreen); }

    // ---------- 流式事件处理体（B8）----------
    // 八个 name 的处理体在 ai/chat/ai-stream-event-handlers.ts；本文件只留前置认领链与查表分发。deps 一律惰性箭头：queueMod /
    // updateAssistantElement / setStreamingUI 是闭包里靠后的 const，构造期直接取值会撞 TDZ（handleEvent 是函数声明，事件到达时它们都已就位）。
    const streamHandlers = createStreamEventHandlers({
        sessions: {current: () => currentSession(), byId: (id: any) => sessionById(id), profileOf: (s: any) => profileOf(s),
            entryOf: (s: any) => entryOf(s), isOpen: () => isOpen()},
        persistSessions: () => persistSessions(),
        ui: {
            showNote: (text: any, isError: any) => showNote(text, isError),
            noteForSession: (id: any, text: any, isError: any) => noteForSession(id, text, isError),
            updateAssistant: (...a: Parameters<typeof updateAssistantElement>) => updateAssistantElement(...a),
            renderMessages: (keepScroll: any) => renderMessages(keepScroll),
            setStreaming: () => setStreamingUI(),
        },
        notes: {
            showRetry: (stream: any, payload: any) => showRetryNote(stream, payload),
            showQueue: (stream: any, payload: any) => showQueueNote(stream, payload),
            clearRetry: (stream: any) => clearRetryNote(stream),
            clearQueue: (stream: any) => clearQueueNote(stream),
        },
        turn: {
            finish: (stream: any) => finishStream(stream),
            finishError: (message: any, stream: any) => finishStreamError(message, stream),
            startRound: (stream: any) => startRound(stream),
            scheduleRender: (stream: any) => scheduleStreamRender(stream),
            reportUsage: (id: any, assistant: any) => reportUsageFact(id, assistant),
            newAssistantMessage: (profile: any, entry: any) => newAssistantMessage(profile, entry),
            handleToolRound: (stream: any, calls: any, argErrors: any) => toolRound.handleToolRound(stream, calls, argErrors),
            retryTruncated: (stream: any, payload: any) => retryTruncatedRound(stream, payload),
            cancelLoopGuard: (stream: any, reason: any) => cancelLoopGuardPrompt(stream, reason),
            handleParamAdjust: (stream: any, payload: any, onScreen: any) => handleParamAdjust(stream, payload, onScreen),
            handleThinkLoopGuard: (stream: any, delta: any, onScreen: any) => handleThinkLoopGuard(stream, delta, onScreen),
        },
        queue: {hasSteer: (id: any) => queueMod.hasSteer(id)},
        el: {messages: el.messages},
    });

    function handleEvent(name: any, payload: any) {
        // 预测下一句先认领：本窗口的预测按完整 ID 消费；别窗口的预测同样静默吞掉，
        // 否则它会落进下面的 ai-param-adjust 全局提示或普通流路由。
        if (nextSuggestion && nextSuggestion.handleStreamEvent(name, payload)) return;
        // 降档事件若来自分类器 / 标题 / 子代理等非会话流，下面的 roundId 路由找不到宿主；
        // 至少给一条状态栏提示（自动降档与重试已在 Go 侧完成，非会话流不回写配置）。
        if (name === 'ai-param-adjust' && payload && payload.id) {
            let routed = false;
            for (const candidate of streams.values()) {
                if (candidate.roundId === payload.id) { routed = true; break; }
            }
            if (!routed) {
                flash(String(payload.message || '模型参数超出服务端上限，已自动调整并重试'));
                return;
            }
        }
        // 分类器事件归属判定与判定解析都在 ai-auto-classifier.ts（它自持在飞 job）： 命中就消费掉，不命中原样往下派。
        // 原来这里内联读模块外的 classifierJob， 搬走后宿主持有的那四张表消失，只剩这一个入口（见 §12.7 第 2 条）。
        if (autoClassifier.handleStreamEvent(name, payload)) return;
        // 标题请求同样按 id 认领（在途表在模块里），命中就消费掉。
        if (autoTitle.handleStreamEvent(name, payload)) return;
        // 本轮事件内取值一次：下面四个分支共用同一个压缩上下文（同步块，无 await，引用不会中途失效）。
        const compacting = compactRun();
        if (compacting && payload && payload.id === compacting.id) {
            if (name === 'ai-chunk' && payload.delta) {
                const next = (compacting.buffer ?? '') + String(payload.delta);
                compacting.buffer = next;
                const viewing = currentSession();
                if (el.hint && viewing && viewing.id === compacting.sessionId) {
                    el.hint.textContent = '正在压缩上下文… 已生成 ' + next.length + ' 字符';
                }
            } else if (name === 'ai-done') {
                finishCompact(payload);
            } else if (name === 'ai-error') {
                const message = String(payload.message || '请求失败');
                const compactedId = compacting.sessionId;
                const viewed = !!(currentSession() && currentSession().id === compactedId);
                // 事件路径也必须统一释放租约并恢复信箱，否则其他窗口永久 session-busy。
                settleCompact(compacting);
                if (viewed) showNote('压缩失败：' + message, true);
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
        if (!payload || !payload.id) return;
        // 按轮次 id 精确路由到所属会话的流：多会话并发生成时各走各的，互不抢事件。
        let current: any = null;
        for (const candidate of streams.values()) {
            if (candidate.roundId === payload.id) {
                current = candidate;
                break;
            }
        }
        if (!current) return;
        // 只更新「当前查看会话」可见的流式状态条 / 提示条
        const onScreen = !!(currentSession() && currentSession().id === current.sessionId);
        // 处理体在 ai/chat/ai-stream-event-handlers.ts，这里只查表分发；提示条归属靠「把 current 一起传下去」，不靠面板变量。
        const handler = streamHandlers[name];
        if (handler) {
            handler(current, payload, onScreen);
            return;
        }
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
        dom: {el: (tag: any) => document.createElement(tag), text: (value: any) => document.createTextNode(value)},
        sessions: {current: () => currentSession()},
        desktop: {
            enabledOn: (session: any) => desktopMod.enabledOn(session),
            activeOn: (session: any) => desktopMod.activeOn(session),
            activeInfo: (session: any) => desktopMod.activeInfo(session),
        },
    });

    function updateScopeUI() { permissionView.refresh(); }

    // ---- 桌面控制：会话级启用 + 控制模式提示（跑马灯 / 标题胶囊）----
    // 两处提示只在「本会话已启用」/「正在控制模式」时显示；控制模式是易失状态（ai-desktop-control.ts 只存内存）。
    function syncDesktopControlUI() { permissionView.syncDesktop(); }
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
    permissionState.onChange((change: any) => {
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
            byId: (id: any) => sessionById(id),
            scopeRoot: (session: any) => sessionScopeRoot(session),
            isBusy: (id: any) => isSessionBusy(id),
        },
        permission: {
            setScope: (session: any, scope: any, origin: any) => permissionState.setScope(session, scope, origin),
            setPlanMode: (session: any, on: any, origin: any) => permissionState.setPlanMode(session, on, origin),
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
            node: (tag: any, className: any, text: any) => dialogNode(tag, className, text),
            button: (label: any, className: any, onClick: any) => dialogButton(label, className, onClick),
            open: (title: any, nodes: any, buttons: any, options: any) => openAIDialog(title, nodes, buttons, options),
            close: () => closeAIDialog(),
            decorate: (title: any) => decoratePermissionDialog(title),
            icon: (name: any, size: any) => iconSvg(name, size),
        },
        ui: {
            flash: (text: any, isError: any) => flash(text, isError),
            note: (text: any, isError: any) => showNote(text, isError),
            sendState: () => updateSendState(),
            renderMessages: (keepScroll: any) => renderMessages(keepScroll),
            renderMessageQueue: () => renderMessageQueue(),
            streaming: () => !!stream,
            syncStreamView: () => syncStreamView(),
            focusInput: () => { if (el.input) el.input.focus(); },
            submit: (text: any) => submitText(text),
        },
        persist: {sessions: () => persistSessions()},
        broadcast: {desktopState: (session: any) => broadcastDesktopState(session)},
    });

    desktopOpsView = createAIDesktopOpsView({
        sessionById, currentSession, desktop: {activeOn: desktopMod.activeOn, enabledOn: desktopMod.enabledOn, release: releaseDesktopControl, credentials: {ownerFor: desktopMod.ownerFor, dialog: {node: dialogNode, button: dialogButton, open: openAIDialog, close: closeAIDialog}, keepSecret: (o: string, a: string, r: string, l: string, v: string) => backend.MCPDesktopSecret(o, a, r, l, v), notify: (session: any, notice: any) => deliverAgentNotice(session, notice)}},
        applyEnabled: (session: any, enabled: boolean) => setDesktopControlEnabled(session, enabled, {}),
        flash, copyText,
        openTab: (spec: any) => (typeof opts.openDesktopOpsTab === 'function' ? opts.openDesktopOpsTab(spec) : null),
        refreshChips: () => syncDesktopControlUI(),
    });

    function setDesktopControlEnabled(session: any, enabled: any, options: any) { return permissionActions.setDesktopControlEnabled(session, enabled, options); }
    function toggleDesktopControlForCurrent() { permissionActions.toggleDesktopControlForCurrent(); }

    // 桌面控制进入前的输入闸 desktopInputGuard 已迁 compose/tools-functions-factory.ts（B16；安全路径）：
    // 旧配置缺 --no-control 一律不许进入控制模式；行为测试 test/ai/tools/ai-tools-guards.test.ts。

    function releaseDesktopControl(session: any) { return permissionActions.releaseDesktopControl(session); }
    function confirmDesktopControl(onConfirm: any, options: any) { permissionActions.confirmDesktopControl(onConfirm, options); }
    function confirmFullPermission(onConfirm: any, options: any) { permissionActions.confirmFullPermission(onConfirm, options); }
    function setScope(scope: any) { permissionActions.setScope(scope); }
    function setPlanMode(on: any, announce: any, force: any, target: any) { return permissionActions.setPlanMode(on, announce, force, target); }
    function togglePlanMode() { permissionActions.togglePlanMode(); }
    function handlePlanCommand(arg: any) { permissionActions.handlePlanCommand(arg); }

    // 折叠箭头（ctx 共享给 action-approval-card / ask-cards / patch-card / takeover 兄弟模块）
    const AI_CHEVRON_SVG = iconSvg('chevron-down');

    // ---------- 模型选择与留痕：动作与 chip 渲染在 settings/ai-model-actions.ts，留痕表归它的 notes 工厂 ----------
    const modelNotes = createAIModelSwitchNotes({
        current: () => currentSession(),
        appendNote: (session: any, note: any) => appendModelSwitchNote(session, note),
    });
    const modelActions = createAIModelActions({
        el,
        config: () => config,
        session: {current: () => currentSession(), persist: () => persistSessions(), isOpen: () => isOpen()},
        // 两个窄写口：只碰窗口默认与「账号记住的条目」，整份 config 不进模块。
        applyWindowModel: (profileId: any, modelId: any) => { config.activeProfileId = profileId; config.activeModelId = modelId; },
        // 外部选中的组 + 组内当前成员：两层选中，互不覆盖。
        applyWindowGroup: (groupId: any) => { config.activeGroupId = groupId; },
        setGroupMember: (groupId: any, memberId: any) => { const g = ((config.profileGroups || []) as any[]).find((x: any) => x && x.id === groupId); if (g) g.currentMemberId = memberId; },
        rememberModel: (accountId: any, entryId: any) => {
            const account = (config.profiles || []).find((item: any) => item.id === accountId);
            if (account) rememberEffectiveModelId(config, account, entryId);
        },
        saveConfig: () => {
            cfgWriter.save();
            // 切模型 / 切账号 / 改推理档位都会走到这里：预测来源已变，立即作废
            notifyAIConfigSaved();
        },
        notes: modelNotes,
        clampThinkingBudget: (profile: any, entry: any, field: any) => clampThinkingBudget(profile, entry, field),
        maybeAutoCompact: (session: any) => maybeAutoCompact(session),
        ui: {
            profileSelect: () => renderProfileSelect(),
            settingsPane: () => refreshSettingsPane(),
            composer: () => updateComposerState(),
            modelList: () => renderModelList(),
            messages: (keepScroll: any) => renderMessages(keepScroll),
            stats: () => renderStats(),
            ctxBanner: () => updateCtxBanner(),
            closePicker: () => closeModelPicker(),
            flash: (message: any, isError: any) => flash(message, isError),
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
    function flushModelSwitchNote(session: any, profile?: any, entry?: any, autonomous?: boolean) {
        return modelNotes.flush(session, profile ? {profile, entry, autonomous: !!autonomous} : undefined);
    }

    // ---------- 双层级模型选择器（搜索 + 按账号分组 + 推理等级） ----------

    // 两个 body 浮层的 DOM 句柄与弹层栈条目：**宿主状态留在主文件**（B10 不搬状态，B18 才授权），
    // 构造器在 settings/ai-settings-menus.ts，只经 handles 端口的 getter/setter 读写这四个 let。
    let modelListPickerEl: any = null;
    let usagePopoverEl: any = null;
    // 页面级浮层的弹层栈条目（body 浮层，popover 档）：Esc 由栈按层序退
    let modelListStackHandle: any = null;
    let usagePopStackHandle: any = null;

    // 权限菜单 / 更多菜单 / 用量明细 / 模型列表多选：四个纯 UI 构造器（B10 从本文件搬出）。
    // 端口全是宿主动作与只读视图；可变 let（config / mode / desktopAvail）走 getter。
    const menusMod = createAISettingsMenus({
        el,
        panel,
        settings,
        opt,
        modelCatalog,
        showContextMenu,
        currentSession,
        getConfig: () => config,
        view: {isOpen, renderMessages, saveSettings, applyPanelSettings},
        layout: {
            mode: () => mode,
            floatWindow: () => floatWindow,
            setMode: (next: any) => setMode(next),
            toggleSide: () => panelWindow.togglePanelSide(),
        },
        permission: {
            currentScope: () => currentScope(),
            setScope: (value: any) => setScope(value),
            togglePlanMode: () => togglePlanMode(),
            isSessionBusy: (id: any) => isSessionBusy(id),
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
            createForSession: (session: any, note: any) => worktreeMod.createForSession(session, note),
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
            runGitAction: (id: any) => gitUiMod.runGitAction(id),
        },
        dialogs: {
            openSettings: (page: any) => openSettings(page),
            prompt: () => showPromptDialog(),
            memory: () => showMemoryDialog(),
            skills: () => showSkillsDialog(),
            openLogDir: () => openAILogDir(),
        },
        modelList: {
            anchor: () => opt.models,
            fill: (entry: any, id: any) => modelCatalog.fill(entry, id),
            save: () => cfgWriter.save(),
            refreshPane: () => refreshSettingsPane(),
            renderList: () => renderModelList(),
            status: (text: any, tone: any) => setSettingsStatus(text, tone),
        },
        usage: {
            query: (profile: any) => usageQuota().queryAccountUsage(profile, {force: true}),
            refreshLine: (profile: any) => {
                if (typeof refreshUsageLine === 'function') refreshUsageLine(profile);
            },
            refreshPill: () => renderQuotaPill(),
        },
        handles: {
            getUsageEl: () => usagePopoverEl,
            setUsageEl: (next: any) => { usagePopoverEl = next; },
            getUsageHandle: () => usagePopStackHandle,
            setUsageHandle: (next: any) => { usagePopStackHandle = next; },
            getModelListEl: () => modelListPickerEl,
            setModelListEl: (next: any) => { modelListPickerEl = next; },
            getModelListHandle: () => modelListStackHandle,
            setModelListHandle: (next: any) => { modelListStackHandle = next; },
        },
    });

    // 函数声明（hoisted）：设置对话框在 settingsDomain 构造期就把 showModelListPicker 当依赖传进来，那时 menusMod 还没求值
    // ——转发壳必须是提升的函数声明，不能改 const。
    function showModelListPicker(profile: any, list: any, opts?: any) {
        return menusMod.showModelListPicker(profile, list, opts);
    }
    // 其余三个只被面板装配处的惰性箭头与用量查询（await 之后）调用，解构即可， 调用点都晚于本行求值（TDZ 已过）。
    const {showPermissionMenu, showMoreMenu, showUsagePopover} = menusMod;

    // 账号额度查询管线（ai-usage-quota.js）：缓存 + Worker 沙箱提取 + 自动刷新节流。
    // 配置弹窗（ai-settings-dialog 的 usageMod）与模型卡余额行经 ctx.usageQuota 惰性触达。
    const usageQuotaMod = createAIUsageQuota({
        backend: () => backend,
    });
    function usageQuota() {
        return usageQuotaMod;
    }
    // 用量渲染（phase5 C1 拆到 usage/ai-usage-render.js）：胶囊状态经 deps getter 注入。
    const usageRender = createAIUsageRender({
        pillEl: () => el.quotaPill,
        pillTextEl: () => el.quotaPillText,
        currentSession: () => currentSession(),
        sessionModelRef: (session: any) => sessionModelRef(session),
        getSettings: () => settings,
        usageQuota: () => usageQuota(),
    });
    const renderQuotaPill = (...args: Parameters<typeof usageRender.renderQuotaPill>) => usageRender.renderQuotaPill(...args);
    // 函数声明（hoisted）：sessionListMod 构造期就把 showModelPicker 当依赖传进来
    function showModelPicker() {
        return pickerMod.showModelPicker();
    }
    function closeModelPicker() {
        return pickerMod.closeModelPicker();
    }
    // 用量查询（cc-switch 式）：走 ai-usage-quota 管线（官方白名单 / 脚本模板统一入口），
    // 结果写缓存后由余额行 / 明细弹层消费；调用方不区分模板类型。
    async function queryUsageForAccount(profile: any, anchor: any) {
        // 锚点必须在 await 前同步捕获：事件对象的 currentTarget 派发结束即置 null。
        // anchor 可能是事件（余额行 / 胶囊点击）或直接的 DOM 元素（弹层「重新查询」按钮）。
        const target = anchor && (anchor.currentTarget || (anchor.getBoundingClientRect ? anchor : null));
        if (!target) {
            flash('正在查询「' + (profile.name || '账号') + '」用量…');
        }
        const snapshot = await usageQuota().queryAccountUsage(profile, {force: true});
        showUsagePopover(profile, snapshot, target);
        // 查询完成原地重画账号卡余额行：复用按钮节点，不动弹层锚点；
        // 只刷 composer 胶囊的话，设置页账号卡会停在旧数值，直到切换账号 / 重进页面才更新。
        if (typeof refreshUsageLine === 'function') refreshUsageLine(profile);
        // 刷新胶囊（当前会话若绑定了该账号，数值即时更新）
        renderQuotaPill();
        return snapshot;
    }

    // formatCountCompact / usageItemVisual / paintUsageBody 拆到 usage/ai-usage-render.js（phase5 C1）；
    // 明细浮层（showUsagePopover）随 B10 迁到 settings/ai-settings-menus.ts，绘制口不变。
    function showAttachMenu() {
        if (!el.attachBtn || !showContextMenu) return;
        showContextMenu([
            {label: '当前文件', icon: 'doc', action: () => attachCurrentFile()},
            {label: '选中内容', icon: 'select-all', action: () => attachSelection()},
            {label: '附加文件…', icon: 'file', action: () => attachFilesDialog()},
            {label: '技能…', icon: 'sparkles', action: () => showSkillPicker()},
            // 展开编辑：长文在大标签页里写，与输入区双向同步（浮窗无内容区，不显示）
            (openComposerExpandTabOutlet ? {label: '展开编辑', icon: 'expand-diagonal', action: () => composerMod.openExpandEditor()} : null),
            (pickBrowserElement ? {label: '指向网页元素…', icon: 'scan', action: () => pickBrowserElement()} : null),
            // 手动创建计时器：统一弹层（顶部分段切换倒计时/正计时），与 start_timer 同一条 Go 侧链路
            {label: '计时器…', icon: 'clock', action: () => timerMod.openCreateDialog()},
            {label: '任务提醒…', icon: 'bell', action: () => remindersMod.openCreateDialog()},
            {sep: true},
            // 协作：投递 / 支线都在这里——不进输入框、不改当前会话，先选人再写内容
            {label: '投递到会话…', icon: 'forward', action: () => openDeliverComposer()},
            {label: '新建支线对话', icon: 'bookmark', action: () => openSideChat({session: currentSession()})},
            {sep: true},
            {label: '指令', icon: 'terminal', submenu: [
                {label: '压缩上下文', action: () => turnDomain.requestCompactSmart()},
                {label: '初始化 AGENTS.md', action: () => runInitAgentsMd()},
                {label: '提示词…', action: () => showPromptDialog()},
                {label: '记忆管理…', action: () => showMemoryDialog()},
                {label: '技能管理…', action: () => showSkillsDialog()},
            ]},
        ], null, null, {anchor: el.attachBtn, anchorAbove: true});
    }

    // Git 快捷操作 UI：装配在 compose/tools-factory.ts（B7），仓库根仍按会话作用域根取
    const gitUiMod = createGitUiModule({
        el,
        getGitRepo,
        sessionScopeRoot,
        currentScopeOf,
        ui: {syncStreamView, flash, ensureOpen, showNote, showContextMenu},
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



    // sessionOverride：支线标签页里的重试。两条路径都不经输入区附件条——附件随轮直传
    // （submitText 的 extra.attachments），否则重试时图片/文件会先在 composer 里闪一下、
    // 起轮成功后再被清掉（用户可见的「闪一下就不见」）。
    function regenerateLast(sessionOverride: any) {
        const session = sessionOverride || currentSession();
        if (!session || isSessionBusy(session.id, {includeCompactStarting: true})) return;
        const assistantIndex = lastAssistantIndex(session);
        if (assistantIndex < 0) return;
        const userIndex = lastUserIndex(session);
        if (userIndex < 0) return;
        const userMessage = session.messages[userIndex];
        // 重发的必须是用户正文：已落盘 content 的前缀是上一轮环境块（<system-reminder>），原样带上会叠成两层；与编辑重发 / 复制一致。
        const userText = splitTurnReminderPrefix(userMessage.content).body;
        const media = attachmentsFromImages(userMessage.images).concat(attachmentsFromVideos(userMessage.videos));
        // 重发保留「这条用户消息是不是应用注入」：定时任务 / Git 快捷操作 / 计划批准等卡片
        // 重试一次若只带正文，会退化成普通用户气泡（卡片身份丢失，页脚与指令折叠都没了）。
        // 与新起轮的 opts.app 同一口径，只在原消息确实有 app 元数据时透传。
        const app = userMessage.app && typeof userMessage.app === 'object' ? userMessage.app : undefined;
        // 文本类附件（文件 / 技能 / 引用 / 选区）快照随消息落盘：重发时要一并带回，
        // 否则剥掉旧环境块后 <attachments> 块按空清单重建，模型看不到用户当初附的内容。
        const texts = normalizeMessageAttachments(userMessage.attachments);
        // 截断必须发生在拿到回合租约、按 stat 重读之后（startSessionTurn 的 truncateAt）；
        // 这里不能先 slice + persist，否则会用旧前缀截掉另一窗口已提交的消息。
        if (sessionOverride) {
            startSessionTurn(session, userText, {
                truncateAt: userIndex,
                app,
                attachments: {
                    images: media.filter((item: any) => item.kind === 'image'),
                    videos: media.filter((item: any) => item.kind === 'video'),
                    texts,
                },
            }).then((result: any) => {
                if (result && !result.ok) flashTurnStartFailure(result);
            }).catch(() => {});
            return;
        }
        submitText(userText, userIndex, {app, attachments: media.concat(texts)});
    }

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

    // 用户消息原地编辑：交互与保存流程在 chat/ai-inline-edit-controller.ts；数据层 ai-inline-edit.ts、
    // 编辑态 ai-inline-edit-state.ts 保持原样。宿主只接依赖：编辑器 DOM 由模块自建，附件链走宿主既有出口。
    const inlineEditMod = createAIInlineEditController({
        ui: aiUiPort,
        flash,
        askConfirm,
        sessionById: (id: any) => sessionById(id),
        currentSession,
        isSessionBusy: (sessionId: any) => isSessionBusy(sessionId),
        canStartTurn: (session: any, opts: any) => canStartTurn(session, opts),
        startSessionTurn: (session: any, text: any, opts: any) => startSessionTurn(session, text, opts),
        flashTurnStartFailure: (result: any, opts: any) => { diagTurnStartFailure(result); flashTurnStartFailure(result, opts); },
        msgHost: () => msgHost(),
        // 借用输入区的附件链与编辑器工具（一端口七项）
        composer: {
            renderChips: (container: any, items: any, handlers: any) => renderAttachmentChips(container, items, handlers),
            autoGrow: (input: any) => autoGrowInline(input),
            pickFiles: (opts: any) => pickAttachmentFiles(opts),
            fromDataTransfer: (data: any, opts: any) => attachmentsFromDataTransfer(data, opts),
            fromClipboardFiles: (opts: any) => attachmentItemsFromClipboard(opts),
            fromImages: (images: any) => attachmentsFromImages(images),
            fromVideos: (videos: any) => attachmentsFromVideos(videos),
        },
        openVirtualDoc: (name: any, content: any, opts: any) => openVirtualDoc(name, content, opts),
        openAttachmentDoc: (item: any) => openAttachmentDoc(item),
        showImagePreview: (item: any) => showImagePreview(item),
        openTargets: openTargets ? (targets: any) => openTargets(targets) : undefined,
    });
    const canInlineEdit = (...args: Parameters<typeof inlineEditMod.canInlineEdit>) => inlineEditMod.canInlineEdit(...args);
    const beginInlineEdit = (...args: Parameters<typeof inlineEditMod.beginInlineEdit>) => inlineEditMod.beginInlineEdit(...args);
    const snapshotInlineEdit = (...args: Parameters<typeof inlineEditMod.snapshotInlineEdit>) => inlineEditMod.snapshotInlineEdit(...args);
    const restoreInlineEdit = (...args: Parameters<typeof inlineEditMod.restoreInlineEdit>) => inlineEditMod.restoreInlineEdit(...args);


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
    const setComposerDraft = (...args: Parameters<typeof composerDrafts.setDraft>) => composerDrafts.setDraft(...args);

    // 正在等正文补上来的目标会话：连点多个未加载会话时，只让最后一次点击落地
    let pendingSwitchId = '';

    // 切换序号令牌：switchSession 在工作区对齐（syncWorkspaceToSession）处 await——复用探测最长等 2.5s，期间用户又点别的会话时以
    // 最后那次为准（并发交错守卫）。切换世代在 ai/session/ai-session-inflight.ts（S3）。

    // 「当前会话不是由 switchSession 改的」入口必须作废在飞意图，否则补水回调按旧意图落地：
    // 点开未加载的大会话后立刻新建，几秒后会跳回旧会话，新建的空会话还被当成「离开的空会话」删掉。
    function invalidatePendingSwitch() {
        nextSwitchSeq();
        pendingSwitchId = '';
    }

    // 选择提交唯一规则：主动改选作废在飞意图；导航 / 生命周期已核验意图时传 keepIntent=true。
    function commitSessionSelection(id: any, origin?: any, keepIntent?: any) {
        if (!keepIntent) invalidatePendingSwitch();
        setActiveSessionId(id, origin);
    }

    // origin 只进操作记录（detail.via）：列表 / 桥 / 补水重试 / 归档兜底同形，不带来源就无法区分用户点与程序切。
    // 切换实现在 session/ai-session-navigation.ts，装配在 compose/session-factory.ts（三个宿主状态走 getter/setter）。

    // 六个切换入口都打这里：世代、草稿、支线重定向与刷新顺序实现在模块里。
    function switchSession(id: any, origin: any) {
        // 切会话的预测失效统一挂在 setActiveSessionId（选择变化的唯一发布点），
        // 这里不再重复 invalidate，避免同一次切换 bump 两次代次。
        return sessionNav.switchTo(id, origin);
    }

    function newSession() {
        // 新建会话即回到会话视图（G6 面板化）
        if (groupBridge.getPanelView() !== 'session') setPanelView('session');
        const current = currentSession();
        // 当前会话还没发过消息时复用它，避免连点新建刷出一堆空会话。临时 / 无工作区会话不参与复用（它们不绑工作区，复用等于把会话拉进工作区）。
        // 懒加载占位（_stub）也不算「没发过消息」——它的 messages 空只是正文还没读上来，复用等于什么都不做（实测：停在「正在载入对话…」
        // 时点新建，只弹一句「当前会话为空，已复用」，看上去像按钮失灵）。
        if (current && !current._stub && !current.archivedAt && !isUnboundSession(current) &&
            !(current.messages || []).length) {
            const target = sessionWorkspacePath(current);
            const now = viewRoot();
            if (!target || !now || aiWorkspaceKey(target) === aiWorkspaceKey(now)) {
                if (!target && now) {
                    current.workspace = now;
                    persistSessions();
                    renderSessionList();
                }
                // 当前空会话可能就是上次「没发就切走」留下的那个位置：把该工作区暂存的
                // 草稿接回来。输入框里已经有内容（用户正在写）时不覆盖。
                const typing = !!(el.input && String(el.input.value || '').trim()) || getAttachments().length > 0;
                if (!typing && sessionVirgin.isVirgin(current)) loadComposerDraft(current.id, current);
                pendingEdit = null;
                flash('当前会话为空，已复用');
                if (el.input) el.input.focus();
                return;
            }
        }
        // 列表里已有当前工作区（或未绑定工作区）的空会话：直接切换过去复用， 不再新建。
        // 主窗口与悬浮窗进程各建过占位空会话、或空会话不是当前会话时， 旧逻辑会再攒一个「新会话 · 0 条消息」。
        const nowKey = aiWorkspaceKey(viewRoot());
        const spare = sessionList()
            .filter((item: any) => item !== current && sessionVirgin.isVirgin(item))
            // 临时 / 无工作区会话不参与复用：它们没有工作区归属，复用会把会话变成工作区会话
            .filter((item: any) => !isUnboundSession(item))
            .filter((item: any) => {
                const key = aiWorkspaceKey(sessionWorkspacePath(item));
                return !key || !nowKey || key === nowKey;
            })
            .sort((a: any, b: any) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))[0];
        if (spare) {
            saveComposerDraft(current && current.id);
            if (!sessionWorkspacePath(spare) && viewRoot()) {
                spare.workspace = viewRoot();
                persistSessions();
            }
            // 复用的空会话可能很早就 pin 了当时的模型（启动占位 / 另一进程建的占位）；既然当成「新会话」用，就按当前在用的模型重新 pin。
            const inherited = inheritModelTarget();
            pinSessionModel(spare, inherited.profile, inherited.entry);
            pendingEdit = null;
            switchSession(spare.id, 'new-session');
            flash('已复用空会话');
            if (el.input) el.input.focus();
            return;
        }
        saveComposerDraft(current && current.id);
        // 当前会话若是没发过消息的空会话，新建即离开：删掉它（草稿已进工作区槽）， 由下面的新会话把草稿接回来。
        sessionVirgin.discardIfVirgin(current);
        // 建到当前视图根（多工作区下 createSessionData 不猜根，由统一入口补）。
        const session = makeSessionWithRoot();
        pendingEdit = null;
        // 用户显式新建：commitSessionSelection 同时作废在飞切换，避免几秒后被切回旧会话
        sessionRegistry.add(session);
        commitSessionSelection(session.id, 'new-session');
        // 立刻落盘：不写的话磁盘上的 activeSessionId 还是别的工作区那条老会话，
        // 下一次配置重读（打开面板 / 窗口聚焦 / 2s 节流）就会把面板带回去。
        cfgWriter.save();
        loadComposerDraft(session.id, session);
        persistSessions();
        logActivity('ai.session', session.id, {op: 'create', title: session.title || ''}, {actor: 'user', source: 'user'});
        // 多工作区下：展开新会话所在的工作区分组并滚到可见。它归**自己的工作区**分组，那个分组可能收着或在滚动区外——建完看不到它
        // 建在哪，等于功能没生效。单工作区下只有一组，等价于滚动到顶部（旧行为）。
        sessionListMod.revealSession(session.id, session);
        syncActiveSessionUI();
        if (el.input) el.input.focus();
    }

    // 六种新建入口在 compose/session-create-factory.ts；`newSession` 本身没搬（提升语义支柱），下面六个是提升转发壳
    // ——sessionDomain 与面板端口按值/按名取用，改成 const 解构会撞 TDZ。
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
            reveal: (id: any, session: any) => sessionListMod.revealSession(id, session),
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
        tempSessionTitle: AI_TEMP_SESSION_TITLE,
    });
    function newTempSession() { return sessionCreateMod.newTempSession(); }
    // 工作区导航桥在 session/ai-session-workspace-nav.ts：候选池谓词（排归档 / 支线 / 临时）与「最近活动」排序收口，
    // 切换本体仍走 sessionNav（切会话的唯一写入口）。
    const workspaceNav = createAISessionWorkspaceNav({
        el,
        open: (force: any) => open(force),
        sessions: {
            list: () => sessionList(),
            activeId: () => activeSessionId(),
            current: () => currentSession(),
            visible: () => getVisibleSessions(),
            isBusy: (id: any) => isSessionBusy(id),
            isVirgin: (session: any) => sessionVirgin.isVirgin(session),
        },
        workspacePath: (session: any) => sessionWorkspacePath(session),
        windowWorkspace: () => windowWorkspacePath(),
        isMultiWorkspace: () => isMultiWorkspace(),
        actions: {
            jumpToMessage: (index: any) => jumpToSessionMessage(index),
            switchTo: (id: any, reason: any) => switchSession(id, reason),
            reveal: (id: any, session: any) => sessionListMod.revealSession(id, session),
            setActive: (id: any) => commitSessionSelection(id),
            saveConfig: () => cfgWriter.save(),
            renderList: () => renderSessionList(),
            syncActiveUi: () => syncActiveSessionUI(),
            newNoWorkspace: () => newNoWorkspaceSession(),
            persist: () => persistSessions(),
        },
    });
    // 会话生命周期在 session/ai-session-lifecycle.ts：删会话的十项连带清理收口成 cleanup 端口组（漏一项就是内存残留）；
    // 切换本体仍走 sessionNav。
    const lifecycle = createAISessionLifecycle({
        sessions: {
            list: () => sessionList(),
            current: () => currentSession(),
            byId: (id: any) => sessionById(id),
            activeId: () => activeSessionId(),
            activityOf: (session: any) => sessionActivity(session),
        },
        busy: {
            isBusy: (id: any, opts: any) => isSessionBusy(id, opts),
            turnStarting: (id: any) => startingTurns.has(id),
            compactPreparing: (id: any) => compactPreparationSessionId() === id,
            compactLabel: (id: any) => compactOf(id),
        },
        registry: {
            add: (session: any) => sessionRegistry.add(session),
            removeById: (id: any) => sessionRegistry.removeById(id),
        },
        store: {
            useDisk: () => sessionUseDisk(),
            remove: (id: any) => sessionStore.removeSession(id),
            onError: (error: any) => notifySessionStoreError(error),
            flush: () => (sessionStore && sessionStore.flush ? sessionStore.flush() : null),
        },
        persist: {
            sessions: () => persistSessions(),
            saveConfig: () => cfgWriter.save(),
            queueLog: (session: any) => queueLogSave(session),
        },
        cleanup: {
            approvalRules: (id: any) => commandApprovalRules.delete(id),
            modelNotes: (id: any) => modelNotes.discard(id),
            composerDraft: (id: any) => dropComposerDraft(id),
            prompt: (id: any) => promptSvc.forget(id),
            subAgents: (id: any) => stopSubAgentsOf(id),
            subAgentRecords: (id: any) => dropSubAgentRecordsOf(id),
            desktop: (session: any) => releaseDesktopControl(session),
            queue: (id: any) => clearQueueForSession(id),
            mailbox: (id: any) => noticesMod.dropSession(id),
            hiddenBrowser: (id: any) => (backend.BrowserHiddenRelease ? backend.BrowserHiddenRelease(id) : null),
        },
        ui: {
            flash: (message: any, isError: any) => flash(message, isError),
            renderList: () => renderSessionList(),
            syncActiveUi: () => syncActiveSessionUI(),
            updateComposer: () => updateComposerState(),
            confirm: (text: any, onOk: any, okLabel: any, title: any) => askConfirm(text, onOk, okLabel, title),
            nameDialog: showNameDialog,
            promptFallback: (title: any, value: any) => window.prompt(title, value) as any,
        },
        create: {
            makeWithRoot: () => makeSessionWithRoot(),
            createData: (title: any, opts: any) => createSessionData(title, opts),
            forkMessages: (session: any, index: any) => forkMessages(session, index),
            forkSettings: (session: any) => forkSettings(session),
            viewRoot: () => viewRoot(),
        },
        pending: {
            clearEdit: () => { pendingEdit = null; },
            invalidateSwitch: () => invalidatePendingSwitch(),
        },
        log: (channel: any, id: any, event: any, opts: any) => logActivity(channel, id, event, opts),
        workspace: {
            isMulti: () => isMultiWorkspace(),
            windowPath: () => windowWorkspacePath(),
            pathOf: (session: any) => sessionWorkspacePath(session),
        },
        notices: {flush: (id: any) => flushAgentNotices(id)},
    });
    lifecycle.bind({
        switch: (id: any, reason: any) => switchSession(id, reason),
        setActive: (id: any) => commitSessionSelection(id, undefined, true), // 生命周期改选前已显式作废旧意图
        isUnbound: (session: any) => isUnboundSession(session),
        saveDraft: (id: any) => saveComposerDraft(id),
        loadDraft: (id: any, session: any) => loadComposerDraft(id, session),
        discardVirgin: (session: any) => sessionVirgin.discardIfVirgin(session),
    });
    function newNoWorkspaceSession() { return sessionCreateMod.newNoWorkspaceSession(); }
    function showNewSessionMenu() { return sessionCreateMod.showNewSessionMenu(); }
    function newSessionInWorkspace(group: any) { return sessionCreateMod.newSessionInWorkspace(group); }
    function requestNewSession() { return sessionCreateMod.requestNewSession(); }
    function requestNewSessionHere(anchor: any) { return sessionCreateMod.requestNewSessionHere(anchor); }

    // 分组簿记（phase5 C3 拆到 session/ai-session-groups.js）：设置/筛选/重命名/解散，
    // 会话数组与持久化经 deps getter 注入；创建/切换会话的状态机流程留在宿主。
    const groupsMod = createAISessionGroups({
        sessions: () => sessionList(),
        currentSession: () => currentSession(),
        sessionWorkspacePath: (session: any) => sessionWorkspacePath(session),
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
        ensureLogDir: () => ensureAILogDir(),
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
    // （estimateCurrentTokens / startCompact 等），提前求值会撞 TDZ。宿主状态一律 getter/setter：config 是可变 let；lastBuildAnchor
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
            write: (session: any, scope: any) => permissionState.setScope(session, scope)},
        context: {windowOf: contextWindowOf, tools: (session: any) => toolsTokenEstimate(session),
            estimateCurrent: (...args: Parameters<typeof estimateCurrentTokens>) => estimateCurrentTokens(...args),
            estimateMessages: (...args: Parameters<typeof estimateApiMessagesContext>) => estimateApiMessagesContext(...args)},
        messages: {build: (...args: Parameters<typeof buildApiMessages>) => buildApiMessages(...args), promptTextOf: (id: any) => promptTextOf(id)},
        models: {profileOf, entryOf, pick: subAgentModelPick, pin: pinSessionModel, label: modelRefLabel,
            resolveRef: (ref: any) => resolveModelRefTarget(ref, config.profiles, config.profileGroups)},
        // config = ai-config.json（账号 / 模型 / 阈值）；formatSettings = settings（界面 / 瘦身开关）。
        // 两者是不同对象，别合并：会话自省的「实时瘦身」读的是后者。
        state: {config: () => config, formatSettings: () => settings, storageMode: () => persistence.effectiveMode(),
            anchor: {get: () => lastBuildAnchor, set: (value: any) => { lastBuildAnchor = value; }}},
        activity: () => (typeof opts.activityLog === 'function' ? opts.activityLog() : null),
        // queueLogSave 是函数声明（hoisted）：sessionListMod 构造期就把它当依赖传进来
        persist: {sessions: persistSessions, logSave: (session: any) => queueLogSave(session)},
        // actor='ai' 不闪 user 提示；'值相同不改'、落盘、刷列表、留痕都在 groupsMod 里
        groups: {resolveGroupName: resolveSessionGroupName, applyGroup: (target: any, value: any) => setSessionGroup(target, value, 'ai')},
        registry: {add: (session: any) => sessionRegistry.add(session), remove: (session: any) => sessionRegistry.remove(session)},
        turn: {start: (session: any, message: any, extra: any) => startSessionTurn(session, message, extra),
            stop: (stream: any) => stopGeneration(stream), stream: (id: any) => streamOf(id),
            compactingOf: (id: any) => compactOf(id), canStart: (id: any) => canAutoStartTurn(id).ok,
            isIdle: (target: any) => !streamOf(target && target.id) && !compactRun() && !compactPreparationSessionId(),
            isCompacting: () => !!(compactRun() || compactPreparationSessionId()),
            startCompact: (options: any) => startCompact(options), requestApproval: (...args: Parameters<typeof requestActionApproval>) => requestActionApproval(...args)},
        create: {session: (title: any, sessionOpts: any, baseSession: any) => makeSessionWithRoot(title, sessionOpts, baseSession),
            openPanel: () => open(true), newSession: () => newSession(),
            // 第三参（extra）由 submitText 并进起轮 options：新建会话的 focus 路径靠它带 crossSession 来源标记
            submit: (message: any, extra: any) => submitText(message, null, extra)},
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
            queueItems: () => currentQueueItems(), pendingCount: () => pendingRegistry.size()},
        normalizeOrchestration: (value: any) => normalizeSessionOrchestration(value),
        // 无头续跑（--resume / --fork-session）需要的三个宿主能力：忙判定、跨窗租约、新会话骨架。
        cliTarget: {
            isBusy: (id: any) => isSessionBusy(String(id || '')),
            leaseBusy: async (id: any) => {
                if (!backend.AISessionLeaseStatus) return false;
                const st: any = await backend.AISessionLeaseStatus(String(id || ''));
                return !!(st && st.busy);
            },
            createData: (title: any) => createSessionData(String(title || ''), {}),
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
    const compactLease = {releaseNow: (id: any) => releaseLeaseNow(id), releaseTurn: (id: any, cb: any) => releaseTurnLease(id, cb), releaseFree: (id: any, fn: any, tries: any) => whenSessionLeaseFree(id, fn, tries), ownerLabel: () => leaseOwnerLabel()};
    const compactStore = {ready: () => sessionUseDisk(), whenIdle: (id: any) => sessionStore.whenIdle(id), persist: (x: any) => sessionStore.persistSession(x), sameLogStat: (a: any, b: any) => sessionStore.sameLogStat(a, b), reload: (x: any) => sessionStore.reloadSession(x), archive: (x: any, c: any, sum: any) => sessionStore.archiveSession(x, c, sum)};
    const compactNotices = {note: (t: any, e: any) => showNote(t, e), flash: (t: any, e: any) => flash(t, e), desktop: (o: any) => notifyDesktop(o)};
    const compactQueue = {flush: (id: any) => flushMessageQueue(id), notices: (id: any) => flushAgentNotices(id), allNotices: (o: any) => flushAllAgentNotices(o)};
    const compactPersist = {sessions: () => persistSessions(), logSave: (x: any) => queueLogSave(x), archived: (x: any, m: any) => pushArchivedMessages(x, m)};
    const compactSessions = {current: () => currentSession(), byId: (id: any) => sessionById(id)};
    const compactStreams = {get: (id: any) => streamOf(id)};
    const compactRequestCfg = {forProfile: (p: any, e: any) => configForProfile(p, e), currentTokens: (x: any) => estimateCurrentTokens(x), helperTarget: () => helperModelTarget()};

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
        regenerateLast,
        notifySideChatHosts,
    });
    const startCompact = (...args: Parameters<typeof compactFlow.startCompact>) => {
        // 压缩一开始：按当前状态重画预览（藏起来），记录保留——压缩不改变上一条回复的上下文。
        if (nextSuggestion) nextSuggestion.invalidate('compact');
        return compactFlow.startCompact(...args);
    };
    const finishCompact = (...args: Parameters<typeof compactFlow.finishCompact>) => {
        const result = compactFlow.finishCompact(...args);
        // 压缩结束：若该会话已有建议且输入区空着，重新显示出来。
        if (nextSuggestion) nextSuggestion.sync();
        return result;
    };
    const cancelOneShot = (...args: Parameters<typeof compactFlow.cancelOneShot>) => compactFlow.cancelOneShot(...args);
    const cancelCompactPreparation = (...args: Parameters<typeof compactFlow.cancelCompactPreparation>) => compactFlow.cancelCompactPreparation(...args);
    const settleCompact = (...args: Parameters<typeof compactFlow.settleCompact>) => compactFlow.settleCompact(...args);


    // 发送门禁拦下时的兜底：被拦的轮永远完不成，轮末检查从此不会再跑——不在这里补一脚，会话就卡死在红条上（实测路径：最后一轮
    // error 收尾越过阈值）。输入框里的文字不会被清（onStarted 才清），压缩完成后用户直接再点发送即可。maybeAutoCompact 内部有开关
    // 与阈值判断：自动压缩关着 / 没到阈值都是空操作，所以这里可以无条件调用，不必重复判定。
    function autoCompactOnGateBlocked() {
        const session = currentSession();
        if (!session || !config.autoCompact) return;
        maybeAutoCompact(session);
    }

    // 自动压缩：上下文占用达到 autoCompactThreshold 时触发一次 /compact。
    function maybeAutoCompact(session: any) {
        const target = session || currentSession();
        if (!target) return false;
        if (!config.autoCompact) return false;
        if (anyStreaming() || compactRun()) return false;
        if (target.archivedAt) return false;
        // 用户正在被提问 / 计划待批准时不要抢走 composer
        if (currentPendingAskEntry() || planApprovalMessage(target)) return false;
        if ((target.messages || []).length <= 6) return false;
        const profile = profileOf(target);
        if (!profile) return false;
        const windowSize = contextWindowOf(target);
        if (windowSize <= 0) return false;
        const threshold = compactThresholdOf(config);
        const bundle = promptSvc.textOf(target.id);
        const apiMessages = buildApiMessages(target, null, bundle);
        let tokens = estimateApiMessagesContext(apiMessages, lastBuildAnchor).tokens;
        tokens += toolsTokenEstimate(target);
        if (tokens < windowSize * threshold) return false;
        const c = autoCompactCount.get(target.id) || 0;
        if (c >= 2) {
            const now = Date.now();
            if (takeCompactLoopWarnSlot(now)) {
                try {
                    if (typeof flash === 'function') {
                        flash('上下文已连续自动压缩 ' + c + ' 次仍接近上限，建议开启新会话或减少附件', true);
                    }
                } catch {}
            }
            return false;
        }
        autoCompactCount.set(target.id, c + 1);
        return startCompact({auto: true, session: target});
    }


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
        workspace: {projectRoot: () => aiProjectRoot(), join: (root: any, rel: any) => aiJoinPath(root, rel)},
        files: {readText: (path: any, limit: any) => readTextFile(path, limit)},
        write: {apply: (session: any, toolMessage: any, info: any) => applyWorkspaceWrite(session, toolMessage, info)},
        persist: {sessions: () => persistSessions(), log: (session: any) => queueLogSave(session)},
        ui: {note: (text: any, isError: any) => showNote(text, isError), renderMessages: (keepScroll: any) => renderMessages(keepScroll)},
    });
    function runInitAgentsMd() {
        return initAgentsMd.run();
    }

    // 斜杠命令（阶段 3 拆出：ai-slash.ts；slashState 与输入区共享同一对象）
    const slashMod = createAISlash({
            ui: aiUiPort,
        el,
        slashState,
        positionOverlays,
        // 惰性转发：两别名随输入区域构造于本模块之后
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
        // 斜杠技能补全与调用：listSkills（5s 缓存）、来源标签、附件与直发/排队出口
        listSkills: (...args: Parameters<typeof listSkills>) => listSkills(...args),
        addAttachment: (...args: Parameters<typeof addAttachment>) => addAttachment(...args),
        // 斜杠命令只发正文（第二参 ev 是键盘事件，命令路径没有）——deps 声明也只收 text。
        sendComposerMessage: (text: any) => composerMod.sendComposerMessage(text),
        sendBridgeMessage: (participant, content, replyTo) => sendBridgeMessageFromSession({backend, session: currentSession(), pending: sessionsPending(), participant, content, replyTo}),
        createWorktree: (label: any) => worktreeMod.createForSession(currentSession(), label),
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
                session.summary = null;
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
                    updateComposerState();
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


    function showNote(text: any, isError?: any) {
        if (!el.messages) return;
        // 用户已上滚阅读时不强制拉底（判定胶囊/系统提示出现不该劫持滚动位置）：贴底态才跟随。
        // 判贴底只看 stickBottom——它已按用户手势维护，布局变化（任务清单/审批卡出现）不算上翻
        const stick = stickBottomOn();
        const empty = el.messages.querySelector('.ai-empty');
        if (empty) empty.remove();
        const note = document.createElement('div');
        note.className = 'ai-note' + (isError ? ' error' : '');
        note.textContent = text;
        note.dataset.aiNote = String(nextNoteSeq());
        // 流式状态条（看板娘条）钉在消息区最底：提示插到它之前，别让胶囊掉到看板娘下面
        const bar = el.messages.querySelector('.ai-streaming-bar');
        if (bar) el.messages.insertBefore(note, bar);
        else el.messages.appendChild(note);
        while (el.messages.querySelectorAll('.ai-note').length > 6) {
            const first = el.messages.querySelector('.ai-note');
            if (first) first.remove();
        }
        if (stick) scrollToBottom(true);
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


    // 重读结果的**宿主收尾**：数据部分（合并 / 起轮对象 / 内存领先正文 / 临时会话 /
    // 选择兜底 / 补写）已在持久化控制器里同步完成，这里只做视图与内存治理：
    // 未读清零 → 列表 → 模型下拉 → 会话级 chrome → 顺带淘汰超额水合。
    function applyLoadedSessions(result: any) {
        if (!result || result.status !== 'replaced') return;
        // 磁盘重读会把别处写下的「已完成未查看」带回来，而用户此刻正看着这个会话：
        // 不清掉就会出现「明明在看却一直挂绿点，点一下才恢复」的现象。
        if (isOpen()) {
            const viewing = sessionList().find((session: any) => session.id === activeSessionId());
            if (viewing && viewing.unread) viewing.unread = '';
        }
        renderSessionList();
        renderProfileSelect();
        // 兜底改指后当前会话已换人：会话级 chrome（流式按钮 / 提醒 / 计时 / 隔离芯片）一并统一刷新
        syncActiveSessionUI(true);
        // 重读不再全量水合正文（走 toStubs + overlayHydrated），但内存里残留的已水合会话仍可能超额：顺带收一次。
        scheduleEvict();
    }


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
            if (!result) return;
            if (result.status === 'replaced') applyLoadedSessions(result);
            else if (result.status === 'unchanged') renderSessionList();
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
            if (window.innerWidth < 900 && settings.showSidebar && typeof opts.collapseSidebar === 'function') {
                opts.collapseSidebar();
            }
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
                updateComposerState();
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
            open: (value: any) => open(value),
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
                toggle: () => toggleDesktopControlForCurrent(),
                // 标题胶囊改走这里：打开内容区「桌面控制」标签页（跑马灯仍是立即收回）
                openTab: () => (desktopOpsView ? desktopOpsView.openTabForCurrent() : null),
            },
            togglePlanMode: () => togglePlanMode(),
            showModelPicker: () => showModelPicker(),
            showSessionListMenu: () => showSessionListMenu(),
            // 上下文胶囊 + 弹层共用的手动压缩入口：生成中排队、再点取消（turn 域统一语义）
            startCompact: (options?: any) => turnDomain.requestCompactSmart(options),
            dismissCtxBanner: () => dialogsMod.dismissCtxBanner(),
            archiveSession: (session: any, archived: any) => lifecycle.archiveSession(session, archived),
            showGitMenu: () => showGitMenu(),
            onHeadSearch: typeof opts.onHeadSearch === 'function' ? () => opts.onHeadSearch() : undefined,
        },
        popovers: {
            quota: {
                peek: (profileId: any) => usageQuota().peek(profileId),
                query: (profile: any, event: any) => queryUsageForAccount(profile, event),
                show: (profile: any, snapshot: any, anchor: any) => showUsagePopover(profile, snapshot, anchor),
            },
            statsPop: {
                toggle: (kind: any) => toggleStatsPop(kind),
                elementOf: (kind: any) => statsPopEl(kind),
                hideAll: () => hideStatsPops(),
                openKind: () => usageMod.openStatsPopKind(),
            },
            ctxPop: {toggle: () => toggleCtxPop(), hide: () => hideCtxPop()},
            changesPop: {show: () => showChangesPopover(), hide: () => hideChangesPopover()},
            closeDialog: () => closeAIDialog(),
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
            getScrollLastTop: () => scrollLayout.lastTop(),
            setScrollLastTop: (top: any) => scrollLayout.setLastTop(top),
        },
        showAIEditMenu: (event: any, target: any) => showAIEditMenu(event, target),
        editorCollapse: opts.editorCollapse || {collapse: () => {}, isCollapsed: () => false}, // 缺省兜底仅 float 窗 / 测试用；停靠窗口宿主必传
        // 窗口形态与几何（B15）：函数体在工厂里，主文件只给可变 let 的读写口与宿主重排出口。
        // mode / floatCollapsed / floatSizeBeforeCollapse / drag 都是 let，一律 getter/setter。
        geom: {
            mode: () => mode,
            setMode: (next: any) => { mode = next; },
            settings,
            dockParent,
            overlayParent,
            backend,
            flash: (...args: Parameters<typeof flash>) => flash(...args),
            floatCollapsed: () => floatCollapsed,
            setFloatCollapsed: (next: any) => { floatCollapsed = next; },
            sizeBeforeCollapse: {get: () => floatSizeBeforeCollapse, set: (value: any) => { floatSizeBeforeCollapse = value; }},
            drag: {get: () => drag, set: (value: any) => { drag = value; }},
            cursor: (value: any) => setDragCursor(value),
            saveSettings: () => saveSettings(),
            onLayout: () => onLayout(),
            notifyStructure: () => notifyStructure(),
            positionOverlays: () => positionOverlays(),
            refreshRail: () => refreshSessionRail(),
            stickBottom: () => stickBottomOn(),
            scrollToBottom: (...args: Parameters<typeof scrollToBottom>) => scrollToBottom(...args),
            updateScrollButton: () => updateScrollButton(),
            openPanel: (force: any) => open(force),
            isOpen: () => isOpen(),
            workspaceContext: () => getWorkspaceContext(),
            sessionScopeRoot: (...args: Parameters<typeof sessionScopeRoot>) => sessionScopeRoot(...args),
            side: () => (settings.aiPanelSide === 'left' ? 'left' : 'right'),
            setSide: (next: any) => { settings.aiPanelSide = next; },
        },
    });
    // 窗口形态与几何的出口：上面四个提升转发壳与 init / open 里的调用都指向它。
    const panelWindow = panelDomain.window;

    function bindPanelInteractions() {
        panelDomain.bind();
        // 关窗 / 重载前把还没落盘的会话再冲一次：工具结果、轮次收尾这些消息都是异步追加的，用户刚看到结果就退出时不能只留在内存里
        // （磁盘模式才有意义，legacy 走 localStorage）。留在主文件而不进 panel 工厂：它读的是存储模式与会话加载状态，属持久化策略而非面板绑定。
        window.addEventListener('pagehide', () => {
            for (const id of desktopMod.snapshot().sessions) releaseDesktopControl({id});
            persistence.flushOnPageHide();
        });
        if (el.input) {
            el.input.addEventListener('input', () => {
                resizeInput();
                updateSendState();
                updateSlash();
                // 打字：预测预览与在途请求立即失效（含「输入后删空」——旧建议不能复活）
                if (nextSuggestion) nextSuggestion.invalidate('input');
            });
            el.input.addEventListener('compositionstart', () => {
                inputComposing = true;
                if (nextSuggestion) nextSuggestion.invalidate('composing');
            });
            el.input.addEventListener('compositionend', () => {
                inputComposing = false;
            });
            el.input.addEventListener('keydown', handleComposerKey);
            el.input.addEventListener('keyup', handleComposerKeyUp);
            el.input.addEventListener('paste', handleInputPaste);
            el.input.addEventListener('blur', () => {
                setTimeout(() => {
                    if (document.activeElement !== el.input) hideSlash();
                }, 150);
            });
        }
        if (el.send) el.send.addEventListener('click', (e: any) => submitFromComposer(e));
        // 注意：不能直接传函数引用，click 会把 MouseEvent 当第一个参数（会被当成要停止的流）
        if (el.stop) el.stop.addEventListener('click', () => stopGeneration(undefined, true));
        // 停止按钮悬浮选项（逻辑在 chat/ai-stop-options.js）：依赖走 getter 惰性求值
        if (el.stop) createStopOptions({
            stopBtn: el.stop, stopGeneration: (...a: Parameters<typeof stopGeneration>) => stopGeneration(...a),
            runningBackgroundCountOf: (id: any) => subagentsMod.runningBackgroundCountOf(id),
            currentSessionId: () => (currentSession() || {}).id || '',
            hasLiveStream: () => !!streamOf((currentSession() || {}).id),
        });
    }

    function aiFontFace(id: any) {
        if (!id || id === 'follow') return '';
        const fonts = opts.fonts || {};
        const pick = (list: any, key: any) => {
            const face = (list || []).find((item: any) => item.id === key);
            return face ? face.family : '';
        };
        if (id.startsWith('ui:')) return pick(fonts.latin, id.slice(3));
        if (id.startsWith('mono:')) return pick(fonts.mono, id.slice(5));
        if (id.startsWith('cjk:')) return pick(fonts.cjk, id.slice(4));
        return '';
    }

    function aiChatFontStacks() {
        const fonts = opts.fonts || {};
        const faces = (list: any) => list || [];
        const uiEn = (faces(fonts.latin).find((face: any) => face.id === settings.uiFont) || {}).family || '"Inter"';
        const editorEn = (faces(fonts.mono).find((face: any) => face.id === settings.editorFontFamily) || {}).family || uiEn;
        const uiCjk = (faces(fonts.cjk).find((face: any) => face.id === settings.uiCjkFont) || {}).family || '"Microsoft YaHei UI", "微软雅黑"';
        const en = aiFontFace(settings.aiChatFontEn) || uiEn;
        const cjk = aiFontFace(settings.aiChatFontCjk) || uiCjk;
        const code = aiFontFace(settings.aiChatCodeFont) || editorEn;
        return {
            chat: en + ', ' + cjk + ', sans-serif',
            code: code + ', ' + cjk + ', monospace',
        };
    }

    function syncChatFontControls() {
        const value = aiClampInt(settings.aiChatFont, 10, 32, 14);
        if (opt.chatFont) (opt.chatFont as HTMLInputElement).value = String(value);
        if (opt.chatFontVal) (opt.chatFontVal as HTMLInputElement).value = String(value);
    }

    function scheduleFontSave() {
        if (fontSaveTimer) clearTimeout(fontSaveTimer);
        fontSaveTimer = setTimeout(() => {
            fontSaveTimer = 0;
            saveSettings();
        }, 300);
    }

    function setAIChatFont(value: any, options: any) {
        const next = aiClampInt(value, 10, 32, 14);
        const current = aiClampInt(settings.aiChatFont, 10, 32, 14);
        if (next !== current) {
            settings.aiChatFont = next;
            applyPanelSettings();
            syncChatFontControls();
        }
        if (options && options.deferSave) scheduleFontSave();
        else saveSettings();
    }

    function applyPanelSettings() {
        if (!panel) return;
        applyPanelSide();
        const font = aiClampInt(settings.aiChatFont, 10, 32, 14);
        panel.style.setProperty('--ai-chat-font', font + 'px');
        const stacks = aiChatFontStacks();
        panel.style.setProperty('--ai-chat-font-family', stacks.chat);
        panel.style.setProperty('--ai-chat-code-font', stacks.code);
        const thinking = settings.aiShowThinking !== false;
        const usage = settings.aiShowUsage !== false;
        const widgets = settings.aiInlineWidgets !== false;
        panel.classList.toggle('ai-assistant-card', settings.aiAssistantCard === true);
        // 过程步骤样式：只切面板级 class（分组容器 .ai-chain 两种样式共用，样式本身全在 CSS 里），
        // 不触发重绘——重绘会重启正在跑的 spinner 相位。
        panel.classList.toggle('ai-tool-chain-quote', settings.aiToolChainStyle === 'quote');
        const changed = lastApplied.thinking !== thinking || lastApplied.usage !== usage ||
            lastApplied.widgets !== widgets;
        lastApplied = {font, thinking, usage, widgets};
        if (changed && isOpen()) renderMessages(true);
        updateSendState();
        positionOverlays();
        // 额度胶囊是全局外显开关：设置变化后立即按新开关显示 / 隐藏
        renderQuotaPill();
        // 导航滑轨开关 / 面板宽度变化后重绘显隐与刻度（设置变更统一入口）
        refreshSessionRail();
        // 注入开关 / 输出语言等设置变化会影响系统提示词：面板可见时按节流重建估算。
        refreshSystemPromptEstimate(false);
    }

    // ---------- 底部 composer 接管：提问 / 计划批准 ----------

    // 待办查找一律带会话：多宿主之后「待办属于哪个视图」必须由调用方指定，否则支线标签页的接管区会显示母会话的待审批项——
    // 在 A 会话的视图里批准 B 会话的写操作。无参调用 = 面板当前会话，与改动前逐字节等价。
    function pendingSessionOf(sessionId: any) {
        return sessionId ? sessionById(sessionId) : currentSession();
    }

    function currentSystemTakeoverEntry(sessionId: any) {
        const session = pendingSessionOf(sessionId);
        if (!session) return null;
        return systemTakeoverHost.pick(session.id);
    }

    // 提问的在途请求归窗口服务；这里只保留旧的查询口径——无参取当前会话、显式 id 按
    // **存活会话对象**匹配（同 id 的 stub 与已水合对象不是同一个宿主），同一会话取第一条。
    function currentPendingAskEntry(sessionId?: any) {
        const session = pendingSessionOf(sessionId);
        if (!session) return null;
        for (const record of askFacade.records()) {
            const subject = record.subject || {};
            if (subject.session === session && record.ask && record.ask.state === 'pending') {
                return askFacade.viewOf(record);
            }
        }
        return null;
    }

    function currentPendingEnvEntry(sessionId: any) {
        const session = pendingSessionOf(sessionId);
        if (!session) return null;
        for (const entry of pendingRequests.envCreationValues()) {
            if (entry.session === session && entry.toolMessage && entry.toolMessage.envAsk && entry.toolMessage.envAsk.state === 'pending') return entry;
        }
        return null;
    }

    function currentPendingApprovalEntry(sessionId: any) {
        const session = pendingSessionOf(sessionId);
        if (!session) return null;
        for (const entry of pendingRegistry.values()) {
            if (entry.session === session && entry.toolMessage && entry.approval && entry.approval.state === 'pending') return entry;
        }
        return null;
    }

    // renderApprovalTakeover 审批接管：写文件 / 终端命令的待审批项直接在 composer 位置展开， 消息流里只留一条「等待审批…」占位。
    // 这样 diff 可以吃满可用高度， 「放弃 / 应用」固定在底部操作条，不会被长 diff 推到视野外。
    // 审批接管卡的临时收起状态：仅影响显示，不取消审批； 换一条审批或决定后自动复位
    let approvalTakeoverKey = '';
    let approvalTakeoverCollapsed = false;

    // ---- 补丁审批（propose_patch） ----
    // 与 write_file 共用 pendingApprovals 通道，但卡片是多文件 + 模式选择 + 逐文件勾选；
    // 执行体、熔断表与结果文案都在 tools/ai-patch-exec.ts。

    // 编排审批（计划 / 控制）共用 composer 接管通道；editor 由 orchestration 域提供。
    function requestOrchestrationApproval(session: any, toolMessage: any, editor: any, mode: any) {
        if (!session || !toolMessage || !editor) {
            return Promise.resolve({approved: false, error: '缺少编排审批上下文'});
        }
        if (toolHalted(toolMessage)) return Promise.resolve({approved: false, cancelled: true});
        const isControl = mode === 'control';
        const approval = {
            state: 'pending',
            kind: 'orchestration',
            mode: isControl ? 'control' : 'plan',
            tool: isControl ? 'orchestration_control' : 'orchestration_plan',
            title: editor.title || (isControl ? '编排控制' : '编排计划审批'),
            summary: editor.subtitle || '',
            sessionId: session.id,
        };
        orchestrationApprovals.set(toolMessage.toolCallId, editor);
        return registerPendingApproval(session, toolMessage, approval,
            (session.title || '会话') + ' · ' + (isControl ? '编排控制待确认' : '编排计划待批准')
            + (editor.subtitle ? '：' + editor.subtitle : ''));
    }

    // 输入区接管卡（阶段 3 拆出：ai-takeover.js；approvalTakeover* / dismissedPlanApproval / stickBottom 经访问器读写）
    const takeoverMod = createAITakeover({
            ui: aiUiPort,
        el,
        flash,
        openPath,
        // 计划卡「查看完整计划」：已批准开 .cadt/plan/ 的真文件（缺了补写），未批准开虚拟只读预览
        openPlan,
        compactOf,
        currentSession,
        currentScopeOf,
        persistSessions,
        decideApproval,
        decideEnvCreation,
        currentPendingApprovalEntry,
        currentPendingAskEntry,
        currentPendingEnvEntry,
        currentSystemTakeoverEntry,
        systemTakeoverHost,
        refreshToolWrap,
        projectRulesPath,
        lastAssistantIndex,
        scrollToBottom,
        setScope,
        // 提问的三个写口已归窗口服务（B21），宿主只交薄转发；submit 返回 false 只可能来自「一题都没答」（已结算的卡片不会再调它）。
        skipAsk: (entry: any) => askFacade.skip(entry),
        submitAskAnswers: (entry: any, answers: any) => {
            if (!askFacade.submit(entry, answers)) flash('请至少回答一个问题', true);
        },
        askCountdownText,
        toggleAskPause: (entry: any) => askFacade.togglePause(entry),
        // 未提交草稿归服务（主面板与支线共享同一份），卡片只读活引用。
        draftOf: (entry: any) => askFacade.draftOf(entry),
        streamOf,
        positionOverlays,
        // 消费方（ai/chat/ai-takeover.ts）只调 set / get，这里给的就是这对方法的窄门面，按 Map 声明处断言。
        pendingApprovals: {set: (key: any, entry: any) => pendingRegistry.register(key, entry), get: (key: any) => pendingRegistry.get(key)} as any,
        getOrchestrationApproval: (toolMessage: any) => (toolMessage && orchestrationApprovals.get(toolMessage.toolCallId)) || null,
        AI_CHEVRON_SVG,
        renderMarkdown,
        // 惰性转发：渲染别名构造于本模块之后（工具卡 / 消息队列互引）
        renderDiffInto: (...args: Parameters<typeof renderDiffInto>) => renderDiffInto(...args),
        renderMessageQueue: (...args: Parameters<typeof renderMessageQueue>) => renderMessageQueue(...args),
        renderSessionList,
        getApprovalTakeoverKey: () => approvalTakeoverKey,
        setApprovalTakeoverKey: (value: any) => { approvalTakeoverKey = value; },
        getApprovalTakeoverCollapsed: () => approvalTakeoverCollapsed,
        setApprovalTakeoverCollapsed: (value: any) => { approvalTakeoverCollapsed = value; },
        getDismissedPlanApproval: () => dismissedPlanApproval,
        setDismissedPlanApproval: (value: any) => { dismissedPlanApproval = value; },
        getStickBottom: () => stickBottomOn(),
        // 惰性转发：toolMeta / acceptPlan 别名随工具卡模块构造于其后
        toolMeta: (...args: Parameters<typeof toolMeta>) => toolMeta(...args),
        acceptPlan: (...args: Parameters<typeof acceptPlan>) => acceptPlan(...args),
        // 补丁审批的等待提醒（补丁在 ai-takeover.js 里自行登记，走同一条提醒口径）
        notifyWaiting: (...args: Parameters<typeof markWaitingOnUser>) => markWaitingOnUser(...args),
    });
    const requestPatchApproval = (...args: Parameters<typeof takeoverMod.requestPatchApproval>) => takeoverMod.requestPatchApproval(...args);
    const renderPatchApprovalBody = (...args: Parameters<typeof takeoverMod.renderPatchApprovalBody>) => takeoverMod.renderPatchApprovalBody(...args);
    // 未批准的计划不再补落盘（预览走 openPlanFile 的虚拟只读分支），直接转发。
    const updateComposerTakeover = (...args: Parameters<typeof takeoverMod.updateComposerTakeover>) => takeoverMod.updateComposerTakeover(...args);
    const planApprovalMessage = (...args: Parameters<typeof takeoverMod.planApprovalMessage>) => takeoverMod.planApprovalMessage(...args);
    const planApprovalKey = (...args: Parameters<typeof takeoverMod.planApprovalKey>) => takeoverMod.planApprovalKey(...args);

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
    // 输入区与附件域（阶段 3 拆出：ai-composer.js；attachments 随域迁入，attachSeq 经 nextAttachSeq 取号）。通用附件只读预览：
    // 输入区 file chip / 已发送附件卡片 / 原地编辑 chip 共用。规则：粘贴文本且已落盘 → 按 path 读全文（content 只是给模型的说明）；
    // 其余有 content 的 → 直接展示 content（≤64KB 的附件正文随消息走）；只有 path 的 → 按 path 读。任何读取失败都明确提示，不静默打开空白页。
    const openAttachmentDoc = async (item: any) => {
        if (typeof openVirtualDoc !== 'function' || !item) return;
        const name = item.label || (String(item.path || '').split(/[\\/]/).pop()) || '附件';
        const pastedPath = String(item.path || '').replace(/\\/g, '/');
        // 新消息带 source='paste'；旧消息没有该字段，但粘贴落盘路径都在 .cadt/tmp/paste/ 下，
        // 按路径特征也能认出来——否则旧消息只会展示给模型的说明文本，看不到真正正文。
        const isPastedFile = item.source === 'paste' || /\.cadt\/tmp\/paste\//.test(pastedPath);
        const needPath = !!item.path && (isPastedFile || !item.content);
        if (!needPath) {
            // 元素附件优先展示用户口径摘要（preview）；content 是给模型的上下文，
            // 带「这是外部站点：只能解释…」这类指令与整段 HTML，直接开给用户看是噪声。
            const content = aiTextOf(item.preview) || aiTextOf(item.content);
            if (!content) {
                flash('这条附件没有可预览的正文', true);
                return;
            }
            openVirtualDoc(name, content, {readOnlyFixed: true, viewKind: 'document'});
            return;
        }
        let read: any;
        try {
            read = await readTextFile(item.path, null);
        } catch (e) {
            // >10MB 是预览闸（文件还在），不能误导用户去清缓存；其余才是文件缺失/损坏。
            const coded = e as {code?: string};
            if (coded && coded.code === 'large') {
                flash('附件超过 10MB，无法在预览中打开：' + item.path +
                    '\n（可用 read_file 按行查看，或用外部编辑器打开）', true);
            } else {
                // .cadt/tmp/paste/ 会被一键清缓存回收，落盘附件可能已不存在——必须说清楚， 不能静默失败让用户以为「点了没反应」。
                flash('附件文件已不存在或无法读取：' + item.path +
                    '\n（临时粘贴目录 .cadt/tmp/paste 可能已被清理）', true);
            }
            return;
        }
        openVirtualDoc(name, aiTextOf(read && read.text), {readOnlyFixed: true, viewKind: 'document'});
    };

    // 只构造一次、从不重新赋值：这是模块句柄不是可变状态（原写成 let 属误分类）。
    const composerMod = createAIComposer({
            ui: aiUiPort,
        el,
        backend,
        compactOf,
        currentSession,
        flash,
        getSelection,
        getWorkspaceContext,
        listSkills,
        pickFiles,
        readTextFile,
        readVideoFile: (...args: Parameters<typeof toolsFunctions.readVideoFile>) => toolsFunctions.readVideoFile(...args),
        settings,
        showContextMenu,
        showImagePreview: (item: any) => showImagePreview(item),
        showNote,
        syncStreamView,
        // 与起轮内核同源的直发门禁：忙 / 压缩准备中 / 正文重读中。少判一维就会出现
        // 「生成中按 Enter 被顶回输入区并提示该会话正忙」（见 ai-composer 的 isTurnBlocked）。
        isTurnBlocked: (id: any) => {
            const key = String(id || '');
            return isSessionBusy(key, {includeCompactStarting: true}) || isSessionReloading(key);
        },
        // 双击 Esc 停止生成（ai-composer.js）：惰性转发，与停止按钮同一条路径
        stopGeneration: (...args: Parameters<typeof stopGeneration>) => stopGeneration(...args),
        hideSlash,
        // 方向键移动斜杠补全选中：只换高亮 + 容器内滚动跟随（不重建列表）
        moveSlashSelection: (...args: Parameters<typeof slashMod.moveSlashSelection>) => slashMod.moveSlashSelection(...args),
        runSlashCommand,
        handleSlashText,
        // 惰性转发：queueMod 构造于本模块之后（composer 提交流与队列互引）
        enqueueComposerMessage: (...args: Parameters<typeof queueMod.enqueueComposerMessage>) => queueMod.enqueueComposerMessage(...args),
        interjectComposerMessage: (...args: Parameters<typeof queueMod.interjectComposerMessage>) => queueMod.interjectComposerMessage(...args),
        preemptComposerMessage: (...args: Parameters<typeof queueMod.preemptComposerMessage>) => queueMod.preemptComposerMessage(...args),
        entryOf,
        imageLimits,
        // 超长粘贴落盘：写到工作区 .cadt/tmp/paste/（无工作区时退化为截断附件）
        getScopeRoot,
        // 排队消息的读写一律经队列模块（所有权在 ai-message-queue.js，阶段 A 迁移）
        queue: {
            enqueue: (...args: Parameters<typeof queueMod.enqueueItem>) => queueMod.enqueueItem(...args),
            itemsForSession: (...args: Parameters<typeof queueMod.itemsForSession>) => queueMod.itemsForSession(...args),
            indexOfItem: (...args: Parameters<typeof queueMod.indexOfItem>) => queueMod.indexOfItem(...args),
            removeItem: (...args: Parameters<typeof queueMod.removeItem>) => queueMod.removeItem(...args),
        },
        slashState,
        submitText,
        // 停止后暂停态：直发成功起轮时解除（队列侧在用户主动排队 / 插话时也会解除）
        clearPause: (id: any) => queueMod.clearPause(id),
        nextAttachSeq: () => ++attachSeq,
        // 排队/插话/抢占消费输入后作废会话草稿（防切回会话时复活出已排队文本）
        dropComposerDraft: (sessionId: any) => dropComposerDraft(sessionId),
        // 引用卡片点击开全文：复用主窗只读虚拟文档标签
        openVirtualDoc,
        // 路径引用 chip 点击跳源文件行列（主窗 openTargets；浮窗未注入时降级）
        openTargets: openTargets ? (targets: any) => openTargets(targets) : undefined,
        // 附件 chip 点击开只读预览（与已发送卡片 / 编辑区共用）
        openAttachmentDoc,
        // 预测下一句：Tab 采纳走协调器终检；输入 / 附件 / 发送变化即作废
        suggestion: nextSuggestion,
        // 展开编辑出口：浮窗无内容区时 outlet 为 null，composer 内部判空不打开
        openComposerExpandTab: (spec: any) => (openComposerExpandTabOutlet ? openComposerExpandTabOutlet(spec) : null),
        // 输入区正文变化：转发给该会话的展开页对账（正文未变时是空操作，不会回声）
        notifyComposerExpandPage: (sessionId: string) => composerExpand.notifyHosts(sessionId),
    });
    // 打字增行（composer 自动长高）不经过任何渲染路径：input 事件带一次刷新。defer 到本轮事件循环末尾——事件接线函数里的 resizeInput
    // 监听注册得更晚，同步调用会量到长高前的堆叠区；贴底时顺带把末条消息保持可见。
    if (el.input) {
        el.input.addEventListener('input', () => {
            setTimeout(() => {
                positionOverlays();
                if (stickBottomOn()) scrollToBottom(false);
            }, 0);
        });
    }
    const renderAttachments = () => composerMod.renderAttachments();
    const addAttachment = (...args: Parameters<typeof composerMod.addAttachment>) => composerMod.addAttachment(...args);
    const showAIEditMenu = (...args: Parameters<typeof composerMod.showAIEditMenu>) => composerMod.showAIEditMenu(...args);
    const attachPath = (...args: Parameters<typeof composerMod.attachPath>) => composerMod.attachPath(...args);
    const attachElement = (...args: Parameters<typeof composerMod.attachElement>) => composerMod.attachElement(...args);
    const attachImageDataUrl = (...args: Parameters<typeof composerMod.attachImageDataUrl>) => composerMod.attachImageDataUrl(...args);
    const attachSelection = (...args: Parameters<typeof composerMod.attachSelection>) => composerMod.attachSelection(...args);
    const referencePath = (...args: Parameters<typeof composerMod.referencePath>) => composerMod.referencePath(...args);
    const referenceSelection = (...args: Parameters<typeof composerMod.referenceSelection>) => composerMod.referenceSelection(...args);
    const addMessageQuote = (...args: Parameters<typeof composerMod.addMessageQuote>) => composerMod.addMessageQuote(...args);
    const attachFilesDialog = (...args: Parameters<typeof composerMod.attachFilesDialog>) => composerMod.attachFilesDialog(...args);
    const attachPaths = (...args: Parameters<typeof composerMod.attachPaths>) => composerMod.attachPaths(...args);
    const showSkillPicker = (...args: Parameters<typeof composerMod.showSkillPicker>) => composerMod.showSkillPicker(...args);
    const attachSkillByName = (...args: Parameters<typeof composerMod.attachSkillByName>) => composerMod.attachSkillByName(...args);
    const resizeInput = (...args: Parameters<typeof composerMod.resizeInput>) => composerMod.resizeInput(...args);
    const submitFromComposer = (...args: Parameters<typeof composerMod.submitFromComposer>) => composerMod.submitFromComposer(...args);
    const handleComposerKey = (...args: Parameters<typeof composerMod.handleComposerKey>) => composerMod.handleComposerKey(...args);
    const handleComposerKeyUp = (...args: Parameters<typeof composerMod.handleComposerKeyUp>) => composerMod.handleComposerKeyUp(...args);
    const currentQueueItems = (...args: Parameters<typeof composerMod.currentQueueItems>) => composerMod.currentQueueItems(...args);
    const captureComposerMessage = (...args: Parameters<typeof composerMod.captureComposerMessage>) => composerMod.captureComposerMessage(...args);
    const editQueuedMessage = (...args: Parameters<typeof composerMod.editQueuedMessage>) => composerMod.editQueuedMessage(...args);
    const handleInputPaste = (...args: Parameters<typeof composerMod.handleInputPaste>) => composerMod.handleInputPaste(...args);
    const attachCurrentFile = (...args: Parameters<typeof composerMod.attachCurrentFile>) => composerMod.attachCurrentFile(...args);
    const pickAttachmentFiles = (...args: Parameters<typeof composerMod.pickAttachmentFiles>) => composerMod.pickAttachmentFiles(...args);
    const attachmentItemsFromClipboard = (...args: Parameters<typeof composerMod.attachmentItemsFromClipboard>) => composerMod.attachmentItemsFromClipboard(...args);
    const attachmentsFromDataTransfer = (...args: Parameters<typeof composerMod.attachmentsFromDataTransfer>) => composerMod.attachmentsFromDataTransfer(...args);
    const getAttachments = () => composerMod.getAttachments();
    const setAttachments = (value: any) => composerMod.setAttachments(value);

    // 等待原语（ai-inbox-wait.js）：wait_agent 等「自己下一步的新输入」，不再指向具体子代理。三个入队方 notify 它——会话信箱
    // （ai-agent-notices）、子代理收件箱（ai-subagents）、用户插话/排队（ai-message-queue）。这里只持有单例，语义与接线分在各域模块内。
    const inboxWaiters = createInboxWaiters();

    // 消息排队 / 插话（阶段 3 拆出：ai-message-queue.js；队列状态与所有权都在该模块内部，
    // attachments / dismissedPlanApproval / stream 经访问器读写）
    const queueMod = createAIMessageQueue({
            ui: aiUiPort,
        el,
        inboxWaiters,
        streams,
        flash,
        notifyFailure,
        positionOverlays,
        compactOf,
        currentSession,
        syncStreamView,
        currentQueueItems: (): QueueItem[] => currentQueueItems() as QueueItem[],
        planApprovalMessage,
        editQueuedMessage,
        captureComposerMessage,
        handleSlashText,
        stopGeneration,
        hasPendingAsk: (id: any) => askFacade.hasPending(id),
        getAttachments: () => composerMod.getAttachments(),
        getDismissedPlanApproval: () => dismissedPlanApproval,
        setDismissedPlanApproval: (value: any) => { dismissedPlanApproval = value; },
        getStream: () => stream,
        // 视频 steer 的协议门禁与正常发送同源（startSessionTurn 的 video_protocol 预检）。
        videoSteerAllowed: (session: any) => modelVideoInputEnabled(profileOf(session), entryOf(session)),
        // 排队消息走会话级内核起轮（所有会话同一条路径）：目标会话 / 起轮内核 / 未读标记
        // / 失败文案单一来源，见 ai-message-queue.js 的 dispatchQueuedItem。
        sessionById,
        startSessionTurn,
        setSessionUnread,
        // 起轮失败的文案（与手动发送同一张表）：队列冲刷在 queued 语境下说「留在队列」，
        // 非当前会话再带上会话名，让用户认出是哪个会话的队列。
        describeTurnFailure: (result: any, session: any) => {
            const cur = currentSession();
            const isCurrent = !!(cur && session && cur.id === session.id);
            return turnStartFailureText(result, {
                queued: true,
                sessionTitle: isCurrent ? '' : (session && session.title),
            });
        },
        // 队列消息被内核预检拦下（over_budget）时兜底触发一次自动压缩腾地方——
        // 与手动路径 autoCompactOnGateBlocked 对称；压缩完成后 flushMessageQueue 自动重发。
        onQueueOverBudget: (session: any) => { maybeAutoCompact(session); },
    });
    const renderMessageQueue = () => { queueMod.renderMessageQueue(); updateMailboxChip(); };
    // ---------- 信箱胶囊（头部 #ai-chip-queue）----------
    // 只列当前会话已排入信箱、等轮边界注入的通知（子代理回执 / 提问、后台命令与终端退出、会话间投递、计时唤醒）；
    // 运行中但没到点的计时器不算——它还没产生消息，由计时胶囊负责。角标与弹层同源，切会话时重算。
    const mailboxView = createAIMailboxView({
        el,
        notices: {listPending: () => noticesMod.listPending()},
        session: {current: () => currentSession(), byId: (id: any) => sessionById(id)},
        setChipCount: (chip: any, count: any, level: any) => setChipCount(chip, count, level),
        popKind: () => chipsPopKind,
        renderPop: (kind: any) => renderChipsPop(kind),
        hidePop: () => hideChipsPop(),
        switchSession: (id: any, reason: any) => switchSession(id, reason),
    });
    function updateMailboxChip() {
        return mailboxView.updateChip();
    }
    function renderMailboxPopInto(host: any) {
        return mailboxView.renderInto(host);
    }

    if (el.chipQueue) {
        const iconEl = el.chipQueue.querySelector('.ai-chip-icon');
        if (iconEl) iconEl.innerHTML = iconSvg('list', 13);
        el.chipQueue.addEventListener('click', () => toggleChipsPop('mailbox', el.chipQueue));
    }
    const enqueueComposerMessage = (...args: Parameters<typeof queueMod.enqueueComposerMessage>) => queueMod.enqueueComposerMessage(...args);
    const interjectComposerMessage = (...args: Parameters<typeof queueMod.interjectComposerMessage>) => queueMod.interjectComposerMessage(...args);
    const preemptComposerMessage = (...args: Parameters<typeof queueMod.preemptComposerMessage>) => queueMod.preemptComposerMessage(...args);
    const flushMessageQueue = (...args: Parameters<typeof queueMod.flushMessageQueue>) => queueMod.flushMessageQueue(...args);
    const clearQueueForSession = (...args: Parameters<typeof queueMod.clearQueueForSession>) => queueMod.clearQueueForSession(...args);

    function updateComposerState() {
        renderProfileSelect();
        updateScopeUI();
        updateSendState();
        updateContextCount();
        updateSlash();
        updateComposerTakeover();
        renderMessageQueue();
    }

    // ---------- 初始化 ----------

    function init() {
        // 会话还没从磁盘读出来时不要替用户决定「当前会话」：占位列表的第一项不是上次打开的
        // 会话，写进 activeSessionId 会造成启动瞬间串台（真正的会话要等读盘完成才出现）。
        if (!sessionsPending() && (!activeSessionId() || !sessionList().some((s: any) => s.id === activeSessionId()))) {
            setActiveSessionId(sessionList()[0].id);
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
        getSessions: () => sessionList(),
        sessionById,
        currentSession,
        createSessionData: createSessionData as any,
        persistSessions,
        switchSession,
        renderSessionList,
        setDraft: setComposerDraft,
        deliverAgentNotice,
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
        backend,
        flash,
        mcp: () => mcpMod,
        mcpSettings: () => mcpSettingsMod,
        // externalToolsConfig / desktopAvail 是 let（用户改动要立刻生效）：getter 保活，不拍快照
        externalToolsConfig: () => externalToolsConfig,
        desktopAvail: () => desktopAvail,
        desktopInstalledCount: () => desktopMod.installedCount(),
        requestCommandApproval: (...args: Parameters<typeof requestCommandApproval>) => requestCommandApproval(...args),
        currentScopeOf: (...args: Parameters<typeof currentScopeOf>) => currentScopeOf(...args),
        sessionById: (...args: Parameters<typeof sessionById>) => sessionById(...args),
        // 闭包函数，bare 引用即活引用（B11 口径沿用）
        aiResolveScopePath,
        getAIAppDir,
        approvedReadRoots: () => config.approvedReadRoots,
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
            cognitionWorkspace: () => cognitionWorkspace(),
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
            externalConfig: () => externalToolsConfig,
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
    });

    // 子代理域（阶段 3 拆出：ai-subagents.js）＋ 会话信箱（ai-agent-notices.js）：装配在 compose/agent-factory.ts（组合工厂 B6），
    // 端口按宿主能力分组（session / inbox / spawn / tree / hud / tools）。可变状态一律 getter 读活值；跨域能力（toolCardsMod 的增强链与
    // toolMeta）由这里的惰性箭头转发——工厂不 import 别域（compose-boundary 守卫 ①）。
    const agentDomain = createAgentDomain({
        el, panel, backend, ui: aiUiPort, flash,
        session: {
            currentSession, sessionById, persistSessions, isOpen, streamOf, compactOf, setSessionUnread,
            ensureSessionLoaded, getSessions: () => sessionList(), getPendingEdit: () => pendingEdit,
            queueItemsOf: (id: any) => queueMod.itemsForSession(id), auditStore: () => sessionStore,
        },
        inbox: {
            inboxWaiters, canAutoStartTurn, startSessionTurn, notifyDesktop, logFrontend,
            onOverBudget: (session: any) => maybeAutoCompact(session),
            workspaceKeyOf: (value: any) => aiWorkspaceKey(typeof value === 'string' ? value : sessionWorkspacePath(value)),
            onChanged: () => updateMailboxChip(),
        },
        spawn: {
            getScopeRoot, requestActionApproval, openTermTab, executeTool, flushToolImages, buildApiMessages,
            newAssistantMessage, configForProfile, subAgentConfigFor, subAgentModelTarget, subAgentModelPick,
            subAgentModelChoices,
            // 后台浏览器行点击 → 在内容区可见标签页打开地址（悬浮窗没有内容区，注入 null 后点击提示降级）
            openBrowserTab: !openBrowserTab || window.__aiFloatWindow ? null : (url: string) => openBrowserTab(url),
            // 会话自己的浏览器标签页：切到内容区查看 / 关闭 / 撤销后台授权。
            // 有 doc 的标签页直接切过去；mode=background 的实例没有 doc，由宿主适配成可见标签页。
            activateBrowserTab: window.__aiFloatWindow ? null : (showBrowserTab
                ? (tabId: string, info?: any) => showBrowserTab(tabId, info)
                : (tabId: string) => runHostAppAction('activate_tab', {id: tabId})),
            closeBrowserTab: window.__aiFloatWindow ? null : (closeBrowserTab
                ? (tabId: string) => closeBrowserTab(tabId)
                : (tabId: string) => runHostAppAction('close_browser_tab', {id: tabId})),
            revokeBrowserGrant: (sessionId: string) => {
                const target = sessionById(String(sessionId || ''));
                if (!target) return Promise.reject(new Error('会话不存在或已删除'));
                target.browserBackgroundGrant = false;
                persistSessions();
                return Promise.resolve();
            },
            // HUD 关闭会话标签页后清掉绑定：否则每 3s 会拿失效 id 反复查 BrowserState
            forgetBrowserTab: (sessionId: string) => {
                const target = sessionById(String(sessionId || ''));
                if (!target) return Promise.resolve();
                target.browserTabId = '';
                target.browserTabAdopted = false;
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
            getConfig: () => config, getBuildAnchor: () => lastBuildAnchor,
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
        enabled: () => externalToolsConfig.bridgeMailboxEnabled === true,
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
    const updateHeadHud = (...args: Parameters<typeof subagentsMod.updateHeadHud>) => subagentsMod.updateHeadHud(...args);
    const hideChipsPop = (...args: Parameters<typeof subagentsMod.hideChipsPop>) => subagentsMod.hideChipsPop(...args);
    const renderChipsPop = (...args: Parameters<typeof subagentsMod.renderChipsPop>) => subagentsMod.renderChipsPop(...args);
    const toggleChipsPop = (...args: Parameters<typeof subagentsMod.toggleChipsPop>) => subagentsMod.toggleChipsPop(...args);
    const mountAgentView = (...args: Parameters<typeof subagentsMod.mountAgentView>) => subagentsMod.mountAgentView(...args);
    const unmountAgentView = (...args: Parameters<typeof subagentsMod.unmountAgentView>) => subagentsMod.unmountAgentView(...args);
    const mountTeamView = (...args: Parameters<typeof subagentsMod.mountTeamView>) => subagentsMod.mountTeamView(...args);
    const unmountTeamView = (...args: Parameters<typeof subagentsMod.unmountTeamView>) => subagentsMod.unmountTeamView(...args);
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
            settings, getScopeRoot,
            currentSession, currentScopeOf, persistSessions, renderMessages,
            submitText, streamOf, updateScopeUI,
            addCommandApprovalRule, appendActions,
            renderPatchApprovalBody, renderPendingApprovalPlaceholder, renderThinkBody,
            aiThinkKey, aiThinkLabel, resolveAIImages: (root: any) => imageViews.resolve(root), enhanceAIFileRefs, toggleThink,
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
    const bootState = {done: false};
    function boot() {
        if (bootState.done) return;
        bootState.done = true;
        // 首批会话由持久化控制器同步准备（旧缓存 + 空列表兜底），磁盘真源随后由 whenSessionsReady 替换。
        initSessionList(persistence.loadInitialSessions());
        init();
        whenConfigReady();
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
        resolveWithinRoot: (root: any, rel: any) => resolveWithinRoot(root, rel),
        appDataAccessVerdict: (kind: any, path: any, appDir: any, scope: any, opts: any) => appDataAccessVerdict(kind, path, appDir, scope, opts),
        appDataDir: () => getAIAppDir(),
        readTextFile: (path: any, encoding: any) => readTextFile(path, encoding),
        missingFileHint: (err: any, inputPath: any, absPath: any, opts: any) => missingFileHint(err, inputPath, absPath, opts) as any,
        readWindowOf: (text: any, win: any) => readWindowOf(text, win),
        normalizeReadWindow: (input: any) => normalizeReadWindow(input),
        dirTreeLines: (children: any) => renderDirTreeText(children),
        humanSizeBytes: (size: any) => humanSizeBytes(size),
        normalizeSearchOptions: (input: any) => normalizeSearchOptions(input),
        filterSearchResult: (result: any, pattern: any, rootNorm: any, globMatch: any) => filterSearchResult(result, pattern, rootNorm, globMatch),
        globMatchPath,
        formatSearchAnswer: (result: any, opts: any, ctx: any) => formatSearchAnswer(result, opts, ctx),
        normalizePath: (path: any) => aiNormalizePath(path),
    });
    const execMemberTool = (name: any, argsJson: any, workspace: any) => groupMemberTools.execMemberTool(name, argsJson, workspace);


    // 三个会话 / 工作区只读查询（bridge*）、会话命令、新建命令与编排执行会话这四组的装配，都在上文的 createSessionActionsDomain
    // （compose/session-actions-factory.ts，B4）。构造点在返回对象之前即可（模块只读不写状态、事实全部调用时现取），因此统一提前装配。

    return {
        // 第二段启动（渲染 / 读盘 / 订阅）：构造期不调用，由宿主在装配完成后触发。
        boot,
        toggle,
        open,
        isOpen,
        // 当前会话的作用域根（AI 工具「以哪个目录为根」）。main.js 的 wipe-guard watcher 订阅、snapshotTick、周期校准都靠它取根：
        // 这里若不导出，那边的 typeof 守卫会恒假、回落到 window.workspaceFolder —— harness 下两者皆空，防护的主信号与长驻保护会一起
        // 静默失效（预审 §🔴1）。函数名与内部实现同名，直接简写导出。
        currentSessionScopeRoot,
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
        whenReady: () => Promise.all([whenConfigReady(), whenSessionsReady()]).then(() => undefined),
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
        getExternalToolsConfig: () => externalToolsConfig,
        refreshExternalTools: () => loadExternalToolsConfig(true),
        refreshMcpConfig: () => Promise.resolve(mcpMod.refresh()).then(() => {
            // render() 含 loadConfig（重读 mcp.json）：安装示例 / 桌面配置写盘后必须走它，
            // renderAll() 只读内存旧 config，新 server 不会出现（用户实测「要退出重进」）。
            if (mcpSettingsMod) mcpSettingsMod.render();
        }).catch(() => {}),
        // 外部工具页 mount 时按 mcp.json 重绘 MCP 组：refreshSettings 只在设置页触发，没人调 render() 时总开关与列表停在静态初值（「看不到工具」）。
        renderMcpSettings: () => mcpSettingsMod.render(),
        // 插件中心「插件配置」段里的「授权与下发」卡片同理（2026-12-12 从设置 pane 并入）：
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
            execMemberTool: (name: any, argsJson: any, workspace: any) => execMemberTool(name, argsJson, workspace),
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
        attachPaths,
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
        // 编排状态投影到会话列表：父会话显示进度，批次子项显示批次状态。只改内存态、不落盘（看板才是真源）。
        // 投影纯计算在 session/ai-orchestration-projection.ts，这里只应用两份清单并按结果决定落盘与重画。
        bridgeApplyOrchestrationSnapshot: (orchestrationId: any, parentSessionId: any, summary: any, batches: any) => {
            const result = projectOrchestrationSnapshot({
                orchestrationId,
                parentSessionId,
                summary,
                batches,
                sessions: sessionList(),
                activeSessionId: activeSessionId(),
                isBusy: (sessionId: any) => isSessionBusy(sessionId),
            });
            if (result.updates.length) {
                const byId = new Map(sessionList().map((s: any) => [s && s.id, s]));
                for (const update of result.updates) {
                    const session = byId.get(update.sessionId);
                    if (!session) continue;
                    if (Object.prototype.hasOwnProperty.call(update, 'summary')) session._orchestrationSummary = update.summary;
                    if (Object.prototype.hasOwnProperty.call(update, 'order') && session.orchestration) {
                        session.orchestration.order = update.order;
                    }
                    if (Object.prototype.hasOwnProperty.call(update, 'batchStatus')) session._orchestrationBatchStatus = update.batchStatus;
                }
            }
            if (result.archives.length) {
                const now = Date.now();
                for (const id of result.archives) {
                    const session = sessionById(id);
                    if (!session) continue;
                    // 归档不删除：历史仍可查（列表按 archivedAt 折进归档区）
                    session.archivedAt = now;
                    session._orchestrationSuperseded = true;
                    // 忽略原因：清信箱失败不影响归档（会话已标记 archivedAt，后续进入归档区时不会再派发）
                    try { noticesMod.clearMailbox(id); } catch {}
                }
            }
            if (result.archivedAny) persistSessions();
            if (result.touched) renderSessionList();
            return result.touched;
        },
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
        bridgeAgentViewTabName: (name: any, state: any) => agentViewTabName(name, state),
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
        // AI create_agent 落盘后标签开着就即时重绘（saveAIConfig 不广播）
        bridgeRefreshAgents: () => settingsMod.refreshAgentsPane(),
        // 内容区「支线对话」标签页：把会话渲染进宿主容器（复用面板渲染函数，
        // 面板单例 UI 在外渲染时跳过；滚动由宿主自己管）
        bridgeRenderSideChat: (root: any, sessionId: any) => renderSideChatInto(root, sessionId),
        // 支线标签页的状态与动作（薄转发，状态仍在面板闭包里）
        bridgeSideChatState: (id: any) => sideChatBridge.sideChatState(id),
        bridgeSideChatSend: (id: any, text: any, options: any) => sideChatBridge.sendSideChatMessage(id, text, options),
        bridgeSideChatStop: (id: any) => sideChatBridge.stopSideChatMessage(id),
        bridgeSideChatChips: (id: any) => sideChatBridge.sideChatChipsOf(id),
        bridgeSideChatChip: (kind: any) => sideChatBridge.openSideChatChip(kind),
        bridgeSideChatReturnToOwner: (id: any) => sideChatBridge.returnToSideChatOwner(id),
        bridgeSideChatPromote: (id: any) => sideChatBridge.promoteSideChatFromTab(id),
        bridgeSideChatTakeover: (root: any, id: any) => sideChatBridge.renderSideChatTakeover(root, id),
        bridgeSideChatClick: (e: any, id: any) => sideChatBridge.sideChatClick(e, id),
        // 宿主登记（viewHosts 真表）：增量更新（工具卡 / ask 倒计时）与数据改动通知按此路由
        bridgeSideChatHostRegister: (id: any, host: any) => registerSideChatHost(id, host),
        bridgeSideChatHostUnregister: (id: any, host: any) => unregisterSideChatHost(id, host),
        // 统计行与 slash 子集（/compact /clear /context /help）——面板外壳命令不进支线
        bridgeSideChatStats: (id: any) => sideChatBridge.sideChatStatsOf(id),
        bridgeSideChatSlash: (id: any, name: any) => sideChatBridge.sideChatSlash(id, name),
        // 输入区展开编辑标签页（转发表在 compose/composer-expand-factory.ts）
        ...composerExpand.bridgeMethods,
        // 桌面控制标签页（正文视图在 desktop/ai-desktop-ops-view.ts）
        ...(desktopOpsView ? desktopOpsView.bridgeMethods : {}),
        // 面板切换会话（支线标签页据此判定在位 / 失联）；返回取消订阅
        bridgeOnSessionSwitch: (cb: any) => {
            if (typeof cb !== 'function') return () => {};
            sessionSwitchListeners.add(cb);
            return () => sessionSwitchListeners.delete(cb);
        },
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
        bridgeListSessions: (callerSessionId: any) => sessionQueries.listSessions(callerSessionId),
        // get_state 专用：身份会话（调用者自己 + 面板当前查看，最多 2 条）+ 运行中会话（streaming/compacting，最多 20 条），
        // 去重、带 state、合计上限 22 防无界。字段瘦身到最小集；全量列表仍走 bridgeListSessions（orchestration 等在用）。
        bridgeListSessionsBrief: (callerSessionId: any) => sessionQueries.listSessionsBrief(callerSessionId),
        // get_state 专用：会话涉及的工作区去重聚合（按最近更新排序、上限 8），
        // 让模型知道「有哪些根可用」而不必背下整张会话表。current=本窗口工作区，active=面板当前会话所在根。
        bridgeListWorkspaces: () => sessionQueries.listWorkspaces(),
        // AI 弹窗已进全局弹层栈（openAIDialog/closeAIDialog 注册），Esc 层序由栈分发。
        // get_state 的完整投影在 session/ai-session-queries.ts：语义记在那边，宿主只转发。
        bridgeGetState: (callerSessionId: any) => sessionQueries.getState(callerSessionId),
    };
}
