// ai-message-normalize.ts：会话消息与审批/提问载荷的**读回归一化**（N1 自 ai-panel.js 迁出）。
//
// 这一族全是纯函数：给一段来路不明的 JSON（旧版本写下的、被手工改过的、崩溃时正在写的），
// 返回可以安全渲染与回灌模型的结构。它们不碰 DOM、不读状态、不发请求——所以能直接测。
//
// 三处最容易出错、也是本文件存在理由的语义：
//  1. **崩溃残留必须收敛**：pending 的审批/提问/变量填写在重开后一律转成「没收到决定」，
//     并把占位正文整句换掉。留着「等待用户审批…」发给模型，模型会把「还在等」读成
//     「已有结果」，然后按错误前提继续干活。
//  2. **旧数据要有回退路径**：没有 silent 字段的历史消息按内容识别机械注入块；
//     没有 app 元数据的按固定前缀识别；没有 answers 的按旧版单问题字段还原。
//  3. **kind 必须原样保住**：worktree / action 的载荷重开后仍要能渲染，
//     否则审批卡退回「在工作目录执行文件操作」这种错误文案。

import {normalizeRequestMetrics} from '../usage/ai-usage-record.ts';
import {checkedCompactEvidence} from './ai-compact-evidence.ts';
import {
    aiNormalizeImage,
    aiNormalizeVideo,
    aiTextOf,
    AI_DIFF_PREVIEW_LIMIT,
    AI_IMAGE_LIMIT,
    AI_VIDEO_LIMIT,
    APPROVAL_LOST_TEXT,
    ASK_LOST_TEXT,
    ENV_ASK_LOST_TEXT,
    TOOL_INTERRUPTED_RE,
    TOOL_INTERRUPTED_TEXT,
    AI_BG_LIVE_MAX_CHARS,
} from '../core/ai-constants.ts';
import {isConfigObject} from '../core/ai-config-model.ts';
import {normalizeAdvisorModelRef} from '../core/ai-advisor-model.ts';
import {detectAppMessage, normalizeAppMessage} from '../security/ai-app-message.ts';
import {isSilentInjection} from '../session/ai-session-store.ts';
import {validBgJobInstance} from '../agent/ai-bg-jobs.ts';
import {normalizeMessageAttachments} from './ai-inline-edit.ts';
import {normalizeComposerLayout,type ComposerMessageLayout} from './composer-message.ts';
import {normalizeChangesSummary, normalizeEnvAsk, normalizeGuard} from '../panel/pure-normalizers.ts';
// 生成任务快照的读路径归一化（v3：job 由能力后端返回，字段收缩在这里做一次）。
function normalizeGenSnapshot(raw: any) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const status = ['running', 'done', 'failed', 'stopped'].includes(String(source.status))
        ? String(source.status) : 'failed';
    const files = (Array.isArray(source.files) ? source.files : [])
        .filter((file: any) => file && typeof file.path === 'string' && file.path)
        .map((file: any) => ({path: file.path, bytes: Number(file.bytes) || 0, mime: String(file.mime || '')}));
    return {
        jobId: String(source.jobId || ''),
        kind: source.kind === 'video' ? 'video' : 'image',
        entryName: String(source.entryName || ''),
        status,
        progressText: String(source.progressText || ''),
        error: String(source.error || ''),
        files,
    };
}
import {safeToolArguments} from '../tools/ai-tool-args.ts';
import {normalizeMessagePrivacyInfo, type MessagePrivacyInfo} from '../../core/ai-settings/privacy-redact.ts';
export type {MessagePrivacyInfo} from '../../core/ai-settings/privacy-redact.ts';

// ===== 审批与询问归一化（inferApprovalActor / normalizeApproval / normalizeAsk / parseAskQuestions） =====
function inferApprovalActor(raw: any, state: any) {
    if (state !== 'approved') return '';
    if (raw.autoRule === 'auto') return 'auto';
    if (raw.autoRule === 'exact' || raw.autoRule === 'family') return 'user';
    if (raw.remember === 'auto' || raw.remember === 'pre') return 'auto';
    return 'user';
}

// 缺票没有数值；保留旧记录中的有效零分，绝不将 null、布尔量或空白当作零。
export function approvalScore(value: unknown): number | null {
    if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric >= 0 && numeric <= 1 ? numeric : null;
}

export function normalizeApprovalEvidence(raw: any) {
    const manualRequired = raw.manualRequired === true;
    return {
        manualRequired,
        classifyNote: aiTextOf(raw.classifyNote),
        askSource: aiTextOf(raw.askSource),
        classifyScore: manualRequired ? null : approvalScore(raw.classifyScore),
        classifyInfo: manualRequired ? null : normalizeClassifyInfo(raw.classifyInfo),
    };
}

export function normalizeClassifyInfo(raw: any) {
    if (!raw || typeof raw !== 'object') return null;
    const verdictValue = (v: any) => (v === 'allow' || v === 'ask' ? v : null);
    const rawVerdicts = raw.verdicts && typeof raw.verdicts === 'object' ? raw.verdicts : {};
    return {
        engine: aiTextOf(raw.engine),
        score: approvalScore(raw.score),
        threshold: Math.max(0, Number(raw.threshold) || 0),
        aiReason: aiTextOf(raw.aiReason),
        aiVerdict: verdictValue(raw.aiVerdict) || '',
        verdicts: {
            linear: verdictValue(rawVerdicts.linear) || null,
            plugin: verdictValue(rawVerdicts.plugin) || null,
        },
    };
}

export function normalizeApproval(raw: any) {
    if (!raw || typeof raw !== 'object' || raw.kind === 'orchestration') return null;
    const state = ['pending', 'approved', 'denied', 'cancelled', 'failed'].includes(raw.state) ? raw.state : 'cancelled';
    // worktree（AI 主动 create/discard）与 action（高危动作审批）要保住自己的 kind 与载荷：
    // 重开会话后工具卡的结果文案依赖这些字段；其余仍归一成 file/command。
    const kind = raw.kind === 'command'
        ? 'command'
        : (raw.kind === 'worktree' ? 'worktree'
            : (raw.kind === 'action' ? 'action'
            : 'file'));
    // Preserve the decision (intent) separately from the worker's result.
    // Data from history cannot recreate a live desktop approval challenge.
    const desktop = kind === 'action' && (raw.actionName || raw.action) === 'desktop_application';
    const desktopRequested = desktop && raw.actor === 'user' && (state === 'approved' || state === 'failed')
        && raw.remember === 'desktop-app';
    // 命令类审批的 tool 只回这三个值；read_image 的网图审批带 web 标记，要按原样留住，
    // 否则会话重开后卡文案退回「在工作目录执行命令」、记住粒度也变成「相同命令」。
    let tool = 'run_command';
    if (kind === 'command') {
        if (raw.tool === 'background_command') tool = 'background_command';
        else if (raw.tool === 'web_fetch') tool = 'web_fetch';
        else if (raw.web === true && raw.tool === 'read_image') tool = 'read_image';
    } else if (kind === 'action') {
        tool = 'app_control';
    } else {
        tool = raw.tool === 'edit_file' ? 'edit_file' : 'write_file';
    }
    return {
        state,
        kind,
        error: aiTextOf(raw.error),
        command: aiTextOf(raw.command).slice(0, 8000),
        cwd: aiTextOf(raw.cwd),
        // worktree 审批载荷（kind 非 worktree 时保持空值，不影响旧会话）
        action: raw.kind === 'worktree' ? (raw.action === 'discard' ? 'discard' : 'create') : '',
        name: raw.kind === 'worktree' ? aiTextOf(raw.name) : '',
        label: raw.kind === 'worktree' ? aiTextOf(raw.label) : '',
        branch: raw.kind === 'worktree' ? aiTextOf(raw.branch) : '',
        stat: raw.kind === 'worktree' ? aiTextOf(raw.stat) : '',
        carry: raw.kind === 'worktree' ? !!raw.carry : false,
        // 动作审批载荷（kind 非 action 时保持空值；字段见 ai-app-approval.js）
        actionName: desktop ? 'desktop_application' : raw.kind === 'action' ? aiTextOf(raw.action) : '',
        actionTitle: desktop ? '桌面应用操作' : raw.kind === 'action' ? aiTextOf(raw.title) : '',
        target: raw.kind === 'action' ? aiTextOf(raw.target) : '',
        oldValue: raw.kind === 'action' ? aiTextOf(raw.oldValue) : '',
        newValue: raw.kind === 'action' ? aiTextOf(raw.newValue) : '',
        risk: ['low', 'medium', 'high'].includes(raw.risk) ? raw.risk : 'medium',
        warnings: raw.kind === 'action' && Array.isArray(raw.warnings)
            ? raw.warnings.map((item: any) => aiTextOf(item)).filter(Boolean).slice(0, 6)
            : [],
        origin: raw.kind === 'action' ? aiTextOf(raw.origin) : '',
        locate: raw.kind === 'action' && raw.locate && typeof raw.locate === 'object'
            ? {pane: aiTextOf(raw.locate.pane), row: aiTextOf(raw.locate.row)}
            : null,
        ownerSessionId: raw.kind === 'action' ? aiTextOf(raw.sessionId) : '',
        // browser_evaluate 脚本指纹与全文（动作审批卡逐字核对 + 「本会话允许相同脚本」落盘凭据）
        scriptHash: raw.kind === 'action' && /^bs-[0-9a-f]{8}$/.test(raw.scriptHash) ? raw.scriptHash : '',
        scriptText: raw.kind === 'action' && raw.scriptHash ? aiTextOf(raw.scriptText) : '',
        tool,
        // 网络类审批（web_fetch / read_image 网图）：卡文案与「记住」粒度按网址走
        web: raw.web === true,
        path: aiTextOf(raw.path),
        relPath: aiTextOf(raw.relPath),
        added: Math.max(0, Number(raw.added) || 0),
        removed: Math.max(0, Number(raw.removed) || 0),
        newFile: !!raw.newFile,
        dirty: !!raw.dirty,
        truncated: !!raw.truncated,
        diff: Array.isArray(raw.diff)
            ? raw.diff.map((line: any) => ({
                t: line && ['+', '-', '…'].includes(line.t) ? line.t : ' ',
                text: aiTextOf(line && line.text),
                // 真实文件行号（buildDiffPreview 按完整 diff 算好）；旧会话没有该字段 → 0，
                // 渲染端退回从 1 连数
                oldLine: Math.max(0, Math.round(Number(line && line.oldLine) || 0)),
                newLine: Math.max(0, Math.round(Number(line && line.newLine) || 0)),
            })).slice(0, AI_DIFF_PREVIEW_LIMIT + 8)
            : [],
        remember: desktop ? (desktopRequested ? 'desktop-app' : '')
            : ['session', 'always', 'family', 'pre', 'auto', 'project'].includes(raw.remember) ? raw.remember : '',
        ...(desktop && ['paused','stopped','uncertain','failed','unknown',...(desktopRequested ? ['saved','not-saved'] : [])].includes(raw.desktopStatus)
            ? {desktopStatus: raw.desktopStatus} : {}),
        autoRule: ['exact', 'family', 'auto', 'readonly', 'classifier', 'session', 'project', 'full', 'dangerous'].includes(raw.autoRule) ? raw.autoRule : '',
        // 旧会话没有 actor：老语义里 autoRule=auto / remember=auto|pre 都是自动放行，
        // autoRule=exact|family 是「用户批准并记住」，其余已批准项按用户批准处理。
        actor: ['auto', 'user'].includes(raw.actor) ? raw.actor : inferApprovalActor(raw, state),
        danger: raw.danger && typeof raw.danger === 'object' && raw.danger.ruleId
            ? {ruleId: aiTextOf(raw.danger.ruleId), label: aiTextOf(raw.danger.label)}
            : null,
        singleUse: !!raw.singleUse || raw.manualRequired === true,
        ...normalizeApprovalEvidence(raw),
        denyRule: aiTextOf(raw.denyRule),
    };
}

export function parseAskQuestions(input: any) {
    if (!input || typeof input !== 'object') return [];
    const source = Array.isArray(input.questions)
        ? input.questions
        : (input.question ? [{
            id: 'q1',
            question: input.question,
            options: input.options,
            allow_custom: input.allow_custom,
        }] : []);
    const questions: any[] = [];
    const usedIds = new Set<string>();
    source.slice(0, 8).forEach((raw: any, index: any) => {
        if (!raw || typeof raw !== 'object') return;
        const question = aiTextOf(raw.question).trim().slice(0, 1000);
        if (!question) return;
        let id = aiTextOf(raw.id).trim().slice(0, 64) || ('q' + (index + 1));
        while (usedIds.has(id)) id = id + '-' + (index + 1);
        usedIds.add(id);
        const options = (Array.isArray(raw.options) ? raw.options : [])
            .map((option: any) => ({
                label: aiTextOf(option && option.label).trim().slice(0, 160),
                description: aiTextOf(option && option.description).trim().slice(0, 300),
                recommended: !!(option && option.recommended),
            }))
            .filter((option: any) => option.label)
            .slice(0, 8);
        const allowCustom = raw.allow_custom !== false && raw.allowCustom !== false;
        if (!options.length && !allowCustom) return;
        questions.push({
            id,
            question,
            header: aiTextOf(raw.header).trim().slice(0, 80),
            detail: aiTextOf(raw.detail).trim().slice(0, 500),
            options,
            multiSelect: raw.multiSelect === true || raw.multi_select === true,
            allowCustom,
        });
    });
    return questions;
}

export function normalizeAsk(raw: any) {
    if (!raw || typeof raw !== 'object') return null;
    const questions = parseAskQuestions(raw);
    if (!questions.length) return null;
    const answersRaw = Array.isArray(raw.answers) ? raw.answers : [];
    const answers = questions.map((question: any, index) => {
        const found = answersRaw.find((answer: any) => answer && aiTextOf(answer.id) === question.id) || answersRaw[index];
        let selected = Array.isArray(found && found.selected)
            ? found.selected.map((label: any) => aiTextOf(label)).filter((label: any) => question.options.some((option: any) => option.label === label))
            : [];
        selected = [...new Set(selected)];
        if (!question.multiSelect) selected = selected.slice(0, 1);
        let custom = aiTextOf(found && found.custom).slice(0, 500);
        // 兼容旧版单问题记录：raw.answer 是选项标签或自定义文本。
        if (raw.answer && index === 0 && !selected.length && !custom) {
            const legacy = aiTextOf(raw.answer);
            if (question.options.some((option: any) => option.label === legacy)) selected = [legacy];
            else if (legacy) custom = legacy.slice(0, 500);
        }
        return {id: question.id, selected, custom};
    });
    const states = ['pending', 'answered', 'skipped', 'timeout', 'timeout_abort', 'cancelled', 'expired'];
    return {
        questions,
        answers,
        state: states.includes(raw.state) ? raw.state : 'cancelled',
        answer: aiTextOf(raw.answer).slice(0, 1000),
        source: aiTextOf(raw.source),
        deadline: Number(raw.deadline) || 0,
        answeredAt: Number(raw.answeredAt) || 0,
        timeoutSec: Math.max(0, Number(raw.timeoutSec) || 0),
        timeoutAction: ['recommended', 'wait', 'abort', 'ai_decide'].includes(raw.timeoutAction)
            ? raw.timeoutAction
            : 'recommended',
        timeoutCustom: !!raw.timeoutCustom,
        // timeoutAction=wait 会忽略 timeoutSec；保留这个事实供数据层参考（面板不展示）
        ignoredSec: Math.max(0, Number(raw.ignoredSec) || 0),
        // 暂停态：暂停时冻结剩余毫秒，deadline 保留原值（文案走 paused 分支），
        // 继续时用 remainingMs 重算 deadline。历史消息恢复后不重建计时器，仅保证文案一致。
        paused: !!raw.paused,
        remainingMs: Math.max(0, Number(raw.remainingMs) || 0),
        // 非阻塞提问（ask_user_async）的标记：状态真源就是这份载荷，重载后仍可回答，
        // key 用来找回窗口服务里的记录，askId 是模型撤回时定位用的批次 id。
        async: raw.async === true,
        key: aiTextOf(raw.key),
        askId: aiTextOf(raw.askId),
    };
}

// ===== 消息归一化主体（normalizeMessage：分类信息并入 + 询问卡片解析） =====
export type SessionTranscriptMessage = Partial<ReturnType<typeof normalizeRequestMetrics>> & {
    compactEvidence?: unknown;
    activityStatus?: string;
    persistBudgeted?: boolean;
    role: 'user' | 'assistant' | 'tool';
    content: string;
    ts: number;
    _mid?: string;
    _recovered?: boolean;
    sideInherited?: boolean;
    kind?: 'model-switch' | 'slim-note' | 'changes-summary' | 'turn-review-summary' | 'sidechat-context';
    // 用户消息；旧记录在读回时补齐普通字段，其它角色不带这些元数据。
    turnStartedAt?: number;
    systemNote?: boolean;
    steer?: true;
    notice?: true;
    silent?: boolean;
    dedupeKey?: string;
    crossSession?: {fromSessionId: string; fromSessionTitle: string; privacyOrigin?: boolean};
    privacyInfo?: MessagePrivacyInfo;
    modelNote?: {from: string; to: string; account: string; effort: string; effortOnly?: boolean};
    slimNote?: {percent: number; keptToolResults: number};
    app?: ReturnType<typeof normalizeAppMessage>;
    images?: NonNullable<ReturnType<typeof aiNormalizeImage>>[];
    videos?: NonNullable<ReturnType<typeof aiNormalizeVideo>>[];
    composerLayout?:ComposerMessageLayout;
    attachments?: ReturnType<typeof normalizeMessageAttachments>;
    // 助手与工具状态共用卡片基类型，但具体状态在两个分支独立归一。
    status?: 'running' | 'pending' | 'streaming' | 'stopped' | 'done' | 'error';
    toolCallId?: string;
    name?: string;
    advisorName?: string;
    advisorRef?: string;
    advisorSessionId?: string;
    advisorPrompt?: string;
    arguments?: string;
    interrupted?: boolean;
    approval?: ReturnType<typeof normalizeApproval>;
    ask?: ReturnType<typeof normalizeAsk>;
    envAsk?: ReturnType<typeof normalizeEnvAsk>;
    agent?: {
        key: string; id: string; depth: number; artifactDir: string; sandboxMode: string; name: string; task: string;
        state: 'running' | 'done' | 'error' | 'stopped'; startedAt?: number; preset?: string; permissionSummary?: string; rounds: number; ms: number; tokens: number; summary: string; note: string;
    };
    bg?: {jobId: string; instance?: string; state: 'exited' | 'stopped'; code: number | null};
    gen?: ReturnType<typeof normalizeGenSnapshot>;
    bgLog?: string;
    reasoning?: string;
    thinkingSignature?: string;
    model?: string;
    modelAccount?: string;
    modelAccountId?: string;
    modelProvider?: string;
    planMode?: boolean;
    guard?: ReturnType<typeof normalizeGuard>;
    thinkMs?: number;
    finishedAt?: number;
    turnMs?: number;
    modelMs?: number;
    firstTokenMs?: number;
    error?: string;
    toolCalls?: Array<{id: string; name: string; arguments: string}>;
    usage?: {
        promptTokens: number; completionTokens: number; totalTokens: number;
        cachedTokens: number; cacheWriteTokens: number; reasoningTokens: number;
        /** 压缩后保留段的 usage 计量的是压缩前整段上下文，读回时必须保留这个标记。 */
        preCompact?: boolean;
    } | null;
    changes?: ReturnType<typeof normalizeChangesSummary>;
};

export function normalizeMessage(raw: unknown): SessionTranscriptMessage | null {
    if (!isConfigObject(raw)) return null;
    const {role} = raw;
    if (role !== 'user' && role !== 'assistant' && role !== 'tool') return null;
    const message: SessionTranscriptMessage = {
        role,
        content: aiTextOf(raw.content),
        ts: Number(raw.ts) || Date.now(),
    };
    if (raw._mid) message._mid = aiTextOf(raw._mid);
    if (raw.sideInherited === true) message.sideInherited = true;
    if (raw.kind === 'sidechat-context' && role !== 'tool') message.kind = 'sidechat-context';
    if (role === 'user') {
        const layout=normalizeComposerLayout(raw.composerLayout);
        if(layout) message.composerLayout=layout;
        message.turnStartedAt = Number(raw.turnStartedAt) || 0;
        message.systemNote = raw.systemNote === true;
        // 插话（steer）标记：随 JSONL 落盘，重放 / 懒加载补正文后仍要保留——
        // 否则重启后历史 steer 不再包 user_steer 模板，轮次口径也会失真。
        if (raw.steer === true) message.steer = true;
        // 信箱折叠注入标记：与 steer 同理随 JSONL 保留——瘦身轮次口径靠它
        // 识别「不是用户发起的轮」（app 标记虽也在，notice 语义更精确）。
        if (raw.notice === true) message.notice = true;
        // 跨会话来源标记（ai_new_session 从别的会话发来的消息）：随 JSONL 落盘，
        // 读回必须保留，否则重启后气泡上方的来源标签消失（渲染层只认这两个字段，
        // 缺来源 id 的非法值不保留，与起轮侧归一口径一致）。
        if (isConfigObject(raw.crossSession) && aiTextOf(raw.crossSession.fromSessionId)) {
            message.crossSession = {
                fromSessionId: aiTextOf(raw.crossSession.fromSessionId),
                fromSessionTitle: aiTextOf(raw.crossSession.fromSessionTitle),
                ...(raw.crossSession.privacyOrigin === true ? {privacyOrigin: true} : {}),
            };
        }
        const privacyInfo = normalizeMessagePrivacyInfo(raw.privacyInfo);
        if (privacyInfo) {
            message.privacyInfo = privacyInfo;
        }
        // 历史会话没有 silent 字段：按内容识别机械提醒注入块并回填，旧数据同样隐藏
        message.silent = raw.silent === true || isSilentInjection(message.content);
        message.dedupeKey = aiTextOf(raw.dedupeKey).slice(0, 40);
        if (raw.kind === 'model-switch') {
            message.kind = 'model-switch';
            if (isConfigObject(raw.modelNote)) {
                message.modelNote = {
                    ...(raw.modelNote.effortOnly === true ? {effortOnly: true} : {}),
                    from: aiTextOf(raw.modelNote.from),
                    to: aiTextOf(raw.modelNote.to),
                    account: aiTextOf(raw.modelNote.account),
                    effort: aiTextOf(raw.modelNote.effort),
                };
            }
        }
        // 应急收缩留痕：随 JSONL 落盘，重放 / 懒加载后仍是可见分隔行（不进模型上下文）
        if (raw.kind === 'slim-note') {
            message.kind = 'slim-note';
            if (isConfigObject(raw.slimNote)) {
                message.slimNote = {
                    percent: Number(raw.slimNote.percent) || 0,
                    keptToolResults: Number(raw.slimNote.keptToolResults) || 0,
                };
            }
        }
        if (isConfigObject(raw.app)) {
            // 应用注入的指令（Git 快捷操作 / 定时任务 / 其他功能）：聊天里按应用消息卡片展示，不当用户胶囊。
            message.app = normalizeAppMessage(raw.app);
        } else if (message.content) {
            // 旧会话没有 app 元数据：按固定前缀补标识，避免历史注入消息继续显示成用户胶囊。
            const detected = detectAppMessage(message.content);
            // 仅凭前缀不能把用户引用的旧告警判为应从模型历史删除的提醒。
            if (detected && (raw.notice === true || !['scope-warning', 'subagent-round'].includes(detected.kind))) {
                message.app = detected;
            }
        }
        // 布局下标必须指向原数组：坏图保留无数据的位置，绝不能把后图提前一位。
        message.images = Array.isArray(raw.images)
            ? raw.images.map((img,i)=>aiNormalizeImage(img) ?? (layout && i<AI_IMAGE_LIMIT ? {
                id:'missing-'+i,mime:'',name:'图片未恢复',data:'',width:0,height:0,logFile:'',file:'',
            }:null)).filter(item => item !== null).slice(0, AI_IMAGE_LIMIT)
            : [];
        message.videos = Array.isArray(raw.videos)
            ? raw.videos.map(aiNormalizeVideo).filter(item => item !== null).slice(0, AI_VIDEO_LIMIT)
            : [];
        // 原地编辑的附件快照（本次改动之后的新消息才有）：只存文本类附件——
        // 媒体走 images / videos、引用走 content 前缀，都不重复落盘。
        const inlineAttachments = normalizeMessageAttachments(raw.attachments);
        if (inlineAttachments.length) message.attachments = inlineAttachments;
    }
    if (role === 'tool') {
        message.toolCallId = aiTextOf(raw.toolCallId);
        if (raw.persistBudgeted === true) message.persistBudgeted = true;
        if (typeof raw.activityStatus === 'string') message.activityStatus = raw.activityStatus;
        message.name = aiTextOf(raw.name);
        if (message.name === 'consult_advisor' && aiTextOf(raw.advisorName)) {
            message.advisorName = aiTextOf(raw.advisorName).slice(0, 200);
            message.advisorRef = normalizeAdvisorModelRef(raw.advisorRef);
            message.advisorSessionId = aiTextOf(raw.advisorSessionId);
            if (typeof raw.advisorPrompt === 'string') message.advisorPrompt = raw.advisorPrompt;
        }
        message.arguments = safeToolArguments(raw.arguments == null ? '' : String(raw.arguments));
        message.status = raw.status === 'running' || raw.status === 'pending' || raw.status === 'error' ? raw.status : 'done';
        message.interrupted = raw.interrupted === true ||
            (message.status === 'error' && TOOL_INTERRUPTED_RE.test(message.content));
        message.approval = normalizeApproval(raw.approval);
        if (message.approval && message.approval.state === 'pending') {
            message.approval.state = 'cancelled';
            message.status = 'done';
            message._recovered = true;
            // 占位正文有多个变体（「等待用户审批…」「等待用户审批命令…」「等待 AI 分类器判定…」），
            // 一律整句换掉：既不能和新状态同框，也不能让模型把「还在等」读成「已有结果」。
            message.content = APPROVAL_LOST_TEXT;
        }
        message.ask = normalizeAsk(raw.ask);
        // 非阻塞提问不过期：工具调用早已结束（正文是「已送达」，没有占位可换），问题留在对话区等用户回答。
        if (message.ask && message.ask.state === 'pending' && !message.ask.async) {
            message.ask.state = 'expired';
            message.ask.answeredAt = Date.now();
            message.status = 'done';
            message._recovered = true;
            // 占位「等待用户回答…」必须换掉：这条工具结果仍会发给模型，
            // 留着它模型会把「正在等」当成「已答完」，然后替用户拍板。
            message.content = ASK_LOST_TEXT;
        } else if (raw.ask && !message.ask && message.status === 'pending') {
            message.status = 'done';
            message._recovered = true;
            // 提问数据不完整（normalizeAsk 丢弃）：同样不能留「等待用户回答…」占位
            message.content = '这条提问的数据不完整，已取消（答案未知）。需要的话请重新提问。';
        }
        message.envAsk = normalizeEnvAsk(raw.envAsk);
        if (message.envAsk && message.envAsk.state === 'pending') {
            // 会话重新加载后弹窗已不存在：状态收敛为取消，正文换成「没收到决定、变量没创建」
            message.envAsk.state = 'cancelled';
            message.status = 'done';
            message._recovered = true;
            // 同 ask / 审批：占位「等待用户填写变量值…」不能留给模型当结果
            message.content = ENV_ASK_LOST_TEXT;
        }
        // 崩溃/关窗时正在执行的工具：结果未知，按 dsh 的 TOOL_OUTCOME_UNKNOWN 语义收尾，
        // 让模型知道不要盲目假定成功，也避免界面永远转圈。
        if (message.status === 'running' || message.status === 'pending') {
            message.status = 'error';
            message.interrupted = true;
            message._recovered = true;
            if (!message.content) {
                message.content = TOOL_INTERRUPTED_TEXT;
            }
        }
        // 子代理元数据：转录不落盘（内存态），恢复后只保留小元数据；
        // 上次退出时仍在运行的子代理按「已停止」收敛（子代理不跨进程存活）。
        if (isConfigObject(raw.agent)) {
            const agentState = raw.agent.state === 'done' || raw.agent.state === 'error' ? raw.agent.state : 'stopped';
            message.agent = {
                // 身份字段必须随会话读回保留：HUD 的 listAgentsForHud 第 4 源靠 agent.key 去重
                // （缺它则回退到 toolCallId，与运行期 Map 的 agent-* 不等 → 子代理显示两次）；
                // id/artifactDir 供详情视图从磁盘补读转录，depth/sandboxMode 供层级与徽标展示。
                key: aiTextOf(raw.agent.key),
                id: aiTextOf(raw.agent.id),
                depth: Math.max(0, Number(raw.agent.depth) || 0),
                artifactDir: aiTextOf(raw.agent.artifactDir),
                sandboxMode: aiTextOf(raw.agent.sandboxMode),
                preset: aiTextOf(raw.agent.preset).slice(0, 160),
                permissionSummary: aiTextOf(raw.agent.permissionSummary).slice(0, 2048),
                name: aiTextOf(raw.agent.name).slice(0, 16),
                task: aiTextOf(raw.agent.task),
                state: agentState,
                rounds: Math.max(0, Number(raw.agent.rounds) || 0),
                ms: Math.max(0, Number(raw.agent.ms) || 0),
                tokens: Math.max(0, Number(raw.agent.tokens) || 0),
                summary: aiTextOf(raw.agent.summary),
                note: aiTextOf(raw.agent.note),
            };
            if (raw.agent.state === 'running') {
                message._recovered = true;
                message.agent.summary = message.agent.summary || '（应用重启，子对话已丢失）';
            }
        }
        // 后台命令作业：应用重启后作业已丢失，运行中的作业收敛为已停止。
        if (isConfigObject(raw.bg)) {
            message.bg = {
                jobId: aiTextOf(raw.bg.jobId),
                ...(validBgJobInstance(raw.bg.instance) ? {instance: raw.bg.instance} : {}),
                state: raw.bg.state === 'exited' ? 'exited' : 'stopped',
                code: raw.bg.code == null ? null : Number(raw.bg.code),
            };
            if (raw.bg.state === 'running') {
                message._recovered = true;
                if (!message.bg.state || message.bg.state === 'stopped') message.bg.code = -1;
            }
        }
        // 生成任务快照（generate_image / generate_video）：轮询不跨重启，运行中收敛为失败。
        if (isConfigObject(raw.gen)) {
            message.gen = normalizeGenSnapshot(raw.gen);
            if (message.gen.status === 'running') {
                message._recovered = true;
                message.gen.status = 'failed';
                message.gen.error = message.gen.error || '应用重启，生成任务已丢失';
            }
        }
        if (raw.compactEvidence) {
            const evidence = checkedCompactEvidence(raw.compactEvidence, message);
            if (evidence) message.compactEvidence = evidence;
        }
        if (raw.bgLog) message.bgLog = aiTextOf(raw.bgLog).slice(0, AI_BG_LIVE_MAX_CHARS);
        return message;
    }
    if (role === 'assistant') {
        message.reasoning = aiTextOf(raw.reasoning);
        message.thinkingSignature = aiTextOf(raw.thinkingSignature);
        message.model = aiTextOf(raw.model);
        message.modelAccount = aiTextOf(raw.modelAccount);
        // 账号唯一 id 与供应商（使用统计按 id 归并；老消息没有这两个字段，读回为空串）
        message.modelAccountId = aiTextOf(raw.modelAccountId);
        message.modelProvider = aiTextOf(raw.modelProvider);
        message.planMode = raw.planMode === true;
        message.guard = normalizeGuard(raw.guard);
        message.thinkMs = Number(raw.thinkMs) || 0;
        message.finishedAt = Number(raw.finishedAt) || 0;
        message.turnMs = Math.max(0, Number(raw.turnMs) || 0);
        message.modelMs = Math.max(0, Number(raw.modelMs) || 0);
        message.firstTokenMs = Math.max(0, Number(raw.firstTokenMs) || 0);
        Object.assign(message, normalizeRequestMetrics(raw));
        message.status = raw.status === 'stopped' || raw.status === 'error' || raw.status === 'streaming' ? raw.status : 'done';
        if (message.status === 'streaming') {
            // 流式消息不落盘；能读到说明上次进程在生成中被杀，按“已中断”收尾。
            message.status = 'stopped';
            message._recovered = true;
        }
        message.error = aiTextOf(raw.error);
        message.toolCalls = Array.isArray(raw.toolCalls)
            ? raw.toolCalls.map((call: unknown) => ({
                id: aiTextOf(isConfigObject(call) ? call.id : undefined),
                name: aiTextOf(isConfigObject(call) ? call.name : undefined),
                arguments: safeToolArguments(isConfigObject(call) ? String(call.arguments ?? '') : ''),
            })).filter(call => call.id && call.name)
            : [];
        message.usage = isConfigObject(raw.usage)
            ? {
                promptTokens: Number(raw.usage.promptTokens) || 0,
                completionTokens: Number(raw.usage.completionTokens) || 0,
                totalTokens: Number(raw.usage.totalTokens) || 0,
                cachedTokens: Number(raw.usage.cachedTokens) || 0,
                cacheWriteTokens: Number(raw.usage.cacheWriteTokens) || 0,
                reasoningTokens: Number(raw.usage.reasoningTokens) || 0,
                // preCompact 必须活过重载：丢了它 isAnchorUsage 会把压缩前的 promptTokens 当成
                // 当前占用（实测压缩后仍显示 47%，且掩盖了真实体量）。未打标时不写入字段。
                ...(raw.usage.preCompact === true ? {preCompact: true} : {}),
            }
            : null;
        // 每轮结束的文件改动汇总卡：随 JSONL 持久化，重放后照常渲染
        if (raw.kind === 'changes-summary' || raw.kind === 'turn-review-summary') {
            message.kind = raw.kind;
            message.changes = normalizeChangesSummary(raw.changes);
        }
        if (message.status === 'done' && !message.kind && !message.content && !message.reasoning && !message.toolCalls.length) return null;
    }
    return message;
}
