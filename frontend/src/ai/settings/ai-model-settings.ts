// AI 设置 → 模型：条目列表、编辑器状态机（新建/编辑/收起）、窗口与思考预算、导入条目、模型账号增删复制。
// 从 ai-settings-dialog.ts 拆出；modelEditorState / editorEntryOf 随模型域迁入，宿主经 extras 触达状态栏与整页刷新。
// 额度外显（cc-switch 式）：账号卡带品牌图标与余额行——只在 profile.usage.enabled 时渲染；
// 未开启的账号没有余额行也没有「查询用量」按钮，只有「用量配置」入口（弹窗见 ai-usage-config-dialog.js）。
import {
    findModelEntry,
    formatTokenAmount,
    modelEntryOf,
    normalizeUsageConfig,
    resolveModelId,
} from '../core/ai-config-model.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';
import type {AIAppConfig, AIFlash, SessionLike} from '../core/ai-contract-types.ts';
import type {AISettingsModelEntry, AISettingsProfile} from './ai-settings-shapes.ts';
import {
    aiNowId,
} from '../core/ai-constants.ts';
import {cloneProfileForGroup} from '../config/ai-config-normalize.ts';
import {createInput, createSwitch} from '../../core/ui/form-controls.ts';
import {iconSvg} from '../../core/icons.ts';
import {createDragReorder} from '../../core/ui/drag-reorder.ts';
import {overlayStack} from '../../core/ui/overlay-stack.ts';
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
    let modelEditorStackHandle: any = null;
// ===== 编辑器栈与拖拽 =====
    function disposeEditorStack() {
        if (modelEditorStackHandle) {
            modelEditorStackHandle.dispose();
            modelEditorStackHandle = null;
        }
    }
    const activeProfile = ctx.activeProfile;
    const defaultModelEntry = ctx.defaultModelEntry;
    const defaultProfile = ctx.defaultProfile;
    const dialogButton = ctx.dialogButton;
    const queryUsageForAccount = ctx.queryUsageForAccount;
    const switchProfile = ctx.switchProfile;
    const getConfig = ctx.getConfig;
    // 「更多」菜单里的测试连接：由设置页注入（复用 AITestConnection 通道）
    const testConnection = typeof extras.testConnection === 'function' ? extras.testConnection : null;

    function editorEntryOf(profile?: any) {
        if (!profile) return null;
        if (modelEditorState && modelEditorState.entryId) {
            const found = (profile.models || []).find((item?: any) => item.id === modelEditorState.entryId);
            if (found) return found;
        }
        if (profile.id === getConfig().activeProfileId) return modelEntryOf(profile, getConfig().activeModelId);
        return modelEntryOf(profile, profile.lastModelId);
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

    function mountCardReorder() {
        if (!opt.modelList) return;
        // 容器被设置页整块重绘换掉时，旧内核绑在脱离节点上：按容器身份重挂一次
        if (cardReorder && cardReorderRoot === opt.modelList) return;
        if (cardReorder) {
            cardReorder.destroy();
            cardReorder = null;
        }
        cardReorderRoot = opt.modelList;
        // 拖拽项 = 账号卡 + 分组节头：分组与散账号在同一个顺序流里，
        // 拖组节头 = 整组移动；拖子账号 = 组内排序（跨组不走拖拽，用卡片菜单的移出/加入）。
        const dragIdOf = (el: HTMLElement) => el.dataset.groupId
            ? 'group:' + el.dataset.groupId
            : (el.dataset.profileId || '');        const profileById = (id: string) => ((getConfig().profiles || []) as any[]).find((p?: any) => p && p.id === id);
        const groupOfDragId = (id: string) => (id.startsWith('group:') ? id.slice(6) : '');
        // 拖组节头 = 整组移动：让位里它占的高度是整组（节头 + 组内卡片），不是节头那 28px
        const groupSpanOf = (id: string) => {
            const gid = groupOfDragId(id);
            if (!gid || !opt.modelList) return 0;
            const head = opt.modelList.querySelector('.ai-model-group-head[data-group-id="' + gid + '"]') as HTMLElement | null;
            if (!head) return 0;
            const members = groupMemberList(gid);
            const last = members.length ? members[members.length - 1] : null;
            const lastEl = last
                ? (opt.modelList.querySelector('.ai-model-card[data-profile-id="' + last.id + '"]') as HTMLElement | null)
                : null;
            const bottom = (lastEl || head).getBoundingClientRect().bottom;
            return Math.max(0, bottom - head.getBoundingClientRect().top);
        };
        cardReorder = createDragReorder({
            container: opt.modelList,
            itemSelector: '.ai-model-card[data-profile-id], .ai-model-group[data-group-id]',
            handleSelector: '.ai-model-grip, .ai-model-group-grip',
            axis: 'y',
            // 让位按新顺序逐项累积自身尺寸（见 core/ui/drag-reorder 的 computeShifts）：
            // 组节头与账号卡高度不一也精确，所以这里用让位而不是插入线。
            spanOf: groupSpanOf,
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
        const rect = (event && event.currentTarget || anchor).getBoundingClientRect();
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
        const width = menu.offsetWidth || 132;
        let left = rect.right - width;
        let top = rect.bottom + 4;
        if (top + menu.offsetHeight > window.innerHeight - 8) top = Math.max(8, rect.top - menu.offsetHeight - 4);
        menu.style.left = Math.max(8, left) + 'px';
        menu.style.top = top + 'px';
        cardMenuHandle = overlayStack.open({
            id: 'ai-model-card-menu', kind: 'popover', el: menu,
            closeOnOutsideClick: true, anchors: [anchor],
            onClose: () => { closeCardMenu(); return true; },
        });
    }

// ===== 模型列表渲染 =====
    // 余额行：只在 usage.enabled 时渲染。点击 = 重新查询 + 明细弹层（ctx.queryUsageForAccount）；
    // 失败态红字带原因（详情在弹层里），无缓存显示「待查询」。缓存来自 ai-usage-quota 的快照层。
    function buildUsageLine(profile?: any) {
        const usage = profile.usage;
        if (!usage || usage.enabled !== true || !usageQuota) return null;
        const snapshot = usageQuota().peek(profile.id);
        const line = document.createElement('button');
        line.type = 'button';
        line.className = 'ai-usage-line';
        const icon = document.createElement('span');
        icon.className = 'ai-usage-line-icon';
        icon.innerHTML = iconSvg('refresh', 12);
        const text = document.createElement('span');
        text.className = 'ai-usage-line-text';
        // 显示规范 v1（docs/finished-plans/ai-quota-display.md §11）：全窗口百分比 + ⏱倒计时，
        // 币种只留符号；只有数值上色，标签/前缀/倒计时灰。明细仍点弹层看。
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
        if (!snapshot) line.classList.add('pending');
        else if (snapshot.state === 'error') line.classList.add('error');
        line.append(icon, text);
        // 不再挂 hover tooltip：点击直接出美化后的用量弹层（含全量窗口 + 倒计时 + 重新查询）。
        line.addEventListener('click', (event?: any) => queryUsageForAccount(profile, event));
        return line;
    }

    function renderModelList() {
        mountCardReorder();
        // 拖动中别处触发的重绘（表单变更 / 额度刷新）推迟到 dragend：
        // 重建卡片会让拖动源节点销毁、dragend 丢失，拖拽卡在半路。
        if (cardReorder && cardReorder.isDragging()) {
            cardRenderPending = true;
            return;
        }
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

    // 一张账号卡（组内成员与散账号共用；groupMeta 仅用于决定缩进）
    function renderProfileCard(profile?: any, groupMeta?: any) {
        const entry = modelEntryOf(profile, profile.id === getConfig().activeProfileId ? getConfig().activeModelId : profile.lastModelId);
        const isActive = profile.id === getConfig().activeProfileId;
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
        // 选中圆环只在组内出：组内成员点选切换（当前账号用「当前」徽标表示）；
        // 散账号没有组，选中态就是「当前」徽标 + 卡片高亮，不另加圆环
        if (groupMeta) {
            const ring = document.createElement('span');
            ring.className = 'ai-model-ring' + (isActive ? ' on' : '');
            ring.setAttribute('role', 'radio');
            ring.setAttribute('aria-checked', isActive ? 'true' : 'false');
            ring.setAttribute('aria-label', isActive ? '当前成员' : '设为当前成员');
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
            (profile.models || []).length + ' 个模型' + (entry && entry.model ? ' · ' + entry.model : ' · 未填写模型 ID'),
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
        return block;
    }

    // 折叠态展示的当前成员：会话实际用的那个（跟随组时就是轮换粘住的成员），
    // 不在组内则退第一个
    function groupActiveMember(groupId: any, members: any[]) {
        if (!members.length) return null;
        const activeId = getConfig().activeProfileId;
        return members.find((m?: any) => m && m.id === activeId) || members[0];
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
        const rect = (event && event.currentTarget || anchor).getBoundingClientRect();
        const menu = document.createElement('div');
        menu.className = 'ai-model-card-menu';
        const items = [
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
        const width = menu.offsetWidth || 132;
        let left = rect.right - width;
        let top = rect.bottom + 4;
        if (top + menu.offsetHeight > window.innerHeight - 8) top = Math.max(8, rect.top - menu.offsetHeight - 4);
        menu.style.left = Math.max(8, left) + 'px';
        menu.style.top = top + 'px';
        groupMenuHandle = overlayStack.open({
            id: 'ai-model-group-menu', kind: 'popover', el: menu,
            closeOnOutsideClick: true, anchors: [anchor],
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
    // 复用标准 .dialog 外壳 + overlayStack.open（与批量转换 / CSV 导入等动态对话框同款）。
    let groupDialogEl: HTMLElement | null = null;
    let groupDialogHandle: any = null;
    function closeGroupDialog() {
        if (groupDialogHandle) {
            groupDialogHandle.dispose();
            groupDialogHandle = null;
        }
        if (groupDialogEl) {
            groupDialogEl.remove();
            groupDialogEl = null;
        }
    }
    function groupDialogNode(tag: string, className?: string, text?: string) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text != null) node.textContent = text;
        return node;
    }
    function openGroupDialog(options?: {group?: any; template?: any}) {
        const editing = options && options.group;
        const template = options && options.template;
        closeGroupDialog();
        const root = document.createElement('div');
        root.className = 'dialog ai-group-dialog';
        root.setAttribute('role', 'dialog');
        root.setAttribute('aria-label', editing ? '编辑账号分组' : '新建账号分组');
        const head = document.createElement('div');
        head.className = 'dialog-head';
        const headMain = document.createElement('div');
        headMain.className = 'dialog-head-main';
        const headIcon = document.createElement('span');
        headIcon.className = 'dialog-icon';
        headIcon.innerHTML = iconSvg('layers', 16);
        headMain.append(headIcon, Object.assign(document.createElement('span'), {
            className: 'dialog-title', textContent: editing ? '编辑账号分组' : '新建账号分组',
        }));
        const headClose = document.createElement('button');
        headClose.type = 'button';
        headClose.className = 'dialog-close';
        headClose.setAttribute('aria-label', '关闭');
        headClose.innerHTML = iconSvg('close', 12);
        headClose.addEventListener('click', () => closeGroupDialog());
        head.append(headMain, headClose);
        root.appendChild(head);

        const body = document.createElement('div');
        body.className = 'dialog-body';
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
        root.appendChild(body);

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
        root.appendChild(foot);

        groupDialogHandle = overlayStack.open({
            id: 'ai-group-dialog', kind: 'modal', el: root,
            onClose: () => { closeGroupDialog(); return true; },
        });
        document.body.appendChild(root);
        groupDialogEl = root;
        // 不自动聚焦输入框：打开即抢焦点会让输入框常亮、整窗像「没点过」，
        // 用户要改名字时自己点一下就行
    }

    // 建空组；template（从账号卡进来）顺手把该账号移入新组。
    function createGroup(name: string, rotation: boolean, template?: any) {
        const cfg = getConfig();
        if (!Array.isArray(cfg.profileGroups)) cfg.profileGroups = [];
        const gid = aiNowId('agroup-');
        cfg.profileGroups.push({id: gid, name, rotation});
        if (template && template.id) template.groupId = gid;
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

    // 复制分组：组元数据 + 全部成员（连接与模型照抄，密钥与用量配置清空——不共享同一把 key / OAuth 登录态）
    function duplicateGroup(groupMeta: any) {
        if (!groupMeta) return;
        const cfg = getConfig();
        const members = groupMemberList(groupMeta.id);
        const gid = aiNowId('agroup-');
        const name = (groupMeta.name || '账号分组') + ' 副本';
        cfg.profileGroups.push({id: gid, name, rotation: groupMeta.rotation !== false});
        const copies: any[] = [];
        for (const member of members) {
            const clone = cloneProfileForGroup(member, gid);
            if (!clone) continue;
            clone.name = (member.name || '未命名账号') + ' 副本';
            clone.apiKey = '';
            // 用量配置整体重置：OAuth 登录态 / 查询密钥都按 provider 存在后端，继承即共享
            clone.usage = normalizeUsageConfig(null);
            copies.push(clone);
        }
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
                    if (p && p.groupId === groupMeta.id) p.groupId = '';
                });
                saveAIConfig();
                renderModelList();
                refreshMainView();
                flash('已解散分组「' + label + '」');
            }, '解散');
    }

    // 同步设置（§3.7 显式动作，以此账号为源）：白名单只含模型域字段；
    // 成员的 apiKey / name / usage / proxy / extraHeaders / groupId 永不被覆盖。
    const GROUP_SYNC_FIELDS = ['provider', 'baseURL', 'temperature', 'models', 'lastModelId',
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
    function openModelEditor(id?: any, opts?: {groupId?: string}) {
        if (!opt.modelEditor) return;
        let profile = (id ? getConfig().profiles.find((item?: any) => item.id === id) : null) as AISettingsProfile | null;
        if (id && !profile) return;
        const previousActiveId = getConfig().activeProfileId;
        if (profile) {
            // 编辑器打开的是该账号上次记住的条目，与「当前窗口选择」解耦；
            // 用 resolveModelId 保证失效 id 回落到真实存在的条目。
            modelEditorState = {
                isCreate: false,
                editingId: profile.id,
                previousActiveId,
                entryId: resolveModelId(profile, profile.lastModelId, ''),
                snapshot: JSON.parse(JSON.stringify(profile)),
            };
        } else {
            // 新建账号：groupId 非空时进组。组内已有成员则以第一个成员为模板（共用连接/模型，
            // 密钥留空），空组用默认账号；副本密钥留空等用户填，取消编辑器则整条撤回。
            const groupId = opts && opts.groupId ? String(opts.groupId) : '';
            const groupTemplate = groupId
                ? ((getConfig().profiles || []) as any[]).find((p?: any) => p && p.groupId === groupId)
                : null;
            const fresh = groupTemplate ? cloneProfileForGroup(groupTemplate, groupId) : defaultProfile();
            // 无默认账号可复制时不该继续（旧代码这里会拿到 null 再读 profile.name 崩掉）
            if (!fresh) return;
            profile = fresh as AISettingsProfile;
            if (groupId) profile.groupId = groupId;
            profile.name = groupTemplate
                ? (groupTemplate.name || '账号') + ' 副本'
                : '账号 ' + (getConfig().profiles.length + 1);
            profile.note = '';
            // 副本是待填的占位账号：清掉克隆来的密钥，用量配置整体重置——
            // OAuth 登录态 / 查询密钥按 provider 存在后端，继承模板就是共用同一份
            profile.apiKey = '';
            profile.usage = normalizeUsageConfig(null);
            getConfig().profiles.push(profile);
            modelEditorState = {
                isCreate: true,
                newId: profile.id,
                previousActiveId,
                entryId: profile.models[0].id,
                snapshot: null,
            };
        }
        getConfig().activeProfileId = profile.id;
        getConfig().activeModelId = modelEditorState.entryId;
        saveAIConfig();
        extras.refreshSettingsPane();
        renderModelList();
        if (opt.modelTitle) opt.modelTitle.textContent = modelEditorState.isCreate ? '新建模型账号' : '编辑模型账号';
        // 密钥每次打开都回到掩码态，避免上次「显示」把明文留在下一次编辑里
        if (opt.apiKey) opt.apiKey.type = 'password';
        if (opt.keyToggle) {
            opt.keyToggle.setAttribute('aria-pressed', 'false');
            opt.keyToggle.setAttribute('aria-label', '显示密钥');
            opt.keyToggle.dataset.tip = '显示密钥';
        }
        if (opt.modelEditorMask) opt.modelEditorMask.classList.remove('hidden');
        // 连通性状态是上一账号的测试结果，换账号打开必须清回未测试——否则新建/切换账号
        // 会看到上一次的「失败：…」或「连接成功」，误判成当前账号的结果。
        // （setSettingsStatus 是宿主 ai-settings-dialog 的局部函数，这里直接操作同一元素。）
        if (opt.status) {
            opt.status.textContent = '未测试';
            opt.status.classList.remove('ok', 'error');
        }
        // 清掉拖拽残留的内联定位：createDialogDrag 拖头部会写 transform:none + left/top 像素值，
        // 不清的话 ui-dialog-in 动画结束后会回落到这些值，弹窗跳到上次拖到的位置（开合闪现）。
        // 与 settings-dialogs.js 的 openDialogEl 同款处理（该类注释也明确只有 openDialogEl 会清）。
        opt.modelEditor.style.left = '';
        opt.modelEditor.style.top = '';
        opt.modelEditor.style.transform = '';
        opt.modelEditor.classList.remove('hidden');
        // 进全局弹层栈（modal 档，遮罩作 underEl）：Esc 先退编辑器（= 取消）再退设置窗
        if (modelEditorStackHandle) modelEditorStackHandle.dispose();
        modelEditorStackHandle = overlayStack.open({
            id: 'ai-model-editor', kind: 'modal',
            el: opt.modelEditor, underEl: opt.modelEditorMask,
            onClose: () => { closeModelEditor(false); return true; },
        });
        // 协议 / 代理 / 推理下拉与设置页同款浮层：原生 select 展开会露出系统菜单，
        // 和弹窗里的自绘控件像两套。enhanceSelect 幂等，重复调用顺带同步触发器文本。
        if (enhanceSelect) {
            for (const node of [opt.provider, opt.proxy, opt.reasoning]) {
                if (node) enhanceSelect(node);
            }
        }
        setTimeout(() => {
            if (opt.name) {
                opt.name.focus();
                opt.name.select();
            }
        }, 50);
    }

    // 保存校验：账号名必填；至少一个模型条目带非空模型 ID（空条目自动丢弃）
    function collectEditorEntries(profile?: any) {
        const entries = (profile.models || []).filter((entry?: any) => String(entry.model || '').trim());
        if (!entries.length) {
            extras.setSettingsStatus('至少需要一个模型 ID', 'error');
            if (opt.model) opt.model.focus();
            return null;
        }
        return entries;
    }

    function closeModelEditor(save?: any) {
        const state = modelEditorState;
        if (!state) {
            if (opt.modelEditor) opt.modelEditor.classList.add('hidden');
            return;
        }
        const profile = activeProfile();
        if (save) {
            const name = String((opt.name && opt.name.value) || '').trim();
            if (!name) {
                extras.setSettingsStatus('账号名称不能为空', 'error');
                if (opt.name) opt.name.focus();
                return;
            }
            const entries = profile ? collectEditorEntries(profile) : null;
            if (!entries) return;
            if (profile) {
                profile.name = name;
                profile.models = entries;
                if (!findModelEntry(profile, profile.lastModelId)) profile.lastModelId = entries[0].id;
            }
            if (state.isCreate) getConfig().activeProfileId = profile ? profile.id : getConfig().activeProfileId;
            else getConfig().activeProfileId = state.previousActiveId || (profile ? profile.id : '');
            const activeAccount = getConfig().profiles.find((item?: any) => item.id === getConfig().activeProfileId) as AISettingsProfile | undefined;
            if (activeAccount && !findModelEntry(activeAccount, getConfig().activeModelId)) {
                getConfig().activeModelId = resolveModelId(activeAccount, activeAccount.lastModelId, '');
            }
            saveAIConfig();
            modelEditorState = null;
            disposeEditorStack();
            if (opt.modelEditor) opt.modelEditor.classList.add('hidden');
            if (opt.modelEditorMask) opt.modelEditorMask.classList.add('hidden');
            extras.refreshSettingsPane();
            ctx.ui.renderProfileSelect();
            renderModelList();
            refreshMainView();
            flash('模型账号已保存：' + name + '（' + entries.length + ' 个模型）');
            return;
        }
        if (state.isCreate) {
            getConfig().profiles = getConfig().profiles.filter((item?: any) => item.id !== state.newId);
            const rest = getConfig().profiles as AISettingsProfile[];
            getConfig().activeProfileId = state.previousActiveId || (rest[0] ? rest[0].id : '');
        } else {
            const editing = getConfig().profiles.find((item?: any) => item.id === state.editingId) as AISettingsProfile | undefined;
            if (editing && state.snapshot) Object.assign(editing, state.snapshot);
            getConfig().activeProfileId = state.previousActiveId || (editing ? editing.id : '');
        }
        const activeAccount = getConfig().profiles.find((item?: any) => item.id === getConfig().activeProfileId) as AISettingsProfile | undefined;
        if (activeAccount && !findModelEntry(activeAccount, getConfig().activeModelId)) {
            getConfig().activeModelId = resolveModelId(activeAccount, activeAccount.lastModelId, '');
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

    // 编辑器内的模型条目 strip（选中态 + 计数）；删除走 chip 内联 ×，账号只剩一个模型时不显示。
    // 空的未填写条目不渲染成 chip：新建账号默认带一条空条目，而多数用户直接「拉取模型列表」
    // 勾选添加，若把空条目也画出来，用户还得专门删它。空条目仍留在数据层，保存时由
    // collectEditorEntries 统一清掉。
    function renderModelEntries() {
        const profile = activeProfile();
        const allModels = profile && Array.isArray(profile.models) ? profile.models : [];
        const models = allModels.filter((entry?: any) => entry && String(entry.model || '').trim());
        if (opt.modelCount) opt.modelCount.textContent = String(models.length);
        if (!opt.modelEntries) return;
        opt.modelEntries.innerHTML = '';
        if (!profile) return;
        const current = editorEntryOf(profile);
        for (const entry of models) {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'ai-entry-chip' + (current && entry.id === current.id ? ' active' : '');
            const name = document.createElement('span');
            name.className = 'ai-entry-chip-name';
            name.textContent = entry.model || '（未填写）';
            chip.appendChild(name);
            chip.addEventListener('click', () => {
                if (modelEditorState) modelEditorState.entryId = entry.id;
                // 两个字段必须一起写：activeModelId 是窗口选择，lastModelId 是账号记忆。
                // 只写前者会让下次 switchProfile / openModelEditor 用 stale 的 lastModelId 覆盖回来。
                profile.lastModelId = entry.id;
                if (profile.id === getConfig().activeProfileId) getConfig().activeModelId = entry.id;
                saveAIConfig();
                extras.refreshSettingsPane();
            });
            // chip 本身是 button，删除钮用 span+role 以免嵌套按钮（HTML 不允许）
            if (models.length > 1) {
                const remove = document.createElement('span');
                remove.className = 'ai-entry-chip-x';
                remove.setAttribute('role', 'button');
                remove.setAttribute('tabindex', '0');
                remove.setAttribute('aria-label', '删除模型 ' + (entry.model || '未填写'));
                remove.innerHTML = iconSvg('close');
                remove.addEventListener('click', (event?: any) => {
                    event.stopPropagation();
                    deleteEditorEntry(entry.id);
                });
                remove.addEventListener('keydown', (event?: any) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return;
                    event.preventDefault();
                    event.stopPropagation();
                    deleteEditorEntry(entry.id);
                });
                chip.appendChild(remove);
            }
            opt.modelEntries.appendChild(chip);
        }
    }

// ===== 条目增删改 =====
    function addEditorEntry() {
        const profile = activeProfile();
        if (!profile) return;
        // 复用已有的空条目：新建账号默认带一条空条目，反复点「新增模型」不该堆出多个
        // （空条目不画 chip，用户点新增就是想填一条）。只有确实没有空条目时才新建。
        let entry = (profile.models || []).find((item?: any) => !String(item.model || '').trim());
        if (!entry) {
            const fresh = defaultModelEntry();
            // 拿不到默认条目就不往下走（旧代码会把 undefined push 进 models，随后读 entry.id 崩）
            if (!fresh) return;
            entry = fresh;
            profile.models.push(entry);
        }
        if (modelEditorState) modelEditorState.entryId = entry.id;
        // 两个字段一起写：activeModelId 是窗口选择，lastModelId 是账号记忆，
        // 只写前者下次开编辑器会被 stale 的 lastModelId 覆盖回旧条目。
        profile.lastModelId = entry.id;
        if (profile.id === getConfig().activeProfileId) getConfig().activeModelId = entry.id;
        saveAIConfig();
        extras.refreshSettingsPane();
        renderModelList();
        if (opt.model) {
            opt.model.focus();
            opt.model.select();
        }
    }

    // 删除模型条目：chip 内联 × 传条目 id，独立按钮（无参）删当前选中条目
    function deleteEditorEntry(entryId?: any) {
        const profile = activeProfile();
        if (!profile || !profile.models) return;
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
        if (profile.id === getConfig().activeProfileId) getConfig().activeModelId = next.id;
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
        // 复制成员账号 = 新的独立账号：不静默继承分组关系（进组走「用此账号新建分组」/组管理）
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
            getConfig().profiles = getConfig().profiles.filter((item?: any) => item.id !== id);
            if (getConfig().activeProfileId === id) {
                const rest = getConfig().profiles as AISettingsProfile[];
                getConfig().activeProfileId = rest[0] ? rest[0].id : '';
                const next = activeProfile();
                getConfig().activeModelId = next ? modelEntryOf(next, next.lastModelId).id : '';
            }
            // 额度快照随账号走：被删账号的 localStorage 快照一并清掉（profile id 唯一，不清理就是永久残留）
            if (usageQuota) usageQuota().invalidate(id);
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
        openGroupDialog,
        openModelEditor,
        providerLabelFor,
        renderModelEntries,
        renderModelList,
        setActiveModel,
    };
}
