// Opt-in hidden WebView2 test. Compile the isolated host in a private temporary directory,
// without rebuilding or launching the user's application.
// "one" / "two": hidden windows (cards must not activate in the background).
// "visible": one rendered window placed off-screen and off the taskbar; the runtime probe
// needs a real sandboxed iframe, and loading one in a hidden window is unreliable.
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';

export async function runNative(root, base) {
    const go = join(root, 'test/smoke/testdata/widget_windows.go');
    const bin = join(base, 'fixture.exe');
    const opts = {windowsHide:true,timeout:120000,encoding:'utf8'};
    execFileSync('go',['build','-o',bin,go],{...opts, cwd:root, env:{...process.env,GOPROXY:'off',GOWORK:'off'}});
    for (const [name,n] of [['one',1],['two',2],['visible',1]]) {
        const log = execFileSync(bin,[name],{...opts, cwd:base, env:{...process.env,LOCALAPPDATA:join(base,'local'),APPDATA:join(base,'profile')}});
        console.log(log);
        const results = log.split(/\r?\n/).filter(l => l.startsWith('WIDGET_RESULT ')).map(l => JSON.parse(l.slice('WIDGET_RESULT '.length)));
        if (results.length!==n || results.some(r => !r.ok)) throw new Error('Native widget check failed: '+name);
    }
}
