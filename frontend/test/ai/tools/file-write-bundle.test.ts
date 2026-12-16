// file-write-bundle：文件写路径三工具（T2 从 executeToolInner 的 case 抽出）。
// 钉住搬迁不该改变的五条：内容未变不弹审批、陈旧缓冲拒绝覆盖、wipe-guard 备份早于落盘、
// 「已替换 N 处」只在落盘后拼、删除清单整单失败。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createFileWriteToolHandlers} from '../../../src/ai/tools/bundles/file-write-bundle.ts';
import {recordRead} from '../../../src/ai/security/ai-write-guard.ts';

// 依赖倒置后 deps 是嵌套端口（fs / ops + wipeguard），且 assertNotCognitionPath /
// checkWriteFresh / locateEditTarget / collectDeleteTargets 等已改 import（C 类），
// 不再能替换。这里按新形状构造，测试改断真实纯函数的行为。
function make(opts) {
    const o = opts || {};
    const log = {backups: [], writes: [], deletes: []};
    const handlers = createFileWriteToolHandlers({
        fs: {
            resolveWritePath: async (p) => ({path: '/w/' + p, outOfWorkspace: false, appDataSensitive: false}),
            scopeRoot: () => '/w',
            relPath: (root, p) => p.replace(root + '/', ''),
            writeLimit: 262144,
            readOptional: async () => (o.file || {exists: false}),
        },
        wipeguard: () => (o.noWipeguard ? null : {backupWrite: async (info) => { log.backups.push(info); }}),
        ops: {
            applyWrite: async (session, msg, payload) => {
                log.writes.push(payload);
                return o.writeReply || '已应用更改';
            },
            deletePathsLimit: 20,
            resolveDeleteEntry: async (raw) => {
                if (o.badEntry === raw) throw new Error('不存在');
                return {raw};
            },
            applyDelete: async (session, msg, payload) => {
                log.deletes.push(payload);
                return '已删除 ' + payload.entries.length + ' 项';
            },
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
    // checkWriteFresh 已是 import 的纯函数：判据是「本会话读过没有 + mtime 对不对」。
    // ctx 里的 session 是裸对象（没有 read 记录）→ 走「尚未读取」分支。
    const {handlers} = make({file: {exists: true, text: 'old', data: {eol: '\n', enc: 'utf-8'}}});
    await assert.rejects(() => handlers.write_file({path: 'a.txt', content: 'new'}, ctx()), /本会话尚未 read_file 读取该文件/);
});

test('write_file：wipe-guard 备份的是**旧**文本，且落盘前完成', async () => {
    // 新文件没有覆盖风险，checkWriteFresh 直接放行；想测备份要让它「已存在」，
    // 所以给会话补一条 read 记录（mtime 与磁盘一致）。
    const session = {id: 's1'};
    recordRead(session, '/w/a.txt', 'm1', 3);
    const {handlers, log} = make({
        file: {exists: true, text: 'old', data: {eol: '\n', enc: 'utf-8', mtime: 'm1', size: 3}},
        session,
    });
    await handlers.write_file({path: 'a.txt', content: 'new'}, {session, toolMessage: {}});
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
    // locateEditTarget 已是 import 的纯函数：要 count>1 得让 oldString 真出现 3 次并传 replaceAll
    const ok = make({file: {exists: true, text: 'ttt', data: {eol: '\n', enc: 'utf-8', mtime: '', size: 3}}}).handlers;
    assert.match(await ok.edit_file({path: 'a', oldString: 't', newString: 'N', replaceAll: true}, ctx()), /已应用更改（已替换 3 处）/);

    const blocked = make({file: {exists: true, text: 'ttt', data: {eol: '\n', enc: 'utf-8', mtime: '', size: 3}},
        writeReply: '被权限策略拒绝'}).handlers;
    assert.equal(await blocked.edit_file({path: 'a', oldString: 't', newString: 'N', replaceAll: true}, ctx()), '被权限策略拒绝', '拒绝说明后面不能拼「已替换」');
});

test('delete_path：清单收集失败直接返回错误文案，不解析不发卡', async () => {
    // collectDeleteTargets 已是 import 的纯函数：通配符 / 空清单会被它自己拦下
    const {handlers, log} = make({});
    assert.match(await handlers.delete_path({paths: ['x*.txt']}, ctx()), /不支持通配符或空路径/);
    assert.equal(log.deletes.length, 0);
});

test('delete_path：任一条解析失败 → 整单拒绝并点名该条', async () => {
    const {handlers, log} = make({collect: {ok: true, rawList: ['ok.txt', 'bad.txt']}, badEntry: 'bad.txt'});
    const out = await handlers.delete_path({paths: ['ok.txt', 'bad.txt']}, ctx());
    assert.match(out, /删除清单未发起（整单拒绝）：bad\.txt —— 不存在/);
    assert.equal(log.deletes.length, 0, '部分有效也不该发卡');
});

test('edit_file：缺 newString 明确拒绝（不能按空串静默删掉旧文本）', async () => {
    // 2026-12-05 实机走查命中：模型把参数名写成 new_string，执行体读到 undefined → 按空串
    // 把 oldString 从文件里删掉，工具还回「已应用更改（+1 −1）」。缺参数必须拒绝。
    const {handlers, log} = make({file: {exists: true, text: 'alpha beta', data: {eol: 'lf', enc: 'utf-8'}}});
    await assert.rejects(() => handlers.edit_file({path: 'a.txt', oldString: 'alpha'}, ctx()), /缺少 newString/);
    assert.equal(log.writes.length, 0, '缺参数不该落盘');
    // 显式空串仍是合法的「删除匹配文本」
    const out = await handlers.edit_file({path: 'a.txt', oldString: 'alpha', newString: ''}, ctx());
    assert.equal(out, '已应用更改');
    assert.equal(log.writes[0].content, ' beta');
});

test('edit_file：兼容匹配命中时回执注明匹配方式（且只在落盘后追加）', async () => {
    // 文件是弯引号，模型按 ASCII 引号写 oldString → 归一化命中
    const {handlers, log} = make({file: {exists: true, text: 'const s = \u201C你好\u201D;', data: {eol: '\n', enc: 'utf-8', mtime: 'm'}}});
    const out = await handlers.edit_file({path: 'a.txt', oldString: 'const s = "你好";', newString: 'const s = "世界";'}, ctx());
    assert.match(out, /已应用更改/);
    assert.match(out, /匹配方式：按引号\/空白变体归一化命中/);
    assert.equal(log.writes[0].content, 'const s = "世界";');

    // 被权限拒绝时 msg 是拒绝说明，不能拼「匹配方式」
    const blocked = make({
        file: {exists: true, text: 'const s = \u201C你好\u201D;', data: {eol: '\n', enc: 'utf-8', mtime: 'm'}},
        writeReply: '被权限策略拒绝',
    }).handlers;
    const denied = await blocked.edit_file({path: 'a.txt', oldString: 'const s = "你好";', newString: 'const s = "世界";'}, ctx());
    assert.equal(denied, '被权限策略拒绝');

    // 行尾空白差异命中
    const lt = make({file: {exists: true, text: 'alpha  \nbeta\t\n', data: {eol: '\n', enc: 'utf-8', mtime: 'm'}}});
    const out2 = await lt.handlers.edit_file({path: 'a.txt', oldString: 'alpha\nbeta', newString: 'A\nB'}, ctx());
    assert.match(out2, /匹配方式：忽略行尾空白命中/);
    assert.equal(lt.log.writes[0].content, 'A\nB\n');
});
