// browser-doc.test.ts —— 浏览器标签页关闭语义的归属判据（纯逻辑，实现随 tab-kinds 注册表）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {shouldStowBrowserDocOnClose} from '../../src/core/tab-kinds.ts';

test('mode=background 实例挂成标签页：判为退回后台', () => {
    assert.equal(shouldStowBrowserDocOnClose({browser: true, browserBgMaterialized: true}), true);
});

test('AI 会话自建的标签页（有 aiSessionId）：关闭退回后台，实例留给同一会话复用', () => {
    // 2026-12-12 修订：AI 以 tab 模式后台创建的标签页也属于会话实例，关闭只是收起视图；
    // 旧口径「AI 前台标签页关闭真关」会让用户点开看一眼再关掉时把 AI 正在用的浏览器销毁。
    assert.equal(shouldStowBrowserDocOnClose({browser: true, aiSessionId: 'sess-a'}), true);
    assert.equal(shouldStowBrowserDocOnClose({browser: true, aiSessionId: 'sess-a', browserBgMaterialized: true}), true);
});

test('用户交给 AI 接管的标签页：仍是真关（那是用户自己的标签）', () => {
    assert.equal(shouldStowBrowserDocOnClose({browser: true, aiSessionId: 'sess-a', browserAITakenOver: true}), false);
});

test('用户自己开的标签 / 个人浏览器：真关', () => {
    assert.equal(shouldStowBrowserDocOnClose({browser: true, browserPersist: true}), false);
    assert.equal(shouldStowBrowserDocOnClose({browser: true, aiSessionId: ''}), false);
    assert.equal(shouldStowBrowserDocOnClose({browser: true, aiSessionId: '   '}), false);
});

test('非浏览器 doc 与空值：不算', () => {
    assert.equal(shouldStowBrowserDocOnClose({path: '/a.json', name: 'a.json'}), false);
    assert.equal(shouldStowBrowserDocOnClose(null), false);
    assert.equal(shouldStowBrowserDocOnClose(undefined), false);
});

test('标记位为假值不算命中（0 / "" / false）', () => {
    assert.equal(shouldStowBrowserDocOnClose({browser: true, browserBgMaterialized: false}), false);
    assert.equal(shouldStowBrowserDocOnClose({browser: true, browserBgMaterialized: ''}), false);
    assert.equal(shouldStowBrowserDocOnClose({browser: true, browserBgMaterialized: 0}), false);
});
