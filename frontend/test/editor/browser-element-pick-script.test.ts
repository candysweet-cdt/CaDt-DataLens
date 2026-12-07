// browser-element-pick-script.test.ts：注入脚本的语法与关键契约（静态断言）。
//
// 脚本跑在别人的页面里，没法在 Node 里 DOM 跑；这里钉住「语法合法」和「几个一旦丢就会
// 静默失效的片段」——比如取消 Esc、密码脱敏、iframe/shadow 探测、回传前缀。

import assert from 'node:assert/strict';
import test from 'node:test';
import {
    PICK_MESSAGE_PREFIX,
    PICK_STATE_KEY,
    buildCleanupScript,
    buildPickScript,
    buildPollScript,
} from '../../src/editor/views/browser-element-pick-script.ts';

test('拾取脚本语法合法（可被 new Function 编译）', () => {
    const script = buildPickScript();
    assert.ok(script.length > 2000, '脚本不应是空壳');
    assert.doesNotThrow(() => new Function(script));
});

test('回传前缀与 Go 侧约定一致', () => {
    // 改这里必须同步 internal/browser/browser_pick_windows.go 的 browserPickMessagePrefix
    assert.equal(PICK_MESSAGE_PREFIX, 'cadt-pick:');
    assert.equal(PICK_STATE_KEY, '__cadtPickV1');
    assert.ok(buildPickScript().includes(JSON.stringify(PICK_MESSAGE_PREFIX)));
});

test('脚本包含关键行为片段', () => {
    const script = buildPickScript();
    const required = [
        '__cadtPickV1',                // 轮询兜底读的状态槽
        'chrome.webview.postMessage',  // 实时回传通道
        'preventDefault',              // 吞掉页面自身交互
        'stopPropagation',
        'pointerdown',
        'contextmenu',                 // 右键取消
        "'Escape'",                    // Esc 取消
        "'Enter'",                     // 多选完成
        'shadowRoot',                  // open shadow DOM 下钻
        'iframe',                      // 同源 iframe 补装
        '__vueParentComponent',        // Vue 组件名 / __file
        '__reactFiber$',               // React 组件名
        '_debugSource',                // React dev 的源文件 + 行号
        'data-cadt-pick-ui',           // 自身 UI 排除标记
        "'password'",                  // 密码框脱敏
    ];
    for (const frag of required) {
        assert.ok(script.includes(frag), '脚本缺少关键片段：' + frag);
    }
});

test('输入框不读取 value', () => {
    const script = buildPickScript();
    assert.ok(script.includes('isEditable'), '应有输入框分支');
    assert.ok(!script.includes('node.value'), '绝不能采 input.value');
    assert.ok(!script.includes('el.value'), '绝不能采 input.value');
});

test('轮询脚本与清理脚本语法合法，且读同一个状态槽', () => {
    const poll = buildPollScript();
    assert.doesNotThrow(() => new Function(poll));
    assert.ok(poll.includes('__cadtPickV1'));
    const cleanup = buildCleanupScript();
    assert.doesNotThrow(() => new Function(cleanup));
    assert.ok(cleanup.includes('destroy'));
});
