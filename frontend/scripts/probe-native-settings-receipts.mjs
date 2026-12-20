// Windows/Wails 隔离探针。使用 build-window-probe.mjs 的三重隔离产物；不要指向发布版。
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync} from 'node:fs';
import {basename, dirname, join, parse, relative, resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {attachPage, freePort, FRONTEND_ROOT} from '../test/smoke/smoke-harness.mjs';
import {checkProbeIsolation} from './window-probe-isolation.mjs';

const exe = realpathSync(process.argv[2]);
const parent = dirname(exe);
const tmpRoot = realpathSync(resolve(FRONTEND_ROOT, '../.cadt/tmp'));
assert.match(relative(tmpRoot, parent), /^sandbox-[\w-]+$/, '只允许当前工作树测试沙箱');
assert.match(basename(exe), /^[\w-]+\.exe$/i);
assert.equal(readFileSync(exe + '.probe', 'utf8'), createHash('sha256').update(readFileSync(exe)).digest('hex'));
checkProbeIsolation(exe);

async function until(name, check, timeout = 15000) {
    const ends = Date.now() + timeout;
    while (Date.now() < ends) {
        const value = await check();
        if (value) return value;
        await sleep(35);
    }
    throw new Error('测试窗超时：' + name);
}

async function run(){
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

    let main, settings, second;
    try {
        const t=await until('主窗', async ()=>(await list())[0]);
        main=await attachPage(t);
        const ready='!!window.__backend && !document.documentElement.classList.contains("app-booting")';
        await main.waitFor(ready,{timeoutMs:20000});
        assert.equal(realpathSync(await main.evaluate('window.__backend.AIAppDir()')),realpathSync(dataRoot));
        assert.ok(existsSync(join(profile,'EBWebView')) && active.process.pid);
        console.log('isolated-profile',id);
        const b=join(cwd,'secondary');mkdirSync(b);
        await main.evaluate('window.__backend.OpenDirInNewWindow('+JSON.stringify(b)+')');
        const other=await until('第二个编辑窗',async()=>(await list()).find(z=>z.id!==t.id && /^https?:/.test(z.url)));
        second=await attachPage(other); await second.waitFor(ready,{timeoutMs:20000});
        await main.evaluate('window.__backend.WindowRegister('+JSON.stringify(workspace)+',90000)');
        await second.evaluate('window.__backend.WindowRegister('+JSON.stringify(b)+',90000)');
        await main.evaluate('window.__backend.OpenSettingsWindow("general","opt-auto-save")');
        const ts=await until('设置实际入口',async()=>(await list()).find(z=>z.url.endsWith('/settings.html')));
        settings=await attachPage(ts);await settings.waitFor(ready,{timeoutMs:20000});
        await settings.waitFor('!!document.querySelector(".settings-hit #opt-auto-save")',{timeoutMs:12000});
        const getRoute='window.__backend.GetSettingsWindowRoute()';
        const first=await settings.evaluate(getRoute);assert.equal(first.workspace,workspace);
        const wrong=await main.evaluate('window.__backend.OpenSettingsOwnerPage("plugins:"+ '+JSON.stringify(first.generation)+').then(()=>false,()=>true)');assert.equal(wrong,true);
        const origin=await settings.evaluate('performance.timeOrigin');
        await settings.evaluate('document.querySelector("#dlg-settings .dialog-close").click()');
        await main.waitFor('window.__backend.WindowList().then(rows=>!rows.some(r=>r.mode==="settings"))');
        await second.evaluate('window.__backend.OpenSettingsWindow("run","run-selftest")');
        await settings.waitFor('!!document.querySelector(".settings-hit #run-selftest")',{timeoutMs:12000});
        const secondRoute=await settings.evaluate(getRoute);assert.equal(secondRoute.workspace,b);
        assert.notEqual(first.generation,secondRoute.generation);assert.equal(await settings.evaluate('performance.timeOrigin'),origin);
        const stale=await settings.evaluate('window.__backend.OpenSettingsOwnerPage("plugins:"+ '+JSON.stringify(first.generation)+').then(()=>false,()=>true)');assert.equal(stale,true);
        console.log('actual owner, ordinary-window rejection, hidden reuse, stale generation rejected');
        await settings.evaluate('(()=>{let sel=document.querySelector("#run-selftest-lang");sel.value="bat";if(sel.value!=="bat")throw Error("bat fixture not available");document.querySelector("#run-selftest").click();return true})()');
        await second.waitFor('!!document.querySelector("#dlg-confirm:not(.hidden)") && document.querySelector("#dlg-confirm-text").textContent.includes(".bat")');
        assert.equal(await main.evaluate('!!document.querySelector("#dlg-confirm:not(.hidden)")'),false);
        await second.evaluate('document.querySelector("#btn-discard").click()');
        await second.waitFor('document.querySelector("#run-view")?.offsetWidth>0 && document.querySelector("#run-body")?.textContent.includes("自检通过")',{timeoutMs:25000});
        assert.equal(await main.evaluate('document.querySelector("#run-body")?.textContent?.includes("自检通过")'),false);
        console.log('real settings self-test click, owner confirmation, real BAT marker and visible result');
        await second.evaluate('void window.__backend.ForceClose()');
        await until('来源关闭',async()=>!(await list()).some(x=>x.id===other.id));
        const gone=await settings.evaluate('window.__backend.OpenSettingsOwnerPage("plugins:"+ '+JSON.stringify(secondRoute.generation)+').then(()=>false,()=>true)');assert.equal(gone,true);
        console.log('closed owner rejects; no fallback to remaining primary');
        const q=start(['--quit']);const over=await until('宿主退出',()=>active.process.exitCode!==null&&({code:active.process.exitCode}),16000);assert.equal(over.code,0);
        const forwarded=await q.done;assert.equal(forwarded.code,0);
        console.log('host/quit exited 0; default legacy settings page kept',JSON.stringify({id,route:ts.url,owner:other.id,settings:ts.id}));
    } catch(e) {
        if(settings)console.log('settings error context',await settings.evaluate('({pane:document.querySelector(".snav-item.active")?.dataset.pane,status:document.querySelector("#st-message")?.textContent,confirm:document.querySelector("#dlg-confirm-text")?.textContent})').catch(()=>null));
        if(second)console.log('owner error context',await second.evaluate('({status:document.querySelector("#st-message")?.textContent,confirm:document.querySelector("#dlg-confirm-text")?.textContent,run:document.querySelector("#run-body")?.textContent?.slice(-400)})').catch(()=>null));
        throw e;
    } finally {
        settings?.close();second?.close();main?.close();
        for(const h of launched) if(h.process.pid&&h.process.exitCode===null&&h.process.signalCode===null) h.process.kill();
    }
}
await run();
