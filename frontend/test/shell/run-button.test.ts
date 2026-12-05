// run-button.test.ts：活动栏「运行」按钮可用状态（shell/titlebar/run-button.ts）的契约。
// 从 main.ts 下沉；判定是纯函数，写按钮是一层薄同步。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createRunButtonSync, resolveRunButtonState} from '../../src/shell/titlebar/run-button.ts';

test('没绑定运行配置：当前文件有配方才可运行；没有文件时禁用但提示仍是默认文案', () => {
    assert.deepEqual(resolveRunButtonState({}, {name: 'a.js'}), {disabled: false, tip: '运行当前文件 (F5)'});
    assert.deepEqual(resolveRunButtonState({}, {path: 'D:/x/tool.py'}), {disabled: false, tip: '运行当前文件 (F5)'},
        '没有 name 时按路径取扩展名');
    assert.deepEqual(resolveRunButtonState({}, null), {disabled: true, tip: '运行当前文件 (F5)'});
    assert.deepEqual(resolveRunButtonState({}, {name: 'a.txt'}), {disabled: true, tip: '当前文件不支持运行'},
        '没有配方的扩展名不可运行');
});

test('只读不可运行：全局锁与标签锁给不同的提示（用户要知道去哪解锁）', () => {
    assert.deepEqual(resolveRunButtonState({readOnlyMode: true}, {name: 'a.js'}), {disabled: true, tip: '只读模式下不执行代码'});
    assert.deepEqual(resolveRunButtonState({}, {name: 'a.js', readOnlyLocked: true}), {disabled: true, tip: '本标签已只读，不执行代码'});
    // 大文件 / 二进制在只读判定里天然算只读，沿用「只读模式」文案（与下沉前的实现一致）
    assert.deepEqual(resolveRunButtonState({}, {name: 'a.js', large: true}), {disabled: true, tip: '只读模式下不执行代码'});
    assert.deepEqual(resolveRunButtonState({}, {name: 'a.js', binary: true}), {disabled: true, tip: '只读模式下不执行代码'});
});

test('绑定了运行配置：只看配置的目标文件有没有配方，与当前文件无关', () => {
    const bound = {runActiveProfile: 'p1', runProfiles: [{id: 'p1', name: '脚本', file: 'D:\\proj\\main.py'}]};
    assert.deepEqual(resolveRunButtonState(bound, {name: 'readme.txt'}), {disabled: false, tip: '运行配置「脚本」 (F5)'});
    const doc = {runActiveProfile: 'p1', runProfiles: [{id: 'p1', name: '文档', file: 'notes.md'}]};
    assert.deepEqual(resolveRunButtonState(doc, null), {disabled: true, tip: '配置目标文件不支持运行：notes.md'});
    // 选中的配置已不存在（被删）→ 回落到「当前文件」
    assert.deepEqual(resolveRunButtonState({runActiveProfile: 'gone', runProfiles: []}, {name: 'a.js'}),
        {disabled: false, tip: '运行当前文件 (F5)'});
});

test('同步函数：把判定写到按钮上并刷运行配置 widget；按钮不存在时什么都不做', () => {
    const calls = [];
    // dataset 由同步函数写入 tip → 放宽
    const button: any = {disabled: false, dataset: {}};
    const sync = createRunButtonSync({
        button: () => button,
        getSettings: () => ({readOnlyMode: true}),
        getFile: () => ({name: 'a.js'}),
        syncRunConfigWidget: () => calls.push('widget'),
    });
    sync();
    assert.equal(button.disabled, true);
    assert.equal(button.dataset.tip, '只读模式下不执行代码');
    assert.deepEqual(calls, ['widget']);
    const idle = createRunButtonSync({
        button: () => null,
        getSettings: () => ({}),
        getFile: () => null,
        syncRunConfigWidget: () => calls.push('widget'),
    });
    idle();
    assert.deepEqual(calls, ['widget'], '没有按钮（窗口形态不同）就不刷 widget');
    // 设置与文件都是调用时现取：切只读锁后下一次同步立即生效
    let readOnly = false;
    const live = createRunButtonSync({button: () => button, getSettings: () => ({readOnlyMode: readOnly}), getFile: () => ({name: 'a.js'}), syncRunConfigWidget: () => {}});
    live();
    assert.equal(button.disabled, false);
    readOnly = true;
    live();
    assert.equal(button.disabled, true);
});
