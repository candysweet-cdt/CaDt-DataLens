// 后缀迁移护栏（2026-12 .js → .ts 渐进迁移方案，docs/unfinished-plans/frontend-ts-migration.md）。
// 约定：新增前端源码文件一律 .ts；存量 .js 只减不增（迁移导致减少天然满足基线）。
// 机制：基线文件记录迁移启动时 src/ 下全部 .js 相对路径；当前 .js 集合必须是基线的子集，
//       出现任何「基线外的新 .js」即红，提示改用 .ts。另断言 .ts 文件确实能被收集，
//       防止各护栏改后缀时漏掉 .ts 导致静默漏扫。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const FRONTEND = join(HERE, '..', '..');
const SRC = join(FRONTEND, 'src');
const BASELINE_FILE = join(HERE, 'fixtures', 'legacy-js-baseline.txt');

function collect(ext) {
    return readdirSync(SRC, {recursive: true, encoding: 'utf8'})
        .map((name) => String(name).replace(/\\/g, '/'))
        .filter((name) => name.endsWith(ext))
        .sort();
}

const baseline = readFileSync(BASELINE_FILE, 'utf8').split(/\r?\n/)
    .map((line) => line.trim()).filter(Boolean).sort();

test('src/ 下不得新增 .js（存量只减不增，新文件一律 .ts）', () => {
    const current = collect('.js');
    const baselineSet = new Set(baseline);
    const added = current.filter((rel) => !baselineSet.has(rel));
    assert.deepEqual(added, [],
        `发现基线外的新增 .js（请改用 .ts）：\n${added.join('\n')}`);
});

test('迁移后的 .ts 文件能被收集（防止护栏漏扫 .ts）', () => {
    const ts = collect('.ts').filter((rel) => !rel.endsWith('.d.ts'));
    assert.ok(ts.length > 0, '应至少有一个业务 .ts 文件被收集到（迁移未开始时请检查护栏后缀口径）');
});
