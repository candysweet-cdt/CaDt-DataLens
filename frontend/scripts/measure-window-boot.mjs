// 本地生产构建的只读查看窗对照。仅使用 .cadt/tmp/sandbox-* 下的测试程序。
// node scripts/measure-window-boot.mjs <测试exe> [重开次数] [cold|warm]。每轮新建独立 profile。
// BOOT_SERIES 标记批次。BOOT_CHECK=1 加行为断言，BOOT_MEMORY=1 加进程树和关闭后观测。
// BOOT_LATE_ATTACH=1 迟连查看窗，仅记浏览器 FCP。exe 必须用 build-window-probe.mjs 构建。
// BOOT_MODE=preview|diff|debug|debug-start。默认查看窗。其他场景同样只允许隔离构建。
import {runAuxWindowProbe} from './window-probe-scenes.mjs';
import {checkProbeIsolation} from './window-probe-isolation.mjs';
import {spawn, execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {cpus} from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync, existsSync, appendFileSync, realpathSync, statSync} from 'node:fs';
import {basename, dirname, join, relative, resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {attachPage, freePort, FRONTEND_ROOT} from '../test/smoke/smoke-harness.mjs';

const exe = realpathSync(process.argv[2]);
const parent = dirname(exe);
const dir = relative(realpathSync(resolve(FRONTEND_ROOT, '../.cadt/tmp')),parent);
if (!/^sandbox-[\w-]+$/.test(dir) || !/^[\w-]+\.exe$/i.test(basename(exe))) throw Error('仅限隔离构建');
// 防止误跑普通构建，它会把 Windows 通知图标注册到临时用户目录。
if(!existsSync(exe+'.probe') || readFileSync(exe+'.probe','utf8')!==createHash('sha256').update(readFileSync(exe)).digest('hex')) {
    throw Error('仅限 build-window-probe.mjs 生成的通知隔离构建');
}
checkProbeIsolation(exe); // 旧的仅通知隔离标记无法通过三重隔离核验。
const id = randomUUID();
const cwd = join(parent,id);
mkdirSync(cwd);
const port = await freePort();
const appData = join(cwd,'config');
const profile = join(cwd,'webview');
const env = {...process.env, APPDATA:appData, LOCALAPPDATA:join(cwd,'local'), CADT_UNIQUE_ID:id,
    CADT_WEBVIEW_DATA_DIR:profile,CADT_CDP_PORT:String(port), USERPROFILE:join(cwd,'user')};
delete env.WEBVIEW2_USER_DATA_FOLDER;
delete env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS;
for (const d of [appData,profile,env.LOCALAPPDATA,env.USERPROFILE]) mkdirSync(d);
const dataRoot=join(appData,'CandySweet','CaDt-DataLens');
mkdirSync(dataRoot,{recursive:true});
writeFileSync(join(dataRoot,'onboarding.json'),JSON.stringify({version:2,done:true,mode:'lite'}));
const fixture = join(cwd,'test.ps1');
writeFileSync(fixture,'Write-Host "Boot fixture"');
const endpoint='http://127.0.0.1:'+port+'/json/list';
const record = row => {
    const line = JSON.stringify({id,series:process.env.BOOT_SERIES,requested:process.argv[4],exe:basename(exe),...row})+'\n';
    appendFileSync(join(parent,'samples.jsonl'),line);
    process.stdout.write(JSON.stringify({...row,resources:row.resources?.length})+'\n');
};
async function targets() {
    const res = await fetch(endpoint,{signal:AbortSignal.timeout(1500)});
    return (await res.json()).filter(t=>t.type==='page');
}
async function until(fn) {
    const deadline=Date.now()+15000;
    while(Date.now()<deadline) {
        const result=await fn();
        if(result) return result;
        await sleep(15);
    }
    throw Error('等待测试窗超时');
}
function memory(pid) {
    const cmd = '$all=Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,PrivatePageCount; '+
        '$ids=@('+pid+'); do { $n=$ids.Count; $ids+=@($all | Where-Object { $_.ParentProcessId -in $ids -and $_.ProcessId -notin $ids } | ForEach-Object { $_.ProcessId }) } while($ids.Count -gt $n); '+
        '($all | Where-Object { $_.ProcessId -in $ids } | Measure-Object PrivatePageCount -Sum).Sum';
    return Number(execFileSync('powershell.exe',['-NoProfile','-Command',cmd],{cwd,windowsHide:true}));
}
function cpuTimes() {
    const times = cpus().map(c=>c.times);
    return {idle:times.reduce((s,t)=>s+t.idle,0),
        total:times.reduce((s,t)=>s+t.user+t.nice+t.sys+t.idle,0)};
}
function loadSince(before) {
    const now=cpuTimes();
    return Math.round(100*(1-(now.idle-before.idle)/Math.max(1,now.total-before.total)));
}
const initialCpu=cpuTimes();
const start=Date.now();
let phase='main-target';
const navigation = `(()=>{
    const nav=performance.getEntriesByType('navigation')[0];
    return {origin:performance.timeOrigin, visible:document.visibilityState,
        response:nav?.responseEnd, domReady:nav?.domContentLoadedEventEnd, load:nav?.loadEventEnd,
        visibility:performance.getEntriesByType('visibility-state').map(e=>[e.name,Math.round(e.startTime)]),
        fcp:performance.getEntriesByName('first-contentful-paint')[0]?.startTime};
})()`;
const opts={cwd,env,stdio:'ignore',windowsHide:true};
const mode=process.env.BOOT_MODE || 'light';
const debugStart=mode==='debug-start';
const child=spawn(exe,debugStart?['--debug-console']:[],opts);
const exited=once(child,'exit');
let verified=false;
let main;
let resized;
async function runLightSamples(warm) {
    await sample(fixture,warm?'warm':'cold');
    for(let i=0;i<Number(process.argv[3]||0);i++) await sample(fixture,'reopen');
    if(process.env.BOOT_CHECK){
        await sample(join(cwd,'missing.txt'),'missing');
        const image=join(cwd,'fixture.png');
        writeFileSync(image,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64'));
        await sample(image,'image');
    }
    if(process.env.BOOT_MEMORY) {
        const end=Date.now();
        for(const s of [5,30]){
            await sleep(Math.max(0,s*1000-(Date.now()-end)));
            record({scene:'after'+s,privateBytes:memory(child.pid)});
        }
    }
    await sample(fixture,'quit',false);
}
async function sample(path,scene,close=true) {
    phase=scene+"-target";
    const cpu=cpuTimes();
    const ids=new Set((await targets()).map(t=>t.id));
    const t0=await main.evaluate('(()=>{const t=Date.now(); window.__backend.OpenLightView('+JSON.stringify(path)+'); return t})()');
    const target=await until(async()=> (await targets()).find(t=>!ids.has(t.id)));
    const targetMs=Date.now()-t0;
    // 迟连只用来对照浏览器自身的 FCP，不能并入交互时延样本。
    if(process.env.BOOT_LATE_ATTACH) await sleep(1900);
    phase=scene+'-attach';
    const view=await attachPage(target);
    const attachMs=Date.now()-t0;
    phase=scene+'-content';
    try {
        const ready=await view.waitFor(`(() => {
            const el = document.querySelector('.light-view-code,.light-view-img,.light-view-hint');
            if(!el || !el.getBoundingClientRect().height || !document.querySelector('.aux-window-btn'))return false;
            if(el.tagName==='IMG' && !el.naturalWidth)return false;
            return {at:Date.now(),visibility:document.visibilityState,focused:document.hasFocus(),url:location.pathname,text:el.textContent.slice(0,60),highlight:!!el.querySelector('span'),width:innerWidth,height:innerHeight,top:el.getBoundingClientRect().top,bodyHeight:el.parentElement.clientHeight,buttonTop:document.querySelector(".aux-window-btn").getBoundingClientRect().top};
        })()`,{intervalMs:10,timeoutMs:5000});
        if(ready.top>=ready.height || ready.bodyHeight<ready.height/2 || ready.buttonTop>=ready.height) throw Error('内容不可见 '+JSON.stringify(ready));
        if(path===fixture && !ready.text.includes('Boot fixture'))throw Error(JSON.stringify(ready));
        phase=scene+"-frame";
        const frame=await view.evaluate(`new Promise(resolve=>{
            const requested=Date.now();
            requestAnimationFrame(()=>{
                const first=Date.now();
                requestAnimationFrame(()=>{
                    const b=document.querySelector('.aux-window-btn'),r=b.getBoundingClientRect();
                    resolve({requested,first,at:Date.now(),focused:document.hasFocus(),
                        hit:b.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))});
                });
            });
        })`);
        if(!frame.hit || (path===fixture && !ready.highlight)) throw Error('关闭按钮或高亮未就绪');
        const stats=await view.evaluate(`({dom:document.querySelectorAll('*').length,resources:performance.getEntriesByType('resource').map(e=>new URL(e.name).pathname),paint:performance.getEntriesByName('first-contentful-paint')[0]?.startTime,origin:performance.timeOrigin})`);
        const heap=await view.cdp.send('Runtime.getHeapUsage');
        const nav=await view.evaluate(navigation);
        if (process.env.BOOT_LATE_ATTACH) {
            record({scene:'paint-only',during:scene,nav,fcpMs:nav.fcp==null?null:Math.round(nav.origin+nav.fcp-t0),
                focused:ready.focused,url:ready.url});
        } else {
            record({scene,...ready,targetMs,attachMs,nav,cpu:loadSince(cpu),trigger:t0,frameFocus:frame.focused,
                frameRequestMs:frame.requested-t0,firstFrameMs:frame.first-t0,
                frameMs:frame.at-t0,readyMs:ready.at-t0,fromLaunch:ready.at-start,...stats,heap:heap.usedSize,
                privateBytes:process.env.BOOT_MEMORY?memory(child.pid):undefined});
        }
        if(process.env.BOOT_CHECK) {
            const title=await view.evaluate("document.querySelector('.aux-window-pill')?.textContent");
            if(title!==basename(path)) throw Error('查看窗标题错误 '+title);
            const counters=await view.cdp.send('Memory.getDOMCounters');
            const resourceBytes=await view.evaluate(`(async()=>{
                await document.fonts.ready;
                return performance.getEntriesByType('resource')
                    .filter(e=>!new URL(e.name).pathname.startsWith('/wails/'))
                    .map(e=>({path:new URL(e.name).pathname,bytes:e.decodedBodySize}));
            })()`);
            if(ready.url==='/light-view.html' && resourceBytes.some(e=>/^\/(?:assets\/main-|vendor\/)/.test(e.path))) throw Error('意外装载主窗资源');
            record({scene:'check',type:scene,counters,resourceBytes});
            if(scene==='missing' && !ready.text.includes('读取失败')) throw Error('缺少失败提示');
            if(scene==='image' && !await view.evaluate("document.querySelector('.light-view-img')?.naturalWidth===1")) throw Error('图片未解码');
            if(resized && (resized.width!==ready.width || resized.height!==ready.height)) throw Error('重开尺寸不一致 '+JSON.stringify(resized));
            for (const theme of ['light','dark']) {
                await main.evaluate("window.runtime.EventsEmit('settings-changed',{values:{theme:'"+theme+"'}})");
                await view.waitFor("document.documentElement.dataset.theme==='"+theme+"'");
            }
        }
        phase=scene+"-close";
        if(close) {
            if(process.env.BOOT_CHECK && !resized) {
                await view.evaluate("import('/wails/runtime.js').then(m=>m.Window.SetSize(810,620))");
                resized=await view.waitFor("innerWidth!=="+ready.width+" && ({width:innerWidth,height:innerHeight})");
                await sleep(500);
                record({scene:'resize',...resized});
                await view.evaluate("void import('/wails/runtime.js').then(m=>m.Window.Close())");
            } else await view.click('.aux-window-btn');
            await until(async()=>!(await targets()).some(t=>t.id===target.id));
        }
    } catch(e) {
        try {
            record({scene:'debug',during:scene,targetMs,attachMs,elapsed:Date.now()-t0,nav:await view.evaluate(navigation),targets:(await targets()).map(t=>t.url),state:await view.evaluate("({url:location.href,body:document.body?.className,text:document.body?.innerText.slice(-300),size:[...(document.body?.children||[])].filter(el=>el.offsetHeight).map(el=>[el.id,el.className,el.offsetHeight]),css:document.querySelector('.light-view-code')?.outerHTML.slice(0,140)})")});
        } catch (debugError) {
            record({scene:'debug',during:scene,error:String(debugError)});
        }
        throw e;
    } finally {view.close();}
}
try {
    const target=await until(async()=>{
        if (child.exitCode!==null) throw Error('测试进程已退出');
        try {return (await targets())[0];} catch {return false;}
    });
    const targetMs=Date.now()-start;
    phase='main-attach';
    main=await attachPage(target);
    const attachMs=Date.now()-start;
    phase='main-ready';
    await main.waitFor(debugStart?'!!document.querySelector(".dbg-console.detached")':
        '!!window.__backend && !document.documentElement.classList.contains("app-booting")',{intervalMs:20});
    const readyMs=Date.now()-start;
    phase='main-isolation';
    const root=await main.evaluate(debugStart?"import('/wails/runtime.js').then(m=>m.Call.ByName('main.App.AIAppDir'))":'window.__backend.AIAppDir()');
    if(root!==join(appData,'CandySweet','CaDt-DataLens') || !existsSync(join(profile,'EBWebView')) ||
        child.exitCode!==null || env.CADT_UNIQUE_ID!==id) throw Error('未确认隔离 '+root);
    verified=true;
    record({scene:'main',ms:Date.now()-start,start,targetMs,attachMs,readyMs,cpu:loadSince(initialCpu),
        nav:await main.evaluate(navigation),version:await main.evaluate('navigator.userAgent'),bytes:statSync(exe).size});
    const warm=process.argv[4]==='warm';
    if(warm) await sleep(3000);
    if(process.env.BOOT_MEMORY)record({scene:'idle',privateBytes:memory(child.pid)});
    if (mode==='light') await runLightSamples(warm);
    else {
        phase=mode;
        await runAuxWindowProbe({mode,main,cwd,targets,until,attachPage,record,navigation,warm,
            privateBytes:()=>process.env.BOOT_MEMORY?memory(child.pid):undefined,
            second:()=>spawn(exe,['--debug-console'],opts)});
    }
} catch(e) {
    record({scene:'failed',phase,elapsed:Date.now()-start,error:String(e)});
    process.exitCode=1;
} finally {
    main?.close();
    if(verified && child.exitCode===null) {
        const t=Date.now();
        const signal=spawn(exe,['--quit'],opts);
        const timer=setTimeout(()=>{child.kill();signal.kill();process.exitCode=1;},15000);
        const [code]=await exited;
        clearTimeout(timer);
        record({scene:'exit',ms:Date.now()-t,code});
        if(code!==0 || Date.now()-t>=6000)process.exitCode=1;
    } else if(child.exitCode===null) child.kill();
}
