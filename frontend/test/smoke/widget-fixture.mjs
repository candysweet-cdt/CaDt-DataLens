// Local, synthetic fixture. No real profile, model, external network or user workspace writes.
// Build with widget-browser.mjs. The same page can be served to hidden Wails windows by a test-only host.
import {createModelScene, acquireModelLease} from '../../src/core/render/model-scene.ts';
import {ensureThree} from '../../src/core/render/three-loader.ts';
import {parseModelText} from '../../src/core/render/model-parse.ts';
import {loadWailsRuntime} from '../../src/core/wails-runtime.ts';
import {createMarkdownRenderer} from '../../src/core/render/markdown.ts';
import {createAIToolCards} from '../../src/ai/tools/ai-tool-cards.ts';
import {createEditorModelView} from '../../src/editor/views/editor-model-view.ts';
import {parkWidgetsForRerender} from '../../src/core/render/widget.ts';
import '../../src/styles/ai.css';
import '../../src/styles/app.css';

const wait = ms => new Promise(r => setTimeout(r, ms));
const assert = (cond, reason) => { if (!cond) throw new Error(reason); };
const query = s => document.querySelector(s);
async function until(predicate, label) {
    for (const start = Date.now(); Date.now() - start < 8000;) {
        if (predicate()) return;
        await wait(35);
    }
    throw new Error(label + ': ' + document.body.innerText.slice(0, 360));
}
const chart = {xAxis:{type:'category',data:['A','B','C','D']},yAxis:{type:'value'},series:[
    {name:'First',type:'line',data:[1,2,3,4]},{name:'Second',type:'bar',data:[5,6,7,8]}]};
const allocation = {version:1,kind:'allocation',unit:'GiB',capacity:24,allocated:{value:8,step:.5}};
const model = 'v -10 -1 0\nv 10 -1 0\nv 10 1 0\nv -10 1 0\nf 1 2 3 4';
const fence = (info, data) => '~~~' + info + '\n' + (typeof data === 'string' ? data : JSON.stringify(data)) + '\n~~~\n\n';
const gpu = new Set();
const getContext = HTMLCanvasElement.prototype.getContext;
const params = new URLSearchParams(location.search);
let peak = 0, created = 0, device = '';
function active() {
    for (const gl of gpu) if (gl.isContextLost()) gpu.delete(gl);
    return gpu.size;
}
HTMLCanvasElement.prototype.getContext = function(kind, ...args) {
    const webgl = kind === 'webgl2' || kind === 'webgl';
    if (webgl && params.has('cold')) return null;
    const gl = getContext.call(this, kind, ...args);
    if (webgl && gl && !gpu.has(gl)) {
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        if (ext) device = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
        gpu.add(gl); created++; peak = Math.max(peak, active());
    }
    return gl;
};
const session = {id:'fixture-session'};
const message = {role:'assistant', content:''};
const writes = [], notices = [], images = [];
let workspace = 'fixture:/root', beforeWrite = () => {};
const {renderMarkdownHtml} = createMarkdownRenderer();
const renderMarkdown = s => renderMarkdownHtml(s, {aiWidgets:true});
const settings = {aiShowThinking:false};
const tools = createAIToolCards({
    currentSession: () => session, getScopeRoot: () => workspace, scopeRootOf: () => workspace,
    settings, copyText: () => {}, appendActions: () => {}, resolveAIImages: () => {},
    flash: text => notices.push(text), openWidgetFullscreen: svg => images.push(svg), openModelPreview: () => {},
    backend:{AIEnsureDir: async () => beforeWrite(), SaveFileChecked: async (path, text) => writes.push({path,text})},
    ui:{renderMarkdown},
});
const wrap = document.createElement('section');
wrap.className = 'ai-msg assistant';
wrap.dataset.aiIdx = '0';
wrap.innerHTML = '<div class="ai-bubble"><div class="ai-md"></div></div>';
document.body.append(wrap);
function render(content, stream = false) {
    message.content = content;
    tools.updateAssistantElement(wrap, message, stream, {session});
}
function slide(el, n) {
    el.value = String(n);
    el.dispatchEvent(new Event('input', {bubbles:true}));
}
async function checkAllocation() {
    const full = fence('allocation', allocation);
    const tail = '\n' + 'tail'.repeat(24);
    render(full.slice(0,-5), true);
    assert(!query('input'), 'unclosed streaming fence mounted');
    render(full.slice(0,-5));
    assert(!query('input') && query('.ai-widget-src:not([hidden])'), 'unclosed final fence hidden');
    render(full + tail, true);
    const slider = query('input');
    assert(slider && slider.value === '16', 'allocation initial');
    slide(slider, 24);
    query('.ai-widget-save-btn').click();
    query('.ai-widget-fullscreen-btn').click();
    query('.ai-widget-decl-btn').click();
    await wait(5);
    assert(writes[0]?.path.endsWith('.svg') && writes[0].text.includes('剩余 12 GiB') && writes[0].text === images[0], 'current SVG');
    assert(writes[1]?.path.endsWith('.json') && JSON.parse(writes[1].text).allocated.value === 8, 'source export');
    const offline = new Image();
    offline.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(images[0]);
    await offline.decode();
    assert(offline.naturalWidth === 680, 'offline SVG');
    render(full + tail + 'more', true);
    render(full + tail + 'more');
    assert(query('input') === slider && slider.value === '24', 'park/restore lost value');
    await wait(75);
    wrap.innerHTML = '<div class="ai-bubble"><div class="ai-md"></div></div>';
    render(full + tail + 'more');
    assert(query('input').value === '24', 'virtualized answer lost state');
    render(full.replace('"value":8', '"value":9') + tail + 'more');
    assert(query('input').value === '18', 'same-length source edit missed');
    render(full + full);
    slide(query('input'), 30);
    assert(document.querySelectorAll('input')[1].value === '16', 'duplicate cards shared state');
    render(full);
    assert(query('input').value === '16', 'ambiguous deletion');
    slide(query('input'), 23);
    query('.ai-widget-control').click();
    assert(query('input').value === '16', 'reset failed');
    beforeWrite = () => { workspace = 'fixture:/another'; };
    query('.ai-widget-save-btn').click();
    await wait(5);
    assert(writes.length === 2, 'workspace change leaked a write');
    beforeWrite = () => {}; workspace = '';
    render(full + '\nnone');
    assert(query('.ai-widget-save-btn').disabled, 'no workspace save');
    workspace = 'fixture:/root';
    const other = document.createElement('article');
    other.innerHTML = renderMarkdown(full);
    tools.enhanceAnswerBody(other, {});
    document.body.append(other);
    assert(!other.querySelector('input') && other.innerText.includes('已分配'), 'secondary surface became interactive');
    other.remove();
    settings.aiWidgetAllocation = false;
    render(full);
    assert(!query('input') && query('.ai-widget-allocation'), 'independent mode switch');
    settings.aiWidgetAllocation = true;
    render(full);
    assert(!!query('input'), 're-enable');
    render(fence('allocation no-widget', allocation));
    assert(!query('.ai-widget'), 'no-widget not honored');
}
async function checkChart() {
    render(fence('echarts interactive', {...chart, tooltip:{}}));
    await until(() => query('[data-widget-status="fallback"]'), 'chart whitelist');
    assert(!query('.ai-widget-live canvas') && !query('.ai-widget-live img'), 'unsafe fallthrough');
    const valid = fence('chart interactive', chart);
    render(valid);
    await until(() => query('.ai-widget-chart canvas'), 'chart mount');
    const instance = window.echarts.getInstanceByDom(query('.ai-widget-chart > div'));
    instance.dispatchAction({type:'legendToggleSelect',name:'First'});
    instance.dispatchAction({type:'dataZoom', startValue:1, endValue:2});
    document.documentElement.dataset.theme = 'dark';
    await wait(100);
    assert(instance.getOption().legend[0].selected.First === false, 'lost legend');
    assert(instance.getOption().dataZoom[0].startValue === 1, 'lost zoom');
    wrap.style.display = 'none';
    await until(() => instance.isDisposed(), 'offscreen chart release');
    wrap.style.display = '';
    await until(() => query('.ai-widget-chart canvas'), 'visible chart restore');
    const back = window.echarts.getInstanceByDom(query('.ai-widget-chart > div'));
    assert(back.getOption().legend[0].selected.First === false && back.getOption().dataZoom[0].startValue === 1, 'offscreen legend / zoom');
    query('.ai-widget-fullscreen-btn').click();
    query('.ai-widget-save-btn').click();
    await wait(25);
    const snap = images.at(-1);
    for (const image of [snap,writes.at(-1).text]) {
        const labels = [...new DOMParser().parseFromString(image,'image/svg+xml').querySelectorAll('text')].map(el => el.textContent);
        assert(labels.includes('B') && labels.includes('C') && !labels.includes('A') && !labels.includes('D'), 'zoomed export ' + labels.join(' '));
    }
    render(valid.repeat(3));
    await wait(150);
    assert(document.querySelectorAll('.ai-widget-chart canvas').length <= 2, 'live chart cap');
    render('plain text');
    await wait(50);
    assert(back.isDisposed(), 'old chart leaked');
    // Ordinary streaming preview: failure either side of final must consume one and only one retry.
    const original = window.echarts.init;
    try {
        for (const early of [true,false]) {
            const text = fence('echarts',{xAxis:{type:'category', data:['value']}, yAxis:{type:'value'}, series:[{type:'bar',data:[early ? 99 : 98]}]});
            let tries = 0;
            window.echarts.init = (...args) => {
                if (++tries === 1) throw new Error('synthetic transient failure');
                return original(...args);
            };
            render(text, true);
            if (early) await until(() => query('[data-widget-status="retry-on-final"]'), 'retry status');
            render(text);
            await until(() => query('[data-widget-status="ready"]'), 'final preview');
            assert(tries === 2, 'incorrect final retries ' + tries);
        }
    } finally { window.echarts.init = original; }
}
async function checkModel() {
    const full = fence('model interactive', model);
    render(full);
    if (params.has('cold')) {
        await until(() => document.body.innerText.includes('封面不可用'), 'cold WebGL');
        assert(!query('canvas') && query('.ai-widget-save-btn').disabled && document.body.innerText.includes('2 个三角面'), 'no WebGL fallback');
        return;
    }
    await until(() => query('.ai-widget-model-stage img'), 'model cover');
    assert(active() === 0, 'cover not released');
    const cover = query('.ai-widget-model-stage img');
    await cover.decode();
    const surface = document.createElement('canvas');
    surface.width = 640; surface.height = 1080;
    const dc = surface.getContext('2d');
    dc.drawImage(cover,0,0);
    const pixels = dc.getImageData(0,0,640,1080).data;
    let min = 640, max = 0;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) {
        const x = (i >> 2) % 640;
        min = Math.min(min,x); max = Math.max(max,x);
    }
    assert(max - min > 100 && min > 0 && max < 639, 'vertical cover clipped');
    query('.ai-widget-model-controls button').click();
    await until(() => query('canvas'), 'live 3D');
    const canvas = query('canvas');
    slide(query('input'),35);
    canvas.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight', bubbles:true}));
    assert(query('input').value === '40', '3D keyboard');
    const pointer = (type,x) => canvas.dispatchEvent(new PointerEvent(type,{isPrimary:true,pointerId:1,clientX:x}));
    pointer('pointerdown',20); pointer('pointermove',40); pointer('pointercancel',40); pointer('pointermove',80);
    assert(query('input').value === '52','3D drag cancel');
    const wheel = new WheelEvent('wheel',{cancelable:true,bubbles:true});
    canvas.dispatchEvent(wheel);
    assert(!wheel.defaultPrevented, 'card stole wheel');
    query('.ai-widget-fullscreen-btn').click();
    assert(images.at(-1).includes('data:image/png;base64,'),'current model snapshot ' + notices.at(-1));
    canvas.dispatchEvent(new KeyboardEvent('keydown',{key:'Home'}));
    assert(query('input').value === '0','model reset');
    wrap.style.width = '340px';
    await wait(80);
    assert(canvas.width * canvas.height <= 2000000,'pixel cap');
    const extension = canvas.getContext('webgl2').getExtension('WEBGL_lose_context');
    extension.loseContext();
    await until(() => !query('canvas'), 'context loss');
    wrap.style.width = '';
    render(full.repeat(5));
    await until(() => document.querySelectorAll('.ai-widget-model-controls button').length === 10, 'five controls');
    for (const button of document.querySelectorAll('.ai-widget-model-controls:nth-child(2) button')) {
        button.scrollIntoView({block:'center'});
        await wait(80);
        button.click();
        await until(() => button.textContent === '退出旋转', 'card transfer');
        assert(active() === 1, 'parallel contexts');
    }
    const preview = createEditorModelView({updateStatus:()=>{}});
    const doc = {modelText:model};
    preview.createModelPreviewDoc(doc,document.body);
    preview.pauseModelInDoc(doc);
    await wait(45);
    assert(!doc.modelRenderer, 'hidden preview revived');
    preview.resumeModelInDoc(doc);
    await until(() => doc.modelRenderer,'editor takes lease');
    assert(active() === 1 && !wrap.querySelector('canvas'), 'editor preemption');
    preview.releaseModel(doc);
    parkWidgetsForRerender(wrap);
    await wait(100);
    assert(active() === 0 && peak === 1, 'leaked WebGL lease');
}
// A genuinely hidden Wails window must not activate cards. Measure the actual GPU
// separately with the production scene/lease kernel, without faking document.hidden.
async function checkHiddenNative() {
    await checkAllocation();
    render(fence('chart interactive',chart) + fence('model interactive',model));
    await until(() => query('.ai-widget-chart img') && query('.ai-widget-model-stage'), 'native static views');
    assert(created === 0 && !query('.ai-widget-live canvas'), 'background UI mounted a context');
    const THREE = await ensureThree();
    let previous = null;
    for (let i=0; i<6; i++) {
        let scene;
        const lease = acquireModelLease(i === 5 ? 'editor' : 'card', () => scene.dispose());
        assert(lease?.valid() && !previous?.valid(), 'lease handoff failed');
        scene = createModelScene(THREE,parseModelText(model), () => lease.release());
        const png = scene.capture(640,1080,{yaw:i/5,pitch:0,zoom:1},devicePixelRatio);
        assert(png.startsWith('data:image/png;base64,') && scene.canvas.width * scene.canvas.height <= 2000000,'native frame');
        previous = lease;
        if (i === 5) {
            scene.canvas.getContext('webgl2').getExtension('WEBGL_lose_context').loseContext();
            await until(() => !lease.valid(),'native loss did not release');
        }
    }
    assert(peak === 1 && active() === 0, 'native peak or final GPU count');
    render('end');
}
async function run() {
    if (document.body.dataset.native && document.hidden) await checkHiddenNative();
    else {
        if (!params.has('cold')) { await checkAllocation(); await checkChart(); }
        await checkModel();
    }
    let roundTrips = 0;
    if (api) {
        const rt = await api;
        for (const write of writes) {
            assert(await rt.Call.ByName('main.App.RoundTrip',write.path,write.text), 'native file round trip');
            roundTrips++;
        }
        assert(roundTrips >= 2, 'expected source and snapshot writes');
    }
    return {roundTrips,hidden:document.hidden,peak, created, active:active(), device, dpr:devicePixelRatio, ua:navigator.userAgent};
}
const api = document.body.dataset.native ? loadWailsRuntime() : null;
run().then(result => { window.fixture = {ok:true,...result}; }, e => {
    window.fixture = {ok:false,hidden:document.hidden,error:String(e.stack || e), body:document.body.innerText.slice(0,320), notices};
}).finally(() => {
    if (api) void api.then(rt => rt.Call.ByName('main.App.FixtureDone', JSON.stringify(window.fixture)));
});
