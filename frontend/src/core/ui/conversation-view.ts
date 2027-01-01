// 面板直接绑定静态结构，标签页和浮窗从同一份初始模板实例化。
// 绑定只在当前根节点内查找，副本不沿用全局 ID。
import {chatInputHint,aiFormatCompactTokens,conversationAction,conversationPolicy,type ConversationKind} from '../conversation-policy.ts';

const template = typeof document === 'undefined' ? null : document.querySelector?.('#ai-input')?.closest('.ai-composer')?.cloneNode(true) as HTMLElement;
const statTemplate = typeof document === 'undefined' ? null : document.querySelector?.('#ai-stats')?.cloneNode(true) as HTMLElement;
const extras = typeof document==='undefined' ? [] : ['ctx-banner','session-pop','token-pop','ctx-pop','chip-worktree'].map(key=>document.querySelector?.('#ai-'+key)?.cloneNode(true) as HTMLElement).filter(Boolean);
export function createConversationView(root:HTMLElement,kind:ConversationKind,panel=false,textOnly=false) {
    const policy = conversationPolicy[kind];
    root.dataset.conversation=kind;
    root.classList.add('conversation-view');
    const body = panel ? root.querySelector<HTMLElement>('#ai-messages')! : document.createElement('div');
    const composer = panel ? root.querySelector<HTMLElement>('.ai-composer')! : template?.cloneNode(true) as HTMLElement;
    const stats = panel ? root.querySelector<HTMLElement>('#ai-stats')! : statTemplate?.cloneNode(true) as HTMLElement;
    const todos = panel ? root.querySelector<HTMLElement>('#ai-todos')! : document.createElement('div');
    if (!composer || !stats) throw Error('未加载会话模板');
    const nodes = new Map<string,HTMLElement>();
    if (!panel) {
        body.className='ai-messages conversation-body';
        body.setAttribute('role','log');
        todos.className='ai-todos hidden';
        if(kind!=='main' || textOnly) composer.querySelector('#ai-worktree')?.remove();
        if(!policy.configure) composer.querySelector('#ai-archived-banner')?.remove();
        if (!policy.configure) composer.querySelectorAll('#ai-permission,#ai-plan,#ai-model-chip').forEach(n=>n.remove());
        if (!policy.attachments) composer.querySelectorAll('#ai-attach-btn,#ai-attach,#ai-voice-input,#ai-suggestion').forEach(n=>n.remove());
        if(textOnly){
            const bar=composer.querySelector('.ai-composer-bottom')!;
            bar.replaceChildren(...['hint','stop','send'].map(id=>composer.querySelector('#ai-'+id)!));
            composer.querySelectorAll('#ai-expand-btn,#ai-attach,#ai-suggestion').forEach(node=>node.remove());
        }
        if(policy.submit==='agentInstruction'){
            // 任务指示只有纯文本和提交动作。停止保留在任务头部。
            const wrap=composer.querySelector('.ai-input-wrap')!;
            const send=composer.querySelector('#ai-send')!;
            const queue=composer.querySelector('#ai-queue')!;
            wrap.querySelector('#ai-expand-btn')?.remove();
            composer.replaceChildren(queue,wrap,send);
            composer.classList.add('ai-instruction');
        }
        stats.removeAttribute('id');
        if(!policy.configure) stats.querySelector('#ai-quota-pill')?.remove();
    }
    if(!panel) for(const group of [composer,stats]) for(const node of group.querySelectorAll<HTMLElement>('[id]')){
        nodes.set(node.id,node);
        if(!panel) node.removeAttribute('id');
    }
    const get=(key:string)=>panel ? root.querySelector<HTMLElement>('#ai-'+key)! : nodes.get('ai-'+key)!;
    const button=(key:string)=>get(key) as HTMLButtonElement;
    const statsWrap=panel ? stats.parentElement! : document.createElement('div');
    if(!panel){
        statsWrap.className='ai-stats-wrap';
        button('voice-input')?.classList.add('session-voice-input');
        if (kind==='chat') {
            statsWrap.append(button('permission'));
            get('visual-notice').classList.add('ai-visual-notice');
            get('input').setAttribute('placeholder',chatInputHint);
        }
        statsWrap.append(stats);
        for(const template of extras){
            const clone=template.cloneNode(true) as HTMLElement;
            if(clone.id==='ai-chip-worktree'){
                if(kind==='main' && !textOnly){
                    clone.removeAttribute('id');
                    nodes.set('ai-chip-worktree',clone);
                    get('hint')?.before(clone);
                }
                continue;
            }
            if(!policy.configure && clone.id==='ai-ctx-pop') continue;
            const banner=clone.id==='ai-ctx-banner';
            if(banner && !policy.configure) continue;
            for(const node of [clone,...clone.querySelectorAll<HTMLElement>('[id]')]){
                nodes.set(node.id,node);
                node.removeAttribute('id');
            }
            if(banner) composer.prepend(clone);
            else statsWrap.append(clone);
        }
        root.append(body,todos,composer,statsWrap);
    }
    const statNodes = {stats,statsTurns:get('stats-turns'),statsSpeed:get('stats-speed'),statsTotal:get('stats-total'),
        statsCache:get('stats-cache'),statsTokenBtn:get('stats-token'),statsSep:get('stats-sep'),
        statsCtxPct:get('stats-ctx-pct'),ctxRing:get('ctx-ring'),ctxBtn:get('ctx-btn'),statsSessionBtn:get('stats-session')};
    const refs:Record<string,HTMLElement>={statsWrap,...statNodes};
    for(const [key,node] of nodes) refs[key==='ai-worktree'?'worktreeToggle':key.slice(3).replace(/-([a-z])/g,(_,c)=>c.toUpperCase())]=node;
    return {refs,root:composer,body,todos,stats,statsWrap,statNodes,button,takeover:get('takeover'),input:get('input') as HTMLTextAreaElement,
        queue:get('queue'),chips:get('attach'),hint:get('hint'),send:button('send'),stop:button('stop')};
}

export function syncConversationAction(el:{send?:HTMLElement|null;stop?:HTMLElement|null},busy:boolean,hasContent:boolean,resume=false){
    const action=conversationAction(busy,hasContent,resume);
    el.stop?.classList.toggle('hidden',action!=='stop');
    el.send?.classList.toggle('hidden',action==='stop');
    return action;
}

type Stats = {rounds?:number;steps?:number;total?:number;speed?:number;cacheRate?:number;ctxPct?:number;windowSize?:number;extra?:string};
type StatNodes = Partial<Record<keyof ReturnType<typeof createConversationView>['statNodes'],HTMLElement|null>>;
export function renderConversationMetrics(el:StatNodes,stats:Stats|null,options:{
    hasHistory?:boolean;tokenVisible?:boolean;
}={}){
    const visible=!!stats && (options.hasHistory ?? !!(stats.rounds || stats.steps || stats.total || stats.windowSize || stats.extra));
    el.stats?.classList.toggle('hidden',!visible);
    if(visible && stats) renderConversationStats(el,stats,!!(options.hasHistory || stats.rounds || stats.steps),options.tokenVisible);
    return visible;
}
export function renderConversationStats(el:StatNodes,s:Stats,showTurns=true,tokenVisible=!!s.total) {
    const item = (node:HTMLElement|null|undefined,text:string) => {
        if (!node) return;
        if(node.textContent!==text) node.textContent=text;
        node.classList.toggle('hidden',!text);
    };
    const turns=showTurns ? (s.rounds||0)+' 轮'+(s.steps==null?'':' '+s.steps+' 步') : '';
    item(el.statsTurns,[s.extra,turns].filter(Boolean).join(' · '));
    item(el.statsSpeed,s.speed ? s.speed+' tok/s':'');
    item(el.statsTotal,s.total ? aiFormatCompactTokens(s.total)+' tok':'');
    item(el.statsCache,s.cacheRate ? '缓存命中 '+s.cacheRate+'%':'');
    el.statsSessionBtn?.classList.toggle('hidden',!(turns || s.extra || s.speed));
    el.statsTokenBtn?.classList.toggle('hidden',!tokenVisible);
    el.statsSep?.classList.toggle('hidden',!tokenVisible || !(turns || s.extra || s.speed));
    const pct=Math.max(0,s.ctxPct||0);
    item(el.statsCtxPct,pct+'%');
    el.ctxBtn?.classList.toggle('hidden',s.ctxPct==null || s.windowSize===0);
    el.ctxRing?.style.setProperty('--ctx-pct',String(Math.min(100,pct)));
}
