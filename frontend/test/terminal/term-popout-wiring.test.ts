// 终端弹出窗口接线护栏：tab 菜单入口、事件归属切换与收回路径三处必须同时存在。
// 机制（见 docs/finished-plans/window-geometry-memory.md 同批记录）：
// 主窗口 PopOutTerminal → 弹出窗口 attachResumedTermSession（切 owner + 环形缓冲回放）
// → 弹出窗口关闭时 Go 广播 term-popout-closed 指定交还目标 → 主窗口接回页签。
import {readImpls} from '../_helpers/src-read.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const sessionsSrc = readFileSync(fileURLToPath(new URL('../../src/terminal/terminal-sessions.ts', import.meta.url)), 'utf8');
// term-popout-closed 的订阅自 起在 shell/terminal-events.ts
const mainSrc = readImpls(['main', 'terminal-events']);
const devSrc = readFileSync(fileURLToPath(new URL('../../src/shell/windows/dev-window-modes.ts', import.meta.url)), 'utf8');
const bridgeSrc = readFileSync(fileURLToPath(new URL('../../src/bridge/bridge-ui.ts', import.meta.url)), 'utf8');
const scopeSrc = readFileSync(fileURLToPath(new URL('../../src/core/event-scope.ts', import.meta.url)), 'utf8');

test('终端页签菜单提供「在独立窗口打开」且走 PopOutTerminal', () => {
    assert.match(sessionsSrc, /'在独立窗口打开'/);
    assert.match(sessionsSrc, /popOutTermSession\(id\)/);
    const fn = sessionsSrc.slice(sessionsSrc.indexOf('async function popOutTermSession'));
    assert.match(fn, /backend\.PopOutTerminal/);
    assert.match(fn, /removeTermSession\(id\)/, '弹出成功后本窗口卸掉页签');
});

test('接回路径：切事件归属 + TermRead 快照回放，且不允许漏掉暂存清理', () => {
    const fn = sessionsSrc.slice(sessionsSrc.indexOf('async function attachResumedTermSession'));
    assert.match(fn, /RegisterEventOwner\('term', id\)/);
    assert.match(fn, /TermRead\(id, TERM_REPLAY_CHARS, -1\)/);
    assert.match(fn, /discardPendingTermOut\(id\)/, '快照已覆盖暂存期，不清会双写');
    assert.match(fn, /await awaitHandoff\(\(\) => deps.backend.RegisterEventOwner/);
    assert.match(fn, /stream.start\(replay.text/);
    assert.match(fn, /resumeStreams.get\(id\) !== stream/, '已取消的慢回包不得重建旧页签');
    assert.match(fn, /throw error/, '注册或读取失败不能伪装为接管成功');
});

test('弹出/接回保留页签标签（「本地」不漂移成 Shell 名）', () => {
    assert.match(sessionsSrc.replace(/\s+/g, ''), /popoutLabels\.set\(id,\{label:s\.customName\|\|s\.defaultLabel,custom:!!s\.customName,aiSessionId:s\.aiSessionId\}\)/,
        '弹出时记住页签名（含自定义名）');
    assert.match(sessionsSrc, /const remembered = popoutLabels\.get\(id\);/);
    assert.match(sessionsSrc, /label: remembered && remembered\.label/);
    assert.match(sessionsSrc, /popoutLabels\.delete\(id\);/);
});

test('主窗口监听 term-popout-closed 并按 target 接回', () => {
    const start = mainSrc.indexOf("appEvents.onApp('term-popout-closed'");
    assert.ok(start >= 0, 'main.js 缺少 term-popout-closed 处理器');
    const body = mainSrc.slice(start, start + 1050);
    assert.match(body, /d\.target !== self/, '只接自己被指定的会话');
    assert.match(body, /attachResumedTermSession/);
    assert.match(scopeSrc, /'term-popout-closed': 'app'/, '事件必须登记进 event-scope');
});

test('终端独立窗口启动走 terminal-only 分支', () => {
    assert.match(bridgeSrc, /await deps\.terminalWindowMode/);
    assert.match(bridgeSrc, /deps\.startTerminalWindowMode\(\)/);
    const fn = devSrc.slice(devSrc.indexOf('async function startTerminalWindowMode'));
    assert.match(fn, /terminal-only/, '必须打 terminal-only 形态标记');
    assert.match(fn, /GetStartupTermID/);
    assert.match(fn, /attachResumedTermSession/);
});

// Capture window covers delayed registration, a snapshot in flight and late event delivery.
test('接管：重叠、延迟、乱序和 UTF-8 边界均只写一次；并行会话不串流', async () => {
    const {handoffOutput} = await import('../../src/terminal/session/term-handoff.ts');
    const b = (s: string) => new TextEncoder().encode(s).length;
    const labels = Array.from({length: 180}, (_, i) => i + '林\n');
    const pos = [0];
    for (const row of labels) pos.push(pos.at(-1)! + b(row));
    for (let round = 0; round < 2; round++) {
        let out = '', issue = '';
        const h = handoffOutput((s: string) => {out += s;}, (s: string) => {issue = s;});
        const send = (n: number) => h.push(labels[n], pos[n + 1]);
        [35, 48, 49, 53, 52, 51].forEach(send);
        h.start(labels.slice(20, 50).join(''), pos[50]);
        [38, 50, 50, 52, 51].forEach(send);
        for (let k = 54; k < 180; k+=2) {send(k+1); send(k);}
        assert.equal(out, labels.slice(20).join(''));
        assert.equal(issue, '');
    }
});
test('接管缓冲有硬限，不能静默丢弃缺口，也不能无限积攒乱序片段', async () => {
    const {handoffOutput} = await import('../../src/terminal/session/term-handoff.ts');
    const faults: string[] = [];
    const h = handoffOutput(() => {}, m => faults.push(m), 30, 4);
    h.start('0', 1);
    for (let i = 2; i < 100; i++) h.push(String(i % 10), i+1);
    assert.equal(faults.length, 1);
});

test('永久缺口与仅收到 exit 的空闲会话只报一次；卸载取消超时',async () => {
    const {handoffOutput, awaitHandoff} = await import('../../src/terminal/session/term-handoff.ts');
    let faults=0, renders=0;
    const make=()=>handoffOutput(()=>{},()=>{faults++;},512,32,8);
    const a=make(), b=make(), c=make();
    for(const h of [a,b,c]) h.start('',0);
    a.push('3',3); b.endAt(5,()=>{renders++;}); c.push('3',3); c.dispose();
    const signal=new AbortController();
    await assert.rejects(awaitHandoff(()=>new Promise(()=>{}),signal.signal,8),/超时/);
    const work=awaitHandoff(()=>new Promise(()=>{}),signal.signal,5000);
    signal.abort(); await assert.rejects(work,/取消/);
    await new Promise(r=>setTimeout(r,20));
    assert.equal(faults,2); assert.equal(renders,0);
});

test('接管拒绝和读失败不建视图；同时请求只注册一次，销毁后迟到回包不挂回去',async () => {
    const {createTerminalSessions}=await import('../../src/terminal/terminal-sessions.ts');
    const go = async () => {};
    const ui={sessions:new Map(),order:[],activeId:''};
    let reg=0,reads=0, mode:'register-fail'|'read-fail'|'hold'='register-fail';
    let unblock: (() => void) | undefined;
    let touched: (() => void) | undefined;
    const reached=new Promise<void>(resolve=>{touched=resolve;});
    const sessions=createTerminalSessions({terminalUI:ui,detached:true,rt:{},els:{},settings:{},TERM_SHELL_LABELS:{},
        termTheme:()=>({}),ctxMenu:{open(){}},copyText(){},flash(){},toggleTerminalPanel(){},
        backend:{GetClipboardText:go,TermCreate:go,TermWrite:go,TermResize:go,TermClose:go,PopOutTerminal:go,TermShells:go,
            async RegisterEventOwner(){reg++;if(mode==='register-fail')throw Error('registration refused');},
            async TermRead(){reads++;if(mode==='read-fail')throw Error('read refused');
                touched?.();await new Promise<void>(resolve=>{unblock=resolve;});return {text:'late',bytes:4,shell:'cmd'};}}});
    await assert.rejects(sessions.attachResumedTermSession('T',''),/registration refused/);assert.equal(reads,0);
    mode='read-fail';await assert.rejects(sessions.attachResumedTermSession('T',''),/read refused/);
    mode='hold';const one=sessions.attachResumedTermSession('T',''),two=sessions.attachResumedTermSession('T','');
    const rejected=Promise.all([assert.rejects(one,/取消/),assert.rejects(two,/取消/)]);
    await reached; sessions.disposeDetached();unblock?.();await rejected;
    assert.equal(reg,3);assert.equal(reads,2);assert.equal(ui.sessions.size,0);
});

test('独立视图的 Ctrl+C / Ctrl+Shift+V 使用真键盘分类、假剪贴板；菜单字号变动不触及系统',async t=>{
    const {createTerminalSessions}=await import('../../src/terminal/terminal-sessions.ts');
    const saved=['window','document'].map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)] as const);
    t.after(()=>{for(const [k,d] of saved){if(d)Object.defineProperty(globalThis,k,d);else Reflect.deleteProperty(globalThis,k);}});
    class El{dataset: Record<string,string>={};style={};classList={toggle(){}};textContent='';children:El[]=[];
        appendChild(e:El){this.children.push(e);return e;}append(...e:El[]){this.children.push(...e);}addEventListener(){}remove(){}}
    let selected=true,writes=0,pasted='',copied='',fits=0,disposals=0,focus=0;
    let handler:((ev:{type:string;key:string;ctrlKey:boolean;shiftKey:boolean;altKey:boolean;metaKey:boolean})=>boolean)|undefined;
    class Xterm{cols=80;rows=24;loadAddon(){}open(){}onData(){}focus(){focus++;}
        write(){writes++;}getSelection(){return '合成选区';}hasSelection(){return selected;}paste(s:string){pasted=s;}
        attachCustomKeyEventHandler(f:NonNullable<typeof handler>){handler=f;}dispose(){disposals++;}}
    class Fit{fit(){fits++;}}
    Object.defineProperty(globalThis,'window',{value:{Terminal:Xterm,FitAddon:{FitAddon:Fit}},configurable:true});
    Object.defineProperty(globalThis,'document',{value:{createElement:()=>new El(),getElementById:()=>new El()},configurable:true});
    const go=async()=>{};
    const ui={sessions:new Map(),order:[],activeId:''};
    const s=createTerminalSessions({terminalUI:ui,detached:true,rt:{},els:{},settings:{},TERM_SHELL_LABELS:{},
        termTheme:()=>({}),ctxMenu:{open(){}},copyText(v){copied=v;},flash(){},toggleTerminalPanel(){},
        backend:{GetClipboardText:async()=>'合成粘贴',TermWrite:go,TermResize:go,TermCreate:go,TermClose:go,PopOutTerminal:go,
          TermShells:go,RegisterEventOwner:go,TermRead:async()=>({text:'1',bytes:1,shell:'cmd'})}});
    const item=await s.attachResumedTermSession('id','cmd');assert.ok(item&&handler);
    const k=(key:string,shiftKey=false)=>handler!({type:'keydown',key,ctrlKey:true,shiftKey,metaKey:false,altKey:false});
    assert.equal(k('c'),false);assert.equal(copied,'合成选区');selected=false;assert.equal(k('c'),true);
    assert.equal(k('v',true),false);await new Promise(resolve=>setTimeout(resolve,0));assert.equal(pasted,'合成粘贴');
    s.fitActiveTerm();assert.ok(fits>=2);s.disposeDetached();assert.equal(disposals,1);assert.equal(writes,1);
    const prior=focus;await new Promise(resolve=>setTimeout(resolve,95));assert.equal(focus,prior,'销毁后没有定时器抢焦点');
});
