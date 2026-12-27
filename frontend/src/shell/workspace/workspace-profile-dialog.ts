import {workspaceProfilePalette} from '../../core/workspace/workspace-profile-appearance.ts';
import {el} from '../../core/dom.ts';
import {iconSvg} from '../../core/icons.ts';
import {createBadge, createButton, createDragReorder, createIconButton, createInput, createModal, createSwitch, type DragReorderHandle} from '../../core/ui/public.ts';
import {fsPathContains, fsPathEquals, stripTrailingSlashes} from '../../core/path-key.ts';
import {
    suggestWorkspaceAlias, validWorkspaceAlias,
    type WorkspaceMember, type WorkspaceProfile, type WorkspaceProfileDraft,
} from '../../core/workspace/workspace-profile-path.ts';

export type {WorkspaceProfileDraft} from '../../core/workspace/workspace-profile-path.ts';

export type WorkspaceProfileDialogDeps = {
    allowMultiple?: boolean;
    dataLocation?: {
        // Use the host's prepared/confirmed write route, never the legacy save fallback.
        save: (draft: WorkspaceProfileDraft) => Promise<WorkspaceProfile | null>;
        // A cached, verified host path for this profile/revision; never a filesystem probe.
        appPath?: (profile: WorkspaceProfile) => string | undefined;
    };
    pickFolder: () => Promise<string | undefined | null>;
    /** 拖入的路径需逐个确认是目录；缺省时不预检，由保存端校验。 */
    isDir?: (path: string) => Promise<boolean>;
    save: (draft: WorkspaceProfileDraft) => Promise<WorkspaceProfile>;
    // The write cannot be cancelled once dispatched. Background completions must
    // update the list but must not open a workspace or steal another dialog's focus.
    onSaved: (profile: WorkspaceProfile, context: {foreground: boolean; created: boolean}) => void;
};

// 保存端 workspaceprofile/store.go 的 maxRoots 是最终上限。
const MAX_ROOTS = 32;
const trimAlias = (s: string) => s.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '').normalize('NFC');

const icons = [
    ['folder', '文件夹'], ['code', '代码'], ['terminal', '终端'], ['database', '数据库'],
    ['globe', '网站'], ['book', '文档'], ['image', '图片'], ['puzzle', '插件'],
    ['layers', '图层'], ['branch', '分支'], ['chart', '图表'], ['star', '星标'],
] as const;



function svg(name: string, size = 16): HTMLElement {
    const span = el('span', 'workspace-profile-svg');
    span.setAttribute('aria-hidden', 'true');
    span.innerHTML = iconSvg(name, size);
    return span;
}

function basename(path: string): string {
    const trimmed = path.replace(/[\\/]+$/, '');
    return trimmed.split(/[\\/]/).at(-1) || path;
}

function draftFrom(existing?: WorkspaceProfile): WorkspaceProfileDraft {
    return {
        id: existing?.id ?? '',
        expectedRevision: existing?.revision ?? 0,
        name: existing?.name ?? '',
        icon: icons.find(([value]) => value === existing?.icon)?.[0] ?? 'folder',
        color: workspaceProfilePalette.find(([value]) => value === existing?.color)?.[0] ?? 'blue',
        majorIndex: existing ? existing.roots.findIndex(root => root.id === existing.major) : -1,
        roots: existing?.roots.map(root => ({...root})) ?? [],
    };
}

function validName(value: string): boolean {
    return value.trim().length > 0 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
}

type ChoiceOption = {value: string; label: string; icon?: string; color?: string};
function createChoices(label: string, options: ChoiceOption[], changed: (value: string) => void) {
    const group = el('div', 'workspace-profile-choices');
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-label', label);
    const buttons = options.map((option, index) => {
        const button = createIconButton({
            icon: option.icon || 'check', accessibleName: option.label, appearance: 'plain',
            iconSize: 12,
            className: 'workspace-profile-choice' + (option.color ? ' workspace-profile-color' : ''),
            onClick: () => changed(option.value),
        });
        if (option.color) button.style.setProperty('--workspace-profile-swatch', option.color);
        button.setAttribute('role', 'radio');
        button.addEventListener('keydown', event => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
            const steps: Record<string, number> = {ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1};
            const offset = steps[event.key];
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 :
                offset ? (index + options.length + offset) % options.length : -1;
            if (next < 0) return;
            event.preventDefault();
            changed(options[next].value);
            buttons[next].focus();
        });
        group.append(button);
        return button;
    });
    return {
        group,
        update(value: string, busy: boolean) {
            buttons.forEach((button, i) => {
                const selected = options[i].value === value;
                button.tabIndex = selected ? 0 : -1;
                button.setAttribute('aria-checked', String(selected));
                button.disabled = busy;
            });
        },
    };
}

function createDataLocationField(
    draft: WorkspaceProfileDraft, existing: WorkspaceProfile | undefined,
    policy: NonNullable<WorkspaceProfileDialogDeps['dataLocation']>, refresh: () => void,
) {
    const row = el('div', 'workspace-profile-data-location');
    const description = el('div', 'workspace-profile-data-location-copy');
    // 标题不绑定表单控件：只有点开关本身才切换，点说明区域不触发。
    const label = el('div', 'workspace-profile-label', '在主目录中保存工作区数据（.cadt）');
    label.id = 'workspace-profile-data-location-label';
    const guide = el('p', 'workspace-profile-message',
        '关闭后，工作区数据将独立保存在应用数据目录中，不在项目目录创建 .cadt 文件夹。');
    guide.id = 'workspace-profile-data-location-guide';
    const preview = el('output', 'workspace-profile-data-location-preview');
    preview.setAttribute('aria-live', 'polite');
    const {element, control}: {element: HTMLElement; control: HTMLInputElement} = createSwitch({
        id: 'workspace-profile-data-location', checked: draft.workspaceDataLocation === 'project',
        attrs: {role: 'switch', 'aria-labelledby': label.id, 'aria-describedby': guide.id},
        onChange: () => {
            if (control.disabled) return;
            draft.workspaceDataLocation = control.checked ? 'project' : 'app';
            refresh();
        },
    });
    // Consult the trusted, read-only projection once, not on every draft keystroke.
    const knownAppPath = existing && policy.appPath?.(existing);
    description.append(label, guide, preview);
    row.append(description, element);
    return {
        row,
        update(busy: boolean) {
            const main = draft.roots[draft.majorIndex]?.path;
            const checked = draft.workspaceDataLocation === 'project';
            control.checked = checked;
            control.disabled = busy;
            const value = !main ? '' : checked ?
                stripTrailingSlashes(main) + (main.includes('\\') ? '\\' : '/') + '.cadt' :
                knownAppPath || '本机应用数据目录 · 仅此工作区';
            if (preview.textContent !== value) preview.textContent = value;
        },
    };
}

export function createWorkspaceProfileDialog(deps: WorkspaceProfileDialogDeps) {
    let active: {
        focus: () => void;
        saving: boolean;
        addPaths: (paths: readonly string[]) => void;
    } | undefined;
    let pendingSave = false;
    let pendingPick = false;
    const multiple = deps.allowMultiple === true;

    function open(existing?: WorkspaceProfile, seedFolder?: string): void {
        if (active) {
            active.focus();
            return;
        }
        if (pendingSave || pendingPick) return;

        const draft = draftFrom(existing);
        // 从侧边栏「转为工作区」进入：把该文件夹预填为唯一源文件夹（主目录），名称沿用目录名。
        if (!existing && seedFolder) {
            draft.roots = [{id: '', alias: suggestWorkspaceAlias(basename(seedFolder), []), path: seedFolder}];
            draft.majorIndex = 0;
            draft.name = basename(seedFolder);
        }
        const policy = deps.dataLocation;
        const storedLocation = existing?.workspaceDataLocation;
        const invalidLocation = storedLocation !== undefined && storedLocation !== 'project' && storedLocation !== 'app';
        const unavailableLocation = storedLocation === 'app' && !policy;
        const locationBlocked = invalidLocation || unavailableLocation;
        if (policy && !locationBlocked) draft.workspaceDataLocation = storedLocation ?? 'project';
        const snapshot = () => JSON.stringify({...draft, name: draft.name.trim()});
        const baseline = snapshot();
        const removed: WorkspaceMember[] = [];
        const aliases = new Map<WorkspaceMember, {
            input: HTMLInputElement; message: HTMLElement; use: HTMLButtonElement;
        }>();
        const rowPaths = new Map<WorkspaceMember, HTMLElement>();
        const rootActions = new Map<WorkspaceMember, HTMLButtonElement>();
        const rootHandles = new Map<WorkspaceMember, HTMLButtonElement>();
        // 拖拽内核用稳定 id 认行：新目录 root.id 还是空串，按对象引用分配草稿期 key。
        const rootKeys = new Map<WorkspaceMember, string>();
        let nextRootKey = 0;
        const keyOf = (root: WorkspaceMember): string => {
            let key = rootKeys.get(root);
            if (!key) { key = 'src-' + (++nextRootKey); rootKeys.set(root, key); }
            return key;
        };
        let reorder: DragReorderHandle | undefined;
        function cleanupReorder(): void {
            reorder?.destroy();
            reorder = undefined;
        }
        const occupiedAliases = (exclude?: WorkspaceMember) => [
            ...(existing?.retiredAliases ?? []), ...removed.map(root => root.alias),
            ...draft.roots.filter(root => root !== exclude).map(root => root.alias),
        ];
        const title = existing ? '编辑工作区' : '新建工作区';
        const action = existing ? '保存' : '创建';
        let customName = !!existing;
        let picking = false;
        const body = el('div', 'workspace-profile-body');
        const location = el('section', 'workspace-profile-section');
        const locationRow = el('div', 'workspace-profile-location');
        locationRow.append(svg('local'), el('span', '', '此电脑'));
        location.append(el('h3', 'workspace-profile-label', '文件所在位置'), locationRow);

        const sources = el('section', 'workspace-profile-section');
        const rootList = el('div', 'workspace-profile-roots');
        const rootStatus = el('p', 'workspace-profile-message');
        rootStatus.setAttribute('role', 'status');
        sources.append(el('h3', 'workspace-profile-label', '源文件夹'), rootList, rootStatus);

        const nameSection = el('section', 'workspace-profile-section');
        const nameLabel = el('label', 'workspace-profile-label', '工作区名称');
        nameLabel.setAttribute('for', 'workspace-profile-name');
        const nameRow = el('div', 'workspace-profile-name-row');
        const preview = el('span', 'workspace-profile-preview');
        preview.setAttribute('aria-hidden', 'true');
        const {control: name} = createInput({
            id: 'workspace-profile-name', value: draft.name, placeholder: '输入名称',            attrs: {'aria-describedby': 'workspace-profile-name-error', required: true},
        });
        const nameError = el('p', 'workspace-profile-message workspace-profile-error');
        nameError.id = 'workspace-profile-name-error';
        nameError.setAttribute('role', 'status');
        nameRow.append(preview, name);
        nameSection.append(nameLabel, nameRow, nameError);

        const appearance = el('section', 'workspace-profile-section');
        const glyphs = createChoices('工作区图标', icons.map(([value, label]) => ({value, label, icon: value})), value => {
            draft.icon = value;
            refresh();
        });
        const colors = createChoices('工作区颜色', workspaceProfilePalette.map(([value, label, color]) => ({value, label, color})), value => {
            draft.color = value;
            refresh();
        });
        appearance.append(el('h3', 'workspace-profile-label', '图标和颜色'), glyphs.group, colors.group);
        const storage = !policy || locationBlocked ? undefined : createDataLocationField(draft, existing, policy, refresh);
        if (storage) appearance.append(storage.row);
        if (locationBlocked) {
            const warning = el('p', 'workspace-profile-message workspace-profile-error', invalidLocation ?
                '工作区数据存放位置无法识别，请先修复设置。' : '此版本无法安全更新外置工作区数据设置。');
            warning.setAttribute('role', 'status');
            appearance.append(warning);
        }

        const saveStatus = el('p', 'workspace-profile-message workspace-profile-error');
        saveStatus.setAttribute('role', 'alert');
        saveStatus.tabIndex = -1;
        body.append(location, sources, nameSection, appearance, saveStatus);

        const add = createButton({
            label: '添加文件夹', icon: 'open-folder', iconSize: 22,
            appearance: 'plain', className: 'workspace-profile-add', onClick: () => void choose(),
        });
        // 与 DROP_ROUTES.WORKSPACE_ROOTS 对齐：侧边树内拖（自定义 MIME）与资源管理器拖入（Wails）
        // 共用这一个落点属性，两条链路都经 file-drop-router 送到 acceptDroppedPaths。
        add.setAttribute('data-file-drop-target', 'workspace-roots');

        const buttonText = el('span', '', action);
        const confirm = createButton({label: action, variant: 'primary', onClick: () => void submit()});
        confirm.replaceChildren(buttonText);
        const cancel = createButton({label: '取消', onClick: dismiss});
        const hint = el('span', 'workspace-profile-hint', 'AI 访问仍按会话权限确认。');
        const modal = createModal({
            id: 'workspace-profile-editor', mask: 'auto', ariaLabel: title,
            cardClass: ['workspace-editor-dialog'], initialFocus: existing || seedFolder ? name : add, restoreFocus: true,
            onClose: () => { cleanupReorder(); if (active === state) active = undefined; },
        });
        const state = {
            focus: () => (state.saving ? cancel : existing || draft.roots.length ? name : add).focus(),
            saving: false,
            addPaths: (paths: readonly string[]) => void addDroppedPaths(paths),
        };

        function dismiss(): void {
            if (active !== state) return;
            active = undefined;
            cleanupReorder();
            modal.close();
        }

        function renderRoots(): void {

            aliases.clear();
            rowPaths.clear();
            rootActions.clear();
            rootHandles.clear();
            const rows = draft.roots.map((root, i) => {
                const row = el('div', 'workspace-profile-root');
                const title = basename(root.path);
                row.dataset.dragId = keyOf(root);
                const pathLine = el('span', 'workspace-profile-path', root.path);
                pathLine.title = root.path;
                pathLine.tabIndex = 0;
                rowPaths.set(root, pathLine);
                const details = el('div', 'workspace-profile-details');
                details.append(el('span', 'workspace-profile-root-title', title), pathLine);

                if (!multiple && draft.roots.length > 1) details.append(el('span', 'workspace-profile-alias', root.alias + '::'));
                if (draft.roots.length > 1) {
                    const handle = createIconButton({
                        icon: 'grip', iconSize: 14, accessibleName: '拖拽排序 ' + title,
                        tip: '拖动调整源文件夹顺序（键盘：空格拾起、方向键移动、空格放下）',
                    });
                    handle.classList.add('workspace-profile-drag-handle');
                    handle.disabled = state.saving || picking;
                    rootHandles.set(root, handle);
                    row.append(handle);
                }
                row.append(svg('folder', 18), details);
                if (multiple && draft.roots.length > 1) {
                    row.classList.add('workspace-profile-root-multiple');
                    row.append(renderAlias(root, i));
                }
                const actions = el('div', 'workspace-profile-root-actions');
                const isMajor = i === draft.majorIndex;
                if (isMajor) actions.append(createBadge({text: '主要'}));
                if (isMajor && existing) actions.append(renderLockedMajor());
                if (!existing && !isMajor && multiple) {
                    const mark = createButton({
                        label: '主要', size: 'sm', tip: '设为工作区主目录（不带短名的裸路径落到这里）',
                        onClick: () => selectMajor(i),
                    });
                    mark.setAttribute('aria-label', '设为主要 ' + title);
                    mark.classList.add('workspace-profile-root-change', 'workspace-profile-mark-major');
                    actions.append(mark);
                }
                if (!existing || (multiple && !isMajor)) {
                    const remove = createIconButton({
                        icon: 'close', accessibleName: '移除源文件夹 ' + title, tone: 'danger', onClick: () => removeRoot(i),
                    });
                    remove.classList.add('workspace-profile-root-change');
                    rootActions.set(root, remove);
                    actions.append(remove);
                }
                if (actions.children.length) row.append(actions);
                return row;
            });
            if ((!existing && draft.roots.length === 0) || multiple) {
                const compact = draft.roots.length > 0;
                if (compact) add.classList.add('workspace-profile-add-compact');
                else add.classList.remove('workspace-profile-add-compact');
                rows.push(add);
            }
            if (multiple && removed.length) rows.push(renderRemoved());
            rootList.replaceChildren(...rows);
            reorder?.refresh();
        }

        function moveRoot(draggedId: string, targetId: string, before: boolean): void {
            if (active !== state || state.saving || pendingSave || picking || draggedId === targetId) return;
            const moved = draft.roots.find(root => keyOf(root) === draggedId);
            const target = draft.roots.find(root => keyOf(root) === targetId);
            if (!moved || !target) return;
            const major = draft.roots[draft.majorIndex];
            draft.roots.splice(draft.roots.indexOf(moved), 1);
            const at = draft.roots.indexOf(target);
            draft.roots.splice(before ? at : at + 1, 0, moved);
            // 主目录跟目录本身走，不随数组位置漂移。
            draft.majorIndex = draft.roots.indexOf(major);
            rootStatus.textContent = '';
            renderRoots();
            refresh();
            rootHandles.get(moved)?.focus();
        }

        function renderLockedMajor(): HTMLElement {
            const locked = svg('lock');
            locked.removeAttribute('aria-hidden');
            locked.setAttribute('role', 'img');
            locked.setAttribute('aria-label', '已保存的主目录不能更换');
            locked.title = '已保存的主目录不能更换';
            return locked;
        }

        function renderRemoved(): HTMLElement {
            const removedList = el('div', 'workspace-profile-roots');
            const warning = el('p', 'workspace-profile-message',
                '保存后仅移除配置，不关闭已打开的文件或丢弃编辑；旧引用将失效。保存前请确认该目录没有正在进行的操作。');
            removedList.append(warning);
            removedList.append(...removed.map(root => {
                const row = el('div', 'workspace-profile-removed');
                const path = el('span', 'workspace-profile-path', root.path);
                path.title = root.path;
                path.tabIndex = 0;
                const back = createButton({label: '撤销移除', onClick: () => restoreRoot(root)});
                back.setAttribute('aria-label', '撤销移除 ' + basename(root.path));
                back.classList.add('workspace-profile-root-change');
                row.append(path, back);
                return row;
            }));
            return removedList;
        }

        function renderAlias(root: WorkspaceMember, i: number): HTMLElement {
            const group = el('div', 'workspace-profile-root-alias');
            const id = 'workspace-profile-alias-' + i;
            const label = el('label', 'workspace-profile-message', '短名');
            label.setAttribute('for', id);
            label.title = '多源工作区中用「短名::相对路径」引用该目录下的文件';
            const {control: input} = createInput({
                id, value: root.alias, readOnly: !!root.id,
                attrs: {'aria-label': '短名 ' + basename(root.path), 'aria-describedby': id + '-error'},
            });
            input.readOnly = !!root.id;
            const message = el('p', 'workspace-profile-message workspace-profile-error');
            message.id = id + '-error';
            message.setAttribute('role', 'status');
            const use = createButton({label: '使用建议', size: 'sm', onClick: () => {
                const next = suggestWorkspaceAlias(trimAlias(root.alias), occupiedAliases(root));
                input.value = root.alias = next;
                refresh();
                input.focus();
            }});
            use.hidden = true;
            input.addEventListener('input', () => {
                if (!root.id) root.alias = input.value;
                refresh();
            });
            group.append(label, input, message, use);
            aliases.set(root, {input, message, use});
            return group;
        }

        function validateAliases(busy: boolean): boolean {
            let ok = true;
            for (const [root, ui] of aliases) {
                const value = trimAlias(root.alias);
                const valid = validWorkspaceAlias(value);
                const suggestion = suggestWorkspaceAlias(value, occupiedAliases(root));
                const taken = valid && suggestion !== value;
                const error = root.id ? '' : !valid ? '请输入合法短名（文字、数字、点、下划线或横线）。' :
                    taken ? '短名 ' + value + ' 已被占用。' : '';
                if (ui.message.textContent !== error) ui.message.textContent = error;
                if (error) ui.input.setAttribute('aria-invalid', 'true');
                else ui.input.removeAttribute('aria-invalid');
                ui.input.disabled = busy;
                ui.use.hidden = busy || !!root.id || !taken;
                ui.use.disabled = busy;
                if (!ui.use.hidden) ui.use.textContent = '使用 ' + suggestion;
                ok = ok && !error;
            }
            return ok;
        }

        function refresh(): void {
            const busy = state.saving;

            const validAliases = validateAliases(busy);
            const atLimit = multiple && draft.roots.length >= MAX_ROOTS;
            if (atLimit && !rootStatus.textContent) rootStatus.textContent = '最多添加 ' + MAX_ROOTS + ' 个文件夹。';
            confirm.disabled = locationBlocked || picking || busy || draft.majorIndex < 0 || !validName(name.value) || !validAliases ||
                (!!existing && snapshot() === baseline);
            name.disabled = busy;

            add.disabled = busy || picking || atLimit;
            rootList.querySelectorAll?.<HTMLButtonElement>('.workspace-profile-root-change, .workspace-profile-drag-handle')
                .forEach(button => { button.disabled = busy || picking; });
            glyphs.update(draft.icon, busy);
            colors.update(draft.color, busy);
            storage?.update(busy || picking);
            const tint = workspaceProfilePalette.find(([value]) => value === draft.color)?.[2];
            preview.style.setProperty('--workspace-profile-swatch', tint ?? 'var(--accent)');
            if (preview.dataset.icon !== draft.icon) {
                preview.replaceChildren(svg(draft.icon, 18));
                preview.dataset.icon = draft.icon;
            }
            buttonText.textContent = busy ? action + '中…' : action;
            cancel.textContent = busy ? '关闭' : '取消';

            body.setAttribute('aria-busy', String(busy));
        }

        async function choose(): Promise<void> {

            if (active !== state || picking || pendingSave || (!multiple && (existing || draft.roots.length)) ||
                draft.roots.length >= MAX_ROOTS) return;
            picking = pendingPick = true;
            rootStatus.textContent = '';
            refresh();
            try {
                const path = await deps.pickFolder();
                if (active !== state || !path?.trim()) return;

                if (rejectRepeatedPath(path)) return;
                const root = {id: '', alias: suggestWorkspaceAlias(basename(path), occupiedAliases()), path};
                draft.roots.push(root);
                if (draft.roots.length === 1) draft.majorIndex = 0;
                syncAutoName();
                renderRoots();
                if (draft.roots.length === 1) name.focus();
                else aliases.get(root)?.input.focus();
            } catch {
                if (active === state) rootStatus.textContent = '无法打开目录选择器，请重试。';
            } finally {
                picking = pendingPick = false;
                if (active === state) {
                    refresh();

                    if (!draft.roots.length) add.focus();
                }
            }
        }


        async function addDroppedPaths(rawPaths: readonly string[]): Promise<void> {
            if (active !== state || picking || pendingSave || state.saving) return;
            if (!multiple && (existing || draft.roots.length)) return;
            const seen = new Set<string>();
            const candidates: string[] = [];
            for (const raw of rawPaths) {
                const path = typeof raw === 'string' ? raw.trim() : '';
                if (!path) continue;
                const key = path.toLowerCase();
                if (seen.has(key)) continue;
                seen.add(key);
                candidates.push(path);
            }
            if (!candidates.length) return;
            let dirs = candidates;
            if (deps.isDir) {
                const checks = await Promise.all(candidates.map(async path => {
                    try { return await deps.isDir!(path) ? path : ''; }
                    catch { return ''; }
                }));
                // 目录校验期间弹窗可能已关闭，不能再改 DOM 或草稿。
                if (active !== state) return;
                dirs = checks.filter(Boolean);
            }
            const filesIgnored = dirs.length < candidates.length;
            rootStatus.textContent = '';
            let added = 0;
            let lastAdded: WorkspaceMember | undefined;
            for (const path of dirs) {
                if (!multiple && draft.roots.length) break;
                if (draft.roots.length >= MAX_ROOTS) {
                    rootStatus.textContent = '最多添加 ' + MAX_ROOTS + ' 个文件夹。';
                    break;
                }
                if (!multiple && draft.roots.some(root => fsPathEquals(root.path, path))) {
                    rootStatus.textContent = '该文件夹已添加。';
                    continue;
                }
                if (rejectRepeatedPath(path)) continue;
                const root = {id: '', alias: suggestWorkspaceAlias(basename(path), occupiedAliases()), path};
                draft.roots.push(root);
                if (draft.majorIndex < 0) draft.majorIndex = 0;
                lastAdded = root;
                added++;
            }
            if (filesIgnored && !rootStatus.textContent) rootStatus.textContent = '只能添加文件夹，已忽略文件。';
            if (added) {
                syncAutoName();
                renderRoots();
                refresh();
                (aliases.get(lastAdded!)?.input ?? name).focus();
            } else {
                refresh();
            }
        }

        function rejectRepeatedPath(path: string): boolean {
            if (!multiple) return false;
            const duplicate = draft.roots.find(root => fsPathEquals(root.path, path));
            if (duplicate) {
                rootStatus.textContent = '该文件夹已添加。';
                rowPaths.get(duplicate)?.focus();
                return true;
            }
            if (removed.some(root => fsPathEquals(root.path, path))) {
                rootStatus.textContent = '此文件夹已暂时移除，请用「撤销移除」恢复。';
                return true;
            }
            const overlap = draft.roots.find(root => fsPathContains(root.path, path) || fsPathContains(path, root.path));
            if (overlap) {
                rootStatus.textContent = '该文件夹与「' + basename(overlap.path) + '」存在包含关系，请选择其他文件夹。';
                rowPaths.get(overlap)?.focus();
                return true;
            }
            return false;
        }

        function syncAutoName(): void {
            if (customName) return;
            const major = draft.roots[draft.majorIndex];
            draft.name = major ? basename(major.path) : '';
            name.value = draft.name;
            nameError.textContent = '';
            name.removeAttribute('aria-invalid');
        }

        function selectMajor(i: number): void {
            if (active !== state || existing || pendingSave || picking || !draft.roots[i]) return;
            draft.majorIndex = i;
            rootStatus.textContent = '';
            syncAutoName();
            renderRoots();
            refresh();
            rowPaths.get(draft.roots[i])?.focus();
        }

        function removeRoot(i: number): void {
            const root = draft.roots[i];
            const major = draft.roots[draft.majorIndex];
            if (active !== state || !root || picking || pendingSave || (existing && (!multiple || root === major))) return;
            if (root.id) removed.push(root);
            draft.roots.splice(i, 1);
            draft.majorIndex = draft.roots.length === 1 ? 0 : draft.roots.indexOf(major);
            rootStatus.textContent = '';
            if (root === major && draft.roots.length > 1) rootStatus.textContent = '请选择新的主目录。';
            if (root === major && draft.roots.length === 1) {
                rootStatus.textContent = '已将剩余文件夹设为主要。';
            }
            if (draft.roots.length === 1) {
                const remaining = draft.roots[0];
                if (!remaining.id && !validWorkspaceAlias(remaining.alias)) {
                    remaining.alias = suggestWorkspaceAlias(basename(remaining.path), occupiedAliases(remaining));
                    rootStatus.textContent += '已恢复自动短名。';
                }
            }
            syncAutoName();
            saveStatus.textContent = '';
            renderRoots();
            refresh();
            const next = draft.roots[Math.min(i, draft.roots.length - 1)];
            const focus = next ? rootActions.get(next) ?? rowPaths.get(next) : add;
            focus?.focus();
        }

        function restoreRoot(root: WorkspaceMember): void {
            if (active !== state || !existing || pendingSave || picking || !removed.includes(root)) return;
            if (draft.roots.length >= MAX_ROOTS || rejectRestoredOverlap(root)) return;
            const originalIndex = existing.roots.findIndex(previous => previous.id === root.id);
            const after = draft.roots.findIndex(activeRoot => !activeRoot.id ||
                existing.roots.findIndex(previous => previous.id === activeRoot.id) > originalIndex);
            const major = draft.roots[draft.majorIndex];
            draft.roots.splice(after < 0 ? draft.roots.length : after, 0, root);
            removed.splice(removed.indexOf(root), 1);
            draft.majorIndex = draft.roots.indexOf(major);
            rootStatus.textContent = '';
            renderRoots();
            refresh();
            rowPaths.get(root)?.focus();
        }

        function rejectRestoredOverlap(root: WorkspaceMember): boolean {
            const addedOverlap = draft.roots.some(other => !other.id &&
                (fsPathContains(root.path, other.path) || fsPathContains(other.path, root.path)));
            if (addedOverlap) rootStatus.textContent = '恢复此文件夹会与新加入的文件夹交叠，请先移除新文件夹。';
            return addedOverlap;
        }

        async function submit(): Promise<void> {
            if (active !== state || confirm.disabled || pendingSave || !validName(name.value)) return;
            state.saving = pendingSave = true;

            const payload = {...draft, name: name.value.trim(), roots: draft.roots.map(root => ({
                ...root, alias: multiple && !root.id ? trimAlias(root.alias) : root.alias,
            }))};
            saveStatus.textContent = '';
            refresh();
            let saved: WorkspaceProfile | null;
            try {
                saved = await (policy ? policy.save(payload) : deps.save(payload));
            } catch (error) {
                if (active === state) {
                    saveStatus.textContent = error instanceof Error ? error.message : '无法保存工作区，请重试。';
                    saveStatus.focus();
                }
                return;
            } finally {
                state.saving = pendingSave = false;
                if (active === state) refresh();
            }
            if (!saved) return;
            const foreground = active === state;
            if (foreground) dismiss();
            deps.onSaved(saved, {foreground, created: !existing});
        }

        name.addEventListener('input', () => {
            customName = true;
            draft.name = name.value;
            nameError.textContent = '';
            name.removeAttribute('aria-invalid');
            refresh();
        });
        name.addEventListener('blur', () => {
            if (validName(name.value) || (!customName && !draft.roots.length)) return;
            nameError.textContent = name.value.trim() ? '名称不能包含换行或控制字符。' : '请输入工作区名称。';
            name.setAttribute('aria-invalid', 'true');
        });
        name.addEventListener('keydown', event => {
            if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || confirm.disabled) return;
            event.preventDefault();
            void submit();
        });
        reorder = createDragReorder({
            container: rootList,
            itemSelector: '.workspace-profile-root',
            handleSelector: '.workspace-profile-drag-handle',
            axis: 'y',
            mode: 'line',
            canDrag: () => !state.saving && !picking && !pendingSave && draft.roots.length > 1,
            keyboard: {
                labelOf: (id) => {
                    const root = draft.roots.find(item => keyOf(item) === id);
                    return root ? basename(root.path) : id;
                },
            },
            // 等内核先 cleanup 收尾再重绘行，避免行 DOM 在内核清样式前被替换。
            onDrop: (draggedId, targetId, before) => {
                queueMicrotask(() => moveRoot(draggedId, targetId, before));
            },
        });
        renderRoots();
        refresh();
        active = state;
        modal.open({title, icon: 'folder', body, footer: [hint, cancel, confirm]});
    }

    return {
        open,
        acceptDroppedPaths: (paths: readonly string[]) => active?.addPaths(paths),
    };
}
