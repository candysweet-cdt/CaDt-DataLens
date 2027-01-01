// ai-session-disk.test.ts：懒加载会话的不变量。
// 这一层的错误是「不可逆」的（用空正文重写 3MB 历史），所以护栏必须有测试盯着：
//   1. 占位会话（只有 meta）写盘只能写 meta，绝不触发日志 append / rewrite；
//   2. 占位的 messageCount / turnTs 必须沿用 meta 缓存值，否则会把 0 写回 meta.json；
//   3. 归档 / 清空 / 整份重写三个入口拒绝占位；
//   4. hydrateSession 就地补正文，引用不变、占位标记清干净、条数回到现算。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createSessionDiskStore, createAIConversationLog} from '../../../src/ai/session/ai-session-disk.ts';
import {normalizeSession as decodeSession} from '../../../src/ai/session/ai-session-normalize.ts';
import {setSessionArchiveGroup} from '../../../src/ai/session/side-work.ts';
import {
    buildSessionMeta,
    encodeMessageEvent,
    encodeSessionHeader,
    encodeSessionLines,
    metaSignature,
} from '../../../src/ai/session/ai-session-store.ts';

// 桩 deps 只给本文件关心的 backend（外加已废弃的 normalizeMessage 选项，真实归一由
// toStubs 的第二个实参给）：SessionDiskStoreDeps 还要求 genId、onError，桩不为它们补空
// 实现，工厂签名在这里整体放宽到 any（与 ai-tool-wiring.test.ts 的 `({} as any)` 同套路）。
const createDiskStore = createSessionDiskStore as any;

// 正文与 meta 必须同源：logOf 写的消息形状，meta 的 messageCount / turnTs 就得算出同一个值，
// 否则「补水后签名不该误判成 meta 变了」这条不变量会被假数据自己打破。
function msgsOf(count) {
    return new Array(count).fill(0).map((unused, i) => ({
        role: i % 2 ? 'assistant' : 'user',
        content: 'msg' + i,
        ts: 2000 + i,
    }));
}

function logOf(id, count) {
    // 事件数组混装 header 与 msg 两种形状（encodeMessageEvent 还可能返回 null），
    // 按单一字面量推断会把 push 卡住，这里放宽到 any[]。
    const events: any[] = [encodeSessionHeader({id, title: 'T-' + id, workspace: 'D:/w', createdAt: 1000})];
    msgsOf(count).forEach((message, i) => {
        events.push(encodeMessageEvent(message, 'm-' + id + '-' + i, false));
    });
    return encodeSessionLines(events);
}

function makeStore(counts) {
    const metas = Object.entries(counts).map(([id, count]) => buildSessionMeta({
        id,
        title: 'T-' + id,
        workspace: 'D:/w',
        createdAt: 1000,
        updatedAt: 3000,
        messages: msgsOf(count),
    }));
    const calls = {meta: [], append: 0, rewrite: 0, read: 0};
    const backend = {
        AISessionList: async () => metas.map((meta) => JSON.stringify(meta)),
        AISessionRead: async (id) => {
            calls.read++;
            return logOf(id, counts[id]);
        },
        AISessionWriteMeta: async (id, text) => { calls.meta.push({id, meta: JSON.parse(text)}); },
        AISessionAppend: async () => { calls.append++; },
        AISessionRewrite: async () => { calls.rewrite++; },
        AISessionDelete: async () => {},
    };
    const normalizeMessage = (raw) => (raw && raw.role
        ? {role: raw.role, content: String(raw.content || ''), ts: Number(raw.ts) || 0, _mid: raw._mid}
        : null);
    const store = createDiskStore({backend, normalizeMessage});
    const normalizeSession = (raw) => ({...raw, messages: [], archived: []});
    return {store, calls, normalizeSession, backend};
}

test('侧聊首发预检期间的全表保存不写空壳，未知版本占位不能写元数据',async()=>{
    const {store,calls}=makeStore({});
    await store.persistSession({id:'side-v1-a',sideChatMode:'work',_sending:true,messages:[]});
    await store.persistSession({id:'side-v1-b',sideChatMode:'unsupported',_stub:true});
    assert.deepEqual(calls,{meta:[],append:0,rewrite:0,read:0});
});

test('整组归档和恢复只写占位元数据，重新读盘仍能区分独立归档', async () => {
    const {store,calls} = makeStore({p:2,s:3,old:4});
    const metas = await store.loadMetas();
    for (const meta of metas) {
        if (meta.id !== 'p') Object.assign(meta,{sideOf:'p',sideWorkVersion:1,sideChatMode:'ask'});
        if (meta.id === 'old') meta.archivedAt = 1;
    }
    const rows = store.toStubs(metas,decodeSession);
    const persistGroup = async (group:any[],archived:boolean) => {
        setSessionArchiveGroup(group.find(s=>s.id==='p'),group,archived);
        for (const s of group) await store.persistSession(s);
    };
    await persistGroup(rows,true);
    assert.equal(calls.meta.length,2);
    const disk = metas.map(meta=>calls.meta.find(row=>row.id===meta.id)?.meta ?? meta);
    const restored = store.toStubs(disk,decodeSession);
    await persistGroup(restored,false);
    assert.equal(calls.meta.length,4);
    assert.deepEqual(calls.meta.filter(row=>row.id==='s').map(({meta})=>
        [meta.sideArchivedWithParent,!!meta.archivedAt,meta.messageCount]),[[true,true,3],[false,false,3]]);
    assert.equal(restored.find(s=>s.id==='old').archivedAt,1);
    assert.equal(calls.read + calls.append + calls.rewrite,0);
});

test('toStubs 只产占位、不读正文，条数来自 meta', async () => {
    const {store, calls, normalizeSession} = makeStore({a: 3, b: 5});
    const stubs = store.toStubs(await store.loadMetas(), normalizeSession);
    assert.equal(stubs.length, 2);
    assert.ok(stubs.every((session) => session._stub === true));
    assert.deepEqual(stubs.map((session) => session._msgCount), [3, 5]);
    // 排序键缓存：占位没有正文，列表的时间与顺序只能靠 meta 里的轮次起点
    assert.deepEqual(stubs.map((session) => session._turnTs), [2002, 2004]);
    assert.equal(calls.read, 0, '列表阶段不应该读任何正文');
});

test('占位写盘只写 meta：未改不写，改 unread 只写一次且条数不能变 0', async () => {
    const {store, calls, normalizeSession} = makeStore({a: 3});
    const stubs = store.toStubs(await store.loadMetas(), normalizeSession);

    await store.persistSession(stubs[0]);
    assert.equal(calls.meta.length, 0, '没改过的占位不该写 meta');

    stubs[0].unread = 'done';
    await store.persistSession(stubs[0]);
    assert.equal(calls.meta.length, 1);
    assert.equal(calls.meta[0].meta.unread, 'done');
    assert.equal(calls.meta[0].meta.messageCount, 3, '条数必须沿用占位缓存，不能写成 0');
    assert.equal(calls.meta[0].meta.turnTs, 2002, '轮次起点同理，不能写成 0');
    assert.equal(calls.append, 0, '占位绝不能追加日志');
    assert.equal(calls.rewrite, 0, '占位绝不能整份重写日志');
});

test('未改动的占位会话跳过写队列，随后显式保存仍写入新值', async () => {
    const {store, calls, normalizeSession} = makeStore({a: 3});
    const [stub] = store.toStubs(await store.loadMetas(), normalizeSession);
    const unchanged = store.persistSession(stub);
    stub.title = '改名';
    await unchanged;
    assert.deepEqual(calls.meta, []);

    await store.persistSession(stub);
    assert.equal(calls.meta.length, 1);
    assert.equal(calls.meta[0].meta.title, '改名');
});

test('占位写入尚在进行时，改回旧值也会排入写队列', async () => {
    const {store, calls, normalizeSession} = makeStore({a: 3});
    const [stub] = store.toStubs(await store.loadMetas(), normalizeSession);
    const originalTitle = stub.title;
    stub.title = '临时标题';
    const first = store.persistSession(stub);
    await Promise.resolve();
    assert.equal(calls.meta.length, 1);

    stub.title = originalTitle;
    await Promise.all([first, store.persistSession(stub)]);
    assert.deepEqual(calls.meta.map(({meta}) => meta.title), ['临时标题', originalTitle]);
});

test('归档 / 清空 / 整份重写拒绝占位会话', async () => {
    const {store, normalizeSession} = makeStore({a: 3});
    const stubs = store.toStubs(await store.loadMetas(), normalizeSession);
    for (const call of [
        () => store.commitCompact(stubs[0], 1, null, () => true, assert.fail),
        () => store.resetSession(stubs[0]),
        () => store.rewriteSession(stubs[0]),
    ]) {
        assert.throws(call, /尚未加载/);
    }
});

test('hydrateSession 就地补正文：引用不变、标记清干净、条数回到现算', async () => {
    const {store, calls, normalizeSession} = makeStore({a: 3});
    const stubs = store.toStubs(await store.loadMetas(), normalizeSession);
    const stub = stubs[0];
    const ok = await store.hydrateSession(stub);
    assert.equal(ok, true);
    assert.equal(calls.read, 1);
    assert.equal(stub._stub, undefined, '补完不能还留着占位标记');
    assert.equal(stub.messages.length, 3);
    assert.equal(buildSessionMeta(stub).messageCount, 3);
    // 补完的指纹签名要按真实正文重算，否则下一次 persist 会误判「meta 变了」再写一遍
    assert.equal(stub._metaSig, metaSignature(buildSessionMeta(stub)));
    // 占位已清除 → 再 hydrate 是 no-op
    assert.equal(await store.hydrateSession(stub), true);
    assert.equal(calls.read, 1);
});

test('并发补水去重：同一会话同时 hydrate 只读一次正文', async () => {
    const {store, calls, normalizeSession} = makeStore({a: 3});
    const stubs = store.toStubs(await store.loadMetas(), normalizeSession);
    const stub = stubs[0];
    // 启动批量补水（hydrateSessions）与「渲染到占位就补水」的按需补水面是两条独立入口，
    // 会同时盯上同一个会话：两份整份 JSONL 重放对大文件是成倍 IO，后完成的那份还会
    // 覆盖先完成的写入基线（_logStat）。
    const [first, second] = await Promise.all([
        store.hydrateSession(stub),
        store.hydrateSession(stub),
    ]);
    assert.equal(first, true);
    assert.equal(second, true);
    assert.equal(calls.read, 1, '同一会话并发补水只能读一次正文');
    assert.equal(stub.messages.length, 3);
});

test('hydrateSession 与 reloadSession 互斥：同一会话不会并行整份重放', async () => {
    const {store, calls, normalizeSession} = makeStore({a: 3});
    const stubs = store.toStubs(await store.loadMetas(), normalizeSession);
    const stub = stubs[0];
    // 按需补水（ensureSessionLoaded）与另一窗口写入触发的整份重读（handleResourceChange）
    // 是两条独立入口：并行读同一会话会成倍 IO，后完成的还会用旧快照覆盖新内容与基线。
    const [hydrated, reloaded] = await Promise.all([
        store.hydrateSession(stub),
        store.reloadSession(stub),
    ]);
    assert.equal(hydrated, true);
    assert.equal(reloaded, true);
    assert.equal(calls.read, 2, '两次整份重放是串行执行，不会并行');
    assert.equal(stub.messages.length, 3);
});

test('requireBody 同时拒绝正文读取失败的会话（不能拿残缺内容覆盖真源）', async () => {
    const {store} = makeStore({a: 3});
    const broken = {id: 'a', title: 'a', messages: [], archived: [], _loadError: 'session-too-large: …'};
    assert.throws(() => store.resetSession(broken), /读取失败/);
    assert.throws(() => store.rewriteSession(broken), /读取失败/);
    assert.throws(() => store.commitCompact(broken, 0, null, () => true, assert.fail), /读取失败/);
});

test('对话日志：占位 / 正文读取失败的会话不写 md（SaveFile 整份覆盖会抹掉历史）', async () => {
    const saved = [];
    const log = createAIConversationLog({
        backend: {
            SaveFile: async (path, text) => { saved.push({path, text}); },
            SaveDataURL: async () => {},
            AIEnsureDir: async () => {},
        },
        getConfig: () => ({logEnabled: true, profiles: []}),
        ensureLogDir: async () => 'D:/logs',
        persistSessions: () => {},
        flash: () => {},
        notifyFailure: () => {},
        askStateLabel: () => '',
        askResultText: () => '',
        joinPath: (a, b) => a + '/' + b,
    });
    const stub = {id: 's1', title: 't', messages: [], archived: [], _stub: true};
    await log.saveConversationLog(stub);
    assert.equal(saved.length, 0, '占位会话不能覆盖 md 日志');
    const broken = {id: 's2', title: 't', messages: [], archived: [], _loadError: '超限'};
    await log.saveConversationLog(broken);
    assert.equal(saved.length, 0, '正文读取失败的会话不能覆盖 md 日志');
    const healthy = {id: 's3', title: 't', messages: [{role: 'user', content: 'hi', ts: 1}], archived: []};
    await log.saveConversationLog(healthy);
    assert.equal(saved.length, 1, '正常会话照常落 md');
});

test('对话日志：压缩明细只落在 Markdown 的「压缩记录」里（界面与模型不展示）', async () => {
    const saved: string[] = [];
    const log = createAIConversationLog({
        backend: {
            SaveFile: async (path, text) => { saved.push(text); },
            SaveDataURL: async () => {},
            AIEnsureDir: async () => {},
        },
        getConfig: () => ({logEnabled: true, profiles: []}),
        ensureLogDir: async () => 'D:/logs',
        persistSessions: () => {},
        flash: () => {},
        notifyFailure: () => {},
        askStateLabel: () => '',
        askResultText: () => '',
        joinPath: (a, b) => a + '/' + b,
    });
    const summary = {
        text: '摘要正文', createdAt: 1760000000000, upTo: 3, cutKind: 'user-turn',
        before: {messages: 12, archived: 3},
        coverage: {from: 0, to: 3, chars: 900, truncated: false, degraded: false},
        archiveKey: 'compact-history-abc', archiveTruncated: true, archiveBytes: 4096,
        trigger: {
            kind: 'auto', causes: ['auto', 'threshold'], estimate: 326376, after: 257152, windowSize: 128000,
            threshold: 0.8, limits: {soft: 102400, hard: 115200, target: 76800}, model: 'm1', profileName: 'p1',
            archived: 3, retained: 4, requests: 2, auxiliaryTokens: 1234, elapsedMs: 111000, maxTokens: 65536,
            retainBudget: 146800, degraded: true, instruction: '',
        },
    };
    const session = {id: 's1', title: 't', messages: [{role: 'user', content: 'hi', ts: 1}], archived: [], summary};
    await log.saveConversationLog(session);
    assert.equal(saved.length, 1);
    const md = saved[0];
    assert.match(md, /### 压缩记录/);
    assert.match(md, /触发：自动触发 · 原因：自动、达到阈值 · 模型：m1（p1）/);
    assert.match(md, /归档 3 条（压缩前共 12 条） · 保留 4 条/);
    assert.match(md, /上下文：压前约 326376 tokens → 压后约 257152 tokens（释放 69224） · 窗口 128000 · 阈值 80% · 软线 102400 \/ 硬线 115200 \/ 目标 76800/);
    assert.match(md, /摘要：上限 65536 tokens · 保留预算 146800 tokens · 请求 2 次 · 摘要用量 1234 tokens · 耗时 111\.0 秒/);
    assert.match(md, /摘要已降级（保留前一份） · 切分=用户回合 · 归档副本 compact-history-abc（保存头尾；全文 4096 字节）/);

    // 旧摘要没有 trigger：不写压缩记录小节，摘要正文照旧。
    saved.length = 0;
    await log.saveConversationLog({id: 's4', title: 't', messages: [{role: 'user', content: 'hi', ts: 1}], archived: [],
        summary: {text: '只有正文'}});
    assert.equal(saved.length, 1);
    assert.doesNotMatch(saved[0], /### 压缩记录/);
    assert.match(saved[0], /只有正文/);
});

test('对话日志：首份写入阻塞时，连续 30 轮只补写最新完整内容', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let releaseFirst = () => {};
    const firstWrite = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const saved: string[] = [];
    const log = createAIConversationLog({
        backend: {
            SaveFile: async (_path, text) => {
                saved.push(text);
                if (saved.length === 1) await firstWrite;
            },
            SaveDataURL: async () => {},
        },
        getConfig: () => ({logEnabled: true, profiles: []}),
        ensureLogDir: async () => 'D:/logs',
        persistSessions: () => {},
        flash: () => {},
        notifyFailure: () => {},
        askStateLabel: () => '',
        askResultText: () => '',
        joinPath: (a, b) => a + '/' + b,
    });
    const session = {id: 's1', title: 't', messages: [], archived: []};
    const waitForWrites = () => new Promise<void>((resolve) => setImmediate(resolve));
    for (let turn = 1; turn <= 30; turn++) {
        session.messages.push({role: 'user', content: '排队消息 ' + turn, ts: turn});
        log.queueLogSave(session);
        assert.equal(log.hasPendingLog(session.id), true);
        if (turn < 30) t.mock.timers.tick(400);
        if (turn === 1) await waitForWrites();
    }
    assert.equal(saved.length, 1);
    releaseFirst();
    await waitForWrites();
    t.mock.timers.tick(400);
    await waitForWrites();
    assert.equal(saved.length, 2);
    assert.deepEqual(saved[1].match(/排队消息 \d+/g), session.messages.map((message) => message.content));

    session.messages.push({role: 'user', content: '新一轮', ts: 31});
    log.queueLogSave(session);
    t.mock.timers.tick(400);
    await waitForWrites();
    assert.equal(saved.length, 3);
    assert.match(saved[2], /新一轮/);
    assert.equal(log.hasPendingLog(session.id), false);
});

test('hydrateSession 读失败：清占位 + 打 _loadError（等于禁止写盘）', async () => {
    const writes = {meta: 0, append: 0, rewrite: 0};
    const store = createDiskStore({
        backend: {
            AISessionList: async () => [],
            AISessionRead: async () => { throw new Error('boom'); },
            AISessionWriteMeta: async () => { writes.meta++; },
            AISessionAppend: async () => { writes.append++; },
            AISessionRewrite: async () => { writes.rewrite++; },
            AISessionDelete: async () => {},
        },
    });
    // 桩会话只有被测路径关心的几个键：hydrateSession 读失败后会补写 _loadError，
    // 字面量推断里没有这个键，接收变量放宽到 any。
    const stub: any = {id: 'x', title: 'x', messages: [], archived: [], _stub: true, _msgCount: 4};
    const ok = await store.hydrateSession(stub);
    assert.equal(ok, false);
    assert.equal(stub._stub, undefined, '不能永远停在「正在载入」');
    assert.match(stub._loadError, /boom/);
    // 带 _loadError 的会话被 persistSession 直接跳过：读不出来就绝不写（避免覆盖磁盘历史）
    await store.persistSession(stub);
    assert.equal(writes.meta, 0);
    assert.equal(writes.append, 0);
    assert.equal(writes.rewrite, 0);
});

test('sameLogStat 比较 exists/mtime/size，纳秒优先', () => {
    const {store} = makeStore({a: 0});
    assert.equal(store.sameLogStat({exists: true, mtimeMs: 1, size: 2}, {exists: true, mtimeMs: 1, size: 2}), true);
    assert.equal(store.sameLogStat({exists: true, mtimeMs: 1, size: 2}, {exists: true, mtimeMs: 2, size: 2}), false);
    assert.equal(store.sameLogStat({exists: true, mtimeMs: 1, size: 2}, {exists: false, mtimeMs: 1, size: 2}), false);
    assert.equal(store.sameLogStat(null, {exists: false, mtimeMs: 0, size: 0}), false, '未知基线不能当成“相同”');
    // 同一毫秒、同尺寸、内容不同：只有纳秒能看出来（否则交接协议跳过重读，后续 truncate 裁掉对方新增）
    assert.equal(store.sameLogStat(
        {exists: true, mtimeMs: 100, mtimeNs: 100000000, size: 2},
        {exists: true, mtimeMs: 100, mtimeNs: 100500000, size: 2},
    ), false, '纳秒不同必须判成变了');
    assert.equal(store.sameLogStat(
        {exists: true, mtimeMs: 100, mtimeNs: 100000000, size: 2},
        {exists: true, mtimeMs: 100, mtimeNs: 100000000, size: 2},
    ), true);
    // 老后端只给毫秒：退回毫秒比较，不能因为缺 mtimeNs 就永远判「变了」
    assert.equal(store.sameLogStat(
        {exists: true, mtimeMs: 100, size: 2},
        {exists: true, mtimeMs: 100, size: 2},
    ), true);
});

test('whenIdle 等写队列排空后再返回成功', async () => {
    let releaseAppend;
    const appendGate = new Promise((resolve) => { releaseAppend = resolve; });
    const backend = {
        AISessionList: async () => [],
        AISessionRead: async () => '',
        AISessionAppend: async () => { await appendGate; },
        AISessionRewrite: async () => {},
        AISessionWriteMeta: async () => {},
        AISessionDelete: async () => {},
        AISessionStat: async () => ({exists: true, mtimeMs: 1, size: 2}),
    };
    const store = createDiskStore({backend});
    const session = {
        id: 's1', title: 'T', workspace: 'D:/w',
        messages: msgsOf(1), archived: [],
        _mids: [], _archivedMids: [], _fps: new Map(),
        _logCreated: true, _logMeta: {title: 'T', workspace: 'D:/w'},
    };
    const saved = store.persistSession(session);
    let settled = false;
    const idle = store.whenIdle('s1').then((res) => { settled = true; return res; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(settled, false, '写队列未排空时 whenIdle 不应提前返回');
    releaseAppend();
    await saved;
    const res = await idle;
    assert.equal(res.ok, true);
});

test('whenIdle 带回最后一次写盘错误（enqueue 会吞错）', async () => {
    const backend = {
        AISessionList: async () => [],
        AISessionRead: async () => '',
        AISessionAppend: async () => { throw new Error('disk full'); },
        AISessionRewrite: async () => {},
        AISessionWriteMeta: async () => {},
        AISessionDelete: async () => {},
        AISessionStat: async () => ({exists: true, mtimeMs: 1, size: 2}),
    };
    const store = createDiskStore({backend, onError: () => {}});
    const session = {
        id: 's1', title: 'T', workspace: 'D:/w',
        messages: msgsOf(1), archived: [],
        _mids: [], _archivedMids: [], _fps: new Map(),
        _logCreated: true, _logMeta: {title: 'T', workspace: 'D:/w'},
    };
    const saved = store.persistSession(session);
    const res = await store.whenIdle('s1');
    await saved;
    assert.equal(res.ok, false);
    assert.match(res.error, /disk full/);
});

test('reloadSession 对已存在会话的空日志抛 session-gone（不复活）', async () => {
    const backend = {
        AISessionList: async () => [],
        AISessionRead: async () => '',
        AISessionAppend: async () => {},
        AISessionRewrite: async () => {},
        AISessionWriteMeta: async () => {},
        AISessionDelete: async () => {},
        AISessionStat: async () => ({exists: false, mtimeMs: 0, size: 0}),
    };
    const store = createDiskStore({backend});
    const session = {id: 's1', title: 'T', workspace: 'D:/w', messages: [], archived: [], _logCreated: true};
    await assert.rejects(() => store.reloadSession(session), /session-gone/);
});

// 首落盘 allowCreate 语义（ed23473 回归护栏）：append 的第三参必须用进门时的
// _logCreated 快照判定——新会话首落盘时 _logCreated 已被 header unshift 置位，
// 拿它取反会把首落盘当成扇出写（allowCreate=false）→ session-gone 死循环。
test('新会话首落盘 allowCreate=true；已有会话追加 allowCreate=false', async () => {
    const calls = [];
    const store = createDiskStore({
        get backend() {
            return {
                AISessionList: async () => [],
                AISessionRead: async () => '',
                AISessionWriteMeta: async () => {},
                AISessionRewrite: async () => {},
                AISessionDelete: async () => {},
                AISessionAppend: async (id, lines, allowCreate) => { calls.push(allowCreate); },
            };
        },
    });
    const session = {
        id: 's-new', title: 'T', workspace: 'D:/w', _unsaved: true,
        messages: [{role: 'user', content: '你好', ts: 1}],
        archived: [],
    };
    await store.persistSession(session);
    session.messages.push({role: 'assistant', content: '嗯', ts: 2});
    await store.persistSession(session);
    assert.deepEqual(calls, [true, false], '首落盘必须允许建目录，之后的追加必须是扇出写');
});

// 历史临时会话档案（meta.temp，功能已移除）：磁盘只作留档，读盘列表一律隐藏，
// 否则旧档案会在升级后重新冒出来。过滤只在读盘侧，写盘侧照旧（留档）。
test('历史 temp 档案不进食盘列表：loadMetas / loadAll 默认滤掉，显式 includeTemp 才读回来', async () => {
    const metas = [
        buildSessionMeta({id: 'normal', title: 'T-normal', workspace: 'D:/w', createdAt: 1000, updatedAt: 2000, messages: msgsOf(2)}),
        {...buildSessionMeta({id: 'tmp', title: 'T-tmp', createdAt: 1000, updatedAt: 2000, messages: msgsOf(1)}), temp: true},
    ];
    const reads = [];
    const store = createDiskStore({
        backend: {
            AISessionList: async () => metas.map((meta) => JSON.stringify(meta)),
            AISessionRead: async (id) => { reads.push(id); return logOf(id, 1); },
            AISessionWriteMeta: async () => {},
            AISessionAppend: async () => {},
            AISessionRewrite: async () => {},
            AISessionDelete: async () => {},
        },
        normalizeMessage: (raw) => (raw && raw.role ? {role: raw.role, content: String(raw.content || ''), ts: Number(raw.ts) || 0} : null),
    });

    const normalOnly = await store.loadMetas();
    assert.deepEqual(normalOnly.map((meta) => meta.id), ['normal'], '历史 temp 档案不能出现在会话列表');

    const withTemp = await store.loadMetas({includeTemp: true});
    assert.deepEqual(withTemp.map((meta) => meta.id), ['normal', 'tmp'], 'includeTemp 是诊断/测试用的显式出口');

    const loaded = await store.loadAll((raw) => ({...raw, messages: [], archived: []}));
    assert.deepEqual(loaded.map((session) => session.id), ['normal'], '整份重读同样不能把历史 temp 档案带回来');
    assert.equal(reads.includes('tmp'), false, '被滤掉的会话不读正文');
});

// ---------- LRU 淘汰：stubSession / canStub ----------
// 背景：正文水合后原本永久驻留（点开过 / 被后台唤醒过 / 子代理会话跑过），磁盘 638 MB
// 的数据能驻留成 3 GB JS 对象。stubSession 把已水合会话退回占位（toStubs 的逆操作），
// 下次点开走既有懒加载重读；canStub 是回退前的安全闸。

test('stubSession：回退成占位，条数与排序键来自回退前的正文', async () => {
    const {store, normalizeSession} = makeStore({a: 3});
    const stubs = store.toStubs(await store.loadMetas(), normalizeSession);
    const session = stubs[0];
    await store.hydrateSession(session);
    assert.equal(session.messages.length, 3);
    assert.equal(store.canStub(session), true, '健康会话可以回退');

    assert.equal(store.stubSession(session), true);
    assert.equal(session._stub, true, '必须打回占位');
    assert.deepEqual(session.messages, [], '正文要释放');
    assert.deepEqual(session.archived, []);
    // 条数与排序键必须在清空正文前现算：列表 sessionMessageCount / sessionActivityTs 读它们
    assert.equal(session._msgCount, 3);
    assert.equal(session._archivedCount, 0);
    assert.equal(session._turnTs, 2002, '与 toStubs 同一口径（最后一条边界消息的 ts）');
    // 正文派生索引一并释放（_fps 是每会话一个 Map）
    assert.equal(session._mids, undefined);
    assert.equal(session._fps, undefined);
    assert.equal(session._logStat, undefined);
    // 回退是幂等的
    assert.equal(store.stubSession(session), false);
});

test('stubSession：回退后重新 hydrate 能读回同样内容（不丢数据）', async () => {
    const {store, calls, normalizeSession} = makeStore({a: 3});
    const stubs = store.toStubs(await store.loadMetas(), normalizeSession);
    const session = stubs[0];
    await store.hydrateSession(session);
    const before = session.messages.map((message) => message.content);
    store.stubSession(session);
    assert.equal(await store.hydrateSession(session), true);
    assert.equal(calls.read, 2, '回退后点开要重读一次正文');
    assert.deepEqual(session.messages.map((message) => message.content), before);
    assert.equal(session._stub, undefined);
});

test('canStub：读取失败 / 待重写 / 未落盘 / 空正文一律拒绝', async () => {
    const {store, normalizeSession} = makeStore({a: 3});
    const stubs = store.toStubs(await store.loadMetas(), normalizeSession);
    const base = async () => {
        const session = stubs[0];
        await store.hydrateSession(session);
        return session;
    };
    const cases = [
        [{_loadError: 'session-too-large: …'}, '正文残缺'],
        [{_needsRewrite: true}, '内存与磁盘不一致'],
        [{_unsaved: true}, '从未落盘'],
        [{messages: [], archived: []}, '空正文没有可省的内存'],
    ];
    for (const [over, why] of cases) {
        const session = await base();
        Object.assign(session, over);
        assert.equal(store.canStub(session), false, why + ' 时不能回退');
        assert.equal(store.stubSession(session), false, why + ' 时 stubSession 必须是 no-op');
        assert.notEqual(session._stub, true, why + ' 时不能被打回占位');
    }
    // 已是占位：同样拒绝
    const fresh = makeStore({a: 3});
    const freshStub = fresh.store.toStubs(await fresh.store.loadMetas(), fresh.normalizeSession)[0];
    assert.equal(freshStub._stub, true);
    assert.equal(fresh.store.canStub(freshStub), false);
});



test('缓存回收拒绝尚未提交的追加、就地改动、在飞回合与未完成的写入，写完可回收', async () => {
    const {store, normalizeSession} = makeStore({a:3});
    const [session] = store.toStubs(await store.loadMetas(), normalizeSession);
    await store.hydrateSession(session);
    session.turnInFlight = true;
    assert.equal(store.stubSession(session), false);
    session.turnInFlight = false;
    session.messages[0].content += '修改';
    assert.equal(store.stubSession(session), false);
    await store.persistSession(session);
    session.messages.push({role:'user', content:'新消息'});
    assert.equal(store.stubSession(session), false);
    const writing = store.persistSession(session);
    assert.equal(store.stubSession(session), false);
    await writing;
    assert.equal(store.stubSession(session), true);
    assert.equal(session._msgCount, 4);
});

test('保存失败即使队列已空仍保留正文，成功重试后才允许释放', async () => {
    const {store, normalizeSession, backend} = makeStore({a: 2});
    const [session] = store.toStubs(await store.loadMetas(), normalizeSession);
    await store.hydrateSession(session);
    const write = backend.AISessionWriteMeta;
    backend.AISessionWriteMeta = async () => { throw new Error('disk-full'); };
    session.title = '尚未保存';
    await store.persistSession(session);
    assert.equal((await store.whenIdle(session.id)).ok, false);
    assert.equal(store.stubSession(session), false);
    assert.equal(session.messages.length, 2);
    backend.AISessionWriteMeta = write;
    await store.persistSession(session);
    assert.equal((await store.whenIdle(session.id)).ok, true);
    assert.equal(store.stubSession(session), true);
});

test('新会话增量首写没有归档索引，写完后也能参与回收', async () => {
    const {store} = makeStore({});
    const fresh = {id:'new', messages:msgsOf(2), archived:[]};
    await store.persistSession(fresh);
    assert.equal((await store.whenIdle(fresh.id)).ok, true);
    assert.equal(store.stubSession(fresh), true);
});
