// ai-composer-history.test.ts：composer 历史输入召回（纯状态机 + 真实 composer 按键链 + 弹层让路）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    collectPromptHistory, createComposerHistoryNavigator, isBareCombo,
    isValidHistoryCombo, matchComposerHistoryCombo, normalizeComposerHistorySettings,
    normalizeHistoryCombo, DEFAULT_HISTORY_PREV_KEY,
} from '../../../src/ai/chat/ai-composer-history.ts';
import {wrapTurnReminder} from '../../../src/ai/chat/ai-turn-reminder.ts';
import {buildQuoteMarkup} from '../../../src/ai/chat/ai-quote.ts';
import {createAIInputStack} from '../../../src/ai/chat/ai-input-stack.ts';
import {createAIInputBindings} from '../../../src/ai/chat/ai-input-bindings.ts';
import {createOverlayStack, overlayStack} from '../../../src/core/ui/overlay-stack.ts';
import {keymap} from '../../../src/core/keymap.ts';

const globalObj = globalThis as any;
if (!globalObj.getComputedStyle) globalObj.getComputedStyle = () => ({lineHeight: '20', fontSize: '13px'});

const userMsg = (content: string, extra: Record<string, unknown> = {}) => ({role: 'user', content, ...extra});

test('历史提取：只收亲手键入的用户正文，剥掉 system-reminder 与 quote 前缀并相邻去重', () => {
    const session = {
        id: 'S1',
        messages: [
            {role: 'assistant', content: 'AI 回复不算'},
            userMsg(wrapTurnReminder('<workspace_context>工作区</workspace_context>') + '\n' + (buildQuoteMarkup([{text: '被引用的回复'}]) + '\n第一条问题')),
            userMsg('第一条问题'), // 相邻重复去重
            userMsg('系统注记', {systemNote: true}),
            userMsg('信箱通知', {notice: true}),
            userMsg('插话包装', {steer: true}),
            userMsg('静默块', {silent: true}),
            userMsg('应用消息', {app: true}),
            userMsg(wrapTurnReminder('<workspace_context>只有环境块</workspace_context>')),
            userMsg('第二条问题'),
        ],
    };
    assert.deepEqual(collectPromptHistory(session), ['第一条问题', '第二条问题']);
    assert.deepEqual(collectPromptHistory(null), []);
});

test('状态机：裸键空输入进入、连续向上、向下越过最新一条恢复进入前草稿', () => {
    const nav = createComposerHistoryNavigator();
    const session = {id: 'S', messages: [userMsg('旧一'), userMsg('旧二'), userMsg('最新')]};

    // 裸键（allowNonEmpty=false）输入框非空时返回 null，交还原生光标移动
    assert.equal(nav.prev(session, '写到一半', false), null);
    assert.equal(nav.isBrowsing(), false);

    assert.equal(nav.prev(session, '', false), '最新');
    assert.equal(nav.prev(session, '最新', false), '旧二');
    assert.equal(nav.prev(session, '旧二', false), '旧一');
    assert.equal(nav.prev(session, '旧一', false), '旧一'); // 到顶停住

    assert.equal(nav.next('旧一'), '旧二');
    assert.equal(nav.next('旧二'), '最新');
    assert.equal(nav.next('最新'), ''); // 越过最新一条恢复空草稿并退出
    assert.equal(nav.isBrowsing(), false);
    assert.equal(nav.next(''), null); // 退出后 ↓ 交还原生行为

    // 带修饰键（allowNonEmpty=true）非空输入也可进入，且恢复暂存的非空草稿
    assert.equal(nav.prev(session, '未发送草稿', true), '最新');
    assert.equal(nav.next('最新'), '未发送草稿');
});

test('状态机：手动改文本、input 事件 reset、切换会话都正确退出旧浏览态', () => {
    const nav = createComposerHistoryNavigator();
    const s1 = {id: 'A', messages: [userMsg('A1'), userMsg('A2')]};
    const s2 = {id: 'B', messages: [userMsg('B1')]};

    assert.equal(nav.prev(s1, '', false), 'A2');
    // 用户手动改了当前文本：↓ 不沿旧状态跳，退出浏览态
    assert.equal(nav.next('A2 手动改了'), null);
    assert.equal(nav.isBrowsing(), false);

    // input 事件触发 reset（手动打字）
    assert.equal(nav.prev(s1, '', false), 'A2');
    nav.reset();
    assert.equal(nav.next(''), null);

    // 切会话后旧浏览态自动失效，从 B 的最新一条重新进入
    assert.equal(nav.prev(s1, '', false), 'A2');
    assert.equal(nav.prev(s2, 'B 的旧文', false), null); // 裸键非空门槛在切会话重算后仍生效
    assert.equal(nav.prev(s2, '', false), 'B1');
});

test('键位归一与匹配：组合解析工具保持有效，历史召回设置恒归一为固定 ↑↓（清掉存量自定义键）', () => {
    assert.equal(isBareCombo('ArrowUp'), true);
    assert.equal(isBareCombo('Alt+ArrowUp'), false);
    assert.equal(isValidHistoryCombo('ArrowUp'), true);
    assert.equal(isValidHistoryCombo('Alt+ArrowUp'), true);
    assert.equal(isValidHistoryCombo('Enter'), false);
    assert.equal(isValidHistoryCombo('Ctrl+Enter'), false);
    assert.equal(isValidHistoryCombo('Tab'), false);
    assert.equal(isValidHistoryCombo('Escape'), false);
    assert.equal(isValidHistoryCombo(''), false);
    assert.equal(normalizeHistoryCombo('Enter', DEFAULT_HISTORY_PREV_KEY), DEFAULT_HISTORY_PREV_KEY);
    assert.equal(normalizeHistoryCombo(undefined, DEFAULT_HISTORY_PREV_KEY), DEFAULT_HISTORY_PREV_KEY);

    const s: Record<string, unknown> = {aiComposerHistoryPrevKey: 'Alt+ArrowUp', aiComposerHistoryNextKey: 'Alt+ArrowUp'};
    normalizeComposerHistorySettings(s);
    assert.equal(s.aiComposerHistory, true);
    assert.equal(s.aiComposerHistoryPrevKey, 'ArrowUp');
    assert.equal(s.aiComposerHistoryNextKey, 'ArrowDown');

    const s2: Record<string, unknown> = {aiComposerHistory: false, aiComposerHistoryPrevKey: '', aiComposerHistoryNextKey: 'ArrowDown'};
    normalizeComposerHistorySettings(s2);
    assert.equal(s2.aiComposerHistory, false);
    assert.equal(s2.aiComposerHistoryPrevKey, 'ArrowUp');
    assert.equal(s2.aiComposerHistoryNextKey, 'ArrowDown');
    assert.equal(matchComposerHistoryCombo('ArrowUp', 'ArrowUp', 'ArrowDown'), 'prev');
    assert.equal(matchComposerHistoryCombo('Alt+ArrowUp', 'ArrowUp', 'ArrowDown'), null);
});

test('overlayStack.hasOpenExcept：bar 查找条不算占用，popover/modal 算占用且死层不算', () => {
    const stack = createOverlayStack();
    assert.equal(stack.hasOpenExcept(['bar']), false);
    const bar = stack.open({kind: 'bar', onClose() {}});
    assert.equal(stack.hasOpenExcept(['bar']), false);
    assert.equal(stack.hasOpenExcept([]), true);

    // hidden 的死层视为不存在
    const deadEl = {
        classList: {contains: () => true},
        style: {getPropertyValue: () => '', setProperty() {}, removeProperty() {}},
    } as any;
    const dead = stack.open({kind: 'popover', el: deadEl, onClose() {}});
    assert.equal(stack.hasOpenExcept(['bar']), false);

    const live = stack.open({kind: 'popover', onClose() {}});
    assert.equal(stack.hasOpenExcept(['bar']), true);
    live.dispose();
    dead.dispose();
    bar.dispose();
    assert.equal(stack.hasOpenExcept(['bar']), false);
});

// —— 真实 composer 集成：handleComposerKey 上的优先级链 ——
function composerFixture(opts: {settings?: Record<string, unknown>; slashOpen?: boolean; suggestion?: unknown} = {}) {
    const noop = () => {};
    const session: any = {
        id: 'S1',
        messages: [userMsg('第一条'), userMsg('第二条'), userMsg(wrapTurnReminder('<time_context>t</time_context>') + '\n第三条')],
    };
    let current: any = session;
    const input = Object.assign(new EventTarget(), {
        style: {}, value: '', focus: noop, scrollHeight: 40,
        setSelectionRange: noop,
    });
    const el: any = {input, send: new EventTarget()};
    const settings = opts.settings || {};
    const sent: string[] = [];
    const slashState: any = {open: !!opts.slashOpen, index: 0, items: [{name: '/cmd'}]};
    const uiStub = new Proxy({hasBlockingOverlay: () => overlayStack.hasOpenExcept(['bar'])}, {get: (target, key: string) => (key in target ? (target as any)[key] : noop)});
    const stack = createAIInputStack({
        view: {el, ui: uiStub as any, settings, flash: noop, showContextMenu: noop,
            updateSendState: noop, updateContextCount: noop, positionOverlays: noop},
        files: {backend: {}, getScopeRoot: () => '', nextAttachSeq: () => 1},
        commands: {slashState, hideSlash: noop, suggestion: opts.suggestion,
            handleSlashText: async text => text === '/cmd', runSlashCommand: item => sent.push(item.name)},
        pending: {hasPendingAsk: () => false, planApprovalMessage: () => null, getDismissedPlanApproval: () => ''},
        mailbox: {notices: {listPending: () => []}, popKind: () => ''},
        menu: {},
        turn: {
            currentSession: () => current, sessionById: id => ({id}), compactOf: () => null,
            syncStreamView: () => null, isSessionBusy: () => false,
            streams: {}, getStream: () => null, dropComposerDraft: noop,
            submitText: async text => { sent.push(text); return true; },
        },
        expand: {notifyComposerExpandPage: noop},
    } as any);
    const bindings = createAIInputBindings({
        el, composer: stack.composerMod, stop: {} as any, invalidateSuggestion: noop,
        layout: {positionOverlays: noop, scrollToBottom: noop, updateSendState: noop,
            updateSlash: noop, hideSlash: noop, toggleMailbox: noop},
    });
    const key = (k: string, extra: Record<string, unknown> = {}) => {
        const e: any = {
            key: k, code: k, keyCode: 0, isComposing: false,
            ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
            defaultPrevented: false, repeat: false,
            preventDefault() { e.defaultPrevented = true; },
            stopPropagation() { e.stopped = true; },
            ...extra,
        };
        if (k === 'ArrowUp') e.code = 'ArrowUp';
        if (k === 'ArrowDown') e.code = 'ArrowDown';
        stack.composerMod.handleComposerKey(e);
        return e;
    };
    return {stack, bindings, input, session, settings, slashState, key, sent,
        setInput: (v: string) => { input.value = v; },
        switchSession: (s: any) => { current = s; }};
}

test('输入框主动换行或长文折行后分排，删回短句恢复同行', () => {
    const {stack, input} = composerFixture();
    const classes = new Set<string>();
    Object.assign(input, {classList: {
        contains: (name: string) => classes.has(name),
        toggle: (name: string, on: boolean) => on ? classes.add(name) : classes.delete(name),
    }});
    function resize(value: string, rows: number) {
        input.value = value;
        input.scrollHeight = rows * 20;
        stack.composerMod.resizeInput();
        return classes.has('is-multiline');
    }
    assert.equal(resize('第一行\n第二行', 2), true);
    assert.equal(resize('短句', 1), false);
    assert.equal(resize('长文', 3), true);
    assert.equal(resize('长文', 2), true);
    assert.equal(resize('', 2), false);
});

test('未选择补全时回车发送原始前缀，切会话后丢弃迟到的解析结果', async () => {
    const {key, setInput, sent, switchSession} = composerFixture({slashOpen:true});
    setInput('/c');
    key('Enter', {shiftKey:true});
    key('Enter');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sent, ['/c']);
    setInput('/other');
    key('Enter');
    switchSession({id:'S2'});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sent, ['/c']);
});

test('composer 集成：裸 ↑↓ 空输入翻阅、↓ 恢复草稿、手动 input 退出浏览、发送重进含最新消息', () => {
    const {input, key, bindings, session} = composerFixture();
    bindings.mount();
    input.dispatchEvent(new Event('input')); // 手动输入空事件不残留浏览态

    assert.equal(key('ArrowUp').defaultPrevented, true);
    assert.equal(input.value, '第三条');
    assert.equal(key('ArrowUp').defaultPrevented, true);
    assert.equal(input.value, '第二条');
    // ↓ 往回一条
    assert.equal(key('ArrowDown').defaultPrevented, true);
    assert.equal(input.value, '第三条');
    // ↓ 越界回到进入前草稿（空串）
    assert.equal(key('ArrowDown').defaultPrevented, true);
    assert.equal(input.value, '');

    // 非空输入时裸 ↑ 不拦截（保留多行光标上移）
    input.value = '第一行\n第二行';
    assert.equal(key('ArrowUp').defaultPrevented, false);
    assert.equal(input.value, '第一行\n第二行');

    // 浏览中手动打字（派发真实 input 事件）→ 退出浏览，裸 ↑ 因非空不再抢
    input.value = '';
    key('ArrowUp');
    assert.equal(input.value, '第三条');
    input.value = '第三条（手改）';
    input.dispatchEvent(new Event('input'));
    assert.equal(key('ArrowDown').defaultPrevented, false);
    assert.equal(input.value, '第三条（手改）');

    // 模拟又发出一条新消息后，空输入按 ↑ 第一条就是刚发的
    session.messages.push(userMsg('刚发的第四条'));
    input.value = '';
    key('ArrowUp');
    assert.equal(input.value, '刚发的第四条');
    bindings.dispose();
});

test('composer 集成：不与 slash 补全 / 其他弹层 / 输入法组字 / 已消费事件抢 ↑↓', () => {
    const {key, input, slashState} = composerFixture();

    // 1. 输入法组字态
    input.value = '';
    assert.equal(key('ArrowUp', {isComposing: true}).defaultPrevented, false);
    assert.equal(key('ArrowUp', {keyCode: 229}).defaultPrevented, false);
    assert.equal(input.value, '');

    // 2. 前序已 preventDefault
    assert.equal(key('ArrowUp', {defaultPrevented: true}).defaultPrevented, true);
    assert.equal(input.value, '');

    // 3. slash 补全打开：↑↓ 归 slash 高亮移动，绝不填历史正文
    slashState.open = true;
    input.value = '';
    key('ArrowUp');
    assert.equal(input.value, '');
    key('ArrowDown');
    assert.equal(input.value, '');
    slashState.open = false;

    // 4. overlayStack 其他弹层打开（popover / dialog）时让路；bar 查找条不让路；关闭后恢复
    const pop = overlayStack.open({id: 'test-history-pop', kind: 'popover', onClose() {}});
    assert.equal(key('ArrowUp').defaultPrevented, false);
    assert.equal(input.value, '');
    pop.dispose();

    const bar = overlayStack.open({id: 'test-history-bar', kind: 'bar', onClose() {}});
    assert.equal(key('ArrowUp').defaultPrevented, true);
    assert.equal(input.value, '第三条');
    bar.dispose();

    // 5. 功能开关关闭时不响应
    const off = composerFixture({settings: {aiComposerHistory: false}});
    assert.equal(off.key('ArrowUp').defaultPrevented, false);
    assert.equal(off.input.value, '');
});

test('composer 集成：历史召回固定裸 ↑↓，忽略存量自定义键配置，非空输入与修饰键组合不抢占', () => {
    // 老配置里残留的 Alt+ArrowUp 自定义键不再生效；裸 ↑ 在空输入时仍召回
    const f1 = composerFixture({settings: {aiComposerHistoryPrevKey: 'Alt+ArrowUp', aiComposerHistoryNextKey: 'Alt+ArrowDown'}});
    assert.equal(f1.key('ArrowUp').defaultPrevented, true);
    assert.equal(f1.input.value, '第三条');

    // 非空输入裸 ↑ 交还原生光标移动；Alt+↑ 也不触发历史召回
    f1.setInput('写到一半的草稿');
    assert.equal(f1.key('ArrowUp').defaultPrevented, false);
    assert.equal(f1.key('ArrowUp', {altKey: true}).defaultPrevented, false);
    assert.equal(f1.input.value, '写到一半的草稿');

    // 老配置里残留空串（显式解绑）也不能让 ↑ 失效，设置归一已固定回默认
    const f2 = composerFixture({settings: {aiComposerHistoryPrevKey: ''}});
    assert.equal(f2.key('ArrowUp').defaultPrevented, true);
    assert.equal(f2.input.value, '第三条');
});

test('全局快捷键表未被污染：ArrowUp / ArrowDown 在 keymap 中仍无全局动作', () => {
    assert.equal(keymap.match('ArrowUp'), null);
    assert.equal(keymap.match('ArrowDown'), null);
});

test('composer 集成：↑↓ 切换历史输入时，预测覆盖层按写入后的输入框值重画', () => {
    const seen: string[] = [];
    let input: any = null;
    const {key, input: realInput} = composerFixture({suggestion: {invalidate: (reason: string) => seen.push(reason + '|' + input.value)}});
    input = realInput;
    // ↑ 填入后输入框已有字：覆盖层必须据此隐藏（先写值再同步，不能还按旧空值显示）
    key('ArrowUp');
    assert.equal(input.value, '第三条');
    assert.equal(seen.at(-1), 'history|第三条');
    // ↓ 翻回空草稿：覆盖层要重新显示（旧顺序会按「有字」把它藏起来且不再回来）
    key('ArrowDown');
    assert.equal(input.value, '');
    assert.equal(seen.at(-1), 'history|');
    // 再翻到更早的一条：同样按新值同步
    key('ArrowUp');
    key('ArrowUp');
    assert.equal(input.value, '第二条');
    assert.equal(seen.at(-1), 'history|第二条');
});
