// Windows/Wails 隔离探针。使用 build-window-probe.mjs 的三重隔离产物；不要指向发布版。
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync} from 'node:fs';
import {basename, dirname, join, parse, relative, resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {attachPage, freePort, FRONTEND_ROOT} from '../test/smoke/smoke-harness.mjs';
import {checkProbeIsolation} from './window-probe-isolation.mjs';

const [input, requested = 'both'] = process.argv.slice(2);
assert.equal(process.platform, 'win32', '仅 Windows 原生验证');
assert.ok(input && ['both', 'self-x', 'quit-fault-legacy', 'quit-fault-veto', 'last-main-fault', 'menu-tray-fault', 'single-discard-fault'].includes(requested),
    '用法：node frontend/scripts/probe-native-memo-close.mjs <隔离exe> [both|self-x|quit-fault-legacy|quit-fault-veto|last-main-fault|menu-tray-fault|single-discard-fault]');
const exe = realpathSync(input);
const parent = dirname(exe);
const tmpRoot = realpathSync(resolve(FRONTEND_ROOT, '../.cadt/tmp'));
assert.match(relative(tmpRoot, parent), /^sandbox-[\w-]+$/, '只允许当前工作树测试沙箱');
assert.match(basename(exe), /^[\w-]+\.exe$/i);
assert.equal(readFileSync(exe + '.probe', 'utf8'), createHash('sha256').update(readFileSync(exe)).digest('hex'));
checkProbeIsolation(exe);

const picker = '[data-item-id="it-probe"] .memo-item-text';
const maxBytes = 512 * 1024; // internal/memo/memo.go: Go 真源的文档上限
const item = (id, text) => ({id, title:'', text, kind:'text', tags:[], createdAt:1, updatedAt:1, images:[]});

async function until(name, check, timeout = 15000) {
    const ends = Date.now() + timeout;
    while (Date.now() < ends) {
        const value = await check();
        if (value) return value;
        await sleep(35);
    }
    throw new Error('测试窗超时：' + name);
}

async function run(scene) {
    const isFault = scene !== 'self-x';
    const scope = isFault ? 'workspace' : 'global';
    const id = randomUUID();
    const cwd = join(parent, id);
    const workspace = join(cwd, 'workspace');
    const appData = join(cwd, 'config');
    const dataRoot = join(appData, 'CandySweet', 'CaDt-DataLens');
    const profile = join(cwd, 'webview');
    const port = await freePort();
    const env = {...process.env, APPDATA:appData, LOCALAPPDATA:join(cwd,'local'), CADT_UNIQUE_ID:id,
        CADT_WEBVIEW_DATA_DIR:profile, CADT_CDP_PORT:String(port), USERPROFILE:join(cwd,'user'),
        HOME:join(cwd,'user'), HOMEDRIVE:parse(cwd).root.slice(0,-1), HOMEPATH:join(cwd,'user').slice(2)};
    // Windows 环境键大小写不敏感；拒绝继承同名别写或 WebView2 用户覆盖。
    for (const k of Object.keys(env)) {
        if (/^WEBVIEW2_/i.test(k) ||
            (k !== k.toUpperCase() && ['APPDATA','LOCALAPPDATA','USERPROFILE','HOME','HOMEDRIVE','HOMEPATH',
                'CADT_UNIQUE_ID','CADT_WEBVIEW_DATA_DIR','CADT_CDP_PORT'].includes(k.toUpperCase()))) delete env[k];
    }
    mkdirSync(cwd);
    for (const d of [dataRoot, profile, workspace, env.LOCALAPPDATA, env.USERPROFILE]) {
        mkdirSync(d, {recursive:true});
        assert.ok(!relative(cwd, realpathSync(d)).startsWith('..'), '路径逃逸');
    }
    writeFileSync(join(dataRoot,'onboarding.json'), JSON.stringify({version:2,done:true,mode:'lite'}), {flag:'wx'});
    const notes = scope === 'global' ? join(dataRoot, 'memo') : join(workspace, '.cadt', 'memo');
    mkdirSync(notes, {recursive:true});
    const noteFile = join(notes, 'memo.json');
    const seed = 'seed-' + id;
    const typed = 'last-keystroke-' + id;
    const filler = isFault
        ? [...Array.from({length:5},(_,i)=>item('it-fill-' + i,'a'.repeat(99000))), item('it-fill-tail','b'.repeat(27800))]
        : [];
    const doc = {version:1,updatedAt:1,blocks:[
        {id:'blk-seed',title:'闸门探针', collapsed:false,items:[item('it-probe', seed)]},
        ...(filler.length ? [{id:'blk-filler',title:'合成长度故障数据',collapsed:true,items:filler}] : []),
    ]};
    const initial = JSON.stringify(doc);
    if (isFault) assert.ok(Buffer.byteLength(initial) < maxBytes && Buffer.byteLength(initial)+4096 > maxBytes);
    writeFileSync(noteFile, initial, {flag:'wx'});
    // 真正的 Go MemoSave 应拒绝此大小：仍远低于单条目字段限制。
    const edit = isFault ? typed + 'c'.repeat(4096) : typed;

    const endpoint = 'http://127.0.0.1:' + port + '/json/list';
    const opts = {cwd, env, stdio:'ignore', windowsHide:true};
    const launched = [];
    function start(args = []) {
        const process = spawn(exe, args, opts);
        const done = new Promise(resolveResult => {
            process.once('error', error => resolveResult({error}));
            process.once('exit', (code, signal) => resolveResult({code, signal}));
        });
        const handle = {process, done};
        launched.push(handle);
        return handle;
    }
    async function list() {
        try {
            const res = await fetch(endpoint,{signal:AbortSignal.timeout(1100)});
            const entries = await res.json();
            assert.ok(Array.isArray(entries));
            return entries.filter(t=> t.type === 'page' &&
                new URL(t.webSocketDebuggerUrl).hostname === '127.0.0.1' &&
                new URL(t.webSocketDebuggerUrl).port === String(port));
        } catch {
            return [];
        }
    }
    const active = start();
    let main, pane, second;
    try {
        const mainTarget = await until('主窗 DevTools', async () => (await list())[0]);
        main = await attachPage(mainTarget);
        await main.waitFor('!!window.__backend && !document.documentElement.classList.contains("app-booting")',{timeoutMs:15000});
        const actualData = await main.evaluate('window.__backend.AIAppDir()');
        assert.equal(realpathSync(actualData), realpathSync(dataRoot), '宿主非本次临时 profile');
        assert.ok(existsSync(join(profile, 'EBWebView')) && active.process.pid && active.process.exitCode === null);
        const openMemo = async () => {
            const seen = new Set((await list()).map(t => t.id));
            const args = JSON.stringify([scope, workspace]);
            await main.evaluate('window.__backend.PopOutMemo(...' + args + ')');
            const target = await until('便签 target', async () => (await list()).find(t => !seen.has(t.id)));
            const page = await attachPage(target);
            const ready = 'window.__auxWindowMode==="memo" && document.querySelector(' + JSON.stringify(picker) + ')?.innerText';
            await page.waitFor(ready,{timeoutMs:7000});
            return {page,target};
        };

        pane = await openMemo();
        const selector = JSON.stringify(picker);
        assert.equal(await pane.page.evaluate('document.querySelector(' + selector + ').innerText'), seed);
        // 记录宿主广播和实际保存失败。不替换 Wails 绑定、Go 保存、磁盘或退出链。
        if (isFault) await pane.page.evaluate(`(() => {
            window.__p4closeProbe = {seen:0, errors:[]};
            window.__appEvents.onApp('app-graceful-quit', () => window.__p4closeProbe.seen++);
            window.__appEvents.onWindow('memo-close-review', () => window.__p4closeProbe.seen++);
            const original = console.warn;
            console.warn = (...args) => {
                if (args.some(arg => String(arg).includes('超过上限'))) window.__p4closeProbe.errors.push(args.map(String).join(' '));
                original.apply(console,args);
            };
        })()`);
        await pane.page.evaluate('(() => {document.querySelector(' + selector + ').click(); const e=document.querySelector(".memo-inline-edit");e.select();return e===document.activeElement})()')
            .then(focused => assert.equal(focused, true, '未取得便签行内编辑焦点'));
        await pane.page.cdp.send('Input.insertText',{text:edit});
        assert.equal(await pane.page.evaluate('document.activeElement?.value'), edit);
        assert.equal(readFileSync(noteFile,'utf8'),initial,'未关窗便修改了磁盘文件');

        if (scene === 'self-x') {
            // 调用真实按钮的 click handler，不物理 SendInput、也不以指针 mousedown 帮它 blur。
            await pane.page.evaluate('document.querySelector(".aux-window-head .aux-window-btn").click()');
            await until('自画 X 关闭', async () => {
                const targets = await list();
                return targets.some(t=>t.id===mainTarget.id) && !targets.some(t=>t.id===pane.target.id);
            });
            pane.page.close();
            pane = null;
            const saved = JSON.parse(readFileSync(noteFile,'utf8'));
            assert.equal(saved.blocks[0].items[0].text,typed, '窗口退出前末键未真实落盘');
            pane = await openMemo();
            assert.equal(await pane.page.evaluate('document.querySelector(' + selector + ').innerText'),typed);
            const reopenedReadOnly = await pane.page.evaluate('Boolean(document.querySelector(".memo-readonly-banner"))');
            assert.equal(reopenedReadOnly,false,'关闭后应能够重新取得写权');
            console.warn(JSON.stringify({scene,id,scope,disk:true,reopened:true,reacquiredLease:true}));
            await pane.page.evaluate('document.querySelector(".aux-window-head .aux-window-btn").click()');
            await until('复开的便签已关闭', async () => {
                const targets = await list();
                return targets.some(t=>t.id===mainTarget.id) && !targets.some(t=>t.id===pane.target.id);
            });
        }
        // These use the native closing hook and the shared entry point called by
        // app menu/tray, not Windows-global keys or a tray owned by the real app.
        if (scene === 'last-main-fault') await main.evaluate("window.__backend.SetCloseAction('exit')");
        const t = Date.now();
        if (scene === 'single-discard-fault') {
            await pane.page.evaluate('document.querySelector(".aux-window-head .aux-window-btn").click()');
        } else if (scene === 'last-main-fault') {
            await main.evaluate('void window.runtime.WindowClose()');
        } else if (scene === 'menu-tray-fault') {
            await main.evaluate('void window.__backend.QuitApp()');
        } else {
            second = start(['--quit']); // 与已核实实例的临时 ID、配置、可执行文件完全相同
        }
        let appEvent = 0, actualError = '';
        if (isFault) {
            const state = await pane.page.waitFor(
                'window.__p4closeProbe.seen > 0 && window.__p4closeProbe.errors.length > 0 && window.__p4closeProbe',
                {timeoutMs:4200});
            appEvent = state.seen;
            actualError = state.errors[0];
            assert.match(actualError,/超过上限/);
        }
        if (scene === 'single-discard-fault') {
            const label = '舍弃未保存便签并关闭';
            const buttonExpr = '[...document.querySelectorAll("button")].find(b=>b.textContent.trim()===' +
                JSON.stringify(label) + ' && b.getClientRects().length>0)';
            await pane.page.waitFor('Boolean(' + buttonExpr + ')',{timeoutMs:4500});
            assert.equal(active.process.exitCode,null);
            assert.equal(readFileSync(noteFile,'utf8'),initial);
            assert.ok((await list()).some(t=>t.id===pane.target.id),'未二次确认就关闭便签');
            await pane.page.evaluate('void ('+buttonExpr+').click()');
            await until('明确舍弃后只关闭原便签', async () => {
                const targets=await list();
                return targets.some(t=>t.id===mainTarget.id) && !targets.some(t=>t.id===pane.target.id);
            });
            assert.equal(readFileSync(noteFile,'utf8'),initial);
            assert.equal(active.process.exitCode,null);
            second=start(['--quit']);
            await until('测试主窗退出',()=>active.process.exitCode!==null,15000);
            assert.equal(active.process.exitCode,0);
            await until('单窗测试 CLI 转发退出',()=>second.process.exitCode!==null,2500);
            assert.equal(second.process.exitCode,0);
            console.warn(JSON.stringify({scene,id,appEvent,actualError,explicitDiscard:true,onlyMemoClosed:true,exitCode:0}));
            return;
        }
        const expectVeto = isFault && scene !== 'quit-fault-legacy';
        if (expectVeto) {
            // 退出决定发生于同一个临时实例。允许即时明确拒绝或在原预算结束后拒绝。
            // 仅仅没退出还不算成功：此窗必须返回可编辑态，同一草稿仍可读、改短、再真实退出。
            while (active.process.exitCode === null && active.process.signalCode === null &&
                Date.now() - t < 7200) await sleep(35);
            const exists = active.process.exitCode === null && active.process.signalCode === null;
            console.warn(JSON.stringify({scene,id,scope,appEvent,actualError,
                decisionMs:Date.now()-t,hostAlive:exists,
                rawUnchanged:readFileSync(noteFile,'utf8')===initial,hostExitCode:active.process.exitCode}));
            assert.ok(exists,'安全红测：保存失败后宿主退出，未保住最新便签草稿');
            assert.equal(readFileSync(noteFile,'utf8'),initial,'退出拒绝不得覆盖原权威文件');
            await verifyRetainedAndRetry(pane.page, selector, edit, typed, noteFile, start, active);
            if (scene === 'quit-fault-veto') {
                pane.page.close(); pane = null;
                main.close(); main = null;
                const restarted = start();
                const restartedTarget = await until('重启后的主窗', async () => (await list())[0]);
                main = await attachPage(restartedTarget);
                await main.waitFor('!!window.__backend && !document.documentElement.classList.contains("app-booting")',
                    {timeoutMs:15000});
                assert.equal(realpathSync(await main.evaluate('window.__backend.AIAppDir()')), realpathSync(dataRoot));
                assert.notEqual(restarted.process.pid, active.process.pid);
                pane = await openMemo();
                assert.equal(await pane.page.evaluate('document.querySelector(' + selector + ').innerText'), typed);
                assert.equal(await pane.page.evaluate('Boolean(document.querySelector(".memo-readonly-banner"))'),false);
                const cleanup = start(['--quit']);
                await until('重启验证后正常退出', () => restarted.process.exitCode !== null, 15000);
                assert.equal(restarted.process.exitCode,0);
                await until('重启验证转发退出', () => cleanup.process.exitCode !== null, 2500);
                assert.equal(cleanup.process.exitCode,0);
                console.warn(JSON.stringify({scene:'quit-fault-veto-restart',verifiedText:true,reacquiredLease:true,exitCode:0}));
            }
        } else {
            const exited = await until('已验证的宿主退出',
                () => active.process.exitCode !== null && ({code:active.process.exitCode}), 15000);
            const elapsedMs = Date.now() - t;
            assert.equal(exited.code,0);
            if (isFault) reportLegacyFailure({scene,id,scope,appEvent,elapsedMs,actualError,
                noteFile,notes,initial,typed,exitCode:exited.code});
        }
        if (second) {
            await until('CLI 转发子进程结束', () => second.process.exitCode !== null, 2500);
            assert.equal((await second.done).code,0, '这里只核对 Wails CLI 转发完成，不代表宿主成功');
        }
    } finally {
        pane?.page.close();
        main?.close();
        // 只销毁本脚本创建的对象；不按进程名搜索，也不退出已运行的用户应用。
        for (const handle of launched) {
            if (handle.process.pid && handle.process.exitCode === null && handle.process.signalCode === null) handle.process.kill();
            // exit watch 由 Node spawn 持有；进程结束后回收。
        }
    }
}

// legacy 是取证路径，故障复现后返回 0 只表示“已取证”；不参与候选放行。
function reportLegacyFailure(evidence) {
    const {scene,id,scope,appEvent,elapsedMs,actualError,noteFile,notes,initial,typed,exitCode} = evidence;
    const raw = readFileSync(noteFile,'utf8');
    const copies = readdirSync(notes).filter(name=>/^memo-conflict-\\d\\d\\.json$/.test(name));
    assert.equal(raw,initial,'故障不应覆盖原始便签');
    const durableEdited = raw.includes(typed) || copies.some(name=>readFileSync(join(notes,name),'utf8').includes(typed));
    assert.ok(elapsedMs>=5800,'旧宿主应等满原预算才退出：'+elapsedMs+'ms');
    assert.equal(durableEdited,false,'行为已非旧缺陷，不把本记录混入新版验收');
    console.warn(JSON.stringify({scene,id,scope,appEvent,elapsedMs,actualError,exitCode,
        originalIntact:true,durableEdited,recoveryCopies:copies.length,gate:'legacy-loss-reproduced'}));
}

async function verifyRetainedAndRetry(page, selector, expectedDraft, typed, noteFile, start, active) {
    await page.waitFor('(() => {const root=document.querySelector(".memo-root");return root && !root.inert && ' +
        'document.querySelector(' + selector + ') && !document.querySelector(".memo-readonly-banner")})()', {timeoutMs:4500});
    const exact = await page.evaluate('(() => {let el=document.querySelector(".memo-inline-edit");' +
        'if(!el){document.querySelector(' + selector + ').click();el=document.querySelector(".memo-inline-edit");}' +
        'if(!el)return null;el.focus();el.select();return el.value;})()');
    assert.equal(exact,expectedDraft,'退出拒绝后须保住完整最后版本，不是只保住标记或旧磁盘内容');
    await page.cdp.send('Input.insertText',{text:typed});
    assert.equal(await page.evaluate('document.activeElement?.value'),typed);
    const retry = start(['--quit']);
    const settled = await until('修正便签后的重试退出',
        () => active.process.exitCode !== null && ({code:active.process.exitCode}), 15000);
    assert.equal(settled.code,0);
    await until('重试 CLI 转发进程结束', () => retry.process.exitCode !== null, 2500);
    assert.equal((await retry.done).code,0);
    assert.equal(JSON.parse(readFileSync(noteFile,'utf8')).blocks[0].items[0].text,typed);
    console.warn(JSON.stringify({scene:'quit-fault-veto-retry', fullDraftRetained:true, disk:true, exitCode:settled.code}));
}

for (const scene of requested === 'both' ? ['self-x','quit-fault-veto'] : [requested]) await run(scene);
