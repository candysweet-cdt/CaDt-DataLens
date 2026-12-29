// 原生 Wails + WebView2 独立窗口样式/交互验收探针（隔离构建专用）。
// node frontend/scripts/probe-native-window-styles.mjs <隔离探针 exe>
// 只使用 .cadt/tmp/sandbox-* 下由 build-window-probe.mjs 生成并带三重隔离校验的程序；
// 每次运行新建独立 APPDATA / WebView2 profile / 合成夹具，不读写真实应用数据。
import {checkProbeIsolation} from './window-probe-isolation.mjs';
import {spawn, execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {createHash, randomUUID} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync, existsSync, appendFileSync, realpathSync} from 'node:fs';
import {basename, dirname, join, relative, resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {attachPage, freePort, FRONTEND_ROOT} from '../test/smoke/smoke-harness.mjs';

const exe = realpathSync(process.argv[2]);
const parent = dirname(exe);
const dir = relative(realpathSync(resolve(FRONTEND_ROOT, '../.cadt/tmp')), parent);
if (!/^sandbox-[\w-]+$/.test(dir) || !/^[\w-]+\.exe$/i.test(basename(exe))) throw Error('仅限隔离构建');
if (!existsSync(exe + '.probe') || readFileSync(exe + '.probe', 'utf8') !== createHash('sha256').update(readFileSync(exe)).digest('hex')) {
    throw Error('仅限 build-window-probe.mjs 生成的通知隔离构建');
}
checkProbeIsolation(exe);

const id = randomUUID();
const cwd = join(parent, id);
mkdirSync(cwd);
const shotsDir = join(parent, 'shots');
mkdirSync(shotsDir, {recursive: true});
const port = await freePort();
const appData = join(cwd, 'config');
const profile = join(cwd, 'webview');
const env = {
    ...process.env, APPDATA: appData, LOCALAPPDATA: join(cwd, 'local'), CADT_UNIQUE_ID: id,
    CADT_WEBVIEW_DATA_DIR: profile, CADT_CDP_PORT: String(port), USERPROFILE: join(cwd, 'user'),
};
delete env.WEBVIEW2_USER_DATA_FOLDER;
delete env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS;
for (const d of [appData, profile, env.LOCALAPPDATA, env.USERPROFILE]) mkdirSync(d);
const dataRoot = join(appData, 'CandySweet', 'CaDt-DataLens');
mkdirSync(dataRoot, {recursive: true});
writeFileSync(join(dataRoot, 'onboarding.json'), JSON.stringify({version: 2, done: true, mode: 'lite'}));

const fixture = join(cwd, 'fixture.ps1');
writeFileSync(fixture, 'Write-Host "Boot fixture"\n');
const markdown = join(cwd, 'fixture.md');
writeFileSync(markdown, '# Probe\n\n$x^2$\n\nBody text\n');
const leftJson = join(cwd, 'a.json');
const rightJson = join(cwd, 'b.json');
writeFileSync(leftJson, '{\n  "value": 1\n}\n');
writeFileSync(rightJson, '{\n  "value": 2\n}\n');
const missing = join(cwd, 'missing.txt');
const editFile = join(cwd, 'edit.txt');
writeFileSync(editFile, 'light edit probe\n');

const outFile = join(parent, 'style-validation.jsonl');
const record = (row) => {
    const line = JSON.stringify({id, exe: basename(exe), ...row}) + '\n';
    appendFileSync(outFile, line);
    process.stdout.write(JSON.stringify({...row, ok: row.ok, label: row.label}) + '\n');
};
const results = [];
function check(ok, label, detail) {
    const row = {ok: !!ok, label, ...(detail === undefined ? {} : {detail})};
    results.push(row);
    record({kind: 'check', ...row});
}
const q = JSON.stringify;
const endpoint = 'http://127.0.0.1:' + port + '/json/list';
async function targets() {
    const res = await fetch(endpoint, {signal: AbortSignal.timeout(1500)});
    return (await res.json()).filter((t) => t.type === 'page');
}
async function until(fn, timeout = 15000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const result = await fn();
        if (result) return result;
        await sleep(20);
    }
    throw Error('等待超时');
}

const opts = {cwd, env, stdio: 'ignore', windowsHide: true};
const child = spawn(exe, [], opts);
const exited = once(child, 'exit');
let main;

async function openWindow(trigger, readyExpr, {timeout = 20000, label = ''} = {}) {
    const before = new Set((await targets()).map((t) => t.id));
    const t0 = Date.now();
    await main.evaluate(trigger);
    const target = await until(async () => (await targets()).find((t) => !before.has(t.id)), timeout);
    const targetMs = Date.now() - t0;
    const view = await attachPage(target);
    try {
        await view.waitFor(readyExpr, {timeoutMs: timeout, intervalMs: 20});
        record({kind: 'boot', label, targetMs, readyMs: Date.now() - t0, url: await view.evaluate('location.pathname')});
    } catch (e) {
        const state = await view.evaluate('({url:location.pathname,text:document.body.innerText.slice(0,300),html:document.body.innerHTML.slice(0,300)})').catch(() => ({}));
        throw Error('窗口未就绪 ' + label + ' ' + JSON.stringify(state));
    }
    return {view, target};
}
async function closeWindow(view, target) {
    try {
        await view.evaluate("import('/wails/runtime.js').then(m=>m.Window.Close())");
    } catch (e) { /* 页面可能已关闭 */ }
    const gone = async () => !(await targets()).some((t) => t.id === target.id);
    try { await until(gone, 4000); return; } catch (e) { /* 回退到本窗强制关闭 */ }
    try { await view.evaluate('window.__backend?.ForceClose?.()'); } catch (e) { /* 忽略 */ }
    try { await until(gone, 6000); } catch (e) {
        record({kind: 'close-timeout', target: target.id, url: await view.evaluate('location.pathname').catch(() => '')});
    }
}
async function computed(view, selector, props) {
    return view.evaluate(`(()=>{
        const el = document.querySelector(${q(selector)});
        if (!el) return null;
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return {width: r.width, height: r.height, top: r.top, left: r.left,
            ${props.map((p) => `${p}: s.${p}`).join(', ')}};
    })()`);
}
async function shot(view, name) {
    try {
        const {data} = await view.cdp.send('Page.captureScreenshot', {format: 'png'});
        writeFileSync(join(shotsDir, name + '.png'), Buffer.from(data, 'base64'));
    } catch (e) { record({kind: 'shot-error', name, error: String(e)}); }
}
async function themes(view, name) {
    const before = await view.evaluate('document.documentElement.dataset.theme');
    const seen = {};
    for (const theme of ['light', 'dark']) {
        await main.evaluate("window.runtime.EventsEmit('settings-changed',{values:{theme:" + q(theme) + "}})");
        await view.waitFor('document.documentElement.dataset.theme===' + q(theme), {timeoutMs: 6000});
        seen[theme] = await view.evaluate(`({theme: document.documentElement.dataset.theme,
            bg: getComputedStyle(document.body).backgroundColor, color: getComputedStyle(document.body).color})`);
    }
    check(seen.light.theme === 'light' && seen.dark.theme === 'dark', name + ' 主题跟随主窗广播', seen);
    check(seen.light.bg !== seen.dark.bg, name + ' 深浅主题底色不同', seen);
    record({kind: 'theme', name, before, seen});
    return seen;
}

try {
    const mainTarget = await until(async () => {
        if (child.exitCode !== null) throw Error('测试进程已退出');
        try { return (await targets())[0]; } catch { return false; }
    }, 20000);
    main = await attachPage(mainTarget);
    await main.waitFor('!!window.__backend && !document.documentElement.classList.contains("app-booting")', {timeoutMs: 20000});
    record({kind: 'main-ready', version: await main.evaluate('navigator.userAgent')});

    // ---------- 1. 轻量查看窗（正常 + 缺失失败页） ----------
    {
        const {view, target} = await openWindow('window.__backend.OpenLightView(' + q(fixture) + ')',
            "(()=>{const el=document.querySelector('.light-view-code,.light-view-hint');return !!el&&el.getBoundingClientRect().height>0&&!!document.querySelector('.aux-window-btn')})()", {label: 'light-view'});
        try {
            const url = await view.evaluate('location.pathname');
            check(url === '/light-view.html', 'light-view 入口 URL', url);
            const body = await computed(view, 'body', ['backgroundColor', 'color', 'fontSize']);
            check(body && body.backgroundColor !== 'rgba(0, 0, 0, 0)', 'light-view 有主题底色', body);
            await themes(view, 'light-view');
            await shot(view, 'light-view-dark');
        } finally { await closeWindow(view, target); }
    }
    {
        const {view, target} = await openWindow('window.__backend.OpenLightView(' + q(missing) + ')',
            "(()=>{const p=document.querySelector('#view-start p');const b=document.querySelector('#view-start button');return !!p&&!!b&&b.getBoundingClientRect().height>0})()", {label: 'light-view-missing'});
        try {
            const btn = await computed(view, '#view-start button', ['borderRadius', 'borderWidth', 'fontSize', 'padding', 'backgroundColor', 'cursor', 'boxSizing']);
            check(btn && btn.borderRadius === '6px' && parseFloat(btn.borderWidth) > 0.4, '失败页按钮走公共 .dlg-btn 底子', btn);
            check(await view.evaluate("!!document.querySelector('#view-start button.dlg-btn')"), '失败页按钮带 dlg-btn 类');
            await shot(view, 'light-view-missing');
        } finally { await closeWindow(view, target); }
    }

    // ---------- 2. 预览 / 对比 / 调试台 ----------
    {
        const {view, target} = await openWindow('window.__backend.OpenLivePreview(' + q(markdown) + ')',
            "!!document.querySelector('.preview-view-md')?.getBoundingClientRect().height", {label: 'preview'});
        try {
            check(await view.evaluate('location.pathname') === '/preview.html', 'preview 入口 URL');
            await themes(view, 'preview');
        } finally { await closeWindow(view, target); }
    }
    {
        const {view, target} = await openWindow('window.__backend.OpenDiffWindow(' + q(leftJson) + ',' + q(rightJson) + ')',
            "!!document.querySelector('.diff-sem-row')||!!document.querySelector('.diff-window-summary')", {label: 'diff'});
        try {
            check(await view.evaluate('location.pathname') === '/diff.html', 'diff 入口 URL');
            await themes(view, 'diff');
        } finally { await closeWindow(view, target); }
    }
    {
        await main.evaluate("window.__backend.DebugConsoleAppend([{t:'12:34:56',lv:'warn',msg:'probe-style'}])");
        const {view, target} = await openWindow('window.__backend.OpenDebugConsoleWindow()',
            "document.querySelector('.dbg-console.detached .dbg-body')?.innerText.includes('probe-style')", {label: 'debug-console'});
        try {
            check(await view.evaluate('location.pathname') === '/debug-console.html', 'debug 入口 URL');
            const btn = await computed(view, '.dbg-btn', ['borderRadius', 'fontSize', 'padding', 'borderWidth']);
            check(btn && btn.borderRadius !== '0px', '调试台按钮有组件外观', btn);
            // 右键操作菜单
            await view.evaluate("document.querySelector('.dbg-console.detached .dbg-body').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:30,clientY:80}))");
            await view.waitFor("[...document.querySelectorAll('.ctx-menu')].some(m=>m.offsetHeight>0)", {timeoutMs: 5000});
            const menu = await computed(view, '.ctx-menu', ['borderRadius', 'backgroundColor', 'minWidth', 'boxShadow']);
            check(menu && menu.borderRadius === '8px' && menu.backgroundColor !== 'rgba(0, 0, 0, 0)', '调试台右键菜单有公共外观', menu);
            const item = await computed(view, '.ctx-menu .menu-item', ['cursor', 'fontSize', 'padding']);
            check(item && item.cursor === 'pointer', '菜单项可点', item);
            const inViewport = await view.evaluate("(()=>{const r=document.querySelector('.ctx-menu').getBoundingClientRect();return r.right<=innerWidth+1&&r.bottom<=innerHeight+1&&r.left>=0&&r.top>=0})()");
            check(inViewport, '右键菜单不越界');
            await shot(view, 'debug-console-menu');
            await view.pressKey('Escape', {code: 'Escape', virtualKeyCode: 27});
            await view.waitFor("![...document.querySelectorAll('.ctx-menu')].some(m=>m.offsetHeight>0)", {timeoutMs: 4000});
            check(true, 'Esc 关闭右键菜单');
            await themes(view, 'debug-console');
        } finally { await closeWindow(view, target); }
    }

    // ---------- 3. 终端（确认框 / 焦点 / Esc） ----------
    {
        const term = await main.evaluate("window.__backend.TermCreate(100,36,'cmd'," + q(cwd) + ")");
        const termId = q(term.id);
        await main.evaluate("window.__backend.TermWrite(" + termId + "," + q('echo PROBE-STYLE-START\r') + ")");
        await main.waitFor("window.__backend.TermRead(" + termId + ",20000,-1).then(x=>x.text.includes('PROBE-STYLE-START'))");
        const {view, target} = await openWindow('window.__backend.PopOutTerminal(' + termId + ')',
            "!!document.querySelector('#term-body .xterm-helper-textarea')", {label: 'terminal'});
        try {
            check(await view.evaluate('location.pathname') === '/terminal.html', 'terminal 入口 URL');
            await themes(view, 'terminal');
            const endBtn = '[aria-label=结束终端会话]';
            const hasEnd = await view.evaluate("!!document.querySelector(" + q(endBtn) + ")");
            if (hasEnd) {
                await view.evaluate('document.querySelector(' + q(endBtn) + ').focus()');
                await view.click(endBtn);
                const prompt = '[role="dialog"][aria-label="结束会话"]';
                await view.waitFor('!!document.querySelector(' + q(prompt) + ')', {timeoutMs: 5000});
                const dialog = await computed(view, prompt, ['borderRadius', 'borderWidth', 'backgroundColor', 'boxShadow']);
                record({kind: 'terminal-dialog-debug', info: await view.evaluate(`(()=>{
                    const el = document.querySelector('[role="dialog"][aria-label="结束会话"]');
                    const s = getComputedStyle(el);
                    return {cls: el.className, rlg: s.getPropertyValue('--r-lg'), rmd: s.getPropertyValue('--r-md'),
                        inline: el.getAttribute('style'), parentCls: el.parentElement?.className,
                        sheets: [...document.styleSheets].map(x => (x.ownerNode?.dataset?.bootThemeSnapshot !== undefined ? 'snapshot' : (x.href || 'inline')).split('/').pop()).slice(0, 12)};
                })()`)});
                const isDialogClass = await view.evaluate("document.querySelector(" + q(prompt) + ")?.classList.contains('dialog')");
                check(dialog && dialog.borderRadius === '12px' && parseFloat(dialog.borderWidth) > 0.4 && isDialogClass, '终端确认框走公共 .dialog 外壳', {...dialog, isDialogClass});
                const btn = await computed(view, prompt + ' .dialog-footer button', ['borderRadius', 'fontSize', 'padding', 'height']);
                check(btn && btn.borderRadius === '6px' && parseFloat(btn.height) >= 28 && parseFloat(btn.height) < 40,
                    '终端确认框按钮走公共 .dlg-btn（28px 档，不再沿用旧 32px 手抄规格）', btn);
                const danger = await computed(view, prompt + ' .dialog-footer button.danger', ['backgroundColor', 'color']);
                check(danger && danger.backgroundColor !== 'rgba(0, 0, 0, 0)', '终端确认框危险按钮有危险色', danger);
                const focusOnCancel = await view.evaluate("document.activeElement===document.querySelector(" + q(prompt + ' .dialog-footer button:first-child') + ")");
                check(focusOnCancel, '确认框默认焦点在取消');
                await shot(view, 'terminal-confirm');
                await view.pressKey('Escape', {code: 'Escape', virtualKeyCode: 27});
                await view.waitFor('!document.querySelector(' + q(prompt) + ')', {timeoutMs: 4000});
                const focusRestored = await view.evaluate("document.activeElement?.getAttribute('aria-label')==='结束终端会话'");
                check(focusRestored, 'Esc 关闭确认框后焦点回到触发按钮');
            } else {
                check(false, '终端窗口缺少结束会话按钮（交互检查跳过）');
            }
        } finally { await closeWindow(view, target); }
        try { await main.evaluate('window.__backend.TermClose(' + termId + ')'); } catch (e) { /* 忽略 */ }
    }

    // ---------- 4. 会话监控 ----------
    {
        const sid = 'session-style-fixture', content = 'P3 synthetic visible history';
        const log = [
            {v: 1, t: 'header', id: sid, title: '样式验收合成会话', workspace: ''},
            {v: 1, t: 'msg', mid: 'fixture-m1', m: {role: 'user', ts: 1, content}},
        ].map((x) => JSON.stringify(x)).join('\n') + '\n';
        await main.evaluate('window.__backend.AISessionAppend(' + q(sid) + ',' + q(log) + ',true)');
        const {view, target} = await openWindow('window.__backend.PopOutSession(' + q(sid) + ',"session","")',
            "document.querySelector('.monitor-body .monitor-row-text')?.textContent===" + q(content), {label: 'monitor'});
        try {
            check(await view.evaluate('location.pathname') === '/monitor.html', 'monitor 入口 URL');
            await themes(view, 'monitor');
        } finally { await closeWindow(view, target); }
    }

    // ---------- 5. 便签（当前默认路由 legacy → main.ts） ----------
    {
        const {view, target} = await openWindow("window.__backend.PopOutMemo('global','')",
            "!!document.querySelector('.memo-root')&&!!document.querySelector('.memo-new-block')", {label: 'memo-legacy'});
        try {
            const url = await view.evaluate('location.pathname');
            record({kind: 'memo-route', url});
            check(url === '/' || url === '/memo.html', '便签窗口 URL 记录', url);
            const seg = await computed(view, '.memo-pane .seg-ctl, .seg-ctl', ['borderRadius', 'padding', 'backgroundColor', 'display']);
            if (seg && seg.width > 0) {
                check(seg.borderRadius === '6px' && seg.display === 'inline-flex', '便签分段控件有公共外观', seg);
                const segItem = await computed(view, '.seg-ctl-item', ['fontSize', 'height', 'padding', 'cursor']);
                check(segItem && segItem.cursor === 'pointer', '分段控件项可点', segItem);
            } else {
                record({kind: 'skip', label: '便签分段控件在当前作用域不可见（全局便签无作用域切换）', detail: seg});
            }
            const input = await computed(view, '.memo-jump-input', ['borderRadius', 'height', 'fontSize', 'padding', 'borderWidth']);
            check(input && input.borderRadius === '6px' && parseFloat(input.borderWidth) > 0.4, '便签搜索框走公共 .dlg-input', input);
            const newBtn = await computed(view, '.memo-new-block', ['borderRadius', 'height', 'cursor']);
            check(newBtn && newBtn.cursor === 'pointer', '便签新建块按钮可点', newBtn);
            await themes(view, 'memo');
            await view.evaluate("window.runtime.EventsEmit('settings-changed',{values:{theme:'light'}})");
            await view.waitFor("document.documentElement.dataset.theme==='light'");
            await shot(view, 'memo-light');
            await view.evaluate("window.runtime.EventsEmit('settings-changed',{values:{theme:'dark'}})");
            await view.waitFor("document.documentElement.dataset.theme==='dark'");
            await shot(view, 'memo-dark');
        } finally { await closeWindow(view, target); }
    }

    // ---------- 6. 当前实际设置窗（/settings.html → main.ts） ----------
    {
        const {view, target} = await openWindow("window.__backend.OpenSettingsWindow('general','')",
            "!!document.querySelector('#dlg-settings')&&document.querySelector('#dlg-settings').getBoundingClientRect().height>0&&!document.documentElement.classList.contains('app-booting')", {label: 'settings', timeout: 30000});
        try {
            check(await view.evaluate('location.pathname') === '/settings.html', 'settings 入口 URL');
            record({kind: 'dpr', dpr: await view.evaluate('({dpr:devicePixelRatio, iw:innerWidth, ow:outerWidth})')});
            const dlg = await computed(view, '#dlg-settings', ['borderRadius', 'borderWidth', 'backgroundColor', 'boxShadow']);
            const dlgClass = await view.evaluate("document.querySelector('#dlg-settings')?.className");
            check(dlg && dlg.width > 0 && dlg.height > 0 && String(dlgClass).includes('dialog'), '设置对话框走公共 .dialog 结构', {...dlg, dlgClass});
            const nav = await computed(view, '.snav-item', ['borderRadius', 'fontSize', 'height']);
            check(nav && parseFloat(nav.height) > 0, '设置导航项可见', nav);
            // 通用页：自绘下拉 + 开关
            const general = await view.evaluate(`(()=>{
                const pick = sel => { const el = document.querySelector(sel); if (!el) return null; const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return {cls: el.className, w: r.width, h: r.height, radius: s.borderRadius, border: s.borderWidth, fontSize: s.fontSize, padding: s.padding, bg: s.backgroundColor, color: s.color, appearance: s.appearance}; };
                return {setSelect: pick('.settings-pane:not(.hidden) .set-select-btn'), switchEl: pick('.settings-pane:not(.hidden) .set-switch-track'), infoTip: pick('.settings-pane:not(.hidden) .info-tip')};
            })()`);
            record({kind: 'settings-general', general});
            // 设置作用域按 settings.css 末段统一规格是 32px 高 / 8px 圆角（作者 2026-12-11 定调），
            // 与主窗 28px/6px 的差异是设计约定，不是回归；这里按设置作用域口径断言。
            check(general.setSelect && general.setSelect.radius === '8px' && parseFloat(general.setSelect.border) > 0.4, '设置自绘下拉触发器走公共底子（设置作用域 8px 规格）', general.setSelect);
            check(general.switchEl && general.switchEl.radius === '999px' && general.switchEl.w > 0, '设置开关走公共底子', general.switchEl);
            // 静态对话框里的 .dlg-input（隐藏元素同样能取计算样式）：改名列 / 跳转 / 写作目标
            const env = await view.evaluate(`(()=>{
                const pick = sel => { const el = document.querySelector(sel); if (!el) return null; const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return {cls: el.className, w: r.width, h: r.height, radius: s.borderRadius, border: s.borderWidth, fontSize: s.fontSize, padding: s.padding, bg: s.backgroundColor, color: s.color, appearance: s.appearance, minHeight: s.minHeight}; };
                return {dlgInputText: pick('#dlg-goto-input'), dlgInputArea: pick('#dlg-name-input'), checkbox: pick('.set-check'), checkboxInput: pick('.set-check input[type=checkbox]')};
            })()`);
            record({kind: 'settings-inputs', env});
            check(env.dlgInputText && ['6px', '8px'].includes(env.dlgInputText.radius) && parseFloat(env.dlgInputText.border) > 0.4,
                '设置输入框走公共底子（弹窗内 6px 基准 / 设置内容区 8px 规格）', env.dlgInputText);
            check(env.dlgInputArea && ['6px', '8px'].includes(env.dlgInputArea.radius), '设置多行输入框走公共底子', env.dlgInputArea);
            check(env.checkbox && env.checkbox.appearance === 'none', '设置复选框去原生外观', env.checkbox);
            await themes(view, 'settings');
            await view.evaluate("window.runtime.EventsEmit('settings-changed',{values:{theme:'dark'}});document.querySelector('.snav-item[data-pane=general]')?.click()");
            await view.waitFor("document.documentElement.dataset.theme==='dark'", {timeoutMs: 5000});
            await shot(view, 'settings-dark');
        } finally { await closeWindow(view, target); }
    }

    // ---------- 7. 轻量编辑窗 ----------
    {
        const {view, target} = await openWindow('window.__backend.OpenLightEditor(' + q(editFile) + ')',
            "!!document.querySelector('#content') && !document.querySelector('#content .hint')", {label: 'light-edit'});
        try {
            check(await view.evaluate('location.pathname') === '/light-edit.html', 'light-edit 入口 URL');
            const btn = await computed(view, '#toolbar button', ['borderRadius', 'fontSize', 'padding', 'backgroundColor']);
            check(btn && btn.height > 0, '轻量编辑工具栏按钮可见', btn);
            const bootTheme = await view.evaluate('({theme: document.documentElement.dataset.theme, bg: getComputedStyle(document.body).backgroundColor})');
            check(bootTheme.theme === 'dark', '轻量编辑窗启动主题来自 localStorage 快照', bootTheme);
            record({kind: 'note', label: '轻量编辑窗为自有视觉层（豁免公共组件族），不订阅 settings-changed 实时换肤——既有设计，主题在重开时经启动脚本跟随'});
        } finally { await closeWindow(view, target); }
    }

    // ---------- 8. 自定义（插件）主题首帧快照（原生 WebView2） ----------
    {
        const snapshot = {
            v: 1, id: 'plugin-probe', colorScheme: 'light', bg: '#fbfaf7',
            vars: {'--bg': '#fbfaf7', '--text': '#24292f', '--panel': '#ffffff'},
        };
        await main.evaluate(`(()=>{
            const s = JSON.parse(localStorage.getItem('datalens-settings') || '{}');
            s.theme = 'plugin-probe';
            localStorage.setItem('datalens-settings', JSON.stringify(s));
            localStorage.setItem('datalens-theme-snapshot', ${q(JSON.stringify(snapshot))});
        })()`);
        const {view, target} = await openWindow('window.__backend.OpenLightView(' + q(fixture) + ')',
            "!!document.querySelector('.light-view-code')&&document.querySelector('.light-view-code').getBoundingClientRect().height>0", {label: 'custom-theme'});
        try {
            const boot = await view.evaluate(`({
                theme: document.documentElement.dataset.theme,
                hasStyle: !!document.head.querySelector('style[data-theme-snapshot]'),
                bgVar: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(),
                bodyBg: getComputedStyle(document.body).backgroundColor,
            })`);
            record({kind: 'custom-theme-boot', boot});
            check(boot.theme === 'plugin-probe' && boot.hasStyle, '独立窗首帧应用自定义主题快照', boot);
            check(boot.bgVar === '#fbfaf7' && boot.bodyBg === 'rgb(251, 250, 247)', '自定义主题底色在首帧生效', boot);
            await shot(view, 'light-view-custom-theme');
            await main.evaluate("window.runtime.EventsEmit('settings-changed',{values:{theme:'light'}})");
            await view.waitFor("document.documentElement.dataset.theme==='light'", {timeoutMs: 5000});
            const light = await view.evaluate("({theme:document.documentElement.dataset.theme, hasStyle:!!document.head.querySelector('style[data-theme-snapshot]')})");
            check(light.theme === 'light' && !light.hasStyle, '切回内置主题时撤掉快照样式', light);
        } finally { await closeWindow(view, target); }
        // 关窗再开：重新种下快照（真实主窗装有插件主题时快照由主窗持续续写）→ 首帧再次以插件主题定色
        {
            await main.evaluate(`(()=>{
                const st = JSON.parse(localStorage.getItem('datalens-settings') || '{}');
                st.theme = 'plugin-probe';
                localStorage.setItem('datalens-settings', JSON.stringify(st));
                localStorage.setItem('datalens-theme-snapshot', ${q(JSON.stringify(snapshot))});
            })()`);
            const again = await openWindow('window.__backend.OpenLightView(' + q(fixture) + ')',
                "!!document.querySelector('.light-view-code')", {label: 'custom-theme-reopen'});
            try {
                const boot = await again.view.evaluate("({theme:document.documentElement.dataset.theme, hasStyle:!!document.head.querySelector('style[data-theme-snapshot]'), bg:getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()})");
                check(boot.theme === 'plugin-probe' && boot.hasStyle && boot.bg === '#fbfaf7', '关窗再开仍以快照主题首帧定色', boot);
            } finally { await closeWindow(again.view, again.target); }
        }
        // 损坏快照 + 主题仍指向插件 → 回退默认深色，不注入样式
        await main.evaluate(`(()=>{
            const st = JSON.parse(localStorage.getItem('datalens-settings') || '{}');
            st.theme = 'plugin-probe';
            localStorage.setItem('datalens-settings', JSON.stringify(st));
            localStorage.setItem('datalens-theme-snapshot', '{broken');
        })()`);
        const bad = await openWindow('window.__backend.OpenLightView(' + q(fixture) + ')',
            "!!document.querySelector('.light-view-code')", {label: 'custom-theme-broken'});
        try {
            const boot = await bad.view.evaluate("({theme:document.documentElement.dataset.theme, hasStyle:!!document.head.querySelector('style[data-theme-snapshot]')})");
            check(boot.theme === 'dark' && !boot.hasStyle, '损坏快照回落默认主题', boot);
        } finally { await closeWindow(bad.view, bad.target); }
        // 清理
        await main.evaluate(`(()=>{
            const s = JSON.parse(localStorage.getItem('datalens-settings') || '{}');
            s.theme = 'dark';
            localStorage.setItem('datalens-settings', JSON.stringify(s));
            localStorage.removeItem('datalens-theme-snapshot');
        })()`);
        await main.evaluate("window.runtime.EventsEmit('settings-changed',{values:{theme:'dark'}})");
    }

    // ---------- 9. 缩放 / 窄窗（CDP 设备缩放模拟 + 原生 SetSize） ----------
    {
        const {view, target} = await openWindow("window.__backend.PopOutMemo('global','')",
            "!!document.querySelector('.memo-root')&&!!document.querySelector('.memo-new-block')", {label: 'zoom-memo'});
        try {
            await main.evaluate("window.runtime.EventsEmit('settings-changed',{values:{theme:'dark'}})");
            await view.waitFor("document.documentElement.dataset.theme==='dark'");
            for (const scale of [1.25, 1.5, 2]) {
                await view.cdp.send('Emulation.setDeviceMetricsOverride', {width: 810, height: 620, deviceScaleFactor: scale, mobile: false});
                await sleep(250);
                const m = await view.evaluate(`({dpr: devicePixelRatio, w: innerWidth, h: innerHeight,
                    overflow: document.documentElement.scrollWidth > innerWidth + 1,
                    closeIn: (()=>{const b=document.querySelector('.aux-window-btn:last-child'); if(!b) return null; const r=b.getBoundingClientRect(); return r.right<=innerWidth+1&&r.bottom<=innerHeight+1&&r.width>0;})()})`);
                check(Math.abs(m.dpr - scale) < 0.01 && !m.overflow && m.closeIn !== false, '便签窗 DPR ' + scale + ' 布局不溢出', m);
            }
            await view.cdp.send('Emulation.clearDeviceMetricsOverride');
            const before = await view.evaluate('({w:innerWidth,h:innerHeight})');
            await view.evaluate('import("/wails/runtime.js").then(m=>m.Window.SetSize(420,360))');
            await view.waitFor('innerWidth!==' + before.w + '||innerHeight!==' + before.h, {timeoutMs: 5000});
            const narrow = await view.evaluate(`({w:innerWidth,h:innerHeight,
                overflow: document.documentElement.scrollWidth > innerWidth + 1,
                close: (()=>{const b=document.querySelector('.aux-window-btn:last-child'); const r=b?.getBoundingClientRect(); return r?{w:r.width,right:r.right<=innerWidth+1}:null;})()})`);
            check(!narrow.overflow && narrow.close && narrow.close.w > 0 && narrow.close.right, '便签窗 420×360 窄窗不裁切关闭钮', narrow);
            record({kind: 'narrow', narrow});
        } finally { await closeWindow(view, target); }
    }

    // ---------- 10. 自定义主题：内置主题对照（浅/深/旧名） ----------
    {
        for (const [theme, expected] of [['light', 'light'], ['dark', 'dark']]) {
            await main.evaluate(`(()=>{const s=JSON.parse(localStorage.getItem('datalens-settings')||'{}');s.theme=${q(theme)};localStorage.setItem('datalens-settings',JSON.stringify(s));})()`);
            const {view, target} = await openWindow('window.__backend.OpenLightView(' + q(fixture) + ')',
                "!!document.querySelector('.light-view-code')", {label: 'builtin-' + theme});
            try {
                const boot = await view.evaluate('document.documentElement.dataset.theme');
                check(boot === expected, '内置主题首帧 ' + theme, boot);
            } finally { await closeWindow(view, target); }
        }
        await main.evaluate(`(()=>{const s=JSON.parse(localStorage.getItem('datalens-settings')||'{}');s.theme='dark';localStorage.setItem('datalens-settings',JSON.stringify(s));})()`);
    }

    const failed = results.filter((r) => !r.ok);
    record({kind: 'summary', total: results.length, failed: failed.length, failures: failed});
    process.exitCode = failed.length ? 1 : 0;
} catch (e) {
    record({kind: 'fatal', error: String(e && e.stack || e)});
    process.exitCode = 1;
} finally {
    main?.close();
    if (child.exitCode === null) {
        const t = Date.now();
        const signal = spawn(exe, ['--quit'], opts);
        const timer = setTimeout(() => { child.kill(); signal.kill(); process.exitCode = 1; }, 15000);
        const [code] = await exited;
        clearTimeout(timer);
        record({kind: 'exit', ms: Date.now() - t, code});
        if (code !== 0) process.exitCode = 1;
    }
}
