// 后缀迁移护栏（.js → .ts 渐进迁移方案，docs/unfinished-plans/frontend-ts-migration.md）。
// 约定：新增前端源码文件一律 .ts；存量 .js 只减不增（迁移导致减少天然满足基线）。
// 机制：基线文件记录迁移启动时 src/ 下全部 .js 相对路径；当前 .js 集合必须是基线的子集，
// 出现任何「基线外的新 .js」即红，提示改用 .ts。另断言 .ts 文件确实能被收集，
// 防止各护栏改后缀时漏掉 .ts 导致静默漏扫。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';

const HERE = dirname(fileURLToPath(import.meta.url));
const FRONTEND = join(HERE, '..', '..');
const SRC = join(FRONTEND, 'src');
const BASELINE_FILE = join(HERE, 'fixtures', 'legacy-js-baseline.txt');
const require = createRequire(import.meta.url);
const ts = require('typescript');

function collect(ext) {
    return readdirSync(SRC, {recursive: true, encoding: 'utf8'})
        .map((name) => 'src/' + String(name).replace(/\\/g, '/')) // 与基线文件口径一致（含 src/ 前缀）
        .filter((name) => name.endsWith(ext))
        .sort();
}

const baseline = readFileSync(BASELINE_FILE, 'utf8').split(/\r?\n/)
    .map((line) => line.trim()).filter((line) => line && !line.startsWith('#')).sort();

test('src/ 下不得新增 .js（存量只减不增，新文件一律 .ts）', () => {
    const current = collect('.js');
    const baselineSet = new Set(baseline);
    const added = current.filter((rel) => !baselineSet.has(rel));
    assert.deepEqual(added, [],
        `发现基线外的新增 .js（请改用 .ts）：\n${added.join('\n')}`);
});

// 基线陈旧检测：迁移是把 .js 改名成 .ts，基线条目必须跟着删。
// 没有这条断言时，仍留在基线里的旧路径会让「在这个熟悉的名字下重建 .js」变成合规动作，
// 棘轮等于废掉（2026-12 审查实测：src/ 已 0 个 .js，基线却还挂着 405 条）。
test('基线里不得有已迁移的陈旧条目（存在 .js 才允许留在基线）', () => {
    const currentJs = new Set(collect('.js'));
    const stale = baseline.filter((rel) => !currentJs.has(rel));
    assert.deepEqual(stale, [],
        `基线里有 ${stale.length} 条已不存在的 .js 路径（迁移完成后请从 fixtures/legacy-js-baseline.txt 删掉）：\n${stale.slice(0, 20).join('\n')}${stale.length > 20 ? '\n…（共 ' + stale.length + ' 条）' : ''}`);
});

test('迁移后的 .ts 文件能被收集（防止护栏漏扫 .ts）', () => {
    const tsFiles = collect('.ts').filter((rel) => !rel.endsWith('.d.ts'));
    assert.ok(tsFiles.length > 0, '应至少有一个业务 .ts 文件被收集到（迁移未开始时请检查护栏后缀口径）');
});

test('src/ 下所有 .ts 都能被 TS 解析（零语法错误，防 codemod 产物或手写 .ts 语法破坏）', () => {
    const offenders = [];
    for (const rel of collect('.ts')) {
        const code = readFileSync(join(FRONTEND, rel), 'utf8');
        const sf = ts.createSourceFile(rel, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
        const diags = (sf.parseDiagnostics || []).map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '));
        if (diags.length) offenders.push(`${rel}: ${diags.slice(0, 2).join('; ')}`);
    }
    assert.deepEqual(offenders, [], `以下 .ts 文件有语法错误：\n${offenders.join('\n')}`);
});
