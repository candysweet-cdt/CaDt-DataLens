// chat-factory-b14.test.ts —— B14：消息窗口 / 统计行 / 右键菜单迁进 chat-factory 后的接线守卫。
//
// 顶层端口键由 ai-panel-deps-contract 对账，但「端口拿到之后工厂到底怎么用」静态看不见：
// 比如窗口表写回的是宿主的那个 Map 还是自建副本、stats 隐藏时该不该继续画格子、
// 右键菜单项的**顺序**（复制 → 引用 → 复制代码 → 全选）。这里用最小桩真跑一遍。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createChatDomain} from '../../../src/ai/compose/chat-factory.ts';

import {windowStartFrom} from '../../../src/ai/panel/pure-imports.ts';

test('首屏及前插每页 16 个完整回合，插话不切轮，原始历史不变', () => {
    const {domain} = makeDomain();
    const messages = Array.from({length: 35}, (_, i) => [
        {role: 'user', content: String(i)}, {role: 'user', steer: true}, {role: 'assistant'},
    ]).flat();
    const session = {id: 'long', messages};
    const before = structuredClone(session);
    const start = domain.renderWindowState(session).start;
    assert.equal(start, 19 * 3);
    const earlier = windowStartFrom(session, start);
    assert.equal(earlier, 3 * 3);
    assert.equal(windowStartFrom(session, earlier), 0);
    assert.deepEqual(session, before);
});

const noop = () => {};
// 桩：只给被测工厂用到的 addEventListener / matchMedia，不是完整 Document / Window —— 故走 any。
globalThis.document ??= {addEventListener: noop, removeEventListener: noop} as any;
globalThis.window ??= {addEventListener: noop, removeEventListener: noop, matchMedia: () => ({matches: false})} as any;

// B22 起 renderTodos / updateChangesUI 不在 ports.ui 里（工厂内部直连 todos / changes 实例），
// 桩里保留它们只会让「端口已删」这件事看起来还没删。
const noopUiKeys = [
    'syncStreamView', 'notifyStructure', 'scheduleOutlineSync',
    'refreshSessionRail', 'updateContextCount', 'updateScrollButton', 'updateComposerTakeover',
    'ensureProcessTicker', 'renderLoadFailureCard', 'emptyState', 'profileOf', 'groupTurns',
    'appendInterruptedTurnNotice', 'paintRetryNote', 'paintQueueNote', 'renderMessage',
    'renderMarkdown', 'enhanceAICodeBlocks', 'resolveAIImages', 'personaText', 'msgHost', 'resetSlash',
];

function node(extra = {}) {
    return {textContent: '', style: {setProperty: noop}, dataset: {}, classList: {toggle: noop, contains: () => false}, ...extra};
}

function makeDomain(overrides: any = {}) {
    const calls = [];
    const el: any = {
        messages: node({appendChild: noop, querySelector: () => null, insertBefore: noop, scrollHeight: 0, scrollTop: 0, contains: () => true}),
        stats: node(),
        statsTurns: node(),
        statsSpeed: node(),
        statsTotal: node(),
        statsCache: node(),
        statsTokenBtn: node(),
        statsSep: node(),
        statsCtxPct: node(),
        ctxRing: node({style: {setProperty: (k, v) => calls.push('ring:' + v)}}),
    };
    const renderWindows = new Map();
    const loadingEarlier = {value: false};
    const viewing = {id: 's1', messages: []};
    const usageModule = {
        hideStatsPops: () => calls.push('hideStatsPops'),
        sessionUsageTotals: () => ({rounds: 2, steps: 3, speed: 0, total: 0, prompt: 0, completion: 0, cached: 0}),
        openStatsPopKind: () => '',
        renderSessionPopover: () => calls.push('renderSessionPopover'),
        renderTokenPopover: () => calls.push('renderTokenPopover'),
    };
    const ctx = {
        buildApiMessages: () => [],
        assembleSystemContext: async () => ({text: '', meta: {agents: {}, memory: {}, skills: {}, env: {}, attachments: {}}}),
        getAttachments: () => [],
        toolsTokenEstimate: () => 0,
        contextWindowOf: () => 128000,
        entryOf: () => ({}),
        estimateCurrentTokens: () => ({tokens: 0, percent: 0}),
        getBuildAnchor: () => null,
        syncCtxCompactButton: noop,
        showNote: noop,
        rememberPrompt: noop,
        ...overrides.ctx,
    };
    const domain = createChatDomain({
        el,
        panel: {classList: {contains: () => false}},
        settings: {},
        currentSession: () => viewing,
        sessionById: () => viewing,
        streamOf: () => undefined,
        sessionsPending: () => false,
        anyStreaming: () => false,
        isOpen: () => true,
        positionOverlays: noop,
        pending: {approvals: () => new Map(), asks: () => new Map(), envCreations: () => new Map()},
        files: {
            openPath: noop, openVirtualDoc: noop, getScopeRoot: () => '',
            scopeRootOf: () => '', backend: {}, rollbackGitPaths: noop, openLink: noop,
        },
        ui: {
            ...Object.fromEntries(noopUiKeys.map((key) => [key, noop])),
            profileOf: () => ({}),
            msgHost: () => el.messages,
            context: ctx,
        },
        scroll: {
            stickBottomOn: () => false, setStickBottom: noop, scrollToBottom: noop,
            tickRetryNote: noop, setScrollLastTop: noop, resetScrollGesture: noop, resetShrinkBurst: noop,
        },
        inlineEdit: {
            inlineEditOf: () => null, setInlineEdit: noop, snapshotInlineEdit: () => null,
            restoreInlineEdit: noop, canInlineEdit: () => false,
        },
        session: {
            ensureSessionLoaded: (s) => s, touchHydrated: noop, isSessionBusy: () => false,
            persistSessions: noop, sidecarStateOf: () => null, ensureArchivedSidecar: noop,
            renderWindows,
            loadingEarlier: {get: () => loadingEarlier.value, set: (v) => { loadingEarlier.value = v; }},
        },
        usage: {
            turnUsageTotal: () => 0, turnUsageChip: () => null, turnClockLabel: () => '',
            matchesAnchor: () => false, closePop: noop, showPop: noop,
        },
        msg: {lastAssistantIndex: () => -1, lastUserIndex: () => -1},
        blocksUi: {},
        thinkingFold: new Map(),
        actions: {
            beginInlineEdit: noop, regenerateLast: noop, retryLast: noop, rewindToMessage: noop,
            branchSessionAt: noop, openSideChat: noop, bringBackToParent: noop,
            deliverMessageToSession: noop, openDeliver: noop,
        },
        approval: {decideApproval: noop, decideEnvCreation: noop},
        host: {
            flash: noop,
            askConfirm: noop,
            showContextMenu: overrides.showContextMenu === undefined ? noop : overrides.showContextMenu,
            copyText: (text, label) => calls.push('copy:' + label),
            addMessageQuote: (opts) => calls.push('quote:' + opts.scope),
            setToolChainStyle: (style) => calls.push('toolChainStyle:' + style),
            dialogs: {openDialog: noop, closeDialog: noop, node: () => null, button: () => null},
        },
        stats: {
            usageModule: () => usageModule,
            renderQuotaPill: () => calls.push('quota'),
            promptCache: () => ({textOf: () => '', remember: noop}),
            hasHost: () => true,
        },
        ...overrides.ports,
    });
    return {domain, calls, el, renderWindows, loadingEarlier, viewing};
}

test('renderWindowState：窗口表写回宿主 Map（不自建副本），消息变少重算，起点越界归零', () => {
    const {domain, renderWindows} = makeDomain();
    const session = {id: 's1', messages: [{role: 'user', content: 'a'}, {role: 'assistant', content: 'b'}]};
    const first = domain.renderWindowState(session);
    assert.equal(renderWindows.get('s1'), first, '必须写回宿主传入的那张表');
    assert.equal(first.len, 2);
    // 同一个会话第二次调用：复用同一条记录，只更新 len
    const again = domain.renderWindowState(session);
    assert.equal(again, first);
    // 消息变少（/compact、编辑重发）：旧窗口索引失效，换一条新记录
    const shrunk = domain.renderWindowState({id: 's1', messages: [{role: 'user', content: 'a'}]});
    assert.notEqual(shrunk, first);
    assert.equal(shrunk.len, 1);
    // 起点越界：按 len 归零，而不是留着会越界的 start 去切 messages
    renderWindows.set('s9', {start: 99, len: 1});
    const clamped = domain.renderWindowState({id: 's9', messages: [{role: 'user', content: 'a'}]});
    assert.equal(clamped.start, 0);
});

test('loadEarlierMessages：重入闸与「已经到顶」两个前置都先返回，一次 DOM 都不碰', () => {
    const {domain, calls, el, loadingEarlier} = makeDomain();
    let touched = 0;
    // 消息区换成「读一次就记一笔」的探针：前置闸没拦住的话这里立刻能看见
    el.messages = new Proxy({}, {get: () => { touched += 1; return undefined; }});
    domain.renderWindowState({id: 's1', messages: [{role: 'user', content: 'a'}]});
    // ① 正在补更早消息（重入）→ 直接返回
    loadingEarlier.value = true;
    domain.loadEarlierMessages();
    assert.equal(touched, 0, '重入闸失效：第二次触发会重复插同一批消息');
    // ② 窗口起点已是 0（到顶）→ 直接返回
    loadingEarlier.value = false;
    domain.loadEarlierMessages();
    assert.equal(touched, 0, '到顶判定失效：会去查一个不存在的「更早消息」行');
    assert.deepEqual(calls, []);
});

test('renderStats：无消息时只画额度胶囊并收起弹层，不写四个格子', () => {
    const {domain, calls, el} = makeDomain();
    domain.renderStats();
    assert.deepEqual(calls, ['quota', 'hideStatsPops']);
    assert.equal(el.statsTurns.textContent, '');
});

test('renderStats：有消息时按用量合计写四格，并按打开的弹层种类重绘', () => {
    const {domain, calls, el} = makeDomain({
        ports: {currentSession: () => ({id: 's1', messages: [{role: 'assistant', content: 'x'}]})},
    });
    domain.renderStats();
    assert.equal(el.statsTurns.textContent, '2 轮 3 步');
    assert.equal(el.statsTotal.textContent, '');
    assert.equal(el.statsCtxPct.textContent, '0%');
    assert.deepEqual(calls.filter((c) => c === 'quota').length, 2, '额度胶囊画两次（首尾各一次）');
});

test('renderStats 只使用本次同步刷新传入的估算；独立刷新时重新计算', () => {
    const {domain, el} = makeDomain({
        ports: {currentSession: () => ({id: 's1', messages: [{role: 'assistant', content: 'x'}]})},
    });
    domain.renderStats({percent: 0.734});
    assert.equal(el.statsCtxPct.textContent, '73%');
    domain.renderStats();
    assert.equal(el.statsCtxPct.textContent, '0%', '独立刷新不复用旧预算，切换会话也不会沿用');
});

test('showAIMessageContextMenu：菜单项顺序固定为 复制所选 → 引用 → 全选，sep 在末项前', () => {
    const items = [];
    const {domain, el, viewing, calls} = makeDomain({
        showContextMenu: (list) => items.push(...list),
        ports: {currentSession: () => viewing},
    });
    viewing.messages = [{role: 'user', content: 'hi'}];
    // 桩：node 环境没有真实 Selection，被测代码只读 toString / anchorNode，故 as any 放行
    globalThis.window.getSelection = () => ({toString: () => 'sel', anchorNode: el.messages}) as any;
    // 桩：Node 环境无 Range 实现，只给被测代码用到的 selectNodeContents —— 故走 any。
    globalThis.document.createRange ??= () => ({selectNodeContents: noop}) as any;
    domain.showAIMessageContextMenu({
        target: {closest: (sel) => (sel === '.ai-msg' ? {dataset: {aiIdx: '0'}} : null)},
        clientX: 1, clientY: 2,
    });
    assert.deepEqual(items.map((item) => item.label || (item.sep ? '--' : '?')),
        ['复制所选', '引用所选到输入框', '复制这条消息', '--', '全选对话', '过程步骤样式']);
    // 点击「引用所选到输入框」：走 host.addMessageQuote，scope 是 selection
    items[1].action();
    assert.deepEqual(calls.filter((c) => c.startsWith('quote:')), ['quote:selection']);
    // 「过程步骤样式」二级菜单：两项都绑 checked（默认胶囊），点击走 host.setToolChainStyle
    const styleItem = items.find((item) => item.label === '过程步骤样式');
    assert.ok(styleItem && Array.isArray(styleItem.submenu), '右键菜单缺「过程步骤样式」二级菜单');
    assert.deepEqual(styleItem.submenu.map((sub) => sub.label), ['胶囊卡片', '引用块']);
    assert.equal(styleItem.submenu[0].checked, true);
    assert.equal(styleItem.submenu[1].checked, false);
    styleItem.submenu[1].action();
    styleItem.submenu[0].action();
    assert.deepEqual(calls.filter((c) => c.startsWith('toolChainStyle:')), ['toolChainStyle:quote', 'toolChainStyle:card']);
});

test('showAIMessageContextMenu：右键文件引用芯片时出现「在文件资源管理器中打开」，点击走 ShowInFolder', async () => {
    const items = [];
    const shown = [];
    const {domain, el, viewing} = makeDomain({
        showContextMenu: (list) => items.push(...list),
        ports: {
            currentSession: () => viewing,
            files: {
                openPath: noop, openVirtualDoc: noop, getScopeRoot: () => '',
                scopeRootOf: () => 'D:\\work',
                backend: {ShowInFolder: async (p) => { shown.push(p); }},
                rollbackGitPaths: noop, openLink: noop,
            },
        },
    });
    viewing.messages = [{role: 'assistant', content: '见 `frame-transparent.png`'}];
    globalThis.window.getSelection = () => ({toString: () => '', anchorNode: null}) as any;
    const chip = {dataset: {aiRefPath: 'D:\\work\\out\\frame-transparent.png'}, textContent: 'frame-transparent.png'};
    domain.showAIMessageContextMenu({
        target: {closest: (sel) => (sel === '.ai-msg' ? {dataset: {aiIdx: '0'}} : sel.includes('code') ? chip : null)},
        clientX: 1, clientY: 2,
    });
    assert.deepEqual(items.map((item) => item.label || (item.sep ? '--' : '?')),
        ['复制代码', '在文件资源管理器中打开', '复制整条回复', '--', '全选对话', '过程步骤样式']);
    items[1].action();
    await Promise.resolve();
    assert.deepEqual(shown, ['D:\\work\\out\\frame-transparent.png']);
});

test('showAIMessageContextMenu：右键本地文件链接时按会话工作区根解析相对引用', async () => {
    const items = [];
    const shown = [];
    const {domain, viewing} = makeDomain({
        showContextMenu: (list) => items.push(...list),
        ports: {
            currentSession: () => viewing,
            files: {
                openPath: noop, openVirtualDoc: noop, getScopeRoot: () => '',
                scopeRootOf: () => 'D:\\work',
                backend: {ShowInFolder: async (p) => { shown.push(p); }},
                rollbackGitPaths: noop, openLink: noop,
            },
        },
    });
    viewing.messages = [{role: 'assistant', content: '[整图](out/frame.png)'}];
    globalThis.window.getSelection = () => ({toString: () => '', anchorNode: null}) as any;
    const link = {getAttribute: (name) => (name === 'href' ? 'out/frame.png' : null)};
    domain.showAIMessageContextMenu({
        target: {closest: (sel) => (sel === '.ai-msg' ? {dataset: {aiIdx: '0'}} : sel === '.ai-md a[href]' ? link : null)},
        clientX: 1, clientY: 2,
    });
    const reveal = items.find((item) => item.label === '在文件资源管理器中打开');
    assert.ok(reveal, '本地链接应给出文件定位项');
    reveal.action();
    await Promise.resolve();
    assert.deepEqual(shown, ['D:\\work\\out\\frame.png']);
});

test('showAIMessageContextMenu：宿主导出菜单出口缺失时静默返回（不抛、不开菜单）', () => {
    const {domain} = makeDomain({showContextMenu: null});
    assert.doesNotThrow(() => domain.showAIMessageContextMenu({target: {closest: () => null}, clientX: 0, clientY: 0}));
});

// B22：待办 / 改动列表的刷新不再经宿主端口绕回来。
// 这两条是「工厂内更早创建的实例 → 传给宿主 → 宿主再调回来」的典型回环：绕一圈之后
// 「谁决定重绘」看起来像宿主的职责，实际上只有本域的 transcriptView 在调。
// 断言的正是「直连 + 端口已删」两半；调用效果由 ai-transcript-view.test.ts 的行为断言覆盖
// （它已经在测 renderMessages 会调 renderTodos / updateChangesUI，且支线不刷面板外壳）。
test('B22：renderTodos / updateChangesUI 由工厂内实例直连，ports.ui 不再有这两个键', async () => {
    const {readFileSync} = await import('node:fs');
    const src = readFileSync(new URL('../../../src/ai/compose/chat-factory.ts', import.meta.url), 'utf8');
    assert.match(src, /renderTodos: todos\.renderTodos/, 'transcriptView 必须直连 todos 实例');
    assert.match(src, /updateChangesUI: changes\.updateChangesUI/, 'transcriptView 必须直连 changes 实例');
    assert.ok(!/ports\.ui\.renderTodos/.test(src), 'ports.ui.renderTodos 仍在：回环端口没删干净');
    assert.ok(!/ports\.ui\.updateChangesUI/.test(src), 'ports.ui.updateChangesUI 仍在：回环端口没删干净');
    assert.ok(!/^\s+renderTodos: \(\) => void;$/m.test(src), 'ChatPorts.ui 仍声明 renderTodos');
    assert.ok(!/^\s+updateChangesUI: \(\) => void;$/m.test(src), 'ChatPorts.ui 仍声明 updateChangesUI');
});
