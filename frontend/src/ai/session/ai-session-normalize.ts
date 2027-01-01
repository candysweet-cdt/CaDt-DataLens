// ai-session-normalize.ts：会话记录的**读回归一化**（N2 自 ai-panel.js 迁出）。
import {advisorSnapshot} from '../core/ai-advisor-model.ts';
import {reasoningSnapshot} from '../core/ai-session-reasoning.ts';
//
// 与 chat/ai-message-normalize.ts 同族：给磁盘上来路不明的 JSON（旧版本写的、被手工改过的、
// 崩溃时正在写的），返回可安全渲染、可安全写回的结构。纯函数，不碰 DOM / 状态 / 后端。
//
// 这里最容易出错的是「**新字段的读回**」：会话是逐字段手工归一的对象字面量，
// 加字段时只写了一半（写了落盘、忘了读回）就会表现为
// 「开关开着、胶囊亮着，但功能说没启用」这类幽灵 bug。所以每个字段的注释都写清
// 「丢了会怎样」——它们不是说明文字，是这张表存在的理由。

import {
    aiNowId,
    aiTextOf,
    AI_CHANGES_LIMIT,
} from '../core/ai-constants.ts';
import {isConfigObject, normalizeCtxLimit, newOpencodeSessionId} from '../core/ai-config-model.ts';
import {
    normalizeArchivedUsage,
    normalizeSessionGroup,
    normalizeSessionTags,
} from './ai-session-store.ts';
import {normalizeChange, normalizeTodos} from '../panel/pure-normalizers.ts';
import {normalizeChatVisualMode} from './ai-session-visual-mode.ts';
import {normalizeReminders} from '../chat/ai-reminders.ts';
import {normalizeReadRoots} from '../security/ai-read-roots.ts';
import {normalizeWorktreeState} from '../tools/ai-worktree.ts';
import {normalizeMessage} from '../chat/ai-message-normalize.ts';
import {normalizeAgentRuns} from '../agent/ai-agent-resume.ts';

import {sideModeOf,sideSourceOf} from './side-work.ts';

import {takeCompactIntent} from './ai-compact-intent.ts';
import {normalizeSessionPrivacyMode, normalizePrivacyLevel} from '../../core/ai-settings/privacy-policy.ts';
import {normalizeContinuousGoal} from '../core/ai-continuous-goal.ts';
export function normalizeSession(raw: unknown, index = 0) {
    if (!isConfigObject(raw)) return null;
    // 旧执行和审查会话只作为归档历史载入，不能因去掉旧权限边界而自动续跑。
    const legacy = raw.orchestration;
    const retired = isConfigObject(legacy) && (legacy.role === 'work' || legacy.role === 'review');
    const createdAt = Number(raw.createdAt) || Date.now();
    const messages = Array.isArray(raw.messages)
        ? raw.messages.map(normalizeMessage).filter(message => message !== null)
        : [];
    return {
        id: aiTextOf(raw.id) || aiNowId('session-'),
        title: aiTextOf(raw.title) || ('会话 ' + (index + 1)),
        // 标题来源：'user' 表示用户手动改过名，自动标题（含「随对话更新」）不得覆盖。
        // 不写这一行，落盘 / 读回后钉住状态就丢了——重启后用户改的名字会被模型改写。
        ...(raw.sideTitleDone===true ? {sideTitleDone:true} : {}),
        titleSource: raw.titleSource === 'user' || raw.titleSource === 'provider' ? raw.titleSource : '',
        createdAt,
        updatedAt: Number(raw.updatedAt) || createdAt,
        _recovered: messages.some(message => message._recovered),
        scope: !retired && (raw.scope === 'edit' || raw.scope === 'auto' || raw.scope === 'full') ? raw.scope : 'read',
        workspace: aiTextOf(raw.workspace),
        // 无工作区会话标记：持久保留，不绑工作区、不注入工作区知识
        noWorkspace: raw.noWorkspace === true,
        // 会话模式：'chat' = 聊天模式（侧栏「聊天」段），其余一律 'work'（普通会话）。
        // 丢了这一行 → 重启后聊天会话掉回会话段且不再注入聊天提示词（与 noWorkspace 独立）。
        mode: raw.mode === 'chat' ? 'chat' : 'work',
        // 聊天会话的工作工具开关（work_tools 入口 / 计划获批时置位）：丢了这一行 → 重启后
        // 已开启工作工具的会话掉回聊天面。只认严格 true。
        workTools: raw.workTools === true,
        // 聊天会话的配图倾向（较多 / 适中 / 较少 / 禁用）。丢了或写坏了 → 读回「较多」：
        // 宁可多画，也不让一个脏值把用户关掉的配图静默打开或关掉。非聊天会话不适用，落空串。
        visualMode: raw.mode === 'chat' ? normalizeChatVisualMode(raw.visualMode) : '',
        profileId: aiTextOf(raw.profileId),
        // 会话级模型：账号 + 条目 id（未选择时回落到窗口默认）
        modelId: aiTextOf(raw.modelId),
        ...advisorSnapshot(raw),
        // 账号分组轮换（rotation 方案 §3.5）：会话跟随的组节点。与上面 group（用户自定义
        // 分组）无关；悬空 id（组已解散）在解析侧按「不跟随」兜底。
        accountGroupId: aiTextOf(raw.accountGroupId),
        // 本次会话上下文上限（模型选择器档位；0 = 不设限，生效值取 min(上限, 模型窗口)）
        ctxLimit: normalizeCtxLimit(raw.ctxLimit),
        ...reasoningSnapshot(raw.reasoningOverride),
        systemPrompt: aiTextOf(raw.systemPrompt),
        promptTemplateId: aiTextOf(raw.promptTemplateId),
        messages,
        // 小快照仍内联。独立存储的快照在正文加载时补齐，列表刷新不能用空数组覆盖它。
        ...(Array.isArray(raw.agentRuns) ? {agentRuns: normalizeAgentRuns(raw.agentRuns)} : {}),
        summary: isConfigObject(raw.summary) ? raw.summary : null,
        archived: Array.isArray(raw.archived) ? raw.archived : [],
        // 压缩归档的累计用量（只增不减）：统计行读它，归档出栈 / 重启后总量不回退。
        archivedUsage: normalizeArchivedUsage(raw.archivedUsage),
        archivedAt: Number(raw.archivedAt) || (retired ? createdAt : 0),
        sideArchivedWithParent: !!raw.sideOf && !!Number(raw.archivedAt) && raw.sideArchivedWithParent === true,
        pinned: raw.pinned === true,
        // 会话自定义分组（工作区内归类）：随 meta 持久化，脏值归一成空串（= 未分组）
        group: normalizeSessionGroup(raw.group),
        // 会话自定义标签（多值）：脏 meta 兜底清洗（去控制字符 / 20 码点截断 / 小写去重 / 上限 8）
        tags: normalizeSessionTags(raw.tags),
        privacyMode: normalizeSessionPrivacyMode(raw.privacyMode),
        privacyLevel: normalizePrivacyLevel(raw.privacyLevel, 'l2'),
        // 回合在飞标记（meta.turnInFlight）：进程被强杀时来不及走 finishStream，
        // 标记残留 → 读盘后挂「回合中断」横幅（appendInterruptedTurnNotice 消费并清除）。
        turnInFlight: raw.turnInFlight === true,
        // 会话在后台结束（用户没在看它 / 面板关着）时置位，用于列表右侧的「未查看」圆点。
        unread: raw.unread === 'error' ? 'error' : (raw.unread === 'done' || raw.unread === true ? 'done' : ''),
        planMode: raw.planMode === true,
        // 持续目标只存用户意图与终态；窗口运行权不随会话转移，重启后须用户恢复。
        continuousGoal: retired ? null : normalizeContinuousGoal(raw.continuousGoal),
        // 会话级桌面控制启用（与 planMode 同族）：不写这一行，落盘 / 读回后字段就丢了，
        // 表现为「开了开关、装好了、胶囊也亮着，但 windows_control_mode 说尚未启用」
        desktopEnabled: raw.desktopEnabled === true,
        browserTabId: aiTextOf(raw.browserTabId),
        // 用户交给 AI 的标签（禁止 AI 关闭）：与 browserTabId 一起落盘，重启后仍守住
        browserTabAdopted: raw.browserTabAdopted === true,
        // 模型以 persist=true 建的会话浏览器（不占名额、不自动回收）：随会话落盘
        browserTabPersist: raw.browserTabPersist === true,
        // 本会话「AI 自己的浏览器标签页全部操作已授权」（含页面脚本）：审批卡勾选后置真。
        // 只对 AI 自建标签生效；接管/用户标签页不走这个开关。随会话持久化，删会话即失效。
        browserBackgroundGrant: raw.browserBackgroundGrant === true,
        round: Number(raw.round) || 0,
        logFile: aiTextOf(raw.logFile),
        logSavedAt: Number(raw.logSavedAt) || 0,
        todos: normalizeTodos(raw.todos),
        // 本会话任务提醒（AI 经 reminder_* 工具 / 面板弹层维护，随会话持久化）
        reminders: normalizeReminders(raw.reminders),
        changes: Array.isArray(raw.changes)
            ? raw.changes.map(normalizeChange).filter(change => change !== null).slice(-AI_CHANGES_LIMIT)
            : [],
        approvedPaths: Array.isArray(raw.approvedPaths)
            ? raw.approvedPaths.filter((path: unknown): path is string => typeof path === 'string' && path.length > 0).slice(0, 200)
            : [],
        // 本会话已批准的页面脚本签名（browser_evaluate 审批卡「本会话允许相同脚本」）：
        // 存脚本内容哈希而非原文，命中即免弹卡；仅本会话有效，不落全局/项目规则。
        browserScriptAllow: Array.isArray(raw.browserScriptAllow)
            ? raw.browserScriptAllow.filter((h: unknown): h is string => typeof h === 'string' && h.length > 0).slice(0, 200)
            : [],
        // 本会话已允许操作页面交互的站点（browser_click/type/... 审批卡「本会话允许操作该站点」）：
        // 存 origin（scheme://host[:port]），命中即同站点免重复弹卡；仅本会话有效。
        browserActAllowOrigins: Array.isArray(raw.browserActAllowOrigins)
            ? raw.browserActAllowOrigins.filter((o: unknown): o is string => typeof o === 'string' && o.length > 0).slice(0, 50)
            : [],
        // 会话级「AI 可压缩」开关（审批卡勾选后置真；随会话 meta 持久化）
        compactAllowAlways: raw.compactAllowAlways === true,
        // AI / 手动登记的压缩意图（轮末消费）：只认形状完整的对象，其余按无处理
        pendingCompact: (takeCompactIntent(raw, raw.pendingCompact) && isConfigObject(raw.pendingCompact)
            && typeof raw.pendingCompact.requestedAt === 'number')
            ? {
                instruction: typeof raw.pendingCompact.instruction === 'string' ? raw.pendingCompact.instruction.slice(0, 500) : '',
                reason: typeof raw.pendingCompact.reason === 'string' ? raw.pendingCompact.reason.slice(0, 200) : '',
                ...(typeof raw.pendingCompact.intentId === 'string' && Number.isSafeInteger(raw.pendingCompact.version)
                    ? {intentId: raw.pendingCompact.intentId.slice(0, 80), version: Number(raw.pendingCompact.version)} : {}),
                requestedAt: raw.pendingCompact.requestedAt,
                waitingForSlot: undefined as boolean | undefined,
                needsConfirmation: true as boolean | undefined,
                // 手动排队（按钮 / /compact）记 'manual'，轮末执行时按它决定 byAI；
                // 旧数据没有这个字段，当时只有 AI 能登记 → 认作 'ai'。
                trigger: raw.pendingCompact.trigger === 'manual' ? 'manual' : 'ai',
            }
            : null,
        // 已批准的工作区外读根（读审批卡「本会话记住」；目录树语义，判定见 ai-read-roots.js）
        readRoots: normalizeReadRoots(raw.readRoots),
        // 支线对话：指向母会话 id（普通会话为空）。不嵌套——读盘时也压成一层的语义。
        sideOf: aiTextOf(raw.sideOf),
        sideChatMode: sideModeOf(raw),
        ...(raw.sideSource ? {sideSource:sideSourceOf(raw)} : {}),
        // 工作侧聊可共享创建时的隔离区登记；普通分支和投递不继承。
        worktree: normalizeWorktreeState(raw.worktree),
        // OpenCode 稳定会话标识：存量会话读盘时没有就补生成一个，下次保存即持久化。
        opencodeSessionId: aiTextOf(raw.opencodeSessionId) || newOpencodeSessionId(),
    };
}

/**
 * 会话的最小形状：以 normalizeSession 的输出为准。
 * 全仓只有 normalizeSession 一处收敛会话结构（readUser 时逐字段归一），
 * 所以任何「会话长什么样」的 deps 字段都应该用它，而不是 any。
 */
export type SessionLike = NonNullable<ReturnType<typeof normalizeSession>>;
