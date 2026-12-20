// node frontend/scripts/build-window-probe.mjs <沙箱源码目录> <名称> [monitor-legacy|monitor-standalone]。
// 沙箱需先构建好前端和 syso；A/B 必须显式选监控入口，省略则同正式构建默认。
// 业务根与 WebView profile 不隔离 HKCU。测试构建隔离通知、自启动及全局热键，保留图标渲染耗时。
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {dirname,join,relative,resolve} from 'node:path';
import {FRONTEND_ROOT} from '../test/smoke/smoke-harness.mjs';

const cwd=realpathSync(process.argv[2]);
const name=process.argv[3];
const parent=dirname(cwd);
const dir=relative(realpathSync(resolve(FRONTEND_ROOT,'../.cadt/tmp')),parent);
if (!/^sandbox-[\w-]+$/.test(dir) || !name || !/^[\w-]+$/.test(name)) throw Error('仅限隔离构建');
const file=join(cwd,'internal/notify/notify_windows.go');
const src=readFileSync(file,'utf8').replaceAll('\r\n','\n');
const prepare='func Prepare(ctx context.Context, deps Deps) {\n    _ = toastIconPath(deps.IconID)\n}';
const disabled='func (nt *Notifier) NotifySystemToast(title string, body string, payload string, silent bool) error {\n    return fmt.Errorf("window boot probe: toast disabled")\n}';
const patched=src.replace(/^func Prepare\(ctx context\.Context, deps Deps\) \{[\s\S]*?^\}/m,prepare)
    .replace(/^func \(nt \*Notifier\) NotifySystemToast\([^\n]+\{[\s\S]*?^\}/m,disabled);
if(!patched.includes(prepare) || !patched.includes(disabled) ||
   (patched.match(/\b(?:registerToastActivation|ensureToastAppID)\(/g)||[]).length!==2) throw Error('通知入口已变化，检查隔离逻辑');
const prefix=join(parent,name);
if (existsSync(prefix+'.exe') || existsSync(prefix+'.exe.probe')) throw Error('测试构建必须使用新名称');
const write=(suffix,data)=>writeFileSync(prefix+suffix,data,{flag:'wx'});
write('.notify.txt',patched);
// APPDATA 隔离并不能隔离真实 HKCU 或系统级热键。仅在沙箱源码覆盖这两个入口，并严格核对锚点。
const main=join(cwd,'main.go'),aux=join(cwd,'window_aux.go');
function replaceOnce(file,token,replacement){
    const text=readFileSync(file,'utf8').replaceAll('\r\n','\n');
    if(text.split(token).length!==2)throw Error('隔离锚点不唯一：'+file);
    return text.replace(token,replacement);
}
const auto='if err := autostart.Reconcile(app.autoStartService);';
write('.main.txt',replaceOnce(main,auto,'if err := (func() error { if false { return autostart.Reconcile(app.autoStartService) }; return nil })();'));
const reg='func (a *App) registerGlobalHotkeys() {';
write('.aux.txt',replaceOnce(aux,reg,reg+'\n return // sandbox: no global keyboard registration\n'));
write('.overlay.json',JSON.stringify({Replace:{[file]:prefix+'.notify.txt',[main]:prefix+'.main.txt',[aux]:prefix+'.aux.txt'}}));
const monitorRoute = process.argv[4] === 'monitor-legacy' ? 'legacy' :
    process.argv[4] === 'monitor-standalone' ? 'standalone' : '';
const monitorFlag = monitorRoute ? ' -X datalens/internal/windowreg.monitorBootRoute=' + monitorRoute : '';
execFileSync('go',['build','-overlay',prefix+'.overlay.json','-tags','production','-trimpath','-buildvcs=false',
    '-ldflags=-w -s -H windowsgui' + monitorFlag,'-o',prefix+'.exe','.'],{cwd,windowsHide:true,stdio:'inherit'});
write('.exe.probe',createHash('sha256').update(readFileSync(prefix+'.exe')).digest('hex'));
