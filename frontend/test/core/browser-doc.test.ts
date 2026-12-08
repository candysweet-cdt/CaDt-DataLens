// browser-doc.test.ts —— 浏览器标签页关闭语义的归属判据（纯逻辑，实现随 tab-kinds 注册表）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {isStowedBackgroundBrowserDoc} from '../../src/core/tab-kinds.ts';

test('mode=background 实例挂成标签页：判为退回后台', () => {
    assert.equal(isStowedBackgroundBrowserDoc({browser: true, browserBgMaterialized: true}), true);
});

test('AI 前台标签页（有 aiSessionId、无 browserBgMaterialized）：仍是真关', () => {
    assert.equal(isStowedBackgroundBrowserDoc({browser: true, aiSessionId: 'sess-a'}), false);
});

test('用户自己开的标签 / 个人浏览器：真关', () => {
    assert.equal(isStowedBackgroundBrowserDoc({browser: true, browserPersist: true}), false);
    assert.equal(isStowedBackgroundBrowserDoc({browser: true, aiSessionId: ''}), false);
});

test('非浏览器 doc 与空值：不算', () => {
    assert.equal(isStowedBackgroundBrowserDoc({path: '/a.json', name: 'a.json'}), false);
    assert.equal(isStowedBackgroundBrowserDoc(null), false);
    assert.equal(isStowedBackgroundBrowserDoc(undefined), false);
});

test('标记位为假值不算命中（0 / "" / false）', () => {
    assert.equal(isStowedBackgroundBrowserDoc({browser: true, browserBgMaterialized: false}), false);
    assert.equal(isStowedBackgroundBrowserDoc({browser: true, browserBgMaterialized: ''}), false);
    assert.equal(isStowedBackgroundBrowserDoc({browser: true, browserBgMaterialized: 0}), false);
});
