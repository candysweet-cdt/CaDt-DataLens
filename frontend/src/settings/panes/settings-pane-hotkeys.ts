// settings/panes/settings-pane-hotkeys.ts：设置 → 快捷键 → 「全局快捷键」卡片。
//
// 由组合根（settings-ui）在创建阶段挂载 #global-hotkeys-card：读取后端视图（internal/hotkeys），
// 渲染总开关与每个动作的录制框（点击后按键录制 / × 清除），冲突由后端视图的 item.error 标记。
// 录制期间在 window 捕获阶段拦截键盘 —— 本模块在 createSettingsUI 里初始化，早于 main.ts
// 末尾注册的全局 keydown 捕获监听，stopImmediatePropagation 才能挡住设置页自己的快捷键分发。

import {iconSvg} from '../../core/icons.ts';
import {comboFromEvent} from '../../core/keymap.ts';
import {onAppEvent} from '../../core/app-events.ts';
import {IS_MAC} from '../../core/platform/platform.ts';
import {createButton, createIconButton, createSwitch} from '../../core/ui/public.ts';

export type HotkeyItemView = {
    id: string;
    label: string;
    desc?: string;
    defaultAccel: string;
    accel: string;
    registered: boolean;
    error?: string;
};

export type HotkeysView = {
    enabled: boolean;
    supported: boolean;
    items: HotkeyItemView[];
};

type BackendLike = {
    GetGlobalHotkeys?: () => Promise<HotkeysView | null>;
    SetGlobalHotkeysEnabled?: (enabled: boolean) => Promise<HotkeysView | null>;
    SetGlobalHotkey?: (action: string, accel: string) => Promise<HotkeysView | null>;
    ResetGlobalHotkeys?: () => Promise<HotkeysView | null>;
};

export type SettingsPaneHotkeysDeps = {
    backend: BackendLike;
    flash: (message: string, isError?: boolean) => void;
};

const RECORD_PLACEHOLDER = '点击设置快捷键';
const RECORDING_HINT = '请按下快捷键…';

/** 后端归一后的加速器 → 设置页显示文案（Super 显示为 Win，Windows 上分隔符带空格）。 */
export function formatGlobalAccel(accel: string, isMac: boolean = IS_MAC): string {
    const raw = String(accel || '').trim();
    if (!raw) return '';
    if (isMac) {
        return raw
            .replace(/\bCtrl\b/g, '⌘')
            .replace(/\bSuper\b/g, '⌘')
            .replace(/\bAlt\b/g, '⌥')
            .replace(/\bShift\b/g, '⇧')
            .replace(/\+/g, ' + ');
    }
    return raw.replace(/\bSuper\b/g, 'Win').replace(/\+/g, ' + ');
}

const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'OS']);
const MODIFIER_CODES = new Set(['ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'OSLeft', 'OSRight']);

function isModifierKeyEvent(e: KeyboardEvent): boolean {
    return MODIFIER_KEYS.has(e.key) || MODIFIER_CODES.has(e.code);
}

const VALID_KEY_RE = /^(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4]))$/;

/**
 * 与 Go 侧 keyaccel.Normalize 同口径的前端预检：只认「修饰键 + 字母 / 数字 / F1–F24」或裸 F 键。
 * 通过后仍以后端返回为准（后端还会归一排序与查重）。
 */
export function validateGlobalCombo(combo: string): { ok: true; } | { ok: false; hint: string; } {
    const raw = String(combo || '').trim();
    if (!raw) return {ok: false, hint: '未识别到按键'};
    const parts = raw.split('+');
    const main = String(parts.pop() || '').trim();
    if (!main) return {ok: false, hint: '组合键格式不对'};
    let hasModifier = false;
    for (const part of parts) {
        const token = part.trim().toLowerCase();
        if (token !== 'ctrl' && token !== 'alt' && token !== 'shift' && token !== 'meta') {
            return {ok: false, hint: '不认识的修饰键'};
        }
        hasModifier = true;
    }
    const key = main.toUpperCase();
    if (!VALID_KEY_RE.test(key)) return {ok: false, hint: '主键需为字母、数字或 F1–F24'};
    if (!hasModifier && !key.startsWith('F')) return {ok: false, hint: '需要至少一个修饰键（或直接按 F 键）'};
    return {ok: true};
}

function errorMessage(error: unknown): string {
    const message = (error as { message?: unknown } | null)?.message;
    return message == null ? String(error) : String(message);
}

function acceptView(value: unknown): HotkeysView | null {
    if (!value || typeof value !== 'object') return null;
    const candidate = value as Partial<HotkeysView>;
    if (typeof candidate.enabled !== 'boolean' || !Array.isArray(candidate.items)) return null;
    return candidate as HotkeysView;
}

export function createSettingsPaneHotkeys(deps: SettingsPaneHotkeysDeps) {
    const card = document.getElementById('global-hotkeys-card');
    if (!card) return {mount() {}, refresh() {}};

    let view: HotkeysView | null = null;
    let recordingAction: string | null = null;
    let busy = false;
    let mounted = false;

    // 顶栏：总开关（与各动作行一起由本模块动态生成，容器在 index.html 的空卡里）
    const topRow = document.createElement('div');
    topRow.className = 'set-row';
    const topMain = document.createElement('div');
    topMain.className = 'set-main';
    const topTitle = document.createElement('div');
    topTitle.className = 'set-title';
    topTitle.textContent = '启用全局快捷键';
    const topDesc = document.createElement('div');
    topDesc.className = 'set-desc';
    topDesc.textContent = '应用在后台时也能触发';
    topMain.append(topTitle, topDesc);
    const topControl = document.createElement('div');
    topControl.className = 'set-control';
    const enabledSwitch = createSwitch({
        id: 'opt-global-hotkeys-enabled',
        checked: true,
        onChange: () => { void setEnabled(enabledSwitch.control.checked); },
    });
    enabledSwitch.control.setAttribute('aria-label', '启用全局快捷键');
    topControl.append(enabledSwitch.element);
    topRow.append(topMain, topControl);

    const list = document.createElement('div');
    list.className = 'global-hotkeys-list';

    const footerRow = document.createElement('div');
    footerRow.className = 'set-row ghk-footer';
    const footerMain = document.createElement('div');
    footerMain.className = 'set-main';
    const resetButton = createButton({
        label: '恢复默认',
        appearance: 'plain',
        className: 'dlg-btn ghk-reset',
        onClick: () => { void resetDefaults(); },
    });
    footerMain.append(resetButton);
    footerRow.append(footerMain);

    card.textContent = '';
    card.append(topRow, list, footerRow);

    function itemById(id: string | null): HotkeyItemView | null {
        if (!id || !view) return null;
        return view.items.find((item) => item.id === id) || null;
    }

    function controlsDisabled(): boolean {
        return busy || !view || !view.supported || !view.enabled;
    }

    function renderRow(item: HotkeyItemView) {
        const recording = recordingAction === item.id;
        const row = document.createElement('div');
        row.className = 'set-row ghk-row';
        row.dataset.action = item.id;
        const main = document.createElement('div');
        main.className = 'set-main';
        const title = document.createElement('div');
        title.className = 'set-title';
        title.textContent = item.label;
        main.append(title);

        const control = document.createElement('div');
        control.className = 'set-control ghk-control';
        const field = document.createElement('div');
        field.className = 'ghk-field';
        if (recording) field.classList.add('is-recording');
        if (item.error && !recording) {
            field.classList.add('has-error');
            const warn = document.createElement('span');
            warn.className = 'ghk-warn';
            warn.dataset.tip = item.error;
            warn.setAttribute('role', 'img');
            warn.setAttribute('aria-label', item.error);
            warn.innerHTML = iconSvg('warn', 12);
            field.append(warn);
        }
        const record = createButton({
            label: RECORD_PLACEHOLDER,
            appearance: 'plain',
            className: 'ghk-record',
            disabled: controlsDisabled(),
            onClick: () => {
                if (recordingAction === item.id) cancelRecording();
                else startRecording(item.id);
            },
        });
        record.id = 'ghk-record-' + item.id;
        if (recording) {
            record.textContent = RECORDING_HINT;
            record.setAttribute('aria-pressed', 'true');
            // 弹层栈的 Esc 监听装得比本模块早：标记 data-esc-local 让它在录制期间放行 Esc，
            // 交给我们取消录制（配合 focus 落到录制按钮上，目标位于设置对话框子树内）。
            record.dataset.escLocal = '1';
        } else if (item.accel) {
            record.textContent = formatGlobalAccel(item.accel);
            const tip = tooltipForItem(item);
            if (tip) record.dataset.tip = tip;
        } else {
            record.textContent = RECORD_PLACEHOLDER;
            record.classList.add('is-empty');
        }
        field.append(record);
        if (item.accel && !recording) {
            const clear = createIconButton({
                icon: 'close',
                iconSize: 12,
                accessibleName: '清除',
                tip: '清除快捷键',
                appearance: 'plain',
                className: 'ghk-clear',
                disabled: controlsDisabled(),
                onClick: () => { void clearBinding(item.id); },
            });
            clear.id = 'ghk-clear-' + item.id;
            field.append(clear);
        }
        control.append(field);
        row.append(main, control);
        return row;
    }

    function tooltipForItem(item: HotkeyItemView): string {
        if (item.error) return item.error;
        if (item.desc) return item.desc;
        return '';
    }

    function render() {
        if (!mounted) return;
        if (recordingAction && !itemById(recordingAction)) recordingAction = null;
        const current = view;
        if (!current) {
            enabledSwitch.control.checked = false;
            enabledSwitch.control.disabled = true;
            resetButton.disabled = true;
            return;
        }
        enabledSwitch.control.checked = current.enabled;
        enabledSwitch.control.disabled = busy || !current.supported;
        topDesc.textContent = current.supported ? '应用在后台时也能触发' : '当前平台不支持全局快捷键';
        resetButton.disabled = busy || !current.supported;
        list.textContent = '';
        for (const item of current.items) list.append(renderRow(item));
        if (recordingAction) focusRecorder(recordingAction);
    }

    function focusRecorder(action: string) {
        const el = document.getElementById('ghk-record-' + action);
        if (el instanceof HTMLElement) el.focus({preventScroll: true});
    }

    function applyView(next: unknown): boolean {
        const parsed = acceptView(next);
        if (!parsed) return false;
        view = parsed;
        render();
        return true;
    }

    async function refresh() {
        const api = deps.backend.GetGlobalHotkeys;
        if (typeof api !== 'function') return;
        try {
            applyView(await api());
        } catch (error) {
            deps.flash('读取全局快捷键设置失败：' + errorMessage(error), true);
        }
    }

    async function setEnabled(enabled: boolean) {
        if (!view || !view.supported || busy) return;
        const api = deps.backend.SetGlobalHotkeysEnabled;
        if (typeof api !== 'function') return;
        busy = true;
        recordingAction = null;
        render();
        try {
            const next = await api(enabled);
            busy = false;
            if (!applyView(next)) await refresh();
        } catch (error) {
            busy = false;
            deps.flash('全局快捷键设置失败：' + errorMessage(error), true);
            render();
        }
    }

    async function clearBinding(action: string) {
        if (busy) return;
        const api = deps.backend.SetGlobalHotkey;
        if (typeof api !== 'function') return;
        busy = true;
        recordingAction = null;
        render();
        const next = await awaitApply(api(action, ''));
        busy = false;
        if (next) applyView(next);
        else await refresh();
        focusRecorder(action);
    }

    async function awaitApply(promise: Promise<HotkeysView | null | undefined>): Promise<HotkeysView | null> {
        try {
            return (await promise) ?? null;
        } catch (error) {
            deps.flash('全局快捷键设置失败：' + errorMessage(error), true);
            return null;
        }
    }

    async function resetDefaults() {
        if (!view || !view.supported || busy) return;
        const api = deps.backend.ResetGlobalHotkeys;
        if (typeof api !== 'function') return;
        busy = true;
        recordingAction = null;
        render();
        try {
            const next = await api();
            busy = false;
            if (!applyView(next)) await refresh();
        } catch (error) {
            busy = false;
            deps.flash('恢复默认快捷键失败：' + errorMessage(error), true);
            render();
        }
    }

    function startRecording(action: string) {
        if (controlsDisabled() || busy) return;
        recordingAction = action;
        render();
    }

    function cancelRecording() {
        const action = recordingAction;
        if (!action) return;
        recordingAction = null;
        render();
        focusRecorder(action);
    }

    async function commitRecorded(action: string, combo: string) {
        const api = deps.backend.SetGlobalHotkey;
        if (typeof api !== 'function') return;
        busy = true;
        const next = await awaitApply(api(action, combo));
        busy = false;
        recordingAction = null;
        if (!next) {
            await refresh();
            return;
        }
        applyView(next);
        focusRecorder(action);
        const changed = next.items.find((item) => item.id === action);
        if (changed && changed.error) deps.flash(changed.label + '：' + changed.error, true);
    }

    function onKeyDown(e: KeyboardEvent) {
        if (!recordingAction) return;
        if (e.isComposing) return;
        // 捕获阶段先挡住应用的全局快捷键分发与弹层 Esc，录制才不会被自己吞键。
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
            cancelRecording();
            return;
        }
        if (isModifierKeyEvent(e)) return; // 等非修饰主键按下
        if (e.repeat) return;
        const combo = comboFromEvent(e);
        const check = validateGlobalCombo(combo);
        if (!check.ok) {
            deps.flash('全局快捷键：' + check.hint, true);
            return;
        }
        const action = recordingAction;
        if (busy) return;
        void commitRecorded(action, combo);
    }

    function onPointerDown(e: PointerEvent) {
        if (!recordingAction) return;
        const target = e.target as Element | null;
        if (target && typeof target.closest === 'function' && target.closest('.ghk-field')) return;
        cancelRecording();
    }

    function onWindowBlur() {
        cancelRecording();
    }

    function onChangedEvent(payload: unknown) {
        if (applyView(payload)) return;
        void refresh();
    }

    function mount() {
        if (mounted) return;
        mounted = true;
        window.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('pointerdown', onPointerDown, true);
        window.addEventListener('blur', onWindowBlur);
        onAppEvent('global-hotkeys-changed', onChangedEvent);
        render();
        void refresh();
    }

    return {mount, refresh, cancelRecording};
}
