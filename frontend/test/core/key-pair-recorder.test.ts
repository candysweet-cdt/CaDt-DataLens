// key-pair-recorder.test.ts：成对键位录制器的挂载回归（真实 DOM，套路同 markdown.test）。
// 起因：录制按钮曾以空文案调 createButton，撞上「按钮必须有可见文案」的硬校验直接抛错；
// 挂载点在 AI 面板的显示设置里，一处抛错打断了整段面板启动（浏览器 mock 模式下工具回合全挂）。
import test from 'node:test';
import {inBrowser} from '../_helpers/ui-browser.ts';

test('mountKeyPairRecorder：按钮出生即带可见文案，挂载不抛', (t) => {
    inBrowser(t, ['./src/core/ui/key-pair-recorder.ts', './src/core/platform/accel.ts'], async (api, check) => {
        const mount = api.mountKeyPairRecorder;
        const labels = {prev: '上一条', next: '下一条'};
        const defaults = {prev: 'ArrowUp', next: 'ArrowDown'};

        // 无 host：安全 no-op（设置页还没渲染出挂载点时就会走到这里）
        const bare = mount({host: null, labels, defaults, read: () => defaults, write: () => {}});
        bare.refresh();
        bare.dispose();
        check(true, '无 host 时挂载 / 刷新 / 释放都不抛');

        const host = document.createElement('div');
        document.body.append(host);
        let pair = {prev: 'ArrowUp', next: 'ArrowDown'};
        const writes = [];
        const controls = mount({
            host,
            labels,
            defaults,
            resetAllLabel: '恢复默认',
            read: () => pair,
            write: (patch) => { writes.push(patch); pair = Object.assign({}, pair, patch); },
        });
        const buttons = [...host.querySelectorAll<HTMLElement>('.ghk-record')];
        check(buttons.length === 2, '渲染上一条 / 下一条两个录制按钮');
        // formatComboLabel 先把方向键名转成箭头字符再交给 displayAccel
        check(buttons[0].textContent === api.displayAccel('↑') && buttons[1].textContent === api.displayAccel('↓'),
            '按钮出生即显示当前组合，而不是空文案');
        check(buttons[0].dataset.tip.includes('上一条') && buttons[1].dataset.tip.includes('下一条'), '提示语带上方向名');

        const clears = [...host.querySelectorAll<HTMLElement>('.key-pair-recorder-clear')];
        check(clears.length === 2 && clears.every((b) => b.style.display === ''), '有绑定时显示清空按钮');

        // 解绑后刷新：显示「未绑定」占位，清空按钮隐藏
        pair = {prev: '', next: ''};
        controls.refresh();
        check(buttons.every((b) => b.textContent === '未绑定'), '未绑定时显示占位文案');
        check(clears.every((b) => b.style.display === 'none'), '未绑定时隐藏清空按钮');

        const reset = [...host.querySelectorAll('button')].find((b) => b.textContent === '恢复默认');
        reset.click();
        check(writes.length === 1 && writes[0].prev === 'ArrowUp' && writes[0].next === 'ArrowDown', '恢复默认写回默认组合');
        check(buttons[0].textContent === api.displayAccel('↑'), '恢复后按钮文案同步');

        // 同一 host 重复挂载：旧的一份被释放，按钮不翻倍
        mount({host, labels, defaults, read: () => pair, write: () => {}});
        check(host.querySelectorAll('.ghk-record').length === 2, '重复挂载不残留旧按钮');

        controls.dispose();
    });
});
