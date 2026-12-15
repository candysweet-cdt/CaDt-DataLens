// Diagnostic only. Run from frontend/ with installed dependencies.
// node lab/interior/theme-gallery-check.mjs [--report-only] [--shots] [--strict-base]
// node lab/interior/theme-gallery-check.mjs --native --existing <isolated-hidden-preview.exe>
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {attachPage,findBrowserExecutable,launchBrowser,startDevServer,tempProfileDir} from '../../test/smoke/smoke-harness.mjs';
import {buildNativeInterior,launchNativeInterior} from './native-build.mjs';
import {inventory} from './inventory.ts';

const args=process.argv.slice(2),existingFlag=args.indexOf('--existing');
assert(existingFlag<0||args[existingFlag+1]&&!args[existingFlag+1].startsWith('--'),'--existing requires an isolated hidden Wails EXE');
const existing=existingFlag<0?null:resolve(args[existingFlag+1]);
const native=args.includes('--native')||!!existing,reportOnly=args.includes('--report-only');
let wantsShots=args.includes('--shots');
const resultDir=mkdtempSync(join(tmpdir(),'cadt-interior-tone-'));
const sleep=ms=>new Promise(done=>setTimeout(done,ms));
const q=s=>'document.querySelector('+JSON.stringify(s)+')';
let page,dev,profile,browser,fixture;

async function launch(){
    if(!native){
        const chromium=findBrowserExecutable();
        assert(chromium,'No installed Chromium; set CADT_SMOKE_BROWSER');
        dev=await startDevServer();profile=tempProfileDir('cadt-theme-gallery');
        browser=await launchBrowser({exe:chromium.path,url:dev.url+'?jsonl',profileDir:profile.path});
        return browser.target;
    }
    const build=existing?{exe:existing,base:dirname(existing),hidden:true}:buildNativeInterior({hidden:true});
    fixture=await launchNativeInterior(build);
    for(let i=0;i<160&&fixture.child.exitCode===null;i++){
        try {
            const r=await fetch('http://127.0.0.1:'+fixture.port+'/json/list',{signal:AbortSignal.timeout(750)});
            const target=(await r.json()).find(t=>t.type==='page');
            if(target)return target;
        } catch { /* hidden fixture still starting */ }
        await sleep(200);
    }
    throw new Error('Hidden WebView2 fixture has no page target');
}

// This audits computed colors, not screenshot pixels or WCAG compliance. Skip gradients/images,
// grouped opacity, clipping masks, shadows-as-the-only dominant surface, canvas/SVG and placeholders
// which are empty/space-only. Native controls are only sampled if their author CSS supplies a box.
// Under-threshold cosmetics from text buttons/card dividers aren't a failure; the targeted controls
// below cover required boundaries, and --strict-base gates sampled base-state text only.
function installAudit(){
    const cv=document.createElement('canvas');cv.width=cv.height=1;
    const ctx=cv.getContext('2d',{willReadFrequently:true}),palette=new Map();
    function color(value){
        if(palette.has(value))return palette.get(value);
        ctx.clearRect(0,0,1,1);ctx.fillStyle='rgba(0,0,0,0)';ctx.fillStyle=value;ctx.fillRect(0,0,1,1);
        const [r,g,b,a]=ctx.getImageData(0,0,1,1).data;
        const res=[r,g,b,a/255];palette.set(value,res);return res;
    }
    const over=(fg,bg)=>{
        const a=fg[3]+bg[3]*(1-fg[3]);
        return a===0?[0,0,0,0]:[0,1,2].map(i=>(fg[i]*fg[3]+bg[i]*bg[3]*(1-fg[3]))/a).concat(a);
    };
    const lum=rgb=>rgb.slice(0,3).map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4)
        .reduce((s,x,i)=>s+x*[.2126,.7152,.0722][i],0);
    const contrast=(a,b)=>{const x=lum(a),y=lum(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05)};
    function ancestry(el,paint=true){
        let fill=[0,0,0,0];
        for(let n=paint?el:el.parentElement;n;n=n.parentElement){
            const s=getComputedStyle(n);
            if(s.visibility==='hidden'||s.display==='none'||+s.opacity<.99||n.inert)return null;
            if(fill[3]<.995&&(s.backgroundImage!=='none'||s.mixBlendMode!=='normal'||s.backdropFilter!=='none'))return null;
            if(fill[3]<.995)fill=over(fill,color(s.backgroundColor));
        }
        return fill[3]>.995?fill:null;
    }
    function displayed(el){
        const s=getComputedStyle(el);
        return s.visibility==='visible'&&+s.opacity>.98&&el.getClientRects().length>0
            &&!el.closest('[hidden],[inert],[disabled],[aria-disabled=true],.ci-sr,.sr-only,svg,canvas')
            &&s.clipPath==='none'&&s.textShadow==='none';
    }
    function boundary(el){
        const s=getComputedStyle(el),outside=ancestry(el,false),inside=ancestry(el);
        if(!outside||!inside)return null;
        const border=over(color(s.borderTopColor),inside);
        return {
            border:s.borderTopColor,background:s.backgroundColor, outside,inside,
            ratio:Math.max(contrast(border,outside),contrast(inside,outside)),
            focus:s.outlineStyle!=='none'?contrast(over(color(s.outlineColor),outside),outside):0,
            outline:s.outlineStyle+' '+s.outlineWidth+' '+s.outlineColor,shadow:s.boxShadow,
        };
    }
    function tone(el,placeholder=false,surface=el){
        const s=getComputedStyle(el,placeholder?'::placeholder':null),bg=ancestry(surface);
        const raw=[...color(s.color)];raw[3]*=Number(s.opacity)||0;
        return bg?{ratio:contrast(over(raw,bg),bg),ink:s.color,bg,
            min:parseFloat(s.fontSize)>=24||(parseFloat(s.fontSize)>=18.667&&parseInt(s.fontWeight)>=700)?3:4.5}:null;
    }
    function scan(){
        const f=document.querySelector('.fixture');
        if(!f)return null;
        let excluded=0;
        const glyphs=[],edges=[];
        const labels=[];
        const walker=document.createTreeWalker(f.closest('.ci-compare')??f,NodeFilter.SHOW_TEXT);
        for(let t=walker.nextNode();t;t=walker.nextNode()){
            const text=t.nodeValue.trim();
            if(!text||!t.parentElement)continue;
            const range=document.createRange();range.selectNodeContents(t);
            if(range.getBoundingClientRect().width>0)labels.push([t.parentElement,text,false]);
        }
        const controls=f.querySelectorAll('input:not([type=hidden]):not([type=range]):not([type=checkbox]):not([type=radio]):not([type=color]),textarea,select,.ac-search');
        for(const el of controls){
            if(!displayed(el))continue;
            if(el.placeholder?.trim())labels.push([el,el.placeholder.trim(),!el.value]);
            if(el.matches('.ac-search input'))continue;
            const info=boundary(el);
            if(info)edges.push({name:el.getAttribute('aria-label')||el.tagName,...info});
            else excluded++;
        }
        for(const [el,text,placeholder] of labels){
            if(!displayed(el)){excluded++;continue;}
            let surface=el.matches('.ac-float span')?el.previousElementSibling:el;
            // The checked segment's thumb is a painted sibling behind transparent buttons.
            // Only use its color if the thumb covers the center of the checked label.
            if(el.matches('.nv-seg .nv-tab[aria-checked=true]')){
                const marker=el.parentElement.querySelector('.nv-marker');
                const ink=el.getBoundingClientRect(),r=marker?.getBoundingClientRect(),x=ink.x+ink.width/2,y=ink.y+ink.height/2;
                if(r&&r.left<=x&&x<=r.right&&r.top<=y&&y<=r.bottom)surface=marker;
            }
            const c=tone(el,placeholder,surface);
            if(c)glyphs.push({text:text.slice(0,60),placeholder,...c});
            else excluded++;
        }
        return {glyphs,edges,excluded};
    }
    const issues=[];
    const warn=console.warn;
    console.warn=(...args)=>{
        if(args[0]==='[interior-evaluation]')issues.push(args.map(x=>x instanceof Error?x.stack:String(x)));
        return warn.apply(console,args);
    };
    window.__interiorTone={boundary,tone,scan,issues};
}

try{
    page=await attachPage(await launch());
    const {cdp,evaluate:ev,click,pressKey,insertText,waitFor}=page;
    const wait=(e,ms=4500)=>waitFor(e,{timeoutMs:ms,intervalMs:25});
    if(!native){
        const seed=await page.addInitScript(`try{localStorage.setItem("datalens-settings",JSON.stringify({autoCheckUpdate:false}));}catch{}`);
        await page.navigate(dev.url+'?jsonl');
        await seed.dispose();
    }
    await cdp.send('Emulation.setFocusEmulationEnabled',{enabled:true});
    await cdp.send('Emulation.setDeviceMetricsOverride',{width:1366,height:920,deviceScaleFactor:1,mobile:false});
    await wait('document.readyState==="complete"&&!!'+q('#tb-menu')+'&&'
        +(native?'!!window.wails':'!document.documentElement.classList.contains("app-booting")'),30000);
    if(await ev('!!'+q('#onboarding-view:not(.hidden) [data-ob-skip]')))await click('#onboarding-view [data-ob-skip]');
    const menu=async(id,label)=>{
        if(await ev(q('#menubar')+'.classList.contains("hidden")'))await click('#tb-menu');
        const s='[data-menu="'+id+'"]';
        const item='[...document.querySelectorAll('+JSON.stringify(s+' .dropdown button,'+s+' .dropdown [role=menuitem],'+s+' .dropdown .menu-item')+')]'
            +'.find(el=>el.textContent.includes('+JSON.stringify(label)+'))';
        for(let n=0;n<3;n++){
            if(await ev('!!'+item)){await ev(item+'.click()');return;}
            await click(s+' .menu-label');
            try{await wait('!!'+item,1700);await ev(item+'.click()');return;}
            catch(error){if(n===2)throw new Error('Menu '+id+' / '+label+': '+JSON.stringify(await ev(
                '['+q(s)+'?.outerHTML.slice(0,1500), '+q('#menubar')+'?.className,location.href]')),{cause:error});}
        }
    };
    await menu('help','组件交互评测');
    await wait('!!'+q('.fixture[data-demo-id]'));
    await ev('('+installAudit.toString()+')()');
    await click('.ci-motion input');
    await wait(q('.cadt-interior')+'.dataset.reduced==="true"');
    const catalogue=inventory.map(n=>n.toLowerCase().replaceAll(' ','-'));
    const go=async id=>{
        const quick='[data-ci-quick="'+id+'"]',entry='[data-ci-demo="'+id+'"]';
        if(await ev('!!'+q(quick)))await click(quick);
        else{
            await ev(q('[data-ci-search]')+'.value='+JSON.stringify(id));
            await ev(q('[data-ci-search]')+'.dispatchEvent(new Event("input",{bubbles:true}))');
            await click(entry);
        }
        try{await wait('!!'+q('.fixture[data-demo-id="'+id+'"]'));}
        catch(err){throw new Error('Specimen '+id+' failed: '+JSON.stringify(await ev(
            '[document.querySelector(".fixture")?.dataset.demoId, window.__interiorTone?.issues,document.querySelector(".ci-compare")?.innerText?.slice(0,150)]')),{cause:err});}
    };
    const measure=s=>ev('__interiorTone.boundary('+q(s)+')');
    const tone=(s,surface=s)=>ev('__interiorTone.tone('+q(s)+',false,'+q(surface)+')');
    const focus=s=>ev(q(s)+'.focus({preventScroll:true})');
    const blur=s=>ev(q(s)+'.blur()');
    const key=(k,vk,mods=0)=>pressKey(k,{code:k==='a'?'KeyA':k,virtualKeyCode:vk,modifiers:mods});
    const snap=async(label)=>{
        if(!wantsShots)return;
        try {
            const {data}=await cdp.send('Page.captureScreenshot',{format:'png',fromSurface:true},native?2500:10000);
            if(!data)throw new Error('empty frame');
            writeFileSync(join(resultDir,label+'.png'),Buffer.from(data,'base64'));
        } catch(error){
            if(!native)throw error;
            wantsShots=false;console.warn('Hidden WebView2 screenshot unavailable; continuing DOM checks:',error.message);
        }
    };
    const required=[],targeted=[],rows=[],stats=[];
    function expect(condition,label,actual){
        const reading={label,actual,pass:!!condition};
        targeted.push(reading);
        if(!condition)required.push(reading);
    }
    const normal=4.5;
    const borderMin=3;
    for(const [theme,label] of [['dark','深色'],['light','浅色']]){
        await menu('theme',label);
        await wait('document.documentElement.dataset.theme==='+JSON.stringify(theme)+'&&'
            +q('.cadt-interior')+'.dataset.dark==='+JSON.stringify(String(theme==='dark')));
        const stat={theme,mounts:0,glyphs:0,fields:0,excluded:0,belowText:0,belowEdges:0};
        for(const id of catalogue){
            await go(id);
            const sample=await ev('__interiorTone.scan()');
            assert(sample,'No mounted specimen: '+id);
            stat.mounts++;stat.glyphs+=sample.glyphs.length;stat.fields+=sample.edges.length;stat.excluded+=sample.excluded;
            const text=sample.glyphs.filter(item=>item.ratio<item.min-.003),edges=sample.edges.filter(item=>item.ratio<borderMin-.003);
            stat.belowText+=text.length;stat.belowEdges+=edges.length;
            rows.push({theme,id,...sample,below:{text,edges}});
        }
        stats.push(stat);

        await go('floating-label');
        const input='.ac-float input', float='.ac-float span';
        await ev(q('.ci-compare')+'.scrollIntoView({block:"center",behavior:"instant"})');
        const rest=await measure(input),labelTone=await tone(float,input),top=await ev(q(float)+'.getBoundingClientRect().top');
        expect(rest?.ratio>=borderMin-.003,theme+' floating-label resting input boundary',rest);
        expect(labelTone?.ratio>=normal-.003,theme+' floating-label resting label text',labelTone);
        await snap(theme+'-floating-label-idle');

        // Begin with the real Tab key, not synthetic focus, to exercise :focus-visible on the specimen.
        await ev(`(()=>{const e=document.createElement('button');e.id='ci-test-tab-anchor';e.style.cssText='position:absolute;opacity:0;pointer-events:none';document.querySelector('.ac-float').before(e);e.focus({preventScroll:true});})()`);
        await key('Tab',9);
        assert(await ev('document.activeElement==='+q(input)),theme+' Tab did not reach floating label');
        await ev(q('#ci-test-tab-anchor')+'.remove()');
        await wait(q(float)+'.getBoundingClientRect().top<'+(top-4));
        const focussed=await measure(input),activeTone=await tone(float,input);
        expect(focussed?.focus>=borderMin-.003,theme+' floating-label solid keyboard focus ring',focussed);
        expect(activeTone?.ratio>=normal-.003,theme+' floating-label active label text',activeTone);
        await insertText('连接甲');
        await wait(q('.ac-count')+'.textContent==="3 / 16"');
        await snap(theme+'-floating-label-focus');
        await blur(input);
        await wait(q(input)+'.value==="连接甲"&&'+q(float)+'.getBoundingClientRect().top<'+(top-4));
        await focus(input);await key('a',65,2);await key('Backspace',8);await blur(input);
        await wait(q('.ac-count')+'.textContent==="0 / 16"&&Math.abs('+q(float)+'.getBoundingClientRect().top-'+top+')<2');

        for(const [id,field] of [['inline-validation','.ac-field'],['password-strength','.ac-field'],
            ['otp-input','.ac-otp .ac-field'],['tag-input','.ac-field'],['expanding-search','.ac-search']]){
            await go(id);
            const visible=await measure(field);
            expect(visible?.ratio>=borderMin-.003,theme+' '+id+' resting field boundary',visible);
            if(id==='expanding-search'){
                await click('.ac-search [aria-expanded=false]');
                await wait(q('.ac-search')+'.dataset.open==="true"&&document.activeElement==='+q('.ac-search input'));
                const focusRing=await measure(field);
                expect(focusRing?.focus>=borderMin-.003,theme+' expanding-search single focused outline',focusRing);
            }
        }
        await go('inline-validation');
        await focus('.ac-field');await insertText('9broken');await blur('.ac-field');
        await wait(q('.ac-field')+'.getAttribute("aria-invalid")==="true"');
        const invalid=await measure('.ac-field'),error=await tone('.ac-status');
        expect(invalid?.ratio>=borderMin-.003,theme+' inline-validation error boundary',invalid);
        expect(error?.ratio>=normal-.003,theme+' inline-validation error copy',error);
        await focus('.ac-field');await key('a',65,2);await insertText('sales_2026');await blur('.ac-field');
        await wait(q('.ac-field')+'.getAttribute("aria-invalid")==="false"&&'+q('.ac-status')+'.dataset.tone==="ok"');
        const success=await tone('.ac-status');
        expect(success?.ratio>=normal-.003,theme+' inline-validation success copy',success);
        await go('otp-input');
        const cell='.ac-otp .ac-field';
        await focus(cell);await insertText('111111');
        await wait('document.querySelectorAll(".ac-otp .ac-field[aria-invalid=true]").length===6');
        await insertText('204815');
        await wait('document.querySelectorAll(".ac-otp .ac-field[aria-invalid=true]").length===0&&'
            +q('.fixture [role=status]')+'.dataset.tone==="ok"');
        await go('password-strength');
        await click('.fixture .lab-button');
        assert.equal(await ev(q('.ac-meter')+'.getAttribute("aria-valuenow")'),'4');
        console.warn('Theme '+theme+': '+JSON.stringify(stat));
    }
    const output={browser:await ev('navigator.userAgent'),stats,targeted,required,rows};
    writeFileSync(join(resultDir,'computed-contrast.json'),JSON.stringify(output,null,2));
    const floating=targeted.filter(x=>x.label.includes('floating-label')).map(x=>[
        x.label,(x.label.includes('focus ring')?x.actual?.focus:x.actual?.ratio)?.toFixed(3),x.pass
    ]);
    console.warn('Floating Label measurements [state, ratio, passed]:',JSON.stringify(floating));
    console.warn('Heuristic results (not a WCAG conformance claim):',resultDir);
    if(required.length)console.warn('Targeted contrast below cutoffs:',JSON.stringify(required,null,2));
    if(!reportOnly)assert.deepEqual(required,[],'Targeted input theme regression');
    if(args.includes('--strict-base'))assert(stats.every(s=>s.belowText===0),'--strict-base: sampled base text below threshold');
    console.warn('PASS: 126 base-state mounts plus theme/keyboard/validation/OTP/password interactions'
        +(reportOnly?' (diagnostic contrast thresholds not enforced)':''));
} finally {
    page?.close();browser?.offSignal();await browser?.stop();await dev?.stop();profile?.cleanup();
    if(fixture?.child.exitCode===null)fixture.child.kill();
}
