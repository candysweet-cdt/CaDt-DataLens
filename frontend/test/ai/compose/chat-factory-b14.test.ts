import {conversationScrollState} from '../../../src/core/conversation/conversation-scroll-state.ts';
// chat-factory-b14.test.ts —— B14：消息窗口 / 统计行 / 右键菜单迁进 chat-factory 后的接线守卫。
//
// 顶层端口键由 ai-panel-deps-contract 对账，但「端口拿到之后工厂到底怎么用」静态看不见：
// 比如窗口表写回的是宿主的那个 Map 还是自建副本、stats 隐藏时该不该继续画格子、
// 右键菜单的快捷行与目标专属命令顺序。这里用最小桩真跑一遍。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createChatDomain} from '../../../src/ai/compose/chat-factory.ts';

import {windowStartFrom} from '../../../src/ai/panel/pure-imports.ts';
import {transcriptPageEdge, transcriptRangeAt, transcriptRangeStep, type TranscriptRange} from '../../../src/ai/chat/ai-transcript-window.ts';

test('滑轨按目标整轮定位，跨大工具链和插话都不能截断目标，保护区可临时扩张', () => {
    const messages = Array.from({length:1000}, () => ({role:'user'} as any));
    messages.splice(301, 94, {role:'user', steer:true}, ...Array.from({length:93}, () => ({role:'tool'})));
    const session = {messages};
    const original = structuredClone(messages);
    for (const index of [300,301,330,394]) {
        assert.deepEqual(transcriptRangeAt(session,index), {start:300,end:395,len:1000});
    }
    assert.deepEqual(transcriptRangeAt(session,395), {start:395,end:411,len:1000});
    assert.deepEqual(transcriptRangeAt(session,999), {start:997,len:1000});
    assert.deepEqual(transcriptRangeAt(session,0,{start:984,len:1000}), {start:0,len:1000});
    assert.deepEqual(messages, original);
});

test('长回答远跳保留上下文，保护区优先，短回答与长思考不缩页', () => {
    const messages = Array.from({length:20}, () => [
        {role:'user', content:'q'}, {role:'assistant', content:'a'.repeat(1600), reasoning:'r'.repeat(3100)},
    ]).flat();
    const session = {messages};
    assert.deepEqual(transcriptRangeAt(session, 9), {start:4,end:12,len:40});
    assert.deepEqual(transcriptRangeAt(session, 9, {start:0,end:24,len:40}), {start:0,end:24,len:40});
    const next = transcriptRangeStep(session, {start:4,end:12,len:40}, true, {start:8,end:12});
    assert.ok((next.end ?? 40) > 12 && next.start <= 8);
    for (const item of messages) item.content = 'a';
    assert.deepEqual(transcriptRangeAt(session, 9), {start:4,end:36,len:40});
});

test('不同大小的整轮滚动往返不丢消息，保留可见区且不会累积整份历史', () => {
    const messages = Array.from({length:1000}, (_, i) => [
        {role:'user',content:String(i)}, {role:'assistant',reasoning:i % 7 ? '' : 'x'.repeat(60001)},
    ]).flat();
    const session = {messages};
    const len = messages.length;
    let state: TranscriptRange = {start:windowStartFrom(session,len),len};
    const seen = new Set<number>();
    for (const newer of [false,true]) {
        seen.clear();
        for (let step = 0; step < len; step++) {
            const end = state.end ?? len;
            for (let i = state.start; i < end; i++) seen.add(i);
            if (newer ? end === len : state.start === 0) break;
            const visible = newer ? {start:end-2,end} : {start:state.start,end:state.start+2};
            const next = transcriptRangeStep(session,state,newer,visible);
            assert.ok(next.start <= visible.start && (next.end ?? len) >= visible.end);
            assert.ok(newer ? (next.end ?? len) > end : next.start < state.start);
            assert.ok((next.end ?? len)-next.start <= 64);
            assert.equal(next.start % 2, 0);
            assert.equal((next.end ?? len) % 2, 0);
            state = next;
        }
        assert.equal(seen.size,len);
    }
    assert.equal(transcriptPageEdge(session,0,1),14);
});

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

test('首屏及前插最多 60 条，超出时整轮留给下一页', () => {
    const {domain} = makeDomain();
    const turn = (n: number) => [{role:'user'}, ...Array.from({length:n - 1}, () => ({role:'tool'}))];
    const messages = [...turn(40), ...turn(35), ...turn(30), ...turn(30)];
    const session = {id:'tools', messages};
    const before = structuredClone(session);
    const state = domain.renderWindowState(session);
    assert.equal(state.start, 75);
    assert.equal(windowStartFrom(session, state.start), 40);
    assert.equal(windowStartFrom(session, 40), 0);
    assert.deepEqual(session, before);
    messages.push({role:'assistant'});
    assert.equal(domain.renderWindowState(session).start, 75, '流式追加不移动已有窗口');
    assert.equal(windowStartFrom(session, messages.length), 105, '首次打开时不拆分超出预算的上一轮');
});

test('刚离开底部还未翻页，持续后台追加只补齐当前轮，新轮留给下页', () => {
    const session = {id:'reading',messages:Array.from({length:16}, () => ({role:'user'}))};
    const {domain} = makeDomain({ports:{currentSession:() => session}});
    const state = domain.renderWindowState(session);
    session.messages.push({role:'tool'}, {role:'assistant'}, {role:'user'});
    for (let n = 0; n < 100; n++) {
        session.messages.push({role:'user'});
        domain.renderWindowState(session, false);
        assert.equal(state.start, 0);
        assert.equal(state.end, 18);
    }
    session.messages.length = 5;
    assert.equal(domain.renderWindowState(session).end, undefined);
});

test('贴底连续追加 1000 轮只保留最近 16 轮，翻页和只读查询不收起历史', () => {
    const {domain} = makeDomain();
    const session = {id:'rolling', messages:[] as any[]};
    for (let i = 0; i < 1000; i++) {
        session.messages.push({role:'user', content:String(i)}, {role:'assistant'});
        const state = domain.renderWindowState(session, true);
        assert.equal(state.start, Math.max(0, session.messages.length - 32));
    }
    const state = domain.renderWindowState(session);
    state.start = windowStartFrom(session, state.start);
    assert.equal(domain.renderWindowState(session, true).start, 1936);
    session.messages.push({role:'user'});
    assert.equal(domain.renderWindowState(session).start, 1936);
    assert.equal(domain.renderWindowState(session, true).start, 1970);
    assert.equal(session.messages.length, 2001);
    assert.equal(session.messages[0].content, '0');
});

test('上翻期间暂停回收，恢复跟随时检查积压增长，跳转到历史则取消旧回收', () => {
    const {domain} = makeDomain();
    const session = {id:'reading', messages:Array.from({length:20}, () => ({role:'user'}))};
    const state = domain.renderWindowState(session, true);
    session.messages.push({role:'user'});
    assert.equal(domain.renderWindowState(session, false).start, 4);
    assert.equal(domain.renderWindowState(session, true).start, 5);
    session.messages.push({role:'user'});
    domain.renderWindowState(session, false);
    state.start = 0;
    assert.equal(domain.renderWindowState(session, true).start, 0);
    session.messages.push({role:'user'});
    assert.equal(domain.renderWindowState(session, true).start, 7);
    session.messages.length = 2;
    assert.equal(domain.renderWindowState(session, true).start, 0);
});

test('同轮思考、插话和工具输出超过首屏预算，不卸载已经展示的上文', () => {
    const {domain} = makeDomain();
    const reply = {role:'assistant', content:'', reasoning:''};
    const session = {id:'stream', messages:[{role:'user', content:'a'}, {role:'user'}, reply] as any[]};
    assert.equal(domain.renderWindowState(session, true).start, 0);
    reply.reasoning = 'x'.repeat(120_000);
    assert.equal(domain.renderWindowState(session, true).start, 0);
    session.messages.push({role:'user', steer:true});
    for (let i = 0; i < 127; i++) {
        session.messages.push({role:'tool',content:'结果'});
        assert.equal(domain.renderWindowState(session, true).start, 0);
    }
    assert.equal(windowStartFrom(session, session.messages.length), 1, '冷启动仍有独立预算');
});

test('新轮预算挤掉整段上文时，只回收两屏缓冲以外的旧轮；当前轮新输出不再触发回收', () => {
    const {domain, viewing, el} = makeDomain();
    const host = el.messages;
    host.clientHeight = 500;
    viewing.messages.push(...Array.from({length:16}, () => ({role:'user'})));
    const state = domain.renderWindowState(viewing, true);
    let measures = 0;
    domain.transcriptIncremental.visibleTurns = (root:any, screens:number) => {
        assert.equal(root, host);
        assert.equal(screens, 2);
        measures++;
        return {start:5,end:16,top:0,anchor:{parentNode:host}};
    };
    viewing.messages.push({role:'user'}, ...Array.from({length:80}, () => ({role:'tool'})));
    domain.renderWindowState(viewing, true, host);
    assert.equal(state.start, 5);
    viewing.messages.push({role:'assistant',content:'x'.repeat(140000)});
    domain.renderWindowState(viewing, true, host);
    assert.equal(state.start, 5);
    assert.equal(measures, 1);
});

test('支线前插的上文不会被工具追加收走，也不会被主面板的历史窗口截断', () => {
    const {domain, viewing, el} = makeDomain();
    viewing.messages.push(...Array.from({length:200}, () => ({role:'user'})));
    const main = domain.renderWindowState(viewing, false, el.messages);
    Object.assign(main, {start:15, end:31});
    const side = {clientHeight:500} as HTMLElement;
    const state = domain.renderWindowState(viewing, true, side);
    assert.deepEqual([state.start,state.end], [184,undefined]);
    state.start = 168;
    viewing.messages.push({role:'tool', content:'x'.repeat(120001)});
    assert.equal(domain.renderWindowState(viewing, true, side).start, 168);
    assert.deepEqual([main.start,main.end,main.len], [15,31,200]);
    assert.equal(domain.renderWindowState(viewing, true, {} as HTMLElement).start, 199);
});

test('首屏 12 万字符按正文及思考合计，恰好够时保留，插话和通知不切轮', () => {
    const messages = [
        {role:'user', content:'a'}, {role:'tool', content:'x'.repeat(59_999)},
        {role:'user'}, {role:'user', steer:true}, {role:'user', notice:true},
        {role:'assistant', reasoning:'y'.repeat(60_000)},
    ];
    assert.equal(windowStartFrom({messages}, messages.length), 0);
    messages[0].content = 'ab';
    assert.equal(windowStartFrom({messages}, messages.length), 2);
    messages[2].content = 'z'.repeat(120_001);
    assert.equal(windowStartFrom({messages}, messages.length), 2, '超大末轮必须完整显示');
});

test('只有一轮或没有用户边界时仍能看到整段历史', () => {
    const tools = Array.from({length:80}, () => ({role:'tool'}));
    assert.equal(windowStartFrom({messages:tools}, tools.length), 0);
    const messages = [{role:'user'}, {role:'user'}, ...tools];
    assert.equal(windowStartFrom({messages}, messages.length), 1);
    assert.equal(windowStartFrom({messages}, 1), 0);
    assert.equal(windowStartFrom({messages:[]}, 0), 0);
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
    'renderLoadFailureCard', 'emptyState', 'profileOf', 'groupTurns',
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
        statNodes: {
            statsTurns: node(),
            statsSpeed: node(),
            statsTotal: node(),
            statsCache: node(),
            statsTokenBtn: node(),
            statsSep: node(),
            statsCtxPct: node(),
            ctxRing: node({style: {setProperty: (k, v) => calls.push('ring:' + v)}}),
        },
    };
    const renderWindows = new Map();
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
            tickRetryNote: noop,
        },
        inlineEdit: {
            inlineEditOf: () => null, setInlineEdit: noop, snapshotInlineEdit: () => null,
            restoreInlineEdit: noop, canInlineEdit: () => false,
        },
        session: {
            ensureSessionLoaded: (s) => s, touchHydrated: noop, isSessionBusy: () => false,
            persistSessions: noop, sidecarStateOf: () => null, ensureArchivedSidecar: noop,
            renderWindows,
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
            branchSessionAt: noop, openSideChat: overrides.openSideChat || noop, bringBackToParent: noop,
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
    return {domain, calls, el, renderWindows, viewing};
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

test('整轮刚好铺满视口：补另一端不回收上一帧补入的轮次，阅读位置保持不变', () => {
    const {domain, el, viewing} = makeDomain();
    viewing.messages.push(...Array.from({length:60}, () => ({role:'user', reasoning:'x'.repeat(120001)})));
    const state = domain.renderWindowState(viewing);
    Object.assign(state, {start:25,end:29});
    const old = document.createElement, raf = globalThis.requestAnimationFrame;
    const frames: FrameRequestCallback[] = [];
    const host = el.messages;
    const rows = new Map<string, any>();
    document.createElement = (() => node({setAttribute:noop})) as any;
    globalThis.requestAnimationFrame = cb => frames.push(cb);
    Object.assign(host, {isConnected:true, clientHeight:400, dataset:{}, scrollHeight:400, addEventListener:noop,
        appendChild:(n:any) => rows.set(':scope > .' + n.className, n), querySelector:(s:string) => rows.get(s)});
    domain.transcriptView.lastRenderedId = () => viewing.id;
    const anchor = {parentNode:host, getBoundingClientRect:() => ({top:(25-state.start)*100-host.scrollTop})};
    domain.transcriptIncremental.visibleTurns = () => ({start:25,end:29,anchor,top:0});
    domain.transcriptView.renderPage = () => {
        host.scrollHeight = (state.end! - state.start)*100;
        domain.renderLoadEarlier(state.start);
        domain.renderLoadEarlier(60-state.end!, true);
    };
    try {
        domain.transcriptView.renderPage();
        for (let i = 0; frames.length && i < 8; i++) frames.shift()!(i);
        assert.equal(frames.length, 0, '上下两端不应交替请求补页');
        assert.deepEqual([state.start,state.end,host.scrollTop], [24,30,100]);
        assert.equal(anchor.getBoundingClientRect().top, 0);
    } finally { document.createElement = old; globalThis.requestAnimationFrame = raf; }
});

test('短尾自动前插只有空标记，保持贴底；同轮流式增长不反复回收，新轮恢复预算', () => {
    const {domain, el, viewing} = makeDomain({ports:{scroll:{stickBottomOn:() => true,
        setStickBottom:() => assert.fail('自动补屏不能解除贴底' )}}});
    const reply = {role:'assistant',content:'x'.repeat(120001)};
    viewing.messages.push(...Array.from({length:50}, () => ({role:'user'})), reply);
    const state = domain.renderWindowState(viewing, true);
    assert.equal(state.start, 49);
    const old = document.createElement, raf = globalThis.requestAnimationFrame;
    const frames: FrameRequestCallback[] = [];
    let marker: any;
    document.createElement = (() => node({setAttribute:noop})) as any;
    globalThis.requestAnimationFrame = cb => frames.push(cb);
    Object.assign(el.messages, {isConnected:true, clientHeight:500, scrollHeight:500, addEventListener:noop,
        appendChild:(n:any) => { marker = n; }, querySelector:(s:string) => s.endsWith('.ai-load-earlier') ? marker : null});
    domain.transcriptView.lastRenderedId = () => viewing.id;
    domain.transcriptView.renderPage = () => { el.messages.scrollHeight = 1400; };
    try {
        domain.renderLoadEarlier(state.start);
        assert.equal(marker.className, 'ai-load-earlier');
        assert.equal(marker.textContent, '');
        frames.shift()!(0);
        assert.equal(state.start, 33);
        assert.equal(el.messages.scrollTop, 1400);
        reply.content += 'y';
        assert.equal(domain.renderWindowState(viewing, true).start, 33);
        viewing.messages.push({role:'tool'});
        assert.equal(domain.renderWindowState(viewing, true).start, 33);
        viewing.messages.push({role:'user'});
        assert.equal(domain.renderWindowState(viewing, true).start, 52);
    } finally { document.createElement = old; globalThis.requestAnimationFrame = raf; }
});

test('loadEarlierMessages：重入闸与「已经到顶」两个前置都先返回，一次 DOM 都不碰', () => {
    const {domain, calls, el} = makeDomain();
    let touched = 0;
    // 消息区换成「读一次就记一笔」的探针：前置闸没拦住的话这里立刻能看见
    el.messages = new Proxy({}, {get: () => { touched += 1; return undefined; }});
    domain.renderWindowState({id: 's1', messages: [{role: 'user', content: 'a'}]});
    // ① 正在补更早消息（重入）→ 直接返回
    conversationScrollState(el.messages).paging = true;
    domain.loadEarlierMessages();
    assert.equal(touched, 0, '重入闸失效：第二次触发会重复插同一批消息');
    // ② 窗口起点已是 0（到顶）→ 直接返回
    conversationScrollState(el.messages).paging = false;
    domain.loadEarlierMessages();
    assert.equal(touched, 0, '到顶判定失效：会去查一个不存在的「更早消息」行');
    assert.deepEqual(calls, []);
});

test('renderStats：无消息时只画额度胶囊并收起弹层，不写四个格子', () => {
    const {domain, calls, el} = makeDomain();
    domain.renderStats();
    assert.deepEqual(calls, ['quota', 'hideStatsPops']);
    assert.equal(el.statNodes.statsTurns.textContent, '');
});

test('聊天权限常驻统计左侧，空会话仍可用，切回工作会话还原原按钮', () => {
    const session = {id: 'chat', mode: 'chat', messages: [] as unknown[]};
    const {domain, el} = makeDomain({ports: {currentSession: () => session}});
    const moves: string[] = [];
    el.permission = node();
    el.statsWrap = {prepend(button: any) {
        assert.equal(button, el.permission);
        button.parentElement = el.statsWrap;
        moves.push('stats');
    }};
    el.attachBtn = {after(button: any) {
        assert.equal(button, el.permission);
        button.parentElement = null;
        moves.push('composer');
    }};
    domain.renderStats();
    assert.deepEqual(moves, ['stats']);
    session.messages.push({role:'user'});
    domain.renderStats();
    session.mode = 'work';
    domain.renderStats();
    domain.renderStats();
    assert.deepEqual(moves, ['stats', 'composer']);
});

test('renderStats：有消息时按用量合计写四格，并按打开的弹层种类重绘', () => {
    const {domain, calls, el} = makeDomain({
        ports: {currentSession: () => ({id: 's1', messages: [{role: 'assistant', content: 'x'}]})},
    });
    domain.renderStats();
    assert.equal(el.statNodes.statsTurns.textContent, '2 轮 3 步');
    assert.equal(el.statNodes.statsTotal.textContent, '');
    assert.equal(el.statNodes.statsCtxPct.textContent, '0%');
    assert.deepEqual(calls.filter((c) => c === 'quota').length, 2, '额度胶囊画两次（首尾各一次）');
});

test('renderStats 只使用本次同步刷新传入的估算；独立刷新时重新计算', () => {
    const {domain, el} = makeDomain({
        ports: {currentSession: () => ({id: 's1', messages: [{role: 'assistant', content: 'x'}]})},
    });
    domain.renderStats({percent: 0.734});
    assert.equal(el.statNodes.statsCtxPct.textContent, '73%');
    domain.renderStats();
    assert.equal(el.statNodes.statsCtxPct.textContent, '0%', '独立刷新不复用旧预算，切换会话也不会沿用');
});

test('showAIMessageContextMenu：选区可引用到输入框或带到侧边会话', () => {
    const items = [], opened = [];
    const {domain, el, viewing, calls} = makeDomain({
        openSideChat: opts => opened.push(opts),
        showContextMenu: (list, x, y, options) => {
            assert.deepEqual([x, y, options], [1, 2, {variant: 'command'}]);
            items.push(...list);
        },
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
    const {row} = items[0];
    assert.deepEqual(row.map(({label, shortLabel, icon}) => [label, shortLabel, icon]), [
        ['复制所选', '复制', 'copy'], ['引用所选到输入框', '引用', 'quote'],
        ['在侧边会话中提问', '侧聊', 'sidechat'], ['全选对话', '全选', 'select-all'],
    ]);
    assert.deepEqual(items.slice(1).map(item => item.sep ? '--' : item.label), ['--', '复制这条消息', '过程步骤样式']);
    assert.equal(row[0].shortcut, 'Ctrl+C');
    row[0].action();
    items[2].action();
    assert.deepEqual(calls.filter(c => c.startsWith('copy:')), ['copy:所选文本', 'copy:AI 消息']);
    row[2].action();
    assert.deepEqual(opened,[{session:viewing,index:0,quote:'sel',selected:true}]);
    // 点击「引用所选到输入框」：走 host.addMessageQuote，scope 是 selection
    row[1].action();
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

test('无选区右键只新建空白侧聊，非主会话不提供嵌套入口', () => {
    const items = [], opened = [];
    const session:any = {id:'tab',messages:[{role:'user',content:'问题'}]};
    const {domain} = makeDomain({
        openSideChat: opts => opened.push(opts), showContextMenu: list => items.push(...list),
        ports: {sessionById: () => session},
    });
    const event = {target:{closest: sel => sel === '.ai-msg' ? {dataset:{aiIdx:'0'}} : null}};
    const target = {sessionId:'tab',body:node({contains:()=>false}) as any};
    window.getSelection = () => ({toString:()=> '其他区域的选区',anchorNode:{}}) as any;
    domain.showAIMessageContextMenu(event,target);
    assert.deepEqual(items[0].row.map(i => i.label), ['复制这条消息', '新建侧边会话', '全选对话']);
    items[0].row.find(i=>i.label==='新建侧边会话').action();
    assert.deepEqual(opened,[{session}]);
    for (const mode of [{mode:'chat'},{mode:'work',sideOf:'p'}]) {
        Object.assign(session,mode);
        items.length=0;
        domain.showAIMessageContextMenu(event,target);
        assert.deepEqual(items[0].row.map(i => i.label), ['复制这条消息', '全选对话']);
        assert.ok(!items.some(i=>i.label?.includes('侧边会话')));
    }
});

test('块菜单保留本页选区优先级；无选区侧聊只引用该块，切换主会话后不能误投', async () => {
    const items = [], opened = [], quotes = [];
    const source = {id:'source', messages:[{role:'user',content:'给个表格'},{role:'assistant',content:'表格前后还有文字'}]};
    let current = source;
    const {domain,calls} = makeDomain({showContextMenu:list=>items.push(...list),
        openSideChat:options=>opened.push(options), ports:{currentSession:()=>current,sessionById:()=>source}});
    const body:any = node({contains:n=>n===body});
    const table = {dataset:{mdTable:btoa('|x|\n|---|')},closest:()=>null};
    const event = {target:{closest:sel=>sel==='.ai-msg' ? {dataset:{aiIdx:'1'}} :
        sel==='.ai-table-wrap' ? {querySelector:()=>table} : null}};
    const tab = {sessionId:'source',body,addMessageQuote:q=>quotes.push(q)};
    const previous = window.getSelection;
    try {
        window.getSelection=()=>({anchorNode:body,focusNode:body,toString:()=> '片段'}) as any;
        domain.showAIMessageContextMenu(event,tab);
        assert.deepEqual(items.slice(0,3).map(i=>i.label),['复制所选','引用所选到输入框','在侧边会话中提问']);
        assert.equal(items.filter(i=>i.icon==='sidechat').length,1);
        items[1].action();
        assert.equal(quotes[0].content,'片段');
        assert.equal(items.at(-1).label,'更多操作');
        assert.equal(items.at(-1).defaultSubKey,undefined);
        window.getSelection=()=>null;
        items.length=0;
        domain.showAIMessageContextMenu(event,tab);
        await items.find(i=>i.icon==='sidechat').action();
        assert.deepEqual(opened,[{session:source,index:1,quote:'|x|\n|---|',selected:true}]);
        await items.find(i=>i.label==='引用到输入框').submenu.at(-1).action();
        assert.equal(quotes[1].content,'|x|\n|---|');
        items.length=0;
        domain.showAIMessageContextMenu(event);
        current={...source,id:'other'};
        await items.find(i=>i.label==='引用到输入框').submenu.at(-1).action();
        assert.ok(!calls.includes('quote:selection'));
    } finally {window.getSelection=previous;}
});

test('showAIMessageContextMenu：空白处不显示单键行，跨出消息区的选区不进入复制或引用', () => {
    const items = [];
    const {domain} = makeDomain({showContextMenu: list => items.push(...list)});
    const body = node({contains: anchor => anchor === body}) as any;
    const previousSelection = window.getSelection;
    try {
        window.getSelection = () => ({anchorNode: body, focusNode: {}, toString: () => '外部文字'}) as any;
        domain.showAIMessageContextMenu({target: {closest: () => null}}, {sessionId: 's1', body});
        assert.deepEqual(items.map(item => item.label), ['全选对话', '过程步骤样式']);
    } finally {
        window.getSelection = previousSelection;
    }
});

test('标签页右键按本页会话取消息，全选和引用不串到主面板', () => {
    const items = [], quotes = [];
    const tab = {id:'tab', messages:[{role:'assistant',content:'标签页回复'}]};
    const {domain, calls} = makeDomain({
        showContextMenu: list => items.push(...list),
        ports: {
            currentSession: () => ({id:'panel',messages:[{role:'user',content:'主面板'}]}),
            sessionById: id => id === tab.id ? tab : null,
        },
    });
    const body: any = node({contains: anchor => anchor === body});
    const event = {target:{closest: sel => sel === '.ai-msg' ? {dataset:{aiIdx:'0'}} : null}};
    const previousRange = document.createRange;
    const previousSelection = window.getSelection;
    let selected;
    try {
        window.getSelection = () => ({anchorNode:body,toString:()=> '本页选区',removeAllRanges:noop,addRange:noop}) as any;
        document.createRange = () => ({selectNodeContents: target => {selected=target;}}) as any;
        domain.showAIMessageContextMenu(event,{sessionId:'tab',body,addMessageQuote:q=>quotes.push(q)});
        items.find(i=>i.label==='复制整条回复').action();
        items[0].row.find(i=>i.label==='引用所选到输入框').action();
        items[0].row.find(i=>i.label==='全选对话').action();
        assert.equal(selected,body);
        assert.deepEqual(quotes,[{source:'assistant',index:0,scope:'selection',content:'本页选区'}]);
        assert.ok(calls.includes('copy:AI 消息') && !calls.includes('quote:selection'));
        items.length=0;
        domain.showAIMessageContextMenu(event,{sessionId:'tab',body});
        assert.ok(!items.flatMap(i => i.row || [i]).some(i=>i.label==='引用所选到输入框'),'没有可写输入框时不引用到主面板');
    } finally {
        document.createRange=previousRange;
        window.getSelection=previousSelection;
    }
});

test('showAIMessageContextMenu：右键文件引用芯片时依次给出「用默认应用打开」「在文件资源管理器中打开」', async () => {
    const items = [];
    const shown = [];
    const opened = [];
    const {domain, el, viewing} = makeDomain({
        showContextMenu: (list) => items.push(...list),
        ports: {
            currentSession: () => viewing,
            files: {
                openPath: noop, openVirtualDoc: noop, getScopeRoot: () => '',
                scopeRootOf: () => 'D:\\work',
                backend: {
                    ShowInFolder: async (p) => { shown.push(p); },
                    OpenWithDefaultApp: async (p) => { opened.push(p); },
                },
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
    assert.deepEqual(items[0].row.map(item => item.label), ['复制整条回复', '全选对话']);
    assert.deepEqual(items.slice(1).map(item => item.sep ? '--' : item.label),
        ['--', '复制代码', '用默认应用打开', '在文件资源管理器中打开', '过程步骤样式']);
    items[3].action();
    items[4].action();
    await Promise.resolve();
    assert.deepEqual(opened, ['D:\\work\\out\\frame-transparent.png']);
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

test('标签的上下分页保留可见锚点，主面板窗口与滚动位置独立',()=>{
    const {domain,el,viewing}=makeDomain();
    viewing.messages.push(...Array.from({length:100},()=>({role:'user'})));
    const side=node({clientHeight:400,scrollHeight:1600,scrollTop:100,querySelector:()=>null,
        addEventListener:noop,appendChild:noop}) as any;
    const panel=domain.renderWindowState(viewing,false,el.messages);
    const range=domain.renderWindowState(viewing,false,side);
    const state=conversationScrollState(side);
    const old=document.createElement,raf=globalThis.requestAnimationFrame;
    document.createElement=(()=>node({setAttribute:noop})) as any;
    globalThis.requestAnimationFrame=()=>1;
    domain.transcriptView.msgHost=()=>side;
    const anchor={parentNode:side,getBoundingClientRect:()=>({top:(85-range.start)*100-side.scrollTop})};
    domain.transcriptIncremental.visibleTurns=()=>({start:85,end:89,anchor,top:0});
    domain.transcriptView.renderProjection=()=>true;
    try{
        domain.renderLoadEarlier(range.start);
        state.page!(false);
        assert.equal(range.start,68);
        assert.equal(anchor.getBoundingClientRect().top,0);
        assert.equal(panel.start,84);
        assert.equal(el.messages.scrollTop,0);
        assert.equal(state.stickBottomOn(),false);
        assert.equal(state.lastTop,side.scrollTop);
        assert.equal(state.paging,false);
    }finally{
        document.createElement=old;globalThis.requestAnimationFrame=raf;
    }
});
