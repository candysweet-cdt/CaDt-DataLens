// cognition-bundle：认知索引三工具（T1 从 executeToolInner 的 case 抽出）。
// 钉住搬迁不该改变的四条：先过开关闸、edit 自带 CAS base、成功后登记指纹、未建索引返 hint。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createCognitionToolHandlers} from '../../../src/ai/tools/bundles/cognition-bundle.ts';

function make(calls) {
    // 桩日志：noteRead / noteEditOk 由下面桩回调在运行时补写，故整体放宽为 any
    const log: any = {gate: 0, read: [], edit: [], status: []};
    // 桩对不上完整 CognitionBundleDeps：resolveNeedsReread 已改为单例 import（不可替换），
    // 这里保留旧桩字段只为记录契约变迁；整对象放宽为 any，不改实际传下去的键。
    const deps: any = {
        cognitionToolGate: () => { log.gate += 1; if (calls && calls.gateThrows) throw new Error('未启用'); },
        cognitionWorkspace: () => 'W',
        cognitionCall: async (method, ws, req) => {
            log[method.replace('Cognition', '').toLowerCase()].push({ws, req});
            return calls && calls.result ? calls.result : {exists: true, text: 'T', fingerprint: 'fp1'};
        },
        // 依赖倒置后 cognition 模块句柄收成 cognition 端口（baseFor / noteRead / noteEditSuccess）
        cognition: {
            baseFor: (sid) => 'base-' + sid,
            noteRead: (sid, fp) => { log.noteRead = [sid, fp]; },
            noteEditSuccess: (sid, fp) => { log.noteEditOk = [sid, fp]; },
        },
        stringList: (v) => (Array.isArray(v) ? v.map(String) : []),
        resolveNeedsReread: () => true,
    };
    const handlers = createCognitionToolHandlers(deps);
    return {handlers, log};
}

test('read：先过开关闸，未建索引返回 hint（不是报错）', async () => {
    const {handlers, log} = make({result: {exists: false, hint: '先跑 cognition_status'}});
    const out = await handlers.cognition_read({paths: ['a.md']}, {session: {id: 's1'}});
    assert.equal(log.gate, 1, '任何索引调用前都要过开关闸');
    assert.equal(out, '先跑 cognition_status');
    assert.deepEqual(log.read[0].req.paths, ['a.md']);
});

test('read：成功后按会话登记指纹', async () => {
    const {handlers, log} = make({result: {exists: true, text: '正文', fingerprint: 'fp9'}});
    const out = await handlers.cognition_read({query: '  x  '}, {session: {id: 's2'}});
    assert.equal(out, '正文');
    assert.deepEqual(log.noteRead, ['s2', 'fp9']);
    assert.equal(log.read[0].req.query, 'x', 'query 要去首尾空白');
});

test('edit：base 由 baseFor 自动附加（模型不可见），成功后登记指纹并拼警告', async () => {
    const {handlers, log} = make({result: {entries: 3, bytes: 100, bookkept: 1, warnings: ['w1'], fingerprint: 'fp2'}});
    const out = await handlers.cognition_edit({op: 'add', entries: [{path: 'a.md', labels: ['l']}, {labels: ['x']}]}, {session: {id: 's3'}});
    assert.equal(log.edit[0].req.base, 'base-s3', 'CAS 基准必须自动带');
    assert.equal(log.edit[0].req.entries.length, 1, '没有 path 的条目要被过滤');
    assert.match(out, /已写入：3 条 \/ 100 字节，baseline 簿记刷新 1 条。/);
    assert.match(out, /警告：w1/);
    assert.deepEqual(log.noteEditOk, ['s3', 'fp2']);
});

test('status：needsReread 与截断提示都要出现在文案里', async () => {
    const {handlers} = make({result: {
        exists: true, entries: 1, bytes: 2, budgetEntries: 10, budgetBytes: 20, fingerprint: 'abcdef123456',
        missing: {total: 1, samples: ['a']}, orphan: {total: 0}, stale: {total: 0}, unbaselined: {total: 0},
        scanTruncated: true,
    }});
    const out = await handlers.cognition_status({verbose: true}, {session: {id: 's4'}});
    assert.match(out, /needsReread=true（先 cognition_read 再 edit，否则 CAS 拒绝）/);
    assert.match(out, /清单被截断/);
});
