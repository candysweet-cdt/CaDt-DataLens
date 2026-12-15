// Geometry and lifecycle smoke for the in-app (not standalone document) lightbox.
// node lab/interior/lightbox-flight-check.mjs [--shots]
// node lab/interior/lightbox-flight-check.mjs --native [--existing <isolated hidden preview .exe>]
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {
    attachPage, findBrowserExecutable, launchBrowser, startDevServer, tempProfileDir,
} from '../../test/smoke/smoke-harness.mjs';
import {buildNativeInterior, launchNativeInterior} from './native-build.mjs';

const args = process.argv.slice(2);
const existingAt = args.indexOf('--existing');
const existing = existingAt < 0 ? null : resolve(args[existingAt + 1] ?? '');
const native = args.includes('--native') || existing !== null;
const out = args.includes('--shots') && !native
    ? mkdtempSync(join(tmpdir(), 'cadt-lightbox-eval-shots-')) : null;
const q = s => 'document.querySelector(' + JSON.stringify(s) + ')';
const dialog = '.coast-dialog';
const small = '.coast-open';
const mini = '.proof:nth-child(2)';
const sleep = ms => new Promise(done => setTimeout(done, ms));
const edges = ['left','top','right','bottom'];
let dev, profile, browser, fixture, page;
let count = 0;

async function openTarget() {
    if (native) {
        const build = existing
            ? {exe:existing, base:dirname(existing), emit:join(dirname(existing),'site'), hidden:true}
            : buildNativeInterior({hidden:true});
        fixture = await launchNativeInterior(build);
        const deadline = Date.now() + 35000;
        while (Date.now() < deadline && fixture.child.exitCode === null) {
            try {
                const response = await fetch('http://127.0.0.1:' + fixture.port + '/json/list',
                    {signal:AbortSignal.timeout(1000)});
                const target = (await response.json()).find(t => t.type === 'page');
                if (target) return target;
            } catch { /* page endpoint is not up yet */ }
            await sleep(180);
        }
        throw new Error('Isolated Wails fixture did not expose WebView2 CDP (exit ' + fixture.child.exitCode + ')');
    }
    const exe = process.env.CADT_SMOKE_BROWSER || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    const chromium = existsSync(exe) ? {name:'Chrome/override',path:exe} : findBrowserExecutable();
    assert(chromium, 'No existing Chrome/Edge executable found; set CADT_SMOKE_BROWSER');
    dev = await startDevServer();
    profile = tempProfileDir('cadt-lightbox-flight');
    browser = await launchBrowser({exe:chromium.path, url:dev.url + '?jsonl', profileDir:profile.path});
    return browser.target;
}

function near(actual, expected, label, tolerance = 1.5) {
    assert(actual && expected, label + ': missing bounds: ' + JSON.stringify({actual, expected}));
    for (const edge of edges) {
        assert(Number.isFinite(actual[edge]) && Number.isFinite(expected[edge])
            && Math.abs(actual[edge] - expected[edge]) <= tolerance,
        label + ' (' + edge + '): ' + JSON.stringify({actual, expected}));
    }
}
function distance(a, b) {
    return Math.hypot(...edges.map(edge => a[edge] - b[edge]));
}
function between(a, m, b, label) {
    for (const edge of edges) {
        assert(m[edge] >= Math.min(a[edge], b[edge]) - 1.5 && m[edge] <= Math.max(a[edge], b[edge]) + 1.5,
            label + ': escaped ' + edge + ' range: ' + JSON.stringify({a,m,b}));
    }
    assert(distance(a,m) > 8 && distance(m,b) > 8, label + ': no distinctly transformed intermediate state');
}

// Install after boot. Intercept only the four lightbox animation surfaces and not application UI.
// Pausing at creation avoids races with the compositor on loaded and hidden hosts. Inline rect/style
// reads then sample multiple times in one page task, without a Playwright install or a wall-clock delay.
function installProbe() {
    const a = Element.prototype.animate;
    const selector = '.coast-flight,.coast-fly-image,.coast-shade,.coast-controls';
    const probe = {frozen: true, recent: [], errors: [], source: null, keys: []};
    const rect = node => node?.getBoundingClientRect().toJSON() ?? null;
    const fitted = (node, parent) => {
        const r = rect(node);
        if (!r) return null;
        const ar = node.naturalWidth / node.naturalHeight || 5/3;
        const width = getComputedStyle(node).objectFit === 'contain' ? Math.min(r.width,r.height*ar) : r.width;
        const height = getComputedStyle(node).objectFit === 'contain' ? Math.min(r.height,r.width/ar) : r.height;
        return intersection(box(r.left+(r.width-width)/2,r.top+(r.height-height)/2,
            r.right-(r.width-width)/2,r.bottom-(r.height-height)/2), rect(parent));
    };
    const box = (left,top,right,bottom) => ({left,top,right,bottom,width:right-left,height:bottom-top});
    function intersection(...rects) {
        if (rects.some(r => !r)) return null;
        return box(Math.max(...rects.map(r => r.left)),Math.max(...rects.map(r => r.top)),
            Math.min(...rects.map(r => r.right)),Math.min(...rects.map(r => r.bottom)));
    }
    function viewport() { return box(0,0,innerWidth,innerHeight); }
    // Computed inset() expands shorthands and may retain px/percent terms. Rounded corners
    // do not change its bounding rectangle. Invalid/changed shape fails loudly, not silently.
    function clipOf(el, r) {
        const text = getComputedStyle(el).clipPath;
        if (text === 'none') return r;
        const match = /^inset\(([^)]*?)(?:\s+round.*)?\)$/.exec(text);
        if (!match) throw new Error('Expected inset() for moving clip, found ' + text);
        const tokens = match[1].trim().split(/\s+/);
        const [t,right,b,left] = [tokens[0],tokens[1]??tokens[0],tokens[2]??tokens[0],tokens[3]??tokens[1]??tokens[0]];
        const parse = (s,span) => {
            if (!/^-?(?:\d+\.?\d*|\.\d+)(?:px|%)?$/.test(s)) throw new Error('Unexpected clip term: '+s);
            return parseFloat(s) * (s.endsWith('%') ? span / 100 : 1);
        };
        return box(r.left+parse(left,r.width),r.top+parse(t,r.height),
            r.right-parse(right,r.width),r.bottom-parse(b,r.height));
    }
    const opacity = e => e ? Number(getComputedStyle(e).opacity) : null;
    const visible = e => !!e && getComputedStyle(e).visibility === 'visible' && opacity(e)>0.001 && e.getClientRects().length>0;
    const select = s => document.querySelector(s);

    Element.prototype.animate = function(...args) {
        const animation = a.apply(this,args);
        if (this.matches(selector) && this.closest('.coast-dialog')) {
            probe.recent.push({animation,target:this,cls:this.className});
            if (probe.frozen) { animation.pause(); animation.currentTime = 0; }
        }
        return animation;
    };
    addEventListener('click', e => {
        const opener = e.target instanceof Element && e.target.closest('.coast-open,.proof');
        if (opener) probe.source = {
            bounds:intersection(fitted(opener.querySelector('img'),opener),viewport()),
            alt:opener.querySelector('img')?.alt, opener:opener.className, trusted:e.isTrusted,
        };
    },true);
    addEventListener('keydown', e => {
        if (!['Escape','Tab','Enter'].includes(e.key)) return;
        const phase=document.querySelector('.coast-dialog')?.dataset.phase;
        const active=e.target?.className;
        queueMicrotask(()=>probe.keys.push([e.key,phase,document.querySelector('.coast-dialog')?.dataset.phase,
            active,e.defaultPrevented,!!document.querySelector('#dialog-mask:not(.hidden)')]));
        if(probe.keys.length>24)probe.keys.shift();
    },true);
    addEventListener('error', e => {if (e.message) probe.errors.push(e.message);});
    addEventListener('unhandledrejection', e => probe.errors.push(String(e.reason)));
    probe.live = () => probe.recent.filter(r => r.target.isConnected && r.animation.playState !== 'idle'
        && r.animation.playState !== 'finished');
    probe.read = () => {
        const d = select('.coast-dialog'), flight = select('.coast-flight'), fly = select('.coast-fly-image');
        const frame = select('.coast-frame'), full = frame?.querySelector('.coast');
        const cover = flight && !flight.hidden && rect(flight), clip = cover ? clipOf(flight, cover) : null;
        const flying = cover && fly ? rect(fly) : null;
        return {
            open:d.open, phase:d.dataset.phase, clip, flying,
            flightPainted:visible(flight) && visible(fly) && !!cover.width && !!flying.width,
            painted:clip && flying ? intersection(clip, flying, viewport()) : null,
            target:d.open ? intersection(fitted(full,frame),viewport()) : null, realVisible:visible(full),
            source:probe.source, alt:full?.alt, flightAlt:fly?.alt || null,
            shade:opacity(select('.coast-shade')), controls:opacity(select('.coast-controls')), flightOpacity:opacity(fly),
            active:document.activeElement?.className, animation:probe.live().map(r => [
                r.cls,r.animation.currentTime,r.animation.effect?.getComputedTiming().endTime
            ]),
            reduced:document.querySelector('.cadt-interior').dataset.reduced,
            view:[innerWidth,innerHeight,devicePixelRatio,document.visibilityState],
            foreignModal:select('#dialog-mask:not(.hidden) .dialog:not(.hidden)')?.id ?? null,
            keys:probe.keys.slice(-12),
        };
    };
    probe.sample = time => {
        for (const {animation} of probe.live()) {
            const ms = time === 'end' ? Number(animation.effect.getComputedTiming().endTime)-.002 : time;
            animation.currentTime = Math.max(0,ms);
        }
        return probe.read();
    };
    probe.thaw = (hidden) => {
        for (const {animation} of probe.live()) {
            if (hidden) animation.finish(); else animation.play();
        }
    };
    window.__coastProbe = probe;
}
async function run() {
    page = await attachPage(await openTarget());
    const {cdp,click,evaluate:ev,waitFor,pressKey} = page;
    if (!native) {
        await page.addInitScript(`try{localStorage.setItem('datalens-settings',JSON.stringify({autoCheckUpdate:false}));}catch{}`);
        await page.navigate(dev.url+'?jsonl');
    }
    const bounds = s => ev(q(s) + '.getBoundingClientRect().toJSON()');
    const media = value => cdp.send('Emulation.setEmulatedMedia',{
        features:[{name:'prefers-reduced-motion',value}],
    });
    const viewport = (width,height,deviceScaleFactor=1) => cdp.send('Emulation.setDeviceMetricsOverride',
        {width,height,deviceScaleFactor,mobile:false});
    const key = async (k,code,virtualKeyCode) => {
        if (k !== 'Enter') return pressKey(k,{code,virtualKeyCode});
        // A Chrome rawKeyDown without a text event does not activate a native focused button.
        const base={key:k,code,windowsVirtualKeyCode:virtualKeyCode,nativeVirtualKeyCode:virtualKeyCode};
        await cdp.send('Input.dispatchKeyEvent',{...base,type:'keyDown',text:'\r',unmodifiedText:'\r'});
        await cdp.send('Input.dispatchKeyEvent',{...base,type:'keyUp'});
    };
    const read = () => ev('__coastProbe.read()');
    const isOpen = q(dialog)+'.open';
    const isPhase = phase => q(dialog)+'.dataset.phase==='+JSON.stringify(phase);
    const waitPhase = phase => waitFor(isPhase(phase),{intervalMs:20,timeoutMs:5000});
    const block = (label, metrics) => { count++; console.warn('PASS '+count+' '+label, metrics ? JSON.stringify(metrics) : ''); };
    const pointer = async (x,y) => {
        await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',x,y,button:'left',buttons:1,clickCount:1});
        await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x,y,button:'left',buttons:0,clickCount:1});
    };
    const pointerClick = async selector => {
        await ev(q(selector)+'.scrollIntoView({block:"center",inline:"nearest",behavior:"instant"})');
        // Let the opener's programmatic scroll event flush before opening: it deliberately
        // interrupts a running flight when an ancestor moves.
        await sleep(90);
        const r = await bounds(selector), x = r.x+r.width/2, y = r.y+r.height/2;
        const under = 'document.elementFromPoint('+x+','+y+')';
        const hit = await ev(under+'?.closest('+JSON.stringify(selector)+')=== '+q(selector));
        assert(hit, 'Expected pointer to reach ' + selector + ' at ' + JSON.stringify({x,y})
            + ', got ' + await ev(under+'?.outerHTML.slice(0,200)'));
        await pointer(x,y);
    };
    const sample = ({all = true}={}) => ev(all
        ? '[__coastProbe.sample(0),__coastProbe.sample(140),__coastProbe.sample("end")]'
        : '__coastProbe.sample(0)');
    const thaw = () => ev('__coastProbe.thaw('+native+')');
    const focus = s => ev(q(s)+'.focus({preventScroll:true})');
    const checkFocus = async s => assert.equal(await ev('document.activeElement === '+q(s)),true,'Focus restore to '+s);
    const closeClear = async focusSelector => {
        await waitFor('!'+isOpen,{intervalMs:20,timeoutMs:4500});
        assert.equal((await read()).flightPainted,false,'Flight still painting after dialog close');
        if (focusSelector) await checkFocus(focusSelector);
    };
    const snap = async name => {
        const data = await cdp.send('Page.captureScreenshot',{format:'png'},10000);
        writeFileSync(join(out,name+'.png'),Buffer.from(data.data,'base64'));
    };

    await cdp.send('Emulation.setFocusEmulationEnabled',{enabled:true});
    await viewport(1366,920);
    await media('no-preference');
    await waitFor('document.readyState==="complete"&&!!document.querySelector("#tb-menu")&&'
        +(native?'!!window.wails':'!document.documentElement.classList.contains("app-booting")'));
    if (await ev('!!document.querySelector("#onboarding-view:not(.hidden) [data-ob-skip]")')) {
        await click('#onboarding-view [data-ob-skip]');
    }
    if (await ev(q('#menubar')+'.classList.contains("hidden")')) await click('#tb-menu');
    await click('[data-menu="help"] .menu-label');
    const menu = '[...document.querySelectorAll(\'[data-menu="help"] .dropdown button, [data-menu="help"] .dropdown [role=menuitem]\')]'
        +'.find(el=>el.textContent.includes("组件交互评测"))';
    await waitFor('!!'+menu);
    await ev(menu+'.click()');
    await waitFor('!!'+q('.cadt-interior'));
    const quick = '[data-ci-quick="lightbox"]';
    if (!await ev('!!'+q(small))) await click(quick);
    await waitFor(q(small+' img')+'?.complete');
    assert(await ev('!!document.querySelector(".apppage-pane .cadt-interior")'));
    await ev('('+installProbe.toString()+')()');

    async function opening(selector) {
        await pointerClick(selector);
        await waitPhase('opening');
        const [a,m,b] = await sample();
        assert(a.source.trusted,a.source.opener + ': opening did not come from trusted pointer');
        assert(a.flightPainted && !a.realVisible && a.animation.length >= 2,
            'Expected moving clone and clip while real image is concealed: '+JSON.stringify(a));
        assert.equal(a.alt,a.source.alt, 'Lightbox did not preserve clicked image identity');
        if (a.flightAlt) assert.equal(a.flightAlt,a.source.alt,'Flight clone has wrong image');
        near(a.clip,a.source.bounds,'Opening start clip matches the clicked image');
        near(a.painted,a.source.bounds,'Opening start painted bounds match clipped thumbnail');
        between(a.painted,m.painted,b.painted,'Opening midpoint');
        near(b.painted,b.target,'Opening endpoint matches actual lightbox image');
        if (a.shade !== null && m.shade !== null) assert(m.shade > a.shade+.1,'Opening backdrop does not fade in');
        await thaw();
        await waitPhase('open');
        const end = await read();
        assert(end.open && end.realVisible && !end.flightPainted, 'Open did not atomically swap to the live image');
        near(end.target,b.painted,'Open swap has no positional jump');
        return {from:a.source.bounds, mid:m.painted, to:end.target, name:end.alt};
    }

    const mainTrip = await opening(small);
    assert(mainTrip.to.width >= mainTrip.from.width*1.15 && mainTrip.to.height >= mainTrip.from.height*1.15,
        'Main image should substantially grow, not shrink: '+JSON.stringify(mainTrip));
    block('main image: true source clip, 140ms growth, exact open swap',mainTrip);
    await key('Escape','Escape',27);
    await waitPhase('closing');
    const [a,m,b] = await sample();
    assert(!a.realVisible && a.flightPainted,'Real image and moving clone must not overlap while closing');
    near(a.painted,mainTrip.to,'Closing starts on the zoom fit image');
    near(b.painted,mainTrip.from,'Closing lands at the clicked image');
    between(a.painted,m.painted,b.painted,'Closing midpoint');
    if (a.shade !== null && m.shade !== null) assert(m.shade < a.shade-.1,'Closing backdrop does not fade out');
    await thaw();
    await closeClear(small);
    block('Escape reverse geometry and focus restore');

    await viewport(1040,780,1.5);
    const miniTrip = await opening(mini);
    assert.notEqual(miniTrip.name,mainTrip.name);
    assert(miniTrip.from.width < 90, 'Mini opened with large main image source');
    const shadeHit = await ev('document.elementFromPoint(8,8)?.closest(".coast-dialog")!==null');
    assert(shadeHit,'Expected backdrop, not the production application, at 8,8');
    await pointer(8,8);
    await waitPhase('closing');
    const [, , miniEnd] = await sample();
    near(miniEnd.painted,miniTrip.from,'Reverse flight lands on the clicked mini');
    await thaw();
    await closeClear(mini);
    block('mini at DPR 1.5: correct source, backdrop click, return to mini',miniTrip);

    if (out) {
        await pointerClick(small);
        await waitPhase('opening');
        await ev('__coastProbe.sample(0)'); await snap('01-0ms');
        await ev('__coastProbe.sample(140)'); await snap('02-140ms');
        await thaw();
        await waitPhase('open'); await snap('03-live-image');
        await pointer(8,8); await thaw(); await closeClear(small);
    }

    await focus(small);
    await key('Enter','Enter',13);
    await waitPhase('opening');
    const interrupted = await ev('__coastProbe.sample(75)');
    await key('Escape','Escape',27);
    if (await ev(isOpen)) {
        const reversed = await sample({all:false});
        near(reversed.painted,interrupted.painted,'Interrupting open via Escape preserves current frame');
    }
    await key('Escape','Escape',27);
    // This specifically exercises a close request from an in-flight opening. Allow implementations
    // to settle synchronously or reverse from the current pose before closing.
    if (await ev(isOpen)) await thaw();
    await closeClear(small);
    await key('Enter','Enter',13);
    await waitPhase('opening');
    await thaw();
    await waitPhase('open');
    assert((await read()).alt===miniTrip.name,'Main image did not reflect the selected mini');
    await key('ArrowRight','ArrowRight',39);
    assert((await read()).alt!==miniTrip.name,'ArrowRight did not move to another selected image');
    await key('Escape','Escape',27);
    if (await ev(isOpen)) await thaw();
    await closeClear(small);
    block('trusted keyboard, rapid Escape during opening then reopen, selected image and focus');

    await opening(mini);
    await focus('.coast-quit');
    await key('Tab','Tab',9);
    await checkFocus('.coast-frame');
    await pressKey('Tab',{code:'Tab',virtualKeyCode:9,modifiers:8});
    await checkFocus('.coast-quit');
    await key('ArrowRight','ArrowRight',39);
    const selectedMini = '.proof[aria-current="true"]';
    const selected = await bounds(selectedMini+' img');
    assert.notEqual(await ev(q(selectedMini)+'==='+q(mini)),true,'Expected another mini to be selected');
    await key('Escape','Escape',27);
    await waitPhase('closing');
    const [,,changedEnd] = await sample();
    near(changedEnd.painted,selected,'Changed slide returns to its own mini');
    await thaw();
    await closeClear(mini);
    block('Tab stays in modal; changed slide targets its own mini but restores original focus');

    await pointerClick(small);
    await waitPhase('opening');
    await ev('__coastProbe.sample(110)');
    await viewport(980,580);
    await waitPhase('open');
    const resized = await read();
    assert(resized.realVisible && !resized.flightPainted,'Viewport interruption left a stale overlay clone');
    assert(resized.view[0]===980 && resized.view[1]===580,'Resize did not reach the app viewport');
    await key('Escape','Escape',27);
    if (await ev(isOpen)) await thaw();
    await closeClear(small);
    block('resize during flight settles to current viewport',resized.target);

    await pointerClick(small);
    await waitPhase('opening');
    await ev('__coastProbe.sample(90)');
    await ev('document.dispatchEvent(new Event("scroll"));');
    assert.equal((await read()).phase,'opening','A late scroll notification without geometry changes should not cancel flight');
    const scroll = await ev('(()=>{const n=document.querySelector(".cadt-interior").closest(".apppage-scroll");'
        +'const prior=n?.scrollTop||0,max=(n?.scrollHeight||0)-(n?.clientHeight||0);if(n)n.scrollTop=prior<max-1?max:0;'
        +'const real=!!n&&n.scrollTop!==prior;return {prior,after:n?.scrollTop||0,real}})()');
    assert(scroll.real,'Compact specimen must allow real pane scroll');
    await waitPhase('open');
    assert((await read()).realVisible && !(await read()).flightPainted,'Scroll interruption left a stale clone');
    await key('Escape','Escape',27);
    if (await ev(isOpen)) await thaw();
    await closeClear(small);
    block('late scroll notification preserves flight; actual pane movement settles without zoom clone',scroll);

    // Do not thaw. The guarded fallback must settle when the compositor clock never advances.
    await pointerClick(small);
    await waitPhase('opening');
    await waitPhase('open');
    const stalled=await read();
    assert(stalled.realVisible && !stalled.flightPainted && stalled.animation.length===0,
        'Paused compositor should settle and clean up via the deadline');
    await key('Escape','Escape',27);
    await closeClear(small);
    block('paused compositor: open and close deadlines clear every transient layer');

    if (!native) {
        const noOrigin = await opening(small);
        await ev(q(small)+'.style.visibility="hidden"');
        await key('Escape','Escape',27);
        await waitPhase('closing');
        const [start,middle,end] = await sample();
        near(start.painted,noOrigin.to,'No-source close starts on the live image');
        near(middle.painted,start.painted,'No-source fade stays on the centered image');
        near(end.painted,start.painted,'No-source fade does not translate to an unrelated thumbnail');
        assert(middle.flightOpacity < start.flightOpacity, 'No-source image itself did not fade');
        await thaw();
        await closeClear('.proof:first-child');
        await ev(q(small)+'.style.removeProperty("visibility")');
        block('missing return source fades in place and focuses a connected thumbnail');
    }

    // The hidden WebView2 test compositor does not deliver the OS media preference change
    // consistently; drive the application's real reduced-motion switch on that platform.
    if (native) await click('.ci-motion input');
    else {
        await media('reduce');
        await waitFor('matchMedia("(prefers-reduced-motion: reduce)").matches');
    }
    await waitFor(q('.cadt-interior')+'.dataset.reduced==="true"');
    await focus(small);
    await key('Enter','Enter',13);
    const reduced = await read();
    assert(reduced.open && reduced.phase==='open' && reduced.realVisible && !reduced.flightPainted
        && !reduced.animation.length,'Reduced motion must open directly without geometry animation');
    await key('Escape','Escape',27);
    await closeClear(small);
    block((native?'In-app motion switch':'System prefers-reduced-motion')+' uses direct open/close and restores focus');

    assert.deepEqual(await ev('__coastProbe.errors'),[]);
    console.warn('All '+count+' lightbox checks passed in '+(native?'isolated hidden Wails':'isolated Chrome/Chromium')
        +': '+await ev('navigator.userAgent')+(out?'\nScreenshots: '+out:''));
}
try {
    await run();
} catch (error) {
    if (page) console.error('Lightbox diagnostic:', await page.evaluate('window.__coastProbe?.read()')
        .catch(e => e.message));
    throw error;
} finally {
    page?.close();
    browser?.offSignal();
    await browser?.stop();
    await dev?.stop();
    profile?.cleanup();
    if (fixture?.child.exitCode === null) fixture.child.kill();
}
