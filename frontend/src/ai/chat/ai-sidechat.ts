import {maskObjectLocators} from '../../core/ai-settings/composer-objects.ts';
import {sideDefaultTitle,sideChatCreationError} from '../../core/conversation-policy.ts';
// 工作侧聊共享主会话发送链路，独立持有草稿和权限。旧追问仍限制为文本问答。
import {workSideAllowed,promoteWorkSide} from '../session/side-work.ts';
import {forkSideHistory} from '../session/ai-session-fork.ts';
import {composerControl} from '../../core/text/composer-editor.ts';
import {mountSessionInput} from './session-input-ports.ts';
import type {ComposerSessionSpan} from './composer-serialization.ts';
import {splitTurnReminderPrefix} from './ai-turn-reminder.ts';
import {splitQuotePrefix} from './ai-quote.ts';
import {aiTextOf, AI_WRITE_SCOPES} from '../core/ai-constants.ts';
import {reasoningSnapshot} from '../core/ai-session-reasoning.ts';
import {isChatSession, isNoWorkspaceSession} from '../session/ai-session-scope.ts';

// 会话对象的最小面（ai-session-store 的会话数据；sideOf 是支线元数据）。
type SideChatSession = {
    id?: string;
    title?: string;
    sideOf?: string;
    scope?: string;
    approvedPaths?: readonly string[];
    readRoots?: readonly string[];
    workspace?: string;
    messages?: ReadonlyArray<unknown>;
    _stub?: boolean;
    archivedAt?: number; worktree?: unknown; _loadError?: unknown;
    group?: string; noWorkspace?: boolean; profileId?: string; modelId?: string; accountGroupId?: string;
    ctxLimit?: number; systemPrompt?: string; promptTemplateId?: string;
    reasoningOverride?: unknown; sideChatMode?: string; sideSource?: unknown;
    changes?: ReadonlyArray<{ relPath?: unknown; path?: unknown; added?: unknown; removed?: unknown; }>;
};
// 未输入的空侧聊不进入工作区会话表。调用者只拿按 ID 操作的端口。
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
    hydrate?:(s:any)=>Promise<unknown>;
    changingIsolation?:(id:string)=>boolean;
    discardEmpty?:(session:any)=>void;
    dropDraft?:(id:string)=>void;
    busy?: (id:string)=>boolean;
    registry?: {add:(s:any)=>unknown;remove:(s:any)=>unknown};
    getSessions: () => SideChatSession[];
    sessionById: (id: string) => SideChatSession | null;
    currentSession: () => SideChatSession | null;
    createSessionData: (title: string) => SideChatSession & { id: string; };
    persistSessions: () => void;
    switchSession: (id: string, source?: string) => void;
    renderSessionList: () => void;
    delivery?:{has:(id:string)=>boolean;delete:(id:string)=>void};
    readItems?:(id:string)=>any[];
    readLinks?:(id:string)=>ComposerSessionSpan[];
    setDraft: (id: string, text: string,items?:any[],links?:ComposerSessionSpan[]) => void;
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
        const body = m.role === 'user' ? maskObjectLocators(splitQuotePrefix(splitTurnReminderPrefix(m.content).body).body) : m.content;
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

    // 解析所属主会话，供回传和旧问答升级使用。
    function rootOf(session: SideChatSession | null | undefined): SideChatSession | null {
        if (!session) return null;
        const sideOf = aiTextOf(session.sideOf).trim();
        if (!sideOf) return session;
        return sessionById(sideOf) || null;
    }

    // 标签页可能展示另一主会话。与会话列表的「新建侧聊」一致，先激活来源再核对归属。
    async function openSideChatFromMessage(opts: Parameters<typeof openSideChat>[0]) {
        const source = opts?.session;
        if (source?.id && source !== currentSession()) {
            if (sideChatCreationError(source) || sessionById(source.id) !== source) return;
            await switchSession(source.id, 'side-create');
            if (currentSession() !== source) return;
        }
        return openSideChat(opts);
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
        // 旧问答升级时复制问答内容，但创建资格仍取所属主会话。
        const error = sideChatCreationError(source.sideChatMode === 'ask' ? owner : source);
        if (error) { flash(error, true); return null; }
        if (source.archivedAt || source._loadError || isChatSession(source)) {
            flash('来源会话不可用，无法创建侧聊',true);
            return null;
        }
        if (source._stub) { flash('请先打开来源会话，等历史载入后再追问', true); return null; }
        const messages = source.messages || [];
        const index = opts.index;
        if (index !== undefined && (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= messages.length)) {
            flash('来源消息已变化，请重新选择', true); return null;
        }
        const work = !!ctx.drafts;
        if (work && (owner !== currentSession() || owner.archivedAt || owner._loadError || owner._stub ||
            ctx.changingIsolation?.(owner.id) || ctx.changingIsolation?.(source.id!) || (!owner.workspace && !owner.noWorkspace))) {
            flash('请先打开可用的主会话，并等待工作区切换结束', true);
            return null;
        }
        const child = createSessionData(work ? sideDefaultTitle : '支线 · ' + (source.title || '新会话'));
        // 仅工作会话可以创建讨论支线。
        Object.assign(child, {workspace: source.workspace || '', group: source.group || '', noWorkspace: source.noWorkspace === true,
            profileId: source.profileId || '', modelId: source.modelId || '', accountGroupId: source.accountGroupId || '',
            ctxLimit: source.ctxLimit || 0, systemPrompt: source.systemPrompt || '', promptTemplateId: source.promptTemplateId || '',
            sideOf: owner.id, sideChatMode: 'ask', scope: 'read', desktopEnabled: false,
            approvedPaths: [], readRoots: [], summary: null});
        if (isNoWorkspaceSession(child)) child.workspace = '';
        child.messages = work ? [] : sideChatSnapshot(messages, index);
        const quote = work ? '' : sideChatQuote(source.title, opts.quote);
        if (ctx.drafts) {
            child.id = 'side-v1-' + child.id;
            child.sideChatMode = 'work';
            // 仅在创建时复制主会话的文件授权，之后主侧各自维护。
            child.scope = owner.scope && AI_WRITE_SCOPES.includes(owner.scope) ? owner.scope : 'read';
            child.approvedPaths = Array.isArray(owner.approvedPaths) ? owner.approvedPaths.slice() : [];
            child.readRoots = Array.isArray(owner.readRoots) ? owner.readRoots.slice() : [];
            // 所有入口继承当前完整历史，消息下标仅用于输入区引用。
            const history=forkSideHistory(source);
            if (!history) { flash('无法复制来源会话，侧聊未创建',true); return null; }
            Object.assign(child,history);
            if (source.worktree) child.worktree=structuredClone(source.worktree);
            // 思考覆盖随侧聊继承，但只带「键仍指向侧聊继承到的账号+模型」的那份：
            // 来源会话的失配/畸形覆盖（账号被删的回落场景等）不能跟着带过去。
            const inheritedOverride = reasoningSnapshot(source.reasoningOverride).reasoningOverride;
            if (inheritedOverride && inheritedOverride.profileId === child.profileId && inheritedOverride.modelId === child.modelId) {
                child.reasoningOverride = inheritedOverride;
            }
            const draft=Object.assign(child, {_fixedSource: index !== undefined || !!opts.quote || source !== owner});
            if (index !== undefined || opts.quote) {
                const at=index ?? messages.length-1;
                const origin=messages[at] as {role?:string;content?:string};
                const content=opts.selected ? aiTextOf(opts.quote) :
                    splitQuotePrefix(splitTurnReminderPrefix(opts.quote ?? origin?.content).body).body;
                if (content.trim()) Object.assign(draft,{_pendingQuote:{
                    source:origin?.role,index:at,scope:opts.selected ? 'selection' : 'message',content,
                }});
            }
            ctx.drafts.set(child.id, draft);
            if (opts.question) setDraft(child.id, opts.question);
            const opened = ctx.openSideChatTab?.({sessionId:child.id, initialQuestion:opts.question, ownerId:owner.id,
                title:sideDefaultTitle, ownerTitle:owner.title || '', snapAt:Date.now()});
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
        if (side._stub && ctx.hydrate) {
            void ctx.hydrate(side).then(()=>{
                if (!side._stub && sessionById(side.id!)===side) promoteSideChat(side);
                else flash('侧聊历史未载入，请重新打开后提升',true);
            }).catch(()=>flash('侧聊历史载入失败',true));
            return false;
        }
        if (side._stub || side._loadError || side.sideChatMode === 'unsupported' || (side.id && ctx.drafts?.has(side.id))) return false;
        if (side.id && ctx.busy?.(side.id)) { flash('请先停止侧聊再转为独立会话',true); return false; }
        if (side.id && side.sideChatMode === 'work') {
            if (failed.has(side.id)) { flash('请先处理侧聊中尚未发送的附件或失败稿',true); return false; }
            detach(side.id);
        }
        promoteWorkSide(side);
        persistSessions();
        renderSessionList();
        flash('已提升为独立会话');
        return true;
    }

    const transient = new Map<string,any[]>();
    const itemsOf=(id:string)=>ctx.readItems?.(id) || transient.get(id) || [];
    const failed = ctx.delivery || new Set<string>();
    let mountSequence=0;
    const listeners = new Set<(id:string)=>void>();
    function onDetach(cb:(id:string)=>void) {
        listeners.add(cb);
        return () => listeners.delete(cb);
    }
    function detach(id:string) {
        for (const cb of listeners) cb(id);
        transient.delete(id);
        failed.delete(id);
        ctx.drafts?.delete(id);
    }
    const inputs = new Map<string,ReturnType<typeof mountSessionInput>>();
    function attachSidePaths(view:string,paths:string[],dropPoint?:{x:number;y:number}) {
        const input=inputs.get(view);
        if (!input?.attach) throw Error('当前侧聊无法接收附件');
        return input.attach(paths,dropPoint);
    }
    function mountInput(id:string, host:any, ports:Parameters<typeof mountSessionInput>[2]) {
        const draft=ctx.drafts?.get(id);
        const instance = mountSessionInput(id,host,ports,{
            initialQuote:draft?._pendingQuote,
            load:()=>itemsOf(id),links:ctx.readLinks?.(id),
            save:(items,links)=>{ if (!ctx.readItems) transient.set(id,items);
                saveDraft(id,composerControl(host.input).value,items,false,links); },
        });
        if(host.textOnly) return instance;
        if (draft?._pendingQuote) delete draft._pendingQuote;
        const view=id+'-'+(++mountSequence);
        host.input.closest('.ai-composer').dataset.dropComposer=view;
        host.input.closest('.ai-composer').dataset.fileDropTarget='ai';
        inputs.set(view,instance);
        return {...instance,dispose:()=>{inputs.delete(view);instance.dispose();}};
    }

    // 首次产生正文或附件草稿时登记为正常工作会话，复用会话日志和主输入框的草稿存储。
    function saveDraft(id:string,text:string,items?:any[],explicit=false,links?:ComposerSessionSpan[]) {
        const draft=ctx.drafts?.get(id);
        if (draft && !draft._sending && (explicit || items?.length || text.trim()) && !sessionById(draft.sideOf)?.archivedAt) {
            if (ctx.registry) ctx.registry.add(draft);
            else getSessions().push(draft);
            ctx.drafts?.delete(id);
            persistSessions();
            renderSessionList();
        }
        if (sessionById(id)) setDraft(id,text,items,links);
    }

    function closeDraft(id:string, text:string) {
        const draft = ctx.drafts?.get(id);
        const empty = !failed.has(id) && !text.trim() && !itemsOf(id).length && !ctx.busy?.(id) && !ctx.changingIsolation?.(id);
        if (!draft) {
            const session = sessionById(id);
            if (empty && session?.sideOf && session.sideChatMode === 'work') ctx.discardEmpty?.(session);
            return;
        }
        if (draft._sending) {
            // 首发等待租约或模型预检时手动关页，失败后仍须能从列表找回。
            draft._closed = true;
            return;
        }
        if (empty && !draft._pendingQuote) {
            ctx.drafts?.delete(id);
            transient.delete(id);
            ctx.dropDraft?.(id);
        }
        else {
            draft._closed = true;
        }
        renderSessionList();
    }

    function settings(id:string, key:string | undefined, value:string | undefined, ports:any) {
        const session:any = sessionById(id);
        if (!session || (session.sideOf && session.sideChatMode !== 'work') || session.sideChatMode==='unsupported') return null;
        const host = ports.host?.(id);
        const valid = () => (!ports.host || (host && ports.host(id) === host)) && sessionById(id) === session &&
            (!session.sideOf || currentSession()?.id === session.sideOf) && !session._stub && !session.archivedAt && !session._loadError && workSideAllowed(session,sessionById) &&
            ((!ports.isSessionBusy(id) && !session._sending) || (key==='desktop' && value==='false'));
        if (key && valid()) {
            if (key === 'scope' && value) ports.permissionActions.setScope(value, session, valid,()=>ports.refresh?.(id));
            if (key === 'desktop') ports.permissionActions.setDesktopControlEnabled(session,value==='true',{valid});
            if (key === 'visual' && isChatSession(session) && value) ports.permissionActions.setVisualMode(value,session);
            if (key === 'plan' && (!isChatSession(session) || value==='false')) ports.permissionActions.setPlanMode(value === 'true', true, false, session);
        }
        return {scope:session.scope,plan:!!session.planMode};
    }

    async function submitSide(id: string, text: string, send: () => Promise<any>) {
        const child = ctx.drafts?.get(id);
        if (!child) return send();
        if (child._sending) return {ok:false, reason:'busy'};
        const parent = sessionById(child.sideOf);
        if (!parent || parent.archivedAt || parent !== currentSession()) return {ok:false, reason:'parent'};
        child._sending = true;
        if (ctx.registry) ctx.registry.add(child);
        else getSessions().push(child);
        let result;
        try {
            result = await send();
            return result;
        } finally {
            delete child._sending;
            if (result?.ok || child.messages.some((m:any) => m.role === 'user' && !m.sideInherited && m.kind !== 'sidechat-context')) {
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

    function upgrade(id:string) {
        const source=sessionById(id);
        const parent=rootOf(source);
        if (!source || source.sideChatMode!=='ask' || !parent || parent!==currentSession() ||
            ctx.busy?.(id) || source._loadError || source._stub) return false;
        // 旧记录仍保持只读问答，显式创建工作副本，不就地改变旧格式。
        const child=openSideChat({session:{...source,workspace:parent.workspace,noWorkspace:parent.noWorkspace,
            worktree:parent.worktree,scope:parent.scope}});
        if (child?.id) saveDraft(child.id,'',undefined,true);
        return !!child;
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
    function applyComposerDisplay() {
        for(const input of inputs.values()) input.applyDisplay();
    }
    return {openSideChatFromMessage,applyComposerDisplay,upgrade,hasFailed:(id:string)=>failed.has(id),saveDraft,attachSidePaths,detach,onDetach,sideDraftRows,reopenDraft,mountInput,settings, closeDraft, submitSide, rootOf, openSideChat, bringBackToParent, promoteSideChat, isSideChat};
}
