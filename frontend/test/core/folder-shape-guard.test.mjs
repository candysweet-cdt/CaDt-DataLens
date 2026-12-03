// test/core/folder-shape-guard.test.mjs —— 目录形状守卫（方案 docs/unfinished-plans/frontend-structure-v2.md §8）。
//
// 目的：把「域根又长出一个平铺文件」从「靠自觉」变成「门禁红灯」。与 icon-guard 同一套语言：
// 基线只减不增，登记值就是当前允许的最大值，超了要么把文件放进对应子目录、幺在基线里
// 显式上调并写明原因（后者基本不该发生）。
//
// 两件事它管得住：
//   ① 域根文件数上限——`settings/` 只许 1 个（域入口 settings-ui.ts），新增第二个即红；
//   ② 子目录存在性——防止有人「顺手拍平」，把 panes/ 并回根上。
//
// `pending:<n>` 的含义：该域还没迁移完，只校验「不超当前值」，**跳过子目录断言**。
// 每迁移完一批就把该行改成终态值（数字 + 子目录清单），pending 全部消完 = 方案收口。
//
// 统计口径：只数域根下的 `.ts` / `.js` / `.css` 文件（`.md` 符号地图、fixture 等不算源码）。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync, readFileSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const FRONTEND = join(here, '..', '..');
const SRC = join(FRONTEND, 'src');
const BASELINE = join(here, 'fixtures', 'folder-shape-baseline.txt');

const SOURCE_RE = /\.(ts|js|css)$/;

/** 解析基线：`<域> <上限 或 pending:当前值> [子目录,子目录…]`，`#` 起注释。 */
function loadBaseline() {
    const rows = [];
    for (const raw of readFileSync(BASELINE, 'utf8').split(/\r?\n/)) {
        const line = raw.replace(/#.*$/, '').trim();
        if (!line) continue;
        const [name, value, subdirs = ''] = line.split(/\s+/);
        assert.ok(name && value, `基线行格式不对：${raw}`);
        const pending = value.startsWith('pending:');
        const limit = Number(pending ? value.slice('pending:'.length) : value);
        assert.ok(Number.isInteger(limit), `基线 ${name} 的上限不是整数：${value}`);
        rows.push({
            name: name.replace(/\/$/, ''),
            limit,
            pending,
            subdirs: subdirs ? subdirs.split(',').filter(Boolean) : [],
        });
    }
    return rows;
}

const isDir = (p) => {
    try {
        return statSync(p).isDirectory();
    } catch {
        return false;
    }
};

/** 域根下直接躺着的源码文件（不含子目录里的）。 */
function rootFiles(dir) {
    if (!isDir(dir)) return [];
    return readdirSync(dir, {withFileTypes: true})
        .filter((e) => e.isFile() && SOURCE_RE.test(e.name))
        .map((e) => e.name);
}

const rows = loadBaseline();
const declared = new Set(rows.map((r) => r.name));

test('顶层没有未登记的目录（新增顶层目录必须先改 arch-policy.mjs 与本基线）', () => {
    const actual = readdirSync(SRC, {withFileTypes: true})
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
    const unknown = actual.filter((a) => !declared.has(a));
    assert.deepEqual(
        unknown,
        [],
        `src/ 下出现未登记的顶层目录：${unknown.join(', ')}\n` +
            '顶层目录是架构分区（arch-policy.mjs 的 AREAS 以它为键），新增前先想清楚层级，' +
            '再登记进 test/core/fixtures/folder-shape-baseline.txt。'
    );
});

test('域根文件数不超上限（超了就把文件放进对应子目录）', () => {
    const over = [];
    for (const row of rows) {
        const files = rootFiles(join(SRC, row.name));
        if (files.length <= row.limit) continue;
        over.push(`${row.name}/ 现有 ${files.length} 个，上限 ${row.limit}（${row.pending ? 'pending ' : ''}）`);
    }
    assert.deepEqual(
        over,
        [],
        '以下域根平铺文件超上限，新代码请放进该域的子目录：\n  ' +
            over.join('\n  ') +
            '\n（真要放宽就在 fixtures/folder-shape-baseline.txt 里上调并写明原因；' +
            '方案见 docs/unfinished-plans/frontend-structure-v2.md）'
    );
});

test('已迁移域的子目录必须存在（防止把子目录拍平回根上）', () => {
    const missing = [];
    for (const row of rows) {
        if (row.pending) continue; // 未迁移域只校验根文件数
        for (const sub of row.subdirs) {
            if (!isDir(join(SRC, row.name, sub))) missing.push(`${row.name}/${sub}/`);
        }
    }
    assert.deepEqual(
        missing,
        [],
        `以下子目录不见了（被拍平或改名？）：${missing.join(', ')}\n` +
            '子目录是分层方案的一部分，删掉它等于让「新文件放哪」重新变成猜谜。'
    );
});
