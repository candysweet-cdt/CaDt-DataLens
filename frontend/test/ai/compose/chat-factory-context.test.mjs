// chat-factory-context.test.mjs —— B12：上下文/状态栏四个函数迁入 chat-factory 后的接线守卫。
// 顶层端口键由 ai-panel-deps-contract 对账，ui.context 这层嵌套键静态守卫看不见；
// 这里用最小 stub 真正调用一次，拼错键名 / 改坏 await 顺序都会红。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createChatDomain} from '../../../src/ai/compose/chat-factory.ts';

const noop = () => {};
// createChatDomain 会顺带装配七个模块，其中 reminders 在构造期挂 document 监听；
// 这里只给最小桩，让被测的四个函数能在 node 里跑起来（不改任何源码行为）。
globalThis.document ??= {addEventListener: noop, removeEventListener: noop};
globalThis.window ??= {addEventListener: noop, removeEventListener: noop, matchMedia: () => ({matches: false})};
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

function makeDomain(overrides = {}) {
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
    const tracked = Object.fromEntries(Object.entries(ctx).map(([key, fn]) => [key, (...args) => {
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
        pending: {approvals: () => new Map(), asks: () => new Map(), envCreations: () => new Map()},
        files: {
            openPath: noop, openVirtualDoc: noop, getScopeRoot: () => '',
            scopeRootOf: () => '', backend: {}, rollbackGitPaths: noop, openLink: noop,
        },
        ui: {
            ...Object.fromEntries(noopUiKeys.map((key) => [key, noop])),
            profileOf: () => ({}),
            msgHost: () => ({}),
            context: tracked,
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
            renderWindows: new Map(),
            loadingEarlier: {get: () => false, set: noop},
        },
        usage: {
            turnUsageTotal: () => 0, turnUsageChip: () => null, turnClockLabel: () => '',
            matchesAnchor: () => false, closePop: noop, showPop: noop,
        },
        msg: {lastAssistantIndex: () => -1, lastUserIndex: () => -1, stepMode: () => 'full'},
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

test('noteForSession：只给当前查看会话塞提示，后台会话丢弃', () => {
    const notes = [];
    const {domain} = makeDomain({ctx: {showNote: (text, isError) => notes.push([text, isError])}});
    domain.noteForSession('s2', '后台', true);
    assert.deepEqual(notes, []);
    domain.noteForSession('s1', '前台', false);
    assert.deepEqual(notes, [['前台', false]]);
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
