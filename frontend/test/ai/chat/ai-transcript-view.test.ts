// ai-transcript-view.test.ts —— 消息区「绘制目标 + 全量重绘」的状态机测试。
//
// 提交 7：renderTarget / lastRenderedId / renderMessages / renderSideChatInto /
// renderMessagesInner 从 ai-panel.ts 搬进 chat/ai-transcript-view.ts（207 行，此前零测试）。
// 这一组测的不是「消息画得对不对」（那是既有渲染测试的事），而是**画到哪、谁推进游标、
// 异常后能不能复位**——这三条错了会表现成「支线把内容画到主面板」「切会话永远不贴底」，
// 且都只在真机偶发。
import test from 'node:test';
import assert from 'node:assert/strict';
import {setCompactRun} from '../../../src/ai/session/ai-compact-run.ts';

import {createAITranscriptView} from '../../../src/ai/chat/ai-transcript-view.ts';
import {conversationScrollState} from '../../../src/core/conversation/conversation-scroll-state.ts';

function makeEl() {
    const el: any = {
        className: '',
        textContent: '',
        innerHTML: '',
        dataset: {},
        scrollTop: 0,
        scrollHeight: 500,
        childNodes: [],
        setAttribute(name: string, value: string) { el[name] = value; },
        classList: {remove() {}, add() {}},
        append(...nodes: any[]) { for (const node of nodes) el.appendChild(node); },
        appendChild(node: any) {
            if (node && node.__isFragment) {
                for (const kid of node.childNodes.slice()) el.appendChild(kid);
                node.childNodes.length = 0;
                return node;
            }
            node.parentNode = el;
            el.childNodes.push(node);
            return node;
        },
        insertBefore(node: any, ref: any) {
            if (!ref) return el.appendChild(node);
            const at = el.childNodes.indexOf(ref);
            if (at < 0) return el.appendChild(node);
            if (node.parentNode) node.parentNode.removeChild(node);
            node.parentNode = el;
            el.childNodes.splice(at, 0, node);
            return node;
        },
        removeChild(node: any) {
            const at = el.childNodes.indexOf(node);
            if (at >= 0) el.childNodes.splice(at, 1);
            node.parentNode = null;
            return node;
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        style: {},
    };
    return el;
}

// 模块用 document.createElement 建载入态 / 状态条节点：给最小假 DOM。
// 桩：只实现被测代码用到的 createElement / createDocumentFragment —— 故走 any。
globalThis.document = globalThis.document || ({
    createElement: () => makeEl(),
    createDocumentFragment: () => {
        const fragment: any = {
            __isFragment: true,
            childNodes: [],
            querySelectorAll: () => [],
            appendChild(node: any) {
                node.parentNode = fragment;
                fragment.childNodes.push(node);
                return node;
            },
        };
        return fragment;
    },
} as any);

function makeEnv(options: any = {}) {
    const calls = [];
    // 「登记是否还活着」+ forget 次数：真执行器 forget 之后 tryApply 必拒，这里照此记账。
    let registered = false;
    let forgets = 0;
    const panelHost = makeEl();
    const session = Object.assign({id: 's1', messages: [{role: 'user', content: 'hi'}], changes: []}, options.session);
    const deps = {
        panelHost: () => panelHost,
        currentSession: () => (options.noSession ? null : session),
        sessionById: (id) => (id === 's1' ? session : null),
        sessionsPending: () => !!options.sessionsPending,
        renderSessionsLoading: () => calls.push('renderSessionsLoading'),
        streamOf: () => options.live || null,
        closeTurnUsagePop: () => calls.push('closeTurnUsagePop'),
        syncStreamView: () => calls.push('syncStreamView'),
        renderTodos: () => calls.push('renderTodos'),
        updateChangesUI: () => calls.push('updateChangesUI'),
        notifyStructure: () => calls.push('notifyStructure'),
        scheduleOutlineSync: () => calls.push('scheduleOutlineSync'),
        refreshSessionRail: () => calls.push('refreshSessionRail'),
        updateContextCount: () => calls.push('updateContextCount'),
        updateScrollButton: () => calls.push('updateScrollButton'),
        updateComposerTakeover: () => calls.push('updateComposerTakeover'),
        ensureProcessTicker: (bar, id) => calls.push('ticker:' + id + ':' + bar.dataset.processStart),
        renderLoadFailureCard: () => makeEl(),
        emptyState: (kind) => { calls.push('empty:' + kind); return makeEl(); },
        profileOf: () => ({profile: true}),
        renderWindowState: (_session, follow, host) => {
            options.onWindow?.(follow, host);
            return options.bounds ?? {start: options.start || 0};
        },
        renderArchivedSummaryCard: () => {
            calls.push('archivedCard');
            for (let i = 0; i < (options.archiveSize || 0); i++) panelHost.appendChild(makeEl());
        },
        renderLoadEarlier: (_count, newer) => calls.push(newer ? 'loadNewer' : 'loadEarlier'),
        groupTurns: (_session,start,end) => { options.observe?.(start,end); return options.groups || [{turn: 1}]; },
        renderTurn: (_group, _session, _last, _host, renderOptions) => {
            options.onTurn?.(renderOptions, _last);
            calls.push('renderTurn');
            if (options.renderTurnThrows) throw new Error('render boom');
        },
        appendInterruptedTurnNotice: () => calls.push('interruptedNotice'),
        paintRetryNote: (bar, note) => calls.push('retry:' + (note ? note.text : 'null')),
        paintQueueNote: (bar, note) => calls.push('queue:' + (note ? note.text : 'null')),
        stickBottomOn: () => !!options.stickBottom,
        setStickBottom: (value) => calls.push('setStickBottom:' + value),
        scrollToBottom: (smooth) => calls.push('scrollToBottom:' + smooth),
        inlineEditOf: () => options.inlineEdit || null,
        setInlineEdit: (edit) => calls.push('setInlineEdit:' + (edit ? 'x' : 'null')),
        snapshotInlineEdit: (edit) => ({snapshot: true}),
        restoreInlineEdit: () => calls.push('restoreInlineEdit'),
        ensureSessionLoaded: async () => {
            calls.push('load');
            const ok = !options.loadFails;
            // 真实宿主：无论成功失败都会清掉 _stub（失败时另打 _loadError）；不清的话
            // 载入态分支永远命中，测试会看不到「失败后重绘退出载入态」这条。
            if (session) session._stub = false;
            return ok;
        },
        touchHydrated: (id) => calls.push('touch:' + id),
        personaText: (text) => 'P:' + text,
        resetSlash: () => calls.push('resetSlash'),
        turnUsageAnchorConnected: () => !!options.usageAnchorConnected,
        // 轮次增量执行器：默认拒绝（走全量）；options.incremental 打开后接管。
        // forget / register 按真实现的作用记账：登记没了 tryApply 就得拒绝（桩若总说「能增量」，
        // 就测不出「视图主动作废登记」这类收口）。
        transcriptIncremental: {
            archiveSignature: () => String(options.archiveSig || ''),
            shellSignature: () => String(options.shellSig || ''),
            tryApply: () => {
                if (!options.incremental) return false;
                if (!registered) return false;
                calls.push('incrementalApply');
                return true;
            },
            register: () => {
                registered = true;
                calls.push('incrementalRegister');
            },
            forget: () => {
                registered = false;
                forgets += 1;
            },
            firstNode: () => null,
            lastNode: () => null,
        },
    };
    return {calls, view: createAITranscriptView(deps), panelHost, session, options, forgetsOf: () => forgets};
}

test('历史窗口传递右边界且不标记运行中的最后一轮，返回底部后恢复真实尾页', () => {
    const ranges: number[][] = [], last: boolean[] = [];
    const {view, options, calls} = makeEnv({
        session:{messages:Array.from({length:200}, () => ({role:'user'}))},
        observe:(start:number,end:number) => ranges.push([start,end]),
        onTurn:(_opts:unknown,tail:boolean) => last.push(tail),
    });
    view.renderMessages();
    options.bounds = {start:15,end:31};
    view.renderMessages(true);
    assert.deepEqual(ranges.at(-1), [15,31]);
    assert.equal(last.at(-1),false);
    assert.ok(calls.includes('loadNewer'));
    view.renderMessages(false);
    assert.deepEqual(ranges.at(-1),[184,undefined]);
    assert.equal(last.at(-1),true);
});

test('增量翻页刷新大纲位置，保留输入菜单及上下文统计', () => {
    const {view, calls} = makeEnv({incremental:true});
    view.renderMessages();
    calls.length = 0;
    view.renderPage();
    assert.ok(calls.includes('incrementalApply'));
    assert.ok(calls.includes('scheduleOutlineSync'));
    for (const name of ['updateContextCount','resetSlash','renderTodos','refreshSessionRail']) {
        assert.ok(!calls.includes(name), name);
    }
});

test('聊天样式与工作工具开关独立，切回工作会话恢复', () => {
    const {view, panelHost, session} = makeEnv({incremental:true});
    const classes = new Set<string>();
    panelHost.classList = {add: (name:string) => classes.add(name), remove: (name:string) => classes.delete(name)};
    for (const [mode, workTools] of [
        ['chat', false], ['chat', true], ['work', false],
    ] as const) {
        Object.assign(session, {mode, workTools});
        view.renderMessages();
        assert.equal(classes.has('ai-chat-mode'), mode === 'chat');
    }
});

test('长会话只推迟主面板旧轮的代码着色；切换后释放观察器，支线和末轮照常同步', () => {
    const original = globalThis.IntersectionObserver;
    const flags: boolean[] = [];
    let disconnected = 0;
    globalThis.IntersectionObserver = class {
        disconnect() { disconnected++; }
    } as unknown as typeof IntersectionObserver;
    try {
        const {view, session} = makeEnv({
            groups: Array.from({length: 32}, (_, i) => ({turn: i + 1})),
            onTurn: (opts) => flags.push(!!opts.deferCodeHighlight),
        });
        view.renderMessages();
        assert.deepEqual(flags, [...Array(31).fill(true), false]);
        flags.length = 0;
        view.renderSideChatInto(makeEl(), 's1');
        assert.deepEqual(flags, Array(32).fill(false));
        assert.equal(disconnected, 0);
        session.id = 's2';
        session.messages = [];
        view.renderMessages();
        assert.equal(disconnected, 1);
    } finally {
        if (original) globalThis.IntersectionObserver = original;
        else Reflect.deleteProperty(globalThis, 'IntersectionObserver');
    }
});

test('没有渲染目标时画到面板消息区、取当前会话', () => {
    const {view, panelHost, session} = makeEnv();
    assert.equal(view.msgHost(), panelHost);
    assert.equal(view.renderSessionOf(), session);
});

test('支线渲染把内容画进宿主容器，且不改面板游标', () => {
    const {view, calls, session} = makeEnv();
    const sideRoot = makeEl();
    view.renderMessages();
    assert.equal(view.lastRenderedId(), 's1');

    const ok = view.renderSideChatInto(sideRoot, 's1', false);
    assert.equal(ok, true);
    assert.equal(view.lastRenderedId(), 's1', '支线不能推进主面板游标');
    assert.ok(calls.includes('touch:s1'), '支线渲染要记最近使用（防淘汰）');
    // 支线渲染期间画的是支线容器：renderTurn 由 deps 记录，这里用 msgHost 的落点验证
    assert.equal(view.renderSessionOf(), session, '退出目标作用域后回到面板会话');
});

test('支线容器不存在时返回 false，不抛错', () => {
    const {view} = makeEnv();
    assert.equal(view.renderSideChatInto(null, 's1', false), false);
});

test('会话不存在时在宿主容器里写占位并返回 false', () => {
    const {view} = makeEnv();
    const sideRoot = makeEl();
    assert.equal(view.renderSideChatInto(sideRoot, 'gone', false), false);
    assert.match(sideRoot.textContent, /这个对话已不存在/);
});

test('渲染抛错时目标作用域必须复位（finally）', () => {
    const {view, panelHost} = makeEnv({renderTurnThrows: true});
    const sideRoot = makeEl();
    assert.throws(() => view.renderSideChatInto(sideRoot, 's1', false), /render boom/);
    assert.equal(view.msgHost(), panelHost, '抛错后必须回到面板容器');
});

test('面板外壳单例只在主面板渲染时刷新', () => {
    const {view, calls} = makeEnv();
    view.renderMessages();
    assert.ok(calls.includes('renderTodos'));
    assert.ok(calls.includes('updateChangesUI'));
    assert.ok(calls.includes('updateScrollButton'));

    const sideCalls = [];
    const sideEnv = makeEnv();
    sideEnv.view.renderSideChatInto(makeEl(), 's1', false);
    assert.ok(!sideEnv.calls.includes('renderTodos'), '支线渲染不刷面板外壳');
    assert.ok(!sideEnv.calls.includes('updateChangesUI'));
    assert.ok(!sideEnv.calls.includes('updateScrollButton'));
    assert.ok(!sideCalls.length);
});

test('keepScroll：同一会话保留原位，会话变了强制贴底并复位跟随', () => {
    const kept = makeEnv();
    kept.view.renderMessages(); // 第一次：游标定到 s1（这一次本来就是「会话变了」，贴底）
    kept.calls.length = 0;
    kept.panelHost.scrollTop = 120;
    kept.view.renderMessages(true);
    assert.equal(kept.panelHost.scrollTop, 120, '同一会话 + keepScroll 保留原位');
    assert.ok(!kept.calls.includes('scrollToBottom:false'), '不该强制贴底');

    const changed = makeEnv();
    changed.view.renderMessages(); // 第一次：游标定为 s1
    changed.view.resetRendered(); // 模拟「视图已不在这个会话上」
    changed.view.renderMessages(true);
    assert.ok(changed.calls.includes('setStickBottom:true'), '会话变了要复位贴底跟随');
    assert.ok(changed.calls.includes('scrollToBottom:false'));
});

test('首次读盘未完成时只画加载态，不进消息渲染', () => {
    const {view, calls} = makeEnv({sessionsPending: true});
    view.renderMessages();
    assert.deepEqual(calls, ['renderSessionsLoading']);
    assert.equal(view.lastRenderedId(), '', '加载态不推进游标');
});

test('懒加载会话先画载入态并顺手补水；补水失败时自己重绘退出载入态', async () => {
    const env = makeEnv({session: {id: 's1', messages: [], _stub: true}, loadFails: true});
    env.view.renderMessages();
    assert.ok(env.calls.includes('load'));
    assert.ok(!env.calls.includes('renderTurn'));
    const before = env.calls.filter((c) => c === 'resetSlash').length;
    await new Promise((resolve) => setTimeout(resolve, 0));
    const after = env.calls.filter((c) => c === 'resetSlash').length;
    assert.equal(after, before + 1, '补水失败后要重绘一次（否则面板永远停在「正在载入」）');
});

test('空会话与无 profile 走空状态，不画轮次', () => {
    const empty = makeEnv({session: {id: 's1', messages: []}});
    empty.view.renderMessages();
    assert.ok(empty.calls.includes('empty:empty'));
    assert.ok(!empty.calls.includes('renderTurn'));
});

test('标签页单独压缩时，状态条向共享时钟登记自己的会话和起始时间', () => {
    const env = makeEnv({incremental: true});
    setCompactRun({id: 'job', sessionId: 's1', startedAt: 456, buffer: ''});
    try {
        env.view.renderSideChatInto(makeEl(), 's1');
        assert.ok(env.calls.includes('ticker:s1:456'));
    } finally { setCompactRun(null); }
});

test('独立压缩起止更新增量正文，已有回复流时只显示一条进度', () => {
    for (const live of [null, {startedAt: 123}]) {
        const env = makeEnv({incremental: true, live});
        const bars = () => env.panelHost.childNodes.filter((n: any) => n.className === 'ai-streaming-bar');
        env.view.renderMessages();
        setCompactRun({id: 'job', sessionId: 's1', startedAt: 456, buffer: '摘要'});
        try {
            env.view.renderMessages(true);
            assert.equal(bars().length, 1);
            assert.equal(bars()[0].dataset.processStart, live ? '123' : '456');
            assert.equal(bars()[0].childNodes[1].textContent, '正在压缩上下文 · 已生成 2 字符');
        } finally { setCompactRun(null); }
        env.view.renderMessages(true);
        assert.equal(bars().length, live ? 1 : 0);
    }
});

test('有流时画状态条并恢复限流/排队提示；无流时挂中断横幅', () => {
    const live = makeEnv({live: {startedAt: Date.now(), roundId: 'r2', retryNote: {text: '等待', roundId: 'r2'}, queueNote: {text: '排队', roundId: 'r1'}}});
    live.view.renderMessages();
    assert.ok(live.calls.includes('retry:等待'));
    assert.ok(live.calls.includes('queue:null'), '旧轮次的排队提示不重画');
    assert.ok(live.calls.some(c => c.startsWith('ticker:s1:')));

    const idle = makeEnv();
    idle.view.renderMessages();
    assert.ok(idle.calls.includes('interruptedNotice'));
});

test('增量路径：复用轮次不重画，外壳按签名重建，浮层按锚点取舍（B3–B5）', () => {
    const env = makeEnv({usageAnchorConnected: true, shellSig: 'S1'});
    env.view.renderMessages(); // 首帧：会话变化，必然全量
    assert.ok(env.calls.includes('renderTurn'), '首帧走全量');
    assert.ok(!env.calls.includes('incrementalApply'), '首帧没有可复用的登记');

    env.options.incremental = true;
    env.calls.length = 0;
    env.panelHost.scrollTop = 90;
    env.view.renderMessages(true);
    assert.ok(env.calls.includes('incrementalApply'), '同会话第二次走增量');
    assert.ok(!env.calls.includes('renderTurn'), '增量不重画轮次');
    assert.ok(!env.calls.includes('archivedCard'), '外壳签名未变不重建');
    assert.ok(!env.calls.includes('closeTurnUsagePop'), '浮层锚点仍连接时保留');
    assert.equal(env.panelHost.scrollTop, 90, 'keepScroll 保留原位');

    env.options.shellSig = 'S2';
    env.calls.length = 0;
    env.view.renderMessages(true);
    assert.ok(env.calls.includes('interruptedNotice'), '实时外壳签名变化更新实时状态行');
    assert.ok(!env.calls.includes('archivedCard'), '归档不依赖实时外壳');
    assert.ok(!env.calls.includes('renderTurn'), '轮次仍不重画');

    env.options.usageAnchorConnected = false;
    env.calls.length = 0;
    env.view.renderMessages(true);
    assert.ok(env.calls.includes('closeTurnUsagePop'), '锚点失效后浮层必须关闭');
});

test('forceFull：跳过增量、整面重建（原地编辑收口用）', () => {
    // 编辑收口是「声明式」的全量：那一轮的 DOM 里还挂着编辑器，增量 keep 只看消息描述，
    // 会把它原样保留 → 编辑框留在原地不退，切会话再回才恢复。
    const env = makeEnv({incremental: true});
    env.view.renderMessages(); // 首帧全量，增量登记可用
    env.calls.length = 0;
    const forgetsBefore = env.forgetsOf();
    env.view.renderMessages(true, true);
    assert.ok(env.forgetsOf() > forgetsBefore, '强制全量前先作废增量登记');
    assert.ok(!env.calls.includes('incrementalApply'), '不许复用任何轮次节点');
    assert.ok(env.calls.includes('renderTurn'), '走全量重建，编辑器才会被正文换掉');

    // 不传 forceFull：增量照旧（编辑中的重绘靠它保留编辑器，不能把编辑内容冲掉）
    const editing = makeEnv({incremental: true, inlineEdit: {sessionId: 's1', index: 0}});
    editing.view.renderMessages();
    editing.calls.length = 0;
    editing.view.renderMessages(true);
    assert.ok(editing.calls.includes('incrementalApply'), '不加 forceFull 时仍走增量');
});

test('live updates keep 10,000 archive nodes without even enumerating them', () => {
    const {view, panelHost, calls, options, session} = makeEnv({incremental: true, archiveSize: 10000, archiveSig: 'stable', shellSig: '0'});
    view.renderMessages();
    const nodes = panelHost.childNodes;
    const first = nodes[0];
    let archiveReads = 0;
    panelHost.childNodes = new Proxy(nodes, {
        get(target, key, receiver) {
            if (/^\d+$/.test(String(key)) && Number(key) < 10_000) archiveReads++;
            return Reflect.get(target, key, receiver);
        },
    });
    for (let i = 1; i <= 10; i++) {
        options.shellSig = String(i);
        session.messages.push({role: 'assistant', content: 'new ' + i});
        view.renderMessages(true);
    }
    assert.equal(archiveReads, 0);
    assert.equal(calls.filter(name => name === 'archivedCard').length, 1);
    assert.equal(nodes[0], first);
    panelHost.childNodes = nodes; options.archiveSig = 'replaced';
    view.renderMessages(true);
    assert.equal(calls.filter(name => name === 'archivedCard').length, 2, '新归档版本时独立刷新');
});

test('只有跟随时允许收起旧轮，上翻、编辑、选择文字和拼接截图暂停回收', () => {
    const flags: boolean[] = [];
    const {view, panelHost, options} = makeEnv({incremental:true, onWindow:(follow:boolean) => flags.push(follow)});
    view.renderMessages(true);
    panelHost.scrollTop = 100;
    view.renderMessages(true);
    assert.equal(panelHost.scrollTop, 100);
    options.stickBottom = true;
    options.inlineEdit = {index:0};
    view.renderMessages(true);
    options.inlineEdit = null;
    panelHost.ownerDocument = {getSelection:()=>({isCollapsed:false,containsNode:(n:any)=>n===panelHost})};
    view.renderMessages(true);
    panelHost.ownerDocument = null;
    const {setScrollHeld}=conversationScrollState(panelHost);
    setScrollHeld(true);
    try { view.renderMessages(true); } finally { setScrollHeld(false); }
    view.renderMessages(true);
    assert.deepEqual(flags, [true,false,false,false,false,true]);
});

test('支线按自身宿主判定贴底，不继承主面板状态，原位重绘和展开历史不回收', () => {
    const flags: boolean[] = [];
    const {view} = makeEnv({incremental:true, onWindow:(follow:boolean) => flags.push(follow)});
    const host = makeEl();
    host.clientHeight = 200;
    conversationScrollState(host).setStickBottom(false);
    view.renderSideChatInto(host, 's1', true);
    host.scrollTop = 300;
    conversationScrollState(host).setStickBottom(true);
    view.renderSideChatInto(host, 's1', false);
    conversationScrollState(host).setStickBottom(false);
    view.renderSideChatInto(host, 's1', true);
    assert.deepEqual(flags, [false,true,false]);
});

test('回收判定拿到重绘前的实际宿主，支线和主面板分开测量', () => {
    const roots: unknown[] = [];
    const {view, panelHost} = makeEnv({onWindow:(_follow:boolean, host:unknown) => roots.push(host)});
    const side = makeEl();
    view.renderMessages();
    view.renderSideChatInto(side, 's1');
    view.renderMessages(true);
    assert.equal(roots[0], panelHost);
    assert.equal(roots[1], side);
    assert.equal(roots[2], panelHost);
});

test('侧聊无正文时展示独立占位，展开来源或追加提问后恢复消息', () => {
    for (const messages of [[], [{role:'user',content:'历史',sideInherited:true}], [{kind:'sidechat-context'}]] as any[][]) {
        const {view,calls} = makeEnv({session:{messages,sideOf:'p'}});
        const host = makeEl();
        view.renderSideChatInto(host, 's1');
        assert.ok(calls.includes('empty:side'));
        assert.ok(!calls.includes('renderTurn'));
        if (messages.length) {
            const expanded = makeEl();
            expanded.closest = () => expanded;
            view.renderSideChatInto(expanded, 's1');
            assert.ok(calls.includes('renderTurn'));
        }
        calls.length = 0;
        messages.push({role:'user',content:'新问题'});
        view.renderSideChatInto(host, 's1');
        assert.ok(calls.includes('renderTurn'));
    }
});

test('长历史侧聊只为可见窗口分组，展开后也按普通会话分页',()=>{
    const starts:number[]=[];
    const messages=Array.from({length:10001},(_,i)=>({role:'user',content:String(i),sideInherited:i<10000}));
    const {view,calls}=makeEnv({start:9900,session:{messages},observe:(at:number)=>starts.push(at)});
    const host:any=makeEl();
    view.renderSideChatInto(host,'s1',false,true);
    assert.equal(starts.at(-1),10000);
    assert.ok(!calls.includes('loadEarlier'));
    host.closest=()=>host;
    view.renderSideChatInto(host,'s1',false,true);
    assert.equal(starts.at(-1),9900);
    assert.ok(calls.includes('loadEarlier'));
});
