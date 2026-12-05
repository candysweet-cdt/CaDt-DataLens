// 目录守卫：测试统一放 frontend/test/<域>/（镜像 src/），src 下不再允许散落测试文件。
// 2026-12：测试后缀从 .test.ts 统一为 .test.ts（Node 24 原生类型擦除直跑）。
// 这里同时拦两种后缀——.mjs 是迁移前的形态，留着这条是为了拦住「照旧习惯在 src 里新建 .mjs 测试」。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');

test('src/ 下禁止放测试文件（测试统一放 frontend/test/）', () => {
    const offenders = readdirSync(SRC, {recursive: true})
        .map((rel) => String(rel).replace(/\\/g, '/'))
        .filter((rel) => rel.endsWith('.test.ts') || rel.endsWith('.test.ts'));
    assert.deepEqual(offenders, [], `发现散落在 src/ 的测试文件：\n${offenders.join('\n')}`);
});
