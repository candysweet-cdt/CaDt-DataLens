// 支线是冻结所选位置的文本旁路，主会话仍拥有执行权。独立分支保留完整会话语义。
import {splitTurnReminderPrefix} from './ai-turn-reminder.ts';
import {splitQuotePrefix} from './ai-quote.ts';
import {aiTextOf} from '../core/ai-constants.ts';
import {isNoWorkspaceSession} from '../session/ai-session-scope.ts';

// 会话对象的最小面（ai-session-store 的会话数据；sideOf 是支线元数据）。
type SideChatSession = {
    id?: string;
    title?: string;
    sideOf?: string;
    workspace?: string;
    messages?: ReadonlyArray<unknown>;
    _stub?: boolean;
    group?: string; noWorkspace?: boolean; profileId?: string; modelId?: string; accountGroupId?: string;
    ctxLimit?: number; systemPrompt?: string; promptTemplateId?: string;
    sideChatMode?: string;
    changes?: ReadonlyArray<{ relPath?: unknown; path?: unknown; added?: unknown; removed?: unknown; }>;
};
type AISidechatCtx = {
    getSessions: () => SideChatSession[];
    sessionById: (id: string) => SideChatSession | null;
    currentSession: () => SideChatSession | null;
    createSessionData: (title: string) => SideChatSession & { id: string; };
    persistSessions: () => void;
    switchSession: (id: string, source?: string) => void;
    renderSessionList: () => void;
    setDraft: (id: string, text: string) => void;
    appendParentDraft: (id: string, text: string) => boolean;
    flash: (message: string, isError?: boolean) => void;
    logActivity: (action: string, target: string, meta: Record<string, unknown>, opts?: { actor?: string; source?: string; }) => void;
    openSideChatTab?: (spec: { sessionId: string; title: string | undefined; ownerTitle: string; snapAt: number; }) => unknown;
};

// 草稿中的引用是定位锚点，而不是整段历史的副本。
export function sideChatQuote(title: string | null | undefined, text: unknown): string {
    const body = splitQuotePrefix(splitTurnReminderPrefix(text).body).body.trim();
    if (!body) return '';
    const all = body.split('\n');
    const lines = all.slice(0, 8).map((line) => '> ' + line.slice(0, 240));
    return '> 引用自「' + (String(title || '').trim() || '会话') + '」：\n' + lines.join('\n') +
        (all.length > 8 ? '\n> …' : '') + '\n\n';
}

export function isSideChat(session: SideChatSession | null | undefined): boolean {
    return !!(session && aiTextOf(session.sideOf).trim());
}

// 只传公开的用户/助手正文（保留原角色），不传工具参数、结果、附件、推理和审批对象。
// 按最近文本反向取样；单条与总量独立限长，源会话永不改动。完整重放请用「分支」。
export function sideChatSnapshot(source: readonly unknown[], through?: number) {
    const out: Array<{role: 'assistant' | 'user'; content: string; kind: string; status: 'done'}> = [];
    let budget = 12_000;
    const last = through ?? source.length - 1;
    for (let i = last; i >= Math.max(0, last - 511) && out.length < 12 && budget > 0; i--) {
        const raw = source[i];
        if (!raw || typeof raw !== 'object') continue;
        const m = raw as Record<string, unknown>;
        if ((m.role !== 'assistant' && m.role !== 'user') || m.app || m.systemNote || m.silent ||
            (m.kind && m.kind !== 'sidechat-context') || typeof m.content !== 'string' || m.status === 'error') continue;
        const limit = Math.min(budget, 2200);
        // 环境块（含内嵌文本附件）存放在 user.content，不仅在结构化附件字段。
        const body = m.role === 'user' ? splitQuotePrefix(splitTurnReminderPrefix(m.content).body).body : m.content;
        const content = body.length > limit ? body.slice(0, limit - 1) + '…' : body;
        if (!content.trim()) continue;
        out.push({role: m.role, content, kind: 'sidechat-context', status: 'done'});
        budget -= content.length;
    }
    return out.reverse();
}

export function createAISidechat(ctx: AISidechatCtx) {
    const getSessions = ctx.getSessions;
    const sessionById = ctx.sessionById;
    const currentSession = ctx.currentSession;
    const createSessionData = ctx.createSessionData;
    const persistSessions = ctx.persistSessions;
    const switchSession = ctx.switchSession;
    const renderSessionList = ctx.renderSessionList;
    const setDraft = ctx.setDraft;
    const appendParentDraft = ctx.appendParentDraft;
    const flash = ctx.flash;
    const logActivity = ctx.logActivity;

    // 支线归属的母会话（扁平到一层）：从支线再开支线时仍归到同一个母会话。
    function rootOf(session: SideChatSession | null | undefined): SideChatSession | null {
        if (!session) return null;
        const sideOf = aiTextOf(session.sideOf).trim();
        if (!sideOf) return session;
        return sessionById(sideOf) || null;
    }

    // 新建支线并切过去。quote 非空时预填到新会话的输入草稿（切换后 loadComposerDraft 恢复）。
    function openSideChat(options?: { session?: SideChatSession | null; index?: unknown; quote?: unknown; } | null | undefined): SideChatSession | null {
        const opts = options || {};
        const source = opts.session || currentSession();
        const owner = rootOf(source);
        if (!source || !owner?.id) {
            flash('没有可挂靠的母会话', true);
            return null;
        }
        if (source._stub) { flash('请先打开来源会话，等历史载入后再追问', true); return null; }
        const messages = source.messages || [];
        const index = opts.index;
        if (index !== undefined && (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= messages.length)) {
            flash('来源消息已变化，请重新选择', true); return null;
        }
        const child = createSessionData('支线 · ' + (source.title || '新会话'));
        // 不继承聊天模式（mode 默认 work）：支线是讨论支线（sideChatMode='ask'），有自己的定性块与工具面。
        Object.assign(child, {workspace: source.workspace || '', group: source.group || '', noWorkspace: source.noWorkspace === true,
            profileId: source.profileId || '', modelId: source.modelId || '', accountGroupId: source.accountGroupId || '',
            ctxLimit: source.ctxLimit || 0, systemPrompt: source.systemPrompt || '', promptTemplateId: source.promptTemplateId || '',
            sideOf: owner.id, sideChatMode: 'ask', scope: 'read', desktopEnabled: false,
            approvedPaths: [], readRoots: [], summary: null});
        if (isNoWorkspaceSession(child)) child.workspace = '';
        child.messages = sideChatSnapshot(messages, index);
        const quote = sideChatQuote(source.title, opts.quote);
        if (quote) setDraft(child.id, quote);
        getSessions().push(child);
        persistSessions();
        logActivity('ai.session', child.id, {op: 'create', title: child.title, sideOf: owner.id}, {actor: 'user', source: 'user'});
        // 支线落在内容区的标签页，面板留在主对话——这是「支线不切走」的关键。
        // 没有内容区可用（悬浮窗）时退回旧行为：切到支线会话本身。
        const opened = typeof ctx.openSideChatTab === 'function'
            ? ctx.openSideChatTab({
                sessionId: child.id,
                title: child.title,
                ownerTitle: owner.title || '',
                snapAt: Date.now(),
            })
            : null;
        if (!opened) switchSession(child.id, 'sidechat');
        renderSessionList();
        flash(opened
            ? '支线已打开。只讨论，不调用工具；结论可以放回主对话草稿'
            : '支线已打开。只讨论，不调用工具');
        return child;
    }

    // 带回只是写入草稿，不启动轮次、不触发信箱、不切会话。
    function bringBackToParent(session: SideChatSession | null | undefined, textOverride: unknown): {ok: boolean; reason?: string} {
        const side = session || currentSession();
        const ownerId = aiTextOf(side?.sideOf).trim();
        const content = typeof textOverride === 'string' ? textOverride.trim() : '';
        if (!ownerId) return {ok: false, reason: 'not_side'};
        if (!sessionById(ownerId)) { flash('主对话已删除，仍可复制这段回答', true); return {ok: false, reason: 'gone'}; }
        if (!content) return {ok: false, reason: 'empty'};
        const title = (side?.title || '支线').replace(/[\r\n]+/g, ' ');
        const added = appendParentDraft(ownerId, '来自「' + title + '」：\n' + content);
        flash(added ? '已追加到主对话草稿，尚未发送' : '主对话正在编辑旧消息，请先结束编辑再带回', !added);
        return added ? {ok: true} : {ok: false, reason: 'editing'};
    }

    // 提升为独立会话：清掉 sideOf，列表里不再缩进/带徽标，母会话删除也不影响它。
    function promoteSideChat(session: SideChatSession | null | undefined): boolean {
        const side = session || currentSession();
        if (!isSideChat(side)) return false;
        if (!side) return false;
        side.sideOf = '';
        side.sideChatMode = '';
        persistSessions();
        renderSessionList();
        flash('已提升为独立会话');
        return true;
    }

    return {rootOf, openSideChat, bringBackToParent, promoteSideChat, isSideChat};
}
