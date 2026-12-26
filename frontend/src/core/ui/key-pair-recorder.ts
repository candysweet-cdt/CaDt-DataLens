// core/ui/key-pair-recorder.ts：成对方向/键位录制器（通用 UI 原语，经 public.ts 门面导出）。
//
// 渲染「上一项 / 下一项」两组录制按钮（复用 ghk-field / ghk-record / ghk-clear 样式），
// 文案与默认组合全部由调用方注入，本模块不含任何业务语义。
// 录制期间在 window 捕获阶段拦截并 stopImmediatePropagation（与全局热键录制同一做法），
// 防止按键触发所在设置页自身的快捷键分发；无修饰 Esc 取消录制（按钮打 data-esc-local 防误关外层弹窗）。

import {createButton, createIconButton} from './button.ts';
import {comboFromEvent, comboSpecFromText, isComposingKey} from '../keymap.ts';
import {displayAccel} from '../platform/accel.ts';

export type KeyPairRecorderPair = {prev: string; next: string};

export type MountKeyPairRecorderOptions = {
    host: HTMLElement | null;
    labels: {prev: string; next: string};
    defaults: KeyPairRecorderPair;
    /** 传入时末尾渲染「全部恢复默认」按钮及文案。 */
    resetAllLabel?: string;
    /** 额外不允许作为主键的按键名（如 ['Enter', 'Tab', 'Escape']）；默认这三个全部禁绑。 */
    forbidKeys?: string[];
    read: () => KeyPairRecorderPair;
    /** 只写变更的那个方向字段（另一个键由宿主保持不变）。 */
    write: (patch: Partial<KeyPairRecorderPair>) => void;
    signal?: AbortSignal;
    notify?: (message: string, isError?: boolean) => void;
};

const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'OS']);
const MODIFIER_CODES = new Set(['ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'OSLeft', 'OSRight']);

const refresherByHost = new WeakMap<HTMLElement, () => void>();
const disposerByHost = new WeakMap<HTMLElement, () => void>();

/** 外部刷新设置页时同步按钮文案（未挂载过则安全 no-op）。 */
export function refreshKeyPairRecorder(host: HTMLElement | null | undefined): void {
    if (!host) return;
    const fn = refresherByHost.get(host);
    if (fn) fn();
}

function formatComboLabel(combo: string): string {
    if (!combo) return '未绑定';
    const pretty = combo.replace(/\bArrowUp\b/g, '↑').replace(/\bArrowDown\b/g, '↓');
    return displayAccel(pretty);
}

export function mountKeyPairRecorder(opts: MountKeyPairRecorderOptions): {refresh: () => void; dispose: () => void} {
    const host = opts.host;
    if (!host) return {refresh() {}, dispose() {}};

    // 同一 host 重复挂载先释放上一份（防重复 window 监听）。
    const prevDispose = disposerByHost.get(host);
    if (prevDispose) prevDispose();

    const lifecycle = opts.signal ? null : new AbortController();
    const signal = opts.signal || lifecycle!.signal;
    const forbidden = new Set(opts.forbidKeys || ['Enter', 'Escape', 'Tab']);
    let recording: 'prev' | 'next' | null = null;
    let disposed = false;
    const buttons: Partial<Record<'prev' | 'next', HTMLButtonElement>> = {};
    const fields: Partial<Record<'prev' | 'next', HTMLElement>> = {};

    function isValidCombo(combo: string): boolean {
        if (!combo) return false;
        const spec = comboSpecFromText(combo);
        if (!spec.ok || !spec.key) return false;
        return !forbidden.has(spec.key);
    }

    function render() {
        if (disposed) return;
        const pair = opts.read();
        for (const key of ['prev', 'next'] as const) {
            const btn = buttons[key];
            const field = fields[key];
            if (!btn || !field) continue;
            const isRecording = recording === key;
            field.classList.toggle('is-recording', isRecording);
            const combo = key === 'prev' ? pair.prev : pair.next;
            if (isRecording) {
                btn.textContent = '按下快捷键…';
                btn.dataset.escLocal = '1';
                btn.setAttribute('aria-pressed', 'true');
            } else {
                btn.textContent = formatComboLabel(combo);
                delete btn.dataset.escLocal;
                btn.setAttribute('aria-pressed', 'false');
                btn.classList.toggle('is-empty', !combo);
                btn.dataset.tip = opts.labels[key] + '：' + (combo || '未绑定（点此录制）');
            }
            const clear = field.querySelector('.key-pair-recorder-clear') as HTMLElement | null;
            if (clear) clear.style.display = (!isRecording && combo) ? '' : 'none';
        }
    }

    function focusButton(key: 'prev' | 'next'): void {
        const btn = buttons[key];
        if (btn && typeof btn.focus === 'function') btn.focus({preventScroll: true});
    }

    function cancelRecording(refocus: boolean): void {
        const key = recording;
        recording = null;
        render();
        if (refocus && key) focusButton(key);
    }

    function startRecording(key: 'prev' | 'next'): void {
        recording = recording === key ? null : key;
        render();
        if (recording) focusButton(key);
    }

    function onKeyDown(e: KeyboardEvent): void {
        if (!recording || disposed) return;
        if (isComposingKey(e)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
            cancelRecording(true);
            return;
        }
        if (MODIFIER_KEYS.has(e.key) || MODIFIER_CODES.has(e.code)) return;
        if (e.repeat) return;
        const combo = comboFromEvent(e);
        if (!isValidCombo(combo)) {
            opts.notify?.('不支持绑定该按键（' + [...forbidden].join(' / ') + ' 已保留给其他交互）', true);
            return;
        }
        const key = recording;
        const pair = opts.read();
        if ((key === 'prev' && pair.next && pair.next === combo) ||
            (key === 'next' && pair.prev && pair.prev === combo)) {
            cancelRecording(false);
            opts.notify?.('该组合已绑定到另一项，请换一个按键', true);
            return;
        }
        recording = null;
        opts.write(key === 'prev' ? {prev: combo} : {next: combo});
        render();
        focusButton(key);
    }

    function onPointerDown(e: PointerEvent): void {
        if (!recording) return;
        const target = e.target as Element | null;
        if (target && typeof target.closest === 'function' && target.closest('.ghk-field')) return;
        cancelRecording(false);
    }

    function onWindowBlur(): void {
        if (recording) cancelRecording(false);
    }

    window.addEventListener('keydown', onKeyDown, {capture: true, signal});
    window.addEventListener('pointerdown', onPointerDown, {capture: true, signal});
    window.addEventListener('blur', onWindowBlur, {signal});
    signal.addEventListener('abort', () => {
        disposed = true;
        disposerByHost.delete(host);
        refresherByHost.delete(host);
    });

    host.textContent = '';
    const wrap = document.createElement('div');
    wrap.style.display = 'inline-flex';
    wrap.style.alignItems = 'center';
    wrap.style.flexWrap = 'wrap';
    wrap.style.gap = '8px';

    const makeGroup = (key: 'prev' | 'next') => {
        const label = document.createElement('span');
        label.style.opacity = '0.8';
        label.style.fontSize = '12px';
        label.textContent = opts.labels[key];
        const field = document.createElement('div');
        field.className = 'ghk-field';
        field.style.width = '132px';
        // createButton 要求可见文案（空标签直接抛错，会打断调用方的整段启动流程）：
        // 出生时先带上当前组合（或「未绑定」），之后由 render() 按录制状态刷新。
        const initial = key === 'prev' ? opts.read().prev : opts.read().next;
        const record = createButton({
            label: formatComboLabel(initial),
            appearance: 'plain',
            className: 'ghk-record',
            onClick: () => startRecording(key),
        });
        field.append(record);
        const clear = createIconButton({
            icon: 'close',
            iconSize: 12,
            accessibleName: '清除' + opts.labels[key] + '绑定',
            tip: '解绑（留空不触发）',
            appearance: 'plain',
            className: 'ghk-clear key-pair-recorder-clear',
            onClick: () => {
                if (recording === key) cancelRecording(false);
                opts.write(key === 'prev' ? {prev: ''} : {next: ''});
                render();
            },
        });
        field.append(clear);
        buttons[key] = record;
        fields[key] = field;
        const span = document.createElement('span');
        span.style.display = 'inline-flex';
        span.style.alignItems = 'center';
        span.style.gap = '4px';
        span.append(label, field);
        return span;
    };

    wrap.append(makeGroup('prev'), makeGroup('next'));
    if (opts.resetAllLabel) {
        const resetAll = createButton({
            label: opts.resetAllLabel,
            appearance: 'plain',
            className: 'dlg-btn',
            onClick: () => {
                if (recording) cancelRecording(false);
                opts.write({prev: opts.defaults.prev, next: opts.defaults.next});
                render();
            },
        });
        wrap.append(resetAll);
    }
    host.append(wrap);

    const refresh = () => render();
    const dispose = () => {
        if (disposed) return;
        disposed = true;
        recording = null;
        if (lifecycle) lifecycle.abort();
        disposerByHost.delete(host);
        refresherByHost.delete(host);
    };
    refresherByHost.set(host, refresh);
    disposerByHost.set(host, dispose);
    render();

    return {refresh, dispose};
}
