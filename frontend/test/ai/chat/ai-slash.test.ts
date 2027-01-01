// ai-slash 测试：斜杠补全的过滤分组与技能带参调用解析（纯函数，无 DOM）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {AI_COMMANDS} from '../../../src/ai/core/ai-constants.ts';
import {
    createAISlash,
    slashCompletionAt,
    filterSlashCommands,
    filterSlashSkills,
    findSkillBySlashToken,
    slashScrollDelta,
} from '../../../src/ai/chat/ai-slash.ts';
import type {AISlashDeps} from '../../../src/ai/chat/ai-slash.ts';

test('空会话/side，手输只提示且保留草稿，首发后开放', async () => {
    const input = {value:'',dispatchEvent() {}};
    const session = {id:'main',messages:[] as any[]};
    const notes:string[] = [], questions:string[] = [];
    const slash = createAISlash({
        el:{input}, slashState:{open:false,index:0,items:[]}, listSkills:async()=>[],
        workspace:{target:()=>session}, resizeInput:()=>{},
        ui:{updateSendState:()=>{},openSide:(q:string)=>{questions.push(q);return true;}},
        showNote:(text:string)=>notes.push(text),
    } as unknown as AISlashDeps);
    for (const name of ['help','context','clear','model','export','memory','schedule','skill','persona','patch','diff']) {
        assert.equal(await slash.handleSlashText('/'+name),false,name);
    }
    input.value='/side 追问';
    assert.equal(await slash.handleSlashText(input.value),true);
    assert.equal(notes.at(-1),'请先发送一条消息');
    assert.equal(input.value,'/side 追问');
    assert.equal(questions.length,0);
    session.messages.push({role:'user',content:'第一条消息'});
    await slash.handleSlashText(input.value);
    assert.deepEqual(questions,['追问']);
    assert.equal(input.value,'');
});

test('/bridge-send 从输入框投递正文，失败时保留草稿', async () => {
    const input = {value: '/bridge-send dsh-desktop 第一行\n第二行'};
    const sent: string[][] = [];
    const notes: string[] = [];
    const slash = createAISlash({
        bridgeEnabled:()=>true, el: {input}, slashState: {open: false, index: 0, items: []}, listSkills: async () => [],
        ui: {updateSendState: () => {}}, resizeInput: () => {},
        showNote: (text: string) => notes.push(text),
        sendBridgeMessage: async (...args: string[]) => {
            if (args[1] === '失败') throw new Error('信箱已关闭');
            sent.push(args);
        },
    } as unknown as AISlashDeps);
    await slash.handleSlashText(input.value);
    input.value = '/bridge-reply dsh-desktop msg-orig 回复正文';
    await slash.handleSlashText(input.value);
    assert.deepEqual(sent, [['dsh-desktop', '第一行\n第二行', ''], ['dsh-desktop', '回复正文', 'msg-orig']]);
    assert.equal(input.value, '');
    input.value = '/bridge-send dsh-desktop 失败';
    await slash.handleSlashText(input.value);
    assert.equal(input.value, '/bridge-send dsh-desktop 失败');
    assert.match(notes.at(-1) || '', /信箱已关闭/);
});

test('桥接发送及回复使用各自标签会话，标签失效后不得回退到面板',async()=>{
    const sent:string[]=[];
    const panel=createAISlash({bridgeEnabled:()=>true,el:{},ui:{},showNote:()=>{},listSkills:async()=>[],workspace:{target:()=>({id:'a'})},
        sendBridgeMessage:async (_p:string,_c:string,_r:string,session:any)=>{sent.push(session.id);},
    } as unknown as AISlashDeps);
    for(const session of [{id:'b'},{id:'c',sideOf:'a'},null]){
        const input={value:''};
        const local=panel.forSession({target:()=>session,el:{input},slashState:{open:false,index:0,items:[]},
            resizeInput:()=>{},ui:{updateSendState:()=>{}}} as any);
        for(const text of ['/bridge-send desktop hi','/bridge-reply desktop msg hi']){
            input.value=text;
            await local.handleSlashText(text);
        }
    }
    assert.deepEqual(sent,['b','b','c','c']);
});

const SKILLS = [
    {name: 'app-error-log', source: 'workspace-agents', description: '查询生产库错误记录'},
    {name: 'app-local-log', source: 'user-agents', description: '查询本地行为日志包'},
    {name: 'cadt-datalens', source: 'builtin', description: '打开本地数据文件'},
];

test('发送时只消费已注册命令，不为斜杠开头的正文强扫技能', async () => {
    const scans: boolean[] = [];
    const slash = createAISlash({
        el:{input:{value:''}}, slashState:{}, listSkills:async (force:boolean) => {scans.push(force);return SKILLS;},
        addAttachment:()=>assert.fail('未选中技能不能加附件'),
    } as unknown as AISlashDeps);
    for (const text of ['/', '/app', '/usr/local/bin', '//app-error-log', '/未知 参数', '/app-error-log 看一下', '/compactly']) {
        assert.equal(await slash.handleSlashText(text), false);
    }
    assert.deepEqual(scans,[false],'只在初始化预热');
});

function pathFixture(t: import('node:test').TestContext) {
    t.mock.timers.enable({apis:['setTimeout']});
    const noop = () => {};
    const node = () => ({classList:{add:noop, remove:noop}, dataset:{}, append:noop, appendChild:noop,
        addEventListener:noop, querySelector:()=>null, replaceChildren:noop});
    const input = Object.assign(new EventTarget(), {
        value:'请看@file:ma 的定义', selectionStart:10, selectionEnd:10, focus:noop,
        setRangeText(s:string, a:number, b:number) { this.value = this.value.slice(0,a) + s + this.value.slice(b); },
    });
    const files: unknown[] = [];
    const queries: string[] = [];
    const state = {items:[] as Record<string, any>[], open:false, index:0};
    const opts = {
        root:'/repo', session:'s', enabled:true, ask:false, bridge:false,
        files:[{name:'main.go',path:'src/main.go',dir:'src'}],
        directories: async ():Promise<string[]> => ['src/'],
    };
    const original = globalThis.document;
    Object.assign(globalThis, {document:{createElement:node}});
    t.after(() => { if (original) globalThis.document = original; else Reflect.deleteProperty(globalThis,'document'); });
    const slash = createAISlash({
        el:{input, slash:node()}, slashState:state, bridgeEnabled:()=>opts.bridge, listSkills:async()=>SKILLS, positionOverlays:noop,
        workspace:{
            target:()=>({messages:[{role:'user'}],sideChatMode:opts.ask?'ask':'work'}),
            sessionId:()=>opts.session, scopeRoot:()=>opts.root, joinPath:(root:string,path:string)=>root+'/'+path,
            findFiles:async (_root:string,pattern:string)=>{
                queries.push(pattern);
                if (pattern.endsWith('/')) return {files:[], directories:await opts.directories()};
                return {files:opts.files};
            },
        },
        addAttachment:(file:unknown)=>files.push(file),
    } as unknown as AISlashDeps);
    function rich(value:string, end=value.length) {
        return Object.assign(input,{value,selectionStart:end,selectionEnd:end,revision:1,
            entityEnabled:(kind:string)=>kind==='directory' && opts.enabled,
            setSelectionRange(a:number,b:number){this.selectionStart=a;this.selectionEnd=b;},
            pastePlain(s:string){this.setRangeText(s,this.selectionStart,this.selectionEnd);}});
    }
    async function search() {
        slash.updateSlash();
        t.mock.timers.tick(150);
        await new Promise<void>(resolve => setImmediate(resolve));
    }
    return {state, files, queries, opts, input, slash, rich, search};
}

test('@ 仅替换光标处的查询，邮箱及取消的请求不会附加文件', async t => {
    const {state, files, queries, input, slash} = pathFixture(t);
    slash.updateSlash();
    t.mock.timers.tick(150);
    slash.hideSlash();
    await Promise.resolve();
    assert.equal(state.open,false);
    slash.updateSlash();
    t.mock.timers.tick(150);
    await new Promise<void>(resolve=>setImmediate(resolve));
    await slash.runSlashCommand(state.items[0]);
    assert.deepEqual(files,[{kind:'reference',label:'main.go',path:'/repo/src/main.go'}]);
    assert.equal(input.value,'请看 的定义');
    input.value='ab@file:ma';
    slash.updateSlash();
    t.mock.timers.tick(150);
    assert.deepEqual(queries,['*ma*','*ma*']);
});

test('@ 独立匹配空目录、空格中文和嵌套路径，原位只写相对路径', async t => {
    const {state, files, queries, opts, input, slash, rich, search} = pathFixture(t);
    opts.files = [];
    for (const [query, pattern, path, expected] of [
        ['@dir:sr', '*sr*/', 'src/', 'src/'],
        ['@dir:空', '*空*/', 'src/空 目录/', '"src/空 目录/"'],
        ['@dir:"src\\空 目', '**src/空 目*/', 'src/空 目录/', '"src/空 目录/"'],
        ['@dir:"src/空 目录/"', '**src/空 目录/', 'src/空 目录/', '"src/空 目录/"'],
    ]) {
        rich('看'+query+' 后文', 1+query.length);
        opts.directories = async () => ['../outside/', 'src/../', '/absolute/', 'D:/path/', 'file', path];
        await search();
        assert.equal(queries.at(-1), pattern);
        assert.deepEqual(state.items.map(row => row.name), [path]);
        assert.equal(state.items[0].directory, true);
        await slash.runSlashCommand(state.items[0]);
        assert.equal(input.value, '看'+expected+' 后文');
        assert.equal(state.open, false);
    }
    assert.equal(files.length, 0, '目录不作为文件附件读取');
});

test('@ 前缀只作静态筛选；文件和目录分别查询，不推导父目录，失败不回退到文件', async t => {
    const {state, files, queries, opts, slash, rich, search} = pathFixture(t);
    for(const text of ['@','@f','@dir','@ma','@unknown:ma']) {
        rich(text);await search();
        assert.deepEqual(queries,[]);
        assert.deepEqual(state.items.map(row=>row.name),text==='@'?['@file:','@dir:']:text==='@f'?['@file:']:text==='@dir'?['@dir:']:[]);
    }
    rich('@file:ma');
    opts.files = Array.from({length:16}, (_, i) => ({name:`ma${i}.go`,path:`main/ma${i}.go`,dir:'main'}));
    opts.directories = async()=>Array.from({length:12}, (_, i) => `ma${i}/`);
    await search();
    assert.deepEqual(queries,['*ma*']);
    assert.deepEqual(state.items.map(row=>row.name),opts.files.map(f=>f.name));
    await slash.runSlashCommand(state.items[0]);
    assert.deepEqual(files,[{kind:'reference',label:'ma0.go',path:'/repo/main/ma0.go',inlineRange:{anchor:0,focus:8}}]);
    rich('@dir:ma');await search();
    assert.deepEqual(queries,['*ma*','*ma*/']);
    assert.equal(state.items.length,6);assert.ok(state.items.every(row=>row.directory));
    opts.directories=async()=>[];await search();assert.equal(state.items.length,0);
    const warn=t.mock.method(console,'warn',()=>{});
    opts.directories=async()=>{throw new Error('directory lookup unavailable');};
    await search();assert.equal(warn.mock.callCount(),1);assert.equal(state.items.length,0);
    assert.deepEqual(queries,['*ma*','*ma*/','*ma*/','*ma*/']);
});

test('@ 开关、追问和越界片段限制目录查询，开关关闭后旧结果不可选', async t => {
    const {state, queries, files, opts, slash, rich, search, input} = pathFixture(t);
    rich('@file:ma');
    opts.ask = true;
    await search();
    assert.deepEqual(queries, []);
    opts.ask = false;
    opts.enabled = false;
    await search();
    assert.deepEqual(queries, ['*ma*']);
    assert.equal(state.items.length, 1);
    opts.enabled = true;
    for (const value of ['@', '@dir:../x', '@dir:/x', '@dir:D:\\x', '@dir:'+'x'.repeat(257)]) {
        rich(value);
        await search();
    }
    assert.equal(queries.some(q => q.endsWith('/')), false);
    rich('@dir:sr');
    await search();
    const dir = state.items.find(row => row.directory);
    assert.ok(dir);
    opts.enabled = false;
    await slash.runSlashCommand(dir);
    assert.equal(input.value, '@dir:sr');
    assert.equal(files.length, 0);
});

test('@ 目录请求在途变更根、会话、光标、版本、开关或关闭时不再显示', async t => {
    const {state, opts, slash, rich, search} = pathFixture(t);
    let release: (dirs:string[]) => void;
    opts.directories = () => new Promise(resolve => {release=resolve;});
    for (const reason of ['root','session','cursor','revision','disabled','ask','hide']) {
        opts.enabled = true;
        opts.ask = false;
        const port = rich('@dir:sr');
        await search();
        if (reason==='root') opts.root='/another';
        if (reason==='session') opts.session='s2';
        if (reason==='cursor') port.selectionStart--;
        if (reason==='revision') port.revision++;
        if (reason==='disabled') opts.enabled=false;
        if (reason==='ask') opts.ask=true;
        if (reason==='hide') slash.hideSlash();
        release(['src/']);
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(state.items.some(row => row.directory), false, reason);
        if (reason==='hide') assert.equal(state.open, false);
    }
});

test('filterSlashCommands：按前缀过滤固定指令，大小写不敏感', () => {
    assert.deepEqual(filterSlashCommands(AI_COMMANDS, 'co').map((c) => c.name), ['/compact']);
    assert.deepEqual(filterSlashCommands(AI_COMMANDS, 'CLEAR').map((c) => c.name), []);
    assert.equal(filterSlashCommands(AI_COMMANDS, 'zzz').length, 0);
    assert.equal(filterSlashCommands(AI_COMMANDS, '').length, AI_COMMANDS.length, '空查询 = 全部指令');
});

test('filterSlashSkills：技能名 includes 匹配（/err 命中 app-error-log），大小写不敏感', () => {
    assert.deepEqual(filterSlashSkills(SKILLS, 'err').map((s) => s.name), ['app-error-log']);
    assert.deepEqual(filterSlashSkills(SKILLS, 'APP').map((s) => s.name), ['app-error-log', 'app-local-log']);
    assert.deepEqual(filterSlashSkills(SKILLS, 'cadt').map((s) => s.name), ['cadt-datalens']);
    assert.equal(filterSlashSkills(SKILLS, 'zzz').length, 0);
});

test('斜杠补全使用光标前的局部范围，不把后文当命令参数', () => {
    for (const prefix of ['请用','使用 ','\uFFFC','第一行\n','hello','说明：']) {
        const text=prefix+'/app 后文';
        assert.deepEqual(slashCompletionAt(text,prefix.length+4),{start:prefix.length,end:prefix.length+4,query:'app',commands:false});
    }
    assert.equal(slashCompletionAt('/co',3)?.commands,true);
    assert.equal(slashCompletionAt('/co 后文',3)?.commands,false);
    for (const text of ['https://example.org/a','//','/usr/bin','./src','C:/src','请看 /app 参数','/abc\uFFFC']) {
        assert.equal(slashCompletionAt(text,text.length),null,text);
    }
});

test('findSkillBySlashToken：/技能名 精确命中（大小写不敏感、去前导 /），不命中返回 null', () => {
    assert.equal(findSkillBySlashToken(SKILLS, '/app-error-log').name, 'app-error-log');
    assert.equal(findSkillBySlashToken(SKILLS, '/APP-LOCAL-LOG').name, 'app-local-log');
    assert.equal(findSkillBySlashToken(SKILLS, 'app-local-log').name, 'app-local-log', '无前导 / 也认');
    assert.equal(findSkillBySlashToken(SKILLS, '/workspace'), null, '工作区里的技能不在表里就不命中');
    assert.equal(findSkillBySlashToken(SKILLS, '/app'), null, '前缀不算命中（与补全的 includes 区分）');
    assert.equal(findSkillBySlashToken([], '/anything'), null);
    assert.equal(findSkillBySlashToken(SKILLS, '/'), null);
    assert.equal(findSkillBySlashToken(SKILLS, ''), null);
    assert.equal(findSkillBySlashToken(null, '/app-error-log'), null);
});

// 斜杠补全的方向键滚动跟随：容器（.ai-slash）只滚够让选中行露出来
test('slashScrollDelta：选中行完全可见不滚，被裁在上方贴顶、下方贴底', () => {
    // 桩：只带 top / bottom 两个被测字段，不照抄完整 DOMRect（新建对象也没有真实布局信息）
    const box: any = {top: 100, bottom: 200};
    // 完全可见 → 不动
    assert.equal(slashScrollDelta(box, {top: 100, bottom: 125} as any), 0);
    assert.equal(slashScrollDelta(box, {top: 175, bottom: 200} as any), 0);
    // 露在可视区上方 → 负增量（向上滚回贴顶量）
    assert.equal(slashScrollDelta(box, {top: 60, bottom: 85} as any), -40);
    // 露在下方 → 正增量（向下滚到贴底）
    assert.equal(slashScrollDelta(box, {top: 210, bottom: 235} as any), 35);
    // 缺参 / 空容器 → 不动（补全未渲染时的兜底）
    assert.equal(slashScrollDelta(null, {top: 0, bottom: 10} as any), 0);
    assert.equal(slashScrollDelta(box, null), 0);
});

test('常驻五条命令，信箱开关动态增减桥接命令，技能始终保留', async t => {
    const {input,opts,state,search} = pathFixture(t);
    Object.assign(input,{value:'/',selectionStart:1,selectionEnd:1});
    const names = () => state.items.filter(row=>row.type==='command').map(row=>row.name);
    const base = ['/side','/compact','/plan','/init','/worktree'];
    for (const enabled of [false,true,false]) {
        opts.bridge = enabled;
        await search();
        assert.deepEqual(names().sort(), enabled ? [...base,'/bridge-send','/bridge-reply'].sort() : [...base].sort());
        assert.deepEqual(state.items.filter(row=>row.type==='skill').map(row=>row.name),SKILLS.map(skill=>'/'+skill.name));
    }
});

test('信箱关闭时手输桥接指令不投递、不转发给模型，草稿保留', async () => {
    const input = {value:''};
    const notes:string[] = [];
    const slash = createAISlash({
        el:{input}, bridgeEnabled:()=>false, listSkills:async()=>[],
        showNote:(message:string)=>notes.push(message),
        sendBridgeMessage:async()=>assert.fail('信箱关闭时不能投递'),
    } as unknown as AISlashDeps);
    for (const text of ['/bridge-send desktop hi','/bridge-reply desktop msg hi']) {
        input.value=text;
        assert.equal(await slash.handleSlashText(text),true);
        assert.equal(input.value,text);
    }
    assert.equal(notes.length,2);
});
