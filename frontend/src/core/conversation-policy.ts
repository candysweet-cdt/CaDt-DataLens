// 会话能力与视图位置无关。运行时的授权、只读模式与派单快照只能继续收窄。
export type ConversationKind = 'main' | 'chat' | 'side' | 'subagent';
type Policy = {
    submit:'sessionTurn'|'agentInstruction';
    configure:boolean; attachments:boolean; createSide:boolean; branch:boolean;
    title:'settings'|'firstOwnMessage'|'assignment';
    continuousGoal:boolean;
    summary:'always'|'workTools';
    workMenu:'always'|'workTools'|'never';
    spawn:'ownTree'|'workTools'|'snapshot'|'deny';
};
export const conversationPolicy: Record<ConversationKind, Policy> = {
    main:{continuousGoal:true,summary:'always',workMenu:'always',submit:'sessionTurn',configure:true,attachments:true,createSide:true,branch:true,title:'settings',spawn:'ownTree'},
    chat:{continuousGoal:false,summary:'workTools',workMenu:'workTools',submit:'sessionTurn',configure:true,attachments:true,createSide:false,branch:false,title:'settings',spawn:'workTools'},
    side:{continuousGoal:false,summary:'always',workMenu:'always',submit:'sessionTurn',configure:true,attachments:true,createSide:false,branch:false,title:'firstOwnMessage',spawn:'ownTree'},
    subagent:{continuousGoal:false,summary:'always',workMenu:'never',submit:'agentInstruction',configure:false,attachments:false,createSide:false,branch:false,title:'assignment',spawn:'snapshot'},
};
export const chatInputHint = '有什么想问的，尽管开口...';
export const sideDefaultTitle = '侧边聊天';

type Source = {mode?:unknown; workTools?:unknown; sideOf?:unknown; parentSessionId?:unknown; sideChatMode?:unknown};
export function conversationKind(session: Source | null | undefined):ConversationKind {
    if (session?.parentSessionId) return 'subagent';
    if (session?.sideOf) return 'side';
    return session?.mode === 'chat' ? 'chat' : 'main';
}

export function canShowConversationSummary(session:Source | null | undefined) {
    return conversationPolicy[conversationKind(session)].summary==='always' || session?.workTools===true;
}

export function canShowConversationWorkActions(session:Source | null | undefined) {
    const rule = conversationPolicy[conversationKind(session)].workMenu;
    return rule==='always' || (rule==='workTools' && session?.workTools===true);
}

type SideSource = Source & {
    archivedAt?: unknown; readOnly?: unknown; _loadError?: unknown; _stub?: unknown;
    messages?: unknown; archived?: unknown; _msgCount?: unknown; _archivedCount?: unknown;
};
// 输入历史与首次提问采用相同口径，附件消息即使没有文字也计入。
export function isUserAuthoredTurn(m: Record<string, unknown> | null | undefined): boolean {
    return m?.role === 'user' && !m.systemNote && !m.notice && !m.silent && !m.app && !m.steer;
}

// 草稿、应用通知和系统补充消息不能代替首次提问。文件只读权限不影响会话本身的发送能力。
export function sideChatCreationError(session: SideSource | null | undefined, allowStub = false): string {
    if (!session || !conversationPolicy[conversationKind(session)].createSide) return '当前会话不支持新建侧聊';
    if (session.archivedAt || session.readOnly || session._loadError || session.sideChatMode === 'unsupported')
        return '来源会话不可用，无法创建侧聊';
    // 侧栏不为展示菜单读取正文。点击后先加载会话，创建时再按实际消息校验。
    if (session._stub) return allowStub && (Number(session._msgCount) > 0 || Number(session._archivedCount) > 0)
        ? '' : '请先打开来源会话，等历史载入后再追问';
    const sent = (items: unknown) => Array.isArray(items) && items.some(isUserAuthoredTurn);
    return sent(session.messages) || sent(session.archived) ? '' : '请先发送一条消息';
}

export function canCreateSideChat(session: SideSource | null | undefined, allowStub = false): boolean {
    return !sideChatCreationError(session, allowStub);
}

// 同一判定用于补全、执行与延迟入队，标签页不再根据位置猜测能力。
const workCommands = new Set(['/plan','/init','/worktree']);
export function conversationCommandAllowed(kind:ConversationKind, text:string, session?:SideSource | null) {
    if (kind==='subagent') return false;
    const command = text.trimStart().split(/\s+/,1)[0].toLowerCase();
    if (command==='/side') return conversationPolicy[kind].createSide && (session === undefined || canCreateSideChat(session));
    return kind!=='chat' || !workCommands.has(command);
}

export function permitsDelegation(session:Source, snapshot?:{canSpawn?:boolean;maxDepth?:number},depth=0) {
    const kind = conversationKind(session);
    if (kind==='side' && session.sideChatMode !== 'work') return false;
    const rule = conversationPolicy[kind].spawn;
    if (rule==='workTools') return session.workTools===true;
    if (rule==='snapshot') return !!snapshot && snapshot.canSpawn!==false &&
        (!snapshot.maxDepth || depth+2<=snapshot.maxDepth);
    return rule==='ownTree';
}

export function conversationAction(busy:boolean, content:boolean, resume=false) {
    if (!content && busy) return 'stop';
    if (!content && resume) return 'resume';
    return 'send';
}

export function aiFormatCompactTokens(value: any) {
    const num = Math.max(0, Math.round(Number(value) || 0));
    if (num < 1000) return String(num);
    if (num < 1000000) {
        const k = num / 1000;
        return (k < 100 ? k.toFixed(1) : k.toFixed(0)).replace(/\.0$/, '') + 'K';
    }
    const m = num / 1000000;
    return (m < 10 ? m.toFixed(1) : m.toFixed(0)).replace(/\.0$/, '') + 'M';
}
