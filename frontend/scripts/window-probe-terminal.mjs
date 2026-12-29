// Called only after measure-window-boot has verified the disposable Windows profile.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';

export async function runTerminalProbe({main, cwd, targets, until, attachPage, record, warm, privateBytes}) {
    // APPDATA does not isolate cmd.exe AutoRun. Check value names only; never
    // inspect or execute the user's command, including in newly added fixtures.
    execFileSync('powershell.exe',['-NoProfile','-Command',
        "$ErrorActionPreference='Stop';foreach($r in @('HKCU:','HKLM:')){ $k=Join-Path $r 'Software\\Microsoft\\Command Processor'; if((Test-Path $k) -and ((Get-Item $k).GetValueNames() -contains 'AutoRun')){throw 'cmd AutoRun exists; use an isolated Windows account'} }"],{windowsHide:true});
    const q = JSON.stringify;
    // Create a private shell. No clipboard, real shell history or user workspace is read.
    const base = await main.evaluate("window.__backend.TermCreate(100,36,'cmd',"+q(cwd)+")");
    const id=q(base.id), marker='P2-' + Math.random().toString(36).slice(2);
    await main.evaluate("window.__backend.TermWrite("+id+", "+q('echo '+marker+'-START\r')+")");
    await main.waitFor("window.__backend.TermRead("+id+",20000,-1).then(x=>x.text.includes("+q(marker+'-START')+"))");
    const behavior=!!process.env.BOOT_TERMINAL_BEHAVIOR;
    const times = behavior?3:1+Number(process.argv[3] || 0);
    let handedBack=false;
    for (let i=0;i<times;i++){
        const previous=new Set((await targets()).map(t=>t.id)), at=Date.now();
        if (!handedBack) await main.evaluate(behavior? "Promise.all(Array.from({length:4},()=>window.__backend.PopOutTerminal("+id+")))":"window.__backend.PopOutTerminal("+id+")");
        else {
            // Real tab menu after the first handback; use the exact product command.
            await main.evaluate("document.querySelector('#term-tabs .term-tab.active').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:150,clientY:150}))");
            await main.waitFor("[...document.querySelectorAll('.menu-item')].find(b=>b.textContent.includes('在独立窗口打开'))");
            await main.evaluate("[...document.querySelectorAll('.menu-item')].find(b=>b.textContent.includes('在独立窗口打开')).click()");
        }
        const target=await until(async()=>(await targets()).find(t=>!previous.has(t.id)));
        const view=await attachPage(target);
        try {
            const ready=await view.waitFor("(()=>{const t=document.querySelector('#term-body .xterm-helper-textarea');const e=document.querySelector('.aux-window-head,#term-window-head');if(!t||!e||!e.getBoundingClientRect().height) return false;return {at:Date.now(),url:location.pathname};})()",{timeoutMs:10000,intervalMs:12});
            const frame=await view.evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>{const b=document.querySelector('[aria-label=收回主窗口]');if(!b){r({hit:false});return;}const x=b.getBoundingClientRect();r({at:Date.now(),hit:b.contains(document.elementFromPoint(x.left+x.width/2,x.top+x.height/2))});})))");
            assert.ok(frame.hit,'收回按钮不可用');
            // Probe a genuine user input path and compare the retained stream with this PTY's unique marker.
            const typed=marker+'-INPUT-'+i;
            await view.evaluate("document.querySelector('#term-body .xterm-helper-textarea').focus()");
            await view.insertText('echo '+typed);
            await view.pressKey('Enter',{code:'Enter',virtualKeyCode:13});
            await main.waitFor("window.__backend.TermRead("+id+",20000,-1).then(x=>x.text.split("+q(typed)+").length>=3)",{timeoutMs:5000});
            const inputMs=Date.now()-at;
            const metrics=await view.evaluate("({bytes:performance.getEntriesByType('resource').reduce((n,r)=>n+r.decodedBodySize,0),resources:performance.getEntriesByType('resource').map(e=>new URL(e.name).pathname),chars:document.querySelector('#term-body')?.textContent.length})");
            const scene=i?'reopen':warm?'warm':'cold';
            record({scene,mode:'terminal',url:ready.url,readyMs:ready.at-at,inputMs,frameMs:frame.at-at,bytes:metrics.bytes,
                resources:i?undefined:metrics.resources,privateBytes:privateBytes(),id:base.id});
            if(behavior && i===0) {
                const before = await view.evaluate('({w:innerWidth,h:innerHeight})');
                await view.evaluate("import('/wails/runtime.js').then(m=>m.Window.SetSize("+Math.max(700,before.w-82)+","+Math.max(450,before.h-68)+"))");
                await view.waitFor('innerWidth!=='+before.w+' || innerHeight!=='+before.h);
                assert.equal((await targets()).filter(t=>!previous.has(t.id)).length,1,'同一 PTY 建了多个窗');
            }
            if (behavior && i===1 && ready.url==='/terminal.html') {
                const prompt = '[role="dialog"][aria-label="结束会话"]';
                const cancel = prompt+' .dialog-footer button:first-child';
                await view.evaluate("document.querySelector('[aria-label=结束终端会话]').focus()");
                await view.click('[aria-label=结束终端会话]');
                await view.waitFor("document.activeElement===document.querySelector("+q(cancel)+") && document.querySelector("+q(prompt)+").offsetHeight>0 && document.querySelector('#term-shell').inert");
                await view.pressKey('Escape',{code:'Escape',modifiers:8,virtualKeyCode:27});
                await view.waitFor('!!document.querySelector('+q(prompt)+')');
                await view.pressKey('Escape',{code:'Escape',virtualKeyCode:27});
                await view.waitFor("!document.querySelector("+q(prompt)+") && !document.querySelector('#term-shell').inert && document.activeElement?.getAttribute('aria-label')==='结束终端会话'");
                await view.click('[aria-label=结束终端会话]');
                await view.waitFor('!!document.querySelector('+q(cancel)+')');
                await view.click(cancel);
                await view.waitFor("!document.querySelector("+q(prompt)+") && !document.querySelector('#term-shell').inert");
                await view.pressKey('Escape',{code:'Escape',modifiers:8,virtualKeyCode:27});
            } else if(behavior && i===2) {
                await view.click(ready.url==='/terminal.html'?'[aria-label=结束终端会话]':'[aria-label=关闭会话]');
                if(ready.url==='/terminal.html'){
                    await view.waitFor('document.querySelector("[role=dialog] .dialog-footer button.danger")');
                    await view.click('[role=dialog] .dialog-footer button.danger');
                }
                await until(async()=>!(await targets()).some(t=>t.id===target.id));
                await main.waitFor("window.__backend.TermList().then(ls=>!ls.some(s=>s.id==="+id+"))");
                assert.equal(await main.evaluate("!!document.querySelector('#term-tabs .term-tab.active')"),false);
                record({scene:'terminal-behavior',same:base.id,noDuplicate:true,ended:true});
                break;
            } else if (behavior && i===0 && ready.url==='/terminal.html') {
                // Focus xterm itself: the standalone terminal owns this shortcut locally.
                await view.evaluate("document.querySelector('#term-body .xterm-helper-textarea').focus()");
                await view.pressKey('Escape',{code:'Escape',modifiers:8,virtualKeyCode:27});
            } else await view.click('[aria-label=收回主窗口]');
            await until(async()=>!(await targets()).some(t=>t.id===target.id));
            await main.waitFor("!!document.querySelector('#term-tabs .term-tab.active')",{timeoutMs:6500});
            handedBack=true;
            const sessions=await main.evaluate("window.__backend.TermList()");
            assert.equal(sessions.filter(s=>s.id===base.id && !s.exited).length,1);
        } catch(error) {
            record({scene:'terminal-failed',err:String(error),window:await view.evaluate("({url:location.pathname,text:document.body.innerText.slice(0,320),terms:document.querySelectorAll('.xterm').length})")});
            throw error;
        } finally {view.close();}
    }
    if (process.env.BOOT_MEMORY) {await sleep(5000);record({scene:'closed5',privateBytes:privateBytes()});await sleep(25000);record({scene:'closed30',privateBytes:privateBytes()});}
    if(!behavior) await main.evaluate("window.__backend.TermClose("+id+")");
    else {
        // Two real main windows: remove the origin, then hand back to the surviving main.
        const old=new Set((await targets()).map(t=>t.id));
        await main.evaluate("window.__backend.OpenNewWindow()");
        const backupTarget=await until(async()=>(await targets()).find(t=>!old.has(t.id)));
        const backup=await attachPage(backupTarget);
        try {
            await backup.waitFor('!!window.__backend && !document.documentElement.classList.contains("app-booting")');
            const oldTargets=new Set((await targets()).map(t=>t.id));
            const session=await main.evaluate("window.__backend.TermCreate(100,36,'cmd',"+q(cwd)+")");
            await main.evaluate("window.__backend.PopOutTerminal("+q(session.id)+")");
            const popTarget=await until(async()=>(await targets()).find(t=>!oldTargets.has(t.id)));
            const pop=await attachPage(popTarget);
            try {
                await pop.waitFor('document.querySelector("[aria-label=收回主窗口]")');
                await main.evaluate('setTimeout(()=>void window.__backend.ForceClose(),50)');
                await until(async()=>!(await targets()).some(t=>old.has(t.id)));
                await pop.click('[aria-label=收回主窗口]');
                await backup.waitFor("!!document.querySelector('#term-tabs .term-tab.active')");
                await backup.waitFor("window.__backend.TermList().then(ls=>ls.some(s=>s.id==="+q(session.id)+" && !s.exited))");
                // Actual last-main close in this temporary per-round APPDATA: cancel
                // the close, verify the PTY still runs, then leave it alive for --quit.
                await backup.evaluate("window.__backend.TermWrite("+q(session.id)+","+q("powershell.exe -NoProfile -NonInteractive -Command \"Write-Output ('P2'+'SLEEPING'); Start-Sleep -Seconds 15\"\r")+")");
                await backup.waitFor("window.__backend.TermRead("+q(session.id)+",20000,-1).then(x=>x.text.includes('P2SLEEPING'))");
                await backup.evaluate("window.__backend.SetCloseAction('exit')");
                await backup.evaluate("void import('/wails/runtime.js').then(m=>m.Window.Close())");
                const cancel="[...document.querySelectorAll('button')].find(b=>b.offsetHeight && b.textContent.trim()==='取消')";
                await backup.waitFor(cancel);await backup.evaluate(cancel+".click()");
                await backup.waitFor("window.__backend.TermList().then(ls=>ls.some(s=>s.id==="+q(session.id)+" && !s.exited))");
                record({scene:'terminal-origin-gone',same:session.id,received:true,canceledLastClose:true});
            } finally {pop.close();}
            await backup.evaluate("window.__backend.PopOutTerminal("+q(session.id)+")");
            const quitTarget=await until(async()=>(await targets()).find(t=>t.id!==backupTarget.id));
            const tail=await attachPage(quitTarget);
            try {await tail.waitFor("document.querySelector('[aria-label=收回主窗口]')");}finally{tail.close();}
            record({scene:'terminal-alive-at-quit',id:session.id});
        }finally{backup.close();}
    }
}
