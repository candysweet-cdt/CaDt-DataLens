// 不启动大面板。真实 composer、接管查找、队列和展开桥，文件/发送均以本地桩替代。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIInputStack} from '../../../src/ai/chat/ai-input-stack.ts';
import {createAIInputBindings} from '../../../src/ai/chat/ai-input-bindings.ts';
import {createPendingInput} from '../../../src/ai/chat/ai-input-takeover.ts';
import {createAttachmentMenu, createAttachmentPreview} from '../../../src/ai/chat/ai-input-attachments.ts';
import {createAIComposerExpandDomain} from '../../../src/ai/compose/composer-expand-factory.ts';

test('输入框加号按首发和清空状态决定是否展示新建侧边会话', () => {
    const session:any = {id:'work',draft:'未发送',messages:[]};
    let items:any[] = [];
    const show = createAttachmentMenu({attachBtn:{}} as any, list=>{items=list;}, {} as any,
        {canExpand:()=>false} as any, ()=>session);
    const visible = () => {show(); return items.some(i=>i?.label==='新建侧边会话');};
    assert.equal(visible(),false);
    session.messages.push({role:'user',content:'问题'});
    assert.equal(visible(),true);
    session.messages.length=0;
    assert.equal(visible(),false);
});

test('聊天 + 菜单保留工作区入口，不重复权限按钮，切会话后旧菜单失效', () => {
    const anchor = {} as HTMLElement;
    let session: any = {id:'chat', mode:'chat', scope:'full', noWorkspace:true};
    let items: any[] = [];
    const opened: unknown[] = [];
    const show = createAttachmentMenu({attachBtn:anchor} as any, list => { items = list; }, {} as any, {
        canExpand: () => false,
        chatControls: {
            workspace: (button: HTMLElement) => opened.push(button),
            canRebind: () => !session.started,
        },
    } as any, () => session);
    const find = (label: string) => items.find(item => item?.label === label);
    show();
    assert.ok(!find('完全权限'));
    find('会话沙盒').action();
    session.started = true;
    show();
    assert.equal(find('会话沙盒').disabled, true);
    session = {id:'work', mode:'work', scope:'full', noWorkspace:true};
    find('会话沙盒').action();
    assert.deepEqual(opened, [anchor]);
    show();
    assert.ok(find('投递到会话…'));
    assert.ok(!find('完全权限') && !find('会话沙盒'));
});

test('待答跟随宿主，A/B/A 切换、旧会话重载和已答不会误拿另一张卡', () => {
    const sessions: any = {A: {id: 'A'}, B: {id: 'B'}};
    let current = sessions.A;
    const records = [sessions.A, sessions.B].map(session => ({subject: {session}, ask: {state: 'pending'}}));
    const input = createPendingInput({currentSession: () => current, sessionById: id => sessions[id]},
        {records: () => records, viewOf: record => ({key: record.subject.session.id})} as any,
        {pick: (id) => ({key: 'sys-' + id})} as any);
    assert.equal(input.currentPendingAskEntry()?.key, 'A');
    current = sessions.B;
    assert.equal(input.currentPendingAskEntry()?.key, 'B');
    assert.equal(input.currentPendingAskEntry('A')?.key, 'A');
    assert.equal(input.currentSystemTakeoverEntry('A')?.key, 'sys-A');
    assert.equal(input.currentSystemTakeoverEntry('missing'), null);
    current = sessions.A;
    assert.equal(input.currentPendingAskEntry()?.key, 'A');
    records[0].ask.state = 'done';
    assert.equal(input.currentPendingAskEntry(), null);
    current = sessions.B = {id: 'B'};
    assert.equal(input.currentPendingAskEntry('B'), null);
});

test('附件预览：普通附件用快照，粘贴附件用原文，超限不打开空页', async () => {
    const log: any[] = [];
    const open = createAttachmentPreview({
        openVirtualDoc: (...args) => { log.push(args); },
        readTextFile: async (path, limit) => {
            log.push([path, limit]);
            if (path === 'huge') throw Object.assign(new Error(), {code: 'large'});
            return {text: '原文'};
        },
        flash: text => { log.push(text); },
    });
    await open({path: 'a.txt', content: '快照'});
    await open({path: '.cadt/tmp/paste/b.txt', content: '不是原文'});
    await open({path: 'huge'});
    const view = {readOnlyFixed: true, viewKind: 'document'};
    assert.deepEqual(log.slice(0, 4), [['a.txt', '快照', view], ['.cadt/tmp/paste/b.txt', null],
        ['b.txt', '原文', view], ['huge', null]]);
    assert.match(log[4], /10MB/);
    assert.equal(log.length, 5);
});

function fixture(opts: {submit?:(text:string)=>Promise<boolean>;backend?: object; settings?: object; root?: string; menu?: (items: any[], x: number, y: number, options: {variant: string}) => void; flash?: (msg: string) => void; suggestion?: unknown} = {}) {
    const noop = () => {};
    let current = {id: 'A'};
    let busy = false;
    const dropped: string[] = [], sent: string[] = [], notified: string[] = [];
    const input = Object.assign(new EventTarget(), {style: {}, value: '你好', focus: noop, scrollHeight: 40});
    const el: any = {input, send: new EventTarget()};
    const stack = createAIInputStack({
        view: {el, ui: new Proxy({}, {get: () => noop}), settings: opts.settings || {}, flash: opts.flash || noop, showContextMenu: opts.menu,
            updateSendState: noop, updateContextCount: noop, positionOverlays: noop},
        files: {backend: opts.backend || {}, getScopeRoot: () => opts.root || '', nextAttachSeq: () => 1},
        commands: {slashState: {open: false}, hideSlash: noop, suggestion: opts.suggestion},
        pending: {hasPendingAsk: () => false, planApprovalMessage: () => null, getDismissedPlanApproval: () => ''},
        mailbox: {notices: {listPending: () => []}, popKind: () => ''},
        menu: {},
        turn: {
            currentSession: () => current, sessionById: id => ({id}), compactOf: () => null,
            syncStreamView: () => busy ? {sessionId: current.id} : null, isSessionBusy: () => busy,
            streams: {}, getStream: () => null, dropComposerDraft: id => dropped.push(id),
            submitText: async text => { sent.push(text); return opts.submit ? opts.submit(text) : true; },
        },
        expand: {notifyComposerExpandPage: id => notified.push(id)},
    } as any);
    const bindings = createAIInputBindings({
        el, composer: stack.composerMod, stop: {} as any, invalidateSuggestion: noop,
        layout: {positionOverlays: noop, scrollToBottom: noop, updateSendState: noop,
            updateSlash: noop, hideSlash: noop, toggleMailbox: noop},
    });
    const key = (options = {}) => input.dispatchEvent(Object.assign(new Event('keydown', {cancelable: true}), {key: 'Enter'}, options));
    return {stack, bindings, input, send: el.send, key, sent, dropped, notified, setBusy: () => { busy = true; },
        select: (id: string) => { current = {id}; }};
}

test('公共提交事务：立即清稿，失败只还原同一会话的空稿，已有新输入可手动取回',async t=>{
    const global=globalThis as any, original=global.getComputedStyle;
    global.getComputedStyle=()=>({lineHeight:'20'});
    t.after(()=>{if(original) global.getComputedStyle=original;else delete global.getComputedStyle;});
    let finish!:(ok:boolean)=>void;
    const {stack,input,select}=fixture({submit:()=>new Promise<boolean>(resolve=>{finish=resolve;})});
    const send=async()=>{
        const pending=stack.composerMod.sendComposerMessage(input.value);
        await new Promise(resolve=>setTimeout(resolve,0));
        assert.equal(input.value,'');
        return {pending};
    };
    const one=await send();
    finish(false);await one.pending;
    assert.equal(input.value,'你好');
    const two=await send();
    input.value='新草稿';
    finish(false);await two.pending;
    assert.equal(input.value,'新草稿');
    assert.ok(stack.delivery.has('A'));
    select('B');input.value='';stack.composerMod.recover();
    assert.equal(input.value,'');
    select('A');stack.composerMod.recover();
    assert.equal(input.value,'你好');
    assert.equal(stack.delivery.has('A'),false);
});

test('等待发送时第二次 Enter 只能提交当时的草稿，不能带走其他会话或后来修改的输入',async t=>{
    const global=globalThis as any,original=global.getComputedStyle;
    global.getComputedStyle=()=>({lineHeight:'20'});
    t.after(()=>{if(original) global.getComputedStyle=original;else delete global.getComputedStyle;});
    for(const mode of ['切换','改稿','不变']) {
        let finish!:(ok:boolean)=>void;
        const {stack,input,select,sent}=fixture({submit:()=>new Promise<boolean>(resolve=>{finish=resolve;})});
        const submit=stack.composerMod.submitFromComposer;
        submit();await new Promise(resolve=>setTimeout(resolve,0));
        input.value='第二条';submit();
        if(mode==='切换') select('B');
        if(mode!=='不变') input.value='未确认的草稿';
        finish(true);await new Promise(resolve=>setTimeout(resolve,0));
        assert.deepEqual(sent,mode==='不变'?['你好','第二条']:['你好'],mode);
        if(mode!=='不变') assert.equal(input.value,'未确认的草稿');
        else finish(true);
    }
});

test('每个输入宿主按自己的贴底状态滚动',async t=>{
    const global=globalThis as any, original=global.getComputedStyle;
    global.getComputedStyle=()=>({lineHeight:'20'});
    t.after(()=>{if(original) global.getComputedStyle=original;else delete global.getComputedStyle;});
    const {stack,input}=fixture();
    const noop=()=>{};
    let follow=false,count=0;
    const bindings=stack.composerMod.connectView({
        following:()=>follow,scrollToBottom:()=>{count++;},positionOverlays:noop,runningBackgroundCountOf:()=>0,
    });
    bindings.mount();t.after(bindings.dispose);
    input.dispatchEvent(new Event('input'));
    await new Promise(resolve=>setTimeout(resolve,5));
    assert.equal(count,0);
    follow=true;input.dispatchEvent(new Event('input'));
    await new Promise(resolve=>setTimeout(resolve,5));
    assert.equal(count,1);
});

test('组字 Enter/229 不发，挂载两次仍只发送一次，销毁后按钮和按键失效', async t => {
    const global = globalThis as any, original = global.getComputedStyle;
    global.getComputedStyle = () => ({lineHeight:'20'});
    t.after(()=>{if(original) global.getComputedStyle=original;else delete global.getComputedStyle;});
    const {input, send, key, sent, bindings} = fixture();
    bindings.mount();
    bindings.mount();
    input.dispatchEvent(new Event('compositionstart'));
    assert.equal(bindings.composing(), true);
    key({isComposing: true});
    key({keyCode: 229});
    input.dispatchEvent(new Event('compositionend'));
    assert.equal(bindings.composing(), false);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(sent, []);
    key();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(sent, ['你好']);
    bindings.dispose();
    bindings.dispose();
    send.dispatchEvent(new Event('click'));
    input.dispatchEvent(new Event('compositionstart'));
    assert.equal(bindings.composing(), false);
    key();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(sent, ['你好']);
});

test('展开桥写入即原输入，旧宿主失效；生成中 Enter 只入 A 的队列且消费一次草稿', t => {
    const global = globalThis as any, original = global.getComputedStyle;
    global.getComputedStyle = () => ({lineHeight: '20'});
    t.after(() => { if (original) global.getComputedStyle = original; else delete global.getComputedStyle; });
    const {input, bindings, key, stack, setBusy, select, dropped, sent, notified} = fixture();
    const {bridge} = createAIComposerExpandDomain(stack.expanded);
    assert.equal(bridge.writeText('A', '新版草稿'), true);
    assert.equal(input.value, '新版草稿');
    assert.deepEqual(notified, ['A']);
    select('B');
    assert.equal(bridge.writeText('A', '过期覆盖'), false);
    assert.equal(bridge.readText('A'), null);
    select('A');
    assert.equal(bridge.readText('A'), '新版草稿');
    setBusy();
    bindings.mount();
    t.after(bindings.dispose);
    key();
    assert.deepEqual(dropped, ['A']);
    assert.equal(stack.queueMod.itemsForSession('A').length, 1);
    assert.equal(stack.queueMod.itemsForSession('B').length, 0);
    assert.deepEqual(sent, []);
});

test('展开编辑回写先写值再同步预测覆盖层（有字隐藏 / 清空后回来）', t => {
    const global = globalThis as any, original = global.getComputedStyle;
    global.getComputedStyle = () => ({lineHeight: '20'});
    t.after(() => { if (original) global.getComputedStyle = original; else delete global.getComputedStyle; });
    const seen: string[] = [];
    const {stack, input} = fixture({suggestion: {invalidate: () => seen.push(input.value)}});
    stack.expanded.document.write('展开页里打的字');
    assert.deepEqual(seen, ['展开页里打的字'], '通知时输入框必须已是新值，否则覆盖层还按旧空值压着');
    stack.expanded.document.write('');
    assert.deepEqual(seen, ['展开页里打的字', ''], '清空后也要同步一次，建议才能重新显示');
});

test('展开宿主在文件选择中销毁：晚到附件、写入和刷新都不再作用于原输入区', async () => {
    const {stack, input} = fixture();
    let finish: (items: unknown[]) => void;
    let refresh = 0;
    const pending = new Promise<unknown[]>(resolve => { finish = resolve; });
    const expand = createAIComposerExpandDomain({...stack.expanded, pickAttachmentFiles: () => pending});
    expand.registerHost('A', {refresh: () => { refresh++; }});
    expand.bridge.registerOpen('A');
    expand.notifyHosts('A');
    const result = expand.bridge.pickFiles('A');
    expand.dispose();
    expand.registerHost('A', {refresh: () => { refresh++; }});
    expand.bridge.registerOpen('A');
    expand.notifyHosts('A');
    finish!([{kind: 'file', path: 'late.txt', content: '旧视图'}]);
    assert.deepEqual(await result, []);
    assert.equal(expand.bridge.writeText('A', '已关闭'), false);
    assert.equal(expand.bridge.hasOpen('A'), false);
    assert.equal(refresh, 1);
    assert.equal(input.value, '你好');
    assert.equal(stack.composerMod.getAttachments().length, 0);
});

function pasteEvent(text: string, items?: unknown[]) {
    const clipboardData = {getData: (kind: string) => kind === 'text/plain' ? text : '', items};
    return Object.assign(new Event('paste', {cancelable: true}), {clipboardData});
}

test('主输入粘贴：无 items、混文件、旧版 off、替换选区和同步拦截', t => {
    const settings = {aiLongPaste: 'attachment'};
    const {stack, bindings, input, sent} = fixture({settings});
    bindings.mount();
    t.after(bindings.dispose);
    const composer = stack.composerMod;
    assert.equal(input.dispatchEvent(pasteEvent('字'.repeat(1000))), true);
    const value = '字'.repeat(1001);
    assert.equal(input.dispatchEvent(pasteEvent(value)), false);
    assert.equal(composer.getAttachments()[0].content, value);
    assert.equal(input.value, '你好');
    settings.aiLongPaste = 'off';
    assert.equal(input.dispatchEvent(pasteEvent(value)), true);
    const large = '文件正文'.repeat(3000);
    assert.equal(input.dispatchEvent(pasteEvent(large, [{kind: 'file', getAsFile: () => null}])), false);
    assert.equal(composer.getAttachments()[1].content, large);
    input.value = 'A'.repeat(100000);
    Object.assign(input, {selectionStart: 0, selectionEnd: 2});
    assert.equal(input.dispatchEvent(pasteEvent('AB')), true);
    assert.equal(input.dispatchEvent(pasteEvent('ABC')), false);
    assert.equal(composer.getAttachments()[2].content, 'ABC');
    assert.equal(input.value.length, 100000);
    assert.deepEqual(sent, []);
});

test('落盘：全文只写一次、发送不抢跑，失败/切会话不挂断件、不送正文', async () => {
    const text = '正文\r\n'.repeat(30000);
    const writes: string[] = [], warnings: string[] = [];
    const backend = {AIEnsureDir: async () => {}, SaveFileAtomic: async (_: string, raw: string) => { writes.push(raw); }};
    const {stack, input, select, sent} = fixture({backend, root: 'mock://safe', flash: m => warnings.push(m)});
    const composer = stack.composerMod;
    const event = pasteEvent(text);
    const pending = composer.handleInputPaste(event);
    assert.ok(event.defaultPrevented);
    assert.equal(await composer.sendComposerMessage('原文'), false);
    await pending;
    assert.deepEqual(writes, [text]);
    const [item] = composer.getAttachments();
    assert.match(item.path, /^mock:\/\/safe\/\.cadt\/tmp\/paste\//);
    assert.match(item.content, /120000 字符 \/ 30000 行/);
    assert.ok(item.content.length < 300);
    assert.equal(input.value, '你好');
    const late = composer.handleInputPaste(pasteEvent(text));
    select('B');
    await late;
    assert.equal(composer.getAttachments().length, 1);
    backend.SaveFileAtomic = async () => { throw Error('offline'); };
    await composer.handleInputPaste(pasteEvent(text));
    assert.equal(await composer.sendComposerMessage(text), false);
    assert.equal(composer.getAttachments().length, 1);
    assert.ok(warnings.some(m => m.includes('未截断')));
    assert.deepEqual(sent, []);
});

test('右键四键行后保留去重的图片引用子菜单，切换会话后旧动作失效', () => {
    const inserted: unknown[][] = [];
    let items: any[] = [];
    const {stack, input, select} = fixture({menu: (list, x, y, options) => {
        assert.deepEqual([x, y, options], [12, 19, {variant: 'command'}]);
        items = list;
    }});
    const target = Object.assign(input, {selectionStart: 1, selectionEnd: 1, setRangeText: (...args: unknown[]) => inserted.push(args)});
    const pic = {id: 'p1', kind: 'image', name: 'a.png', mime: 'image/png', data: 'YQ=='};
    stack.composerMod.setAttachments([pic, {...pic, id: 'p2'}]);
    stack.composerMod.showAIEditMenu({clientX: 12, clientY: 19} as MouseEvent, target);
    assert.equal(items[0].row.length, 4);
    assert.ok(items[1].sep);
    assert.equal(items[2].label, '引用已附图片');
    const submenu = items[2].submenu;
    assert.deepEqual(submenu.map(i => [i.label, i.icon]), [['图 1 · a.png', 'image']]);
    submenu[0].action();
    select('B');
    submenu[0].action();
    assert.deepEqual(inserted, [['图 1', 1, 1, 'end']]);
});

test('右键、展开编辑和挂起的写入共用转附件规则，失效宿主不再写回', async () => {
    let paste: () => Promise<void>;
    const text = 'x'.repeat(1001);
    const {stack, input} = fixture({
        backend: {GetClipboardText: async () => text, AIEnsureDir: async () => {}, SaveFileAtomic: async () => {}},
        root: 'mock://safe',
        menu: (items, x, y, options) => {
            assert.deepEqual([x, y, options], [0, 0, {variant: 'command'}]);
            assert.deepEqual(items[0].row.map(i => i.label), ['剪切', '复制', '粘贴', '全选']);
            paste = items[0].row.find(i => i.label === '粘贴').action;
        },
    });
    const target = Object.assign(input, {selectionStart: 0, selectionEnd: 1});
    const edit = {clientX: 0, clientY: 0} as MouseEvent;
    stack.composerMod.showAIEditMenu(edit, target);
    await paste!();
    assert.equal(stack.composerMod.getAttachments()[0].content, text);
    const domain = createAIComposerExpandDomain(stack.expanded);
    const expanded = {...target, focus: () => {}, isConnected: true} as unknown as HTMLTextAreaElement;
    const route = domain.bridgeMethods.bridgeComposerExpandPasteText;
    assert.equal(route('A', 'short', expanded), null);
    assert.equal(await route('B', text, expanded), false);
    assert.equal(await route('A', text, expanded), true);
    domain.bridgeMethods.bridgeComposerExpandEditMenu('A', edit, expanded);
    await paste!();
    const pending = route('A', 'z'.repeat(70000), expanded);
    domain.dispose();
    assert.equal(await pending, false);
    assert.equal(stack.composerMod.getAttachments().length, 3);
    assert.equal(input.value, '你好');
});
