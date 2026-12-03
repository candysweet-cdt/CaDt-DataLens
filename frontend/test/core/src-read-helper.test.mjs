// src-read-helper.test.mjs：src-read 助手自身的健全性。
//
// 守卫依赖「按逻辑单元读实现」，所以这张映射表坏了会让一批守卫同时失效——
// 而且失效表现是「读不到 → 断言失败」或更糟的「读到空串 → 某些正则恰好通过」。
// 这里钉住三件事：文件都存在、拼接顺序保持、未登记单元必须抛错。
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {LOCATIONS, IMPL_UNITS, readImpl, readImpls, readSrc} from '../_helpers/src-read.mjs';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');

test('映射表：每个逻辑单元都指向真实存在的文件', () => {
    const missing = [];
    for (const [unit, rel] of Object.entries(LOCATIONS)) {
        if (!existsSync(join(SRC, rel))) missing.push(unit + ' → ' + rel);
    }
    assert.deepEqual(missing, [], '这些逻辑单元指向的文件不存在（改名/删除后没同步映射表）');
    assert.ok(IMPL_UNITS.length >= 9, '登记单元太少（' + IMPL_UNITS.length + '）：映射表被截断了？');
});

test('readImpls 按传入顺序拼接，且各段确实来自对应文件', () => {
    const text = readImpls(['settings-fonts', 'main']);
    const first = text.indexOf('export const uiFonts');
    const mainAt = text.indexOf('const defaultSettings');
    assert.ok(first >= 0, '拼接结果里找不到 settings-fonts 的内容');
    assert.ok(mainAt > first, '顺序被改变了：settings-fonts 必须在 main 之前');
});

test('单字符串参数等价于单元素数组', () => {
    assert.equal(readImpls('main'), readImpls(['main']));
});

test('未登记的逻辑单元必须抛错，而不是静默返回空串', () => {
    assert.throws(() => readImpl('not-a-unit'), /未登记的逻辑单元/);
    assert.throws(() => readImpls(['main', 'not-a-unit']), /未登记的逻辑单元/);
});

test('readSrc 能读 core 模块（给不随拆分移动的稳定文件用）', () => {
    assert.match(readSrc('core/format-settings.ts'), /export function createDefaultSettings/);
});
