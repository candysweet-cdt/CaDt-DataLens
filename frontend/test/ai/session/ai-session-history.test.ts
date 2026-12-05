// ai-session-history.test.ts：session_history 执行体的行为测试（AP-8a 拆出的 session/ai-session-history.ts）。
// 锁三件事：① 数据源优先级（磁盘 JSONL → 内存会话，读盘失败要能退回而不是把工具打挂）；
// ② 硬预算（扫描条数上限、单条摘要截断）——这是喂给模型的文本，超限必须截；
// ③ 翻页与无命中的文案契约（模型靠 from= 继续翻，文案变了它就翻不动）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAISessionHistory} from '../../../src/ai/session/ai-session-history.ts';
import {AI_SESSION_SCHEMA} from '../../../src/ai/session/ai-session-store.ts';

/** 造一行消息事件（JSONL 真源形状）。 */
function msgLine(mid, message, archived) {
    // 事件行形状由 JSONL 真源决定，archived 时才补 a 字段（桩上按 any 处理）
    const event: any = {v: AI_SESSION_SCHEMA, t: 'msg', mid, m: message};
    if (archived) event.a = true;
    return JSON.stringify(event);
}

/** 造会话：messages / archived 均为内存态消息。 */
function makeSession(over = {}) {
    return {id: 's1', title: '测试会话', messages: [], archived: [], ...over};
}

/** 造被测模块；backend 与落盘模式都可按用例改写。 */
function setup(over: any = {}) {
    const calls = {read: [], archive: []};
    const backend = {
        AISessionRead: async (id) => { calls.read.push(id); return over.log != null ? over.log : ''; },
        AISessionReadArchive: async (id, from, count) => {
            calls.archive.push([id, from, count]);
            return over.archivePage ? over.archivePage(from, count) : {total: 0, events: []};
        },
    };
    const mod = createAISessionHistory({
        backend: () => backend,
        sessionUseDisk: () => over.useDisk !== false,
    });
    return {mod, calls, backend};
}

test('内存会话（非落盘模式）：全量列出，标题 / 条数 / 角色都在结果里', async () => {
    const {mod, calls} = setup({useDisk: false});
    const session = makeSession({
        messages: [
            {role: 'user', content: '把构建设置改一下'},
            {role: 'assistant', content: '已经改好', ts: 1700000000000},
        ],
    });
    const text = await mod.runSessionHistoryQuery(session, {});
    assert.match(text, /会话「测试会话」原始历史（内存会话）/);
    assert.match(text, /共 2 条，匹配 2 条/);
    assert.match(text, /用户/, '用户消息要有角色标签');
    assert.match(text, /AI/, '助手消息要有角色标签');
    assert.equal(calls.read.length, 0, '非落盘模式不该去读磁盘');
});

test('query 过滤大小写不敏感；无命中给「没有匹配」而不是空串', async () => {
    const {mod} = setup({useDisk: false});
    const session = makeSession({
        messages: [
            {role: 'user', content: 'Fix the BUILD script'},
            {role: 'assistant', content: 'ok'},
        ],
    });
    const hit = await mod.runSessionHistoryQuery(session, {query: 'build'});
    assert.match(hit, /匹配 1 条/);
    const miss = await mod.runSessionHistoryQuery(session, {query: '不存在的词'});
    assert.match(miss, /没有匹配「不存在的词」的内容。/);
});

test('翻页：from / limit 生效，且提示下一条 from（模型据此继续翻）', async () => {
    const {mod} = setup({useDisk: false});
    const session = makeSession({
        messages: [
            {role: 'user', content: 'alpha'},
            {role: 'assistant', content: 'bravo'},
            {role: 'user', content: 'charlie'},
        ],
    });
    const text = await mod.runSessionHistoryQuery(session, {from: 1, limit: 1});
    assert.match(text, /显示第 2–2 条/, '分页文案要反映 from+limit 的窗口');
    assert.match(text, /还有 1 条命中：用 from=2 继续翻页。/);
    assert.match(text, /bravo/);
    assert.doesNotMatch(text, /alpha/, '第一页之外的内容不该出现');
});

test('limit 越界被夹到 1–50（aiClampInt 口径）', async () => {
    const {mod} = setup({useDisk: false});
    const messages = Array.from({length: 80}, (_, i) => ({role: 'user', content: 'msg' + i}));
    const text = await mod.runSessionHistoryQuery(makeSession({messages}), {limit: 999});
    const shown = (text.match(/^\[#/gm) || []).length;
    assert.equal(shown, 50, 'limit 上限 50');
});

test('磁盘 JSONL 优先：含归档消息，来源标记为「磁盘 JSONL」', async () => {
    const log = [
        msgLine('m0', {role: 'user', content: '很早以前被压缩掉的问题'}, true),
        msgLine('m1', {role: 'user', content: '当前上下文里的问题'}, undefined),
    ].join('\n') + '\n';
    const {mod} = setup({log});
    const session = makeSession({messages: [{role: 'user', content: '内存里的旧副本'}]});
    const text = await mod.runSessionHistoryQuery(session, {});
    assert.match(text, /（磁盘 JSONL）/);
    assert.match(text, /很早以前被压缩掉的问题/, '归档正文必须能找回（这是本工具存在的理由）');
    assert.match(text, /共 2 条/);
    assert.doesNotMatch(text, /内存里的旧副本/, '磁盘有真源时不拿内存副本凑数');

    // 归档提示按内存态 archived 计数（会话水合后才有）；这是既有口径，别改成磁盘计数
    const hydrated = makeSession({archived: [{role: 'user', content: '归档'}], messages: []});
    const withNotice = await mod.runSessionHistoryQuery(hydrated, {});
    assert.match(withNotice, /（其中前 1 条已被上下文压缩归档，不在当前上下文里。）/);
});

test('读盘抛错：退回内存会话，不把工具打挂', async () => {
    const {mod, backend} = setup({useDisk: true});
    backend.AISessionRead = async () => { throw new Error('磁盘不可读'); };
    const session = makeSession({messages: [{role: 'user', content: '内存兜底'}]});
    const text = await mod.runSessionHistoryQuery(session, {});
    assert.match(text, /（内存会话）/);
    assert.match(text, /内存兜底/);
});

test('归档 sidecar 拼接：vacuum 后归档正文只在 sidecar，也要读回来', async () => {
    const {mod, calls} = setup({
        log: '',
        archivePage: (from, count) => (count === 0 ? {total: 1} : {
            total: 1,
            events: [msgLine('a1', {role: 'assistant', content: '只在 sidecar 里的归档正文'}, true)],
        }),
    });
    const text = await mod.runSessionHistoryQuery(makeSession(), {});
    assert.equal(calls.archive.length, 2, '先探总数、再按预算取头部页');
    assert.match(text, /只在 sidecar 里的归档正文/);
});

test('扫描条数有硬上限（默认 2000 条），超出按上限截断', async () => {
    const {mod} = setup({useDisk: false});
    const messages = Array.from({length: 2100}, (_, i) => ({role: 'user', content: 'x' + i}));
    const text = await mod.runSessionHistoryQuery(makeSession({messages}), {limit: 1});
    assert.match(text, /共 2000 条/, '扫描上限之外的消息不参与统计');
});

test('单条摘要超长截断并标注；工具消息无正文时用工具名兜底', async () => {
    const {mod} = setup({useDisk: false});
    const session = makeSession({
        messages: [
            {role: 'user', content: '长'.repeat(1500)},
            {role: 'tool', name: 'read_file'},
        ],
    });
    const text = await mod.runSessionHistoryQuery(session, {});
    assert.match(text, /…（已截断）/, '单条摘要 600 字上限');
    assert.match(text, /工具:read_file/, '工具消息的角色标签带工具名');
    assert.ok(text.length < 48 * 1024, '总输出不得超过 48KB 预算');
});

test('sessionHistoryMessageText：正文优先，其次工具名，再次工具调用名', () => {
    const {mod} = setup({useDisk: false});
    assert.equal(mod.sessionHistoryMessageText({role: 'user', content: '正文'}), '正文');
    assert.equal(mod.sessionHistoryMessageText({role: 'tool', name: 'grep'}), 'grep');
    assert.equal(mod.sessionHistoryMessageText({role: 'assistant', toolCalls: [{name: 'read_file'}, {name: 'grep'}]}), 'read_file grep');
    assert.equal(mod.sessionHistoryMessageText(null), '');
});
