// Build only in a copied, disposable source; never run either binary here.
// Usage: node frontend/scripts/build-terminal-window-probes.mjs .cadt/tmp/sandbox-p2/source runId
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,realpathSync,existsSync,unlinkSync} from 'node:fs';
import {basename,dirname,join,relative,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {terminalProbeVariants} from './window-probe-terminal-routes.mjs';
import {checkProbeIsolation} from './window-probe-isolation.mjs';

const home=fileURLToPath(new URL('../../',import.meta.url)),cwd=realpathSync(process.argv[2]);
const parent=dirname(cwd),run=process.argv[3];
if(!/^sandbox-[\w-]+$/.test(relative(realpathSync(resolve(home,'.cadt/tmp')),parent))||
   !/^[\w-]+$/.test(run)||existsSync(join(cwd,'.git'))||basename(cwd)!=='source')throw Error('需隔离源码与新批次名');
const file=join(cwd,'window_factory.go'),marker=join(parent,'building-terminal-pair.lock');
if(realpathSync(file)!==file)throw Error('不接受指向工作区的链接');
const original=readFileSync(file,'utf8'),variants=terminalProbeVariants(original);
const builder=fileURLToPath(new URL('./build-window-probe.mjs',import.meta.url));
const verifyNames=['A'+run,'B'+run];
if(verifyNames.some(n=>['.exe','.exe.probe','.overlay.json','.notify.txt'].some(s=>existsSync(join(parent,n+s)))))throw Error('批次已存在');
writeFileSync(marker,run,{flag:'wx'});
try{
    for(const [i,name] of verifyNames.entries()){
        writeFileSync(file,variants[i]);
        execFileSync(process.execPath,[builder,cwd,name],{stdio:'inherit',windowsHide:true});
        checkProbeIsolation(join(parent,name+'.exe'));
    }
}finally{
    writeFileSync(file,original);
    unlinkSync(marker);
}
