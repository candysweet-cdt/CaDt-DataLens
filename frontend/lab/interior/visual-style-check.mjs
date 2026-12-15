// Builds transient contact sheets of the real DataLens app's evaluation cards.
// Run from frontend: node lab/interior/visual-style-check.mjs [--shots] [--compact].
// Native optional: --existing <off-screen test build exe>, never the user's app.
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {join,dirname,resolve,basename} from 'node:path';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import {inventory} from './inventory.ts';
import {launchNativeInterior} from './native-build.mjs';
import {attachPage,findBrowserExecutable,launchBrowser,startDevServer,tempProfileDir} from '../../test/smoke/smoke-harness.mjs';

const args=process.argv.slice(2),at=args.indexOf('--existing');
const bin=at>=0?resolve(args[at+1]):null;
const native=!!bin,shots=args.includes('--shots'),compact=args.includes('--compact');
if(bin)assert(basename(bin)==='CaDt-DataLens-Interior-Preview.exe'&&basename(dirname(bin)).startsWith('cadt-interior-native-'),'Only a private test executable is allowed');
const out=mkdtempSync(join(tmpdir(),'cadt-interior-visual-'));
const q=s=>'document.querySelector('+JSON.stringify(s)+')';
const sleep=ms=>new Promise(done=>setTimeout(done,ms));
const clusters=[['操作反馈',0,9],['输入控件',9,18],['异步状态',18,23],['提醒与协作',23,28],['浮层与菜单',28,35],['导航切换',35,41],['滚动交互',41,46],['数据展示',46,54],['手势操作',54,59],['内容呈现',59,63]];
const entries=inventory.map((name,i)=>({id:name.toLowerCase().replaceAll(' ','-'),name,num:i+1}));
const probe=()=>{
    const stage=document.querySelector('.fixture'),body=stage.parentElement, area=stage.closest('.ci-compare');
    const res=box=>({w:Math.round(box.width*10)/10,h:Math.round(box.height*10)/10});
    const overflow=box=>Math.max(0,box.scrollWidth-box.clientWidth);
    const onscreen=el=>el.getClientRects().length&&getComputedStyle(el).visibility!=='hidden'
        &&!el.closest('[hidden],dialog:not([open]),[aria-hidden=true]');
    const cards=[...area.querySelectorAll('.ci-card')].map(n=>res(n.getBoundingClientRect()));
    const smallActive=[],textCut=[],stack=[];
    for(const el of stage.querySelectorAll('button,input,textarea,select,[role=tab],[role=menuitem],summary')) {
        if(!onscreen(el)||el.closest('[inert]'))continue;
        const rect=el.getBoundingClientRect(),s=getComputedStyle(el);
        if(rect.width>=4&&rect.height>0&&(rect.width<22||rect.height<22)
            &&!el.matches('input[type=checkbox],input[type=radio],input[type=range]')
            &&!el.closest('.dt-heat'))smallActive.push([el.tagName,el.className.toString(),res(rect)]);
        if(el.scrollWidth>el.clientWidth+3&&el.clientWidth>0&&!/^input|select|textarea$/i.test(el.tagName)
            &&s.textOverflow==='ellipsis'&&el.textContent)textCut.push(el.textContent.trim().slice(0,35));
        if(el.matches('[aria-expanded=true]'))stack.push(el.getAttribute('aria-label')||el.textContent.trim());
    }
    return {stage:res(stage.getBoundingClientRect()),body:res(body.getBoundingClientRect()),cards,
        overflow:[overflow(stage),overflow(body),overflow(area)], smallActive,textCut,stack};
};
let dev,browser,profile,fixture,page;
let capture=true;
const report={mode:native?'isolated Wails/WebView2':'DataLens app shell with Web backend mock',records:[],states:[],errors:[]};

try {
    if(native){
        fixture=await launchNativeInterior({base:dirname(bin),emit:join(dirname(bin),'site'),exe:bin,hidden:true});
        const endpoint='http://127.0.0.1:'+fixture.port+'/json/list';
        for(let i=0;i<150&&!page;i++) {
            try{
                const r=await fetch(endpoint,{signal:AbortSignal.timeout(900)}),target=(await r.json()).find(v=>v.type==='page');
                if(target)page=await attachPage(target);
            }catch{ /* wait for the private native process */ }
            if(!page)await sleep(180);
        }
    }else{
        dev=await startDevServer();profile=tempProfileDir('cadt-style-dossier');
        browser=await launchBrowser({exe:findBrowserExecutable().path,url:dev.url+'?jsonl',profileDir:profile.path});
        page=await attachPage(browser.target);
        await page.addInitScript(`localStorage.setItem('datalens-settings',JSON.stringify({autoCheckUpdate:false}));`);
        await page.navigate(dev.url+'?jsonl');
    }
    assert(page,'Test app did not open');
    const {cdp,evaluate:ev,waitFor:wait,click,pressKey:key}=page;
    await cdp.send('Emulation.setFocusEmulationEnabled',{enabled:true});
    const metrics=(width,height)=>cdp.send('Emulation.setDeviceMetricsOverride',{width,height,mobile:false,deviceScaleFactor:1});
    await metrics(compact?1040:1366,920);
    await wait('document.readyState==="complete"&&!!'+q('#tb-menu')+'&&!document.documentElement.classList.contains("app-booting")'
        +(native?'&&!!window.wails':''));
    if(await ev('!!'+q('#onboarding-view:not(.hidden) [data-ob-skip]')))await click('#onboarding-view [data-ob-skip]');
    const pick=async(menu,name)=>{
        const prefix='[data-menu="'+menu+'"]';
        const action=`[...document.querySelectorAll(${JSON.stringify(prefix+' .dropdown button')})].find(n=>n.textContent.includes(${JSON.stringify(name)}))`;
        for(let attempt=0;attempt<3;attempt++){
            if(await ev(q('#menubar')+'.classList.contains("hidden")'))await click('#tb-menu');
            if(!await ev('!!'+action))await click(prefix+' .menu-label');
            try{await wait('!!'+action,{timeoutMs:1300});await ev(action+'.click()');return}
            catch(err){if(attempt===2)throw err}
        }
    };
    await pick('help','组件交互评测');await wait('!!'+q('.cadt-interior .fixture'));
    await click('.ci-motion input');
    const go=async id=>{
        const input=q('[data-ci-search]');
        await ev(input+'.value='+JSON.stringify(id)+';'+input+'.dispatchEvent(new Event("input",{bubbles:true}))');
        await click('[data-ci-demo="'+id+'"]');
        await wait('!!'+q('.fixture[data-demo-id="'+id+'"]'));
    };
    async function snapshot(filename,selector){
        if(!shots||!capture)return null;
        try{
            let clip;
            if(selector){
                await ev(q(selector)+'.scrollIntoView({block:"center",inline:"nearest",behavior:"instant"})');
                await sleep(25);
                clip=await ev(`(()=>{const r=${q(selector)}.getBoundingClientRect(),x=Math.max(0,r.left),y=Math.max(0,r.top);return {x,y,width:Math.min(innerWidth,r.right)-x,height:Math.min(innerHeight,r.bottom)-y,scale:1}})()`);
                assert(clip.width>0&&clip.height>0,'No visible card crop');
            }
            const png=await cdp.send('Page.captureScreenshot',{format:'png',fromSurface:true,...(clip?{clip}:null)},native?2500:7000);
            writeFileSync(join(out,filename+'.png'),Buffer.from(png.data,'base64'));
            return filename+'.png';
        }catch(error){
            if(!native)throw error;
            capture=false;report.errors.push(String(error));
            console.warn('No frame returned from non-activating native screenshot; continue structural scan.');
            return null;
        }
    }
    const scenario = [
        ['floating-label','focus','.ac-field'],['inline-validation','invalid','.ac-field'],
        ['status-tag','click','.fixture button:nth-of-type(2)'],['loading-button','click','.fixture .ac-action','pending'],
        ['modal','click','.fixture > button'],['popover','click','.nv-anchor'],
        ['command-palette','click','.fixture > button'],['drawer','click','.fixture > button'],
        ['context-menu','click','.nv-anchor'],['dropdown','click','.nv-anchor'],
        ['segmented-control','click','.nv-tab:last-of-type'],['accordion','click','.nv-question:last-of-type'],
        ['lightbox','click','.coast-open'],['show-more','click','.more-trigger'],
        ['reorder-list','grab','.handle'],['slider-detents','click','.detent:last-of-type'],
        ['swipe-deck','swipe','.deck-card'],['long-press','focus','.mx-hold'],['text-reveal','click','.fixture button'],
        ['logo-marquee','focus','.mx-band'],['blur-up-image','decode','.mx-blur'],['snap-carousel','next','.mx-carousel'],
        ['sticky-header','scroll','.mx-scroll'],['reading-progress','scroll','.mx-scroll'],
        ['scroll-spy','click','.mx-jump:nth-of-type(3)'],['hide-on-scroll','scroll','.mx-scroll'],
    ];
    for(const theme of ['dark','light']){
        await pick('theme',theme==='dark'?'深色':'浅色');
        await wait('document.documentElement.dataset.theme==='+JSON.stringify(theme));
        for(const item of entries){
            await go(item.id);
            const state=await ev('('+probe.toString()+')()');
            assert(state.stage.w>0&&state.stage.h>0,item.id+' empty');
            const png=await snapshot(theme+'-'+item.num+'-'+item.id,'.ci-compare');
            report.records.push({...item,theme,png,...state});
        }
        for(const [id,action,selector,stateName] of scenario){
            await go(id);
            const field=q(selector);
            if(!await ev('!!'+field)){report.errors.push(theme+' missing state '+id);continue}
            if(action==='click')await click(selector);
            else if(action==='scroll'){
                await ev(field+'.scrollTop=260');
                await wait(field+'.scrollTop>100');
            }else if(action==='decode')await wait('!!'+q('.mx-resolved'));
            else {
                await key('Tab',{virtualKeyCode:9,code:'Tab'});
                await ev(field+'.focus({preventScroll:true})');
                if(action==='invalid'){await page.insertText('9broken');await ev(field+'.blur()')}
                if(action==='grab'){
                    await key(' ',{virtualKeyCode:32,code:'Space'});
                    await key('ArrowDown',{virtualKeyCode:40,code:'ArrowDown'});
                    await wait('!!'+q('.mx-item.grabbed'));
                }
                if(action==='swipe'||action==='next'){
                    await key('ArrowRight',{virtualKeyCode:39,code:'ArrowRight'});
                    await wait(action==='next'?field+'.scrollLeft>0':'document.querySelector(".fixture .lab-caption").textContent.includes("第 2")');
                }
            }
            const overlay=await ev('!!document.querySelector(".fixture dialog[open],.fixture .nv-float:not([hidden])")');
            const png=await snapshot(theme+'-state-'+id,overlay?null:'.ci-compare');
            report.states.push({id,theme,action,stateName,overlay,png,...await ev('('+probe.toString()+')()')});
            if(action==='grab')await key('Escape',{virtualKeyCode:27,code:'Escape'});
            if(overlay)await key('Escape',{virtualKeyCode:27,code:'Escape'});
        }
    }
    const esc=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;');
    const html=(theme,group,items)=>'<!doctype html><html lang="zh"><meta charset="utf-8"><title>'+theme+' · '+esc(group)+'</title>'
        +'<style>body{background:'+(theme==='dark'?'#1e1f22;color:#e1e3e8':'#f7f7f8;color:#23262a')+';font:15px system-ui;margin:18px}'
        +'main{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}article{border:1px solid #75809270;padding:8px;border-radius:8px}'
        +'img{display:block;width:100%;max-height:240px;object-fit:contain;object-position:center}small{display:block;margin-bottom:5px}</style><h1>'+esc(group)+'</h1><main>'
        +items.map(i=>'<article><small>'+esc(i.name||i.id)+'</small>'+(i.png?'<img src="'+i.png+'" alt="">':'')+'</article>').join('')+'</main></html>';
    for(const theme of ['dark','light']){
        for(const [group,from,to] of clusters)writeFileSync(join(out,theme+'-'+(from+1)+'-contact.html'),html(theme,group,report.records.filter(r=>r.theme===theme).slice(from,to)));
        writeFileSync(join(out,theme+'-states-contact.html'),html(theme,'交互状态',report.states.filter(r=>r.theme===theme)));
    }
    if(shots&&capture&&!native&&args.includes('--contact-png')){
        await metrics(1400,1160);
        for(const theme of ['dark','light']) {
            for(const name of [...clusters.map(([,from])=>theme+'-'+(from+1)+'-contact'),theme+'-states-contact']) {
                await page.navigate(pathToFileURL(join(out,name+'.html')).href);
                await wait('document.readyState==="complete"&&Array.from(document.images).every(i=>i.complete)');
                const result=await cdp.send('Page.captureScreenshot',{format:'png'});
                writeFileSync(join(out,name+'.png'),Buffer.from(result.data,'base64'));
            }
        }
    }
    writeFileSync(join(out,'visual-audit.json'),JSON.stringify(report,null,2));
    console.warn(JSON.stringify({mode:report.mode,mounts:report.records.length,states:report.states.length,shots:report.records.filter(r=>r.png).length,
        overflowing:report.records.filter(r=>r.overflow.some(n=>n>3)).map(r=>[r.theme,r.id,r.overflow]),
        errors:report.errors,out}));
} finally {
    page?.close();browser?.offSignal();await browser?.stop();await dev?.stop();profile?.cleanup();
    if(fixture?.child.exitCode===null)fixture.child.kill();
}
