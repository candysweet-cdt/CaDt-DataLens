// chat-factory-context.test.ts —— B12：上下文/状态栏四个函数迁入 chat-factory 后的接线守卫。
// 顶层端口键由 ai-panel-deps-contract 对账，ui.context 这层嵌套键静态守卫看不见；
// 这里用最小 stub 真正调用一次，拼错键名 / 改坏 await 顺序都会红。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createChatDomain} from '../../../src/ai/compose/chat-factory.ts';

const noop = () => {};
// createChatDomain 会顺带装配七个模块，其中 reminders 在构造期挂 document 监听；
// 这里只给最小桩，让被测的四个函数能在 node 里跑起来（不改任何源码行为）。
// DOM 桩：node 环境没有 document / window，这里只给构造期用到的最小成员，整体 as any 放行
globalThis.document ??= {addEventListener: noop, removeEventListener: noop} as any;
// window 桩同理：matchMedia 只回最小 MediaQueryList 形状，as any 放行
globalThis.window ??= {addEventListener: noop, removeEventListener: noop, matchMedia: () => ({matches: false})} as any;
// B22：renderTodos / updateChangesUI 已从 ports.ui 移除（工厂内直连 todos / changes 实例）。
const noopUiKeys = [
    'syncStreamView',
    'notifyStructure', 'scheduleOutlineSync', 'refreshSessionRail', 'updateContextCount',
    'updateScrollButton', 'updateComposerTakeover', 'ensureProcessTicker',
    'renderLoadFailureCard', 'emptyState', 'profileOf',
    'groupTurns', 'appendInterruptedTurnNotice', 'paintRetryNote', 'paintQueueNote',
    'renderMessage', 'renderMarkdown', 'enhanceAICodeBlocks', 'resolveAIImages',
    'personaText', 'msgHost', 'resetSlash',
];

function makeDomain(overrides: any = {}) {
    const calls = [];
    const ctx = {
        buildApiMessages: () => [],
        assembleSystemContext: async () => ({
            text: 'system',
            meta: {
                agents: {loaded: false, chars: 0},
                memory: {loaded: false, chars: 0, count: 0},
                skills: {count: 0},
                env: {count: 0},
                attachments: {count: 0},
            },
        }),
        getAttachments: () => [],
        toolsTokenEstimate: () => 0,
        contextWindowOf: () => 128000,
        entryOf: () => ({}),
        estimateCurrentTokens: () => ({tokens: 0}),
        getBuildAnchor: () => null,
        syncCtxCompactButton: noop,
        showNote: noop,
        rememberPrompt: noop,
        ...overrides.ctx,
    };
    // 每个端口都包一层记录调用顺序，用来钉死 contextSummaryText 的 await 链。
    // 桩：ctx 的端口签名各不相同，entries 出来的是函数联合类型（不可直接调用），故 fn 标 any
    const tracked = Object.fromEntries(Object.entries(ctx).map(([key, fn]: [string, any]) => [key, (...args) => {
        calls.push(key);
        return fn(...args);
    }]));
    const el = Object.fromEntries([
        'ctxPopPct', 'ctxPopSize', 'ctxSegSystem', 'ctxSegTools', 'ctxSegMessages',
        'ctxTokSystem', 'ctxTokTools', 'ctxTokMessages', 'ctxTokSaved', 'ctxSavedTip',
    ].map((key) => [key, {textContent: '', style: {}, dataset: {}}]));
    const viewing = {id: 's1', messages: []};
    const domain = createChatDomain({
        el,
        panel: {},
        settings: {},
        currentSession: () => viewing,
        sessionById: () => viewing,
        streamOf: () => undefined,
        sessionsPending: () => false,
        anyStreaming: () => false,
        isOpen: () => true,
        positionOverlays: noop,
        // 桩：pending 端口多给一个 asks（真源契约只声明 approvals / hasAsk / envCreations），as any 放行
        pending: {approvals: () => new Map(), asks: () => new Map(), envCreations: () => new Map()} as any,
        files: {
            openPath: noop, openVirtualDoc: noop, getScopeRoot: () => '',
            scopeRootOf: () => '', backend: {}, rollbackGitPaths: noop, openLink: noop,
        },
        // 桩：noopUiKeys 展开的是动态键集合，静态类型看不见具体成员，as any 放行完整形状检查
        ui: {
            ...Object.fromEntries(noopUiKeys.map((key) => [key, noop])),
            profileOf: () => ({}),
            msgHost: () => ({}),
            // 桩：tracked 是「同名函数 + 记录调用」的通用代理，字段逐个对不上 ui.context 的显式签名，as any 放行
            context: tracked as any,
        } as any,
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
            fillArchivedSidecar: noop, openCompactSummary: noop,
            renderWindows: new Map(),
            loadingEarlier: {get: () => false, set: noop},
        },
        usage: {
            turnUsageTotal: () => 0, turnUsageChip: () => null, turnClockLabel: () => '',
            matchesAnchor: () => false, anchorConnected: () => false, closePop: noop, showPop: noop,
        },
        msg: {lastAssistantIndex: () => -1, lastUserIndex: () => -1},
        blocksUi: {},
        thinkingFold: new Map(),
        actions: {
            beginInlineEdit: noop, regenerateLast: noop, retryLast: noop,
            rewindToMessage: noop, branchSessionAt: noop, openSideChat: noop,
            bringBackToParent: noop, deliverMessageToSession: noop, openDeliver: noop,
        },
        approval: {decideApproval: noop, decideEnvCreation: noop},
        host: {
            flash: noop,
            askConfirm: noop,
            showContextMenu: noop,
            copyText: noop,
            addMessageQuote: noop,
            setToolChainStyle: noop,
            // 空会话作用域行的入口（本测试不触发点按，只要形状齐全）
            showWorkspacePicker: noop,
            openBranchMenu: null,
            dialogs: {openDialog: noop, closeDialog: noop, node: () => null, button: () => null},
        },
        stats: {usageModule: () => ({}), renderQuotaPill: noop, promptCache: () => ({}), hasHost: () => true},
    });
    return {domain, calls, el};
}

test('contextSummaryText：await 顺序为 assemble → remember → buildApiMessages，文案逐段正确', async () => {
    const {domain, calls} = makeDomain();
    const text = await domain.contextSummaryText();
    assert.deepEqual(calls.slice(0, 4), ['getAttachments', 'assembleSystemContext', 'rememberPrompt', 'buildApiMessages']);
    assert.match(text, /^上下文估算（字符近似，非精确 tokenizer）/);
    assert.match(text, /估算 tokens：0 \/ 窗口 128000（0\.0%）/);
    assert.match(text, /尚无 API 用量数据/);
});

test('contextSummaryText：指定会话时不读输入框附件', async () => {
    let attached = [];
    const {domain} = makeDomain({ctx: {
        getAttachments: () => { attached.push(1); return []; },
        assembleSystemContext: async (session, attachments) => {
            assert.deepEqual(attachments, []);
            return {text: 'system', meta: {agents: {loaded: false, chars: 0}, memory: {loaded: false, chars: 0}, skills: {count: 0}, env: {count: 0}, attachments: {count: 0}}};
        },
    }});
    await domain.contextSummaryText({id: 'other', messages: []});
    assert.deepEqual(attached, []);
});

test('noteForSession：只给当前查看会话塞提示，后台会话丢弃，ttl 透传', () => {
    const notes = [];
    const {domain} = makeDomain({ctx: {showNote: (text, isError, ttlMs) => notes.push([text, isError, ttlMs])}});
    domain.noteForSession('s2', '后台', true);
    assert.deepEqual(notes, []);
    domain.noteForSession('s1', '前台', false);
    assert.deepEqual(notes, [['前台', false, undefined]]);
    domain.noteForSession('s1', '判定提示', false, 8000);
    assert.deepEqual(notes.at(-1), ['判定提示', false, 8000]);
});

test('injectionStatusText：无 meta 给占位，有 meta 拼四段状态', () => {
    const {domain} = makeDomain();
    assert.equal(domain.injectionStatusText(null), '注入状态：—');
    assert.equal(domain.injectionStatusText({
        agents: {loaded: true, chars: 12},
        memory: {loaded: true, mode: 'full', chars: 34},
        skills: {count: 2},
        workspace: {loaded: true, files: 3, views: 1},
    }), '注入状态：AGENTS.md ✓ 12 字符 · 记忆 ✓ full 34 字符 · 技能 2 个 · 上下文 ✓ 3 个文件 · 1 个标签页');
});

test('paintCtxPop：走宿主 el 端口写 DOM，并在末尾同步压缩按钮', () => {
    const {domain, el, calls} = makeDomain({ctx: {
        buildApiMessages: () => [{role: 'system', content: 'x'}],
        toolsTokenEstimate: () => 7,
    }});
    domain.paintCtxPop({id: 's1'}, 'system');
    assert.equal(el.ctxPopPct.textContent, '0%');
    assert.match(el.ctxPopSize.textContent, /^~0 \/ 128K/);
    assert.equal(calls.at(-1), 'syncCtxCompactButton');
});
