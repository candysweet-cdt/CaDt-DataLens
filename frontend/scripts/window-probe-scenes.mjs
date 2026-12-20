// P1b 的原生窗口断言。只能从 measure-window-boot.mjs 经隔离确认后调用。
// 使用独立目录里的合成数据，记录内容、双 rAF、按钮命中、关窗和带窗退出。
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {monitorChannelName} from '../src/core/platform/broadcast-channels.ts';

const paths={monitor:'monitor',preview:'preview',diff:'diff',debug:'debug-console'};
const selectors={monitor:'.monitor-body .monitor-row-text',preview:'.preview-view-md .katex',diff:'.diff-sem-row',debug:'.dbg-console.detached .dbg-row .dbg-msg',
    html:'.preview-view-html h1',svg:'.preview-view-svg',image:'.preview-view-img'};
const marker="window.__backend.DebugConsoleAppend([{t:'12:34:56',lv:'warn',msg:'probe-first'}])";
const markdown='# Probe\n\n$x^2$\n';

export async function runAuxWindowProbe(ctx) {
    if (ctx.mode === 'terminal') {
        const {runTerminalProbe} = await import('./window-probe-terminal.mjs');
        return runTerminalProbe(ctx);
    }
    const {mode,main,cwd,targets,until,attachPage,record,navigation,warm,privateBytes,second}=ctx;
    if(mode==='debug-start') {
        await main.evaluate("import('/wails/runtime.js').then(m=>m.Call.ByName('main.App.DebugConsoleAppend',[{t:'12:34:56',lv:'warn',msg:'probe-start'}]))");
        await main.waitFor("document.querySelector('.dbg-console.detached .dbg-body')?.innerText.includes('probe-start')");
        record({scene:'debug-start',url:await main.evaluate('location.pathname')});
        return;
    }
    assert.ok(Object.hasOwn(paths,mode));
    const files={preview:'fixture.md',diff:'a.json',html:'fixture.html',svg:'fixture.svg',image:'fixture.png'};
    const file=kind=>join(cwd,files[kind]);
    const right=join(cwd,'b.json');
    const check=!!process.env.BOOT_CHECK;
    const sid='session-monitor-fixture', content='P3 synthetic visible history';
    if(mode==='monitor'){
        const log=[{v:1,t:'header',id:sid,title:'监控验收合成会话',workspace:''},{v:1,t:'msg',mid:'fixture-m1',m:{role:'user',ts:1,content}}].map(x=>JSON.stringify(x)).join('\n')+'\n';
        await main.evaluate('window.__backend.AISessionAppend('+JSON.stringify(sid)+','+JSON.stringify(log)+',true)');
    }
    if(mode==='debug') await main.evaluate(marker);
    if(mode==='diff') writeFileSync(file(mode),'{"value":1}');
    if(mode==='preview'&&check) {
        writeFileSync(file('html'),'<h1 onclick="alert(1)">Probe</h1><script>window.bad=1</script>');
        writeFileSync(file('svg'),'<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="15"/></svg>');
        writeFileSync(file('image'),Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64'));
    }
    const close=mode==='debug'?'.dbg-console.detached .dbg-btn[data-act=close]':'.aux-window-btn:last-child';
    async function sample(scene, kind=mode) {
        if(kind==='diff') writeFileSync(right,'{"value":2}');
        if(kind==='preview') writeFileSync(file(kind),markdown);
        const ids=new Set((await targets()).map(t=>t.id));
        const method=mode==='monitor'?'PopOutSession':mode==='debug'?'OpenDebugConsoleWindow':mode==='preview'?'OpenLivePreview':'OpenDiffWindow';
        const args=mode==='monitor'?[sid,'session','']:mode==='debug'?[]:mode==='preview'?[file(kind)]:[file(kind),right];
        const trigger=Date.now();
        if(scene==='second') second();
        else await main.evaluate('window.__backend.'+method+'(...'+JSON.stringify(args)+')');
        const target=await until(async()=> (await targets()).find(t=>!ids.has(t.id)));
        const view=await attachPage(target);
        try {
            const ready=await view.waitFor(`(()=>{
                const el=document.querySelector('${selectors[kind]}');
                if(!el || !el.getBoundingClientRect().height || (el.tagName==='IMG'&&!el.naturalWidth))return false;
                if('${kind}'==='monitor' && (el.textContent!=='${content}' || !document.querySelector('.monitor-status')))return false;
                if('${kind}'==='debug'&&!document.querySelector('.dbg-console.detached .dbg-body').innerText.includes('probe-first'))return false;
                return {at:Date.now(),url:location.pathname,top:el.getBoundingClientRect().top,height:innerHeight};
            })()`,{intervalMs:10,timeoutMs:5000});
            assert.ok(ready.top>=0&&ready.top<ready.height, JSON.stringify(ready));
            const frame=await view.evaluate(`new Promise(resolve=>{
                requestAnimationFrame(()=>requestAnimationFrame(()=>{
                    const b=document.querySelector('${close}'),r=b.getBoundingClientRect();
                    resolve({at:Date.now(),hit:b.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))});
                }));
            })`);
            assert.ok(frame.hit,'关闭按钮不可见');
            const nav=await view.evaluate(navigation);
            const stats=await view.evaluate(`({dom:document.querySelectorAll('*').length,
                bytes:performance.getEntriesByType('resource').filter(e=>!new URL(e.name).pathname.startsWith('/wails/'))
                    .reduce((sum,e)=>sum+e.decodedBodySize,0)})`);
            record({scene,mode,kind,url:ready.url,trigger,readyMs:ready.at-trigger,frameMs:frame.at-trigger,nav,...stats,
                heap:(await view.cdp.send('Runtime.getHeapUsage')).usedSize,privateBytes:privateBytes()});
            if(check&&scene!=='quit') await verify(view,kind);
            if(kind==='monitor' && scene==='cold' && process.env.BOOT_MONITOR_DETAIL==='1'){
                const {checkConcurrentMonitor}=await import('./probe-monitor-interactions.mjs');
                await checkConcurrentMonitor({main,view,targets,until,attachPage,record});
            }
            if(scene!=='quit') {
                await view.click(close);
                await until(async()=>!(await targets()).some(t=>t.id===target.id));
            }
        } catch(e) {
            record({scene:'debug',mode,kind,error:String(e),state:await view.evaluate(
                "({url:location.pathname,text:document.body.innerText.slice(-180),title:document.title})")});
            throw e;
        } finally {view.close();}
    }
    async function verify(view,kind) {
        for(const theme of ['light','dark']){
            await main.evaluate("window.runtime.EventsEmit('settings-changed',{values:{theme:'"+theme+"'}})");
            await view.waitFor("document.documentElement.dataset.theme==='"+theme+"'");
        }
        if(kind==='monitor'){
            assert.equal(await view.evaluate("document.querySelector('.monitor-body .monitor-row-text').textContent"),content);
            assert.equal(await view.evaluate("!!document.querySelector('.monitor-root button[aria-label*=停止]')"),false);
            // 真正的两个 WebView：测试进程仅发布固定合成投影，不读取配置、真实会话或请求模型。
            await main.evaluate(`(()=>{
                const epoch='p3-native-'+Date.now(),w=new BroadcastChannel(${JSON.stringify(monitorChannelName('session',sid))});
                const timeout=setTimeout(()=>w.close(),5000);w.onmessage=({data})=>{
                    if(data.type!=='read'||data.epoch!==epoch)return;
                    w.postMessage({type:'snapshot',peer:data.peer,row:{epoch,key:'synthetic#1-1',ts:2,mid:'native-fake',rev:1,ended:true,text:'P3 native owner snapshot',name:'',note:''}});
                    clearTimeout(timeout);w.close();
                };w.postMessage({type:'offer',epoch});
            })()`);
            await view.waitFor("[...document.querySelectorAll('.monitor-row-text')].some(n=>n.textContent.includes('P3 native owner snapshot'))");
            await view.click('.aux-window-btn:first-of-type');await main.waitFor('document.hasFocus()');
        } else if(kind==='preview') {
            await view.evaluate('document.fonts.ready.then(()=>true)');
            assert.ok(await view.evaluate("document.fonts.check('16px KaTeX_Main')"));
            writeFileSync(file(kind),markdown+'\nUpdated');
            await view.waitFor("document.querySelector('.preview-view-md').innerText.includes('Updated')");
            await view.click('.aux-window-btn:first-of-type');
            await main.waitFor('document.hasFocus()');
        } else if(kind==='html') {
            assert.ok(await view.evaluate("!window.bad && !document.querySelector('.preview-view-html [onclick],.preview-view-html script')"));
        } else if(kind==='diff') {
            assert.ok(await view.evaluate("!!document.querySelector('.diff-add')&&!!document.querySelector('.diff-del')"));
            writeFileSync(right,'{"value":1}');
            await view.click('.aux-window-btn:first-of-type');
            await view.waitFor("document.querySelector('.diff-window-summary').innerText.includes('文本内容相同')");
            if(await view.evaluate("location.pathname==='/diff.html'")) await view.waitFor("document.title.includes('内容相同')");
        } else if(kind==='debug') {
            await main.evaluate(marker.replace('probe-first','probe-next'));
            await view.waitFor("document.querySelector('.dbg-console.detached .dbg-body').innerText.includes('probe-next')");
            await view.evaluate("document.querySelector('.dbg-console.detached .dbg-body').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:30,clientY:80}))");
            await view.waitFor("[...document.querySelectorAll('.ctx-menu')].some(m=>m.offsetHeight>0)");
        }
    }
    await sample(warm?'warm':'cold');
    for(let i=0;i<Number(process.argv[3]||0);i++) await sample('reopen');
    if(check&&mode==='preview') for(const kind of ['html','svg','image']) await sample(kind,kind);
    if(check&&mode==='debug') await sample('second');
    if(process.env.BOOT_MEMORY) {
        const end=Date.now();
        for(const s of [5,30]){
            await sleep(Math.max(0,s*1000-(Date.now()-end)));
            record({scene:'after'+s,privateBytes:privateBytes()});
        }
    }
    await sample('quit');
}
