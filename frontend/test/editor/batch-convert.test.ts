// batch-convert.test.ts：批量转换队列纯函数（editor/batch-convert.js，batch-convert-queue.md §5）。
// 转换正确性不在本层重复测（formats.test.ts 已锁 parse / stringify）——只锁「编排 + 命名 + 护栏」。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import {
    LARGE_FILE_BYTES,
    MAX_FILE_BYTES,
    BATCH_TARGETS,
    outputNameFor,
    sourceFormatIdOf,
    planBatchItems,
    createBatchJob,
    advanceJob,
    retryItems,
    skipJob,
    jobStats,
} from '../../src/editor/tools/batch-convert.ts';
import {convertTargetDriver} from '../../src/core/formats.ts';
import {readAllStyles} from '../_helpers/css.ts';

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(join(here, '../..', rel), 'utf8');

// ── 输出命名 ─────────────────────────────────────────────────────────────

test('outputNameFor：同目录同名换扩展名；outDir 语义对齐 CLI --out', () => {
    assert.equal(outputNameFor('D:/data/a.csv', '.json'), 'D:/data/a.json');
    assert.equal(outputNameFor('D:/data/sub/b.toml', '.jsonl'), 'D:/data/sub/b.jsonl');
    assert.equal(outputNameFor('D:/data/a.csv', '.json', 'D:/out'), 'D:/out/a.json');
    assert.equal(outputNameFor('noext', '.yaml'), 'noext.yaml'); // 无扩展名保留原名（仅在 basename 为空时兜底 converted）
    assert.equal(outputNameFor('D:\\win\\path\\c.csv', '.json'), 'D:/win/path/c.json'); // 反斜杠归一
});

// ── 预检 ─────────────────────────────────────────────────────────────────

test('planBatchItems：未知源格式跳过；目标格式无效全跳过；正常文件 pending', () => {
    const entries = [
        {path: 'D:/data/a.csv', size: 100},
        {path: 'D:/data/unknown.xyz', size: 100},
    ];
    const {items, excluded} = planBatchItems(entries, 'json');
    assert.equal(excluded, 0);
    assert.equal(items[0].status, 'pending');
    assert.equal(items[0].dest, 'D:/data/a.json');
    assert.equal(items[1].status, 'skipped');
    assert.match(items[1].reason, /不支持的源格式/);
    // 无效目标格式：convertTargetDriver 报错 → 全部 skipped
    const bad = planBatchItems([{path: 'D:/data/a.csv', size: 1}], 'rar7z');
    assert.equal(bad.items[0].status, 'skipped');
});

test('planBatchItems：大小护栏——超 100MB 排除不计入清单；10–100MB 默认跳过、强制可转', () => {
    const big = MAX_FILE_BYTES + 1;
    const large = LARGE_FILE_BYTES + 1;
    const entries = [
        {path: 'D:/x/huge.csv', size: big},
        {path: 'D:/x/large.csv', size: large},
        {path: 'D:/x/ok.csv', size: 10},
    ];
    const {items, excluded} = planBatchItems(entries, 'json');
    assert.equal(excluded, 1); // huge 直接排除
    assert.equal(items.length, 2);
    assert.equal(items[0].status, 'skipped'); // large 默认跳过
    assert.match(items[0].reason, /大文件/);
    assert.equal(items[1].status, 'pending');
    const forced = planBatchItems(entries, 'json', {forceLarge: true});
    assert.equal(forced.items[0].status, 'pending'); // 强制后 large 可转
});

test('planBatchItems：同名冲突默认跳过，勾选覆盖后放行', () => {
    const entries = [{path: 'D:/x/a.csv', size: 1}];
    const dest = outputNameFor('D:/x/a.csv', '.json');
    const skipped = planBatchItems(entries, 'json', {exists: (p) => p === dest});
    assert.equal(skipped.items[0].status, 'skipped');
    assert.match(skipped.items[0].reason, /已存在/);
    const overwrite = planBatchItems(entries, 'json', {exists: (p) => p === dest, overwrite: true});
    assert.equal(overwrite.items[0].status, 'pending');
});

// ── 队列状态机 ───────────────────────────────────────────────────────────

test('createBatchJob / advanceJob / jobStats：不可变更新，单条失败不中断', () => {
    const {items} = planBatchItems([
        {path: 'D:/x/a.csv', size: 1},
        {path: 'D:/x/b.csv', size: 1},
        {path: 'D:/x/c.csv', size: 1},
    ], 'json');
    const job = createBatchJob(items);
    assert.equal(job.items.length, 3);
    assert.equal(jobStats(job).pending, 3);

    const afterOk = advanceJob(job, 'D:/x/a.csv', {ok: true, output: 'D:/x/a.json'});
    assert.equal(jobStats(afterOk).ok, 1);
    assert.equal(job.items.length, 3); // 原 job 不被改写（不可变）
    assert.equal(jobStats(job).pending, 3);

    const afterErr = advanceJob(afterOk, 'D:/x/b.csv', {ok: false, error: '解析失败'});
    assert.equal(jobStats(afterErr).error, 1);
    assert.equal(jobStats(afterErr).ok, 1);
    assert.equal(jobStats(afterErr).pending, 1);
    assert.equal(afterErr.items[1].error, '解析失败');
});

test('retryItems：只重置 error 项；skipped 与 ok 不动', () => {
    let job = createBatchJob([
        {path: 'a', dest: 'a', status: 'pending', error: null, output: null},
        {path: 'b', dest: 'b', status: 'error', error: 'boom', output: null},
        {path: 'c', dest: 'c', status: 'skipped', reason: '已存在', error: null, output: null},
        {path: 'd', dest: 'd', status: 'ok', output: 'd', error: null},
    ]);
    job = advanceJob(job, 'a', {ok: false, error: 'x'});
    const retried = retryItems(job);
    assert.deepEqual(retried.items.map((i) => i.status), ['pending', 'pending', 'skipped', 'ok']);
    assert.equal(retried.items[1].error, null);
});

test('jobStats：四类计数互斥且完备', () => {
    const job = createBatchJob([
        {path: 'a', dest: 'a', status: 'pending', error: null, output: null},
        {path: 'b', dest: 'b', status: 'error', error: null, output: null},
        {path: 'c', dest: 'c', status: 'skipped', error: null, output: null},
        {path: 'd', dest: 'd', status: 'ok', output: 'd', error: null},
    ]);
    assert.deepEqual(jobStats(job), {ok: 1, error: 1, skipped: 1, pending: 1});
});

// ── driver 共享（与 CLI 同源）────────────────────────────────────────────

test('convertTargetDriver：别名 + 扩展名匹配 + 双全校验（两处共用一份实现）', () => {
    assert.equal(convertTargetDriver('yaml').id, 'yaml');
    assert.equal(convertTargetDriver('.JSON').id, 'json');
    assert.equal(convertTargetDriver('yml').id, 'yaml'); // 别名
    assert.equal(convertTargetDriver('ndjson').id, 'jsonl');
    assert.equal(convertTargetDriver('csv').extensions.includes('csv'), true);
    assert.throws(() => convertTargetDriver('rar7z'), /不支持的目标格式/);
    // bridge-cli-convert 不再有本地副本（收敛为 formats.js 共享导出）
    assert.doesNotMatch(read('src/bridge/views/bridge-cli-convert.ts'), /function convertTargetDriver/);
    assert.match(read('src/core/formats.ts'), /export function convertTargetDriver/);
});

// ── 接线对账 ─────────────────────────────────────────────────────────────

test('接线：工具菜单入口 + modal-shell 外壳 + 运行期口径', () => {
    const main = read('src/main.ts');
    assert.match(main, /import \{createBatchConvert\} from '\.\/editor\/tools\/batch-convert\.ts';/);
    assert.match(main, /const batchConvert = createBatchConvert\(/);
    // 工具菜单项已迁 shell/menu-items.ts（MB8）
    const menuSrc = read('src/shell/titlebar/menu-items.ts');
    assert.match(menuSrc, /label: '批量转换…',/);
    assert.match(menuSrc, /deps\.batchConvert\(\)\.openBatchConvertDialog\(\)/);
    const bc = read('src/editor/tools/batch-convert.ts');
    // 外壳走 core/ui/modal-shell（modal-shell 内部注册 overlay-stack）；运行期不关靠 onClose 返回 false
    assert.match(bc, /createModal\(\{\s*id: 'batch-convert-dialog',\s*mask: 'none',/);
    assert.match(bc, /if \(state\.running\) return false;/);
    // 冲突默认跳过（比 CLI --force 保守）、运行期让出渲染、写副本固定 utf-8
    assert.match(bc, /overwrite: state\.overwrite/);
    assert.match(bc, /setTimeout\(resolve, 0\)/);
    assert.match(bc, /SaveFile\(item\.dest, out, '', false, 'utf-8'\)/);
    // 大小护栏对齐 Go 侧口径
    assert.equal(LARGE_FILE_BYTES, 10 * 1024 * 1024);
    assert.equal(MAX_FILE_BYTES, 100 * 1024 * 1024);
    assert.deepEqual(BATCH_TARGETS, ['json', 'yaml', 'toml', 'jsonl', 'csv', 'xml']);
    // 样式已落 style.css
    assert.match(readAllStyles(), /\.batch-convert-dlg \{/);
});

test('审查回归：源即目标格式且同路径 → 跳过（转换会覆盖源文件）；跨目录输出放行', () => {
    const {items} = planBatchItems([{path: 'D:/x/a.json', size: 1}], 'json');
    assert.equal(items[0].status, 'skipped');
    assert.match(items[0].reason, /会覆盖源文件/);
    const out = planBatchItems([{path: 'D:/x/a.json', size: 1}], 'json', {outDir: 'D:/out'});
    assert.equal(out.items[0].status, 'pending'); // --out 语义下同名不同路径，允许（重排版）
});

test('审查回归：skipJob 运行期跳过落账', () => {
    let job = createBatchJob([
        {path: 'a', dest: 'a', status: 'pending', error: null, output: null},
        {path: 'b', dest: 'b', status: 'pending', error: null, output: null},
    ]);
    job = skipJob(job, 'a', '输出已存在（未勾覆盖）');
    assert.deepEqual(jobStats(job), {ok: 0, error: 0, skipped: 1, pending: 1});
    assert.equal(job.items[0].reason, '输出已存在（未勾覆盖）');
    // 原队列不可变
    assert.equal(jobStats(job).pending, 1);
});
