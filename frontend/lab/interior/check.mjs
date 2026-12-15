// Isolated real browser pass. No user profile, app storage, system clipboard or network service.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {tempProfileDir, launchBrowser, findBrowserExecutable, attachPage, startDevServer} from '../../test/smoke/smoke-harness.mjs';
import {inventory} from './inventory.ts';
const file=fileURLToPath(new URL('DataLens-Interior.html',import.meta.url));
const html=readFileSync(file);
const assets=process.argv.includes('--screens') ? mkdtempSync(join(tmpdir(),'datalens-interior-screens-')) : null;
const local=createServer((req,res)=>{
    if(req.url!=='/'){res.writeHead(404);res.end();return}
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(html);
});
const browser=findBrowserExecutable();
assert(browser,'Chrome/Edge required');
const profile=tempProfileDir('datalens-demo');let instance, page, dev;
const sleep=ms=>new Promise(res=>setTimeout(res,ms));
const ids=inventory.map(n=>n.toLowerCase().replaceAll(' ','-'));
try{
    await new Promise(ok=>local.listen(0,'127.0.0.1',ok));
    instance=await launchBrowser({exe:browser.path,profileDir:profile.path,url:'about:blank'});
    page=await attachPage(instance.target);
    const {evaluate:ev,click,waitFor,cdp,pressKey}=page;
    const init=await page.addInitScript(`
        window.errors=[]; addEventListener('error',e=>errors.push(e.message||'load error'),true);
        addEventListener('unhandledrejection',e=>errors.push(String(e.reason)));
        window.writes=[];Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>writes.push(text)}});
        window.q=s=>document.querySelector(s);
    `);
    async function open(url){
        await cdp.send('Page.navigate',{url});
        try{await waitFor('document.readyState==="complete"&&q("#stage")?.dataset.active==="lightbox"',{timeoutMs:10000})}
        catch(e){console.warn(await ev('[document.title,location.href,window.errors,document.body?.innerText?.slice(0,200)]'));throw e}
    }
    const has=s=>ev('!!q('+JSON.stringify(s)+')');
    const go=async id=>{
        await ev('location.hash='+JSON.stringify(id));await waitFor('q("#stage").dataset.active==='+JSON.stringify(id),{intervalMs:15,timeoutMs:2000});
    };
    const mode=async(width,height)=>cdp.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
    const key=(k,n,c=k)=>pressKey(k,{virtualKeyCode:n,code:c});
    const snapshot=async name=>{
        if(!assets)return;
        await sleep(400);
        const screen=await cdp.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
        writeFileSync(join(assets,name+'.png'),Buffer.from(screen.data,'base64'));
    };
    const rect=selector=>ev('(()=>{const r=q('+JSON.stringify(selector)+').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,w:r.width,h:r.height}})()');
    const mouse=(type,x,y,n=1)=>cdp.send('Input.dispatchMouseEvent',{type,x,y,button:'left',buttons:type==='mouseReleased'?0:1,clickCount:n});
    const assertClean=async phase=>assert.deepEqual(await ev('window.errors'),[],phase);
    await open(pathToFileURL(file).href);
    await click('[data-quick="show-more"]');assert(await has('.more-mask'));
    await click('[data-quick="lightbox"]');await assertClean('double-click local file');
    await open('http://127.0.0.1:'+local.address().port+'/');
    await mode(1366,900);await snapshot('01-lightbox');
    await click('.coast-open');await waitFor('q("dialog").open');
    await key('ArrowRight',39);assert.equal(await ev('q(".coast-frame img").alt'),'落日列岛');
    await click('[aria-label="放大"]');assert.equal(await ev('q(".coast-controls output").textContent'),'150%');
    await key('Escape',27);await waitFor('!q("dialog").open');assert(await ev('document.activeElement===q(".coast-open")'));
    await click('[data-quick="show-more"]');
    const closed=await rect('.more-mask');
    await click('.more-trigger');await sleep(440);const opened=await rect('.more-mask');
    assert(opened.h>closed.h+40,'should reveal hidden text');assert.equal(opened.w,closed.w);
    await click('.more-trigger');await sleep(60);await click('.more-trigger');await sleep(390);
    assert(Math.abs((await rect('.more-mask')).h-opened.h)<1);
    await click('[data-quick="reorder-list"]');
    const tasks=()=>ev('[...document.querySelectorAll(".task")].map(e=>e.textContent)');
    const before=await tasks();
    await ev('q(".handle").focus()');await key(' ',32,'Space');await key('ArrowDown',40);await key('Escape',27);
    assert.deepEqual(await tasks(),before,'keyboard cancellation');
    await key(' ',32,'Space');await key('ArrowDown',40);await key(' ',32,'Space');await sleep(200);
    assert.deepEqual(await tasks(),[before[1],before[0],...before.slice(2)],'keyboard reorder');
    await click('#reset');
    const from=await rect('.handle'),to=await rect('.mx-item:nth-child(4) .handle');
    await mouse('mousePressed',from.x,from.y);
    for(let n=1;n<=12;n++)await mouse('mouseMoved',from.x,from.y+(to.y-from.y)*n/12);
    await mouse('mouseReleased',to.x,to.y);await sleep(220);
    assert.deepEqual(await tasks(),[...before.slice(1,4),before[0],before[4]],'pointer drag');
    await click('#reset');await click('.mx-item:first-child .shift:last-child');assert.equal((await tasks())[0],before[1]);
    await click('#mode');await snapshot('02-reorder');
    await click('[data-quick="copy-button"]');
    const width=(await rect('.ac-action')).w;await click('.ac-action');
    await waitFor('q(".ac-action").dataset.acState==="ok"');assert.deepEqual(await ev('window.writes'),['report-2026.csv']);
    assert.equal((await rect('.ac-action')).w,width);
    await click('.ac-toggle input');await click('.ac-action');await waitFor('q(".ac-action").dataset.acState==="error"');
    assert.equal((await rect('.ac-action')).w,width);
    await click('[data-quick="loading-button"]');await click('.ac-toggle input');await click('.ac-action');await click('.ac-action');
    assert.equal(await ev('q(".ac-action").dataset.acState'),'pending');await waitFor('q(".ac-action").dataset.acState==="error"');
    await click('.ac-action');await waitFor('q(".ac-action").dataset.acState==="ok"');
    await go('slider-detents');await click('.detents button:last-child');assert((await page.textOf('.fixture output')).includes('175%'));
    await go('swipe-deck');await ev('q(".deck-card").focus()');await key('ArrowRight',39);await sleep(215);assert((await page.textOf('.fixture .lab-caption')).includes('保留 1'));
    await go('long-press');await ev('q(".mx-hold").focus()');await key(' ',32,'Space');assert((await page.textOf('.fixture .lab-caption')).includes('取消'));
    const pad=await rect('.mx-hold');await mouse('mousePressed',pad.x,pad.y);await sleep(710);await mouse('mouseReleased',pad.x,pad.y);
    assert((await page.textOf('.fixture .lab-caption')).includes('UTF-8'));
    await go('text-reveal');await click('.fixture .lab-button');assert(await has('.mx-reveal span'));
    await go('logo-marquee');await click('.mx-marquee-toggle');assert(await has('.mx-rail.paused'));
    await go('blur-up-image');await click('.fixture button');await waitFor('q(".mx-resolved")?.complete');
    await go('snap-carousel');await click('.fixture button:last-child');await waitFor('q(".fixture output").textContent.startsWith("2")');
    for(const id of ['sticky-header','reading-progress','scroll-spy','hide-on-scroll']){
        await go(id);await ev('q(".mx-scroll").scrollTop=300');await sleep(130);
        const check={'sticky-header':'q(".mx-head.compact")','reading-progress':'q(".mx-head progress").value>0','scroll-spy':'q(".mx-jump:nth-child(2)").getAttribute("aria-current")==="location"','hide-on-scroll':'q(".mx-head.away")'}[id];
        await waitFor('!!('+check+')',{timeoutMs:2000});
    }
    await assertClean('real input and content');
    const overflow=[];
    for(const size of [1366,375,320]){
        if(size===375){await click('#reduce');await click('#mode')}
        await mode(size,size===1366?900:812);
        for(const id of ids){
            await go(id);
            const r=await ev(`(()=>{const h=q('.fixture'), b=h.getBoundingClientRect();return {content:h.children.length, width:document.documentElement.scrollWidth, viewport:innerWidth, inside:h.scrollWidth-h.clientWidth, height:b.height, reference:q('#reference').pathname}})()`);
            assert(r.content>0 && r.height>5 && r.reference==='/docs/'+id,'empty / mismatched demo '+id);
            if(r.width>r.viewport+1||r.inside>2)overflow.push([size,id,r.width,r.inside]);
            if(id==='lightbox'&&size===375)await snapshot('03-compact');
        }
    }
    await assertClean('all demos');
    console.warn('Mounts',ids.length*3,'overflow candidates',JSON.stringify(overflow));
    await mode(1366,900);
    await ev('q("#filter").focus()');await page.insertText('排序');await key('Enter',13);
    assert.equal(await ev('q("#stage").dataset.active'),'sortable-table');
    if(assets)console.warn('Screens:',assets);
    if(process.argv.includes('--vite')){
        dev=await startDevServer();
        await open(dev.url+'lab/interior/');
        await click('[data-quick="show-more"]');assert(await has('.more-mask'));await assertClean('Vite dev');
    }
    await init.dispose();assert.equal(overflow.length,0,'horizontal overflow');
    console.warn('PASS: file + loopback, optional Vite, all 63, real pointer / keyboard, async and copy states');
}finally{
    page?.close();instance?.offSignal();if(instance)await instance.stop();if(dev)await dev.stop();local.close();profile.cleanup();
}
