// 仅供已由 measure-window-boot 核验的隔离可执行。只创建合成数据和本次新建的窗口。
import assert from 'node:assert/strict';
import {monitorChannelName} from '../src/core/platform/broadcast-channels.ts';
export async function checkConcurrentMonitor({main,view,targets,until,attachPage,record}){
    const gid='group-monitor-concurrency', p1='P3 synthetic ordinary-only',p2='P3 synthetic group-only';
    const root=await main.evaluate('window.__backend.AIAppDir()');
    let src,group,sourceID,groupID;
    async function opened(op){
        const before=new Set((await targets()).map(x=>x.id));await op();
        const target=await until(async()=>(await targets()).find(x=>!before.has(x.id)));
        return [await attachPage(target),target.id];
    }
    async function offer(src,kind,id,key,text,ts=3){
        await src.evaluate(`(()=>{
            const epoch=crypto.randomUUID(), w=new BroadcastChannel(${JSON.stringify(monitorChannelName(kind,id))});
            const deadline=setTimeout(()=>w.close(),4500);
            w.onmessage=({data})=>{if(data.type!=='read'||data.epoch!==epoch)return;
                w.postMessage({type:'snapshot',peer:data.peer,row:{key:${JSON.stringify(key)},mid:'',epoch,rev:1,ended:false,text:${JSON.stringify(text)},ts:${ts},name:'',note:''}});
                clearTimeout(deadline);w.close();
            };w.postMessage({type:'offer',epoch});})()`);
    }
    try{
        [src,sourceID]=await opened(()=>main.evaluate('window.__backend.OpenNewWindow()'));
        await src.waitFor('!!window.__backend && !document.documentElement.classList.contains("app-booting")');
        assert.equal(await src.evaluate('window.__backend.AIAppDir()'),root);
        const marker='P3 group disk '+gid;
        const log=[{kind:'header',v:2,id:gid,title:'P3 合成群',memberIds:['a','b']},
            {kind:'msg',gid:'m1',agentName:'甲',role:'assistant',content:marker,turnId:'g#1',ts:1,timing:{startedAt:1}}].map(x=>JSON.stringify(x)).join('\n')+'\n';
        await src.evaluate('window.__backend.AIGroupAppend('+JSON.stringify(gid)+','+JSON.stringify(log)+')');
        [group,groupID]=await opened(()=>src.evaluate('window.__backend.PopOutSession('+JSON.stringify(gid)+',"group","")'));
        await group.waitFor("document.querySelector('.monitor-row-text')?.textContent.includes("+JSON.stringify(marker)+")");
        await Promise.all([offer(src,'group',gid,'g#a-1',p2),offer(main,'session','session-monitor-fixture','s#b-1',p1)]);
        await group.waitFor("document.querySelector('.monitor-body')?.textContent.includes("+JSON.stringify(p2)+")");
        await view.waitFor("document.querySelector('.monitor-body')?.textContent.includes("+JSON.stringify(p1)+")");
        assert.equal(await group.evaluate("document.querySelector('.monitor-body').textContent.includes("+JSON.stringify(p1)+")"),false);
        assert.equal(await view.evaluate("document.querySelector('.monitor-body').textContent.includes("+JSON.stringify(p2)+")"),false);
        // 只关本测试通过 OpenNewWindow 刚刚创建、并已核对隔离根的原窗，不对主视图或任何已有窗口调用。
        await src.evaluate("void window.__backend.ForceClose()");
        await until(async()=>!(await targets()).some(t=>t.id===sourceID));
        await group.click('.aux-window-btn:first-of-type');
        await group.waitFor("document.querySelector('.monitor-status').textContent.includes('原会话窗口已关闭')");
        await group.click('.aux-window-btn:last-child');
        await until(async()=>!(await targets()).some(t=>t.id===groupID));
        record({scene:'monitor-concurrent-and-offline',ordinary:true,group:true,otherTargetExcluded:true,originClosed:true});
    }finally{group?.close();src?.close();}
}
