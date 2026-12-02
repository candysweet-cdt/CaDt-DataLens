// 源码语法守卫：`src/` 下的 .js 必须真的能被解析。
//
// 背景（2026-12-02 事故）：S4b 把 oneShot 批量替换成 compactRun() 时，唯一一处**写**位置
// 变成了 `compactRun() = {...}`（给函数调用赋值）。master 因此构建不出来，但：
//   - `npm run typecheck` 看不见：tsconfig 里 `checkJs: false`，tsc 对 .js 只做浅扫，不报语法错；
//   - 4,525 条测试全绿：100 个引用 ai-panel.js 的测试**全部是读源码文本**，没有一个 import 它。
// 结果只有 `vite build` 会炸——而 build 不在 `npm test` 链路里。
//
// 这条守卫把「能不能解析」补进测试链路：用 esbuild（vite 自带依赖，零新增体积）按
// ESM 解析每个 .js。范围只扫 .js：.ts 的语法由 tsc 真正覆盖，重复扫没有收益。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import {dirname, join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const require = createRequire(import.meta.url);
const esbuild = require('esbuild');

function walk(dir, out = []) {
    for (const entry of readdirSync(dir, {withFileTypes: true})) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else if (entry.name.endsWith('.js')) out.push(full);
    }
    return out;
}

test('src 下的 .js 必须语法可解析（typecheck 对 .js 是盲区）', () => {
    const files = walk(SRC).sort();
    // 哨兵：ai-panel.js 是当前唯一的 .js，也是改动最频繁的文件。扫不到说明路径/扩展名规则失效，
    // 别让空集合伪装成「全绿」。
    assert.ok(files.some((f) => f.endsWith('ai-panel.js')),
        'src 下没扫到 ai-panel.js——守卫的扫描范围失效了，不是「没有 .js」');

    const broken = [];
    for (const file of files) {
        const code = readFileSync(file, 'utf8');
        try {
            esbuild.transformSync(code, {loader: 'js', format: 'esm'});
        } catch (e) {
            const where = String(e.message).match(/<stdin>:(\d+):(\d+): (ERROR: [^\n]*)/);
            broken.push(relative(SRC, file) + (where ? ':' + where[1] + ':' + where[2] + ' ' + where[3] : ' ' + e.message));
        }
    }
    assert.deepEqual(broken, [],
        '以下文件语法不合法（测试与 typecheck 都可能看不见，只有 vite build 会炸）：\n' + broken.join('\n'));
});
