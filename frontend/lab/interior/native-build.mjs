// Temporary, offline-evaluation build. Nothing here replaces or launches the installed app.
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {chmodSync,cpSync,lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join, resolve, relative} from 'node:path';
import {fileURLToPath} from 'node:url';

const frontend = fileURLToPath(new URL('../../', import.meta.url));
const root = resolve(frontend, '..');
const startupScript = '<script>try{localStorage.setItem("datalens-settings",JSON.stringify({...JSON.parse(localStorage.getItem("datalens-settings")||"{}"),autoCheckUpdate:false}))}catch{}</script>';

function readTree(dir, base = dir) {
    return readdirSync(dir, {withFileTypes:true}).flatMap(d => {
        const file = join(dir, d.name);
        if (d.isDirectory()) return readTree(file, base);
        if (d.isFile()) return [[relative(base, file), file]];
        throw new Error('Unexpected non-file asset: '+d.name);
    });
}

function replaceOne(text, old, next) {
    if (text.split(old).length !== 2) throw new Error('Unexpected source shape; refresh the preview harness.');
    return text.replace(old, () => next);
}

export function buildNativeInterior({hidden=false,offscreenCapture=false} = {}) {
    if (process.platform !== 'win32') throw new Error('此独立预览构建仅支持 Windows。');
    if (offscreenCapture && !hidden) throw new Error('Off-screen capture is only for a dedicated test process.');
    const base = mkdtempSync(join(tmpdir(), 'cadt-interior-native-'));
    if (lstatSync(base).isSymbolicLink()) throw new Error('Temporary preview directory must not be a symlink.');
    const emit = join(base, 'site');
    const env = {...process.env, VITE_CADT_INTERIOR_EVAL:'1'};
    const opts = {stdio:'inherit', windowsHide:true, timeout:180000, killSignal:'SIGTERM'};
    execFileSync(process.execPath, [
        join(frontend, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--outDir', emit,
    ], {...opts, cwd:frontend, env});
    const index = join(emit, 'index.html');
    writeFileSync(index, replaceOne(readFileSync(index, 'utf8'), '<head>', '<head>'+startupScript));
    const virtual = join(frontend, 'dist');
    // Go's embed resolver reads these paths through its own overlay filesystem.
    // The normal dist must neither supply stale chunks nor be overwritten.
    let prev = [];
    try { prev = readTree(virtual); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    const replacements = Object.fromEntries(prev.map(([rel]) => [join(virtual, rel), '']));
    for (const [rel, file] of readTree(emit)) replacements[join(virtual, rel)] = file;
    const main = join(root, 'main.go');
    const mainPrivate = join(base, 'main_offline.go');
    // Chromium background networking stays disabled on the private copy.
    writeFileSync(mainPrivate, replaceOne(readFileSync(main, 'utf8'), 'AdditionalBrowserArgs: cdpDebugArgs(),',
                'AdditionalBrowserArgs: append(cdpDebugArgs(), "--disable-background-networking", "--proxy-server=http://127.0.0.1:1"' +
            (offscreenCapture ? ', "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"' : '') + '),'));
    replacements[main] = mainPrivate;
    if (hidden) {
        const window = join(root, 'window_factory.go');
        const windowPrivate = join(base, 'window_hidden.go');
        let source = readFileSync(window, 'utf8').replace(/\r\n/g, '\n');
        // Keep the full window/binding lifecycle. Only prevent first display and the 8s fallback.
        source = replaceOne(source, 'if !win.IsVisible() {', 'if !win.IsVisible() && !interiorNativeFixtureKeepHidden() {');
        source = replaceOne(source, 'if st.MarkShownOnce() {', 'if st.MarkShownOnce() && !interiorNativeFixtureKeepHidden() {');
        source += '\nfunc interiorNativeFixtureKeepHidden() bool { return true }\n';
        if(offscreenCapture) {
            // Screenshot-only host: show only after Win32 confirms it is outside ALL monitors.
            // No Activate/SetForegroundWindow path; absent from the taskbar.
            source = replaceOne(source, 'import (', 'import (\n"syscall"\n"unsafe"');
            source = replaceOne(source, 'if st.MarkShownOnce() && !interiorNativeFixtureKeepHidden() {',
                'if mark := st.MarkShownOnce(); mark && interiorNativeFixtureKeepHidden() { interiorNativeOffscreen(win) } else if mark {');
            source += `
func interiorNativeOffscreen(win *application.WebviewWindow) {
    hwnd := uintptr(win.NativeWindow())
    if hwnd == 0 { return }
    u := syscall.NewLazyDLL("user32.dll")
    metrics := u.NewProc("GetSystemMetrics")
    virtualLeft0, _, _ := metrics.Call(76)
    virtualTop0, _, _ := metrics.Call(77)
    virtualLeft, virtualTop := int32(virtualLeft0), int32(virtualTop0)
    getLong, setLong := u.NewProc("GetWindowLongPtrW"), u.NewProc("SetWindowLongPtrW")
    const exstyle = ^uintptr(19)
    old,_,_ := getLong.Call(hwnd,exstyle)
    setLong.Call(hwnd,exstyle,(old &^ uintptr(0x40000))|uintptr(0x08000080))
    if verified,_,_ := getLong.Call(hwnd,exstyle); verified & 0x08000080 != 0x08000080 || verified & 0x40000 != 0 { return }
    type rect struct { left,top,right,bottom int32 }
    var r rect
    procRect:=u.NewProc("GetWindowRect")
    if ok,_,_:=procRect.Call(hwnd,uintptr(unsafe.Pointer(&r))); ok==0 { return }
    // Distances are computed from actual window dimensions, not from assumed monitor coordinates.
    x := virtualLeft-(r.right-r.left)-64
    y := virtualTop-(r.bottom-r.top)-64
    if ok,_,_:=u.NewProc("SetWindowPos").Call(hwnd,0,uintptr(x),uintptr(y),0,0,0x0015); ok==0 { return }
    if ok,_,_:=procRect.Call(hwnd,uintptr(unsafe.Pointer(&r))); ok==0 || r.right>virtualLeft || r.bottom>virtualTop { return }
    win.Show() // This private build changes its Wails Show path to SW_SHOWNOACTIVATE.
}
`;
        }
        writeFileSync(windowPrivate, source);
        replacements[window] = windowPrivate;
    }
    const moduleArgs=[];
    if(offscreenCapture) {
        // Bare ShowWindow cannot set the WebView2 controller visible. Compile a private
        // Wails overlay that still calls its Chromium.Show(), but NEVER activates the HWND.
        const wailsRoot = execFileSync('go', ['list','-mod=readonly','-m','-f','{{.Dir}}','github.com/wailsapp/wails/v3'], {
            ...opts,cwd:root,stdio:['ignore','pipe','inherit'],encoding:'utf8',
            env:{...process.env,GOPROXY:'off',GOWORK:'off',GOFLAGS:''},
        }).trim();
        // Go will not overlay GOMODCACHE. Never edit it; make a private module copy
        // and direct only this isolated build to it with its own go.mod and go.sum.
        const wailsCopy=join(base,'wails-offscreen');
        cpSync(wailsRoot,wailsCopy,{recursive:true,force:false,errorOnExist:true});
        const showPrivate=join(wailsCopy,'pkg','application','webview_window_windows.go');
        const wailsCode=readFileSync(showPrivate,'utf8').replace(/\r\n/g,'\n');
        chmodSync(showPrivate,0o666);
        const showLine='// This fixes issue #2861 where efficiency mode prevents window visibility\n\tw32.ShowWindow(w.hwnd, w32.SW_SHOW)';
        writeFileSync(showPrivate,replaceOne(wailsCode,showLine,showLine.replace('w32.SW_SHOW','4 /* SW_SHOWNOACTIVATE */')));
        const scratchMod=join(base,'offscreen.mod');
        const quotePath=p=>JSON.stringify(p.replace(/\\/g,'/'));
        const baseMod=readFileSync(join(root,'go.mod'),'utf8')
            .replace(/^(replace .+? => )\.\/(\S+)/gm,(_all,prefix,rel)=>prefix+quotePath(join(root,rel)));
        writeFileSync(scratchMod,baseMod+'\nreplace github.com/wailsapp/wails/v3 => '+quotePath(wailsCopy)+'\n');
        cpSync(join(root,'go.sum'),join(base,'offscreen.sum'));
        moduleArgs.push('-modfile',scratchMod);
    }
    const overlay = join(base, 'overlay.json');
    writeFileSync(overlay, JSON.stringify({Replace:replacements}));
    const exe = join(base, 'CaDt-DataLens-Interior-Preview.exe');
    execFileSync('go', ['build','-mod=readonly',...moduleArgs,'-buildvcs=false','-p','4','-overlay',overlay,'-ldflags=-H windowsgui','-o',exe,'.'], {
        ...opts, cwd:root, env:{...process.env, CGO_ENABLED:'0', GOPROXY:'off', GOWORK:'off', GOFLAGS:''},
    });
    return {base, emit, exe, hidden};
}

async function freeLoopbackPort() {
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    await new Promise((done, fail) => server.close(err => err ? fail(err) : done()));
    return port;
}

export async function launchNativeInterior(build, {cdp=build.hidden, detached=false} = {}) {
    if (cdp && !build.hidden) throw new Error('Visible preview must never open a developer port.');
    if (detached && build.hidden) throw new Error('Hidden test process must be owned by its caller.');
    const profile = mkdtempSync(join(build.base, 'instance-'));
    const home = join(profile,'home'), appData = join(profile,'roaming'), localData = join(profile,'local');
    const appConfig = join(appData,'CandySweet','CaDt-DataLens'), work = join(profile,'workspace');
    const cache = join(profile,'webview');
    for (const dir of [home, appConfig, localData, work, cache]) mkdirSync(dir, {recursive:true});
    writeFileSync(join(appConfig,'onboarding.json'), '{"version":2,"done":true}');
    const port = cdp ? await freeLoopbackPort() : undefined;
    const unique = 'cadt-interior-' + profile.split(/[\\/]/).slice(-2).join('-');
    const env = {...process.env, APPDATA:appData, LOCALAPPDATA:localData, USERPROFILE:home, HOME:home,
        HTTP_PROXY:'http://127.0.0.1:1', HTTPS_PROXY:'http://127.0.0.1:1', ALL_PROXY:'http://127.0.0.1:1', NO_PROXY:'localhost,127.0.0.1,::1',
        FRONTEND_DEVSERVER_URL:'', CADT_UNIQUE_ID:unique, CADT_WEBVIEW_DATA_DIR:cache, CADT_CDP_PORT:port ? String(port) : ''};
    const child = spawn(build.exe, ['--harness'], {cwd:work, env, windowsHide:true, detached, stdio:'ignore'});
    await once(child,'spawn');
    if (detached) child.unref();
    return {profile, appData, cache, unique, port, child};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const args = process.argv.slice(2);
    if (args.length !== 1 || !['--launch','--hidden-build','--offscreen-build'].includes(args[0])) {
        console.error('用法: node frontend/lab/interior/native-build.mjs --launch');
        process.exitCode = 2;
    } else {
        try {
            const build = buildNativeInterior({hidden:args[0] !== '--launch',offscreenCapture:args[0] === '--offscreen-build'});
            if (build.hidden) console.log(build.exe);
            else {
                await launchNativeInterior(build, {detached:true});
                console.log('独立试验窗口已启动。原 DataLens、已有配置和工作区均未切换。');
            }
        } catch (e) {
            console.error(e.message);
            process.exitCode = 1;
        }
    }
}
