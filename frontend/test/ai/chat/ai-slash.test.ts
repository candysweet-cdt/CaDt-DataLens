// ai-slash 测试：斜杠补全的过滤分组与技能带参调用解析（纯函数，无 DOM）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {AI_COMMANDS} from '../../../src/ai/core/ai-constants.ts';
import {
    createAISlash,
    extractSlashArgs,
    filterSlashCommands,
    filterSlashSkills,
    findSkillBySlashToken,
    slashScrollDelta,
    slashSkillInvocation,
} from '../../../src/ai/chat/ai-slash.ts';
import type {AISlashDeps} from '../../../src/ai/chat/ai-slash.ts';

test('/bridge-send 从输入框投递正文，失败时保留草稿', async () => {
    const input = {value: '/bridge-send dsh-desktop 第一行\n第二行'};
    const sent: string[][] = [];
    const notes: string[] = [];
    const slash = createAISlash({
        el: {input}, slashState: {open: false, index: 0, items: []}, listSkills: async () => [],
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

const SKILLS = [
    {name: 'app-error-log', source: 'workspace-agents', description: '查询生产库错误记录'},
    {name: 'app-local-log', source: 'user-agents', description: '查询本地行为日志包'},
    {name: 'cadt-datalens', source: 'builtin', description: '打开本地数据文件'},
];

test('仅完整技能名消费消息，路径和未知命令交给普通发送', async () => {
    const sent: string[] = [];
    const slash = createAISlash({
        el:{input:{value:''}}, slashState:{}, workspace:{sessionId:()=>'s'}, listSkills:async () => SKILLS,
        addAttachment:()=>true, sendComposerMessage:(text:string)=>sent.push(text), showNote:()=>{},
    } as unknown as AISlashDeps);
    for (const text of ['/', '/app', '/usr/local/bin', '//app-error-log', '/未知 参数']) {
        assert.equal(await slash.handleSlashText(text), false);
    }
    assert.equal(await slash.handleSlashText('/app-error-log 看一下'), true);
    assert.deepEqual(sent, ['/app-error-log 看一下']);
});

test('@ 仅替换光标处的查询，邮箱及取消的请求不会附加文件', async t => {
    t.mock.timers.enable({apis:['setTimeout']});
    const noop = () => {};
    const node = () => ({classList:{add:noop, remove:noop}, dataset:{}, append:noop, appendChild:noop,
        addEventListener:noop, querySelector:()=>null});
    const input = Object.assign(new EventTarget(), {
        value:'请看@ma 的定义', selectionStart:5, selectionEnd:5, focus:noop,
        setRangeText(s:string, a:number, b:number) { this.value = this.value.slice(0,a) + s + this.value.slice(b); },
    });
    const files: unknown[] = [];
    const queries: string[] = [];
    const state = {items:[], open:false};
    const original = globalThis.document;
    Object.assign(globalThis, {document:{createElement:node}});
    t.after(() => { if (original) globalThis.document = original; else Reflect.deleteProperty(globalThis,'document'); });
    const slash = createAISlash({
        el:{input, slash:node()}, slashState:state, listSkills:async()=>[], positionOverlays:noop,
        workspace:{
            sessionId:()=>'s', scopeRoot:()=>'/repo', joinPath:(root:string,path:string)=>root+'/'+path,
            findFiles:async (_root:string,pattern:string)=>{
                queries.push(pattern);
                return {files:[{name:'main.go',path:'src/main.go',dir:'src'}]};
            },
        },
        addAttachment:(file:unknown)=>files.push(file),
    } as unknown as AISlashDeps);
    slash.updateSlash();
    t.mock.timers.tick(150);
    slash.hideSlash();
    await Promise.resolve();
    assert.equal(state.open,false);
    slash.updateSlash();
    t.mock.timers.tick(150);
    await Promise.resolve();
    await slash.runSlashCommand(state.items[0]);
    assert.deepEqual(files,[{kind:'reference',label:'main.go',path:'/repo/src/main.go'}]);
    assert.equal(input.value,'请看 的定义');
    input.value='ab@ma';
    slash.updateSlash();
    t.mock.timers.tick(150);
    assert.deepEqual(queries,['*ma*','*ma*']);
});

test('filterSlashCommands：按前缀过滤固定指令，大小写不敏感', () => {
    assert.deepEqual(filterSlashCommands(AI_COMMANDS, 'co').map((c) => c.name), ['/context', '/compact']);
    assert.deepEqual(filterSlashCommands(AI_COMMANDS, 'CLEAR').map((c) => c.name), ['/clear']);
    assert.equal(filterSlashCommands(AI_COMMANDS, 'zzz').length, 0);
    assert.equal(filterSlashCommands(AI_COMMANDS, '').length, AI_COMMANDS.length, '空查询 = 全部指令');
});

test('filterSlashSkills：技能名 includes 匹配（/err 命中 app-error-log），大小写不敏感', () => {
    assert.deepEqual(filterSlashSkills(SKILLS, 'err').map((s) => s.name), ['app-error-log']);
    assert.deepEqual(filterSlashSkills(SKILLS, 'APP').map((s) => s.name), ['app-error-log', 'app-local-log']);
    assert.deepEqual(filterSlashSkills(SKILLS, 'cadt').map((s) => s.name), ['cadt-datalens']);
    assert.equal(filterSlashSkills(SKILLS, 'zzz').length, 0);
});

test('extractSlashArgs：提取 /技能名 之后的参数，大小写不敏感', () => {
    assert.equal(extractSlashArgs('/app-error-log 123', 'app-error-log'), '123');
    assert.equal(extractSlashArgs('/APP-ERROR-LOG 123 多个词', 'app-error-log'), '123 多个词');
    assert.equal(extractSlashArgs('/app-error-log', 'app-error-log'), '', '无参数');
    assert.equal(extractSlashArgs('/app-error-log   ', 'app-error-log'), '', '纯空白当无参数');
    assert.equal(extractSlashArgs('/app 123', 'app-error-log'), '', '首 token 不是完整技能名 → 无参数');
    assert.equal(extractSlashArgs('/compact 保住补丁库', 'app-error-log'), '', '别的命令文本');
    assert.equal(extractSlashArgs('', 'app-error-log'), '');
});

test('extractSlashArgs + filterSlashSkills 组合：带参技能调用的完整解析链', () => {
    const typed = '/app-local-log --list';
    const firstToken = typed.trim().split(/\s+/)[0];
    const hit = filterSlashSkills(SKILLS, firstToken.slice(1).toLowerCase());
    assert.deepEqual(hit.map((s) => s.name), ['app-local-log']);
    const skill = hit[0];
    assert.equal(extractSlashArgs(typed, skill.name), '--list');
});

test('slashSkillInvocation：无参数只发 skill（空文案），带参数连原文一起发', () => {
    // 无参数：立即发送但文案为空串，skill 正文随附件注入、空文案由 startSessionTurn 补占位
    assert.deepEqual(slashSkillInvocation('/app-error-log', 'app-error-log'), {args: '', textToSend: ''});
    assert.deepEqual(slashSkillInvocation('/APP-ERROR-LOG   ', 'app-error-log'), {args: '', textToSend: ''});
    // 带参数：原文（含 /技能名）作为 textToSend
    assert.deepEqual(slashSkillInvocation('/app-error-log 123', 'app-error-log'), {args: '123', textToSend: '/app-error-log 123'});
    assert.deepEqual(slashSkillInvocation('/app-error-log --list 全部', 'app-error-log'),
        {args: '--list 全部', textToSend: '/app-error-log --list 全部'});
    // 首 token 不是该技能名 → 无参数（与其他命令文本边界一致）
    assert.deepEqual(slashSkillInvocation('/compact 保住补丁库', 'app-error-log'), {args: '', textToSend: ''});
    assert.deepEqual(slashSkillInvocation('', 'app-error-log'), {args: '', textToSend: ''});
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
