// 设置 → 环境变量：列表渲染、行编辑、批量保存（含加密状态）。
// 从 writing-ui.js 拆出；deps.flash 由宿主注入。
// 表单与按钮只经公共入口挂载，复用 settings 静态对话框 + 弹层栈。
import {Button, IconButton, createCheckbox, createInput, createModal, type ModalShell} from '../../core/ui/public.ts';
import {registerSettingsCloseCheck, noteSettingsWrite} from '../../core/settings/close-settlement.ts';

type EnvVar = { name: string; value: string; description?: string; enabled?: boolean; };
type EnvvarSnapshot = { encrypted: boolean; supported: boolean; vars: EnvVar[] };
type EnvvarPaneDeps = {
    backend: {
        GetEnvVars: () => Promise<EnvvarSnapshot>;
        SetEnvVars: (vars: EnvVar[]) => Promise<unknown>;
        SetEnvVarEncrypted: (encrypted: boolean) => Promise<unknown>;
    };
    flash: (msg: string, error?: boolean) => void;
    openConfirmDialog: (msg: string, action: () => void, okLabel?: string, title?: string, variant?: string, options?: unknown) => void;
};
export function createSettingsPaneEnvvars(deps: EnvvarPaneDeps) {
// 环境变量写入是真实异步后端写：在途要等，失败必须阻止退出静默放行；再次保存成功才清除失败态。
let activeEnvWrite: Promise<void> | null = null;
let envWriteFailed = false;
const unregisterEnvClose = registerSettingsCloseCheck('settings-envvars', async () => {
    const running = activeEnvWrite;
    if (running) await running;
    return activeEnvWrite === null && !envWriteFailed;
});
void unregisterEnvClose;
function trackEnvWrite<T>(task: Promise<T>): Promise<T> {
    noteSettingsWrite();
    const tracked = task.then(
        value => { envWriteFailed = false; return value; },
        error => { envWriteFailed = true; throw error; },
    );
    const settled = tracked.then(() => undefined, () => undefined);
    activeEnvWrite = settled;
    void settled.then(() => { if (activeEnvWrite === settled) activeEnvWrite = null; });
    return tracked;
}

const ENVVAR_NAME_RULE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const envVarState: { vars: EnvVar[]; encrypted: boolean; supported: boolean } = {vars: [], encrypted: false, supported: false};
let envEditorEditing = '';
// 编辑器的弹层栈条目：盖在设置窗之上，Esc 由栈先退编辑器再退设置窗
let envEditorShell: ModalShell | null = null;
// 静态外壳（index.html 的 #dlg-env-editor + 兄弟遮罩）交给 core/ui/modal-shell：
// 清拖拽残留 / 摘挂 hidden / 点遮罩 / 关闭收口都在外壳里。
function ensureEnvEditorShell() {
    if (envEditorShell) return envEditorShell;
    const card = document.getElementById('dlg-env-editor') as HTMLElement | null;
    if (!card) return null;
    envEditorShell = createModal({
        id: 'env-editor', mask: 'auto', keepContent: true, restoreFocus: true,
        reuseEl: {
            card,
            maskEl: (document.getElementById('dlg-env-editor-mask') as HTMLElement | null) || undefined,
            head: (card.querySelector('.dialog-head') as HTMLElement | null) || undefined,
            title: (document.getElementById('dlg-env-title') as HTMLElement | null) || undefined,
            body: card.querySelector('.dialog-body') as HTMLElement,
            foot: (card.querySelector('.dialog-footer') as HTMLElement | null) || undefined,
        },
        onClose: () => { closeEnvVarEditor(); return true; },
    });
    return envEditorShell;
}

// ── 编辑器表单控件（core/form-controls 工厂构建，模块级持有，值真源是各 control）──
let envNameCtl: HTMLInputElement | null = null;
let envDescCtl: HTMLInputElement | null = null;
let envValueCtl: HTMLInputElement | null = null;
let envEnabledCtl: HTMLInputElement | null = null;

/** 把工厂控件挂进 index.html 预留的 slot；找不到 slot（异常 DOM）时静默跳过。 */
function mountEnvEditorControls() {
    const nameSlot = document.getElementById('env-opt-name-slot');
    if (nameSlot && !envNameCtl) {
        const input = createInput({
            className: 'ai-settings-input', type: 'text',
            spellcheck: false, autocomplete: 'off', placeholder: 'MY_API_KEY',
            tabFillPlaceholder: false, attrs: {'aria-label': '变量名称'},
            onInput: () => {
                const warn = document.getElementById('env-opt-name-warn');
                if (warn) warn.classList.toggle('hidden', input.control.value.trim().toUpperCase() !== 'PATH');
            },
        });
        nameSlot.replaceChildren(input.element);
        envNameCtl = input.control;
    }
    const descSlot = document.getElementById('env-opt-desc-slot');
    if (descSlot && !envDescCtl) {
        const input = createInput({
            className: 'ai-settings-input', type: 'text',
            spellcheck: false, autocomplete: 'off', placeholder: '这个变量是什么、用在哪里（AI 可见）',
            tabFillPlaceholder: false, attrs: {'aria-label': '变量描述'},
        });
        descSlot.replaceChildren(input.element);
        envDescCtl = input.control;
    }
    const valueSlot = document.getElementById('env-opt-value-slot');
    if (valueSlot && !envValueCtl) {
        const input = createInput({
            className: 'ai-settings-input', type: 'password',
            spellcheck: false, autocomplete: 'off', placeholder: '仅保存在本机，不进入 AI 对话',
            tabFillPlaceholder: false, attrs: {'aria-label': '变量值'},
        });
        valueSlot.replaceChildren(input.element);
        envValueCtl = input.control;
    }
    const enabledSlot = document.getElementById('env-opt-enabled-slot');
    if (enabledSlot && !envEnabledCtl) {
        const cb = createCheckbox({label: '注入终端与命令', checked: true});
        enabledSlot.replaceChildren(cb.element);
        envEnabledCtl = cb.control;
    }
}

async function renderEnvVarsPane() {
    const listEl = document.getElementById('envvar-list');
    if (!listEl) return;
    const sel = document.getElementById('envvar-encrypted') as HTMLSelectElement | null;
    const hint = document.getElementById('envvar-storage-hint');
    let snap: { encrypted: boolean; supported: boolean; vars: EnvVar[] } = {encrypted: false, supported: false, vars: []};
    try {
        snap = (await deps.backend.GetEnvVars()) || snap;
    } catch (e) {
        if (hint) hint.textContent = '读取环境变量失败：' + e;
    }
    envVarState.vars = Array.isArray(snap.vars) ? snap.vars : [];
    envVarState.encrypted = !!snap.encrypted;
    envVarState.supported = !!snap.supported;
    if (sel) {
        const encOpt = sel.querySelector('option[value="encrypted"]') as HTMLOptionElement | null;
        if (encOpt) {
            encOpt.disabled = !envVarState.supported;
            encOpt.textContent = envVarState.supported ? 'DPAPI 加密（仅本机可解）' : 'DPAPI 加密（当前平台不支持）';
        }
        sel.value = envVarState.encrypted && envVarState.supported ? 'encrypted' : 'plain';
    }
    if (hint) {
        hint.textContent = envVarState.supported
            ? (envVarState.encrypted
                ? '当前：DPAPI 加密，绑定本机与当前用户，配置文件拷到别的机器也解不开。'
                : '当前：明文 JSON，可手动备份编辑；文件位于应用数据目录 env-vars.json。')
            : '当前：明文 JSON（本平台不支持 DPAPI 加密）。';
    }
    listEl.textContent = '';
    if (!envVarState.vars.length) {
        const empty = document.createElement('div');
        empty.className = 'envvar-empty';
        empty.textContent = '还没有环境变量。点「新增变量」添加 API key 等私密值；之后新开的终端会话与命令桥命令都会注入它们。';
        listEl.appendChild(empty);
        return;
    }
    for (const v of envVarState.vars) {
        listEl.appendChild(buildEnvVarRow(v));
    }
}

function buildEnvVarRow(v: any) {
    const row = document.createElement('div');
    row.className = 'envvar-row';
    const nameEl = document.createElement('span');
    nameEl.className = 'envvar-name';
    nameEl.textContent = v.name;
    const descEl = document.createElement('span');
    descEl.className = 'envvar-desc';
    descEl.textContent = v.description || '（无描述）';
    // 行内「注入」勾选：走 createCheckbox 工厂（label.set-check 结构），仅追加间距 hook 类
    const enabled = createCheckbox({
        label: '注入',
        checked: !!v.enabled,
        onChange: async () => {
            try {
                await saveEnvVarsAll(envVarState.vars.map((item) => (
                    item.name === v.name ? {...item, enabled: enabled.control.checked} : item
                )));
            } catch (e) {
                deps.flash('切换失败：' + e, true);
                renderEnvVarsPane();
            }
        },
    });
    const enabledLabel = enabled.element;
    enabledLabel.classList.add('envvar-enabled');
    const editBtn = Button({label: '编辑', onClick: () => openEnvVarEditor(v.name)});
    const del = Button({label: '删除', className: 'envvar-del'});
    del.addEventListener('click', () => {
        const act = async () => {
            try {
                await saveEnvVarsAll(envVarState.vars.filter((item) => item.name !== v.name));
                deps.flash('已删除环境变量：' + v.name);
            } catch (e) {
                deps.flash('删除失败：' + e, true);
            }
        };
        // 与存储清理等破坏性操作一致：走统一确认弹窗，不做「再点一次按钮」的就地确认
        deps.openConfirmDialog(
            '删除环境变量「' + v.name + '」？之后新开的终端会话与命令桥命令将不再注入它。',
            act,
            '删除',
            '删除环境变量',
            'danger'
        );
    });
    row.append(nameEl, descEl, enabledLabel, editBtn, del);
    return row;
}

async function saveEnvVarsAll(vars: any) {
    await trackEnvWrite(deps.backend.SetEnvVars((vars || []).map((v: any) => ({
        name: v.name,
        value: v.value,
        description: v.description || '',
        enabled: !!v.enabled,
    }))));
    await renderEnvVarsPane();
}

function showEnvEditorError(message: any) {
    const errorEl = document.getElementById('env-opt-error');
    if (!errorEl) return;
    errorEl.textContent = message;
    errorEl.classList.toggle('hidden', !message);
}

function closeEnvVarEditor() {
    if (envEditorShell) envEditorShell.close();
    const dlg = document.getElementById('dlg-env-editor');
    const mask = document.getElementById('dlg-env-editor-mask');
    if (dlg) dlg.classList.add('hidden');
    if (mask) mask.classList.add('hidden');
    envEditorEditing = '';
    showEnvEditorError('');
    if (envValueCtl) {
        envValueCtl.type = 'password';
        envValueCtl.value = '';
    }
    const toggle = document.getElementById('env-opt-value-toggle');
    if (toggle) toggle.textContent = '显示';
}

function openEnvVarEditor(name: any) {
    const dlg = document.getElementById('dlg-env-editor');
    if (!dlg) return;
    envEditorEditing = envVarState.vars.some((v) => v.name === name) ? name : '';
    const existing = envEditorEditing
        ? envVarState.vars.find((v) => v.name === envEditorEditing)
        : null;
    const title = document.getElementById('dlg-env-title');
    mountEnvEditorControls();
    const nameInput = envNameCtl;
    const descInput = envDescCtl;
    const valueInput = envValueCtl;
    const enabledInput = envEnabledCtl;
    const warn = document.getElementById('env-opt-name-warn');
    if (title) title.textContent = existing ? '编辑变量：' + existing.name : '新增变量';
    if (nameInput) nameInput.value = existing ? existing.name : '';
    if (descInput) descInput.value = existing ? (existing.description || '') : '';
    if (valueInput) valueInput.value = existing ? (existing.value || '') : '';
    if (enabledInput) enabledInput.checked = existing ? !!existing.enabled : true;
    if (warn) warn.classList.toggle('hidden', !existing || existing.name.toUpperCase() !== 'PATH');
    showEnvEditorError('');
    if (valueInput) valueInput.type = 'password';
    const toggle = document.getElementById('env-opt-value-toggle');
    if (toggle) toggle.textContent = '显示';
    // 外壳负责：清拖拽残留的内联定位、摘 hidden、进全局弹层栈（modal 档，遮罩作 underEl）、
    // 点遮罩关闭与 Esc 收口（onClose = 取消关闭）
    const shell = ensureEnvEditorShell();
    if (shell) shell.open({body: []});
    // Focus before the next keystroke; no delayed callback can steal it back after Esc.
    if (shell && nameInput) {
        nameInput.focus({preventScroll: true});
        nameInput.select();
    }
}

async function saveEnvVarEditor() {
    const nameInput = envNameCtl;
    const descInput = envDescCtl;
    const valueInput = envValueCtl;
    const enabledInput = envEnabledCtl;
    if (!nameInput || !valueInput) return;
    const name = String(nameInput.value || '').trim();
    if (!ENVVAR_NAME_RULE.test(name)) {
        showEnvEditorError('名称无效：字母/数字/下划线，字母或下划线开头，最长 128 字符');
        nameInput.focus();
        return;
    }
    const dup = envVarState.vars.some((v) => v.name === name && v.name !== envEditorEditing);
    if (dup) {
        showEnvEditorError('已存在同名变量：' + name);
        nameInput.focus();
        return;
    }
    const entry = {
        name,
        value: String(valueInput.value || ''),
        description: String((descInput && descInput.value) || '').trim(),
        enabled: !!(enabledInput && enabledInput.checked),
    };
    const list = envEditorEditing
        ? envVarState.vars.map((v) => (v.name === envEditorEditing ? entry : v))
        : envVarState.vars.concat([entry]);
    const wasEditing = envEditorEditing;
    try {
        await trackEnvWrite(deps.backend.SetEnvVars(list));
        closeEnvVarEditor();
        deps.flash((wasEditing ? '已保存环境变量：' : '已新增环境变量：') + name);
        await renderEnvVarsPane();
    } catch (e) {
        showEnvEditorError(String(e));
    }
}

let mounted = false;
function setupEnvVarsSettings() {
    const addSlot = document.getElementById('envvar-add-slot');
    const card = document.getElementById('dlg-env-editor');
    const head = card?.querySelector('.dialog-head');
    const foot = card?.querySelector('.dialog-footer');
    const valueRow = document.getElementById('env-opt-value-row');
    if (mounted || !addSlot || !head || !foot || !valueRow) return;
    mounted = true;

    const add = Button({label: '新增变量…', variant: 'primary', onClick: () => openEnvVarEditor('')});
    add.id = 'envvar-add';
    addSlot.replaceChildren(add);
    const close = IconButton({icon: 'close', accessibleName: '关闭', className: 'ai-icon-btn', onClick: closeEnvVarEditor});
    close.id = 'dlg-env-editor-close';
    head.append(close);

    const valueToggle = Button({label: '显示', tip: '显示 / 隐藏', onClick: () => {
        const input = envValueCtl;
        if (!input) return;
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        valueToggle.textContent = show ? '隐藏' : '显示';
    }});
    valueToggle.id = 'env-opt-value-toggle';
    valueToggle.setAttribute('aria-label', '显示 / 隐藏');
    valueRow.append(valueToggle);
    const cancel = Button({label: '取消', onClick: closeEnvVarEditor});
    cancel.id = 'dlg-env-cancel';
    const save = Button({label: '保存', variant: 'primary', onClick: saveEnvVarEditor});
    save.id = 'dlg-env-save';
    foot.replaceChildren(cancel, save);

    const sel = document.getElementById('envvar-encrypted') as HTMLSelectElement | null;
    if (sel) {
        sel.addEventListener('change', async () => {
            try {
                await trackEnvWrite(deps.backend.SetEnvVarEncrypted(sel.value === 'encrypted'));
                deps.flash(sel.value === 'encrypted' ? '已切换为 DPAPI 加密存储' : '已切换为明文存储');
            } catch (e) {
                deps.flash('切换存储方式失败：' + e, true);
            }
            renderEnvVarsPane();
        });
    }
}

setupEnvVarsSettings();


return {renderEnvVarsPane, setupEnvVarsSettings};
}
