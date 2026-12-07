// named-session-ui.js：命名标签会话的用户入口（方案 tab-session-save.md 阶段 2）。
// factory + deps 注入；三个动作：
//   · promptSave()：复用现成 openNameDialog 输入名称 → saveNamedSession(name)
//   · openManager()：动态建快照列表对话框（打开/重命名/删除），注册进 overlay-stack
// 对话框不常驻 index.html；所有关闭路径收口 handle.dispose()，不自挂 Esc / 外点监听。
// 表单控件走 core/form-controls.js（禁裸 input），图标走 core/icons.js。

import {iconSvg} from '../../core/icons.ts';
import {overlayStack} from '../../core/ui/overlay-stack.ts';

export function createNamedSessionUI(depsInput: any) {
    const deps = typeof depsInput === 'function'
        ? new Proxy({}, {get(_t: any, key: any) { return depsInput()[key]; }})
        : depsInput;
    let handle: ReturnType<typeof overlayStack.open> | null = null;
    let panel: HTMLElement | null = null;

    function close() {
        if (handle) { handle.dispose(); handle = null; }
        if (panel) { panel.remove(); panel = null; }
    }

    function promptSave() {
        if (typeof deps.openNameDialog !== 'function') return;
        deps.openNameDialog({
            title: '保存标签页为命名会话',
            label: '会话名称',
            placeholder: '例如：上午工作现场',
            okLabel: '保存',
            onSubmit: (value: any) => {
                const snap = deps.saveNamedSession(value);
                if (!snap) throw new Error('保存失败（配额已满或快照过大）');
            },
        });
    }

    // renderList：重建列表内容。每行：打开（点行）/ 重命名 / 删除。
    function renderList() {
        if (!panel) return;
        panel.textContent = '';
        // 标准 .dialog 头部：命中 createDialogDrag 的 .dialog-head 规则（可拖动）
        const head = document.createElement('div');
        head.className = 'dialog-head named-session-head';
        const headMain = document.createElement('div');
        headMain.className = 'dialog-head-main';
        const headIcon = document.createElement('span');
        headIcon.className = 'dialog-icon';
        headIcon.innerHTML = iconSvg('bookmark', 16);
        headMain.append(headIcon, Object.assign(document.createElement('span'), {
            className: 'dialog-title', textContent: '命名会话',
        }));
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'dialog-close';
        closeBtn.innerHTML = iconSvg('close', 12);
        closeBtn.setAttribute('aria-label', '关闭');
        closeBtn.addEventListener('click', close);
        head.append(headMain, closeBtn);
        panel.appendChild(head);

        const body = document.createElement('div');
        body.className = 'dialog-body named-session-body';

        const list = deps.listNamedSessions();
        if (!list.length) {
            const empty = document.createElement('div');
            empty.className = 'named-session-empty';
            empty.textContent = '还没有保存的命名会话。用「保存标签页为命名会话」创建第一个。';
            body.appendChild(empty);
            panel.appendChild(body);
            return;
        }
        const listEl = document.createElement('div');
        listEl.className = 'named-session-list';
        for (const snap of list) {
            const row = document.createElement('div');
            row.className = 'named-session-row';

            const openBtn = document.createElement('button');
            openBtn.type = 'button';
            openBtn.className = 'named-session-open';
            const name = document.createElement('span');
            name.className = 'named-session-name';
            name.textContent = snap.name || '(未命名)';
            const meta = document.createElement('span');
            meta.className = 'named-session-meta';
            const when = snap.updatedAt ? new Date(snap.updatedAt).toLocaleString() : '';
            const tabs = (snap.groups || []).reduce((n: any, g: any) => n + (g.paths ? g.paths.length : 0), 0);
            meta.textContent = when + ' · ' + tabs + ' 个文件' + (snap.workspace ? ' · ' + snap.workspace : '');
            openBtn.append(name, meta);
            openBtn.addEventListener('click', () => {
                close();
                deps.openNamedSession(snap.id);
            });

            const renameBtn = document.createElement('button');
            renameBtn.type = 'button';
            renameBtn.className = 'named-session-icon-btn';
            renameBtn.innerHTML = iconSvg('rename', 14);
            renameBtn.setAttribute('aria-label', '重命名');
            renameBtn.addEventListener('click', () => {
                if (typeof deps.openNameDialog !== 'function') return;
                deps.openNameDialog({
                    title: '重命名命名会话', label: '会话名称', value: snap.name || '',
                    okLabel: '重命名',
                    onSubmit: (value: any) => {
                        // 走模块内的 renameNamedSession（它调 deps.store.rename），不要绕 deps 门面——
                        // main.js 未注入 deps.renameNamedSession，绕过去会 TypeError。
                        if (!renameNamedSession(snap.id, value)) throw new Error('重命名失败');
                        renderList();
                    },
                });
            });

            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'named-session-icon-btn danger';
            delBtn.innerHTML = iconSvg('trash', 14);
            delBtn.setAttribute('aria-label', '删除');
            delBtn.addEventListener('click', () => {
                if (typeof deps.openConfirmDialog === 'function') {
                    deps.openConfirmDialog('确定删除命名会话「' + (snap.name || '') + '」？', () => {
                        deps.deleteNamedSession(snap.id);
                        renderList();
                    }, '删除', '删除命名会话', 'danger');
                } else {
                    deps.deleteNamedSession(snap.id);
                    renderList();
                }
            });

            row.append(openBtn, renameBtn, delBtn);
            listEl.appendChild(row);
        }
        body.appendChild(listEl);
        panel.appendChild(body);
    }

    function openManager() {
        close();
        panel = document.createElement('div');
        panel.className = 'dialog named-session-panel';
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-label', '命名会话');
        document.body.appendChild(panel);
        renderList();
        handle = overlayStack.open({
            id: 'named-sessions',
            kind: 'dialog',
            el: panel,
            onClose: () => close(),
            closeOnOutsideClick: true,
        });
    }

    function renameNamedSession(id: any, name: any) {
        return deps.store.rename(id, name);
    }

    return {promptSave, openManager, renameNamedSession, close};
}
