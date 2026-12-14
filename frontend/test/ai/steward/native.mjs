// Local-only, temporary Wails/WebView2 fixture, opted into explicitly.
import {build} from 'esbuild';
import {execFileSync} from 'node:child_process';
import {copyFileSync,mkdirSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join,resolve,dirname,basename} from 'node:path';
import {tmpdir} from 'node:os';

export async function nativeFixture(bootstrap,frontend,env){
    if(process.platform!=='win32')throw new Error('WebView2 requires Windows');
    const tmp=mkdtempSync(join(tmpdir(),'cadt-steward-native-'));
    const site=join(tmp,'site');
    const src=`
        import {loadWailsRuntime,createBackendProxy} from './src/core/wails-runtime.ts';
        const ready=loadWailsRuntime().then(rt=>createBackendProxy(rt.Call));
        window.requestFixture=async raw=>(await ready).StewardCommand(raw);
        ${bootstrap}
        async function check(){
            const api=await ready;
            const read=async()=>JSON.parse(await api.StewardCommand('{"op":"snapshot"}'));
            const q=s=>document.querySelector(s);
            const expect=async (pred,label)=>{
                for(let i=0;i<70;i++){
                    if(await pred())return;
                    await new Promise(r=>setTimeout(r,90));
                }
                throw new Error(label+': '+document.body.innerText.slice(0,260));
            };
            try{
                const first=await read();
                if(first.owner==='left'){
                    if(!first.models?.length)throw Error('no mock route');
                    await api.StewardCommand(JSON.stringify({op:'bind',revision:first.revision,value:first.models[0].key}));
                    q('.st-sidebar-entry').click();
                    await expect(()=>q('.st-empty'),'empty');
                    const input=q('.st-compose textarea');
                    input.value='hello';
                    input.dispatchEvent(new Event('input',{bubbles:true}));
                    input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
                }
                await expect(async()=>(await read()).tasks?.[0]?.answer==='native mock','shared task');
                if(window.tabCount())window.closeDot();
                q('.st-sidebar-entry').click();
                await expect(()=>q('.st-answer')?.textContent.trim()==='native mock','reopen');
                await expect(()=>['.st-sidebar-entry','.st-capsule'].every(s=>q(s+' .st-mascot-image')?.naturalWidth>0),'portrait');
                q('.st-sidebar-entry').click();
                if(window.tabCount()!==1)throw Error('duplicate');
                await api.FixtureDone(first.owner);
            }catch(e){await api.FixtureDone(String(e))}
        }
        check();`;
    try{
        mkdirSync(site);
        mkdirSync(join(site,'brand'));
        copyFileSync(join(frontend,'public/brand/mascot.png'),join(site,'brand/mascot.png'));
        writeFileSync(join(site,'index.html'),'<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/ui.css"></head><body><aside id="ai-sessions-panel"><div class="sb-head">AI</div></aside><aside id="ai-panel"></aside><main id="sample"></main><script type="module" src="/ui.js"></script></body></html>');
        await build({absWorkingDir:frontend,stdin:{contents:src,resolveDir:frontend,loader:'ts'},bundle:true,format:'esm',outfile:join(site,'ui.js'),platform:'browser'});
        const bin=join(tmp,'dot-ui.exe');
        execFileSync('go',['build','-o',bin,'./test/ai/steward/testdata/main_windows.go'],{cwd:frontend,env,windowsHide:true,stdio:'inherit'});
        execFileSync(bin,[tmp],{cwd:tmp,env:{...env,LOCALAPPDATA:join(tmp,'local'),APPDATA:join(tmp,'profile')},windowsHide:true,stdio:'inherit',timeout:50000});
    }finally{
        if(dirname(resolve(tmp))===resolve(tmpdir())&&basename(tmp).startsWith('cadt-steward-native-')){
            try{rmSync(tmp,{recursive:true,force:true,maxRetries:4})}catch{console.warn('Temporary WebView2 profile still locked')}
        }
    }
}
