// ai-inline-edit-controller.test.ts —— 消息原地编辑的交互与保存流程。
//
// 架构评估提交 5：原 364 行埋在 ai-panel 闭包里，零测试。
// 数据层（ai-inline-edit.ts / ai-inline-edit-state.ts）早有测试，这次补的是**流程**：
//   ① 可编辑判定（注入类消息 / 归档会话 / 应用消息一律不可编辑）；
//   ② 进编辑与保存都过同一个起轮闸门，三种 reason 各自文案；
//   ③ 保存按 _mid 重新定位；mid 消失（另一窗口改写）就停止提交并退出编辑；
//   ④ tail 确认：非末条要问「丢弃之后的 N 条」，Ctrl/Cmd 跳过；
//   ⑤ 起轮成功后的收口要命中「重绘恢复出的副本」；失败时编辑态原样保留。
// DOM 渲染只在最小假 DOM 上跑（本仓库不引 jsdom），够验证结构与按键接线。
import test from 'node:test';
import assert from 'node:assert/strict';

import {normalizeMessage, type SessionTranscriptMessage} from '../../../src/ai/chat/ai-message-normalize.ts';
import {createAIInlineEditController} from '../../../src/ai/chat/ai-inline-edit-controller.ts';
import {inlineEditOf, setInlineEdit} from '../../../src/ai/chat/ai-inline-edit-state.ts';

// ---------- 最小假 DOM ----------
// 桩节点要冒充 HTMLElement 被各处接收，还带 listeners/children 等探针字段：
// 静态形状对不上 lib.dom 的接口，因此按 any 视图使用
function fakeEl(tag: any = 'div'): any {
    const listeners = {};
    const classes = new Set();
    return {
        tagName: tag,
        className: '',
        value: '',
        rows: 0,
        textContent: '',
        innerHTML: '',
        dataset: {},
        children: [],
        listeners,
        classList: {
            add: (c) => classes.add(c),
            remove: (c) => classes.delete(c),
            toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
            contains: (c) => classes.has(c),
        },
        setAttribute(k, v) { this[k] = v; },
        getAttribute(k) { return this[k]; },
        appendChild(c) { this.children.push(c); return c; },
        append(...cs) { this.children.push(...cs); },
        addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
        querySelector: () => null,
        focus() {},
        setSelectionRange() {},
    };
}

function installFakeDocument() {
    const previous = globalThis.document;
    // 桩 document 只实现 createElement（返回假节点），形状对不上 lib.dom 的重载
    globalThis.document = {createElement: (tag) => fakeEl(tag)} as any;
    return () => { globalThis.document = previous; };
}

// ---------- 环境 ----------
function makeEnv(over: any = {}) {
    const calls = [];
    const sessions = new Map();
    const state = {activeId: ''};
    // 假 deps：桩函数签名刻意宽松（可省参、任意返回），对不上 src 的 deps 接口
    const deps: any = {
        // renderMessages(keepScroll, forceFull)：收口必须带 forceFull（见 endInlineEdit）
        ui: {renderMessages: (keep, force) => calls.push('renderMessages:' + !!keep + ':' + !!force)},
        flash: (text, isError) => calls.push('flash:' + (isError ? '!' : '') + text),
        askConfirm: (message, onOk, okText) => {
            calls.push('askConfirm:' + message);
            if (over.confirmAccept !== false) onOk();
        },
        sessionById: (id) => sessions.get(id) || null,
        currentSession: () => sessions.get(state.activeId) || null,
        isSessionBusy: () => !!over.busy,
        canStartTurn: () => over.gate || {ok: true},
        startSessionTurn: async (session, text, opts) => {
            calls.push({turn: {sessionId: session.id, text, opts}});
            return over.turnResult || {ok: true};
        },
        flashTurnStartFailure: (result, opts) => calls.push('turnFail:' + opts.context + ':' + (result && result.reason)),
        msgHost: () => over.host || null,
        composer: {
            renderChips: (container, items, handlers) => calls.push({chips: items.length, handlers}),
            autoGrow: () => calls.push('autoGrow'),
            pickFiles: async () => over.picked || [],
            fromDataTransfer: async () => over.pasted || [],
            fromImages: (images) => (images || []).map((img) => ({kind: 'image', data: img})),
            fromVideos: (videos) => (videos || []).map((v) => ({kind: 'video', data: v})),
        },
        openVirtualDoc: (name) => calls.push('openDoc:' + name),
        openAttachmentDoc: () => calls.push('openAttachment'),
        showImagePreview: () => calls.push('preview'),
        ...over,
    };
    return {deps, calls, sessions, state};
}

function put(env, session, activeId) {
    env.sessions.set(session.id, session);
    if (activeId) env.state.activeId = activeId;
    return session;
}

const userMessage = (over: Partial<SessionTranscriptMessage> = {}): SessionTranscriptMessage =>
    ({role: 'user', content: '你好', ts: 1, _mid: 'm1', ...over});

// 每个用例前后都清编辑态全局单例
function withState(fn) {
    return async (...args) => {
        setInlineEdit(null);
        try { await fn(...args); } finally { setInlineEdit(null); }
    };
}

// ---------- ① 可编辑判定 ----------

test('canInlineEdit：注入类消息与应用消息一律不可编辑', withState(async () => {
    const env = makeEnv();
    put(env, {id: 's1', messages: []}, 's1');
    const mod = createAIInlineEditController(env.deps);
    assert.equal(mod.canInlineEdit(userMessage()), true, '普通用户消息可编辑');
    for (const flag of ['systemNote', 'notice', 'steer', 'silent']) {
        assert.equal(mod.canInlineEdit(userMessage({[flag]: true})), false, flag + ' 不许编辑');
    }
    assert.equal(mod.canInlineEdit(userMessage({app: {kind: 'notice', label: '应用通知', icon: ''}})), false);
    assert.equal(mod.canInlineEdit({role: 'assistant', ts: 1, content: 'x'}), false, '只认 user');
    assert.equal(mod.canInlineEdit(null), false);
}));

test('canInlineEdit：归档会话只读（编辑会截断重发，与不能发送冲突）', withState(async () => {
    const env = makeEnv();
    put(env, {id: 's1', archivedAt: 1, messages: []}, 's1');
    const mod = createAIInlineEditController(env.deps);
    assert.equal(mod.canInlineEdit(userMessage(), env.sessions.get('s1')), false);
}));

// ---------- ② 附件还原 ----------

test('inlineAttachmentsOf：媒体、引用、文本附件各归各位，正文剥掉引用前缀', withState(async () => {
    const env = makeEnv();
    const mod = createAIInlineEditController(env.deps);
    const message = normalizeMessage({
        role: 'user',
        content: '正文',
        images: [{id: 'img1', mime: 'image/png', data: 'AA=='}],
        videos: [{id: 'vid1', mime: 'video/mp4', data: 'AA=='}],
        attachments: [{kind: 'file', label: 'a.txt', path: 'a.txt', content: 'x'}],
    });
    assert.ok(message);
    const out = mod.inlineAttachmentsOf(message);
    assert.deepEqual(out.items.map((i: any) => i.kind), ['image', 'video', 'file']);
    assert.equal(out.body, '正文');
    assert.equal(out.legacyPacked, false);
}));

test('inlineAttachmentsOf：旧消息的 <attachments> 环境块标记 legacyPacked', withState(async () => {
    const env = makeEnv();
    const mod = createAIInlineEditController(env.deps);
    const out = mod.inlineAttachmentsOf({role: 'user', ts: 1, content: '<attachments>a.txt</attachments>\n正文'});
    assert.equal(out.legacyPacked, true, '给出「附件已固化」说明的依据');
}));

// ---------- ③ 进编辑的闸门 ----------

test('beginInlineEdit：闸门三种 reason 各自的文案（编辑态）', withState(async () => {
    for (const [reason, expected] of [
        ['archived', '该会话已归档，取消归档后再编辑'],
        ['load_failed', '会话正文读取失败，不能编辑；可清空该会话或检查 ai-sessions 目录'],
        ['busy', '该会话正在生成，结束后再编辑'],
    ]) {
        const env = makeEnv({gate: {ok: false, reason}});
        const session = put(env, {id: 's1', messages: [userMessage()]}, 's1');
        const mod = createAIInlineEditController(env.deps);
        mod.beginInlineEdit(fakeEl(), session, 0);
        assert.deepEqual(env.calls, ['flash:!' + expected]);
        assert.equal(inlineEditOf(), null, '闸门拦下时不许进编辑态');
    }
}));

test('beginInlineEdit：不可编辑的消息直接返回，零副作用', withState(async () => {
    const env = makeEnv();
    const session = put(env, {id: 's1', messages: [userMessage({silent: true})]}, 's1');
    const mod = createAIInlineEditController(env.deps);
    const undo = installFakeDocument();
    try {
        mod.beginInlineEdit(fakeEl(), session, 0);
    } finally { undo(); }
    assert.deepEqual(env.calls, []);
    assert.equal(inlineEditOf(), null);
}));

test('beginInlineEdit：进入后记住 mid，并先收掉别的编辑态', withState(async () => {
    const env = makeEnv();
    const session = put(env, {id: 's1', messages: [userMessage(), userMessage({_mid: 'm2'})]}, 's1');
    const mod = createAIInlineEditController(env.deps);
    const undo = installFakeDocument();
    try {
        const wrap1 = fakeEl();
        mod.beginInlineEdit(wrap1, session, 0);
        assert.equal(inlineEditOf().mid, 'm1');
        const wrap2 = fakeEl();
        mod.beginInlineEdit(wrap2, session, 1);
        assert.equal(inlineEditOf().mid, 'm2', '换了一条消息 → 新编辑态');
        assert.equal(wrap1.classList.contains('editing'), false, '旧的 .editing 类被摘掉');
        assert.equal(wrap2.classList.contains('editing'), true);
        assert.ok(env.calls.includes('renderMessages:true:true'),
            '收旧走整面重建：只清状态会把旧编辑器 DOM 留在气泡里（用户看到两个编辑框）');
    } finally { undo(); }
}));

test('beginInlineEdit：整面重建后挂到重新取到的节点（旧 wrap 已脱离文档）', withState(async () => {
    const host = fakeEl();
    const fresh = fakeEl();
    host.querySelector = (sel) => (sel === '.ai-msg[data-ai-idx="1"]' ? fresh : null);
    const env = makeEnv({host});
    const session = put(env, {id: 's1', messages: [userMessage(), userMessage({_mid: 'm2'})]}, 's1');
    const mod = createAIInlineEditController(env.deps);
    const undo = installFakeDocument();
    try {
        mod.beginInlineEdit(fakeEl(), session, 0);
        const stale = fakeEl();
        mod.beginInlineEdit(stale, session, 1);
        assert.equal(inlineEditOf().wrap, fresh, '编辑态必须挂到重绘后的新节点，而不是失效的旧节点');
        assert.equal(stale.classList.contains('editing'), false, '调用方传的旧节点不再被使用');
        assert.equal(fresh.classList.contains('editing'), true);
    } finally { undo(); }
}));

// ---------- 编辑器结构（最小假 DOM） ----------

test('renderInlineEditor：结构齐备（aria-label / 三个按钮 / 附件区）', withState(async () => {
    const env = makeEnv();
    const session = put(env, {id: 's1', messages: [userMessage()]}, 's1');
    const mod = createAIInlineEditController(env.deps);
    const undo = installFakeDocument();
    try {
        const wrap = fakeEl();
        mod.beginInlineEdit(wrap, session, 0);
        const box = wrap.children[0];
        assert.equal(box.className, 'ai-edit');
        const textarea = box.children[0];
        assert.equal(textarea.className, 'ai-edit-input');
        assert.equal(textarea.getAttribute('aria-label'), '编辑消息');
        assert.equal(textarea.value, '你好');
        const toolbar = box.children[3];
        const [addBtn, , cancelBtn, saveBtn] = toolbar.children;
        assert.equal(addBtn.textContent, '＋ 添加');
        assert.equal(cancelBtn.textContent, '取消');
        assert.equal(saveBtn.textContent, '发送');
        assert.ok(env.calls.includes('autoGrow'), '自适应高度被调用');
        assert.ok(env.calls.some((c) => c && c.chips === 0), '附件区渲染过（0 个 chip）');
    } finally { undo(); }
}));

test('编辑器按键：Escape 退出、Enter 保存、Shift+Enter 与输入法组词不拦', withState(async () => {
    const env = makeEnv();
    const session = put(env, {id: 's1', messages: [userMessage()]}, 's1');
    const mod = createAIInlineEditController(env.deps);
    const undo = installFakeDocument();
    try {
        const wrap = fakeEl();
        mod.beginInlineEdit(wrap, session, 0);
        const textarea = wrap.children[0].children[0];
        const keydown = textarea.listeners.keydown[0];
        let prevented = 0;
        // 每次断言前重置：用它确认「这一下到底拦没拦默认行为」
        const ev = (over = {}) => ({preventDefault: () => { prevented += 1; }, stopPropagation() {}, ...over});

        keydown(ev({key: 'Escape'}));
        assert.equal(prevented, 1, 'Escape 要拦默认行为');
        assert.equal(inlineEditOf(), null, 'Escape 退出编辑态');
        assert.equal(env.calls.some((c) => c === 'renderMessages:true:true'), true, '退出时整面重画（带 forceFull）');

        mod.beginInlineEdit(wrap, session, 0);
        const again = wrap.children[0].children[0].listeners.keydown[0];
        prevented = 0;
        again(ev({key: 'Enter', shiftKey: true}));
        assert.equal(prevented, 0, 'Shift+Enter 换行走默认行为');
        prevented = 0;
        again(ev({key: 'Enter', isComposing: true}));
        assert.equal(prevented, 0, '输入法组词中的回车不是发送');
        prevented = 0;
        again(ev({key: 'Enter'}));
        assert.equal(prevented, 1, '裸 Enter 要拦默认行为并保存');
    } finally { undo(); }
}));

// ---------- ④ snapshot / restore ----------

test('snapshotInlineEdit：优先用编辑态记的 mid，含光标与纯数据副本', withState(async () => {
    const env = makeEnv();
    const session = put(env, {id: 's1', messages: [userMessage()]}, 's1');
    const mod = createAIInlineEditController(env.deps);
    const wrap = fakeEl();
    wrap.querySelector = () => ({selectionStart: 1, selectionEnd: 2});
    const state = {sessionId: 's1', index: 0, mid: 'm1', wrap, items: [{kind: 'file'}], text: '你好', legacyPacked: false};
    // 快照故意不带 DOM 引用，src 的类型里就没有 wrap 字段；这里要断言它被剥掉
    const snap: any = mod.snapshotInlineEdit(state);
    assert.equal(snap.mid, 'm1');
    assert.equal(snap.selStart, 1);
    assert.equal(snap.selEnd, 2);
    assert.deepEqual(snap.items, [{kind: 'file'}]);
    assert.equal(snap.wrap, undefined, '快照不含 DOM 引用');
    void session;
}));

test('restoreInlineEdit：会话不是当前查看 / mid 找不到 / 没有宿主 → 静默放弃', withState(async () => {
    const env = makeEnv();
    put(env, {id: 's1', _mids: ['m1'], messages: [userMessage()]}, 'other');
    const mod = createAIInlineEditController(env.deps);
    mod.restoreInlineEdit({sessionId: 's1', index: 0, mid: 'm1', items: [], text: 'x'});
    assert.equal(inlineEditOf(), null, '不是当前查看的会话 → 不恢复');

    env.state.activeId = 's1';
    mod.restoreInlineEdit({sessionId: 's1', index: 0, mid: '已消失', items: [], text: 'x'});
    assert.equal(inlineEditOf(), null, 'mid 找不到 → 放弃（不按错位下标挂）');

    mod.restoreInlineEdit({sessionId: 's1', index: 0, mid: 'm1', items: [], text: 'x'});
    assert.equal(inlineEditOf(), null, '没有 msgHost → 放弃');
}));

// ---------- ⑤ 保存流程 ----------

test('saveInlineEdit：闸门三种 reason 的文案（保存态，与编辑态文案不同）', withState(async () => {
    for (const [reason, expected] of [
        ['archived', '该会话已归档，取消归档后再发送'],
        ['load_failed', '会话正文读取失败，已禁止追加；可清空该会话或检查 ai-sessions 目录'],
        ['busy', '该会话正在生成，结束后再保存'],
    ]) {
        const env = makeEnv({gate: {ok: false, reason}});
        put(env, {id: 's1', messages: [userMessage()]}, 's1');
        const mod = createAIInlineEditController(env.deps);
        setInlineEdit({sessionId: 's1', index: 0, mid: 'm1', items: [], text: '新内容', busy: false, wrap: fakeEl()});
        mod.saveInlineEdit();
        assert.deepEqual(env.calls, ['flash:!' + expected]);
    }
}));

test('saveInlineEdit：mid 消失（另一窗口改写）→ 提示并退出，不起轮', withState(async () => {
    const env = makeEnv();
    const session = put(env, {id: 's1', _mids: ['别的消息'], messages: [userMessage()]}, 's1');
    const mod = createAIInlineEditController(env.deps);
    const wrap = fakeEl();
    setInlineEdit({sessionId: 's1', index: 0, mid: 'm1', items: [], text: '新内容', busy: false, wrap});
    mod.saveInlineEdit();
    assert.equal(env.calls[0], 'flash:!这条消息已不在会话里（可能被另一窗口改写），请重新选择要编辑的消息');
    assert.equal(env.calls.some((c) => c && c.turn), false, '绝不按错位下标截断历史');
    assert.equal(inlineEditOf(), null, '退出编辑态');
    assert.equal(wrap.classList.contains('editing'), false);
    void session;
}));

test('saveInlineEdit：空内容拒绝，保留编辑态', withState(async () => {
    const env = makeEnv();
    put(env, {id: 's1', _mids: ['m1'], messages: [userMessage()]}, 's1');
    const mod = createAIInlineEditController(env.deps);
    setInlineEdit({sessionId: 's1', index: 0, mid: 'm1', items: [], text: '   ', busy: false, wrap: fakeEl()});
    mod.saveInlineEdit();
    assert.deepEqual(env.calls, ['flash:!消息不能为空']);
    assert.notEqual(inlineEditOf(), null, '编辑态还在，可以继续改');
}));

test('saveInlineEdit：非末条要确认「丢弃之后的 N 条」，取消则编辑态原样保留', withState(async () => {
    const env = makeEnv({confirmAccept: false});
    put(env, {id: 's1', _mids: ['m1'], messages: [userMessage(), {role: 'user', content: '后面'}]}, 's1');
    const mod = createAIInlineEditController(env.deps);
    setInlineEdit({sessionId: 's1', index: 0, mid: 'm1', items: [], text: '改过', busy: false, wrap: fakeEl()});
    mod.saveInlineEdit();
    assert.ok(env.calls.some((c) => typeof c === 'string' && c.startsWith('askConfirm:重新发送这条消息？将丢弃它之后的 1 条对话')));
    assert.equal(env.calls.some((c) => c && c.turn), false, '未确认不起轮');
    assert.notEqual(inlineEditOf(), null);
}));

test('saveInlineEdit：Ctrl/Cmd 跳过确认直接保存', withState(async () => {
    const env = makeEnv();
    put(env, {id: 's1', _mids: ['m1'], messages: [userMessage(), {role: 'user', content: '后面'}]}, 's1');
    const mod = createAIInlineEditController(env.deps);
    setInlineEdit({sessionId: 's1', index: 0, mid: 'm1', items: [], text: '改过', busy: false, wrap: fakeEl()});
    mod.saveInlineEdit(true);
    assert.equal(env.calls.some((c) => typeof c === 'string' && c.startsWith('askConfirm:')), false);
    await new Promise((r) => setImmediate(r));
    assert.equal(env.calls.some((c) => c && c.turn), true);
}));

test('doSaveInlineEdit：截断位置、附件、preserveScroll 原样透传给起轮入口', withState(async () => {
    const env = makeEnv();
    put(env, {id: 's1', _mids: ['m1'], messages: [userMessage()]}, 's1');
    const mod = createAIInlineEditController(env.deps);
    setInlineEdit({sessionId: 's1', index: 0, mid: 'm1', items: [{kind: 'file', label: 'a.txt', content: 'x'}], text: '改过', busy: false, wrap: fakeEl()});
    mod.saveInlineEdit();
    await new Promise((r) => setImmediate(r));
    const turn = env.calls.find((c) => c && c.turn).turn;
    assert.equal(turn.text, '改过');
    assert.equal(turn.opts.truncateAt, 0, '截断位置来自 mid 现算的下标');
    assert.equal(turn.opts.preserveScroll, true, '不抢滚动位置');
    assert.equal(turn.opts.allowPendingEdit, false);
    assert.deepEqual(turn.opts.attachments.texts.length, 1, '附件随起轮带走');
}));

test('doSaveInlineEdit 成功：命中「重绘恢复出的副本」也要收口', withState(async () => {
    const env = makeEnv({
        turnResult: {ok: true},
        startSessionTurn: async (session, text, opts) => {
            // 模拟 startSessionTurn 内部的 renderMessages：快照 → 重画 → 恢复出新对象
            const restored = {...inlineEditOf()};
            setInlineEdit(restored);
            return {ok: true};
        },
    });
    put(env, {id: 's1', _mids: ['m1'], messages: [userMessage()]}, 's1');
    const mod = createAIInlineEditController(env.deps);
    const wrap = fakeEl();
    setInlineEdit({sessionId: 's1', index: 0, mid: 'm1', items: [], text: '改过', busy: false, wrap});
    mod.saveInlineEdit();
    await new Promise((r) => setImmediate(r));
    assert.equal(inlineEditOf(), null, '按「同会话同位置」命中，编辑态被清掉（不会挂在流式回复上）');
    assert.equal(wrap.classList.contains('editing'), false);
}));

test('doSaveInlineEdit：起轮失败时编辑态与按钮原样保留，改完还能再试', withState(async () => {
    const env = makeEnv({turnResult: {ok: false, reason: 'busy'}});
    put(env, {id: 's1', _mids: ['m1'], messages: [userMessage()]}, 's1');
    const mod = createAIInlineEditController(env.deps);
    const saveBtn = {disabled: false, textContent: '发送'};
    setInlineEdit({sessionId: 's1', index: 0, mid: 'm1', items: [], text: '改过', busy: false, wrap: fakeEl(), saveBtn});
    mod.saveInlineEdit();
    await new Promise((r) => setImmediate(r));
    const state = inlineEditOf();
    assert.notEqual(state, null, '编辑态保留');
    assert.equal(state.busy, false, 'busy 复位');
    assert.equal(saveBtn.disabled, false);
    assert.equal(saveBtn.textContent, '发送');
    assert.ok(env.calls.includes('turnFail:inline-edit:busy'), '文案走统一失败表，context=inline-edit');
}));

test('保存中重复点击被 busy 挡住', withState(async () => {
    const env = makeEnv();
    put(env, {id: 's1', _mids: ['m1'], messages: [userMessage()]}, 's1');
    const mod = createAIInlineEditController(env.deps);
    setInlineEdit({sessionId: 's1', index: 0, mid: 'm1', items: [], text: '改过', busy: true, wrap: fakeEl()});
    mod.saveInlineEdit();
    assert.deepEqual(env.calls, []);
}));
