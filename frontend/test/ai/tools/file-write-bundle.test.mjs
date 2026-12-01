// file-write-bundle：文件写路径三工具（T2 从 executeToolInner 的 case 抽出）。
// 钉住搬迁不该改变的五条：内容未变不弹审批、陈旧缓冲拒绝覆盖、wipe-guard 备份早于落盘、
// 「已替换 N 处」只在落盘后拼、删除清单整单失败。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createFileWriteToolHandlers} from '../../../src/ai/tools/bundles/file-write-bundle.ts';

function make(opts) {
    const o = opts || {};
    const log = {backups: [], writes: [], deletes: []};
    const handlers = createFileWriteToolHandlers({
        resolveWritePath: async (p) => ({path: '/w/' + p, outOfWorkspace: false, appDataSensitive: false}),
        sessionScopeRoot: () => '/w',
        aiRelPath: (root, p) => p.replace(root + '/', ''),
        assertNotCognitionPath: (rel) => { if (o.cognitionPath && rel.includes('cognition')) throw new Error('禁止写认知卷'); },
        writeLimit: 262144,
        readOptionalText: async () => (o.file || {exists: false}),
        checkWriteFresh: () => (o.stale ? {ok: false, message: '文件已被外部修改'} : {ok: true}),
        wipeguardRef: () => (o.noWipeguard ? null : {backupWrite: async (info) => { log.backups.push(info); }}),
        computeLineDiff: () => [],
        diffStats: () => ({added: 1, removed: 0}),
        buildDiffPreview: () => ({truncated: false, lines: []}),
        applyWorkspaceWrite: async (session, msg, payload) => {
            log.writes.push(payload);
            return o.writeReply || '已应用更改';
        },
        locateEditTarget: () => (o.locate || {next: 'NEW', count: 1}),
        collectDeleteTargets: (input, limit) => (o.collect || {ok: true, rawList: ['a.txt']}),
        deletePathsLimit: 20,
        resolveDeleteEntry: async (raw) => {
            if (o.badEntry === raw) throw new Error('不存在');
            return {raw};
        },
        applyDelete: async (session, msg, payload) => {
            log.deletes.push(payload);
            return '已删除 ' + payload.entries.length + ' 项';
        },
    });
    return {handlers, log};
}
const ctx = () => ({session: {id: 's1'}, toolMessage: {}});

test('write_file：内容与磁盘相同 → 直接返回未变化，不备份不落盘', async () => {
    const {handlers, log} = make({file: {exists: true, text: 'same', data: {eol: '\n', enc: 'utf-8'}}});
    const out = await handlers.write_file({path: 'a.txt', content: 'same'}, ctx());
    assert.equal(out, '文件内容未变化：a.txt');
    assert.equal(log.writes.length, 0);
    assert.equal(log.backups.length, 0, '没变化就不该动 wipe-guard');
});

test('write_file：陈旧缓冲被拒（本会话没读过 / 外部改过）', async () => {
    const {handlers} = make({file: {exists: true, text: 'old', data: {eol: '\n', enc: 'utf-8'}}, stale: true});
    await assert.rejects(() => handlers.write_file({path: 'a.txt', content: 'new'}, ctx()), /文件已被外部修改/);
});

test('write_file：wipe-guard 备份的是**旧**文本，且落盘前完成', async () => {
    const {handlers, log} = make({file: {exists: true, text: 'old', data: {eol: '\n', enc: 'utf-8'}}});
    await handlers.write_file({path: 'a.txt', content: 'new'}, ctx());
    assert.equal(log.backups[0].content, 'old', '备份必须是写前内容');
    assert.equal(log.writes[0].newFile, false);
});

test('write_file：空内容 / 超长 / 缺上下文各有明确拒绝', async () => {
    const {handlers} = make({});
    await assert.rejects(() => handlers.write_file({path: 'a', content: '   '}, ctx()), /文件内容为空/);
    await assert.rejects(() => handlers.write_file({path: 'a', content: 'x'.repeat(262145)}, ctx()), /内容过长/);
    await assert.rejects(() => handlers.write_file({path: 'a', content: 'x'}, {}), /缺少会话上下文/);
});

test('edit_file：文件不存在、oldString 为空、新旧相同都拒绝', async () => {
    const missing = make({file: {exists: false}}).handlers;
    await assert.rejects(() => missing.edit_file({path: 'a', oldString: 'a', newString: 'b'}, ctx()), /文件不存在：a（新建文件请用 write_file）/);
    const {handlers} = make({file: {exists: true, text: 't', data: {eol: '\n', enc: 'utf-8'}}});
    await assert.rejects(() => handlers.edit_file({path: 'a', oldString: '', newString: 'b'}, ctx()), /oldString 不能为空/);
    await assert.rejects(() => handlers.edit_file({path: 'a', oldString: 'x', newString: 'x'}, ctx()), /相同，无需修改/);
});

test('edit_file：「已替换 N 处」只在真正落盘后追加', async () => {
    const ok = make({file: {exists: true, text: 't', data: {eol: '\n', enc: 'utf-8'}}, locate: {next: 'N', count: 3}}).handlers;
    assert.match(await ok.edit_file({path: 'a', oldString: 't', newString: 'N'}, ctx()), /已应用更改（已替换 3 处）/);

    const blocked = make({file: {exists: true, text: 't', data: {eol: '\n', enc: 'utf-8'}},
        locate: {next: 'N', count: 3}, writeReply: '被权限策略拒绝'}).handlers;
    assert.equal(await blocked.edit_file({path: 'a', oldString: 't', newString: 'N'}, ctx()), '被权限策略拒绝', '拒绝说明后面不能拼「已替换」');
});

test('delete_path：清单收集失败直接返回错误文案，不解析不发卡', async () => {
    const {handlers, log} = make({collect: {ok: false, error: '路径无效'}});
    assert.equal(await handlers.delete_path({paths: ['x']}, ctx()), '路径无效');
    assert.equal(log.deletes.length, 0);
});

test('delete_path：任一条解析失败 → 整单拒绝并点名该条', async () => {
    const {handlers, log} = make({collect: {ok: true, rawList: ['ok.txt', 'bad.txt']}, badEntry: 'bad.txt'});
    const out = await handlers.delete_path({paths: ['ok.txt', 'bad.txt']}, ctx());
    assert.match(out, /删除清单未发起（整单拒绝）：bad\.txt —— 不存在/);
    assert.equal(log.deletes.length, 0, '部分有效也不该发卡');
});
