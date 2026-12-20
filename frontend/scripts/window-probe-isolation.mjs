// 通知/HKCU Run/全局热键都属于当前 Windows 账号，不随 APPDATA 隔离。只接受专用 builder 的三个覆盖文件。
import {readFileSync,realpathSync} from 'node:fs';
import {basename,dirname,resolve,relative} from 'node:path';

export function checkProbeIsolation(exe) {
    const parent=dirname(realpathSync(exe)),base=basename(exe,'.exe'),prefix=resolve(parent,base);
    const entries=Object.entries(JSON.parse(readFileSync(prefix+'.overlay.json','utf8')).Replace||{});
    const expected=[
        ['internal/notify/notify_windows.go','.notify.txt',['toastIconPath(deps.IconID)','window boot probe: toast disabled']],
        ['main.go','.main.txt',['if false { return autostart.Reconcile(app.autoStartService) }; return nil']],
        ['window_aux.go','.aux.txt',['func (a *App) registerGlobalHotkeys() {\n return // sandbox: no global keyboard registration']],
    ];
    for(const [source,suffix,guards] of expected){
        const matches=entries.filter(([from,to])=>typeof to==='string' && resolve(to)===prefix+suffix
            && from.replaceAll('\\','/').endsWith('/'+source));
        if(matches.length!==1)throw Error('隔离构建缺少独占覆盖：'+source);
        const [from,to]=matches[0],rel=relative(parent,realpathSync(from));
        if(rel.startsWith('..')||resolve(parent,rel)!==realpathSync(from)||realpathSync(to)!==prefix+suffix)throw Error('隔离路径不是本沙箱：'+source);
        const content=readFileSync(to,'utf8').replaceAll('\r\n','\n');
        if(!guards.every(s=>content.includes(s)))throw Error('隔离构建覆盖失效：'+source);
    }
}
