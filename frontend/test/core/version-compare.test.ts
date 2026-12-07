// version-compare.test.ts：core/version-compare.ts 的纯逻辑测试（node:test，无 DOM）。
// 覆盖点分三段比较、v 前缀、缺省段补 0、非数字段按 0，以及 versionAtLeast 与 compareVersion 的一致性。
import test from 'node:test';
import assert from 'node:assert/strict';
import {compareVersion, versionAtLeast} from '../../src/core/version-compare.ts';

test('compareVersion：主次修订三段逐段比较', () => {
    assert.equal(compareVersion('1.0.0', '1.0.0'), 0);
    assert.equal(compareVersion('1.2.0', '1.1.9'), 1);
    assert.equal(compareVersion('1.1.9', '1.2.0'), -1);
    assert.equal(compareVersion('0.9.0', '1.0.0'), -1);
    assert.equal(compareVersion('2.0.0', '1.99.99'), 1);
    assert.equal(compareVersion('1.0.10', '1.0.9'), 1);
});

test('compareVersion：v 前缀、缺省段与空格', () => {
    assert.equal(compareVersion('v1.2.0', '1.2'), 0);
    assert.equal(compareVersion(' 1.0.0 ', '1.0'), 0);
    assert.equal(compareVersion('1.0', '1'), 0);
    assert.equal(compareVersion('1.0.1', '1'), 1);
    assert.equal(compareVersion('1', '1.0.1'), -1);
});

test('compareVersion：非数字段与空值按 0（不抛）', () => {
    assert.equal(compareVersion('1.x.3', '1.0.3'), 0);
    assert.equal(compareVersion('', '0.0.0'), 0);
    assert.equal(compareVersion(null, '0.0.0'), 0);
    assert.equal(compareVersion(undefined, '1.0.0'), -1);
    assert.equal(compareVersion('1.0.0-beta', '1.0.0'), 0);
});

test('compareVersion：只比较前 3 段（第 4 段忽略）', () => {
    assert.equal(compareVersion('1.2.3.9', '1.2.3.1'), 0);
    assert.equal(compareVersion('1.2.3.1', '1.2.3.9'), 0);
});

test('versionAtLeast 与 compareVersion >= 0 同口径', () => {
    assert.equal(versionAtLeast('1.0.0', '1.0.0'), true);
    assert.equal(versionAtLeast('1.0.1', '1.0.0'), true);
    assert.equal(versionAtLeast('0.9.9', '1.0.0'), false);
    assert.equal(versionAtLeast('v1.2.1', '1.2'), true);
});
