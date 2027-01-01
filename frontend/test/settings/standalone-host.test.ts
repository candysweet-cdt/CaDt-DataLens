import test from 'node:test';
import {afterSettingsOwnerOpen, presentSettingsDiagnostic, SETTINGS_DIAGNOSTIC_LANGUAGES, settingsOwnerRequest, settingsOwnerView} from '../../src/settings/runtime/settings-owner-destination.ts';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createSnapshotWriter, serializeSettingsSnapshot, rowTarget, startStandaloneSettings} from '../../src/settings/runtime/standalone-host.ts';
test('settings writes global values, retaining even recently changed editor-only preferences', () => {
    const prev=JSON.stringify({writingMode:true, sidebarWidth:330});
    const out=serializeSettingsSnapshot({theme:'day', writingMode:false, sidebarWidth:140, showSidebar:false},prev,true);
    assert.deepEqual(JSON.parse(out),{theme:'day',writingMode:true,sidebarWidth:330});
    assert.deepEqual(JSON.parse(serializeSettingsSnapshot({theme:'dark',showSidebar:false},out,false)),{theme:'dark',showSidebar:false});
});
test('an empty profile does not acquire editor layout defaults from the settings window', () => {
    assert.deepEqual(JSON.parse(serializeSettingsSnapshot({theme:'a',alwaysOnTop:true},null,true)),{theme:'a'});
    assert.throws(() => serializeSettingsSnapshot({},'[]',true));
    assert.equal(rowTarget(null),'');
});

test('独立窗初始焦点落在设置对话框容器，不落到导航按钮', async t => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
    t.after(() => {
        if (original) Object.defineProperty(globalThis, 'document', original);
        else Reflect.deleteProperty(globalThis, 'document');
    });
    const calls: string[] = [];
    const dlg = {
        tabIndex: 0,
        focus: () => calls.push('dlg-focus'),
        querySelector: (sel: string) => {
            if (sel === '.dialog-head') return null;
            if (sel === '.snav-item.active') throw new Error('初始焦点不应再查导航项');
            return null;
        },
    };
    Object.defineProperty(globalThis, 'document', {configurable: true, value: {
        body: {classList: {add() {}}},
        documentElement: {classList: {remove() {}}},
        querySelector: (sel: string) => sel === '#dlg-settings' ? dlg : null,
        querySelectorAll: () => [],
        getElementById: () => null,
    }});
    await startStandaloneSettings({
        onNavigate: () => {}, getRoute: async () => ({workspace: '', pane: 'general'}),
        workspace: () => {}, apply: () => {}, open: value => calls.push('open ' + value), locate: () => {},
        minimize() {}, maximize() {},
    });
    assert.equal(dlg.tabIndex, -1);
    assert.deepEqual(calls, ['open general', 'dlg-focus']);
});

test('独立窗只揭开最新请求的设置页，行定位不重复打开页面', async t => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
    t.after(() => {
        if (original) Object.defineProperty(globalThis, 'document', original);
        else Reflect.deleteProperty(globalThis, 'document');
    });
    const calls: string[] = [];
    const pane = {dataset: {pane: 'editor-tabs'}};
    const row = {closest: () => pane};
    Object.defineProperty(globalThis, 'document', {configurable: true, value: {
        body: {classList: {add: value => calls.push(value)}},
        documentElement: {classList: {remove: value => calls.push('remove ' + value)}},
        querySelector: () => null,
        querySelectorAll: () => [pane],
        getElementById: id => id === 'target' ? row : null,
    }});
    type Route = {workspace: string; pane: string; row?: string};
    const pending: Array<(route: Route) => void> = [];
    let navigate: () => void;
    const ready = startStandaloneSettings({
        onNavigate: fn => { navigate = fn; },
        getRoute: () => new Promise<Route>(resolve => pending.push(resolve)),
        workspace: value => calls.push(value),
        apply: () => calls.push('apply'),
        open: value => calls.push('open ' + value),
        locate: (value, element) => {
            assert.equal(element, row);
            calls.push('locate ' + value);
        },
        minimize() {}, maximize() {},
    });
    navigate();
    pending[0]({workspace: 'old', pane: 'general'});
    await ready;
    assert.deepEqual(calls, ['settings-window']);
    pending[1]({workspace: 'current', pane: 'editor-tabs', row: 'target'});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['settings-window', 'current', 'apply', 'locate editor-tabs', 'remove app-booting']);
    navigate();
    pending[2]({workspace: 'next', pane: 'missing', row: 'target'});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls.slice(5), ['next', 'open general', 'remove app-booting']);
});

test('独立设置窗的接线：AI 面板只启动设置域、不装编辑器全局快捷键、状态栏提示有可见出口', () => {
    const main = readFileSync(new URL('../../src/main.ts', import.meta.url), 'utf8');
    const panel = readFileSync(new URL('../../src/ai/ai-panel.ts', import.meta.url), 'utf8');
    assert.match(main, /settingsOnly: \(\) => settingsEntry,/, '组合根必须把设置窗身份交给 AI 启动器');
    assert.match(main, /if \(!settingsEntry\) \{\s*window\.addEventListener\('keydown', handleGlobalKeydown/,
        '编辑器全局快捷键的面板都挂在被隐藏的 #app 下，不能装进设置窗');
    assert.match(main, /toast: \(text: string, isError: boolean\) => messageCenter\.add\(/,
        'flash 只写状态栏，设置窗里必须给它一个可见出口');
    // bootSettings 只做设置域的事：会话列表 / 采纳会话 / 队列恢复 / 子代理 HUD 一个都不能有
    // （采纳会话会改写 active 会话配置并挂会话目录监听，隐藏后不再摘除）。
    const body = panel.slice(panel.indexOf('function bootSettings()'), panel.indexOf('// 群聊成员模型解析'));
    assert.match(body, /bindSettingsPane\(\)/);
    const boot = panel.slice(panel.indexOf('function boot()'), panel.indexOf('function bootSettings()'));
    const opened = boot.indexOf("bootState.scope = 'sessions'");
    assert.ok(opened > boot.indexOf('initSessionList('), '持有授权前必须实际装载本窗会话');
    assert.ok(body.includes("bootState.scope = 'settings'"));
    assert.ok(panel.includes("if (view === 'command-grants') return bootState.scope === 'sessions' ? {session: currentSession()} : null;"));
    const dialog = readFileSync(new URL('../../src/ai/settings/ai-settings-dialog.ts', import.meta.url), 'utf8');
    assert.ok(dialog.includes("permMod.bindSessionGrantClear(() => setSettingsStatus('已清除本会话命令授权', 'ok'))"));
    for (const forbidden of ['initSessionList', 'adoptWorkspaceSession', 'whenSessionsReady', 'restorePersistedQueue', 'initHud', "bootState.scope = 'sessions'"]) {
        assert.ok(!body.includes(forbidden), 'bootSettings 不得调用 ' + forbidden);
    }
});

test('设置窗把状态栏提示镜像到可见出口：清空不提示，错误样式跟着走', async t => {
    const saved = {
        document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
        MutationObserver: Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver'),
    };
    t.after(() => {
        for (const [name, desc] of Object.entries(saved)) {
            if (desc) Object.defineProperty(globalThis, name, desc);
            else Reflect.deleteProperty(globalThis, name);
        }
    });
    let changed: (() => void) | undefined;
    class FakeObserver { constructor(fn: () => void) { changed = fn; } observe() {} }
    Object.defineProperty(globalThis, 'MutationObserver', {configurable: true, writable: true, value: FakeObserver});
    let isError = false;
    const status = {textContent: '', classList: {contains: () => isError}};
    Object.defineProperty(globalThis, 'document', {configurable: true, value: {
        body: {classList: {add() {}}},
        documentElement: {classList: {remove() {}}},
        querySelector: () => null, querySelectorAll: () => [],
        getElementById: (id: string) => id === 'st-message' ? status : null,
    }});
    const toasts: Array<[string, boolean]> = [];
    await startStandaloneSettings({
        toast: (text, error) => toasts.push([text, error]),
        onNavigate: () => {}, getRoute: async () => ({workspace: '', pane: 'general'}),
        workspace: () => {}, apply: () => {}, open: () => {}, locate: () => {},
        minimize() {}, maximize() {},
    });
    isError = true; status.textContent = '保存失败：磁盘只读'; changed!();
    status.textContent = ''; changed!();
    isError = false; status.textContent = '已复制'; changed!();
    assert.deepEqual(toasts, [['保存失败：磁盘只读', true], ['已复制', false]]);
});

test('独立设置窗直接移除「窗口置顶」行，其余窗口级控件保持禁用提示', async t => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
    t.after(() => {
        if (original) Object.defineProperty(globalThis, 'document', original);
        else Reflect.deleteProperty(globalThis, 'document');
    });
    const topRow = {removed: false, remove() { this.removed = true; }};
    const topControl = {disabled: false, closest: (sel: string) => sel === '.set-row' ? topRow : null};
    const writingMain = {append() {}};
    const writingRow = {querySelector: (sel: string) => sel === '.set-main' ? writingMain : null};
    const writingControl = {disabled: false, closest: (sel: string) => sel === '.set-row' ? writingRow : null};
    Object.defineProperty(globalThis, 'document', {configurable: true, value: {
        body: {classList: {add() {}}},
        documentElement: {classList: {remove() {}}},
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: () => ({className: '', textContent: ''}),
        getElementById: (id: string) => id === 'opt-always-on-top' ? topControl
            : id === 'opt-writing-mode' ? writingControl : null,
    }});
    await startStandaloneSettings({
        onNavigate: () => {}, getRoute: async () => ({workspace: '', pane: 'general'}),
        workspace: () => {}, apply: () => {}, open: () => {}, locate: () => {},
        minimize() {}, maximize() {},
    });
    assert.equal(topRow.removed, true);
    assert.equal(topControl.disabled, false);
    assert.equal(writingControl.disabled, true);
});

test('设置窗只编码固定的站内导航；仅 owner 解释已知段落，不透传自由载荷', () => {
    assert.equal(settingsOwnerRequest('external-tools-voice-mcp', '0'), 'external-tools-voice-mcp:0');
    assert.deepEqual(settingsOwnerView('external-tools-voice-mcp'), {page: 'external-tools', voice: 'mcp'});
    assert.deepEqual(settingsOwnerView('external-tools-gen-models'), {page: 'external-tools', gen: true});
    assert.deepEqual(settingsOwnerView('plugins-market-offline-voice-input'), {page: 'plugins', market: 'offline-voice-input'});
    assert.deepEqual(settingsOwnerView('onboarding'), {page: 'onboarding'});
    assert.deepEqual(settingsOwnerView('agent-config'), null);
    for (const bad of ['plugins-market-https://site.test', '#plugin-config', 'constructor', 'plugins:0']) {
        assert.throws(() => settingsOwnerRequest(bad, '1'));
        assert.equal(settingsOwnerView(bad), null);
    }
    for (const unknown of ['', '-1', '1:2', '01', '1' + '0'.repeat(20)]) {
        assert.throws(() => settingsOwnerRequest('plugins', unknown));
    }
});

test('设置窗跳转失败不关窗；成功回执后才隐藏；主窗仍同步关闭弹层', async () => {
    const calls: string[] = [];
    afterSettingsOwnerOpen({}, () => calls.push('editor'));
    afterSettingsOwnerOpen(Promise.resolve(false), () => calls.push('no owner'));
    afterSettingsOwnerOpen(Promise.resolve(true), () => calls.push('settings'));
    assert.deepEqual(calls, ['editor']);
    await Promise.resolve();
    assert.deepEqual(calls, ['editor', 'settings']);
});


test('设置窗自检：来源窗点确认才执行固定样例；换根作废，重复确认不重跑', async () => {
    const {SELF_TEST} = await import('../../src/terminal/run.ts');
    assert.deepEqual([...SETTINGS_DIAGNOSTIC_LANGUAGES].sort(), Object.keys(SELF_TEST).sort());
    for (const lang of SETTINGS_DIAGNOSTIC_LANGUAGES) assert.equal(settingsOwnerView('run-selftest-' + lang)?.diagnostic,lang);
    assert.equal(settingsOwnerView('run-selftest-cmd /c'), null);
    let scope='a'; let confirm: (()=>void) | undefined;
    const calls: string[]=[], errors: string[]=[];
    const host={scope:()=>scope,confirm:(_s:string,a:()=>void)=>{confirm=a;},run:(v:string)=>{calls.push(v);},error:(v:string)=>{errors.push(v);}};
    presentSettingsDiagnostic('js',host); assert.deepEqual(calls,[]);
    scope='b'; confirm?.(); await Promise.resolve(); assert.deepEqual(calls,[]); assert.equal(errors.length,1);
    presentSettingsDiagnostic('js',host); confirm?.(); confirm?.(); await Promise.resolve(); assert.deepEqual(calls,['js']);
});

test('设置落盘失败是可见错误；重试保留内存值，只有写入成功才可发布', () => {
    const errors:string[]=[], persisted:string[]=[], events:string[]=[];
    let fail=true;
    const writer=createSnapshotWriter(()=>{if(fail) throw Error('disk full');persisted.push('edited');}, m=>errors.push(m));
    if(writer.write()) events.push('changed');
    assert.equal(writer.failed(),true); assert.match(errors[0],/未保存.*disk full/); assert.deepEqual(events,[]);
    fail=false; if(writer.write())events.push('changed');
    assert.deepEqual(persisted,['edited']);assert.equal(writer.failed(),false);assert.deepEqual(events,['changed']);
});
test('application directory claims authenticated queued work before touching the editor', async () => {
    const {presentSettingsDirectoryPage} = await import('../../src/settings/runtime/settings-owner-destination.ts');
    const stages: string[] = [];
    const errors: string[] = [];
    const root = {isConnected: true, getClientRects: () => ({length: 1}),
        classList: {contains: () => false}};
    let result = {appPage: 'patches', appPageWorkspace: 'D:/fixture', appPageRoot: root, tabUnmount: () => {}};
    let current: string = 'D:/fixture';
    let claims = false;
    let renderThrows = false;
    let calls = 0;
    const port: Parameters<typeof presentSettingsDirectoryPage>[1] = {
        open: (page, workspace) => {
            assert.equal(page, 'patches');
            assert.equal(workspace, 'D:/fixture');
            calls++;
            if (renderThrows) throw new Error('render failed');
            return result;
        },
        boundWorkspace: () => current,
        receipt: async (id, stage) => {
            stages.push(id + '/' + stage);
            return stage !== 'claim' || claims;
        },
        error: message => { errors.push(message); },
    };
    const send = (id: string, page = 'patches') =>
        presentSettingsDirectoryPage({id, page, workspace: 'D:/fixture'}, port);

    await send('1'); // Go refused old/duplicate delivery before JS could open/focus anything.
    assert.equal(calls, 0);
    claims = true;
    current = 'D:/different';
    await send('2');
    assert.equal(calls, 0, 'a changed local root must not receive a stale tab');
    current = 'd:\\FIXTURE';
    await send('3');
    result = {...result, appPageWorkspace: 'D:/different'};
    await send('4');
    result = {...result, appPageWorkspace: 'D:/fixture', appPageRoot: {...root, isConnected: false}};
    await send('5');
    result = {...result, appPageRoot: {...root, getClientRects: () => ({length: 0})}};
    await send('6');
    await send('7', 'unknown-plugin');
    renderThrows = true;
    await send('8');
    current = '';
    await presentSettingsDirectoryPage({id: '9', page: 'patches', workspace: ''}, port);
    assert.deepEqual(stages, ['1/claim', '2/claim', '2/failed', '3/claim', '3/mounted',
        '4/claim', '4/failed', '5/claim', '5/failed', '6/claim', '6/failed', '8/claim', '8/failed', '9/claim', '9/failed']);
    assert.equal(calls, 5);
    assert.equal(errors.length, 6);
});

test('directory hide notification waits for the new native presentation and uses the authenticated, current receipt', async () => {
    const {awaitSettingsDirectoryHidden} = await import('../../src/settings/runtime/settings-owner-destination.ts');
    let open!: () => void;
    let checked = 0;
    let resumed = 0;
    let live = true;
    let hidden = false;
    const opening = new Promise<void>(resolve => { open = resolve; });
    const port = {
        verify: async () => { checked++; return hidden; },
        active: () => live,
        resume: () => { resumed++; },
    };
    hidden = true; // Old source is currently hidden, pre-open would accept old notice.
    const old = awaitSettingsDirectoryHidden('15', opening, port);
    assert.equal(checked, 0);
    hidden = false; // Native desktop rebounded before opening replied.
    open();
    await old;
    assert.equal(checked, 1);
    assert.equal(resumed, 0);
    hidden = true;
    await awaitSettingsDirectoryHidden('16', opening, port);
    assert.equal(resumed, 1);
    await awaitSettingsDirectoryHidden('bogus', opening, port);
    assert.equal(checked, 2);
    let confirm!: (value: boolean) => void;
    const pending = awaitSettingsDirectoryHidden('17', opening, {...port,
        verify: () => new Promise(resolve => { confirm = resolve; })});
    await Promise.resolve(); // Wait for the verification call to be queued.
    live = false; // a newer watcher has replaced this one
    confirm(true);
    await pending;
    assert.equal(resumed, 1);
});

test('directory waits for one activation; global pages do not depend on local workspace hydration and scoped pages recheck', async () => {
    const {presentSettingsDirectoryPage} = await import('../../src/settings/runtime/settings-owner-destination.ts');
    const root = {isConnected: true, getClientRects: () => ({length: 1}),
        classList: {contains: () => false}};
    let resolveActivation!: () => void;
    const egress: string[] = [];
    let workspace = '', opens = 0;
    let activation = new Promise<void>(resolve => { resolveActivation = resolve; });
    const port: Parameters<typeof presentSettingsDirectoryPage>[1] = {
        open: async (appPage, appPageWorkspace) => {
            opens++;
            await activation;
            return {appPage, appPageWorkspace, appPageRoot: root, tabUnmount: () => {}};
        },
        boundWorkspace: () => workspace,
        receipt: async (id, stage) => { egress.push(id + '/' + stage); return true; },
        error: () => {},
    };
    const once = presentSettingsDirectoryPage({id:'9', page:'external-tools', workspace:'D:/A'}, port);
    await Promise.resolve();
    assert.deepEqual(egress, ['9/claim']);
    assert.equal(opens, 1);
    resolveActivation();
    await once;
    assert.deepEqual(egress, ['9/claim', '9/mounted']);

    workspace = 'D:/A';
    activation = new Promise<void>(resolve => { resolveActivation = resolve; });
    const scoped = presentSettingsDirectoryPage({id:'10', page:'patches', workspace:'D:/A'}, port);
    await Promise.resolve();
    assert.equal(opens, 2);
    workspace = 'D:/B';
    resolveActivation();
    await scoped;
    assert.deepEqual(egress, ['9/claim', '9/mounted', '10/claim', '10/failed']);
});

test('设置窗首开由原生导航显示，复用时先画安全帧，旧请求不抢焦点', {timeout: 1500}, async t => {
    const frame = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
    const frames: FrameRequestCallback[] = [];
    Object.defineProperty(globalThis, 'requestAnimationFrame', {configurable: true, value: (cb: FrameRequestCallback) => frames.push(cb)});
    t.after(() => {
        if (frame) Object.defineProperty(globalThis, 'requestAnimationFrame', frame);
        else Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
    });
    const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
    t.after(() => {
        if (original) Object.defineProperty(globalThis, 'document', original);
        else Reflect.deleteProperty(globalThis, 'document');
    });
    const calls: string[] = [];
    Object.defineProperty(globalThis, 'document', {configurable: true, value: {
        body: {classList: {add() {}}},
        documentElement: {classList: {add: v => calls.push('add ' + v), remove: v => calls.push('remove ' + v)}},
        querySelector: () => null,
        querySelectorAll: () => [{dataset: {pane: 'models'}}],
        getElementById: () => null,
    }});
    let navigate!: (needsPaint?: boolean) => void;
    let route = Promise.resolve({workspace: '', pane: 'models'});
    await startStandaloneSettings({
        onNavigate: fn => { navigate = fn; }, getRoute: () => route,
        workspace: () => {}, apply: () => calls.push('apply'),
        open: (pane: string) => calls.push('open ' + pane), locate: () => {},
        minimize() {}, maximize() {},
        reveal: () => { calls.push('reveal'); },
    });
    assert.deepEqual(calls, ['apply', 'open models', 'remove app-booting']);
    assert.equal(frames.length, 0);
    const tick = () => new Promise<void>(resolve => setImmediate(resolve));
    calls.length = 0;
    navigate(false);
    await tick();
    assert.deepEqual(calls, ['open models', 'remove app-booting'], '已显示时跳页不闪骨架');
    calls.length = 0;
    let finish!: (r: {workspace: string; pane: string}) => void;
    route = new Promise(resolve => { finish = resolve; });
    navigate(true);
    navigate(true);
    assert.deepEqual(calls, ['add app-booting', 'add app-booting']);
    assert.equal(frames.length, 2);
    frames.splice(0).forEach(cb => cb(0));
    await tick();
    assert.ok(!calls.includes('reveal'));
    frames.splice(0).forEach(cb => cb(16));
    await tick();
    assert.deepEqual(calls, ['add app-booting', 'add app-booting', 'reveal'], '路由仍在等待，先显示骨架');
    finish({workspace: '', pane: 'models'});
    await tick();
    assert.deepEqual(calls.slice(3), ['open models', 'remove app-booting']);
    calls.length = 0;
    navigate(true);
    await new Promise(resolve => setTimeout(resolve, 110));
    assert.deepEqual(calls, ['add app-booting', 'open models', 'remove app-booting', 'reveal'], '无帧也能显示');
});

test('设置窗接管首屏时保留匹配的插件主题快照，切回内置主题时撤掉快照样式', async t => {
    const {createSettingsTheme} = await import('../../src/settings/controls/settings-theme.ts');
    const {THEME_SNAPSHOT_KEY} = await import('../../src/core/theme/theme-snapshot.ts');
    const theme = {v: 1, id: 'mint-test', colorScheme: 'light', bg: '#d9f4eb', vars: {'--panel': '#d9f4eb'}};
    const storage = new Map([[THEME_SNAPSHOT_KEY, JSON.stringify(theme)]]);
    const style = {textContent: '', remove() { this.textContent = ''; }};
    const root = {dataset: {theme: theme.id}};
    const setGlobal = (key: string, value: unknown) => {
        const old = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, {configurable: true, value});
        t.after(() => {
            if (old) Object.defineProperty(globalThis, key, old);
            else Reflect.deleteProperty(globalThis, key);
        });
    };
    setGlobal('document', {body: {classList: {contains: v => v === 'settings-window'}}, documentElement: root,
        head: {querySelector: () => style}});
    setGlobal('localStorage', {getItem: key => storage.get(key), removeItem: key => storage.delete(key)});
    const settings = {theme: theme.id};
    const controls = createSettingsTheme({settings: () => settings, backend: () => null} as any);
    controls.applyTheme();
    assert.equal(root.dataset.theme, theme.id);
    assert.match(style.textContent, /--panel: #d9f4eb/);
    assert.equal(storage.get(THEME_SNAPSHOT_KEY), JSON.stringify(theme));
    settings.theme = 'light';
    controls.applyTheme();
    assert.equal(root.dataset.theme, 'light');
    assert.equal(style.textContent, '');
});

test('设置窗 closeDialogs 保留可见界面直到原生窗隐藏，普通弹层仍隐藏 DOM', async t => {
    const {createSettingsDialogs} = await import('../../src/settings/runtime/settings-dialogs.ts');
    const makeEl = () => {
        const classes = new Set<string>();
        const styles = new Map<string, string>();
        const el: any = {
            dataset: {}, style: {
                getPropertyValue: (k: string) => styles.get(k) || '',
                setProperty: (k: string, v: string) => { styles.set(k, v); },
                removeProperty: (k: string) => { styles.delete(k); },
            },
            classList: {
                add: (...cs: string[]) => cs.forEach(c => classes.add(c)),
                remove: (...cs: string[]) => cs.forEach(c => classes.delete(c)),
                contains: (c: string) => classes.has(c),
            },
            addEventListener() {}, append() {}, appendChild() {},
        };
        return el;
    };
    const ids = ['mask', 'settings', 'confirm', 'closeConfirm', 'conflict', 'runDirty', 'runConfirm',
        'name', 'goto', 'props', 'update', 'writing', 'writingName'];
    const els: Record<string, any> = {};
    for (const id of ids) { els[id] = makeEl(); els[id].classList.add('hidden'); }
    for (const id of ['conflictText', 'conflictReload', 'conflictOverwrite', 'conflictCancel', 'nameError', 'nameOk', 'nameInput', 'nameLabel', 'nameTitle']) els[id] = makeEl();
    els.nameInput.value = '';
    els.nameOk.disabled = false;
    const cancelBtn = makeEl();

    const runCase = async (settingsWindow: boolean) => {
        const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
        t.after(() => {
            if (original) Object.defineProperty(globalThis, 'document', original);
            else Reflect.deleteProperty(globalThis, 'document');
        });
        for (const id of ids) { els[id].classList.remove('hidden'); }
        els.mask.classList.remove('hidden');
        let closedCount = 0;
        const bodyClasses = new Set<string>(settingsWindow ? ['settings-window'] : []);
        Object.defineProperty(globalThis, 'document', {configurable: true, value: {
            body: {classList: {contains: (c: string) => bodyClasses.has(c)}},
            getElementById: (id: string) => id === 'btn-name-cancel' ? cancelBtn : null,
            createElement: () => makeEl(),
        }});
        const mod = createSettingsDialogs({
            elsDialogs: els as any, openSettings: () => {}, onClosed: () => { closedCount++; },
        });
        mod.openDialogEl(els.settings);
        assert.equal(els.mask.classList.contains('hidden'), false);
        mod.closeDialogs();
        return {maskHidden: els.mask.classList.contains('hidden'), settingsHidden: els.settings.classList.contains('hidden'), closedCount};
    };
    assert.deepEqual(await runCase(true), {maskHidden: false, settingsHidden: false, closedCount: 1});
    assert.deepEqual(await runCase(false), {maskHidden: true, settingsHidden: true, closedCount: 1});
});
