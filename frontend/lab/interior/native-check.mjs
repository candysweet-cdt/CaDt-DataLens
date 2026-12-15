// Full DataLens Wails/WebView2 smoke in a hidden isolated instance. No user clipboard/profile.
import assert from 'node:assert/strict';
import {dirname,join,resolve} from 'node:path';


import {buildNativeInterior,launchNativeInterior} from './native-build.mjs';
import {attachPage} from '../../test/smoke/smoke-harness.mjs';
import {inventory} from './inventory.ts';
const arg=process.argv.indexOf('--existing');
const exe=arg<0?null:resolve(process.argv[arg+1]);
const build=exe?{exe,base:dirname(exe),emit:join(dirname(exe),'site'),hidden:true}:buildNativeInterior({hidden:true});
const fixture=await launchNativeInterior(build);
let page;
const sleep=ms=>new Promise(done=>setTimeout(done,ms));
const endpoint='http://127.0.0.1:'+fixture.port;
const supported=['1366','1040'];

try {
    let target;
    for(let i=0;i<160&&!target;i++){
        try {
            const res=await fetch(endpoint+'/json/list',{signal:AbortSignal.timeout(900)});
            target=(await res.json()).find(t=>t.type==='page');
        } catch (e) {
            if(fixture.child.exitCode!==null)throw new Error('Wails preview exited before CDP: '+fixture.child.exitCode,{cause:e});
        }
        if(!target)await sleep(220);
    }
    assert(target,'WebView2 target not ready');
    page=await attachPage(target);
    const {cdp,evaluate:ev,click,waitFor,pressKey}=page;
    const q=s=>'document.querySelector('+JSON.stringify(s)+')';
    const shown=s=>'!!'+q(s)+'?.getClientRects().length';
    const key=(k,n,c=k)=>pressKey(k,{code:c,virtualKeyCode:n});
    await cdp.send('Emulation.setFocusEmulationEnabled',{enabled:true});
    await cdp.send('Emulation.setDeviceMetricsOverride',{width:1366,height:920,mobile:false,deviceScaleFactor:1});
    await waitFor('document.readyState==="complete"&&!!document.querySelector("#tb-menu")&&!!window.wails&&!document.documentElement.classList.contains("app-booting")',{timeoutMs:30000});
    await ev(`(()=>{
        window.__ciErrors=[];window.__ciClipboard=[];window.__ciKey=[];
        addEventListener('keydown',e=>{if(e.key==='Escape')__ciKey.push([e.key,document.activeElement?.outerHTML?.slice(0,80)])},false);
        addEventListener('unhandledrejection',e=>__ciErrors.push(String(e.reason)));
        addEventListener('error',e=>{if(e.message)__ciErrors.push(e.message)},true);
        Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>__ciClipboard.push(value)}});
    })()`);
    const choose=async (menu,label)=>{
        const entry='[data-menu="'+menu+'"]';
        const selector=entry+' .dropdown button,'+entry+' .dropdown [role=menuitem],'+entry+' .dropdown .menu-item';
        const action=`[...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.textContent.trim().includes(${JSON.stringify(label)}))`;
        for(let attempt=0;attempt<3;attempt++){
            if(await ev('document.querySelector("#menubar").classList.contains("hidden")'))await click('#tb-menu');
            if(!await ev('!!'+action))await click(entry+' .menu-label');
            try {await waitFor('!!'+action,{timeoutMs:1500});await ev(action+'.click()');return} catch(e) {
                if(attempt===2){console.warn('Menu:',await ev(q(entry+' .dropdown')+'?.innerHTML?.slice(0,900)'));throw e}
            }
        }
    };
    const go=async id=>{
        const quick='[data-ci-quick="'+id+'"]', item='[data-ci-demo="'+id+'"]';
        if(await ev('!!'+q(quick))) await click(quick);
        else {
            const search='[data-ci-search]';
            await ev(q(search)+'.value='+JSON.stringify(id));
            await ev(q(search)+'.dispatchEvent(new Event("input",{bubbles:true}))');
            await click(item);
        }
        await waitFor(shown('.fixture[data-demo-id="'+id+'"]'),{timeoutMs:4000,intervalMs:30});
    };
    const order=()=>ev('[...document.querySelectorAll(".fixture .task")].map(n=>n.textContent)');
    const rect=selector=>ev(q(selector)+'.getBoundingClientRect().toJSON()');
    const theme=async name=>{
        await choose('theme',name);
        await waitFor('document.documentElement.dataset.theme==='+JSON.stringify(name==='浅色'?'light':'dark'));
    };
    const context=()=>ev(`(()=>{const h=document.querySelector('.cadt-interior'),p=h.closest('.apppage-pane');
        const s=getComputedStyle(h),t=getComputedStyle(document.documentElement),body=getComputedStyle(document.body);
        return {appPage:!!p, inFrame:!!h.ownerDocument.defaultView.frameElement, theme:document.documentElement.dataset.theme,
        accent:s.getPropertyValue('--accent').trim(),pageFg:s.getPropertyValue('--ink').trim(),themeFg:t.getPropertyValue('--text').trim(),
        themeAccent:t.getPropertyValue('--accent').trim(), bodyFg:body.color, hostBg:getComputedStyle(p.querySelector('.apppage-scroll')).backgroundColor,
        title:[...document.querySelectorAll('.tab-name')].map(n=>n.textContent),native:navigator.userAgent};})()`);
    await choose('help','组件交互评测');
    await waitFor(shown('.fixture[data-demo-id=lightbox]'),{timeoutMs:12000});
    let app=await context();
    assert(app.appPage&&!app.inFrame&&app.title.includes('组件交互评测'));
    assert.equal(app.accent,app.themeAccent);assert.equal(app.pageFg,app.themeFg);
    assert(await ev('!!document.querySelector(".ci-ref-image")'));
    await theme('浅色');
    const light=await context();assert.equal(light.pageFg,light.themeFg);
    await theme('深色');
    const dark=await context();assert.equal(dark.pageFg,dark.themeFg);assert.notEqual(dark.hostBg,light.hostBg);assert.notEqual(dark.pageFg,light.pageFg);
    await click('.fixture .coast-open');await waitFor('document.querySelector(".coast-dialog").open');
    await key('ArrowRight',39);assert.equal(await ev(q('.coast-frame img')+'.alt'),'落日列岛');
    await click('.fixture [aria-label="放大"]');assert.equal(await page.textOf('.coast-controls output'),'150%');
    await key('Escape',27);
    try {await waitFor('!'+q('.coast-dialog')+'.open&&document.activeElement==='+q('.coast-open'),{timeoutMs:4500})} catch(error) {
        console.warn('lightbox',await ev('[document.hidden, document.querySelector(".coast-dialog").open, document.activeElement?.outerHTML?.slice(0,225),document.querySelector(".coast-dialog").style.zIndex,document.querySelector(".coast-dialog").getAnimations({subtree:true}).map(x=>[x.currentTime,x.playState]),window.__ciKey,window.__ciErrors]'));
        throw error;
    }
    await click('.ci-motion input'); // compositor in hidden Wails does not advance CSS transitions
    await go('show-more');
    const start=await rect('.more-mask');
    await click('.more-trigger');await waitFor(q('.more-mask')+'.clientHeight>'+String(Math.round(start.height+35)));
    assert.equal((await rect('.more-mask')).width,start.width);
    await go('reorder-list');
    assert.equal(await ev('document.querySelectorAll(".ci-ref-item[draggable=true]").length'),5);
    const prior=await order();
    await ev(q('.fixture .handle')+'.focus()');await key(' ',32,'Space');await key('ArrowDown',40);await key('Escape',27);
    assert.deepEqual(await order(),prior);
    await key(' ',32,'Space');await key('ArrowDown',40);await key(' ',32,'Space');
    assert.equal((await order())[0],prior[1]);
    await click('[data-ci-reset]');
    await ev(q('.fixture')+'.scrollIntoView({block:"center"})');await sleep(160);
    const a=await rect('.fixture .handle'),b=await rect('.fixture .mx-item:nth-child(4) .handle');
    const x=a.x+a.width/2,y=a.y+a.height/2,ty=b.y+b.height/2;
    await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',x,y,button:'left',buttons:1,clickCount:1});
    for(let i=1;i<=14;i++)await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x,y:y+(ty-y)*i/14,button:'left',buttons:1});
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x,y:ty,button:'left',buttons:0,clickCount:1});
    assert.deepEqual(await order(),[...prior.slice(1,4),prior[0],prior[4]]);
    await go('copy-button');
    const w=(await rect('.fixture .ac-action')).width;
    await click('.fixture .ac-action');await waitFor(q('.fixture .ac-action')+'.dataset.acState==="ok"');
    assert.deepEqual(await ev('window.__ciClipboard'),['report-2026.csv']);
    await click('.fixture .ac-toggle input');await click('.fixture .ac-action');
    await waitFor(q('.fixture .ac-action')+'.dataset.acState==="error"');
    assert.equal((await rect('.fixture .ac-action')).width,w);
    await go('loading-button');await click('.fixture .ac-toggle input');
    await click('.fixture .ac-action');await click('.fixture .ac-action');
    await waitFor(q('.fixture .ac-action')+'.dataset.acState==="error"');
    await click('.fixture .ac-action');await waitFor(q('.fixture .ac-action')+'.dataset.acState==="ok"');
    assert.equal(await ev(q('.cadt-interior')+'.dataset.reduced'),'true');
    assert.equal(await ev('document.documentElement.hasAttribute("data-reduced")'),false);
    await go('modal');await click('.fixture > button');await waitFor(q('.nv-dialog')+'.open');
    await ev(q('.nv-danger')+'.focus()');await key('Tab',9);
    assert.equal(await ev('document.activeElement.classList.contains("nv-close")'),true);
    await key('Escape',27);await waitFor('!'+q('.nv-dialog')+'.open&&document.activeElement==='+q('.fixture > button'));
    await go('popover');await click('.fixture .nv-anchor');await waitFor('!'+q('.nv-float')+'.hidden');
    await key('Escape',27);await waitFor(q('.nv-float')+'.hidden&&document.activeElement==='+q('.nv-anchor'));
    console.warn('Priority interactions passed');
    const overflows=[];
    for(const width of supported.map(Number)){
        await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:900,mobile:false,deviceScaleFactor:1});
        for(const name of inventory){
            const id=name.toLowerCase().replaceAll(' ','-');
            await go(id);
            const result=await ev(`(()=>{const f=document.querySelector('.fixture');return [f.children.length,f.scrollWidth-f.clientWidth]})()`);
            assert(result[0]>0,'missing '+id);
            if(result[1]>3)overflows.push([id,width,result[1]]);
        }
    }
    console.warn('Mounts:',inventory.length*supported.length,'overflow:',JSON.stringify(overflows));
    // Exercise the existing Help menu route and test moving away from / back to the evaluation tab.
    await choose('file','快捷便签面板');
    await waitFor('[...document.querySelectorAll(".tab-name")].some(n=>n.textContent.includes("便签"))');
    await waitFor('!document.querySelector(".cadt-interior").getClientRects().length');
    assert.equal(await ev('document.documentElement.hasAttribute("data-reduced")'),false);
    await choose('help','组件交互评测');
    assert.equal(await ev('[...document.querySelectorAll(".tab-name")].filter(n=>n.textContent==="组件交互评测").length'),1);
    const tab=(label,clickPart='')=>`[...document.querySelectorAll('.tab-name')].find(n=>n.textContent===${JSON.stringify(label)})?.closest('.tab')${clickPart}`;
    await waitFor("!!document.querySelector('.apppage-pane.active .cadt-interior')");
    await ev(tab('组件交互评测','?.querySelector(".tab-close")?.click()'));
    await waitFor('!'+q('.cadt-interior')+'&& !'+tab('组件交互评测'));
    await choose('help','组件交互评测');
    await waitFor(shown('.fixture[data-demo-id=lightbox]'));
    assert.equal(await ev(q('.cadt-interior')+'.dataset.reduced'),'false');
    assert.equal(await ev(q('.cadt-interior')+'.ownerDocument.defaultView.frameElement'),null);
    assert.deepEqual(await ev('window.__ciErrors'),[]);
    assert.deepEqual(overflows,[]);
    console.warn('PASS: real Wails / WebView2, native Help + tab, theme tokens, clipboard mock, pointer/keyboard and restoration. Views:',inventory.length*supported.length);
    console.warn('WebView:',app.native,'site:',await ev('location.href'));
} finally {
    page?.close();
    if(fixture.child.exitCode===null)fixture.child.kill();
}
