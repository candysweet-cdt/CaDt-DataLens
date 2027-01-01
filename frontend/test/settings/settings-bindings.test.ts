// settings-bindings.test.ts：41 处设置控件绑定的行为契约。
//
// 为什么需要它：这批监听原先散在 main.ts 两段（2687 与 3001），中间夹着别的工厂，
// 搬动时最容易犯的错是「漏搬一处」——控件点了没反应，且没有任何报错。
// 这里用假 els 记录监听，重点断言三件事：
//   1. 绑定数量不缩水（漏搬会直接少一条）；
//   2. 控件值写回了正确的 settings 字段（写错字段名不会报错，只会静默无效）；
//   3. 非 applySettings 的副作用（预览重绘、文件树刷新、后端落盘）仍在。
import test from 'node:test';
import assert from 'node:assert/strict';
import {bindSettingsControls} from '../../src/settings/runtime/settings-bindings.ts';
import {inBrowser} from '../_helpers/ui-browser.ts';

test('输入框：设置树按组发现所有控件，修改逐项应用，跨窗口同步时不回写',t=>inBrowser(t,[
    './src/settings/panes/composer-preferences.ts','./src/core/ai-settings/composer-display.ts',
    './src/settings/runtime/settings-tree.ts','./src/settings/runtime/settings-sync.ts',
], async (api,check)=>{
    const host=document.querySelector('.settings-pane');
    const settings:Record<string,unknown>={};
    let applies=0;
    const refresh=api.mountComposerPreferences(host,()=>settings,()=>{applies++;refresh();});
    const rows=()=>api.buildSettingsTree().panes[0].rows;
    const [master,...controls]=rows();
    check(master.id==='ai-opt-rich-composer' && master.control.checked,'总开关');
    check(controls.length===api.COMPOSER_ENTITY_SPECS.length+1,'一项一个控件，另有对象组开关');
    const objects=controls.find(r=>r.id==='ai-opt-composer-objects').control;
    objects.click();
    check(!settings.aiComposerObjects && controls.filter(r=>r.group==='应用对象引用' && r.control!==objects && r.control.disabled).length===7,'对象开关只禁用同组七项');
    objects.click();applies=0;
    for(const {kind,key,group,label} of api.COMPOSER_ENTITY_SPECS) {
        const row=controls.find(r=>r.title===label);
        check(row?.group===group && row.settable,label+' 可在对应分组定位');
        if(kind==='image') {
            check(row.id==='ai-opt-composer-image' && row.options.length===3,'三档图片');
            row.control.value='chip';row.control.dispatchEvent(new Event('change'));
            check(settings[key]==='chip','图片回写');
        } else {
            check(row.kind==='switch' && row.control.checked===(kind!=='plugin'),label+' 缺省状态');
            row.control.click();
            check(settings[key]===(kind==='plugin'),label+' 单项回写');
        }
    }
    check(applies===controls.length-1,'每次应用一次');
    const sync=api.createRemoteSettingsSync(()=>settings,refresh);
    const remote=api.normalizeComposerDisplay({aiRichComposer:false,aiComposerImageMode:'tray'});
    sync.applyRemoteSettings(remote);
    check(!master.control.checked && rows().slice(1).every(r=>!r.settable && r.control.disabled),'总开关禁用所有分组');
    check(applies===controls.length-1,'跨窗无回声');
    master.control.click();
    for(const {kind,key,label} of api.COMPOSER_ENTITY_SPECS) {
        const row=controls.find(r=>r.title===label);
        check(!row.control.disabled && (kind==='image'?row.control.value:row.control.checked)===remote[key],label+' 保留远端值');
    }
},'','<div class="snav-item" data-pane="ai-composer">输入框</div><div class="settings-pane" data-pane="ai-composer"></div>',{strict:true}));

function fakeEl(init = {}) {
    return {
        checked: false,
        value: '',
        _l: {},
        addEventListener(type, fn) { this._l[type] = fn; },
        async fire(type) { if (this._l[type]) await this._l[type](); },
    };
}

function makeHarness(overrides = {}) {
    // 桩：els 是按需生成假控件的动态字典，settings 是监听回调写回的内存对象。
    // 两者若按字面量推断成 {} ，所有 els.xxx / settings.xxx 读写都会报 TS2339；
    // 这里声明成 any，字段是否真的写对了由下面的断言守。
    const els: any = new Proxy({}, {get(t, k) { if (!t[k]) t[k] = fakeEl(); return t[k]; }});
    const settings: any = {};
    const calls = [];
    const deps = {
        els,
        getSettings: () => settings,
        applySettings: () => calls.push('apply'),
        renderMarkdownPreview: (f) => calls.push(['renderMd', f]),
        mdSyncScrollFromAce: (f) => calls.push(['mdSync', f]),
        updateStatus: () => calls.push('updateStatus'),
        showBanner: (f, e) => calls.push(['showBanner', f, e]),
        hideBanner: () => calls.push('hideBanner'),
        humanizeCounts: () => calls.push('humanizeCounts'),
        renderTabs: () => calls.push('renderTabs'),
        flash: (m, e) => calls.push(['flash', m, e]),
        syncDevConsoleVisibility: () => calls.push('syncDevConsole'),
        logFrontend: (lv, m) => calls.push(['log', lv, m]),
        setDeveloperMode: (v) => calls.push(['devMode', v]),
        backend: {SetDeveloperMode: async (v) => calls.push(['backendDev', v]), OpenLogDir: async () => calls.push('openLogDir')},
        getExplorer: () => ({setShowCadDir: (v) => calls.push(['cadDir', v]), refresh: () => calls.push('refresh')}),
        getFile: () => null,
        getCurrentMode: () => 'tree',
        ...overrides,
    };
    return {deps, els, settings, calls};
}

test('绑定数量：41 处控件监听全部注册（漏搬会直接少一条）', () => {
    const {deps, els} = makeHarness();
    bindSettingsControls(deps);
    let total = 0;
    for (const k of Object.keys(els)) total += Object.keys(els[k]._l).length;
    assert.ok(total >= 41, '只注册了 ' + total + ' 条监听（期望 41）：搬动时漏了');
});

test('布尔开关：写回 settings 并触发 applySettings', async () => {
    const {deps, els, settings, calls} = makeHarness();
    bindSettingsControls(deps);

    els.autoSave.checked = true;
    await els.autoSave.fire('change');
    assert.equal(settings.autoSave, true);
    assert.deepEqual(calls, ['apply']);

    els.treeGuides.checked = true;
    await els.treeGuides.fire('change');
    assert.equal(settings.treeGuides, true);
});

test('数值输入：转成 number 后写入（字符串直接进 settings 会让计算静默出错）', async () => {
    const {deps, els, settings} = makeHarness();
    bindSettingsControls(deps);

    els.font.value = '17';
    await els.font.fire('input');
    assert.equal(settings.editorFont, 17);
    assert.equal(typeof settings.editorFont, 'number');

    els.treeRefresh.value = '10';
    await els.treeRefresh.fire('change');
    assert.equal(settings.treeRefreshInterval, 10);
});

test('文件树显隐：不只写 settings，还要让当前文件树立即切换并刷新', async () => {
    const {deps, els, settings, calls} = makeHarness();
    bindSettingsControls(deps);

    els.showCadDir.checked = false;
    await els.showCadDir.fire('change');
    assert.equal(settings.showCadDir, false);
    assert.ok(calls.some((c) => Array.isArray(c) && c[0] === 'cadDir' && c[1] === false), '没把新值推给 explorer');
    assert.ok(calls.includes('refresh'), '没触发文件树重绘');
});

test('Markdown 行号：预览模式下重绘预览，其它模式不重绘', async () => {
    const file = {id: 1};
    const {deps, els, settings, calls} = makeHarness({
        getFile: () => file,
        getCurrentMode: () => 'preview',
    });
    bindSettingsControls(deps);

    els.mdLineNumbers.checked = true;
    await els.mdLineNumbers.fire('change');
    assert.equal(settings.mdLineNumbers, true);
    assert.ok(calls.some((c) => Array.isArray(c) && c[0] === 'renderMd'), '预览模式下必须重绘');

    const plain = makeHarness({getFile: () => file, getCurrentMode: () => 'tree'});
    bindSettingsControls(plain.deps);
    plain.els.mdLineNumbers.checked = false;
    await plain.els.mdLineNumbers.fire('change');
    assert.ok(!plain.calls.some((c) => Array.isArray(c) && c[0] === 'renderMd'), '非预览模式不该重绘');
});

test('开发者模式：写回内存值、同步控制台可见性，并落盘到后端', async () => {
    const {deps, els, calls} = makeHarness();
    bindSettingsControls(deps);

    els.developerMode.checked = true;
    await els.developerMode.fire('change');
    assert.ok(calls.includes('syncDevConsole'));
    assert.ok(calls.some((c) => Array.isArray(c) && c[0] === 'devMode' && c[1] === true));
    assert.ok(calls.some((c) => Array.isArray(c) && c[0] === 'backendDev' && c[1] === true));
});

test('打开日志目录：失败走 flash 而不是静默吞掉', async () => {
    const {deps, els, calls} = makeHarness({
        backend: {OpenLogDir: async () => { throw new Error('boom'); }},
    });
    bindSettingsControls(deps);
    await els.openLogs.fire('click');
    assert.ok(calls.some((c) => Array.isArray(c) && c[0] === 'flash'), '失败必须提示用户');
});

test('关闭行为：非法下拉值回落 exit，托盘档给一次提示', async () => {
    const {deps, els, settings, calls} = makeHarness();
    bindSettingsControls(deps);

    els.closeAction.value = 'tray';
    await els.closeAction.fire('change');
    assert.equal(settings.closeAction, 'tray');
    assert.ok(calls.some((c) => Array.isArray(c) && c[0] === 'flash'));

    els.closeAction.value = 'bogus';
    await els.closeAction.fire('change');
    assert.equal(settings.closeAction, 'exit');
});

import {AUTO_START_ROW_ID, bindAutoStart, loadAutoStartRow, settleAutoStartRow} from '../../src/settings/runtime/autostart-control.ts';
test('开机自启：只在明确勾选时写入；窗口再激活读取系统状态，写失败还原',async()=>{
 const row={hidden:true},label={textContent:''};
 let hidden=true,reads=0;
 const dialog={classList:{contains:()=>hidden}};
 let on=false,fail=false,blocked=false,writes=0,change:()=>Promise<void>=async()=>{},focus:()=>Promise<void>=async()=>{};
 const box={checked:false,disabled:true,addEventListener(_s:string,cb:()=>Promise<void>){change=cb;}};
 const doc={getElementById(id:string){return id==='dlg-settings'?dialog:id==='set-autostart'?row:label;},querySelector(){return box;},defaultView:{addEventListener(_s:string,cb:()=>Promise<void>){focus=cb;}}};
 const snapshot=()=>({supported:true,enabled:on,registered:on,blocked,path:on?'X:/test.exe':''});
 const alerts:string[]=[];
 bindAutoStart(doc as unknown as Document,{GetAutoStartState:async()=>{reads++;return snapshot();},SetAutoStart:async(v)=>{++writes;if(fail)throw Error('fixture denied');on=v;return snapshot();}},s=>{alerts.push(s);},()=>box as unknown as HTMLInputElement);
 await focus();assert.equal(reads,0);hidden=false;
 await focus();assert.equal(reads,1);assert.equal(writes,0);assert.equal(row.hidden,false);assert.equal(box.checked,false);assert.equal(box.disabled,false);
 box.checked=true;await change();await settleAutoStartRow(doc as unknown as Document);assert.equal(writes,1);assert.equal(box.checked,true);assert.match(label.textContent,/test\.exe/);
 blocked=true;await focus();assert.equal(writes,1);assert.match(label.textContent,/Windows/);
 fail=true;box.checked=false;await change();await settleAutoStartRow(doc as unknown as Document);assert.equal(box.checked,true);assert.equal(alerts.length,1);
});

test('开机自启：AI 读写前按需读一次系统状态，之后复用；写入后能等在途的保存落定',async()=>{
 const row={hidden:true},label={textContent:''};
 let hidden=true,reads=0,writes=0,fail=false,on=false;
 const dialog={classList:{contains:()=>hidden}};
 let change:()=>unknown=()=>{};
 const box={checked:false,disabled:true,addEventListener(_s:string,cb:()=>unknown){change=cb;}};
 const doc={getElementById(id:string){return id==='dlg-settings'?dialog:id==='set-autostart'?row:label;},querySelector(){return box;},defaultView:{addEventListener(){}}};
 const snapshot=()=>({supported:true,enabled:on,registered:on,blocked:false,path:on?'X:/test.exe':''});
 bindAutoStart(doc as unknown as Document,{GetAutoStartState:async()=>{reads++;return snapshot();},SetAutoStart:async(v)=>{writes++;await new Promise(r=>setTimeout(r,5));if(fail)throw Error('fixture denied');on=v;return snapshot();}},()=>{},()=>box as unknown as HTMLInputElement);
 assert.equal(AUTO_START_ROW_ID,'opt-auto-start');
 assert.equal(reads,0,'设置页没打开过、AI 也没碰这一行：不读系统状态');
 // 没绑定过这一行的文档 / 空文档：空操作，不抛
 await loadAutoStartRow(undefined);await loadAutoStartRow({} as Document);await settleAutoStartRow(undefined);
 assert.equal(reads,0);
 await loadAutoStartRow(doc as unknown as Document);
 assert.equal(reads,1,'AI 第一次定位到这一行才读');assert.equal(box.disabled,false);assert.equal(row.hidden,false);
 await loadAutoStartRow(doc as unknown as Document);
 assert.equal(reads,1,'读成功后复用，不重复读');
 // 系统启动项的写入有延迟：settleAutoStartRow 等它落定，调用方据此回读真实结果
 box.checked=true;change();assert.equal(writes,1);assert.equal(box.disabled,true,'保存在途时控件禁用');
 await settleAutoStartRow(doc as unknown as Document);
 assert.equal(box.disabled,false);assert.equal(box.checked,true);
 // 写失败：等落定后控件已回退到真实状态
 fail=true;box.checked=false;change();
 await settleAutoStartRow(doc as unknown as Document);
 assert.equal(box.checked,true);
});
