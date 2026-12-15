// Opt-in hidden WebView2 test. Compile the isolated host in a private temporary directory,
// without rebuilding or launching the user's application.
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';

export async function runNative(root, base) {
    const go = join(root, 'test/smoke/testdata/widget_windows.go');
    const bin = join(base, 'fixture.exe');
    const opts = {windowsHide:true,timeout:60000,encoding:'utf8'};
    execFileSync('go',['build','-o',bin,go],{...opts, cwd:root, env:{...process.env,GOPROXY:'off',GOWORK:'off'}});
    for (const [name,n] of [['one',1],['two',2]]) {
        const log = execFileSync(bin,[name],{...opts, cwd:base, env:{...process.env,LOCALAPPDATA:join(base,'local'),APPDATA:join(base,'profile')}});
        console.log(log);
        const results = log.split(/\r?\n/).filter(l => l.startsWith('WIDGET_RESULT ')).map(l => JSON.parse(l.slice('WIDGET_RESULT '.length)));
        if (results.length!==n || results.some(r => !r.ok)) throw new Error('Native widget check failed: '+name);
    }
}
