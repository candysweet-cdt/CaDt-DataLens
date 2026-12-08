// named-session-ui.js：命名标签会话的用户入口（方案 tab-session-save.md 阶段 2）。
// factory + deps 注入；三个动作：
//   · promptSave()：复用现成 openNameDialog 输入名称 → saveNamedSession(name)
//   · openManager()：动态建快照列表对话框（打开/重命名/删除），外壳走 core/ui/modal-shell
// 对话框不常驻 index.html；外壳统一收口关闭路径（X / Esc / 点外面），不自挂 Esc / 外点监听。
// 表单控件走 core/form-controls.js（禁裸 input），图标走 core/icons.js。

import {iconSvg} from '../../core/icons.ts';
import {createModal} from '../../core/ui/modal-shell.ts';
import type {ModalShell} from '../../core/ui/modal-shell.ts';

export function createNamedSessionUI(depsInput: any) {
    const deps = typeof depsInput === 'function'
        ? new Proxy({}, {get(_t: any, key: any) { return depsInput()[key]; }})
        : depsInput;
    let shell: ModalShell | null = null;

    function close() {
        if (shell) { shell.close(); shell = null; }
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
    // 头部（含拖动命中的 .dialog-head）归 modal-shell 持有，重渲染只动 body。
    function renderList() {
        if (!shell) return;
        const body = shell.el.body;
        body.replaceChildren();

        const list = deps.listNamedSessions();
        if (!list.length) {
            const empty = document.createElement('div');
            empty.className = 'named-session-empty';
            empty.textContent = '还没有保存的命名会话。用「保存标签页为命名会话」创建第一个。';
            body.appendChild(empty);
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
    }

    function openManager() {
        close();
        shell = createModal({
            id: 'named-sessions',
            mask: 'none',
            tier: 'dialog',
            // 面板内层叠上下文自管：无遮罩、点外面关（与迁移前一致）
            closeOnOutsideClick: true,
            cardClass: ['named-session-panel'],
        });
        if (shell.el.head) shell.el.head.classList.add('named-session-head');
        shell.el.body.classList.add('named-session-body');
        shell.open({title: '命名会话', icon: 'bookmark', body: []});
        renderList();
    }

    function renameNamedSession(id: any, name: any) {
        return deps.store.rename(id, name);
    }

    return {promptSave, openManager, renameNamedSession, close};
}
