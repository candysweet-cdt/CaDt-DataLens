// Run from frontend: node test/smoke/ui-interaction-wails.mjs
// The only target is a private, hidden Wails preview with a new temporary WebView2 profile.
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import {attachPage} from './smoke-harness.mjs';
import {buildNativeInterior, launchNativeInterior} from '../../lab/interior/native-build.mjs';

const frontend = fileURLToPath(new URL('../../', import.meta.url));
const js = buildSync({
    stdin: {resolveDir: frontend, contents: `
        import * as ui from './src/core/ui/public.ts';
        import {BUILTIN_UI_THEMES} from './src/core/theme/theme-model.ts';
        import {exerciseInteractionThemeGallery} from './test/_helpers/ui-interaction-fixture.ts';
        let queue;
        let changes=[];
        export function setupReorder() {
            const host=document.createElement('section');
            host.id='shared-native-sort';
            host.style.cssText='position:fixed;left:120px;top:100px;width:360px;z-index:999999;background:var(--panel)';
            const items=['a','b','c','d'].map(id=>({id,label:id.toUpperCase()}));
            changes=[];
            queue=ui.createReorderList({label:'Native test queue',items,onChange:items=>changes.push(items.map(item=>item.id))});
            host.append(queue.element);document.body.append(host);
        }
        export const reorderState = () => ({order:queue.getItems().map(item=>item.id),changes});
        export const run = () => exerciseInteractionThemeGallery({...ui, BUILTIN_UI_THEMES}, (ok,label) => {
            if (!ok) throw new Error(label);
        });
    `, loader: 'ts'},
    bundle:true, write:false, platform:'browser', format:'iife', globalName:'__cadtSharedSmoke', target:'es2022',
}).outputFiles[0].text;
const fixture = await launchNativeInterior(buildNativeInterior({hidden:true}));
let page;
try {
    const cdpUrl = 'http://127.0.0.1:' + fixture.port + '/json/list';
    let target;
    for (let i=0; i<150 && !target; i++) {
        try {
            const response = await fetch(cdpUrl, {signal:AbortSignal.timeout(1000)});
            target = (await response.json()).find(row => row.type === 'page');
        } catch (error) {
            if (fixture.child.exitCode !== null) throw new Error('Private preview exited early', {cause:error});
        }
        if (!target) await new Promise(resolve => setTimeout(resolve, 220));
    }
    assert.ok(target, 'native WebView2 page available');
    page = await attachPage(target);
    await page.waitFor('document.readyState === "complete" && !!window.wails && !document.documentElement.classList.contains("app-booting")', {timeoutMs:30000});
    assert.match(await page.evaluate('navigator.userAgent'), /Edg\//);
    await page.evaluate(js + '\nvoid 0');
    assert.deepEqual(await page.evaluate('__cadtSharedSmoke.run()'), {components:40,themes:2});
    await page.cdp.send('Emulation.setFocusEmulationEnabled',{enabled:true});
    await page.cdp.send('Emulation.setDeviceMetricsOverride',{width:1100,height:740,mobile:false,deviceScaleFactor:1});
    await page.evaluate('__cadtSharedSmoke.setupReorder()');
    const {x,y,endY} = await page.evaluate(`(()=>{
        const rows=[...document.querySelectorAll('#shared-native-sort .ui-dx-grip')];
        const a=rows[0].getBoundingClientRect(), b=rows[3].getBoundingClientRect();
        return {x:a.x+a.width/2,y:a.y+a.height/2,endY:b.y+b.height/2};
    })()`);
    await page.cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',x,y,button:'left',buttons:1,clickCount:1});
    await page.waitFor("document.querySelector('#shared-native-sort .ui-dx-grip').getAttribute('aria-pressed') === 'true'");
    for(let i=1;i<=12;i++) {
        await page.cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x,y:y+(endY-y)*i/12,button:'left',buttons:1});
    }
    await page.cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x,y:endY,button:'left',buttons:0,clickCount:1});
    assert.deepEqual(await page.evaluate('__cadtSharedSmoke.reorderState()'), {order:['b','c','d','a'],changes:[['b','c','d','a']]});
    await page.evaluate("document.querySelector('#shared-native-sort .ui-dx-grip').focus()");
    await page.pressKey(' ',{code:'Space',virtualKeyCode:32});
    await page.pressKey('ArrowDown',{code:'ArrowDown',virtualKeyCode:40});
    await page.pressKey('Escape',{code:'Escape',virtualKeyCode:27});
    assert.deepEqual(await page.evaluate('__cadtSharedSmoke.reorderState()'), {order:['b','c','d','a'],changes:[['b','c','d','a']]});
    console.log('Native DataLens WebView2: 40 public controls in light/dark; pointer drag and keyboard cancel verified.');
} finally {
    page?.close();
    if (fixture.child.exitCode === null) fixture.child.kill();
}
