// ai-message-actions.test.ts —— 消息区操作按钮（渲染 + 点击分发）。
//
// 从 ai-panel.ts 搬出（appendActions 92 行 + handleMessageClick 83 行）。
// 两者必须成对：这里既断言「画了哪些按钮」，也断言「点了哪个按钮走到哪个出口」，
// 因为按钮改名而点击分支没跟的失效表现是「点了没反应」，没有任何报错。
//
// 手写最小 DOM（与 test/ai/chat/ai-inline-edit-controller.test.ts 同一写法，不引 jsdom）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {createAIMessageActions, isTurnEndAssistant} from '../../../src/ai/chat/ai-message-actions.ts';

// 手写 DOM 桩：只覆盖本模块用到的属性，对不上 lib.dom 的完整 HTMLElement 形状，故整体按 any 旁路类型
function fakeEl(tag = 'div'): any {
    const el = {
        tagName: tag,
        className: '',
        type: '',
        innerHTML: '',
        textContent: '',
        disabled: false,
        checked: false,
        value: '',
        dataset: {},
        children: [],
        attrs: {},
        setAttribute(k, v) { el.attrs[k] = v; },
        getAttribute(k) { return el.attrs[k] || null; },
        appendChild(child) { el.children.push(child); return child; },
        querySelector() { return null; },
    };
    Object.defineProperty(el, 'classes', {value: []});
    return el;
}

function withFakeDocument(fn) {
    const previous = globalThis.document;
    // globalThis.document 的类型是完整 Document（createElement 返回 HTMLElement/标签映射），
    // 桩只提供 createElement 一个方法，故按 any 写入
    (globalThis as any).document = {createElement: (tag) => fakeEl(tag)};
    try { return fn(); } finally { globalThis.document = previous; }
}

function makeEnv(over: any = {}) {
    const calls = [];
    const session = Object.assign({
        id: 's1',
        messages: [
            {role: 'user', content: 'hi'},
            {role: 'assistant', content: 'yo', status: 'done'},
        ],
        archivedAt: 0,
        sideOf: '',
    }, over.session);
    // deps 是 AIMessageActionsDeps 的鸭子桩：只提供被调到的出口，个别出口返回 void/数组，
    // 与 src 声明的精确签名不完全一致，故整体按 any（测试只关心调用记账）
    const deps: any = {
        currentSession: () => session,
        settings: () => ({aiShowUsage: true}),
        streamOf: () => null,
        lastAssistantIndex: () => 1,
        lastUserIndex: () => 0,
        canInlineEdit: () => true,
        isSessionBusy: () => false,
        turnUsageTotal: () => 0,
        turnUsageChip: () => fakeEl('div'),
        turnClockLabel: () => '',
        sessionSend: {openDeliver: (m) => calls.push('deliverOpen:' + m.content)},
        usage: {
            matchesAnchor: () => false,
            closePop: () => calls.push('usageClose'),
            showPop: () => calls.push('usageShow'),
        },
        openLink: (href) => calls.push('link:' + href),
        decideApproval: (m, approved, remember) => calls.push('approve:' + approved + ':' + remember),
        decideEnvCreation: (m, create, value) => calls.push('env:' + create + ':' + value),
        actions: {
            copy: (m) => calls.push('copy:' + m.content),
            edit: () => calls.push('edit'),
            regenerate: (ov) => calls.push('regenerate:' + (ov ? ov.id : '')),
            retry: (ov) => calls.push('retry:' + (ov ? ov.id : '')),
            rewind: (s, i) => calls.push('rewind:' + s.id + ':' + i),
            branch: (s, i) => calls.push('branch:' + s.id + ':' + i),
            openSideChat: (o) => calls.push('sidechat:' + o.quote),
            bringBack: (s, c) => calls.push('bringback:' + c),
            deliver: (s, m) => calls.push('deliver:' + m.content),
        },
    };
    Object.assign(deps, over.deps);
    return {calls, session, deps, api: createAIMessageActions(deps)};
}

function actsOf(host) {
    const box = host.children[0];
    return box ? box.children.filter((c) => c.dataset && c.dataset.aiAct).map((c) => c.dataset.aiAct) : [];
}

// ---------- 渲染 ----------

test('appendActions：归档消息与系统注记一个动作都不给', () => {
    withFakeDocument(() => {
        const {api} = makeEnv();
        const archived = fakeEl('div');
        archived.dataset.aiArchived = '1';
        api.appendActions(archived, {role: 'user', content: 'x'}, 0, null);
        assert.deepEqual(archived.children, [], '归档消息没有可信索引，不给操作');

        const noted = fakeEl('div');
        api.appendActions(noted, {role: 'assistant', content: 'x', systemNote: true}, 1, null);
        assert.deepEqual(noted.children, [], '系统注记不是用户输入');
    });
});

test('appendActions：用户消息给复制 + 编辑，会话在生成时不给编辑', () => {
    withFakeDocument(() => {
        const idle = makeEnv();
        const wrap = fakeEl('div');
        idle.api.appendActions(wrap, {role: 'user', content: 'hi'}, 0, null);
        assert.deepEqual(actsOf(wrap), ['copy', 'edit']);

        const busy = makeEnv({deps: {streamOf: () => ({active: true})}});
        const wrap2 = fakeEl('div');
        busy.api.appendActions(wrap2, {role: 'user', content: 'hi'}, 0, null);
        assert.deepEqual(actsOf(wrap2), ['copy'], '生成中不给编辑');
    });
});

test('appendActions：归档会话收起全部改写动作，只留只读动作', () => {
    withFakeDocument(() => {
        const {api, session} = makeEnv({session: {archivedAt: 1}});
        const wrap = fakeEl('div');
        api.appendActions(wrap, session.messages[1], 1, session);
        const acts = actsOf(wrap);
        assert.ok(!acts.includes('regenerate'), '归档会话不能重新生成');
        assert.ok(!acts.includes('branch'), '归档会话不能分支');
        assert.ok(!acts.includes('retry'));
        assert.ok(!acts.includes('more'), '归档会话不给「更多」菜单（低频动作都在里面）');
        assert.ok(acts.includes('copy'));
    });
});

test('appendActions：轮次中间的 assistant 消息整行不出现（写死「每轮收尾」口径）', () => {
    withFakeDocument(() => {
        const {api, session} = makeEnv({
            session: {messages: [{role: 'user', content: 'q'}, {role: 'assistant', content: 'a1', status: 'done'}, {role: 'assistant', content: 'a2', status: 'done'}]},
            deps: {lastAssistantIndex: () => 2},
        });
        const wrap = fakeEl('div');
        api.appendActions(wrap, session.messages[1], 1, session);
        assert.deepEqual(wrap.children, [], '中间步骤不出现按钮行（含「由 AI 生成」徽标）');

        const lastWrap = fakeEl('div');
        api.appendActions(lastWrap, session.messages[2], 2, session);
        assert.ok(lastWrap.children.length > 0, '轮次收尾照常出按钮行');
    });
});

test('appendActions：旧轮收尾保留复制 / 更多 / 徽标，但不给重新生成与分支', () => {
    withFakeDocument(() => {
        const {api, session} = makeEnv({
            session: {messages: [
                {role: 'user', content: 'q1'},
                {role: 'assistant', content: 'a1', status: 'done', finishedAt: 1700000000000},
                {role: 'user', content: 'q2'},
                {role: 'assistant', content: 'a2', status: 'done'},
            ]},
            deps: {lastAssistantIndex: () => 3},
        });
        const oldWrap = fakeEl('div');
        api.appendActions(oldWrap, session.messages[1], 1, session);
        const acts = actsOf(oldWrap);
        assert.ok(acts.includes('copy'), '旧轮收尾给复制');
        assert.ok(acts.includes('more'), '旧轮收尾给「更多」');
        assert.ok(!acts.includes('regenerate'), '旧轮不给重新生成（目标是会话末条）');
        assert.ok(!acts.includes('branch'), '旧轮不给分支');
        const box = oldWrap.children[0];
        assert.equal(box.children.filter((c) => c.className === 'ai-msg-ai-badge').length, 1, '旧轮收尾也有「由 AI 生成」徽标');
    });
});

test('appendActions：轮次以文件改动汇总卡收尾时，正文末条照常出操作行', () => {
    withFakeDocument(() => {
        const {api, session} = makeEnv({
            session: {messages: [
                {role: 'user', content: 'q'},
                {role: 'assistant', content: 'a1', status: 'done'},
                {role: 'assistant', content: '', status: 'done', kind: 'changes-summary'},
                {role: 'user', content: 'q2'},
            ]},
            deps: {lastAssistantIndex: () => 2},
        });
        const wrap = fakeEl('div');
        api.appendActions(wrap, session.messages[1], 1, session);
        assert.ok(wrap.children.length > 0, '汇总卡不是回合边界，正文末条仍是轮次收尾');
    });
});

// 作者实测反馈「流式过程中底部就出现了复制按钮和『由 AI 生成』」：流式消息在起轮时就推进
// messages 数组，此时它后面没有任何用户消息，「下一条真实用户消息之前的最后一条」的旧口径
// 会把它误判成轮次收尾。修复：status='streaming' 一律不算收尾，轮次结束后由忙闲签名翻转补画。
test('isTurnEndAssistant：流式中的 assistant 不算轮次收尾（后面没有 user 也不算）', () => {
    const session = {messages: [
        {role: 'user', content: 'q'},
        {role: 'assistant', content: 'partial', status: 'streaming'},
    ]};
    assert.equal(isTurnEndAssistant(session, 1), false, '流式末条不是收尾');

    const settled = {messages: [
        {role: 'user', content: 'q'},
        {role: 'assistant', content: 'done', status: 'done'},
    ]};
    assert.equal(isTurnEndAssistant(settled, 1), true, '同一条消息收尾后恢复为收尾');
});

test('isTurnEndAssistant：带工具调用的 assistant 是过程步骤，不算收尾', () => {
    // 工具轮进行中：assistant 带 toolCalls 后紧接工具结果，它后面暂时没有别的 assistant；
    // 若按「后面没有 user 就算收尾」会把它当轮次收尾，步骤链里冒出一行复制 / 「由 AI 生成」。
    const session = {messages: [
        {role: 'user', content: 'q'},
        {role: 'assistant', content: '', reasoning: '想', status: 'done',
            toolCalls: [{id: 'c1', name: 'search_text', arguments: '{}'}]},
    ]};
    assert.equal(isTurnEndAssistant(session, 1), false, '工具调用步骤不是轮次收尾');
    const withFinal = {messages: [
        ...session.messages,
        {role: 'tool', content: 'ok', status: 'done'},
        {role: 'assistant', content: 'answer', status: 'done'},
    ]};
    assert.equal(isTurnEndAssistant(withFinal, 1), false, '工具调用步骤即使有后续也不给操作行');
    assert.equal(isTurnEndAssistant(withFinal, 3), true, '最终回答照常是轮次收尾');
});

test('停止轮次：空回复或工具调用收尾仍有操作栏，生成中与旧轮不串操作', () => {
    withFakeDocument(() => {
        for (const extra of [
            {status: 'stopped'},
            {status: 'stopped', toolCalls: [{id: 'c1'}]},
            {status: 'done', toolCalls: [{id: 'c1'}], finishedAt: 1700000000000},
            {status: 'error', toolCalls: [{id: 'c1'}]},
        ]) {
            const message = {role: 'assistant', content: '', ...extra};
            const messages = [{role: 'user', content: 'q'}, message, {role: 'tool', status: 'error', interrupted: true}];
            const {api, session} = makeEnv({session: {messages}});
            assert.equal(isTurnEndAssistant(session, 1), true, JSON.stringify(extra));
            const wrap = fakeEl();
            api.appendActions(wrap, message, 1, session);
            assert.ok(actsOf(wrap).includes('copy'));
            assert.ok(actsOf(wrap).includes('more'));
            assert.equal(wrap.children[0].children.filter(c => c.className === 'ai-msg-ai-badge').length, 1);

            const busy = makeEnv({session: {messages}, deps: {streamOf: () => ({active: true})}});
            const liveWrap = fakeEl();
            busy.api.appendActions(liveWrap, message, 1, busy.session);
            assert.deepEqual(liveWrap.children, [], '停止收尾尚未释放流时不提前显示');

            messages.push({role: 'user', content: '下一轮'}, {role: 'assistant', content: '新回复', status: 'streaming'});
            const oldWrap = fakeEl();
            busy.api.appendActions(oldWrap, message, 1, busy.session);
            assert.ok(actsOf(oldWrap).includes('copy'), '新轮运行不隐藏旧轮操作');
            assert.ok(!actsOf(oldWrap).includes('regenerate'));
        }
    });
});

test('appendActions：流式中的 assistant 不画操作行，结束后补画', () => {
    withFakeDocument(() => {
        const streaming = {role: 'assistant', content: 'partial', status: 'streaming'};
        const {api, session} = makeEnv({session: {messages: [{role: 'user', content: 'q'}, streaming]}});
        const wrap = fakeEl('div');
        api.appendActions(wrap, streaming, 1, session);
        assert.deepEqual(wrap.children, [], '流式期间不出现按钮行（含「由 AI 生成」徽标）');

        // 同一条消息收尾后（status 翻转），重刷应补画操作行——与 refreshMessageActions 同口径
        streaming.status = 'done';
        const doneWrap = fakeEl('div');
        api.appendActions(doneWrap, streaming, 1, session);
        assert.ok(doneWrap.children.length > 0, '轮次结束后补画操作行');
    });
});

test('appendActions：末条 assistant 给重新生成、分支与「更多」', () => {
    withFakeDocument(() => {
        const {api, session} = makeEnv();
        const last = fakeEl('div');
        api.appendActions(last, session.messages[1], 1, session);
        const lastActs = actsOf(last);
        assert.ok(lastActs.includes('regenerate'));
        assert.ok(lastActs.includes('branch'));
        assert.ok(lastActs.includes('more'), '末条也给「更多」');
    });
});

test('appendActions：失败轮给重试而不是重新生成（末条仍给分支与更多）', () => {
    withFakeDocument(() => {
        const {api, session} = makeEnv();
        const wrap = fakeEl('div');
        api.appendActions(wrap, {role: 'assistant', content: 'x', status: 'error'}, 1, session);
        const acts = actsOf(wrap);
        assert.ok(acts.includes('copy'));
        assert.ok(acts.includes('retry'));
        assert.ok(!acts.includes('regenerate'), '失败轮不给重新生成');
    });
});

test('appendActions：assistant 末条给结束时刻（在按钮右边）与「由 AI 生成」徽标', () => {
    withFakeDocument(() => {
        const {api, session} = makeEnv();
        const wrap = fakeEl('div');
        api.appendActions(wrap, Object.assign({}, session.messages[1], {finishedAt: 1700000000000}), 1, session);
        const box = wrap.children[0];
        const time = box.children.filter((c) => c.className === 'ai-msg-time');
        const badge = box.children.filter((c) => c.className === 'ai-msg-ai-badge');
        assert.equal(time.length, 1, '给结束时刻（.ai-msg-time）');
        assert.equal(badge.length, 1, '给「由 AI 生成」徽标');
        assert.equal(badge[0].textContent, '由 AI 生成');
        // 时间在按钮右边：时间元素索引 > 所有按钮元素（有 dataset.aiAct）的最大索引
        const timeIdx = box.children.indexOf(time[0]);
        const lastBtnIdx = box.children.reduce((acc, c, i) => (c.dataset && c.dataset.aiAct ? i : acc), -1);
        assert.ok(timeIdx > lastBtnIdx, '时间显示在按钮右边');
    });
});

// ---------- 点击分发 ----------

function clickEl(dataset, extra = {}) {
    // 极简点击目标桩：closest 只认本测试关系的几种选择器，`msgWrap` / `card` 是桩自带的额外挂点，
    // 不在任何 DOM 类型上，故按 any
    const el: any = {
        dataset,
        closest(sel) {
            // 极简选择器：只认我们关心的几种，命中就返回自身
            if (sel === '.ai-md a[href]' || sel === '[data-ai-approve]' || sel === '[data-ai-env]'
                || sel === '[data-ai-act="usage"]' || sel === '.ai-msg-action') {
                if (sel === '[data-ai-act="usage"]') return dataset.aiAct === 'usage' ? el : null;
                if (sel === '.ai-msg-action') return dataset.aiAct && dataset.aiAct !== 'usage' ? el : null;
                return null;
            }
            if (sel === '.ai-msg') return el.msgWrap || null;
            if (sel === '.ai-tool-card') return el.card || null;
            return null;
        },
        getAttribute: (k) => el.attrs[k] || null,
        attrs: {},
    };
    return Object.assign(el, extra);
}

function makeEvent(target) {
    // 手写事件对象：preventDefault / stopPropagation 在构造后挂上，不是真实 Event 实例
    const ev: any = {target, prevented: false, stopped: false};
    ev.preventDefault = () => { ev.prevented = true; };
    ev.stopPropagation = () => { ev.stopped = true; };
    return ev;
}

test('handleClick：正文外链走 openLink 并阻止默认（否则会弹裸 WebView2 窗口）', () => {
    const {api, calls} = makeEnv();
    const link = clickEl({});
    link.attrs.href = 'https://example.com/doc';
    const ev = makeEvent({closest: (sel) => (sel === '.ai-md a[href]' ? link : null)});
    api.handleClick(ev);
    assert.deepEqual(calls, ['link:https://example.com/doc']);
    assert.ok(ev.prevented && ev.stopped);
});

test('handleClick：非 http(s) 链接不拦（相对链接交给默认行为）', () => {
    const {api, calls} = makeEnv();
    const link = clickEl({});
    link.attrs.href = '../doc.md';
    const ev = makeEvent({closest: (sel) => (sel === '.ai-md a[href]' ? link : null)});
    api.handleClick(ev);
    assert.deepEqual(calls, []);
    assert.equal(ev.prevented, false);
});

test('handleClick：消息动作按 data-ai-act 分发', () => {
    const {api, calls, session} = makeEnv();
    const msgWrap = {dataset: {aiIdx: '1'}};
    for (const [act, expected] of [
        ['copy', 'copy:yo'],
        ['regenerate', 'regenerate:'],
        ['retry', 'retry:'],
        ['rewind', 'rewind:s1:1'],
        ['branch', 'branch:s1:1'],
        ['sidechat', 'sidechat:yo'],
        ['bringback', 'bringback:yo'],
        ['deliver', 'deliver:yo'],
    ]) {
        calls.length = 0;
        const button = clickEl({aiAct: act}, {msgWrap});
        api.handleClick(makeEvent(button));
        assert.deepEqual(calls, [expected], '动作 ' + act + ' 的分发不符');
    }
    assert.ok(session);
});

test('handleClick：面板和标签页调用同一原地编辑入口', () => {
    const {api, calls, session} = makeEnv();
    const msgWrap = {dataset: {aiIdx: '1'}};
    const button = clickEl({aiAct: 'edit'}, {msgWrap});
    api.handleClick(makeEvent(button), session);
    assert.deepEqual(calls, ['edit']);

    const panel = makeEnv();
    panel.api.handleClick(makeEvent(clickEl({aiAct: 'edit'}, {msgWrap})));
    assert.deepEqual(panel.calls, ['edit']);
});

test('handleClick：归档会话里的按钮点下去仍会走到出口（收口在渲染侧，不改点击侧）', () => {
    // 渲染侧不给归档会话画改写按钮；点击侧保持纯分发，不重复做权限判定
    const {api, calls} = makeEnv({session: {archivedAt: 1}});
    const msgWrap = {dataset: {aiIdx: '1'}};
    api.handleClick(makeEvent(clickEl({aiAct: 'regenerate'}, {msgWrap})));
    assert.deepEqual(calls, ['regenerate:']);
});

test('handleClick：审批卡按勾选框决定 remember 档位', () => {
    const {api, calls} = makeEnv();
    const always = {checked: true};
    const card = {querySelector: (sel) => (sel === 'input[data-ai-remember="always"]' ? always : null)};
    const msgWrap = {dataset: {aiIdx: '1'}};
    const btn = clickEl({}, {msgWrap, card});
    btn.dataset.aiApprove = 'apply';
    api.handleClick(makeEvent({closest: (sel) => {
        if (sel === '[data-ai-approve]') return btn;
        if (sel === '.ai-msg') return msgWrap;
        if (sel === '.ai-tool-card') return card;
        return null;
    }}));
    assert.deepEqual(calls, ['approve:true:always']);
});

test('handleClick：环境变量卡读输入框的值', () => {
    const {api, calls} = makeEnv();
    const input = {value: 'secret-value'};
    const card = {querySelector: (sel) => (sel === '[data-ai-env-value]' ? input : null)};
    const msgWrap = {dataset: {aiIdx: '1'}};
    const btn = clickEl({}, {msgWrap, card});
    btn.dataset.aiEnv = 'create';
    const map = {'[data-ai-env]': btn, '.ai-msg': msgWrap, '.ai-tool-card': card};
    api.handleClick(makeEvent({closest: (sel) => map[sel] || null}));
    assert.deepEqual(calls, ['env:true:secret-value']);
});

test('「更多」菜单：菜单行点击由菜单自己的监听分发（挂 body，冒泡不到 host）', () => {
    const src = readFileSync(new URL('../../../src/ai/chat/ai-message-actions.ts', import.meta.url), 'utf8');
    const openMenu = src.slice(src.indexOf('function openMoreMenu'));
    // 菜单挂 body 后必须在 menu 自己的 click 监听里 dispatchAction，不能依赖 handleClick 委托
    assert.match(openMenu, /menu\.addEventListener\('click'/, '菜单自己监听点击');
    assert.match(openMenu, /dispatchAction\(action, sessionOverride \|\| null/, '菜单行点击直接 dispatchAction');
    // 菜单浮层走 overlayStack 注册（Esc / 外点由栈收口）
    assert.match(openMenu, /overlayStack\.open\(/);
    assert.match(openMenu, /closeOnOutsideClick: true/);
    const css = readFileSync(new URL('../../../src/styles/ai.css', import.meta.url), 'utf8');
    assert.match(css, /\.ai-msg-more-menu \{\s*position: fixed;/, '菜单 position:fixed（placePopover 要求）');
});

test('handleClick：没有 .ai-msg-action 命中时什么也不做（普通正文点击）', () => {
    const {api, calls} = makeEnv();
    api.handleClick(makeEvent({closest: () => null}));
    assert.deepEqual(calls, []);
});

// 作者实测反馈「更多菜单怎么关不掉了」：菜单挂在 body 上，而 handle.dispose() 只出栈 + 还原
// 内联 z-index、**不回调 onClose**（overlay-stack 契约），所以关闭路径里不自己拆 DOM 就会
// 留下 CSS 兜底 z-index（var(--ai-z-float)）的僵尸菜单——外点与 Esc 都已出栈，谁都收不掉它。
// 同款修复先例：ai-model-settings 的 closeCardMenu（「截图里叠了两份菜单」）、db-ui 的遮罩。
test('「更多」菜单：关闭路径自己拆 DOM，外点 / Esc 与「再点更多」同一收口', () => {
    const src = readFileSync(new URL('../../../src/ai/chat/ai-message-actions.ts', import.meta.url), 'utf8');
    const closeFn = src.slice(src.indexOf('function closeMoreMenu'), src.indexOf('function appendActions'));
    assert.match(closeFn, /moreMenuEl/, '关闭时手里要有菜单元素引用');
    assert.match(closeFn, /removeChild\(node\)|node\.remove\(\)/, 'dispose 不移除 DOM，必须自己拆');
    const openMenu = src.slice(src.indexOf('function openMoreMenu'));
    assert.match(openMenu, /onClose:[\s\S]{0,200}closeMoreMenu\(\)/, '外点 / Esc 回调走同一条收口');
});

test('没有用户提问时，之前打开的引用菜单也不能新建侧聊', () => {
    const {api,calls,session}=makeEnv();
    const msgWrap={dataset:{aiIdx:'1'}};
    session.messages[0]={role:'assistant',content:'欢迎'};
    api.handleClick(makeEvent(clickEl({aiAct:'sidechat'},{msgWrap})));
    assert.deepEqual(calls,[]);
});

test('侧聊的旧消息按钮也不能分支或嵌套侧聊', () => {
    const {api,calls,session}=makeEnv();
    const msgWrap={dataset:{aiIdx:'1'}};
    for (const act of ['branch','sidechat']) {
        api.handleClick(makeEvent(clickEl({aiAct:act},{msgWrap})),{...session,sideOf:'o',sideChatMode:'work'});
    }
    assert.deepEqual(calls,[]);
});

test('子代理投影仅提供当前记录的复制操作', () => {
    withFakeDocument(() => {
        const {api, session, calls} = makeEnv({session: {parentSessionId:'main'}});
        const wrap = fakeEl('div');
        api.appendActions(wrap,session.messages[1],1,session);
        assert.deepEqual(actsOf(wrap), ['copy']);
        api.handleClick(makeEvent(clickEl({aiAct:'regenerate'},{msgWrap:{dataset:{aiIdx:'1'}}})),session);
        assert.deepEqual(calls,[]);
    });
});
