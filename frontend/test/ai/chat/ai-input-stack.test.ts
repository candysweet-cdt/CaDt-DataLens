// 不启动大面板。真实 composer、接管查找、队列和展开桥，文件/发送均以本地桩替代。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIInputStack} from '../../../src/ai/chat/ai-input-stack.ts';
import {createAIInputBindings} from '../../../src/ai/chat/ai-input-bindings.ts';
import {createPendingInput} from '../../../src/ai/chat/ai-input-takeover.ts';
import {createAttachmentPreview} from '../../../src/ai/chat/ai-input-attachments.ts';
import {createAIComposerExpandDomain} from '../../../src/ai/compose/composer-expand-factory.ts';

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

function fixture() {
    const noop = () => {};
    let current = {id: 'A'};
    let busy = false;
    const dropped: string[] = [], sent: string[] = [], notified: string[] = [];
    const input = Object.assign(new EventTarget(), {style: {}, value: '你好', focus: noop, scrollHeight: 40});
    const el: any = {input, send: new EventTarget()};
    const stack = createAIInputStack({
        view: {el, ui: new Proxy({}, {get: () => noop}), settings: {}, flash: noop,
            updateSendState: noop, updateContextCount: noop, positionOverlays: noop},
        files: {backend: {}, nextAttachSeq: () => 1},
        commands: {slashState: {open: false}, hideSlash: noop},
        pending: {hasPendingAsk: () => false, planApprovalMessage: () => null, getDismissedPlanApproval: () => ''},
        mailbox: {notices: {listPending: () => []}, popKind: () => ''},
        menu: {},
        turn: {
            currentSession: () => current, sessionById: id => ({id}), compactOf: () => null,
            syncStreamView: () => busy ? {sessionId: current.id} : null, isSessionBusy: () => busy,
            streams: {}, getStream: () => null, dropComposerDraft: id => dropped.push(id),
            submitText: async text => { sent.push(text); return true; },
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

test('组字 Enter/229 不发，挂载两次仍只发送一次，销毁后按钮和按键失效', async () => {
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
