// AI 设置 → 模型：条目列表、编辑器状态机（新建/编辑/收起）、窗口与思考预算、导入条目、模型账号增删复制。
// 从 ai-settings-dialog.ts 拆出；modelEditorState / editorEntryOf 随模型域迁入，宿主经 extras 触达状态栏与整页刷新。
// 额度外显（cc-switch 式）：账号卡带品牌图标与余额行——只在 profile.usage.enabled 时渲染；
// 未开启的账号没有余额行也没有「查询用量」按钮，只有「用量配置」入口（弹窗见 ai-usage-config-dialog.js）。
import {
    findModelEntry,
    formatTokenAmount,
    modelEntryOf,
    normalizeModelEntry,
    normalizeUsageConfig,
    resolveModelId,
    windowValue,
} from '../core/ai-config-model.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';
import type {AIAppConfig, AIFlash, SessionLike} from '../core/ai-contract-types.ts';
import type {AISettingsModelEntry, AISettingsProfile} from './ai-settings-shapes.ts';
import {
    aiNowId,
} from '../core/ai-constants.ts';
import {cloneProfileForGroup} from '../config/ai-config-normalize.ts';
import {
    normalizeReasoningEffortForMode, normalizeReasoningMode, parseReasoningCustom,
} from '../../core/reasoning/levels.ts';
import {alignActiveGroupSelection, groupCurrentMember, groupCurrentMemberId,
    effectiveLastModelIdOf, effectiveModelsOf, rememberEffectiveModelId} from '../config/ai-account-groups.ts';
import {createInput, createModal, createSwitch} from '../../core/ui/public.ts';
import {
    createInlineActionButton, createNewAccountButton, mountEditorViewSegment, mountModelSearch,
    mountSupplierSearch, renderModelListRows, renderSupplierList,
} from '../../core/ai-settings/account-editor-view.ts';
import {iconSvg} from '../../core/icons.ts';
import {createDragReorder} from '../../core/ui/drag-reorder.ts';
import {overlayStack} from '../../core/ui/overlay-stack.ts';
import {el as domEl} from '../../core/dom.ts';
import {placePopover} from '../../core/ui/popover-position.ts';
import {providerIconTileHtml} from '../core/ai-provider-icons.ts';
import {usageCompactLine} from '../usage/ai-usage-quota.ts';
import {kvGetJson, kvSetJson} from '../../core/kv-store.ts';

// ===== 模型设置入口 =====
/**
 * createAIModelSettings 的依赖（由模块内实际用法反推，值类型暂标 any）。
 *
 * 依赖倒置第 1 步：先让 deps-shape 守卫能看见这个工厂，再做契约收口。
 */
export type AIModelSettingsDeps = {
    /** 宿主界面重绘出口（D 类：散回调收成 1 个契约，见 core/ai-ui-port.ts）。 */
    ui: AIUiPort;
    /** 当前激活账号（无账号时 null）。 */
    activeProfile: () => AISettingsProfile | null;
    /** 通用确认框：action 只在用户确认后执行。 */
    askConfirm: (message: string, action: () => void, okLabel?: string, title?: string) => void;
    /** 当前会话（余额行 / 模型胶囊按会话口径取模型）。 */
    currentSession: () => SessionLike | null;
    /** 窗口默认模型条目。 */
    defaultModelEntry: () => AISettingsModelEntry | null;
    /** 窗口默认账号。 */
    defaultProfile: () => AISettingsProfile | null;
    /** 弹窗按钮工厂。 */
    dialogButton: (label: string, className?: string, onClick?: (...args: any[]) => void) => HTMLButtonElement;
    /** 自绘下拉增强器（账号卡里的原生 select 逐个增强）；未注入时为 null。 */
    enhanceSelect: ((node: unknown) => void) | null;
    /** 状态条 / 提示出口（第二参 true = 错误态）。 */
    flash: AIFlash;
    /** 全量 AI 配置（本模块读写 profiles / activeProfileId / activeModelId 等键）。 */
    getConfig: () => AIAppConfig;
    /** 面板是否打开（改完配置决定要不要立刻重绘消息区）。 */
    isOpen: () => boolean;
    /**
     * 设置页节点表。
     *
     * **保持 any 是刻意的**：本模块读写 modelList / modelCreate / modelEditor 一族约 40 个键，
     * 元素类型各异（input / select / div），且宿主表没有类型。与 ai-schedule / ai-settings-dialog
     * 的 opt 同一口径，等 settings 域统一收口时一起做。
     */
    opt: any;
    /** 账号用量查询（anchor 是用于定位卡片的 DOM 事件/锚点）。 */
    queryUsageForAccount: (profile: AISettingsProfile | null, anchor?: unknown) => Promise<unknown>;
    /** 落盘 AI 配置。 */
    saveAIConfig: () => void;
    /** 切到指定账号（id 为空 = 回落默认）。 */
    switchProfile: (id: string) => unknown;
};

export function createAIModelSettings(ctx: AIModelSettingsDeps, extras?: any) {

    const opt = ctx.opt;
    const flash = ctx.flash;
    const askConfirm = ctx.askConfirm;
    const saveAIConfig = ctx.saveAIConfig;
    const isOpen = ctx.isOpen;
    // 账号增删后重绘主区：空态「尚未配置 AI / 未配置模型」与模型 chip 都按 profileOf(session)
    // 画在消息区里，ctx.ui.updateComposerState 只刷发送按钮/hint，不重画主区——不调这条就会停在旧空态，
    // 直到关掉面板重开（与 switchProfile / importAIConfig 的收尾口径一致）。
    const refreshMainView = () => {
        if (typeof ctx.ui.updateComposerState === 'function') ctx.ui.updateComposerState();
        if (typeof ctx.ui.renderModelChip === 'function') ctx.ui.renderModelChip();
        if (typeof ctx.ui.renderMessages === 'function' && typeof isOpen === 'function' &&
            isOpen() && ctx.currentSession && ctx.currentSession()) ctx.ui.renderMessages(true);
    };
    const enhanceSelect = typeof ctx.enhanceSelect === 'function' ? ctx.enhanceSelect : null;
    // 额度查询域：extras.usageQuota 是惰性 getter（管线在 ai-panel 构造）；
    // openUsageConfigDialog 由 ai-settings-dialog 注入（弹窗模块先于本模块创建）
    const usageQuota = typeof extras.usageQuota === 'function' ? extras.usageQuota : null;
    const openUsageConfigDialog = typeof extras.openUsageConfigDialog === 'function'
        ? extras.openUsageConfigDialog : null;

    // 模型编辑器的临时状态（原在 ai-settings-dialog.ts 闭包级，随模型域迁入）
    let modelEditorState: any = null;
    // 编辑器的弹层栈条目：盖在设置窗之上，Esc 由栈先退它再退设置窗
    let modelEditorShell: any = null;
// ===== 编辑器栈与拖拽 =====
    // 静态外壳（index.html 里的 #dlg-model-editor + 兄弟遮罩）交给 core/ui/modal-shell：
    // 清拖拽残留 / 摘挂 hidden / 点遮罩 / 关闭收口全在外壳里，本模块只填内容。
    function ensureModelEditorShell() {
        if (modelEditorShell || !opt.modelEditor) return modelEditorShell;
        const card = opt.modelEditor as HTMLElement;
        modelEditorShell = createModal({
            id: 'ai-model-editor', mask: 'auto', keepContent: true,
            reuseEl: {
                card,
                maskEl: opt.modelEditorMask || undefined,
                head: (card.querySelector('.dialog-head') as HTMLElement | null) || undefined,
                title: opt.modelTitle || undefined,
                body: card.querySelector('.dialog-body') as HTMLElement,
                foot: (card.querySelector('.dialog-footer') as HTMLElement | null) || undefined,
            },
            onClose: () => { closeModelEditor(false); return true; },
        });
        return modelEditorShell;
    }
    function disposeEditorStack() {
        if (modelEditorShell) modelEditorShell.close();
    }
    const activeProfile = ctx.activeProfile;
    const defaultModelEntry = ctx.defaultModelEntry;
    const defaultProfile = ctx.defaultProfile;
    const dialogButton = ctx.dialogButton;
    const queryUsageForAccount = ctx.queryUsageForAccount;
    const switchProfile = ctx.switchProfile;
    const getConfig = ctx.getConfig;
    // 编辑器正在编辑的账号：以 modelEditorState（editingId / newId）为唯一来源，不看窗口当前账号
    // config.activeProfileId。打开「编辑已有账号」不再改窗口当前账号，别的窗口写盘 / 主窗口会话
    // 同步回写 activeProfileId 也不会把打开着的编辑器跳成别的账号（此前会回落到列表第一个账号）。
    function editorTarget(): AISettingsProfile | null {
        const state = modelEditorState;
        if (!state) return null;
        const id = state.isCreate ? state.newId : state.editingId;
        return ((getConfig().profiles || []) as any[]).find((item: any) => item && item.id === id) || null;
    }
    // 「更多」菜单里的测试连接：由设置页注入（复用 AITestConnection 通道）
    const testConnection = typeof extras.testConnection === 'function' ? extras.testConnection : null;
    // 组头菜单「拉取模型列表」：由设置页注入（分组级拉取，当前成员优先、失败试下一个）
    const fetchGroupModels = typeof extras.fetchGroupModels === 'function' ? extras.fetchGroupModels : null;

    // 生效清单的持有者：组内成员看分组元数据（models[] 在组上），散账号看自己。
    // 编辑器内部仍按 profile.models 编辑，打开时把分组清单镜像过来、保存时写回分组。
    function entriesHolderOf(profile?: any) {
        const gid = String((profile && profile.groupId) || '');
        const meta = gid ? groupMetaOf(gid) : null;
        return meta || profile;
    }

    function editorEntryOf(profile?: any) {
        if (!profile) return null;
        const holder = {models: effectiveModelsOf(getConfig(), profile)};
        if (modelEditorState && modelEditorState.entryId) {
            const found = (holder.models || []).find((item?: any) => item.id === modelEditorState.entryId);
            if (found) return found;
        }
        if (profile.id === getConfig().activeProfileId) return modelEntryOf(holder, getConfig().activeModelId);
        return modelEntryOf(holder, effectiveLastModelIdOf(getConfig(), profile));
    }

    function providerLabelFor(profile?: any) {
        return profile && profile.provider === 'anthropic' ? '/v1/messages'
            : (profile && profile.provider === 'responses' ? '/responses' : '/chat/completions');
    }

    // 手动排序：数组顺序即持久化顺序（saveAIConfig 存整个 profiles）。
    // 统一用「先移除再按 id 定位」的语义（与队列 / 新建菜单一致），避免从前往后移时的下标偏移。
    function reorderProfiles(draggedId?: any, targetId?: any, before?: any) {
        const profiles = getConfig().profiles;
        const from = profiles.findIndex((item?: any) => item.id === draggedId);
        if (from < 0 || draggedId === targetId) return false;
        const [moved] = profiles.splice(from, 1);
        const to = profiles.findIndex((item?: any) => item.id === targetId);
        if (to < 0) {
            profiles.splice(from, 0, moved);
            return false;
        }
        profiles.splice(before ? to : to + 1, 0, moved);
        return true;
    }

    // 组内成员（按 profiles 顺序）。
    function groupMemberList(groupId: any) {
        const gid = String(groupId || '');
        if (!gid) return [];
        return ((getConfig().profiles || []) as any[]).filter((p?: any) => p && String(p.groupId || '') === gid);
    }

    // 整组移动：把该组全部成员按原顺序搬到落点。落点归一到「组块边界」——
    // 落在某组节头或该组成员上时，取该组首成员之前 / 末成员之后，避免插进别的组成员中间。
    function moveGroupTo(draggedGid: any, targetId: any, before: boolean) {
        const profiles = getConfig().profiles;
        const gid = String(draggedGid || '');
        const members = groupMemberList(gid);
        if (!members.length) return false;
        let anchorId = String(targetId || '');
        const targetGid = anchorId.startsWith('group:') ? anchorId.slice(6) : '';
        if (targetGid) {
            const targetMembers = groupMemberList(targetGid);
            if (!targetMembers.length) return false;
            anchorId = before ? targetMembers[0].id : targetMembers[targetMembers.length - 1].id;
        } else {
            // 落在某个成员卡上：如果它属于别的组，同样归一到那个组的边界
            const targetProfile = ((profiles || []) as any[]).find((p?: any) => p && p.id === anchorId);
            const anchorGid = targetProfile ? String(targetProfile.groupId || '') : '';
            if (anchorGid && anchorGid !== gid) {
                const anchorMembers = groupMemberList(anchorGid);
                if (anchorMembers.length) {
                    anchorId = before ? anchorMembers[0].id : anchorMembers[anchorMembers.length - 1].id;
                }
            }
        }
        const memberIds = new Set(members.map((m?: any) => m.id));
        if (memberIds.has(anchorId)) return false; // 落点在自己组内
        const rest = profiles.filter((p?: any) => p && !memberIds.has(p.id));
        const at = rest.findIndex((p?: any) => p.id === anchorId);
        if (at < 0) return false;
        rest.splice(before ? at : at + 1, 0, ...members);
        // 原地替换，保持 profiles 数组引用不变（别处持有同一引用）
        profiles.splice(0, profiles.length, ...rest);
        return true;
    }

    function commitProfileOrder() {
        saveAIConfig();
        extras.refreshSettingsPane();
        ctx.ui.renderProfileSelect();
        renderModelList();
    }

    // 账号卡拖拽排序：内核起拖时快照卡片几何，手柄限定为左侧 grip；
    // 拖动中别处触发的重绘（表单变更 / 额度刷新）推迟到 dragend，避免卡片节点被换掉。
    let cardReorder: ReturnType<typeof createDragReorder> | null = null;
    let cardReorderRoot: HTMLElement | null = null;
    let cardRenderPending = false;
    // 组内排序内核：每个组块一个。组块内含组头 + 成员卡，外层内核若把整块当项，
    // 成员卡的矩形会被块矩形包含、落点永远先命中块——所以组内排序必须用块自己的内核。
    let groupReorders: Array<ReturnType<typeof createDragReorder>> = [];

    function disposeGroupReorders() {
        for (const handle of groupReorders) handle.destroy();
        groupReorders = [];
    }

    function isAnyCardDragging() {
        return !!((cardReorder && cardReorder.isDragging()) || groupReorders.some((handle) => handle.isDragging()));
    }

    function profileNameOf(id: string): string {
        const found = ((getConfig().profiles || []) as any[]).find((entry?: any) => entry && entry.id === id);
        return (found && found.name) || '';
    }

    function dragLabelOf(id: string): string {
        if (id.startsWith('group:')) {
            const meta = groupMetaOf(id.slice(6));
            return (meta && meta.name) || '分组';
        }
        return profileNameOf(id) || '账号';
    }

    function mountGroupReorder(block: HTMLElement) {
        groupReorders.push(createDragReorder({
            container: block,
            itemSelector: '.ai-model-card-member[data-profile-id]',
            handleSelector: '.ai-model-grip',
            axis: 'y',
            // 原样排序（让位模式，不留空占位框）；指针拖动时带随手移动的克隆
            keyboard: {labelOf: (id: string) => profileNameOf(id) || '账号'},
            pointer: true,
            pointerPreview: true,
            onDrop: (draggedId: string, targetId: string, before: boolean) => {
                // 只改数组；落盘与重绘留到 dragend（拖动中不能动 DOM）
                reorderProfiles(draggedId, targetId, before);
            },
            onDragEnd: (_id: string, dropped: boolean) => {
                if (dropped) commitProfileOrder();
                else if (cardRenderPending) {
                    cardRenderPending = false;
                    renderModelList();
                }
            },
        }));
    }

    function mountCardReorder() {
        if (!opt.modelList) return;
        // 容器被设置页整块重绘换掉时，旧内核绑在脱离节点上：按容器身份重挂一次
        if (cardReorder && cardReorderRoot === opt.modelList) return;
        if (cardReorder) {
            cardReorder.destroy();
            cardReorder = null;
        }
        cardReorderRoot = opt.modelList;
        // 拖拽项 = 散账号卡 + 整组块：分组与散账号在同一个顺序流里，拖组块 = 整组移动；
        // 组内成员排序由每块自己的内核负责（mountGroupReorder）。
        const dragIdOf = (nodeEl: HTMLElement) => nodeEl.dataset.groupId
            ? 'group:' + nodeEl.dataset.groupId
            : (nodeEl.dataset.profileId || '');
        const profileById = (id: string) => ((getConfig().profiles || []) as any[]).find((p?: any) => p && p.id === id);
        const groupOfDragId = (id: string) => (id.startsWith('group:') ? id.slice(6) : '');
        cardReorder = createDragReorder({
            container: opt.modelList,
            // 外层只排「散账号 + 整组块」：组内成员卡是块内子项，由每块自己的内核排（见 mountGroupReorder）。
            itemSelector: '.ai-model-card[data-profile-id]:not(.ai-model-card-member), .ai-model-group[data-group-id]',
            handleSelector: '.ai-model-grip, .ai-model-group-grip',
            // 成员卡上的拖动交给组内内核，外层不接管
            ignoreSelector: '.ai-model-card-member',
            axis: 'y',
            // 原样排序（让位模式，平移中间项腾出槽位、不留空占位框）；组块与散账号高度不一也精确
            keyboard: {labelOf: dragLabelOf},
            pointer: true,
            pointerPreview: true,
            idOf: dragIdOf,
            canDrop: (draggedId: string, targetId: string) => {
                const draggedGid = groupOfDragId(draggedId);
                if (draggedGid) {
                    // 整组不能落在自己或自己的成员身上
                    if (groupOfDragId(targetId) === draggedGid) return false;
                    const targetProfile = profileById(targetId);
                    return !(targetProfile && String(targetProfile.groupId || '') === draggedGid);
                }
                const dragged = profileById(draggedId);
                if (!dragged) return false;
                const draggedGroup = String(dragged.groupId || '');
                // 落到组节头：只有散账号可以（子账号待在组内）
                if (groupOfDragId(targetId)) return !draggedGroup;
                const target = profileById(targetId);
                if (!target) return false;
                const targetGroup = String(target.groupId || '');
                // 组内只跟同组成员排序；散账号之间自由排序
                return draggedGroup === targetGroup;
            },
            onDrop: (draggedId: string, targetId: string, before: boolean) => {
                // 只改数组；落盘与重绘留到 dragend（拖动中不能动 DOM）
                const draggedGid = groupOfDragId(draggedId);
                if (draggedGid) {
                    moveGroupTo(draggedGid, targetId, before);
                    return;
                }
                // 散账号落到组节头：换算成该组的首 / 末成员，保证落在组块边界上
                const targetGid = groupOfDragId(targetId);
                if (targetGid) {
                    const members = groupMemberList(targetGid);
                    if (!members.length) return;
                    const anchor = before ? members[0].id : members[members.length - 1].id;
                    reorderProfiles(draggedId, anchor, before);
                    return;
                }
                reorderProfiles(draggedId, targetId, before);
            },
            onDragEnd: (_id: string, dropped: boolean) => {
                if (dropped) commitProfileOrder();
                else if (cardRenderPending) {
                    cardRenderPending = false;
                    renderModelList();
                }
            },
        });
    }

    // 账号卡右侧图标按钮（编辑 / 用量查询 / 更多）：替代原来一整行文字按钮。
    // 更多菜单含复制 / 测试连接 / 删除，走全局弹层栈（popover），Esc 与外点由栈处理。
    let cardMenuHandle: any = null;
    let cardMenuEl: HTMLElement | null = null;
// ===== 卡片菜单 =====
    function iconAction(iconName?: any, tip?: any, onClick?: any) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ai-model-icon-btn';
        btn.dataset.tip = tip;
        btn.setAttribute('aria-label', tip);
        btn.innerHTML = iconSvg(iconName, 14);
        btn.addEventListener('click', (event?: any) => {
            event.stopPropagation();
            onClick(event);
        });
        return btn;
    }

    function closeCardMenu() {
        if (cardMenuHandle) {
            cardMenuHandle.dispose();
            cardMenuHandle = null;
        }
        // 菜单是挂在 body 上的浮层：handle.dispose() 只还原 z-index、出栈，不移除 DOM。
        // 不 remove 就会在关闭/切视图后残留（截图里叠了两份菜单），同 closeModelListPicker 口径。
        if (cardMenuEl) {
            cardMenuEl.remove();
            cardMenuEl = null;
        }
    }

    function openCardMenu(profile?: any, anchor?: any, event?: any) {
        closeCardMenu();
        const anchorEl = (event && event.currentTarget) || anchor;
        const menu = document.createElement('div');
        menu.className = 'ai-model-card-menu';
        const inGroup = !!profile.groupId && groupMetaOf(profile.groupId);
        const items = [
            {label: '复制', icon: 'copy', run: () => duplicateModel(profile.id)},
            {label: '测试连接', icon: 'zap', run: () => {
                if (typeof testConnection === 'function') testConnection(profile);
            }},
            // 账号分组（rotation 方案）：散账号可建组（此账号为模板）；成员可同步设置 / 移出
            ...(inGroup ? [
                {label: '同步设置到组成员', icon: 'layers', run: () => syncGroupFrom(profile)},
                {label: '移出分组', icon: 'close', run: () => removeFromGroup(profile)},
            ] : [
                {label: '用此账号新建分组', icon: 'layers', run: () => openGroupDialog({template: profile})},
            ]),
            {label: '删除', icon: 'trash', danger: true, run: () => deleteModel(profile.id)},
        ];
        for (const item of items) {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'ai-model-card-menu-item' + (item.danger ? ' danger' : '');
            row.innerHTML = iconSvg(item.icon, 14);
            const text = document.createElement('span');
            text.textContent = item.label;
            row.appendChild(text);
            row.addEventListener('click', () => {
                closeCardMenu();
                item.run();
            });
            menu.appendChild(row);
        }
        document.body.appendChild(menu);
        cardMenuEl = menu;
        placePopover(menu, anchorEl, {align: 'right', gap: 4, margin: 8});
        cardMenuHandle = overlayStack.open({
            id: 'ai-model-card-menu', kind: 'popover', el: menu,
            closeOnOutsideClick: true, anchors: [anchorEl],
            onClose: () => { closeCardMenu(); return true; },
        });
    }

// ===== 模型列表渲染 =====
    // 余额行内容：失败态红字带原因（详情在弹层里），无缓存显示「待查询」。
    // 缓存来自 ai-usage-quota 的快照层；单独抽出是为了查询完成后原地重画同一颗按钮节点
    // （弹层锚点就是它，换节点会让锚点失效、外点判定错乱）。
    // 显示规范 v1（docs/finished-plans/ai-quota-display.md §11）：全窗口百分比 + ⏱倒计时，
    // 币种只留符号；只有数值上色，标签/前缀/倒计时灰。明细仍点弹层看。
    function paintUsageLine(line: HTMLButtonElement, profile?: any) {
        const snapshot = usageQuota ? usageQuota().peek(profile.id) : null;
        line.replaceChildren();
        const icon = document.createElement('span');
        icon.className = 'ai-usage-line-icon';
        icon.innerHTML = iconSvg('refresh', 12);
        const text = document.createElement('span');
        text.className = 'ai-usage-line-text';
        const compact = usageCompactLine(snapshot);
        if (compact) {
            if (compact.prefix) text.appendChild(document.createTextNode(compact.prefix));
            compact.parts.forEach((part?: any, index?: any) => {
                if (index) text.appendChild(document.createTextNode(' · '));
                if (part.label) text.appendChild(document.createTextNode(part.label + ': '));
                const value = document.createElement('b');
                value.className = 'ai-usage-value' + (part.tone ? ' tone-' + part.tone : '');
                value.textContent = part.value;
                text.appendChild(value);
                if (part.countdown) {
                    const clock = document.createElement('span');
                    clock.className = 'ai-usage-clock';
                    clock.innerHTML = iconSvg('clock', 12);
                    const countdown = document.createElement('span');
                    countdown.className = 'ai-usage-countdown';
                    countdown.textContent = part.countdown;
                    text.append(clock, countdown);
                }
            });
        } else {
            text.textContent = '待查询';
        }
        line.classList.remove('pending', 'error');
        if (!snapshot) line.classList.add('pending');
        else if (snapshot.state === 'error') line.classList.add('error');
        line.append(icon, text);
    }

    // 余额行：只在 usage.enabled 时渲染。点击 = 重新查询 + 明细弹层（ctx.queryUsageForAccount）。
    function buildUsageLine(profile?: any) {
        const usage = profile.usage;
        if (!usage || usage.enabled !== true || !usageQuota) return null;
        const line = document.createElement('button');
        line.type = 'button';
        line.className = 'ai-usage-line';
        paintUsageLine(line, profile);
        // 不再挂 hover tooltip：点击直接出美化后的用量弹层（含全量窗口 + 倒计时 + 重新查询）。
        line.addEventListener('click', (event?: any) => queryUsageForAccount(profile, event));
        return line;
    }

    // 查询完成后原地重画该账号的余额行：复用已存在的按钮节点（不重建列表 / 不换节点），
    // 否则弹层锚点被销毁、拖拽中的卡片被打断。按 data-profile-id 找卡，组内成员同样带该属性。
    function refreshUsageLine(profile: any) {
        if (!opt.modelList || !profile) return;
        const cards = (opt.modelList as HTMLElement).querySelectorAll('.ai-model-card[data-profile-id]');
        for (const card of Array.from(cards)) {
            if ((card as HTMLElement).dataset.profileId !== String(profile.id)) continue;
            const line = card.querySelector('.ai-usage-line') as HTMLButtonElement | null;
            if (line) paintUsageLine(line, profile);
            return;
        }
    }

    function renderModelList() {
        mountCardReorder();
        // 拖动中（外层整块 / 组内成员）别处触发的重绘（表单变更 / 额度刷新）推迟到 dragend：
        // 重建卡片会让拖动源节点销毁、dragend 丢失，拖拽卡在半路。
        if (isAnyCardDragging()) {
            cardRenderPending = true;
            return;
        }
        // 重建前销毁组内内核：旧组块随 innerHTML 一起消失，不销毁会留下 document 监听
        disposeGroupReorders();
        if (!opt.modelList) return;
        opt.modelList.innerHTML = '';
        // 无账号也无分组才显示空态：有分组时即使暂时没有账号，分组栏（含「添加账号」入口）也要渲染
        if (!getConfig().profiles.length && !(getConfig().profileGroups || []).length) {
            const empty = document.createElement('div');
            empty.className = 'ai-model-empty';
            empty.textContent = '还没有模型账号';
            opt.modelList.appendChild(empty);
            return;
        }
        const profiles = getConfig().profiles;
        // 顺序真源 = profiles 数组：分组作为「一个大块」锚在该组第一个成员的位置，
        // 于是分组与散账号在同一个可排序流里（拖组 = 整组移动，见 mountCardReorder）。
        const groupMetas = ((getConfig().profileGroups || []) as any[]).filter((g: any) => g && g.id);
        const renderedGroups = new Set<string>();
        for (const profile of profiles as any[]) {
            if (!profile) continue;
            const gid = String(profile.groupId || '');
            const meta = gid ? groupMetas.find((g: any) => g.id === gid) : null;
            if (meta) {
                if (renderedGroups.has(gid)) continue; // 组内其余成员随组块一起渲染过了
                renderedGroups.add(gid);
                const members = profiles.filter((p?: any) => p && String(p.groupId || '') === gid);
                opt.modelList.appendChild(buildGroupBlock(meta, members));
                continue;
            }
            opt.modelList.appendChild(renderProfileCard(profile, null));
        }
        // 空组（还没有成员）排在有账号的项之后：组块仍要显示，`+` 是加入成员的入口
        for (const meta of groupMetas) {
            if (renderedGroups.has(meta.id)) continue;
            opt.modelList.appendChild(buildGroupBlock(meta, []));
        }
        // 自动刷新：开启查询的账号按 autoIntervalMin 节流补查（0 = 只手动），
        // 批次完成后重画列表；白名单外的「官方」模板不打扰
        if (usageQuota) {
            const enabled = getConfig().profiles.filter((p?: any) => p.usage && p.usage.enabled === true);
            if (enabled.length) usageQuota().sweep(enabled, () => {
                renderModelList();
                // 自动补查完成：刷新 composer 状态栏额度胶囊（当前会话若绑定了被刷新的账号）
                if (typeof extras.onUsageQuotaUpdated === 'function') extras.onUsageQuotaUpdated();
            });
        }
    }

    function setActiveModel(id?: any) {
        // 兼容旧入口：设为当前 = 切换账号（保留账号记住的模型条目）
        switchProfile(id);
    }

    // ===== 账号分组（rotation 方案 §3.1 / §3.7） =====
    // 成员是 profiles[] 的完整元素 + groupId；组注册表在 config.profileGroups（[{id, name}]）。
    // 解散/移出只解除分组关系——会话里残留的 accountGroupId 在解析侧按「不跟随」兜底，无需遍历清理。

    function groupMetaOf(groupId?: any) {
        const gid = String(groupId || '');
        if (!gid) return null;
        return ((getConfig().profileGroups || []) as any[]).find((g: any) => g && g.id === gid) || null;
    }

    // 外部选中的组必须落在组内当前成员上：删成员 / 移出组 / 解散后立即对齐，
    // 不等下一次读盘归一化（否则设置页会同时出现「组头选中」与「别的成员仍当前」）。
    function syncGroupSelection() {
        alignActiveGroupSelection(getConfig());
    }

    // 一张账号卡（组内成员与散账号共用；groupMeta 仅用于决定缩进）
    function renderProfileCard(profile?: any, groupMeta?: any) {
        // 模型归分组：组内成员的生效条目看分组清单（成员侧 models[] 已清空）
        const effective = {models: effectiveModelsOf(getConfig(), profile)};
        const entry = modelEntryOf(effective,
            profile.id === getConfig().activeProfileId ? getConfig().activeModelId : effectiveLastModelIdOf(getConfig(), profile));
        const isActive = profile.id === getConfig().activeProfileId;
        // 组内「当前选中」是组自己的内部态（currentMemberId），与窗口默认选中哪个组解耦：
        // 窗口默认可能选的是别的组 / 散账号，本组内部该高亮哪个成员只看 currentMemberId。
        const memberActive = groupMeta ? profile.id === groupCurrentMemberId(getConfig(), groupMeta.id) : isActive;
        const card = document.createElement('div');
        card.className = 'ai-model-card' + (isActive ? ' active' : '') +
            (groupMeta ? ' ai-model-card-member' : '');
        card.dataset.profileId = profile.id;
        const head = document.createElement('div');
        head.className = 'ai-model-card-head';
        const grip = document.createElement('span');
        grip.className = 'ai-model-grip';
        grip.innerHTML = iconSvg('grip', 14);
        head.appendChild(grip);
        const iconSlot = document.createElement('span');
        iconSlot.className = 'ai-picon-slot';
        iconSlot.innerHTML = providerIconTileHtml(profile, 20);
        head.appendChild(iconSlot);
        // 选中圆环只在组内出：组内成员点选切换「组内当前成员」（当前账号用「当前」徽标表示）；
        // 散账号没有组，选中态就是「当前」徽标 + 卡片高亮，不另加圆环
        if (groupMeta) {
            const ring = document.createElement('span');
            ring.className = 'ai-model-ring' + (memberActive ? ' on' : '');
            ring.setAttribute('role', 'radio');
            ring.setAttribute('aria-checked', memberActive ? 'true' : 'false');
            ring.setAttribute('aria-label', memberActive ? '组内当前成员' : '设为组内当前成员');
            head.appendChild(ring);
        }
        const name = document.createElement('span');
        name.className = 'ai-model-name';
        name.textContent = profile.name || '未命名账号';
        const provider = document.createElement('span');
        provider.className = 'ai-model-provider';
        provider.textContent = providerLabelFor(profile);
        head.append(name, provider);
        if (isActive) {
            const badge = document.createElement('span');
            badge.className = 'ai-model-badge';
            badge.textContent = '当前';
            head.appendChild(badge);
        }
        const meta = document.createElement('div');
        meta.className = 'ai-model-meta';
        meta.textContent = [
            effective.models.length + ' 个模型' + (entry && entry.model ? ' · ' + entry.model : ' · 未填写模型 ID'),
            profile.baseURL || '未填写 Base URL',
            profile.apiKey ? 'Key 已配置' : 'Key 未配置',
        ].join(' · ');
        // 成员备注（方案 B）：有备注才显示一行，避免空备注占位
        if (profile.note) {
            const noteLine = document.createElement('div');
            noteLine.className = 'ai-model-note';
            noteLine.textContent = profile.note;
            meta.appendChild(noteLine);
        }
        // 操作收进卡片右侧 3 个图标：编辑 / 用量查询 / 更多（复制 / 测试连接 / 分组 / 删除）。
        const actions = document.createElement('div');
        actions.className = 'ai-model-actions';
        actions.appendChild(iconAction('rename', '编辑账号', () => openModelEditor(profile.id)));
        actions.appendChild(iconAction('chart', '用量查询', (event?: any) => {
            if (openUsageConfigDialog) openUsageConfigDialog(profile.id);
            else queryUsageForAccount(profile, event);
        }));
        actions.appendChild(iconAction('more', '更多操作', (event?: any) => openCardMenu(profile, event.currentTarget, event)));
        // 卡片分左右两栏：左边内容（head + meta + 余额行），右边图标列整体垂直居中。
        const body = document.createElement('div');
        body.className = 'ai-model-card-body';
        body.appendChild(head);
        body.appendChild(meta);
        const usageLine = buildUsageLine(profile);
        if (usageLine) body.appendChild(usageLine);
        card.append(body, actions);
        // 整卡点选 = 设为当前账号；操作图标 / 余额行 / 拖拽手柄各自有语义，不触发选中
        card.addEventListener('click', (event?: any) => {
            const target = event && event.target;
            if (target && typeof target.closest === 'function' &&
                target.closest('.ai-model-actions, .ai-usage-line, .ai-model-grip')) return;
            if (isActive) return;
            switchProfile(profile.id);
            // 立即重画：switchProfile 本身不刷设置页列表（它面向面板侧），
            // 不补这一句圆环/「当前」徽标要等下次整页刷新才更新
            renderModelList();
        });
        return card;
    }

    // 组折叠态：纯界面偏好（按组 id 记），跨窗口不强制同步，走 kv-store 统一读写
    const GROUP_COLLAPSED_KEY = 'ai-model-group-collapsed';
    function collapsedMap(): Record<string, boolean> {
        const raw = kvGetJson(GROUP_COLLAPSED_KEY, {});
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    }
    function isGroupCollapsed(groupId: any): boolean {
        const gid = String(groupId || '');
        return !!gid && collapsedMap()[gid] === true;
    }
    function setGroupCollapsed(groupId: any, collapsed: boolean) {
        const gid = String(groupId || '');
        if (!gid) return;
        const map = collapsedMap();
        if (collapsed) map[gid] = true;
        else delete map[gid];
        kvSetJson(GROUP_COLLAPSED_KEY, map);
    }

    // 整组一个大块：外层细边框容器，内含组头 + 成员卡（折叠时只留组头 + 当前成员摘要）。
    // data-group-id 落在外层：拖动排序的项就是整块，让位按块高算。
    function buildGroupBlock(groupMeta: any, members: any[]) {
        const collapsed = isGroupCollapsed(groupMeta.id);
        const block = document.createElement('div');
        block.className = 'ai-model-group' + (collapsed ? ' collapsed' : '');
        block.dataset.groupId = groupMeta.id;
        block.appendChild(buildGroupHeader(groupMeta, members, collapsed));
        if (collapsed) {
            // 折叠态：组头下仍显示「当前成员」的完整摘要（模型 / URL / Key / 用量），
            // 与展开时的成员卡同款——折叠只是收起其余成员，不是把信息全藏掉
            const active = groupActiveMember(groupMeta.id, members);
            if (active) block.appendChild(renderProfileCard(active, groupMeta));
            return block;
        }
        if (!members.length) {
            const empty = document.createElement('div');
            empty.className = 'ai-model-group-empty';
            empty.textContent = '还没有成员，点上方 ＋ 加入';
            block.appendChild(empty);
            return block;
        }
        for (const member of members) block.appendChild(renderProfileCard(member, groupMeta));
        // 组内成员排序：块自己的内核（外层内核遇到成员卡会因为 ignoreSelector 让开）
        mountGroupReorder(block);
        return block;
    }

    // 折叠态展示的组内当前成员：组内部选中态（currentMemberId），失效 / 空组退回第一个
    function groupActiveMember(groupId: any, members: any[]) {
        if (!members.length) return null;
        return groupCurrentMember(getConfig(), groupId) || members[0];
    }

    // 组头（组块内的标题行）：[⠿] [◈] 组名 N 个账号 … [+] [✎] [⋯] [⌄]
    function buildGroupHeader(groupMeta: any, members: any[], collapsed: boolean) {
        const head = document.createElement('div');
        head.className = 'ai-model-group-head';
        head.setAttribute('role', 'button');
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
        name.textContent = groupMeta.name || '账号分组';
        const count = document.createElement('span');
        count.className = 'ai-model-group-count';
        count.textContent = members.length + ' 个账号' + (groupMeta.rotation === false ? '' : ' · 自动轮换');
        const actions = document.createElement('div');
        actions.className = 'ai-model-group-actions';
        actions.append(
            iconAction('plus', '添加账号', () => addAccountToGroup(groupMeta)),
            iconAction('rename', '编辑分组', () => openGroupDialog({group: groupMeta})),
            iconAction('more', '更多操作', (event?: any) => openGroupMenu(groupMeta, event.currentTarget, event)),
        );
        // 折叠箭头只作状态指示，放最右；点整条组头即可折叠/展开
        const collapseIco = document.createElement('span');
        collapseIco.className = 'ai-model-group-collapse';
        collapseIco.innerHTML = iconSvg(collapsed ? 'chevron-up' : 'chevron-down', 12);
        head.append(grip, icon, name, count, actions, collapseIco);
        head.addEventListener('click', (event?: any) => {
            const target = event && event.target;
            // 手柄负责拖拽、按钮各自有动作，都不能触发折叠
            if (target && typeof target.closest === 'function' &&
                target.closest('.ai-model-group-actions, .ai-model-group-grip')) return;
            setGroupCollapsed(groupMeta.id, !collapsed);
            renderModelList();
        });
        return head;
    }

    // 组节头「⋯」菜单：复制分组 / 解散分组（走全局弹层栈，Esc 与外点由栈处理）
    let groupMenuHandle: any = null;
    let groupMenuEl: HTMLElement | null = null;
    function closeGroupMenu() {
        if (groupMenuHandle) {
            groupMenuHandle.dispose();
            groupMenuHandle = null;
        }
        if (groupMenuEl) {
            groupMenuEl.remove();
            groupMenuEl = null;
        }
    }
    function openGroupMenu(groupMeta: any, anchor?: any, event?: any) {
        closeGroupMenu();
        const anchorEl = (event && event.currentTarget) || anchor;
        const menu = document.createElement('div');
        menu.className = 'ai-model-card-menu';
        const items = [
            ...(fetchGroupModels ? [{label: '拉取模型列表', icon: 'refresh', run: () => fetchGroupModels(groupMeta)}] : []),
            {label: '复制分组', icon: 'copy', run: () => duplicateGroup(groupMeta)},
            {label: '解散分组', icon: 'trash', danger: true, run: () => dissolveGroup(groupMeta)},
        ];
        for (const item of items) {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'ai-model-card-menu-item' + (item.danger ? ' danger' : '');
            row.innerHTML = iconSvg(item.icon, 14);
            const text = document.createElement('span');
            text.textContent = item.label;
            row.appendChild(text);
            row.addEventListener('click', () => {
                closeGroupMenu();
                item.run();
            });
            menu.appendChild(row);
        }
        document.body.appendChild(menu);
        groupMenuEl = menu;
        placePopover(menu, anchorEl, {align: 'right', gap: 4, margin: 8});
        groupMenuHandle = overlayStack.open({
            id: 'ai-model-group-menu', kind: 'popover', el: menu,
            closeOnOutsideClick: true, anchors: [anchorEl],
            onClose: () => { closeGroupMenu(); return true; },
        });
    }

    // 往组里加子账号：优先复制组内第一个成员的连接与模型设置（轮换池同连接、仅密钥不同），
    // 空组则用默认账号；副本密钥留空，随即打开账号编辑器让用户填写。取消编辑器则撤回该副本。
    function addAccountToGroup(groupMeta: any) {
        if (!groupMeta) return;
        openModelEditor(null, {groupId: groupMeta.id});
    }

    // 分组弹窗：新建与编辑复用同一个（options.group = 编辑；options.template = 从账号卡带名字过来）。
    // 无遮罩动态对话框，外壳交给 core/ui/modal-shell（与批量转换 / 文件哈希同款）。
    let groupDialogShell: any = null;
    function closeGroupDialog() {
        if (groupDialogShell) {
            groupDialogShell.close();
            groupDialogShell = null;
        }
    }
    function groupDialogNode(tag: string, className?: string, text?: string) {
        return domEl(tag, className, text);
    }
    function openGroupDialog(options?: {group?: any; template?: any}) {
        if (extras && typeof extras.openUnifiedGroup === 'function') {
            extras.openUnifiedGroup(options || {});
            return;
        }
        const editing = options && options.group;
        const template = options && options.template;
        closeGroupDialog();
        const shell = createModal({
            id: 'ai-group-dialog',
            mask: 'none',
            cardClass: ['ai-group-dialog'],
            onClose: () => { groupDialogShell = null; return true; },
        });
        groupDialogShell = shell;
        shell.open({title: editing ? '编辑账号分组' : '新建账号分组', icon: 'layers', body: []});
        const body = shell.el.body;
        const nameRow = groupDialogNode('label', 'ai-group-dialog-row');
        nameRow.appendChild(groupDialogNode('span', undefined, '分组名'));
        const nameInput = createInput({placeholder: '如：DeepSeek 池'}).control;
        nameInput.value = editing
            ? String(editing.name || '')
            : (template && template.name ? template.name + ' 分组' : '');
        nameRow.appendChild(nameInput);
        body.appendChild(nameRow);
        // 自动轮换：开 = 组内 401/429 时自动换成员；关 = 纯分类组，成员由用户手动选
        const rotationRow = groupDialogNode('div', 'ai-group-dialog-rotate');
        rotationRow.appendChild(groupDialogNode('span', 'ai-group-dialog-rotate-label', '自动轮换'));
        const rotationCtl = createSwitch({checked: editing ? editing.rotation !== false : true});
        rotationRow.appendChild(rotationCtl.element);
        body.appendChild(rotationRow);

        // 模型区（仅编辑已有分组）：模型清单归分组，在这里维护（子账号编辑窗口不再显示模型板块）。
        // 拉取默认用分组当前选中成员（失败试下一个可用成员），结果只增不删地写进分组清单。
        if (editing) {
            const modelsBox = groupDialogNode('div', 'ai-group-dialog-models');
            const head = groupDialogNode('div', 'ai-group-dialog-models-head');
            head.appendChild(groupDialogNode('span', undefined, '模型'));
            const fetchBtn = dialogButton('拉取模型列表', 'dlg-btn ai-group-dialog-fetch', async () => {
                if (typeof fetchGroupModels !== 'function') return;
                // 与账号编辑器「获取列表」同一条多选层：拉回来的模型先勾选、再落盘，
                // 已有的默认勾选只作回显（只增不删）。锚点用本按钮——设置页那个锚点在弹窗下面。
                await fetchGroupModels(editing, {
                    intoGroup: true,
                    anchor: fetchBtn,
                    onAdded: (count: number) => {
                        renderGroupModels();
                        flash('已添加 ' + count + ' 个模型');
                    },
                });
            });
            head.appendChild(fetchBtn);
            modelsBox.appendChild(head);
            const listEl = groupDialogNode('div', 'ai-group-dialog-entry-list');
            const fieldsEl = groupDialogNode('div', 'ai-group-dialog-model-fields');
            modelsBox.append(listEl, fieldsEl);
            body.appendChild(modelsBox);

            let selectedId = String(editing.lastModelId || (editing.models && editing.models[0] && editing.models[0].id) || '');
            const persistGroupModels = () => { saveAIConfig(); renderModelList(); };
            function renderGroupModels() {
                const models = Array.isArray(editing.models) ? editing.models : [];
                listEl.innerHTML = '';
                if (!models.length) {
                    listEl.appendChild(groupDialogNode('span', 'ai-group-dialog-entry-empty', '还没有模型，点「拉取模型列表」或新增'));
                }
                for (const entry of models) {
                    const chip = groupDialogNode('button', 'ai-group-dialog-entry' + (entry.id === selectedId ? ' active' : ''), entry.model || '（未填写）');
                    (chip as HTMLButtonElement).type = 'button';
                    chip.addEventListener('click', () => { selectedId = entry.id; renderGroupModels(); });
                    listEl.appendChild(chip);
                }
                const addBtn = dialogButton('新增模型', 'dlg-btn', () => {
                    const entry = normalizeModelEntry({model: '', autoFilled: true}, () => aiNowId('model-'));
                    (editing.models = editing.models || []).push(entry);
                    selectedId = entry.id;
                    persistGroupModels();
                    renderGroupModels();
                });
                listEl.appendChild(addBtn);
                fieldsEl.innerHTML = '';
                const current = models.find((e: any) => e.id === selectedId) || models[0] || null;
                if (!current) return;
                selectedId = current.id;
                const fieldRow = (label: string, inputEl: HTMLElement) => {
                    const row = groupDialogNode('div', 'ai-group-dialog-row');
                    row.appendChild(groupDialogNode('span', undefined, label));
                    row.appendChild(inputEl);
                    return row;
                };
                const modelInput = createInput({placeholder: '模型 ID'}).control;
                modelInput.value = current.model || '';
                modelInput.addEventListener('input', () => {
                    current.model = String(modelInput.value || '').trim();
                    persistGroupModels();
                    renderGroupModels();
                });
                fieldsEl.appendChild(fieldRow('模型 ID', modelInput));
                const ctxInput = createInput({placeholder: '如 256K'}).control;
                ctxInput.value = formatTokenAmount(current.contextWindow || 128000);
                ctxInput.addEventListener('change', () => {
                    current.contextWindow = windowValue(ctxInput.value, 2048, 8388608, current.contextWindow);
                    current.autoFilled = false;
                    ctxInput.value = formatTokenAmount(current.contextWindow);
                    persistGroupModels();
                });
                fieldsEl.appendChild(fieldRow('上下文窗口', ctxInput));
                const outInput = createInput({placeholder: '如 8K'}).control;
                outInput.value = formatTokenAmount(current.outputWindow || 65536);
                outInput.addEventListener('change', () => {
                    current.outputWindow = windowValue(outInput.value, 1, 2097152, current.outputWindow);
                    current.autoFilled = false;
                    outInput.value = formatTokenAmount(current.outputWindow);
                    persistGroupModels();
                });
                fieldsEl.appendChild(fieldRow('最大输出', outInput));
                const rpmInput = createInput({placeholder: '不限'}).control;
                rpmInput.value = current.rpm > 0 ? String(current.rpm) : '';
                rpmInput.addEventListener('change', () => {
                    const raw = Number(String(rpmInput.value || '').trim());
                    current.rpm = Number.isFinite(raw) && raw > 0 ? Math.min(6000, Math.round(raw)) : 0;
                    current.autoFilled = false;
                    rpmInput.value = current.rpm > 0 ? String(current.rpm) : '';
                    persistGroupModels();
                });
                fieldsEl.appendChild(fieldRow('频率上限', rpmInput));
                const noteInput = createInput({placeholder: '仅自己可见，会显示在模型选择器里'}).control;
                noteInput.value = current.note || '';
                noteInput.addEventListener('input', () => {
                    current.note = String(noteInput.value || '').trim();
                    persistGroupModels();
                });
                fieldsEl.appendChild(fieldRow('备注', noteInput));
                if (models.length > 1) {
                    const delRow = groupDialogNode('div', 'ai-group-dialog-row');
                    delRow.appendChild(groupDialogNode('span', undefined, ''));
                    delRow.appendChild(dialogButton('删除当前模型', 'dlg-btn', () => {
                        editing.models = models.filter((e: any) => e.id !== current.id);
                        selectedId = editing.models[0] ? editing.models[0].id : '';
                        if (editing.lastModelId === current.id) editing.lastModelId = selectedId;
                        persistGroupModels();
                        renderGroupModels();
                    }));
                    fieldsEl.appendChild(delRow);
                }
            }
            renderGroupModels();
        }

        const foot = document.createElement('div');
        foot.className = 'dialog-footer ai-group-dialog-foot';
        foot.appendChild(dialogButton('取消', 'dlg-btn', () => closeGroupDialog()));
        foot.appendChild(dialogButton(editing ? '保存' : '创建分组', 'dlg-btn primary', () => {
            const name = String(nameInput.value || '').trim() || '账号分组';
            const rotation = !!rotationCtl.control.checked;
            closeGroupDialog();
            if (editing) updateGroup(editing, name, rotation);
            else createGroup(name, rotation, template);
        }));
        shell.el.card.appendChild(foot);
        // 不自动聚焦输入框：打开即抢焦点会让输入框常亮、整窗像「没点过」，
        // 用户要改名字时自己点一下就行（所以不传 initialFocus）
    }

    // 建空组；template（从账号卡进来）顺手把该账号移入新组。
    // 组内没选中的时候默认选第一条：带模板时模板就是第一个成员，直接设为当前成员；
    // 空组没有成员可选，保持空串（加进第一个成员时由编辑器/选择动作落位）。
    // 模型归分组：模板的清单提升为分组清单，模板成员侧清空。
    function createGroup(name: string, rotation: boolean, template?: any) {
        const cfg = getConfig();
        if (!Array.isArray(cfg.profileGroups)) cfg.profileGroups = [];
        const gid = aiNowId('agroup-');
        const meta: any = {id: gid, name, rotation, currentMemberId: '', models: [], lastModelId: ''};
        cfg.profileGroups.push(meta);
        if (template && template.id) {
            meta.models = Array.isArray(template.models) ? template.models : [];
            meta.lastModelId = String(template.lastModelId || '');
            template.groupId = gid;
            template.models = [];
            template.lastModelId = '';
            meta.currentMemberId = template.id;
        }
        saveAIConfig();
        renderModelList();
        refreshMainView();
        flash(template
            ? '已创建分组「' + name + '」，把「' + (template.name || '账号') + '」移入；点节点头 ＋ 加更多'
            : '已创建分组「' + name + '」，点节点头 ＋ 加入子账号');
    }

    function updateGroup(groupMeta: any, name: string, rotation: boolean) {
        if (!groupMeta) return;
        groupMeta.name = name;
        groupMeta.rotation = rotation;
        saveAIConfig();
        renderModelList();
        refreshMainView();
        flash('已更新分组「' + name + '」' + (rotation ? '（自动轮换）' : '（不自动轮换）'));
    }

    // 复制分组：组元数据 + 全部成员（连接与模型照抄，密钥与用量配置清空——不共享同一把 key / OAuth 登录态）。
    // 模型归分组：新组的清单深拷贝原组清单，成员副本的 models[] 保持清空。
    function duplicateGroup(groupMeta: any) {
        if (!groupMeta) return;
        const cfg = getConfig();
        const members = groupMemberList(groupMeta.id);
        const gid = aiNowId('agroup-');
        const name = (groupMeta.name || '账号分组') + ' 副本';
        const meta: any = {id: gid, name, rotation: groupMeta.rotation !== false, currentMemberId: '',
            models: JSON.parse(JSON.stringify(groupMeta.models || [])), lastModelId: String(groupMeta.lastModelId || '')};
        cfg.profileGroups.push(meta);
        const copies: any[] = [];
        for (const member of members) {
            const clone = cloneProfileForGroup(member, gid);
            if (!clone) continue;
            clone.name = (member.name || '未命名账号') + ' 副本';
            clone.apiKey = '';
            clone.models = [];
            clone.lastModelId = '';
            // 用量配置整体重置：OAuth 登录态 / 查询密钥都按 provider 存在后端，继承即共享
            clone.usage = normalizeUsageConfig(null);
            copies.push(clone);
        }
        // 组内没选中的时候默认选第一条：复制组默认选复制后的第一个成员
        if (copies.length) meta.currentMemberId = copies[0].id;
        // 复制出的成员紧跟原组，保持组块连续
        const profiles = cfg.profiles;
        const ids = new Set(members.map((m?: any) => m.id));
        let lastAt = -1;
        profiles.forEach((p?: any, index?: any) => { if (p && ids.has(p.id)) lastAt = index; });
        profiles.splice(lastAt >= 0 ? lastAt + 1 : profiles.length, 0, ...copies);
        saveAIConfig();
        renderModelList();
        refreshMainView();
        flash('已复制分组「' + groupMeta.name + '」为「' + name + '」：' + copies.length + ' 个成员，密钥与用量配置待填');
    }

    function removeFromGroup(profile: any) {
        const groupMeta = groupMetaOf(profile && profile.groupId);
        if (!profile || !groupMeta) return;
        profile.groupId = '';
        // 移出后变回散账号：把分组清单深拷贝给它（它离开组后要能独立用模型）
        profile.models = JSON.parse(JSON.stringify(groupMeta.models || []));
        profile.lastModelId = String(groupMeta.lastModelId || '');
        syncGroupSelection();
        saveAIConfig();
        renderModelList();
        refreshMainView();
        flash('已把「' + (profile.name || '账号') + '」移出「' + (groupMeta.name || '分组') + '」');
    }

    function dissolveGroup(groupMeta: any) {
        if (!groupMeta) return;
        const label = groupMeta.name || '分组';
        askConfirm('解散分组「' + label + '」？成员账号与历史会话都会保留，仅解除分组关系（成员变回独立账号）。',
            () => {
                const cfg = getConfig();
                cfg.profileGroups = ((cfg.profileGroups || []) as any[]).filter((g: any) => g && g.id !== groupMeta.id);
                (cfg.profiles || []).forEach((p: any) => {
                    if (p && p.groupId === groupMeta.id) {
                        p.groupId = '';
                        // 解散后变回散账号：把分组清单深拷贝给每个成员（各自独立可用）
                        p.models = JSON.parse(JSON.stringify(groupMeta.models || []));
                        p.lastModelId = String(groupMeta.lastModelId || '');
                    }
                });
                // 外部选中指向的组被解散：清掉窗口默认的组选中（成员变回散账号）
                if (cfg.activeGroupId === groupMeta.id) cfg.activeGroupId = '';
                saveAIConfig();
                renderModelList();
                refreshMainView();
                flash('已解散分组「' + label + '」');
            }, '解散');
    }

    // 同步设置（§3.7 显式动作，以此账号为源）：白名单只含连接域字段；
    // 模型清单归分组（不再逐成员同步），成员的 apiKey / name / usage / proxy / extraHeaders / groupId 永不被覆盖。
    const GROUP_SYNC_FIELDS = ['provider', 'baseURL', 'temperature',
        'model', 'maxTokens', 'thinking', 'thinkingBudget', 'reasoningEffort', 'contextWindow'];
    function syncGroupFrom(source: any) {
        const groupMeta = groupMetaOf(source && source.groupId);
        if (!source || !groupMeta) return;
        const targets = ((getConfig().profiles || []) as any[]).filter((p: any) => p && p.groupId === groupMeta.id && p.id !== source.id);
        if (!targets.length) {
            flash('组内没有其他成员可同步');
            return;
        }
        askConfirm('把「' + (source.name || '账号') + '」的连接与模型设置同步到其余 ' + targets.length +
            ' 个成员？各成员的密钥、名称、用量配置不会被覆盖。',
            () => {
                for (const target of targets) {
                    for (const key of GROUP_SYNC_FIELDS) {
                        target[key] = typeof source[key] === 'object' && source[key] !== null
                            ? JSON.parse(JSON.stringify(source[key])) : source[key];
                    }
                }
                saveAIConfig();
                renderModelList();
                flash('已同步到 ' + targets.length + ' 个成员（密钥与用量配置保持不变）');
            }, '同步');
    }

// ===== 模型编辑器 =====
    function byEditorId<T extends HTMLElement = HTMLElement>(id: string): T | null {
        return document.getElementById(id) as T | null;
    }

    function toggleEditorShown(node: HTMLElement | null, shown: boolean) {
        if (!node) return;
        node.hidden = !shown;
        node.classList.toggle('hidden', !shown);
    }

    function deepCloneValue<T>(value: T): T {
        return JSON.parse(JSON.stringify(value));
    }

    let editorViewTab: 'account' | 'models' = 'models';
    let supplierQuery = '';
    let modelQuery = '';
    let editorChromeBound = false;
    let editorTabs: ReturnType<typeof mountEditorViewSegment> | null = null;

    function setEditorTab(tab: 'account' | 'models', silent = true) {
        editorViewTab = tab;
        editorTabs?.setTab(tab, silent);
        toggleEditorShown(byEditorId('me-account-view'), tab === 'account');
        toggleEditorShown(byEditorId('me-models-view'), tab === 'models');
        if (tab === 'account') renderSupplierRows();
    }

    function ensureEditorChrome() {
        if (!editorChromeBound) {
            editorChromeBound = true;
            editorTabs = mountEditorViewSegment(byEditorId('ai-model-view-seg-host'), (tab) => setEditorTab(tab, false));
            mountSupplierSearch(byEditorId('ai-account-search-host'), (q) => {
                supplierQuery = q;
                renderSupplierRows();
            });
            mountModelSearch(byEditorId('ai-model-search-host'), (q) => {
                modelQuery = q;
                renderModelEntries();
            });
            const newHost = byEditorId('ai-account-new-host');
            if (newHost) newHost.appendChild(createNewAccountButton(() => createSessionNewAccount()));
            const gotoHost = byEditorId('ai-goto-models-host');
            if (gotoHost) gotoHost.appendChild(createInlineActionButton('模型列表', () => setEditorTab('models')));
            const defHost = byEditorId('ai-opt-detail-actions-host');
            if (defHost) defHost.appendChild(createInlineActionButton('设为默认', () => setDefaultEditorEntry()));
        }
        editorTabs?.segment.refreshThumb();
    }

    function groupMetaName(groupId: string): string {
        return (groupMetaOf(groupId) as any)?.name || '账号分组';
    }

    function editorDefaultEntryId(profile?: any): string {
        if (!profile) return '';
        const holder = {models: effectiveModelsOf(getConfig(), profile)};
        const wanted = profile.id === getConfig().activeProfileId
            ? getConfig().activeModelId : effectiveLastModelIdOf(getConfig(), profile);
        const entry = modelEntryOf(holder, wanted);
        return entry ? entry.id : '';
    }

    function renderSupplierRows() {
        const target = editorTarget();
        const profiles = (getConfig().profiles || []) as any[];
        const state = modelEditorState;
        const items = profiles.map((p: any) => {
            const models = effectiveModelsOf(getConfig(), p) || [];
            return {
                id: String(p.id || ''),
                name: String(p.name || ''),
                provider: String(p.provider || 'openai'),
                modelCount: models.length,
                hasKey: !!String(p.apiKey || '').trim(),
                isNew: !!(state && Array.isArray(state.createdIds) && state.createdIds.includes(p.id)),
            };
        });
        const countEl = byEditorId('ai-opt-account-count');
        if (countEl) countEl.textContent = String(profiles.length);
        renderSupplierList(byEditorId('ai-opt-supplier-list'), items, target ? String(target.id) : '', supplierQuery,
            (id) => switchEditorAccount(id));
    }

    function syncEditorModelScope(profile: any, current: any) {
        const readOnly = !!(profile && profile.groupId);
        const fs = byEditorId<HTMLFieldSetElement>('ai-opt-model-fields-fs');
        if (fs) fs.disabled = readOnly;
        toggleEditorShown(byEditorId('ai-opt-group-note'), readOnly);
        const gname = byEditorId('ai-opt-group-name');
        if (gname) gname.textContent = readOnly ? groupMetaName(String(profile.groupId || '')) : '账号分组';
        toggleEditorShown(byEditorId('ai-opt-models-toolbar'), !readOnly);
        toggleEditorShown(byEditorId('ai-opt-group-toolbar-note'), readOnly);
        toggleEditorShown(byEditorId('ai-opt-detail-actions-host'), !readOnly);
        const isDef = !!(entryIdOf(current) && entryIdOf(current) === editorDefaultEntryId(profile));
        toggleEditorShown(byEditorId('ai-opt-detail-default-tag'), isDef);
        const sub = byEditorId('ai-opt-detail-sub');
        if (sub) sub.textContent = readOnly ? '只读预览 · 点击左侧模型切换查看' : '窗口与能力按模型单独生效';
    }

    function entryIdOf(entry: any): string {
        return entry && entry.id ? String(entry.id) : '';
    }

    function buildFreshAccount(opts?: {groupId?: string}): AISettingsProfile | null {
        const groupId = opts && opts.groupId ? String(opts.groupId) : '';
        const groupTemplate = groupId
            ? ((getConfig().profiles || []) as any[]).find((p?: any) => p && p.groupId === groupId)
            : null;
        const fresh = groupTemplate ? cloneProfileForGroup(groupTemplate, groupId) : defaultProfile();
        if (!fresh) return null;
        const profile = fresh as AISettingsProfile;
        if (groupId) profile.groupId = groupId;
        if (groupId) {
            profile.models = [];
            profile.lastModelId = '';
        }
        profile.name = groupTemplate
            ? (groupTemplate.name || '账号') + ' 副本'
            : '账号 ' + (getConfig().profiles.length + 1);
        profile.note = '';
        profile.apiKey = '';
        profile.usage = normalizeUsageConfig(null);
        if (!groupId && (!Array.isArray(profile.models) || !profile.models.length)) {
            const entry = defaultModelEntry();
            if (entry) profile.models = [entry];
        }
        getConfig().profiles.push(profile);
        if (groupId && !groupTemplate) {
            const meta = ((getConfig().profileGroups || []) as any[]).find((g: any) => g && g.id === groupId);
            if (meta && !meta.currentMemberId) meta.currentMemberId = profile.id;
        }
        return profile;
    }

    function resetEditorTestStatus() {
        if (opt.status) {
            opt.status.textContent = '未测试';
            opt.status.classList.remove('ok', 'error');
        }
        if (opt.apiKey) opt.apiKey.type = 'password';
        if (opt.keyToggle) {
            opt.keyToggle.setAttribute('aria-pressed', 'false');
            opt.keyToggle.setAttribute('aria-label', '显示密钥');
            opt.keyToggle.dataset.tip = '显示密钥';
        }
    }

    function clearEditorSearch() {
        supplierQuery = '';
        modelQuery = '';
        const slots = [byEditorId('ai-account-search-host'), byEditorId('ai-model-search-host')];
        for (const slot of slots) {
            const input = slot && slot.querySelector('input');
            if (input) (input as HTMLInputElement).value = '';
        }
    }

    function openModelEditor(id?: any, opts?: {groupId?: string}) {
        if (extras && typeof extras.openUnifiedEditor === 'function') {
            extras.openUnifiedEditor(id == null ? null : String(id), opts || {});
            return;
        }
        if (!opt.modelEditor) return;
        if (modelEditorState && id) {
            switchEditorAccount(String(id));
            return;
        }
        const existingProfile = (id ? getConfig().profiles.find((item?: any) => item.id === id) : null) as AISettingsProfile | null;
        if (id && !existingProfile) return;
        const previousActiveId = getConfig().activeProfileId;
        const previousActiveModelId = getConfig().activeModelId;
        const previousActiveGroupId = getConfig().activeGroupId;
        const groupsSnapshot = deepCloneValue((getConfig().profileGroups || []) as any[]);
        let profile: AISettingsProfile | null = existingProfile;
        if (!profile) {
            profile = buildFreshAccount(opts);
            if (!profile) return;
        }
        const isNew = !existingProfile;
        const snapshots: Record<string, any> = {};
        if (!isNew) snapshots[profile.id] = deepCloneValue(profile);
        const entryId = isNew
            ? (profile.models && profile.models[0] ? profile.models[0].id : '')
            : resolveModelId({models: effectiveModelsOf(getConfig(), profile)}, effectiveLastModelIdOf(getConfig(), profile), '');
        modelEditorState = {
            isCreate: isNew,
            editingId: profile.id,
            newId: profile.id,
            previousActiveId,
            previousActiveModelId,
            previousActiveGroupId,
            groupsSnapshot,
            entryId,
            snapshot: isNew ? null : deepCloneValue(profile),
            snapshots,
            createdIds: isNew ? [profile.id] : [],
        };
        // 「编辑已有账号」不碰窗口当前账号也不写盘；「新建账号」立刻设为当前并落盘（取消时撤回）。
        if (modelEditorState.isCreate) {
            getConfig().activeProfileId = profile.id;
            getConfig().activeModelId = modelEditorState.entryId;
            getConfig().activeGroupId = String((profile && profile.groupId) || '');
            saveAIConfig();
        }
        if (opt.modelCard) (opt.modelCard as HTMLElement).style.display = '';
        ensureEditorChrome();
        clearEditorSearch();
        setEditorTab(isNew ? 'account' : 'models', true);
        resetEditorTestStatus();
        extras.refreshSettingsPane();
        renderModelList();
        renderSupplierRows();
        renderModelEntries();
        if (opt.modelTitle) opt.modelTitle.textContent = modelEditorState.isCreate ? '新建模型账号' : '编辑模型账号';
        ensureModelEditorShell().open({body: []});
        if (enhanceSelect) {
            for (const node of [opt.provider, opt.proxy, opt.reasoningMode, opt.reasoning]) {
                if (node) enhanceSelect(node);
            }
        }
        editorTabs?.segment.refreshThumb();
        setTimeout(() => {
            if (editorViewTab === 'account' && opt.name) {
                opt.name.focus();
                opt.name.select();
            }
        }, 50);
    }

    function switchEditorAccount(targetId: string) {
        const state = modelEditorState;
        if (!state || !targetId) return;
        const target = (getConfig().profiles || []).find((item?: any) => item && item.id === targetId) as AISettingsProfile | undefined;
        if (!target) return;
        flushEditorForm();
        if (!state.createdIds.includes(target.id) && !state.snapshots[target.id]) {
            state.snapshots[target.id] = deepCloneValue(target);
        }
        state.isCreate = state.createdIds.includes(target.id);
        state.editingId = target.id;
        state.newId = target.id;
        state.snapshot = state.snapshots[target.id] || null;
        state.entryId = resolveModelId({models: effectiveModelsOf(getConfig(), target)}, effectiveLastModelIdOf(getConfig(), target), '');
        if (opt.modelTitle) opt.modelTitle.textContent = state.isCreate ? '新建模型账号' : '编辑模型账号';
        resetEditorTestStatus();
        extras.refreshSettingsPane();
        renderSupplierRows();
        renderModelEntries();
        renderModelList();
    }

    function flushEditorForm() {
        for (const node of [opt.name, opt.headers, opt.systemPromptInject]) {
            if (node && typeof node.dispatchEvent === 'function') node.dispatchEvent(new Event('change', {bubbles: true}));
        }
    }

    function createSessionNewAccount(opts?: {groupId?: string}) {
        const state = modelEditorState;
        if (!state) {
            openModelEditor(null, opts);
            return;
        }
        flushEditorForm();
        const profile = buildFreshAccount(opts);
        if (!profile) return;
        state.createdIds.push(profile.id);
        state.isCreate = true;
        state.newId = profile.id;
        state.editingId = profile.id;
        state.snapshot = null;
        state.entryId = profile.models && profile.models[0] ? profile.models[0].id : '';
        getConfig().activeProfileId = profile.id;
        getConfig().activeModelId = state.entryId;
        getConfig().activeGroupId = String(profile.groupId || '');
        saveAIConfig();
        modelQuery = '';
        clearEditorSearch();
        setEditorTab('account', true);
        resetEditorTestStatus();
        if (opt.modelTitle) opt.modelTitle.textContent = '新建模型账号';
        extras.refreshSettingsPane();
        renderSupplierRows();
        renderModelEntries();
        renderModelList();
        setTimeout(() => {
            if (opt.name) { opt.name.focus(); opt.name.select(); }
        }, 30);
    }

    // 保存校验：账号名必填；至少一个模型条目带非空模型 ID（空条目自动丢弃）。
    function collectEditorEntries(profile?: any) {
        if (profile && profile.groupId) return [];
        const entries = (profile.models || []).filter((entry?: any) => String(entry.model || '').trim());
        if (!entries.length) {
            extras.setSettingsStatus('至少需要一个模型 ID', 'error');
            if (opt.model) opt.model.focus();
            return null;
        }
        for (const entry of entries) {
            const mode = normalizeReasoningMode(entry.reasoningMode);
            entry.reasoningMode = mode;
            if (mode === 'custom') {
                const parsed = parseReasoningCustom(entry.reasoningCustom);
                if (parsed.error) {
                    extras.setSettingsStatus('自定义推理映射：' + parsed.error, 'error');
                    return null;
                }
            }
            entry.reasoningEffort = normalizeReasoningEffortForMode(
                mode, entry.reasoningEffort, entry.reasoningCustom);
        }
        return entries;
    }

    function closeModelEditor(save?: any) {
        const state = modelEditorState;
        if (!state) {
            if (opt.modelEditor) opt.modelEditor.classList.add('hidden');
            return;
        }
        const profile = editorTarget() || activeProfile();
        if (save) {
            const name = String((opt.name && opt.name.value) || '').trim();
            if (!name) {
                extras.setSettingsStatus('账号名称不能为空', 'error');
                if (opt.name) opt.name.focus();
                return;
            }
            const entries = profile ? collectEditorEntries(profile) : null;
            if (!entries) return;
            // 会话内还新建过其它账号时一并校验，避免把空白草稿账号一起落盘。
            for (const id of (state.createdIds || [])) {
                if (!profile || id === profile.id) continue;
                const created = (getConfig().profiles || []).find((item?: any) => item && item.id === id);
                if (!created || created.groupId) continue;
                const hasModel = (created.models || []).some((m?: any) => String(m && m.model || '').trim());
                if (!String(created.name || '').trim() || !hasModel) {
                    switchEditorAccount(id);
                    extras.setSettingsStatus('新建的账号需填写名称与至少一个模型 ID', 'error');
                    return;
                }
            }
            if (profile) {
                profile.name = name;
                if (!profile.groupId) {
                    profile.models = entries;
                    if (!findModelEntry(profile, profile.lastModelId)) profile.lastModelId = entries[0].id;
                }
            }
            // 新建账号保存后成为当前账号；编辑已有账号不动窗口当前账号（打开时就没改过它）。
            if (state.isCreate && profile) {
                getConfig().activeProfileId = profile.id;
                getConfig().activeGroupId = String(profile.groupId || '');
            }
            const activeAccount = getConfig().profiles.find((item?: any) => item.id === getConfig().activeProfileId) as AISettingsProfile | undefined;
            if (activeAccount && !findModelEntry({models: effectiveModelsOf(getConfig(), activeAccount)}, getConfig().activeModelId)) {
                getConfig().activeModelId = resolveModelId({models: effectiveModelsOf(getConfig(), activeAccount)}, effectiveLastModelIdOf(getConfig(), activeAccount), '');
            }
            saveAIConfig();
            modelEditorState = null;
            disposeEditorStack();
            if (opt.modelEditor) opt.modelEditor.classList.add('hidden');
            if (opt.modelEditorMask) opt.modelEditorMask.classList.add('hidden');
            extras.refreshSettingsPane();
            ctx.ui.renderProfileSelect();
            renderModelList();
            const savedCountText = profile && profile.groupId ? effectiveModelsOf(getConfig(), profile).length : entries.length;
            refreshMainView();
            flash('模型账号已保存：' + name + '（' + savedCountText + ' 个模型）');
            return;
        }
        // 取消：撤回会话内所有新建账号、恢复所有访问过的已有账号快照与外部选中。
        for (const [id, snap] of Object.entries((state.snapshots || {}) as Record<string, any>)) {
            const editing = (getConfig().profiles || []).find((item?: any) => item && item.id === id);
            if (editing) {
                for (const key of Object.keys(editing)) {
                    if (!(key in snap)) delete (editing as any)[key];
                }
                Object.assign(editing, deepCloneValue(snap));
            }
        }
        const createdSet = new Set<string>(Array.isArray(state.createdIds) ? state.createdIds : (state.isCreate ? [state.newId] : []));
        if (createdSet.size) {
            getConfig().profiles = getConfig().profiles.filter((item: any) => item && !createdSet.has(item.id));
        }
        if (Array.isArray(state.groupsSnapshot)) {
            getConfig().profileGroups = deepCloneValue(state.groupsSnapshot);
        }
        const rest = getConfig().profiles;
        getConfig().activeProfileId = state.previousActiveId || (rest[0] ? rest[0].id : '');
        getConfig().activeGroupId = state.previousActiveGroupId || '';
        if (state.previousActiveModelId) getConfig().activeModelId = state.previousActiveModelId;
        const activeAccount = getConfig().profiles.find((item?: any) => item.id === getConfig().activeProfileId) as AISettingsProfile | undefined;
        if (activeAccount && !findModelEntry({models: effectiveModelsOf(getConfig(), activeAccount)}, getConfig().activeModelId)) {
            getConfig().activeModelId = resolveModelId({models: effectiveModelsOf(getConfig(), activeAccount)}, effectiveLastModelIdOf(getConfig(), activeAccount), '');
        }
        modelEditorState = null;
        disposeEditorStack();
        if (opt.modelEditor) opt.modelEditor.classList.add('hidden');
        if (opt.modelEditorMask) opt.modelEditorMask.classList.add('hidden');
        saveAIConfig();
        extras.refreshSettingsPane();
        ctx.ui.renderProfileSelect();
        renderModelList();
        refreshMainView();
    }

    // 左侧常驻模型列表：点行只切换右侧正在编辑的条目，不改 lastModelId / activeModelId 也不落盘；
    // 星标（或右侧「设为默认」）才把条目设为默认并落盘。
    function renderModelEntries() {
        const profile = editorTarget() || activeProfile();
        const models = profile ? effectiveModelsOf(getConfig(), profile) : [];
        if (opt.modelCount) opt.modelCount.textContent = String(models.length);
        editorTabs?.setModelCount(models.length);
        const selectedId = (modelEditorState && modelEditorState.entryId) || (editorEntryOf(profile) || {})?.id || '';
        renderModelListRows(
            opt.modelEntries as HTMLElement | null,
            models,
            selectedId,
            editorDefaultEntryId(profile),
            modelQuery,
            !!(profile && profile.groupId),
            {
                onSelect: (id: string) => {
                    if (modelEditorState) modelEditorState.entryId = id;
                    extras.refreshSettingsPane();
                },
                onSetDefault: (id: string) => setDefaultEditorEntry(id),
                onDelete: (id: string) => deleteEditorEntry(id),
            },
        );
        syncEditorModelScope(profile, models.find((item: any) => item.id === selectedId) || models[0]);
    }

// ===== 条目增删改 =====
    function setDefaultEditorEntry(entryId?: string) {
        const profile = editorTarget() || activeProfile();
        if (!profile || profile.groupId) return;
        const id = entryId || modelEditorState?.entryId || '';
        if (!id) return;
        rememberEffectiveModelId(getConfig(), profile, id);
        if (profile.id === getConfig().activeProfileId) getConfig().activeModelId = id;
        saveAIConfig();
        extras.refreshSettingsPane();
        ctx.ui.renderModelChip();
    }

    function addEditorEntry() {
        const profile = editorTarget() || activeProfile();
        if (!profile || profile.groupId) return;
        let entry = (profile.models || []).find((item?: any) => !String(item.model || '').trim());
        if (!entry) {
            const fresh = defaultModelEntry();
            if (!fresh) return;
            entry = fresh;
            profile.models.push(entry);
        }
        if (modelEditorState) modelEditorState.entryId = entry.id;
        saveAIConfig();
        extras.refreshSettingsPane();
        renderModelList();
        if (opt.model) {
            opt.model.focus();
            opt.model.select();
        }
    }

    // 删除模型条目：行内删除钮传条目 id，独立按钮（无参）删当前选中条目
    function deleteEditorEntry(entryId?: any) {
        const profile = editorTarget() || activeProfile();
        if (!profile || profile.groupId || !profile.models) return;
        if (profile.models.length <= 1) {
            extras.setSettingsStatus('账号至少保留一个模型', 'error');
            return;
        }
        const wanted = typeof entryId === 'string' ? entryId : '';
        const target = (wanted && profile.models.find((entry?: any) => entry.id === wanted)) || editorEntryOf(profile);
        if (!target) return;
        profile.models = profile.models.filter((entry?: any) => entry.id !== target.id);
        const next = profile.models[0];
        if (modelEditorState) modelEditorState.entryId = next.id;
        if (profile.lastModelId === target.id) profile.lastModelId = next.id;
        if (profile.id === getConfig().activeProfileId && getConfig().activeModelId === target.id) getConfig().activeModelId = next.id;
        saveAIConfig();
        extras.refreshSettingsPane();
        renderModelList();
    }

    function duplicateModel(id?: any) {
        const profile = getConfig().profiles.find((item?: any) => item.id === id) as AISettingsProfile | undefined;
        if (!profile) return;
        const copy = JSON.parse(JSON.stringify(profile));
        copy.id = aiNowId('profile-');
        copy.name = (profile.name || '模型') + ' 副本';
        // 复制成员账号 = 新的独立账号：不静默继承分组关系（进组走「用此账号新建分组」/组管理）；
        // 模型归分组：副本的清单取生效清单深拷贝（组内成员看分组清单，散账号看自己的）
        copy.models = JSON.parse(JSON.stringify(effectiveModelsOf(getConfig(), profile)));
        copy.lastModelId = effectiveLastModelIdOf(getConfig(), profile);
        copy.groupId = '';
        getConfig().profiles.push(copy);
        getConfig().activeProfileId = copy.id;
        saveAIConfig();
        extras.refreshSettingsPane();
        ctx.ui.renderProfileSelect();
        renderModelList();
        openModelEditor(copy.id);
    }

    function deleteModel(id?: any) {
        const profile = getConfig().profiles.find((item?: any) => item.id === id) as AISettingsProfile | undefined;
        if (!profile) return;
        askConfirm('删除模型账号「' + (profile.name || '未命名') + '」（含其全部模型）？', () => {
            getConfig().profiles = getConfig().profiles.filter((item) => item.id !== id);
            if (getConfig().activeProfileId === id) {
                const rest = getConfig().profiles;
                getConfig().activeProfileId = rest[0] ? rest[0].id : '';
                const next = activeProfile();
                getConfig().activeModelId = next
                    ? modelEntryOf({models: effectiveModelsOf(getConfig(), next)}, effectiveLastModelIdOf(getConfig(), next))?.id ?? '' : '';
            }
            // 额度快照随账号走：被删账号的 localStorage 快照一并清掉（profile id 唯一，不清理就是永久残留）
            if (usageQuota) usageQuota().invalidate(id);
            // 删的可能是当前外部选中组的当前成员：立即对齐到组内剩余成员（空组清外部选中）
            syncGroupSelection();
            saveAIConfig();
            extras.refreshSettingsPane();
            ctx.ui.renderProfileSelect();
            renderModelList();
            refreshMainView();
            flash('已删除模型账号：' + (profile.name || '未命名'));
        }, '删除', '删除模型账号');
    }

return {
        addEditorEntry,
        closeModelEditor,
        collectEditorEntries,
        deleteEditorEntry,
        deleteModel,
        duplicateModel,
        editorEntryOf,
        editorOpen: () => !!modelEditorState,
        editorTarget,
        openGroupDialog,
        openModelEditor,
        providerLabelFor,
        refreshUsageLine,
        renderModelEntries,
        renderModelList,
        renderSupplierRows,
        setActiveModel,
        switchEditorAccount,
    };
}
