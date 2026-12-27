// ai-tool-loop-card.test.ts：工具循环接管卡的行为测试（阶梯 / 按会话唯一 / 三路结算 / 守卫）。
// 这个模块不碰 DOM，全部副作用都走 deps，所以可以直接用假宿主把最贵、最易回归的路径跑起来：
// 并批两次命中只发一次 request、第 1 次通知 / 第 2 次静默 / 第 3 次弹卡、超时才标失败、
// 「继续观察」归零、轮已停不再挂卡、子代理不进卡路径。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createToolLoopCardHost} from '../../../src/ai/chat/ai-tool-loop-card.ts';

type Outcome = {value?: unknown; source?: string};

function makeHarness(opts: {askTimeout?: number; viewing?: boolean} = {}) {
    const requests: any[] = [];
    const pending: Array<(o: Outcome) => void> = [];
    const notices: any[] = [];
    const toasts: any[] = [];
    const notes: Array<{id: string; text: string; isError?: boolean}> = [];
    const failed: any[] = [];
    const stopped: string[] = [];
    const resets: string[] = [];
    const host = createToolLoopCardHost({
        takeover: {
            request: (spec: any) => {
                requests.push(spec);
                let resolve!: (o: Outcome) => void;
                const done = new Promise<Outcome>((r) => { resolve = r; });
                pending.push(resolve);
                return {done};
            },
        },
        askTimeout: () => (opts.askTimeout == null ? 300 : opts.askTimeout),
        notifyDesktop: (o: any) => toasts.push(o),
        isViewing: () => opts.viewing !== false,
        note: (id, text, isError) => notes.push({id, text, isError}),
        markFailed: (s: any) => failed.push(s),
        stopStream: (id) => stopped.push(id),
        resetBlocked: (id) => resets.push(id),
        // 保留旧端口作探针，意外恢复投递时会被断言捕获。
        ...{deliverNotice: (_session: unknown, notice: unknown) => notices.push(notice)},
    });
    const settle = (outcome: Outcome) => {
        const resolve = pending.shift();
        assert.ok(resolve, '没有在等的卡可结算');
        resolve(outcome);
    };
    return {host, requests, notices, toasts, notes, failed, stopped, resets, settle, pending};
}

const session = {id: 's1', title: '会话一'};
const ctx = {session, stream: {stopped: false, finished: false}};
const repeatHit = (blockedCount: number) => ({kind: 'repeat-result', count: 4, failed: false, blockedCount});
const failureHit = (blockedCount: number) => ({kind: 'failure', count: 5, lastSig: '未找到 oldstring', failed: true, blockedCount});

test('第 1 次被拦：仅通过工具回执反馈，不弹卡', async () => {
    const h = makeHarness();
    await h.host.handleBlocked('read_file', {path: 'a.ts'}, 's1', ctx, repeatHit(1));
    assert.equal(h.requests.length, 0, '第 1 次不该弹卡');
    assert.equal(h.notices.length, 0);
    assert.match(h.host.blockText(repeatHit(1), "read_file", {}), /重复调用拦截/);
    assert.equal(h.toasts.length, 0, '结果型拦截不额外弹桌面通知');
});

test('第 1 次被拦（失败型）：失败回执 + 桌面通知', async () => {
    const h = makeHarness();
    await h.host.handleBlocked('edit_file', {path: 'a.ts'}, 's1', ctx, failureHit(1));
    assert.equal(h.requests.length, 0);
    assert.equal(h.notices.length, 0);
    assert.match(h.host.blockText(failureHit(1), 'edit_file', {path: 'a.ts'}), /a\.ts.*未找到 oldstring/);
    assert.equal(h.toasts.length, 1, '失败态给用户一条桌面通知');
    assert.match(h.toasts[0].title, /工具熔断/);
});

test('第 2 次被拦：不投通知、不弹卡，文本补一句「再 1 次弹卡」', async () => {
    const h = makeHarness();
    await h.host.handleBlocked('read_file', {path: 'a.ts'}, 's1', ctx, repeatHit(2));
    assert.equal(h.notices.length, 0, '第 2 次不再投（治上下文膨胀）');
    assert.equal(h.requests.length, 0);
    const text = h.host.blockText(repeatHit(2));
    assert.match(text, /第 2 次被拦截/);
    assert.match(text, /再.*调用 1 次将弹出确认卡|将弹出确认卡/);
});

test('第 3 次被拦：弹卡一次，规格按会话唯一 + askTimeout', async () => {
    const h = makeHarness();
    const running = h.host.handleBlocked('read_file', {path: 'a.ts'}, 's1', ctx, repeatHit(3));
    assert.equal(h.requests.length, 1);
    const spec = h.requests[0];
    assert.equal(spec.key, 'toolloop:s1', '并发批次必须共用同一张卡');
    assert.equal(spec.kind, 'tool-loop');
    assert.equal(spec.priority, 100);
    assert.equal(spec.timeoutSec, 300);
    assert.equal(spec.meta, '300 s后自动停止本轮');
    assert.equal(spec.timeoutValue, 'stop');
    assert.deepEqual(spec.actions.map((a: any) => a.value), ['stop', 'continue']);
    h.settle({value: 'stop', source: 'user'});
    await running;
    assert.equal(h.notices.length, 0, '第 3 次不再投通知');
});

test('并批两个工具同时命中第 3 次：只发一次 request，两个 await 都拿到同一结果', async () => {
    const h = makeHarness();
    const a = h.host.handleBlocked('read_file', {path: 'a.ts'}, 's1', ctx, repeatHit(3));
    const b = h.host.handleBlocked('read_file', {path: 'b.ts'}, 's1', ctx, repeatHit(3));
    assert.equal(h.requests.length, 1, '同一会话只允许一张卡');
    h.settle({value: 'stop', source: 'user'});
    await Promise.all([a, b]);
    assert.equal(h.notes.length, 1, '复用同一张卡时结算副作用只做一次');
    assert.equal(h.stopped.length, 1, 'stopStream 不该被跑两遍');
});

test('askTimeout = 0：仍落 120 秒异常保护兜底（不再无限挂起）', async () => {
    const h = makeHarness({askTimeout: 0});
    const running = h.host.handleBlocked('read_file', {path: 'a.ts'}, 's1', ctx, repeatHit(3));
    const spec = h.requests[0];
    assert.equal(spec.timeoutSec, 120);
    assert.match(String(spec.meta), /120 s后自动停止本轮/);
    h.settle({value: 'continue', source: 'user'});
    await running;
});

test('超时结算：标失败 + 红字 note + 桌面通知 + 停轮', async () => {
    const h = makeHarness({viewing: true});
    const running = h.host.handleBlocked('read_file', {path: 'a.ts'}, 's1', ctx, repeatHit(3));
    h.settle({value: 'stop', source: 'timeout'});
    await running;
    assert.equal(h.failed.length, 1, '超时算失败');
    assert.equal(h.stopped.length, 1);
    assert.equal(h.notes[0].isError, true);
    assert.match(h.toasts[0].title, /超时/);
});

test('用户点「停止本轮」：停轮但不标失败，note 不是错误色', async () => {
    const h = makeHarness();
    const running = h.host.handleBlocked('read_file', {path: 'a.ts'}, 's1', ctx, repeatHit(3));
    h.settle({value: 'stop', source: 'user'});
    await running;
    assert.equal(h.failed.length, 0, '用户主动停的不算失败');
    assert.equal(h.stopped.length, 1);
    assert.equal(h.notes[0].isError, false);
});

test('「继续观察」：归零被拦计数，不停轮、不标失败', async () => {
    const h = makeHarness();
    const running = h.host.handleBlocked('read_file', {path: 'a.ts'}, 's1', ctx, repeatHit(3));
    h.settle({value: 'continue', source: 'user'});
    await running;
    assert.deepEqual(h.resets, ['s1']);
    assert.equal(h.stopped.length, 0);
    assert.equal(h.failed.length, 0);
});

test('cancelled（主停止 / 切会话 / 轮自然结束）：什么都不结算', async () => {
    const h = makeHarness();
    const running = h.host.handleBlocked('read_file', {path: 'a.ts'}, 's1', ctx, repeatHit(3));
    h.settle({value: null, source: 'cancelled'});
    await running;
    assert.equal(h.notes.length, 0);
    assert.equal(h.stopped.length, 0);
    assert.equal(h.failed.length, 0);
    assert.equal(h.resets.length, 0);
});

test('轮已停 / 已收尾：不挂卡、不投通知（只回极简文本）', async () => {
    for (const stream of [{stopped: true, finished: false}, {stopped: false, finished: true}]) {
        const h = makeHarness();
        await h.host.handleBlocked('read_file', {path: 'a.ts'}, 's1', {session, stream}, repeatHit(3));
        assert.equal(h.requests.length, 0, '已停的轮不该再挂卡');
        assert.equal(h.notices.length, 0);
    }
});

test('子代理不投主会话信箱、也不弹卡', async () => {
    const h = makeHarness();
    await h.host.handleBlocked('read_file', {path: 'a.ts'}, 's1', {...ctx, agentDepth: 1}, repeatHit(3));
    assert.equal(h.requests.length, 0);
    assert.equal(h.notices.length, 0);
    assert.equal(h.toasts.length, 0);
});

test('不在前台时补一条桌面通知（卡在输入区，用户看不到）', async () => {
    const h = makeHarness({viewing: false});
    const running = h.host.handleBlocked('read_file', {path: 'a.ts'}, 's1', ctx, repeatHit(3));
    assert.equal(h.toasts.length, 1);
    assert.match(h.toasts[0].title, /等待确认/);
    h.settle({value: 'continue', source: 'user'});
    await running;
});

test('卡结算后可以从容再弹：cards 表已清理', async () => {
    const h = makeHarness();
    const first = h.host.handleBlocked('read_file', {path: 'a.ts'}, 's1', ctx, repeatHit(3));
    h.settle({value: 'stop', source: 'user'});
    await first;
    const second = h.host.handleBlocked('read_file', {path: 'a.ts'}, 's1', ctx, repeatHit(3));
    assert.equal(h.requests.length, 2, '上一张结算后必须能再挂新卡');
    h.settle({value: 'stop', source: 'user'});
    await second;
});

test('blockText：第 3 次起补「结束本轮」，第 1 次不补', () => {
    const h = makeHarness();
    assert.match(h.host.blockText(repeatHit(3)), /第 3 次被拦截/);
    assert.match(h.host.blockText(repeatHit(3)), /结束本轮/);
    assert.doesNotMatch(h.host.blockText(repeatHit(1)), /被拦截/);
    assert.match(h.host.blockText(failureHit(3)), /工具熔断/);
});

test('接管宿主 request 抛错（key 冲突）：退化为只回文本，不抛', async () => {
    const h = makeHarness();
    const host = createToolLoopCardHost({
        takeover: {request: () => { throw new Error('系统接管 key 已存在'); }},
        askTimeout: () => 0,
        notifyDesktop: () => {},
        isViewing: () => true,
        note: () => {},
        markFailed: () => {},
        stopStream: () => {},
        resetBlocked: () => {},
    });
    await host.handleBlocked('read_file', {path: 'a.ts'}, 's1', ctx, repeatHit(3));
    assert.equal(h.requests.length, 0);
});
