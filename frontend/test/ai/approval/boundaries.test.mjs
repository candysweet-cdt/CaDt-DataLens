// boundaries.test.mjs —— 审批域的边界守卫。
//
// 抄的是 opencode `packages/session-ui/src/import-boundaries.test.ts` 的做法：
// 边界靠**测试**强制，不靠文档约定。四条断言：
//   ① 契约层零实现依赖（contract.ts 只能有类型与常量）；
//   ② 审批域不得反向依赖 ai-panel（切出来的包不许再爬回宿主）；
//   ③ 审批域不得碰 DOM / 存储（它是纯逻辑，能跑在 worker 与 node 里）；
//   ④ 对外只经 index.ts（其它模块 import 内部文件即违规）。
//
// 为什么值得写：上一个版本的「模块化」是搬代码，模块仍收宿主 61 个 getter——
// 行数减了，耦合一动没动。这四条把「包」和「搬出去的文件夹」区分开。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, statSync} from 'node:fs';
import {join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';

const FRONTEND = fileURLToPath(new URL('../../../', import.meta.url));
const PKG_DIR = join(FRONTEND, 'src/ai/approval');

function walk(dir) {
    const out = [];
    for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) out.push(...walk(full));
        else if (name.endsWith('.ts')) out.push(full);
    }
    return out;
}

const files = walk(PKG_DIR);
const read = (f) => readFileSync(f, 'utf8');

test('① 契约层零实现依赖：只有类型与常量', () => {
    const src = read(join(PKG_DIR, 'contract.ts'));
    // 允许 `import type`（编译期擦除），禁止任何值导入
    const valueImports = [...src.matchAll(/^\s*import\s+(?!type\b)(.|\n)*?from\s+['"][^'"]+['"]/gm)];
    const bareImports = [...src.matchAll(/^\s*import\s+['"][^'"]+['"]/gm)];
    assert.deepEqual(
        [...valueImports, ...bareImports].map((m) => m[0].trim()),
        [],
        'contract.ts 不许有值导入——契约一旦依赖实现，就不再是契约');
    // 不许有运行时语句（export function / const 之外的可执行代码）
    assert.ok(!/^\s*(export\s+)?(function|class)\s/m.test(src),
        'contract.ts 只放类型与常量，别放函数/类');
});

test('② 不得反向依赖宿主：审批域不认识 ai-panel 与宿主闭包', () => {
    const offenders = [];
    for (const f of files) {
        const src = read(f);
        if (/from\s+['"][^'"]*ai-panel/.test(src)) offenders.push(relative(PKG_DIR, f) + ' 导入 ai-panel');
        // 宿主能力只能经 contract 的 ApprovalHost 注入，不能直接 import 面板里的东西
        if (/\b(aiPanel|getPanelView|currentSession)\s*\(/.test(src)) {
            offenders.push(relative(PKG_DIR, f) + ' 直接调用宿主闭包符号');
        }
    }
    assert.deepEqual(offenders, [], '切出来的包不许爬回 ai-panel：' + offenders.join('; '));
});

test('③ 不碰 DOM 与存储：纯逻辑能跑在 worker / node 里', () => {
    const offenders = [];
    // 先剥注释再扫：契约文件里会在注释中**说明**这些词不该出现，
    // 那不是违规（守卫要区分「提到」与「用到」）。
    const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    for (const f of files) {
        const src = stripComments(read(f));
        for (const token of ['document.', 'window.', 'localStorage', 'sessionStorage', 'navigator.']) {
            if (src.includes(token)) offenders.push(relative(PKG_DIR, f) + ' 含 ' + token);
        }
    }
    assert.deepEqual(offenders, [], '审批决策是纯逻辑，不该依赖浏览器环境：' + offenders.join('; '));
});

test('④ 对外只经 index.ts：其他模块不许 import 内部文件', () => {
    const SRC = join(FRONTEND, 'src');
    const offenders = [];

    function scan(dir) {
        for (const name of readdirSync(dir)) {
            const full = join(dir, name);
            if (statSync(full).isDirectory()) { scan(full); continue; }
            if (!/\.(ts|js)$/.test(name)) continue;
            if (full.startsWith(PKG_DIR)) continue;   // 包内互相 import 允许
            const src = readFileSync(full, 'utf8');
            // 只允许 import ... from '<路径>/approval' 或 '<路径>/approval/index.ts'
            for (const m of src.matchAll(/from\s+['"]([^'"]*\/approval\/[^'"]+)['"]/g)) {
                const target = m[1];
                if (/\/approval(\/index\.ts)?$/.test(target)) continue;
                offenders.push(relative(SRC, full) + ' → ' + target);
            }
        }
    }
    scan(SRC);

    assert.deepEqual(offenders, [],
        '只许经 index.ts 使用审批域：\n' + offenders.join('\n'));
});
