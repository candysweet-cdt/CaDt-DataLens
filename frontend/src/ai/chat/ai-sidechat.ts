// 工作侧聊共享主会话发送链路，独立持有草稿和权限。旧追问仍限制为文本问答。
import {normalizeCtxLimit} from '../core/ai-config-model.ts';
import {effectiveModelsOf} from '../config/ai-account-groups.ts';
import {workSideAllowed} from '../session/side-work.ts';
import {createSideComposer} from './side-composer.ts';
import {splitTurnReminderPrefix} from './ai-turn-reminder.ts';
import {splitQuotePrefix} from './ai-quote.ts';
import {aiTextOf} from '../core/ai-constants.ts';
import {isChatSession, isNoWorkspaceSession} from '../session/ai-session-scope.ts';

// 会话对象的最小面（ai-session-store 的会话数据；sideOf 是支线元数据）。
type SideChatSession = {
    id?: string;
    title?: string;
    sideOf?: string;
    workspace?: string;
    messages?: ReadonlyArray<unknown>;
    _stub?: boolean;
    archivedAt?: number; worktree?: unknown; _loadError?: unknown;
    group?: string; noWorkspace?: boolean; profileId?: string; modelId?: string; accountGroupId?: string;
    ctxLimit?: number; systemPrompt?: string; promptTemplateId?: string;
    sideChatMode?: string; sideSource?: unknown;
    changes?: ReadonlyArray<{ relPath?: unknown; path?: unknown; added?: unknown; removed?: unknown; }>;
};
// 未首发的侧聊不进入工作区会话表。调用者只拿按 ID 操作的端口。
export function createSideDraftBook() {
    const entries = new Map<string,any>();
    return {
        set:(id:string,s:any)=>{entries.set(id,s);},
        get:(id:string)=>entries.get(id),
        delete:(id:string)=>entries.delete(id),
        has:(id:string)=>entries.has(id),
        values:()=>entries.values(),
    };
}
type AISidechatCtx = {
    drafts?: ReturnType<typeof createSideDraftBook>;
    busy?: (id:string)=>boolean;
    registry?: {add:(s:any)=>unknown;remove:(s:any)=>unknown};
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
    openSideChatTab?: (spec: { sessionId: string; initialQuestion?:string; ownerId?: string; title: string | undefined; ownerTitle: string; snapAt: number; }) => unknown;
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

function captureSideSource(parentId:string,messages:readonly unknown[],index?:number,selection?:string) {
    const through = index ?? messages.length-1;
    const last = messages[through] as {mid?:string}|undefined;
    if (selection) {
        const role = (last as {role?:string})?.role === 'user' ? 'user' : 'assistant';
        return {version:1,parentId,capturedAt:Date.now(),through:last?.mid || '',
            truncated:true, selection:true, parts:[{role,content:selection}]};
    }
    const parts = sideChatSnapshot(messages,through).map(({role,content})=>({role,content}));
    return {version:1,parentId,capturedAt:Date.now(),through:last?.mid || '',
        truncated:!!selection || parts.length < through+1 || parts.some(p=>p.content.endsWith('…')),parts};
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
    function openSideChat(options?: { session?: SideChatSession | null; index?: unknown; quote?: unknown; question?: string; selected?:boolean; } | null | undefined): SideChatSession | null {
        const opts = options || {};
        const source = opts.session || currentSession();
        const owner = rootOf(source);
        if (!source || !owner?.id) {
            flash('没有可挂靠的母会话', true);
            return null;
        }
        if (isChatSession(source) || isChatSession(owner)) return null;
        if (source._stub) { flash('请先打开来源会话，等历史载入后再追问', true); return null; }
        const messages = source.messages || [];
        const index = opts.index;
        if (index !== undefined && (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= messages.length)) {
            flash('来源消息已变化，请重新选择', true); return null;
        }
        const work = !!ctx.drafts;
        if (work && (owner !== currentSession() || owner.archivedAt || owner._loadError || owner._stub ||
            !owner.messages?.length || owner.worktree || (!owner.workspace && !owner.noWorkspace))) {
            flash('请先打开一个已有消息、未隔离的主会话', true);
            return null;
        }
        if (opts.selected && String(opts.quote || '').length>12000) {
            flash('所选文字超过 12000 字符，请缩短选区后再创建侧聊',true);
            return null;
        }
        const child = createSessionData(work ? '新会话' : '支线 · ' + (source.title || '新会话'));
        // 仅工作会话可以创建讨论支线。
        Object.assign(child, {workspace: source.workspace || '', group: source.group || '', noWorkspace: source.noWorkspace === true,
            profileId: source.profileId || '', modelId: source.modelId || '', accountGroupId: source.accountGroupId || '',
            ctxLimit: source.ctxLimit || 0, systemPrompt: source.systemPrompt || '', promptTemplateId: source.promptTemplateId || '',
            sideOf: owner.id, sideChatMode: 'ask', scope: 'read', desktopEnabled: false,
            approvedPaths: [], readRoots: [], summary: null});
        if (isNoWorkspaceSession(child)) child.workspace = '';
        child.messages = work ? [] : sideChatSnapshot(messages, index);
        const quote = sideChatQuote(source.title, opts.quote);
        if (ctx.drafts) {
            child.id = 'side-v1-' + child.id;
            child.sideChatMode = 'work';
            child.sideSource = captureSideSource(owner.id,messages,index,opts.selected ? String(opts.quote || '') : undefined);
            ctx.drafts.set(child.id, Object.assign(child, {_fixedSource: index !== undefined || !!quote || source !== owner}));
            // 摘录已收进独立的来源区，不能把引用本身当成用户新指令发出去。
            if (opts.question) setDraft(child.id, opts.question);
            const opened = ctx.openSideChatTab?.({sessionId:child.id, initialQuestion:opts.question, ownerId:owner.id,
                title:opts.question?.slice(0,24) || '新侧聊', ownerTitle:owner.title || '', snapAt:Date.now()});
            if (!opened) {
                ctx.drafts.delete(child.id);
                setDraft(child.id, '');
                flash('请在有编辑区的主窗口打开侧聊', true);
                return null;
            }
            return child;
        }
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
        if (side.sideChatMode === 'unsupported' || (side.id && ctx.drafts?.has(side.id))) return false;
        if (side.id && ctx.busy?.(side.id)) { flash('请先停止侧聊再转为独立会话',true); return false; }
        if (side.id && side.sideChatMode === 'work') {
            if (files.get(side.id)?.length || failed.has(side.id)) { flash('请先处理侧聊中尚未发送的附件或失败稿',true); return false; }
            Object.assign(side,{_needsRewrite:true});
            detach(side.id);
        }
        side.sideOf = '';
        side.sideChatMode = '';
        persistSessions();
        renderSessionList();
        flash('已提升为独立会话');
        return true;
    }

    const files = new Map<string,any[]>();
    const failed = new Map<string,{text:string;items:any[]}[]>();
    let mountSequence=0;
    const listeners = new Set<(id:string)=>void>();
    function onDetach(cb:(id:string)=>void) {
        listeners.add(cb);
        return () => listeners.delete(cb);
    }
    function detach(id:string) {
        for (const cb of listeners) cb(id);
        files.delete(id);
        failed.delete(id);
        ctx.drafts?.delete(id);
    }
    const inputs = new Map<string,ReturnType<typeof createSideComposer>>();
    function attachSidePaths(view:string,paths:string[]) {
        const input=inputs.get(view);
        if (!input) throw Error('侧聊已关闭，请重新拖放');
        return input.attach(paths);
    }
    function mountInput(id:string, host:any, ports:Parameters<typeof createSideComposer>[2]) {
        const instance = createSideComposer(id,host,ports,{
            failed:()=>failed.get(id) || [],
            retain:entry=>{
                if (!sessionById(id)) return;
                failed.set(id,[...(failed.get(id)||[]),entry]);
                for (const input of inputs.values()) if (input.id===id) input.recover();
            },
            pop:()=>{failed.get(id)?.shift(); if (!failed.get(id)?.length) failed.delete(id);},
            load:()=>files.get(id) || [],
            save:items=>{ if (items.length) files.set(id,items); else files.delete(id); },
        });
        const view=id+'-'+(++mountSequence);
        host.input.closest('.ai-composer').dataset.dropComposer=view;
        host.input.closest('.ai-composer').dataset.fileDropTarget='ai';
        inputs.set(view,instance);
        return {...instance,dispose:()=>{inputs.delete(view);instance.dispose();}};
    }

    function closeDraft(id:string, text:string) {
        const draft = ctx.drafts?.get(id);
        if (!draft) return;
        if (draft._sending) {
            // 首发等待租约或模型预检时手动关页，失败后仍须能从列表找回。
            draft._closed = true;
            return;
        }
        if (!failed.has(id) && !draft._fixedSource && !text.trim() && !files.get(id)?.length) ctx.drafts?.delete(id);
        else {
            draft._closed = true;
            draft.title = text.slice(0,24) || (files.get(id)?.length ? '侧聊附件' : '侧聊摘录');
        }
        renderSessionList();
    }

    function settings(id:string, key:string | undefined, value:string | undefined, ports:any) {
        const session:any = sessionById(id);
        if (!session || session.sideChatMode !== 'work') return null;
        const models = (ports.config?.profiles || []).flatMap((p:any) => effectiveModelsOf(ports.config,p).map((m:any) =>
            ({key:JSON.stringify([p.id,m.id]), label:[p.name,m.name || m.model].filter(Boolean).join(' · '), p, m})));
        const host = ports.host?.(id);
        const valid = () => (!ports.host || (host && ports.host(id) === host)) && sessionById(id) === session &&
            currentSession()?.id === session.sideOf && !session._stub && workSideAllowed(session,sessionById) &&
            ((!ports.isSessionBusy(id) && !session._sending) || (key==='desktop' && value==='false'));
        if (key && valid()) {
            if (key === 'scope' && value) ports.permissionActions.setScope(value, session, valid,()=>ports.refresh?.(id));
            if (key === 'desktop') ports.permissionActions.setDesktopControlEnabled(session,value==='true',{valid});
            if (key === 'limit') session.ctxLimit = normalizeCtxLimit(Number(value));
            if (key === 'reasoning') {
                if (!value) delete session.reasoningOverride;
                else session.reasoningOverride = {profileId:session.profileId,modelId:session.modelId,level:value==='off'?'none':value};
            }
            if (key === 'plan') ports.permissionActions.setPlanMode(value === 'true', true, false, session);
            if (key === 'model' || key === 'member') {
                const pick = models.find((m:any) => m.key === value);
                if (pick) {
                    ports.pinSessionModel(session, pick.p, pick.m);
                    session.accountGroupId = pick.p.groupId || '';
                }
            }
            if (['limit','reasoning','model','member'].includes(key) && !ctx.drafts?.has(id)) persistSessions();
        }
        return {scope:session.scope, plan:!!session.planMode, model:JSON.stringify([session.profileId, session.modelId]),
            models:models.map(({key,label}:any) => ({key,label}))};
    }

    async function submitSide(id: string, text: string, send: () => Promise<any>) {
        const child = ctx.drafts?.get(id);
        if (!child) return send();
        if (child._sending) return {ok:false, reason:'busy'};
        const parent = sessionById(child.sideOf);
        if (!parent || parent !== currentSession()) return {ok:false, reason:'parent'};
        child._sending = true;
        if (!child._fixedSource) child.sideSource = captureSideSource(child.sideOf,parent.messages || []);
        child.title = splitQuotePrefix(text).body.trim().slice(0,24) || text.slice(0,24) || '侧聊附件';
        if (ctx.registry) ctx.registry.add(child);
        else getSessions().push(child);
        let result;
        try {
            result = await send();
            return result;
        } finally {
            delete child._sending;
            if (result?.ok || child.messages.some((m:any) => m.role === 'user' && m.kind !== 'sidechat-context')) {
                ctx.drafts?.delete(id);
                persistSessions();
                renderSessionList();
            } else {
                if (ctx.registry) ctx.registry.remove(child);
                else {
                    const list = getSessions(), i = list.indexOf(child);
                    if (i >= 0) list.splice(i,1);
                }
                renderSessionList();
            }
        }
    }

    function sideDraftRows() {
        return [...(ctx.drafts?.values() || [])].filter(d=>d._closed);
    }
    function reopenDraft(id:string) {
        const draft = ctx.drafts?.get(id);
        const owner = currentSession();
        if (!draft || !owner || draft.sideOf !== owner.id) return;
        if (ctx.openSideChatTab?.({sessionId:id,title:draft.title,ownerId:owner.id,ownerTitle:owner.title || '',snapAt:draft.createdAt})) {
            draft._closed = false;
            renderSessionList();
        }
    }
    return {attachSidePaths,detach,onDetach,sideDraftRows,reopenDraft,mountInput,settings, closeDraft, submitSide, rootOf, openSideChat, bringBackToParent, promoteSideChat, isSideChat};
}
