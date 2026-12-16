import test from 'node:test';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../_helpers/ui-browser.ts';
import {readStyle} from '../_helpers/css.ts';

// 本机 Chromium、隔离配置文件、无网络；只注入业务回调，不访问真实剪贴板。
// 叠加现有按钮和开关样式，防止独立 CSS 看起来正常而实际宿主的选择器覆盖掉它们。
const modules = ['./src/core/ui/public.ts'];
const css = ['tokens', 'app', 'settings'].map(readStyle).join('\n') +
    readFileSync(new URL('../../src/core/ui/interaction-actions.css', import.meta.url), 'utf8');

test('复制与异步：即时取值，失败重试、单飞、宽度稳定、卸载时废弃晚到的结果', t => {
    inBrowser(t, modules, async (api, check) => {
        let value = '初始', written = '', errors = 0;
        const copy = api.createCopyButton({
            text: () => value,
            copy: (text: string) => { written = text; return text !== '失败'; },
            onError: () => errors++, resetMs: 30,
        });
        document.body.append(copy.element);
        const width = copy.element.getBoundingClientRect().width;
        value = '失败';
        copy.element.click();
        await Promise.resolve();
        check(errors === 1 && copy.state === 'error', '拒绝写入不能报成功');
        value = '最新内容';
        copy.element.click();
        await Promise.resolve();
        check(written === value && copy.state === 'success', '不是点击时取值');
        check(copy.element.getBoundingClientRect().width === width, '标签变更导致跳动');
        await new Promise(resolve => setTimeout(resolve, 60));
        check(copy.state === 'idle', '反馈没有复位');
        copy.element.hidden = true;
        check(getComputedStyle(copy.element).display === 'none', 'hidden 被按钮样式覆盖');
        copy.dispose();
        check(!copy.element.isConnected, 'dispose 未移除自建节点');

        // 仅图标模式（代码块复制按钮）：不显示文字，可访问名与状态播报走 aria-label / 隐藏 live 文本
        const iconCopy = api.createCopyButton({
            iconOnly: true, label: '复制代码', text: '内容', copy: () => true, resetMs: 30,
        });
        document.body.append(iconCopy.element);
        check(iconCopy.element.getAttribute('aria-label') === '复制代码', '仅图标按钮以 label 作可访问名');
        check(iconCopy.element.querySelectorAll('.uia-face > span:not(.uia-glyph):not(.uia-live)').length === 0,
            '仅图标模式不渲染可见文字标签');
        check(iconCopy.element.querySelectorAll('.uia-face > .uia-glyph').length === 4, '每阶段一个状态图标');
        const iconWidth = iconCopy.element.getBoundingClientRect().width;
        iconCopy.element.click();
        await Promise.resolve();
        check(iconCopy.state === 'success' && iconCopy.element.getAttribute('aria-label') === '已复制',
            '状态经 aria-label 反馈');
        check(iconCopy.element.getBoundingClientRect().width === iconWidth, '图标反馈不改变按钮宽度');
        await new Promise(resolve => setTimeout(resolve, 60));
        check(iconCopy.element.getAttribute('aria-label') === '复制代码', '状态复位后可访问名还原');
        iconCopy.dispose();

        let runs = 0, cancelled = false;
        let complete!: () => void;
        const task = api.createLoadingButton({
            label: '导出', run: (signal: AbortSignal) => {
                if (++runs === 1) throw Error('未保存');
                signal.addEventListener('abort', () => { cancelled = true; });
                return new Promise<void>(resolve => { complete = resolve; });
            },
        });
        document.body.append(task.element);
        task.element.click();
        check(task.state === 'error', '同步异常未解除 busy');
        task.element.click();
        task.element.click();
        check(runs === 2 && task.state === 'pending' && task.element.ariaBusy === 'true', '重复执行或未标忙');
        task.dispose();
        complete();
        await Promise.resolve();
        task.element.click();
        check(cancelled && task.state === 'idle' && runs === 2, '卸载后仍处理完成结果或触发新操作');
    }, css);
});

test('长按确认 / 实体按键：提早松开、Esc、失焦均撤销，超时只执行一次，reset 后才重新可用', t => {
    inBrowser(t, modules, async (api, check) => {
        const wait = () => new Promise(resolve => setTimeout(resolve, 75));
        const key = (button: HTMLElement, type: string, value: string) =>
            button.dispatchEvent(new KeyboardEvent(type, {key: value, bubbles: true, cancelable: true}));
        let count = 0;
        const hold = api.createHoldToConfirm({label: '按住确认', durationMs: 40, onConfirm: () => { count++; }});
        const button = hold.element;
        document.body.append(button);
        button.focus();
        button.click();
        key(button, 'keydown', ' ');
        key(button, 'keyup', ' ');
        key(button, 'keydown', 'Enter');
        key(button, 'keydown', 'Escape');
        key(button, 'keydown', 'Enter');
        button.blur();
        await wait();
        check(count === 0, '短按、Esc 或失焦误触确认');
        button.focus();
        key(button, 'keydown', 'Enter');
        await wait();
        key(button, 'keyup', 'Enter');
        key(button, 'keydown', ' ');
        await wait();
        key(button, 'keyup', ' ');
        check(count === 1 && hold.confirmed && button.ariaDisabled === 'true', '确认未锁定');
        hold.reset();
        key(button, 'keydown', ' ');
        hold.dispose();
        await wait();
        check(!hold.confirmed && count === 1, '卸载后触发长按');

        const depth = api.createPressDepth({label: '放大', onClick: () => count++});
        const down = depth.element;
        document.body.append(down);
        down.focus();
        key(down, 'keydown', 'Enter');
        check(count === 1 && down.dataset.down === 'true', '按下即执行');
        key(down, 'keyup', 'Enter');
        check(count === 2 && !down.dataset.down, '未在松开时执行');
        key(down, 'keydown', ' ');
        key(down, 'keydown', 'Escape');
        key(down, 'keyup', ' ');
        check(count === 2, '取消仍提交');
        depth.dispose();
    }, css);
});

test('收藏串行提交 + 回滚，回应重排保持焦点，图标/涟漪/状态快速切换', t => {
    inBrowser(t, modules, async (api, check) => {
        const requests: boolean[] = [];
        let finish!: (ok: boolean) => void;
        const like = api.createLikeBurst({label: '收藏', count: 3,
            save: (next: boolean) => new Promise<boolean>(resolve => { requests.push(next); finish = resolve; }),
        });
        document.body.append(like.element);
        like.element.click();
        like.element.click();
        check(requests.length === 1 && !like.liked, '前次未结算即并行写入');
        finish(true);
        await Promise.resolve();
        check(requests.join() === 'true,false', '最后一次意图未保留');
        finish(false);
        await Promise.resolve();
        check(like.liked && like.element.ariaPressed === 'true' && like.element.querySelector('.uia-count').textContent === '4', '未回滚最后已保存状态');

        const bar = api.createReactionBar({label: '标记', items: [
            {id: 'a', label: '关注', emoji: 'A', count: 2}, {id: 'b', label: '喜欢', emoji: 'B', count: 2},
        ]});
        document.body.append(bar.element);
        const second = bar.element.lastElementChild;
        second.focus();
        second.click();
        check(bar.value === 'b' && document.activeElement === second && bar.element.firstElementChild === second, '排序或焦点错误');
        second.click();
        check(bar.value === null && bar.element.lastElementChild === second && document.activeElement === second, '并列未恢复原序');
        let calls = 0;
        const ripple = api.createRipple({label: '更新', icon: 'refresh', onClick: () => { calls++; }});
        const morph = api.createIconMorph({kind: 'menu', label: '菜单'});
        const status = api.createStatusTag({kind: 'idle', label: '等待'});
        document.body.append(ripple.element, morph.element, status.element);
        for (let i = 0; i < 5; i++) { ripple.element.click(); morph.element.click(); }
        check(calls === 5 && ripple.element.querySelector('svg') && ripple.element.querySelectorAll('.uia-ink').length <= 3, '涟漪误删按钮内容');
        check(morph.element.ariaPressed === 'true', '图标反向切换丢失');
        status.update({kind: 'busy', label: '运行'});
        status.update({kind: 'done', label: '<结束>'});
        await new Promise(resolve => setTimeout(resolve, 390));
        check(status.element.dataset.kind === 'done' && status.element.querySelector('[role=status]').textContent === '<结束>', '状态播报不是最后值');
        for (const instance of [bar, like, ripple, morph, status]) instance.dispose();
    }, css);
});

test('弹性开关：复用原生控件、拖动撤销、禁用；快捷回显仅匹配本地组合', t => {
    inBrowser(t, modules, async (api, check) => {
        const changes: boolean[] = [];
        const toggle = api.createSpringSwitch({label: '显示行号', onChange: (v: boolean) => changes.push(v)});
        const {control, element} = toggle;
        document.body.append(element);
        control.click();
        check(control.checked && changes.join() === 'true', '原生切换次数');
        const thumb = element.querySelector('.set-switch-thumb');
        check(getComputedStyle(thumb).left === '3px' && element.offsetWidth - element.offsetHeight === 20, '宿主样式二次位移');
        // Chromium 不为合成 PointerEvent 建立捕捉，替身只记录捕捉/释放；坐标与事件流仍走真实 DOM。
        let captured = false;
        element.setPointerCapture = () => { captured = true; };
        element.hasPointerCapture = () => captured;
        element.releasePointerCapture = () => { captured = false; };
        const pointer = (type: string, x: number) => element.dispatchEvent(new PointerEvent(type, {
            isPrimary: true, pointerId: 1, clientX: x, bubbles: true,
        }));
        pointer('pointerdown', 30);
        pointer('pointermove', 10);
        control.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
        pointer('pointerup', 10);
        check(!captured && control.checked && changes.length === 1, '撤销后仍提交');
        pointer('pointerdown', 30);
        pointer('pointermove', 10);
        pointer('pointerup', 10);
        element.dispatchEvent(new MouseEvent('click', {detail: 1, cancelable: true, bubbles: true}));
        check(!control.checked && changes.join() === 'true,false', '指针拖动重复提交');
        control.disabled = true;
        control.click();
        pointer('pointerdown', 10);
        pointer('pointerup', 10);
        check(!control.checked && changes.length === 2, '禁用仍可切换');
        toggle.dispose();

        let calls = 0;
        const keys = api.createShortcutKeys({keys: ['Shift', 'K'], onActivate: () => { calls++; }});
        document.body.append(keys.element);
        const combo = (target: HTMLElement, extra: KeyboardEventInit = {}) =>
            target.dispatchEvent(new KeyboardEvent('keydown', {key: 'K', code: 'KeyK', shiftKey: true, ...extra}));
        combo(document.body);
        keys.element.focus();
        combo(keys.element, {ctrlKey: true});
        combo(keys.element, {isComposing: true});
        combo(keys.element, {repeat: true});
        combo(keys.element);
        check(calls === 1 && keys.element.querySelectorAll('kbd[data-down=true]').length === 2, '快捷键匹配错误');
        keys.element.blur();
        check(!keys.element.querySelector('kbd[data-down=true]'), '失焦未复原');
        keys.dispose();
        keys.element.click();
        check(calls === 1, '销毁后仍生效');
    }, css);
});

test('步进：小数、Home/End、长按加速和销毁后停止', t => {
    inBrowser(t, modules, async (api, check) => {
        let calls = 0;
        const step = api.createNumberStepper({label: '比例', min: 0, max: 2, step: .1, value: .2, onChange: () => calls++});
        document.body.append(step.element);
        const up = step.element.lastElementChild;
        up.click();
        check(step.value === .3, '浮点尾巴');
        step.control.dispatchEvent(new KeyboardEvent('keydown', {key: 'End'}));
        up.click();
        check(step.value === 2 && calls === 2 && up.ariaDisabled === 'true', '上限仍通知');
        step.control.dispatchEvent(new KeyboardEvent('keydown', {key: 'Home'}));
        check(step.value === 0 && step.control.getAttribute('aria-valuenow') === '0', 'Home 没有更新 ARIA');
        up.focus();
        up.dispatchEvent(new KeyboardEvent('keydown', {key: ' '}));
        await new Promise(resolve => setTimeout(resolve, 660));
        const last = step.value;
        check(last >= .3, '长按没有连发');
        step.dispose();
        await new Promise(resolve => setTimeout(resolve, 240));
        check(step.value === last, '销毁后连发');
        const offset = api.createNumberStepper({label: '时长', min: .5, value: .5, step: 1, max: 10.5});
        document.body.append(offset.element);
        offset.element.lastElementChild.click();
        check(offset.value === 1.5, '整数步长改变小数偏移');
        offset.dispose();
    }, css);
});
