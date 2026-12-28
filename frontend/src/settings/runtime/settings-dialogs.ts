// 设置页对话框族：遮罩/栈式关闭、关于、保存冲突、命名对话框，以及 confirmAction 访问器。
// 从 settings-ui.js 拆出；elsDialogs 与 openSettings 由宿主经 deps 注入。
import {overlayStack} from '../../core/ui/overlay-stack.ts';
import {createInput} from '../../core/ui/public.ts';
import {isComposingKey} from '../../core/keymap.ts';

// 对话框族静态元素表（index.html 静态节点；工厂创建时即挂监听的键必然存在，非空注解）。
type SettingsDialogsEls = {
    mask: HTMLElement;
    settings: HTMLElement;
    confirm: HTMLElement;
    closeConfirm: HTMLElement;
    conflict: HTMLElement;
    runDirty: HTMLElement;
    runConfirm: HTMLElement;
    name: HTMLElement;
    goto: HTMLElement;
    props: HTMLElement;
    update: HTMLElement;
    writing: HTMLElement;
    writingName: HTMLElement;
    conflictText: HTMLElement;
    conflictReload: HTMLButtonElement;
    conflictOverwrite: HTMLButtonElement;
    conflictCancel: HTMLButtonElement;
    nameTitle: HTMLElement;
    nameLabel: HTMLElement;
    nameInput: HTMLTextAreaElement;
    nameError: HTMLElement;
    nameOk: HTMLButtonElement;
};
// 命名对话框选项。
type NameDialogField = {
    label?: string;
    value?: string;
    placeholder?: string;
};
type NameDialogOptions = {
    title?: string;
    label?: string;
    value?: string;
    placeholder?: string;
    okLabel?: string;
    onSubmit?: (value: string) => unknown;
    selectStem?: boolean;
    /**
     * 多行模式（偏好正文这类长文本）：打开时不抢焦点，Enter 换行不提交，
     * 提交走 Ctrl+Enter 或点「保存」按钮。单字段模式下才生效。
     */
    multiline?: boolean;
    // 多字段模式（如浏览器视口的宽 / 高）：给了就按字段建多个输入框，
    // 提交值以「×」连接成一个字符串，单字段模式下这些选项完全不用。
    fields?: NameDialogField[];
};
// createSettingsDialogs 依赖（settings-ui 以 Object.create 委托原 deps）。
// 按 服务化后的分组取：跨域动作在 deps.host，AI 域在 deps.ai（不再是平权的 deps.aiPanel）。
type SettingsDialogsDeps = {
    onClosed?: () => void;
    elsDialogs: SettingsDialogsEls;
    openSettings: (pane?: string) => void;
    host?: { syncAllBrowserTabs?: () => void; };
    ai?: { panel?: { closeModelEditor?: (keepOpen: boolean) => void; }; };
};

/** @param {SettingsDialogsDeps} deps */
export function createSettingsDialogs(deps: SettingsDialogsDeps) {

// 家族成员的弹层栈条目：每个可见对话框一条，遮罩作 underEl 钉 dialog 档地板。
// Esc 归全局栈按层序退（子对话框先于设置窗）；这里的 parentSettings 伪栈只管家族内部。

const familyHandles: Map<HTMLElement, ReturnType<typeof import('../../core/ui/overlay-stack.ts').overlayStack.open>> = new Map();
function familyDlgList() {
    return [deps.elsDialogs.settings, deps.elsDialogs.confirm, deps.elsDialogs.closeConfirm, deps.elsDialogs.conflict, deps.elsDialogs.runDirty, deps.elsDialogs.runConfirm, deps.elsDialogs.name, deps.elsDialogs.goto, deps.elsDialogs.props, deps.elsDialogs.update, deps.elsDialogs.writing, deps.elsDialogs.writingName];
}
/** @param {HTMLElement | null} dlg */
function disposeFamilyHandlesExcept(dlg: HTMLElement | null) {
    for (const el of familyDlgList()) {
        if (el === dlg) continue;
        // 仍可见的兄弟必须留在栈里：keepSettings 下设置窗在子对话框背后继续显示，
        // 把它出栈会连带撤掉它和共享遮罩的内联 z-index（遮罩回落到 CSS auto，
        // 标题栏/工具栏被盖成灰蒙蒙一片），且 Esc 失去归属层。
        if (!el.classList.contains('hidden')) continue;
        const handle = familyHandles.get(el);
        if (handle) {
            handle.dispose();
            familyHandles.delete(el);
        }
    }
}

/** @param {HTMLElement} dlg @param {{keepSettings?: boolean} | null} [options] */
function openDialogEl(dlg: HTMLElement, options?: { keepSettings?: boolean; } | null) {
    const keepSettings = !!(options && options.keepSettings) &&
        dlg !== deps.elsDialogs.settings &&
        !deps.elsDialogs.settings.classList.contains('hidden');
    deps.elsDialogs.mask.classList.remove('hidden');
    if (!keepSettings) deps.elsDialogs.settings.classList.add('hidden');
    for (const other of [deps.elsDialogs.confirm, deps.elsDialogs.closeConfirm, deps.elsDialogs.conflict, deps.elsDialogs.runDirty, deps.elsDialogs.runConfirm, deps.elsDialogs.name, deps.elsDialogs.goto, deps.elsDialogs.props, deps.elsDialogs.update, deps.elsDialogs.writing, deps.elsDialogs.writingName]) {
        if (other !== dlg) other.classList.add('hidden');
    }
    dlg.dataset.parentSettings = keepSettings ? '1' : '';
    dlg.style.left = '';
    dlg.style.top = '';
    dlg.style.right = '';
    dlg.style.bottom = '';
    dlg.style.transform = '';
    dlg.classList.remove('hidden');
    deps.host?.syncAllBrowserTabs?.();
    // 进全局弹层栈；被藏起的兄弟对话框顺手出栈。dlg 自己的旧句柄先撤，
    // 否则重复打开同一对话框（如反复点「设置」）会在栈里叠出多个同档条目。
    const stale = familyHandles.get(dlg);
    if (stale) {
        stale.dispose();
        familyHandles.delete(dlg);
    }
    disposeFamilyHandlesExcept(dlg);
    familyHandles.set(dlg, overlayStack.open({
        id: 'settings-dialog', kind: 'dialog', el: dlg, underEl: deps.elsDialogs.mask,
        onClose: () => { closeTopDialog(); return true; },
    }));
}

function closeTopDialog() {
    if (!deps.elsDialogs.settings.classList.contains('hidden')) {
            for (const dlg of [deps.elsDialogs.confirm, deps.elsDialogs.closeConfirm, deps.elsDialogs.conflict, deps.elsDialogs.runDirty, deps.elsDialogs.runConfirm, deps.elsDialogs.name, deps.elsDialogs.goto, deps.elsDialogs.props, deps.elsDialogs.update, deps.elsDialogs.writing, deps.elsDialogs.writingName]) {
            if (dlg.classList.contains('hidden') || dlg.dataset.parentSettings !== '1') continue;
            dlg.classList.add('hidden');
            const handle = familyHandles.get(dlg);
            if (handle) {
                handle.dispose();
                familyHandles.delete(dlg);
            }
            if (dlg === deps.elsDialogs.confirm) confirmAction = null;
            if (dlg === deps.elsDialogs.conflict) finishSaveConflict('cancel');
            if (dlg === deps.elsDialogs.name) {
                nameSubmit = null;
                nameBusy = false;
            }
            deps.host?.syncAllBrowserTabs?.();
            return;
        }
    }
    closeDialogs();
}

function closeDialogs() {
    const wasOpen = !deps.elsDialogs.mask.classList.contains('hidden');
    // 常规路径下模型编辑器由弹层栈挡在设置窗之前（Esc 先退它）；这里保留防御联动，
    // 兜住非 Esc 的 closeDialogs 调用方（如切换工作区时的强制收场）。
    const aiPanel = deps.ai && deps.ai.panel;
    if (aiPanel && typeof aiPanel.closeModelEditor === 'function') {
        try { aiPanel.closeModelEditor(false); } catch (e) {}
    }
    if (typeof document !== 'undefined' && document.body?.classList?.contains('settings-window')) {
        // 独立设置窗：原生隐藏由 WindowClose → Go WindowClosing → w.Hide() 完成。
        // 若先把 mask / dlg-settings 藏起来，到原生 Hide 生效之间的 IPC + geom.flush + 等锁期间
        // 窗口只剩一个裸 body（用户看到的「关闭先闪一块空面板」）；而且关窗若被审查拦截或中止，
        // 窗口恢复可见时也只剩空壳。这里保留最后一帧完整界面与弹层栈原样在屏，只发关窗请求。
        if (wasOpen && deps.onClosed) deps.onClosed();
        return;
    }
    deps.elsDialogs.mask.classList.add('hidden');
    deps.elsDialogs.settings.classList.add('hidden');
    deps.elsDialogs.confirm.classList.add('hidden');
    deps.elsDialogs.closeConfirm.classList.add('hidden');
    // runDirty / runConfirm 也要一起藏：disposeFamilyHandlesExcept 现在只出栈「已隐藏」的成员，
    // 漏掉这两个会让它们在强制收场后既不 hidden 也不出栈（既露在屏上又占着 Esc）。
    deps.elsDialogs.runDirty.classList.add('hidden');
    deps.elsDialogs.runConfirm.classList.add('hidden');
    if (saveConflictResolve) finishSaveConflict('cancel');
    deps.elsDialogs.conflict.classList.add('hidden');
    deps.elsDialogs.name.classList.add('hidden');
    deps.elsDialogs.goto.classList.add('hidden');
    deps.elsDialogs.props.classList.add('hidden');
    deps.elsDialogs.update.classList.add('hidden');
    deps.elsDialogs.writing.classList.add('hidden');
    deps.elsDialogs.writingName.classList.add('hidden');
    disposeFamilyHandlesExcept(null);
    confirmAction = null;
    deps.host?.syncAllBrowserTabs?.();
    nameSubmit = null;
    nameBusy = false;
    if (wasOpen) deps.onClosed?.();
}

function openAbout() {
    deps.openSettings('about');
}


let confirmAction: (() => void) | null = null;
// 保存冲突对话框的 Promise resolver：关闭对话框（按钮 / Esc / 遮罩）一律按取消处理

let saveConflictResolve: ((choice: 'reload' | 'overwrite' | 'cancel') => void) | null = null;

/** @param {'reload' | 'overwrite' | 'cancel'} choice */
function finishSaveConflict(choice: 'reload' | 'overwrite' | 'cancel') {
    const resolve = saveConflictResolve;
    saveConflictResolve = null;
    deps.elsDialogs.conflict.classList.add('hidden');
    const handle = familyHandles.get(deps.elsDialogs.conflict);
    if (handle) {
        handle.dispose();
        familyHandles.delete(deps.elsDialogs.conflict);
    }
    if (!deps.elsDialogs.mask.classList.contains('hidden')) closeTopDialog();
    if (resolve) resolve(choice);
}

/** @param {{name?: string, path?: string} | null} doc @param {boolean} deleted @returns {Promise<'reload' | 'overwrite' | 'cancel'>} */
function openSaveConflictDialog(doc: { name?: string; path?: string; } | null, deleted: boolean): Promise<'reload' | 'overwrite' | 'cancel'> {
    return  (new Promise((resolve) => {
        saveConflictResolve = resolve;
        const name = (doc && (doc.name || doc.path)) || '文件';
        deps.elsDialogs.conflictText.textContent = deleted
            ? '「' + name + '」已在磁盘上被删除或移动，但编辑器里还有未保存的修改。'
            : '「' + name + '」已被其他程序修改，但编辑器里还有未保存的修改。请选择如何处理：';
        deps.elsDialogs.conflictReload.disabled = !!deleted;
        openDialogEl(deps.elsDialogs.conflict);
    })) as (Promise<'reload' | 'overwrite' | 'cancel'>);
}

deps.elsDialogs.conflictReload.addEventListener('click', () => finishSaveConflict('reload'));
deps.elsDialogs.conflictOverwrite.addEventListener('click', () => finishSaveConflict('overwrite'));
deps.elsDialogs.conflictCancel.addEventListener('click', () => finishSaveConflict('cancel'));

let nameSubmit: ((value: string) => unknown) | null = null;
let nameBusy = false;

// 多字段模式的两个字段控件：静态对话框只有一个输入框，而裸表单控件基线只许减不许增，
// 所以字段在首次需要时用 createInput 建出来（class 与静态输入框同为 dlg-input）。
let nameFieldsBox: HTMLElement | null = null;
let nameFieldControls: HTMLInputElement[] = [];
let nameFieldsActive = false;
let nameMultiline = false;

function ensureNameFieldsBox(): HTMLElement {
    if (nameFieldsBox) return nameFieldsBox;
    const box = document.createElement('div');
    box.className = 'dlg-name-fields hidden';
    // Enter 提交 / Esc 关闭：与静态输入框同一套语义（就地处理，不冒泡到弹层栈的全局 Esc）
    box.addEventListener('keydown', (e: KeyboardEvent) => {
        if (isComposingKey(e)) return;
        if (e.key === 'Enter') {
            e.preventDefault();
            submitNameDialog();
        } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            closeTopDialog();
        }
    });
    deps.elsDialogs.nameInput.insertAdjacentElement('afterend', box);
    nameFieldsBox = box;
    return box;
}

function renderNameFields(fields: NameDialogField[]) {
    const box = ensureNameFieldsBox();
    box.replaceChildren();
    nameFieldControls = fields.map((field) => {
        const cell = document.createElement('label');
        cell.className = 'dlg-name-field';
        const caption = document.createElement('span');
        caption.className = 'dlg-name-field-label';
        caption.textContent = field.label || '';
        const {control} = createInput({
            value: field.value || '',
            placeholder: field.placeholder || '',
            spellcheck: false,
        });
        cell.append(caption, control);
        box.append(cell);
        return control as HTMLInputElement;
    });
}

/** @param {NameDialogOptions | null} [options] */
function openNameDialog(options?: NameDialogOptions | null) {
    const opts =  (options || {}) as (NameDialogOptions);
    const fields = Array.isArray(opts.fields) ? opts.fields.filter(Boolean) : [];
    nameFieldsActive = fields.length > 0;
    nameMultiline = !!opts.multiline && !nameFieldsActive;
    deps.elsDialogs.nameTitle.textContent = opts.title || '名称';
    deps.elsDialogs.nameLabel.textContent = opts.label || '名称';
    deps.elsDialogs.nameLabel.classList.toggle('hidden', nameFieldsActive);
    deps.elsDialogs.nameInput.value = opts.value || '';
    deps.elsDialogs.nameInput.placeholder = opts.placeholder || '';
    deps.elsDialogs.nameInput.classList.toggle('hidden', nameFieldsActive);
    deps.elsDialogs.nameInput.classList.toggle('dlg-name-multiline', nameMultiline);
    if (nameFieldsActive) {
        renderNameFields(fields);
        ensureNameFieldsBox().classList.remove('hidden');
    } else if (nameFieldsBox) {
        nameFieldsBox.classList.add('hidden');
        nameFieldControls = [];
    }
    deps.elsDialogs.nameError.textContent = '';
    deps.elsDialogs.nameError.classList.add('hidden');
    deps.elsDialogs.nameOk.textContent = opts.okLabel || '确定';
    nameSubmit = opts.onSubmit || null;
    nameBusy = false;
    openDialogEl(deps.elsDialogs.name, {keepSettings: true});
    setTimeout(() => {
        if (nameFieldsActive) {
            const first = nameFieldControls[0];
            if (first) {
                first.focus();
                first.select();
            }
            return;
        }
        const input = deps.elsDialogs.nameInput;
        // 多行模式（偏好正文）不抢焦点：打开时停在背后，由用户点进正文再编辑。
        if (nameMultiline) return;
        input.focus();
        const dot = input.value.lastIndexOf('.');
        if (opts.selectStem && dot > 0) input.setSelectionRange(0, dot);
        else input.select();
    }, 0);
}

/** @param {unknown} message */
function nameDialogError(message: unknown) {
    deps.elsDialogs.nameError.textContent = String(message || '');
    deps.elsDialogs.nameError.classList.remove('hidden');
}

async function submitNameDialog() {
    if (!nameSubmit || nameBusy) return;
    const value = nameFieldsActive
        ? nameFieldControls.map((input) => String(input.value || '').trim()).join('×')
        : deps.elsDialogs.nameInput.value;
    nameBusy = true;
    deps.elsDialogs.nameOk.disabled = true;
    deps.elsDialogs.nameError.classList.add('hidden');
    try {
        await nameSubmit(value);
        nameBusy = false;
        deps.elsDialogs.nameOk.disabled = false;
        closeTopDialog();
    } catch (e) {
        nameDialogError((e &&  (e as ({ message?: string; })).message) || e);
        nameBusy = false;
        deps.elsDialogs.nameOk.disabled = false;
    }
}

deps.elsDialogs.nameOk.addEventListener('click', submitNameDialog);
( (document.getElementById('btn-name-cancel')) as (HTMLElement)).addEventListener('click', closeTopDialog);
deps.elsDialogs.nameInput.addEventListener('keydown', (e) => {
    if (isComposingKey(e)) return; // 输入法选词 Enter / 取消 Esc 不触发提交或关窗
    // 多行模式（偏好正文）：Enter 换行不提交，Ctrl+Enter 才提交。
    if (nameMultiline) {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            submitNameDialog();
        }
        return;
    }
    if (e.key === 'Enter') {
        e.preventDefault();
        submitNameDialog();
    } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeTopDialog();
    }
});


function getConfirmAction() { return confirmAction; }
/** @param {(() => void) | null} v */
function setConfirmAction(v: (() => void) | null) { confirmAction = v; }

return {closeDialogs, closeTopDialog, getConfirmAction, openAbout, openDialogEl, openNameDialog,
        openSaveConflictDialog, setConfirmAction};
}
