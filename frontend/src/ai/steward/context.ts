// Only an in-memory execution facade carries this symbol. A model, JSON session
// or restored workspace cannot turn a normal session into a steward execution.
export const stewardTarget = Symbol('steward-target');

export type Model = {key:string; account:string; modelId:string; provider:string; model:string; host:string; label:string; reasoning?:string};
export type Grant = {id:string; root:string; version:string; scope:'read'|'edit'};
export type Tool = {name:string; description:string; parameters:Record<string,unknown>};
export type Call = {id:string; name:string; arguments:string};
export type Ticket = {id:string; owner:string; state:string; tab:string; profile:string; at:number; target:string; taskId?:string; questionId?:string};
export type Limits={parallel:number; children:number; rounds:number; daily:number; tokens:number};
export type Work={id:string; ticket:string; call:Call; tool:Tool};
export type Note={id:string; text:string; at:number; source:string; kind?:string; due?:number;
    archived?:boolean; deleted?:boolean; previous?:string; notified?:boolean};
export type Task = {
    root?:string; parent?:string; requestId?:string; host?:string; summary?:string;
    prompt?:{id:string; text:string; options?:string[]; reportId?:string; handoff?:string};
    steps?:{at:number;kind:string;ref:string}[]; agentRoute?:Model;
    id:string; at:number; route:Model; user:string; answer:string; status:string; reason?:string;
    targets:Grant[]; rounds:number; tokens:number; browser:boolean; webActions?:boolean;
    evidence:{name:string; target:string; state:string; at:number}[];
};
export type Snapshot = {
    work?:Work[]; limits:Limits; candidates?:Model[];
    notices?:{id:string;at:number;text:string;ref:string;unread:boolean}[];
    attempts?:{rootTaskId:string;agentId?:string;callKind:string;model:string;ts:number;charged:number;known:boolean;requestState:string;statusCode:number}[];
    watches?:import('./watch.ts').Watch[];
    owner:string; revision:number; identity:{id:string; sessionId:string; name:string};
    grants:Grant[]; tasks:Task[]; models?:Model[]; binding?:Model; calls?:Call[];
    notes:Note[];
    browser:string; browsers?:Ticket[]; taskId?:string; ticket?:Ticket; rules?:unknown;
};
export type Command = (op:string, values?:Record<string,unknown>)=>Promise<Snapshot>;
export type Host = {
    panel:HTMLElement;
    backend:any;
    toolsForScope:(scope:string,plan:boolean,session:any)=>Tool[];
    executeTool:(name:string,input:any,ctx:any)=>Promise<unknown>;
    decideApproval:(message:any,approved:boolean,remember:string,extra:any)=>void;
    cancelPendingApprovals:(reason:string,id:string)=>void;
    runHostAppAction:((action:string,params:any)=>Promise<any>)|null;
    showBrowserTab:((id:string,info?:any)=>any)|null;
    closeBrowserTab:((id:string)=>any)|null;
    getWindowWorkspaceForScope:()=>string;
};
export type Review = {title:string; detail:string; targets?:Grant[]; label:string; deny:string};
export type Ask = (info:Review)=>Promise<{yes:boolean; target?:string}>;
export const running = (t:Task) => ['queued','thinking','waiting','executing','joining'].includes(t.status);

// 执行 facade：把管家任务的一个授权目标包装成宿主工具链（toolsForScope / executeTool）
// 认得的 session 形状——它是本模块与 ai-panel 的隐式契约，不是普通会话。
// ⚠ executeTool 演进时若新增对 session 字段的依赖，必须回到这里同步补齐（否则是静默失效，
// 不是编译错误）；关键身份字段在下方 defineProperty 冻结，防止工具就地把它变成别的工作区。
export function execution(task:Task, grant:Grant) {
    if(!grant.root && grant.id!=='browser') throw new Error('没有明确的项目根');
    const target = {root:grant.root, id:grant.id, rules:{} as unknown};
    const session:any = {
        id:'steward-' + task.id + '-' + grant.id, title:'管家 · '+(grant.root || '专属网页'),
        [stewardTarget]:target, workspace:grant.root, scope:grant.scope, planMode:false,
        profileId:task.route.account, modelId:task.route.modelId, accountGroupId:'',
        messages:[], archived:[], todos:[], reminders:[], changes:[], approvedPaths:[], approvedReadRoots:[],
        browserTabId:'', browserTabAdopted:false, browserScriptAllow:[], browserActAllowOrigins:[],
        browserBackgroundGrant:false, desktopEnabled:false, round:0,
    };
    // Permissions never follow the active window. A capability that mutates a
    // session in place must not silently turn this into another workspace.
    for (const key of ['id','workspace','scope','profileId','modelId','accountGroupId']) {
        Object.defineProperty(session,key,{writable:false,configurable:false});
    }
    return session;
}
export function projectRoot(value:string) {
    return value.trim().replace(/\\/g,'/').replace(/\/+$/,'').toLowerCase();
}
export function catalog(host: Pick<Host,'toolsForScope'>, task:Task, sessions:Map<string,any>) {
    const result = new Map<string,Tool>();
    for (const session of sessions.values()) {
        const defs = host.toolsForScope(session.scope,!!session.planMode,session);
        for (const def of defs) {
            if (def.name==='browser_batch') continue;
            const browser = def.name.startsWith('browser_');
            if (session[stewardTarget].id==='browser' && !browser) continue;
            if ((browser || def.name==='hidden_browser_read') && !task.browser) continue;
            if (!result.has(def.name)) result.set(def.name,def);
        }
    }
    return Array.from(result.values());
}

export function checkAction(host: Pick<Host,'getWindowWorkspaceForScope'>, session:any, name:string, args:any) {
    if(name==='browser_batch') throw new Error('管家请使用逐项授权的浏览器工具');
    const root=session[stewardTarget].root;
    if(!root && !name.startsWith('browser_')) throw new Error('此操作必须选择工作区');
    if(name==='app_control') {
        // A tool call must not turn into adoption of a personal tab, or change
        // the project/model/permission that owns this execution.
        const action=String(args.action||'').trim();
        const params=args.params||{};
        if(/^(?:get_editor|get_content|goto_line|set_view|split_editor|list_bookmarks|add_bookmark|remove_bookmark|clear_bookmarks|goto_bookmark)$/.test(action)
            && (typeof params.target!=='string' || !/^(?:[a-z]:[\\/]|\/)/i.test(params.target)))
            throw new Error('请明确指定目标工作区中已打开文件的完整路径，不能默认使用活动标签');
        if(/^(?:activate_tab|close_tab|move_tab|move_tab_to_group)$/.test(action) && !params.id && !params.path)
            throw new Error('请提供明确的标签 ID 或路径，不能使用活动标签或标签序号');
        if(/^(?:open_folder|open_browser_tab|adopt_browser_tab|close_browser_tab|ai_switch_session|compact_session|create_account_group|dissolve_account_group)$/.test(action))
            throw new Error('此操作会改变执行身份或作用域，请在对应设置中手动确认');
        if(!root||projectRoot(host.getWindowWorkspaceForScope())!==projectRoot(root))
            throw new Error('界面操作需要在目标工作区窗口内继续，未借用当前窗口');
    }
    if(name.startsWith('browser_') && args.url && !/^https?:\/\//i.test(String(args.url)))
        throw new Error('专属浏览器只接受明确的网页地址');
}
