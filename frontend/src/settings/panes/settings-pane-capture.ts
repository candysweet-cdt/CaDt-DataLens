// settings-pane-capture.ts：设置页的「截图」组（设置 → 截图）。
//
// 真源是 Go 的 config.json（capture 段）：读走 GetScreenCaptureSettings、写走 SaveScreenCaptureSettings。
// 刻意不进 localStorage 的 settings 对象，也不走 applySettings / persistSettingsLight / applyRemoteSettings
// （那是窗口偏好的三条同步通道，而 Go 启动时就要读这份配置去注册热键）。
// 热键的改绑在「快捷键」页的全局快捷键卡片里（internal/hotkeys），文字识别的后端在「应用页面 → 外部工具」
// 里配：这两处这里只回显 + 跳转，不重复造录入控件。
// 控件全部用工厂建（index.html 里只留空控件位）；不写 keydown / Esc / 外点监听。

import type {Backend, CaptureSettingsView} from '../../types/backend.d.ts';
import {createButton, createPathInput, createSwitch} from '../../core/ui/public.ts';
import {noteSettingsWrite, registerSettingsCloseCheck} from '../../core/settings/close-settlement.ts';
import {formatGlobalAccel} from './settings-pane-hotkeys.ts';

type Port = Pick<Backend, 'GetScreenCaptureSettings' | 'SaveScreenCaptureSettings' | 'GetGlobalHotkeys' | 'OpenFolderDialog'>;

export interface SettingsPaneCaptureDeps {
    backend: Port | null | undefined;
    flash: (message: string, isError?: boolean) => void;
}

export interface SettingsPaneCapture {
    /** 建控件、绑事件，并读一次当前设置。 */
    mount: () => void;
    /** 重新读（进入这一页时；config.json 可能被手改或被别的窗口改动）。 */
    refresh: () => Promise<void>;
}

/** 控件 id：settings-tree 的风险分级与 app_control 的按条读写都认控件 id。 */
const IDS = {saveDir: 'capture-save-dir', copy: 'capture-copy-on-save', remember: 'capture-remember', cursor: 'capture-cursor'} as const;

type SwitchKey = 'copy' | 'remember' | 'cursor';

interface Controls {
    dir: HTMLInputElement;
    switches: Record<SwitchKey, HTMLInputElement>;
}

/** 截图热键在统一全局热键里的动作 id（internal/hotkeys 的 capture）。 */
const HOTKEY_ACTION = 'capture';

function el(doc: Document, tag: string, className: string, text = ''): HTMLElement {
    const node = doc.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
}

/** 当前提交上来的取值是否与上次读到的相同（相同就不发保存）。 */
function unchanged(controls: Controls, view: CaptureSettingsView): boolean {
    return controls.dir.value.trim() === view.saveDir
        && controls.switches.copy.checked === view.copyOnSave
        && controls.switches.remember.checked === view.rememberSelection
        && controls.switches.cursor.checked === view.includeCursor;
}

export function createSettingsPaneCapture(deps: SettingsPaneCaptureDeps): SettingsPaneCapture {
    const doc = document;
    const backend = deps.backend;
    let view: CaptureSettingsView | null = null;
    let controls: Controls | null = null;
    let saving: Promise<void> = Promise.resolve();
    let saveFailed = false;

    const byId = (id: string): HTMLElement | null => doc.getElementById(id);
    const writable = !!backend?.GetScreenCaptureSettings && !!backend.SaveScreenCaptureSettings;

    function build(): Controls | null {
        const dirHost = byId('capture-save-dir-host');
        const copyHost = byId('capture-copy-host');
        const rememberHost = byId('capture-remember-host');
        const cursorHost = byId('capture-cursor-host');
        const hotkeyHost = byId('capture-hotkey-host');
        const ocrHost = byId('capture-ocr-host');
        if (!dirHost || !copyHost || !rememberHost || !cursorHost || !hotkeyHost || !ocrHost) return null;

        // 快速保存目录：路径输入框（回车 / 失焦提交；「浏览」弹目录对话框，取消不动）。
        const dir = createPathInput({
            id: IDS.saveDir, value: '', placeholder: '每次询问', attrs: {'aria-label': '快速保存目录'},
            onChange: () => void save(),
            onBrowse: async (control: HTMLInputElement) => {
                const picked = await backend?.OpenFolderDialog(view?.defaultSaveDir || '');
                if (!picked) return;
                control.value = picked;
                void save();
            },
        });
        dirHost.replaceChildren(dir.element);

        const switches = {} as Record<SwitchKey, HTMLInputElement>;
        const mountSwitch = (key: SwitchKey, host: HTMLElement, label: string): void => {
            const built = createSwitch({id: IDS[key], label, checked: false, onChange: () => void save()});
            switches[key] = built.control as HTMLInputElement;
            host.replaceChildren(built.element);
        };
        mountSwitch('copy', copyHost, '保存时同时复制');
        mountSwitch('remember', rememberHost, '记住上次选区');
        mountSwitch('cursor', cursorHost, '画面包含鼠标指针');

        // 热键：回显 + 跳到「快捷键」页改（那里有录制、清除、恢复默认与注册失败提示）。
        const change = createButton({label: '更改', size: 'sm', appearance: 'plain'});
        change.dataset.openPane = 'shortcuts';
        hotkeyHost.replaceChildren(el(doc, 'span', 'capture-hotkey-accel'), change);

        // 文字识别：回显 OCR 后端 + 跳到「外部工具」页配。
        const configure = createButton({label: '配置', size: 'sm', appearance: 'plain'});
        configure.dataset.openAppPage = 'external-tools';
        ocrHost.replaceChildren(el(doc, 'span', 'capture-ocr-name'), configure);

        return {dir: dir.control as HTMLInputElement, switches};
    }

    function render(next: CaptureSettingsView): void {
        view = next;
        if (!controls) return;
        controls.dir.value = next.saveDir;
        controls.switches.copy.checked = next.copyOnSave;
        controls.switches.remember.checked = next.rememberSelection;
        controls.switches.cursor.checked = next.includeCursor;
        // 不支持的平台（非 Windows）或没有保存通道：控件禁用，免得点了没反应。
        for (const control of [controls.dir, ...Object.values(controls.switches)]) control.disabled = !next.supported || !writable;
        const dirDesc = byId('capture-save-dir-desc');
        if (dirDesc) dirDesc.textContent = next.saveDir ? '' : '留空则每次弹保存对话框';
        const hotkeyDesc = byId('capture-hotkey-desc');
        if (hotkeyDesc && !next.supported) hotkeyDesc.textContent = '屏幕截图仅支持 Windows';
        const ocrDesc = byId('capture-ocr-desc');
        const ocrName = byId('capture-ocr-host')?.querySelector('.capture-ocr-name');
        if (ocrDesc && ocrName) {
            if (next.ocrBackend) {
                ocrName.textContent = next.ocrBackend;
                ocrDesc.textContent = '截图工具条上的「文字识别」会把图发给这家';
            } else {
                ocrName.textContent = '未配置';
                ocrDesc.textContent = '给 OCR 绑定一个来源后，截图工具条上出现「文字识别」';
            }
        }
    }

    /** 热键行的回显：当前组合键 + 没注册上时的原因（统一全局热键的真实注册状态）。 */
    async function renderHotkey(): Promise<void> {
        const accel = byId('capture-hotkey-host')?.querySelector('.capture-hotkey-accel');
        const desc = byId('capture-hotkey-desc');
        if (!accel || !desc) return;
        if (!backend?.GetGlobalHotkeys) {
            accel.textContent = view?.hotkey ? formatGlobalAccel(view.hotkey) : '未设置';
            return;
        }
        try {
            const item = (await backend.GetGlobalHotkeys())?.items?.find((entry) => entry.id === HOTKEY_ACTION);
            accel.textContent = item?.accel ? formatGlobalAccel(item.accel) : '未设置';
            desc.textContent = item?.error ? item.error : '需要本程序在后台运行';
        } catch (error) {
            // 读不到统一热键视图时退回截图设置里的热键（少了注册状态），并留一条诊断。
            console.warn('读取全局快捷键失败', error);
            accel.textContent = view?.hotkey ? formatGlobalAccel(view.hotkey) : '未设置';
        }
    }

    /** 读所有控件的当前值并落盘；与上次读到的相同就不发。保存串行；失败时回到上次读到的值并提示。 */
    function save(): Promise<void> {
        if (!controls || !view || !writable || !backend) return Promise.resolve();
        if (unchanged(controls, view)) return Promise.resolve();
        const port = backend;
        const saveDir = controls.dir.value.trim();
        const copy = controls.switches.copy.checked;
        const remember = controls.switches.remember.checked;
        const cursor = controls.switches.cursor.checked;
        noteSettingsWrite();
        const run = async (): Promise<void> => {
            for (const control of [controls!.dir, ...Object.values(controls!.switches)]) control.disabled = true;
            try {
                const committed = await port.SaveScreenCaptureSettings(saveDir, copy, cursor, remember);
                if (!committed) throw new Error('保存后没有读回设置');
                saveFailed = false;
                render(committed);
            } catch (error) {
                saveFailed = true;
                render(view!);
                deps.flash('截图设置没能保存：' + String(error), true);
            }
        };
        saving = saving.then(run, run);
        return saving;
    }

    async function refresh(): Promise<void> {
        void renderHotkey();
        if (!backend?.GetScreenCaptureSettings) return;
        try {
            const next = await backend.GetScreenCaptureSettings();
            if (next) render(next);
        } catch (error) {
            deps.flash('读取截图设置失败：' + String(error), true);
        }
    }

    return {
        mount() {
            controls = build();
            if (!controls) return;
            // 关设置前等在途的保存落定；有保存失败时拦一下，让用户看到提示。
            registerSettingsCloseCheck('settings-capture', () => saving.then(() => !saveFailed));
            void refresh();
        },
        refresh,
    };
}
