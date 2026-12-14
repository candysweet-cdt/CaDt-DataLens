import type {Command, Host, Snapshot, Ticket} from './context.ts';

// No eager open, no personal tab adoption, and no fallback to the ordinary
// session browser when a page is closed while an action is waiting.
export function browserPort(host:Host, rpc:Command, snapshot:()=>Snapshot) {
    const opening=new Map<string,Promise<Ticket>>();
    const busy=new Set<string>();
    function own(id:string) {
        const s=snapshot();
        return s.browsers?.find(x=>x.target===id && x.owner===s.owner);
    }
    async function launch(target:string):Promise<Ticket> {
        if(!host.runHostAppAction || !host.backend.BrowserState) throw new Error('当前窗口无内嵌浏览器，请在主窗口继续');
        const lease=(await rpc('open',{target})).ticket!;
        let tab='';
        try {
            const opened=await host.runHostAppAction('open_browser_tab',{
                url:'about:blank',mode:'tab',activate:true,profileKey:lease.profile,
                aiSessionId:'steward-'+lease.id,aiSessionTitle:'管家专属浏览器',
            });
            tab=String(opened?.browserTab?.id || '');
            if(!tab) throw new Error('专属网页未打开');
            return (await rpc('ready',{target,id:lease.id,value:tab})).ticket!;
        } catch(error) {
            if(tab && host.closeBrowserTab) await Promise.resolve(host.closeBrowserTab(tab)).catch(()=>{ /* 宿主已关闭时只报告最初的打开失败。 */ });
            await rpc('close',{id:lease.id,target}).catch(()=>{ /* 宿主已关闭时只报告最初的打开失败。 */ });
            throw error;
        }
    }
    async function open(target:string) {
        const pending=opening.get(target);
        if(pending)return pending;
        const current=own(target);
        if(current) {
            if(current.state!=='ready')throw new Error('网页正由你接管或尚未就绪');
            return current;
        }
        const request=launch(target).finally(()=>opening.delete(target));
        opening.set(target,request);
        return request;
    }
    async function verify(l:Ticket) {
        const state=await host.backend.BrowserState(l.tab);
        if(!state || state.id!==l.tab)throw new Error('网页已关闭，未自动重开');
        await rpc('touch',{id:l.id,target:l.target,value:l.tab});
        return state;
    }
    async function attach(session:any,target:string) {
        if(busy.has(target))throw new Error('此分区仍有网页操作在途');
        busy.add(target);
        try {
            const existing=own(target);
            if(session.browserTabId && session.browserTabId!==existing?.tab)throw new Error('原网页已关闭，未自动重开');
            const l=await open(target);
            await verify(l);
            session.browserTabId=l.tab;
            session.browserTabAdopted=false;
            session.browserBackgroundGrant=false;
            session.browserActAllowOrigins=[];
            session.browserScriptAllow=[];
            return ()=>verify(l);
        }catch(error){busy.delete(target);throw error}
    }
    async function change(l:Ticket,op:'close'|'take'|'return'|'view',request?:{toolId:string;ticketId:string}) {
        if(busy.has(l.target))throw new Error('等当前网页操作结束后再切换控制权');
        if(own(l.target)?.id!==l.id)throw new Error('请在网页所属窗口继续');
        if(op==='close') {
            if(!host.closeBrowserTab)throw new Error('请在标签栏关闭专属网页');
            await host.closeBrowserTab(l.tab);
            await rpc('snapshot');
            return;
        }
        if(op!=='view')await rpc(op,{id:l.id,target:l.target,...request});
        if(op==='view'||op==='take')await host.showBrowserTab?.(l.tab,{aiSessionTitle:'管家专属浏览器'});
    }
    async function reap() {
        const s=snapshot();
        for(const l of s.browsers||[]) {
            if(l.owner===s.owner && l.state==='ready' && !busy.has(l.target) && Date.now()-l.at>300000)
                await change(l,'close');
        }
    }
    return {attach,open,change,reap,finish:(target:string)=>busy.delete(target),busy:(id:string)=>busy.has(id)};
}
