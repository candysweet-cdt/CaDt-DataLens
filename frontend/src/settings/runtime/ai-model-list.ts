// ai-model-list.ts：独立设置窗的模型账号列表——与主窗口同一套卡片 / 分组 / 更多菜单结构与样式。
//
// 数据来自页级窄端口 store.accountList()（脱敏视图）；所有操作都经 store 的白名单方法
// （切换当前账号、复制、测试连接、分组、排序、删除），不直接读取或改写底层配置。
import {createDragReorder, createIconButton, openActionMenu} from '../../core/ui/public.ts';
import {iconSvg} from '../../core/icons.ts';
import {kvGetJson, kvSetJson} from '../../core/kv-store.ts';
import {providerIconTileHtml} from '../../core/ai-settings/provider-icons.ts';
import type {AIPageConfigStore} from '../../core/ai-settings/page-config-store.ts';
import type {AIAccountGroupListItem, AIAccountListItem, AIPageModelList} from '../../core/ai-settings/model-list-ops.ts';

const GROUP_COLLAPSED_KEY = 'ai-model-group-collapsed';

type Deps = {
    store: AIPageConfigStore;
    flash: (message: string, isError?: boolean) => void;
    confirmAction: (message: string, action: () => unknown, okLabel?: string, title?: string, variant?: string) => void;
    openEditor: (accountId: string | null, opts?: {groupId?: string}) => void;
    openGroupEditor: (groupId: string | null) => void;
    onChanged?: () => void;
};

type MenuHandle = {close: () => void};
type DragHandle = ReturnType<typeof createDragReorder>;

function providerLabelFor(account: AIAccountListItem): string {
    return account.provider === 'anthropic' ? '/v1/messages'
        : (account.provider === 'responses' ? '/responses' : '/chat/completions');
}

function collapsedMap(): Record<string, boolean> {
    const raw = kvGetJson(GROUP_COLLAPSED_KEY, {});
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, boolean> : {};
}

function isGroupCollapsed(groupId: string): boolean {
    return !!groupId && collapsedMap()[groupId] === true;
}

function setGroupCollapsed(groupId: string, collapsed: boolean): void {
    if (!groupId) return;
    const map = collapsedMap();
    if (collapsed) map[groupId] = true;
    else delete map[groupId];
    kvSetJson(GROUP_COLLAPSED_KEY, map);
}

export function createAIModelListView(deps: Deps) {
    let menuHandle: MenuHandle | null = null;
    let cardReorder: DragHandle | null = null;
    let cardReorderRoot: HTMLElement | null = null;
    let groupReorders: DragHandle[] = [];
    let renderPending = false;
    let disposed = false;

    function closeMenu() {
        if (menuHandle) { menuHandle.close(); menuHandle = null; }
    }

    function disposeGroupReorders() {
        for (const handle of groupReorders) handle.destroy();
        groupReorders = [];
    }

    function isDragging(): boolean {
        return !!((cardReorder && cardReorder.isDragging()) || groupReorders.some(h => h.isDragging()));
    }

    function refresh() {
        if (disposed) return;
        render();
        deps.onChanged?.();
    }

    function afterSave(ok: boolean, message?: string) {
        if (disposed) return;
        if (ok) {
            if (message) deps.flash(message);
            refresh();
        } else {
            deps.flash(message || '操作未保存，配置保持原值，可重试。', true);
        }
    }

    function openMenu(anchor: HTMLElement, items: Array<{label: string; icon: string; danger?: boolean; run: () => void}>) {
        closeMenu();
        const opened = openActionMenu(document.body, anchor, items.map(item => ({
            label: item.label, icon: item.icon, danger: item.danger, action: item.run,
        })), {
            className: 'ai-model-card-menu',
            itemClass: 'ai-model-card-menu-item',
            separatorClass: 'ai-model-card-menu-sep',
        });
        const handle: MenuHandle = {
            close: () => {
                opened.close();
                if (menuHandle === handle) menuHandle = null;
            },
        };
        menuHandle = handle;
    }

    function iconAction(iconName: string, tip: string, onClick: (event: MouseEvent) => void, id?: string): HTMLButtonElement {
        const button = createIconButton({
            icon: iconName, accessibleName: tip, appearance: 'plain', iconSize: 14,
            className: 'ai-model-icon-btn',
            onClick: event => { event.stopPropagation(); onClick(event); },
        });
        if (id) button.id = id;
        return button;
    }

    function openCardMenu(account: AIAccountListItem, anchor: HTMLElement) {
        const inGroup = !!account.groupId;
        const items: Array<{label: string; icon: string; danger?: boolean; run: () => void}> = [
            {label: '复制', icon: 'copy', run: () => { void deps.store.duplicateAccount(account.id).then(ok => afterSave(ok, ok ? '已复制账号：' + account.name : '')); }},
            {label: '测试连接', icon: 'zap', run: () => {
                void deps.store.testAccountById(account.id).then(result => {
                    if (!disposed) deps.flash((result.ok ? '' : '失败：') + result.message, !result.ok);
                });
            }},
            ...(inGroup ? [
                {label: '同步设置到组成员', icon: 'layers', run: () => {
                    deps.confirmAction('把「' + account.name + '」的连接与模型设置同步到同组其余成员？各成员的密钥、名称、用量配置不会被覆盖。', () => {
                        void deps.store.syncGroupFrom(account.id).then(count => {
                            if (disposed) return;
                            if (count > 0) {
                                deps.flash('已同步到 ' + count + ' 个成员（密钥与用量配置保持不变）');
                                refresh();
                            } else {
                                deps.flash('组内没有其他成员可同步', true);
                            }
                        });
                    }, '同步');
                }},
                {label: '移出分组', icon: 'close', run: () => {
                    void deps.store.removeFromGroup(account.id).then(ok => afterSave(ok, ok ? '已把「' + account.name + '」移出分组' : ''));
                }},
            ] : [
                {label: '用此账号新建分组', icon: 'layers', run: () => deps.openGroupEditor(null)},
            ]),
            {label: '删除', icon: 'trash', danger: true, run: () => {
                deps.confirmAction('删除模型账号「' + account.name + '」？其模型清单会一并移除。', () => {
                    void deps.store.deleteAccount(account.id).then(ok => afterSave(ok, ok ? '已删除模型账号：' + account.name : ''));
                }, '删除', '删除模型账号', 'danger');
            }},
        ];
        openMenu(anchor, items);
    }

    function openGroupMenu(group: AIAccountGroupListItem, anchor: HTMLElement) {
        const items: Array<{label: string; icon: string; danger?: boolean; run: () => void}> = [
            {label: '复制分组', icon: 'copy', run: () => {
                void deps.store.duplicateGroup(group.id).then(ok => afterSave(ok, ok ? '已复制分组「' + group.name + '」' : ''));
            }},
            {label: '解散分组', icon: 'trash', danger: true, run: () => {
                deps.confirmAction('解散分组「' + group.name + '」？成员账号与历史会话都会保留，仅解除分组关系（成员变回独立账号）。', () => {
                    void deps.store.deleteGroup(group.id).then(ok => afterSave(ok, ok ? '已解散分组「' + group.name + '」' : ''));
                }, '解散', '解散分组', 'danger');
            }},
        ];
        openMenu(anchor, items);
    }

    function buildCard(account: AIAccountListItem, group: AIAccountGroupListItem | null): HTMLElement {
        const memberActive = group ? account.id === (group.currentMemberId || group.memberIds[0] || '') : account.active;
        const card = document.createElement('div');
        card.className = 'ai-model-card' + (account.active ? ' active' : '') + (group ? ' ai-model-card-member' : '');
        card.dataset.profileId = account.id;
        const head = document.createElement('div');
        head.className = 'ai-model-card-head';
        const grip = document.createElement('span');
        grip.className = 'ai-model-grip';
        grip.innerHTML = iconSvg('grip', 14);
        head.appendChild(grip);
        const iconSlot = document.createElement('span');
        iconSlot.className = 'ai-picon-slot';
        iconSlot.innerHTML = providerIconTileHtml({baseURL: account.baseURL, name: account.name}, 20);
        head.appendChild(iconSlot);
        if (group) {
            const ring = document.createElement('span');
            ring.className = 'ai-model-ring' + (memberActive ? ' on' : '');
            ring.setAttribute('role', 'radio');
            ring.setAttribute('aria-checked', memberActive ? 'true' : 'false');
            ring.setAttribute('aria-label', memberActive ? '组内当前成员' : '设为组内当前成员');
            head.appendChild(ring);
        }
        const name = document.createElement('span');
        name.className = 'ai-model-name';
        name.textContent = account.name || '未命名账号';
        const provider = document.createElement('span');
        provider.className = 'ai-model-provider';
        provider.textContent = providerLabelFor(account);
        head.append(name, provider);
        if (account.active) {
            const badge = document.createElement('span');
            badge.className = 'ai-model-badge';
            badge.textContent = '当前';
            head.appendChild(badge);
        }
        const meta = document.createElement('div');
        meta.className = 'ai-model-meta';
        meta.textContent = [
            account.modelCount + ' 个模型' + (account.activeModel ? ' · ' + account.activeModel : ' · 未填写模型 ID'),
            ...(group ? ['分组：' + (group.name || '账号分组')] : []),
            account.hasApiKey ? 'Key 已配置' : 'Key 未配置',
        ].join(' · ');
        if (account.note) {
            const noteLine = document.createElement('div');
            noteLine.className = 'ai-model-note';
            noteLine.textContent = account.note;
            meta.appendChild(noteLine);
        }
        const actions = document.createElement('div');
        actions.className = 'ai-model-actions';
        actions.appendChild(iconAction('rename', '编辑账号', () => deps.openEditor(account.id), 'ai-model-edit-' + account.id));
        actions.appendChild(iconAction('chart', '用量查询', () => deps.flash('用量查询配置请在来源编辑窗口的模型设置中维护。')));
        actions.appendChild(iconAction('more', '更多操作', (event) => openCardMenu(account, event.currentTarget as HTMLElement), 'ai-model-more-' + account.id));
        const body = document.createElement('div');
        body.className = 'ai-model-card-body';
        body.append(head, meta);
        card.append(body, actions);
        card.addEventListener('click', (event) => {
            const target = event.target as Element | null;
            if (target && typeof target.closest === 'function' &&
                target.closest('.ai-model-actions, .ai-usage-line, .ai-model-grip')) return;
            if (account.active) return;
            void deps.store.switchAccount(account.id).then(ok => { if (ok) refresh(); });
        });
        return card;
    }

    function buildGroupBlock(group: AIAccountGroupListItem, members: AIAccountListItem[]): HTMLElement {
        const collapsed = isGroupCollapsed(group.id);
        const block = document.createElement('div');
        block.className = 'ai-model-group' + (collapsed ? ' collapsed' : '');
        block.dataset.groupId = group.id;
        const head = document.createElement('div');
        head.className = 'ai-model-group-head';
        head.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        const grip = document.createElement('span');
        grip.className = 'ai-model-grip ai-model-group-grip';
        grip.dataset.tip = '拖动整组排序';
        grip.innerHTML = iconSvg('grip', 14);
        const icon = document.createElement('span');
        icon.className = 'ai-model-group-ico';
        icon.innerHTML = iconSvg('layers', 14);
        const name = document.createElement('span');
        name.className = 'ai-model-group-name';
        name.textContent = group.name || '账号分组';
        const count = document.createElement('span');
        count.className = 'ai-model-group-count';
        count.textContent = members.length + ' 个账号' + (group.rotation ? ' · 自动轮换' : '');
        const actions = document.createElement('div');
        actions.className = 'ai-model-group-actions';
        actions.append(
            iconAction('plus', '添加账号', () => deps.openEditor(null, {groupId: group.id}), 'ai-model-group-add-' + group.id),
            iconAction('rename', '编辑分组', () => deps.openGroupEditor(group.id), 'ai-model-group-edit-' + group.id),
            iconAction('more', '更多操作', (event) => openGroupMenu(group, event.currentTarget as HTMLElement), 'ai-model-group-more-' + group.id),
        );
        const collapseBtn = createIconButton({
            icon: collapsed ? 'chevron-up' : 'chevron-down',
            accessibleName: collapsed ? '展开分组' : '收起分组',
            appearance: 'plain', iconSize: 12, className: 'ai-model-group-collapse',
            onClick: () => {
                setGroupCollapsed(group.id, !collapsed);
                render();
            },
        });
        head.append(grip, icon, name, count, actions, collapseBtn);
        block.appendChild(head);
        if (collapsed) {
            const active = members.find(m => m.id === group.currentMemberId) || members[0];
            if (active) block.appendChild(buildCard(active, group));
            return block;
        }
        if (!members.length) {
            const empty = document.createElement('div');
            empty.className = 'ai-model-group-empty';
            empty.textContent = '还没有成员，点上方 ＋ 加入';
            block.appendChild(empty);
            return block;
        }
        for (const member of members) block.appendChild(buildCard(member, group));
        mountGroupReorder(block);
        return block;
    }

    function mountGroupReorder(block: HTMLElement) {
        groupReorders.push(createDragReorder({
            container: block,
            itemSelector: '.ai-model-card-member[data-profile-id]',
            handleSelector: '.ai-model-grip',
            axis: 'y',
            keyboard: {labelOf: () => '账号'},
            pointer: true,
            pointerPreview: true,
            onDrop: (draggedId: string, targetId: string, before: boolean) => {
                void deps.store.reorderAccount(draggedId, targetId, before);
            },
            onDragEnd: (_id: string, dropped: boolean) => {
                if (dropped) refresh();
                else if (renderPending) { renderPending = false; render(); }
            },
        }));
    }

    function mountCardReorder(root: HTMLElement, list: AIPageModelList) {
        if (cardReorder && cardReorderRoot === root) return;
        if (cardReorder) { cardReorder.destroy(); cardReorder = null; }
        cardReorderRoot = root;
        const accountOf = (id: string) => list.accounts.find(a => a.id === id);
        const groupOfDragId = (id: string) => (id.startsWith('group:') ? id.slice(6) : '');
        cardReorder = createDragReorder({
            container: root,
            itemSelector: '.ai-model-card[data-profile-id]:not(.ai-model-card-member), .ai-model-group[data-group-id]',
            handleSelector: '.ai-model-grip, .ai-model-group-grip',
            ignoreSelector: '.ai-model-card-member',
            axis: 'y',
            keyboard: {labelOf: (id: string) => id.startsWith('group:') ? '分组' : (accountOf(id)?.name || '账号')},
            pointer: true,
            pointerPreview: true,
            idOf: (node: HTMLElement) => node.dataset.groupId ? 'group:' + node.dataset.groupId : (node.dataset.profileId || ''),
            canDrop: (draggedId: string, targetId: string) => {
                const draggedGid = groupOfDragId(draggedId);
                if (draggedGid) {
                    if (groupOfDragId(targetId) === draggedGid) return false;
                    const targetAccount = accountOf(targetId);
                    return !(targetAccount && targetAccount.groupId === draggedGid);
                }
                const dragged = accountOf(draggedId);
                if (!dragged) return false;
                if (groupOfDragId(targetId)) return !dragged.groupId;
                const target = accountOf(targetId);
                if (!target) return false;
                return dragged.groupId === target.groupId;
            },
            onDrop: (draggedId: string, targetId: string, before: boolean) => {
                const draggedGid = groupOfDragId(draggedId);
                if (draggedGid) {
                    void deps.store.moveGroup(draggedGid, targetId, before);
                    return;
                }
                const targetGid = groupOfDragId(targetId);
                if (targetGid) {
                    const members = list.accounts.filter(a => a.groupId === targetGid);
                    if (!members.length) return;
                    const anchor = before ? members[0].id : members[members.length - 1].id;
                    void deps.store.reorderAccount(draggedId, anchor, before);
                    return;
                }
                void deps.store.reorderAccount(draggedId, targetId, before);
            },
            onDragEnd: (_id: string, dropped: boolean) => {
                if (dropped) refresh();
                else if (renderPending) { renderPending = false; render(); }
            },
        });
    }

    function render() {
        if (disposed) return;
        const host = document.getElementById('ai-model-list');
        if (!host) return;
        if (isDragging()) { renderPending = true; return; }
        disposeGroupReorders();
        const list = deps.store.accountList();
        host.innerHTML = '';
        mountCardReorder(host, list);
        if (!list.accounts.length && !list.groups.length) {
            const empty = document.createElement('div');
            empty.className = 'ai-model-empty';
            empty.textContent = '还没有模型账号';
            host.appendChild(empty);
            return;
        }
        const renderedGroups = new Set<string>();
        for (const account of list.accounts) {
            const gid = account.groupId;
            const group = gid ? list.groups.find(g => g.id === gid) : null;
            if (group) {
                if (renderedGroups.has(gid)) continue;
                renderedGroups.add(gid);
                const members = list.accounts.filter(a => a.groupId === gid);
                host.appendChild(buildGroupBlock(group, members));
                continue;
            }
            host.appendChild(buildCard(account, null));
        }
        for (const group of list.groups) {
            if (renderedGroups.has(group.id)) continue;
            host.appendChild(buildGroupBlock(group, []));
        }
    }

    function dispose() {
        disposed = true;
        closeMenu();
        disposeGroupReorders();
        if (cardReorder) { cardReorder.destroy(); cardReorder = null; }
        cardReorderRoot = null;
    }

    return {render, dispose};
}
