// ai-model-picker.ts：模型选择器（搜索 + 全部/收藏/最近使用/顾问页签 + 供应商紧凑吸顶折叠分组
// + 原始模型 ID 行（默认自动不外显）+ 会话上下文上限 + 底部「紧凑头行 + 松手吸附滑杆 + 底部刻度」）。
// 方案 M1 从 ai-panel.js 逐字搬入（docs/finished-plans/side-chat-tab.md §7.4）。
// 状态自持（弹层节点与文档监听器）；配置 / 会话 / 动作经 ctx 注入，档位与窗口计算
// 直接复用 ai-config-model.ts 与 ai-model-picker-state.ts 的纯函数（单一来源）。
import {iconSvg} from '../../core/icons.ts';
import {isComposingKey} from '../../core/keymap.ts';
import {overlayStack} from '../../core/ui/overlay-stack.ts';
import {
    createButton, createIconButton, createInput, createMarkerButton, createProgressBar,
    createSegmentedControl, createSlider, renderEmptyState,
} from '../../core/ui/public.ts';
import type {AIAppConfig, AIProfileGroup, AIFlash, SessionLike} from '../core/ai-contract-types.ts';
import type {AIDomRefs} from '../panel/ai-dom-refs.ts';
import type {AISettingsModelCatalogPort, AISettingsModelEntry, AISettingsProfile, AIUsageSnapshotPort} from './ai-settings-shapes.ts';
import {catalogLookupFor} from './ai-catalog-context.ts';
import {createAIAdvisorPicker} from './ai-advisor-picker.ts';
import {normalizeAdvisorModelRef, supportsAdvisorSession} from '../core/ai-advisor-model.ts';
import {scopedReasoning} from '../core/ai-session-reasoning.ts';
import {
    ctxLimitTiersFor, modelSessionWindow, formatTokenAmount, normalizeCtxLimit, reasoningLevelInfo,
} from '../core/ai-config-model.ts';
import {groupCurrentMemberId, effectiveModelsOf} from '../config/ai-account-groups.ts';
import {providerIconTileHtml} from '../core/ai-provider-icons.ts';
import {
    effortBarModel, effortPositionRatio, loadFavoriteKeys, loadRecentKeys, modelRefKey,
    nearestEffortIndex, quotaMeterModel, recordRecentKey, rowEffortBadge, saveFavoriteKeys, toggleFavoriteKey,
} from './ai-model-picker-state.ts';

/**
 * createAIModelPicker 的依赖：会话、账号与模型共用配置层契约。
 *
 * 依赖倒置第 1 步：先让 deps-shape 守卫能看见这个工厂，再做契约收口。
 */
export type AIModelPickerDeps = {
    /** 把上下文上限写到当前会话（会话级，不动模型条目）。 */
    applyCtxLimit: (value: number) => void;
    /** 当前会话（选择器展示 / 勾选的都是「当前会话」的模型）。 */
    currentSession: () => SessionLike | null;
    /** 仅主面板提供会话顾问写口。 */
    advisor?: {isBusy: (id: string) => boolean; persist: () => void};
    /** 面板 DOM 引用表（本模块只用 el.modelChip 作锚点）。 */
    el: AIDomRefs;
    /** 会话当前生效的模型条目（无会话 / 无条目时 null）。 */
    entryOf: (session: SessionLike | null) => AISettingsModelEntry | null;
    /** 状态条 / 提示出口（第二参 true = 错误态）。 */
    flash: AIFlash;
    /** 全量 AI 配置（读 profiles / activeProfileId 与写会话模型）。 */
    getConfig: () => AIAppConfig;
    /** 跳设置页指定标签（无账号时引导去「模型」页）。 */
    openSettings: (page?: string) => void;
    /** 会话的模型引用：{profile, entry}（两者都可能为 null）。 */
    sessionModelRef: (session: SessionLike | null) => {profile: AISettingsProfile | null; entry: AISettingsModelEntry | null};
    /** 给当前会话设置模型的思考强度档位（写会话级覆盖，不动共享模型条目）。 */
    setReasoningLevelFor: (profile: AISettingsProfile, entry: AISettingsModelEntry, level: string) => void;
    /** 切到指定账号下的指定模型条目。 */
    switchModel: (accountId: string, entryId: string) => unknown;
    /** 切到组内某成员（点子账户行）：会话 pin 过去 + 同步组默认成员；不关选择器（圆环原地重画）。 */
    switchGroupMember: (groupId: string, memberId: string) => unknown;
    /** 账号用量快照源（分组头右侧的「最紧」单值）：peek 读缓存，sweep 打开时按节流补查。 */
    usageQuota: () => {
        peek: (accountId: string) => AIUsageSnapshotPort | null;
        sweep?: (profiles: AISettingsProfile[], onChange?: () => void) => void;
    };
    /** 额度补查完成后的宿主回调（刷新 composer 胶囊等）。 */
    onUsageQuotaUpdated?: () => void;
    /** 模型配置表：账号 + 条目一起查（v2 开启时带协议与 catalogPlatform），未命中走模型族默认。 */
    modelCatalog: AISettingsModelCatalogPort;
};

// ===== 模型选择器工厂与开关（createAIModelPicker / closeModelPicker / showModelPicker） =====
export function createAIModelPicker(ctx: AIModelPickerDeps) {
    const el = ctx.el;
    const getConfig = ctx.getConfig;
    const currentSession = ctx.currentSession;
    const entryOf = ctx.entryOf;
    const sessionModelRef = ctx.sessionModelRef;
    const switchModel = ctx.switchModel;
    const switchGroupMember = ctx.switchGroupMember;
    const openSettings = ctx.openSettings;
    const applyCtxLimit = ctx.applyCtxLimit;
    const flash = ctx.flash;
    // 额度外显（可选依赖）：分组头右侧显示余额主句；管线未注入时保持原样
    const usageQuota = typeof ctx.usageQuota === 'function' ? ctx.usageQuota : null;
    const onUsageQuotaUpdated = typeof ctx.onUsageQuotaUpdated === 'function' ? ctx.onUsageQuotaUpdated : null;
    const modelCatalog = ctx.modelCatalog;

    let modelPickerEl: HTMLElement | null = null;
    let quickBarControl: ReturnType<typeof createSegmentedControl> | null = null;
    let filterBarControl: ReturnType<typeof createSegmentedControl> | null = null;
    let effortModeControl: ReturnType<typeof createSegmentedControl> | null = null;
    // 供应商分组折叠态在面板生命周期内保持（重开选择器不丢，搜索时强制展开命中项）
    const collapsedAccounts = new Set<string>();
    // 「自动」态下滑块参考位置停住的位置（切回手动时落回这一档）
    const lastEffortIdx = {main: -1, advisor: -1};
    // 浮层的弹层栈条目（页面级 body 浮层，popover 档）：Esc 与外点关闭都由栈处理
    let modelPickerStackHandle: { dispose: Function } | null = null;

    let refreshAdvisorPage: (() => void) | undefined;
    function closeModelPicker() {
        refreshAdvisorPage = undefined;
        quickBarControl?.destroy();
        quickBarControl = null;
        filterBarControl?.destroy();
        filterBarControl = null;
        effortModeControl?.destroy();
        effortModeControl = null;
        if (modelPickerStackHandle) {
            modelPickerStackHandle.dispose();
            modelPickerStackHandle = null;
        }
        if (modelPickerEl) {
            modelPickerEl.remove();
            modelPickerEl = null;
        }
    }

    function showModelPicker() {
        if (!el.modelChip) return;
        if (modelPickerEl) {
            closeModelPicker();
            return;
        }
        const config = getConfig();
        const owner = currentSession();
        if (!config.profiles.length && !(ctx.advisor && owner?.advisorModelRef && supportsAdvisorSession(owner))) {
            openSettings('models');
            return;
        }
        const rect = el.modelChip.getBoundingClientRect();
        // 选择器展示 / 勾选的都是「当前会话」的模型（各会话独立）。
        // let：切子账户会改会话 pin，重画时（renderList 开头）重算它才能反映新成员。
        let sessionRef = sessionModelRef(currentSession());
        const picker = document.createElement('div');
        picker.className = 'ai-model-picker';
        modelPickerEl = picker;

        // 搜索框与模型设置齿轮并排在同一行，但齿轮在搜索框「外面」——
        // 它是独立动作入口，不是搜索框的一部分（放框内会被误读成搜索选项）。
        const topRow = document.createElement('div');
        topRow.className = 'ai-model-picker-toprow';
        const searchWrap = document.createElement('div');
        searchWrap.className = 'ai-model-picker-searchwrap';
        const searchIco = document.createElement('span');
        searchIco.className = 'ai-model-picker-searchico';
        searchIco.innerHTML = iconSvg('search', 14);
        const search = createInput({
            className: 'ai-model-picker-search',
            placeholder: '搜索模型…',
            spellcheck: false,
        }).control;
        const settingsBtn = document.createElement('button');
        settingsBtn.type = 'button';
        settingsBtn.className = 'ai-model-picker-settings';
        settingsBtn.dataset.tip = '模型设置';
        settingsBtn.setAttribute('aria-label', '模型设置');
        settingsBtn.innerHTML = iconSvg('gear', 14);
        settingsBtn.addEventListener('click', () => {
            closeModelPicker();
            openSettings('models');
        });
        searchWrap.append(searchIco, search);
        topRow.append(searchWrap, settingsBtn);
        // 顾问页共用筛选行、搜索和浮层，但不暴露主模型的配置写口。
        const filterRow = document.createElement('div');
        filterRow.className = 'ai-model-picker-filterrow';
        const filterCount = document.createElement('span');
        filterCount.className = 'ai-model-picker-count';
        type PickerTab = 'all' | 'fav' | 'recent' | 'advisor';
        let activeTab: PickerTab = 'all';
        const advisor = ctx.advisor && createAIAdvisorPicker({
            currentSession, config: getConfig, mainModel: sessionModelRef, modelCatalog,
            isBusy: ctx.advisor.isBusy, persist: ctx.advisor.persist,
            active: () => modelPickerEl === picker && activeTab === 'advisor',
            close: () => { closeModelPicker(); el.modelChip?.focus({preventScroll: true}); },
            refresh: () => refreshAdvisorPage?.(),
        });
        const advisorPage = () => activeTab === 'advisor' ? advisor : undefined;
        const advisorMembers = new Map<string, string>();
        const filterControl = createSegmentedControl(
            [
                {value: 'all', label: '全部'},
                {value: 'fav', label: '收藏'},
                {value: 'recent', label: '最近使用'},
                ...(advisor ? [advisor.tab()] : []),
            ],
            {
                value: activeTab,
                ariaLabel: '模型筛选',
                size: 'sm',
                semantics: 'tabs',
                onChange: (value) => {
                    const wasAdvisor = activeTab === 'advisor';
                    activeTab = value === 'fav' || value === 'recent' || value === 'advisor' ? value : 'all';
                    expandedKey = '';
                    if (wasAdvisor || activeTab === 'advisor') {
                        listBox.scrollTop = 0;
                        search.placeholder = activeTab === 'advisor' ? '搜索顾问模型…' : '搜索模型…';
                        renderLimits();
                    }
                    expandSelectedAccount();
                    renderList();
                    centerSelected();
                },
            },
        );
        filterBarControl = filterControl;
        filterRow.append(filterControl.element, filterCount);
        const listBox = document.createElement('div');
        listBox.className = 'ai-model-picker-list';
        const limitRow = document.createElement('div');
        limitRow.className = 'ai-model-picker-limits';
        picker.append(topRow, filterRow, listBox, limitRow);
        refreshAdvisorPage = () => {
            if (owner !== currentSession() || (advisor && !advisor.valid())) return closeModelPicker();
            if (!advisor) return;
            filterControl.updateItem('advisor', advisor.tab());
            if (activeTab === 'advisor') {
                renderList();
                renderLimits();
            }
        };

        type MemberBlock = {member: AISettingsProfile; entries: AISettingsModelEntry[]};
        let flatItems: HTMLButtonElement[] = [];
        let navIndex = -1;
        // 行内展开的上下文档位条（accountId|entryId）；搜索/切筛选时收起
        let expandedKey = '';
        let favorites = loadFavoriteKeys();
        // 账号分组的展开态：组内成员默认折叠成「当前成员」一行；
        // 搜索时全展开（要能看到所有命中项）。
        const expandedGroups = new Set<string>();
        // 搜索过滤（模型 ID / 账号名 / 备注）：返回该账号命中的模型条目。
        // 模型归分组后组内成员的清单看分组的 models[]（effectiveModelsOf 单点）。
        function entriesOf(account: AISettingsProfile, tokens: string[]) {
            const forAdvisor = !!advisorPage();
            return effectiveModelsOf(getConfig(), account).filter((entry) => {
                if (forAdvisor && (!account.baseURL?.trim() || !entry.model?.trim() ||
                    !normalizeAdvisorModelRef(modelRefKey(account.id, entry.id)))) return false;
                if (!tokens.length) return true;
                const haystack = [entry.model, account.name, entry.note, forAdvisor ? account.provider : ''].join(' ').toLowerCase();
                return tokens.every((token: string) => haystack.includes(token));
            });
        }

        // 分组头右侧的单行额度：窗口百分比给横向细进度条，币种余额只给文字；悬浮看全量行。
        function buildUsageBadge(account: AISettingsProfile) {
            if (!usageQuota) return null;
            const meter = quotaMeterModel(usageQuota().peek(account.id));
            if (!meter) return null;
            const headUsage = document.createElement('span');
            headUsage.className = 'ai-model-picker-usage tone-' + (meter.tone || 'normal')
                + (meter.kind === 'error' ? ' error' : '');
            if (meter.kind === 'percent') {
                if (meter.label) {
                    const lbl = document.createElement('span');
                    lbl.className = 'ai-model-picker-usagelabel';
                    lbl.textContent = meter.label;
                    headUsage.appendChild(lbl);
                }
                headUsage.appendChild(createProgressBar({
                    className: 'ai-model-picker-usagebar', percent: meter.pct,
                }).element);
                const val = document.createElement('span');
                val.className = 'ai-model-picker-usageval';
                val.textContent = meter.value;
                headUsage.appendChild(val);
            } else {
                if (meter.label) {
                    const lbl = document.createElement('span');
                    lbl.className = 'ai-model-picker-usagelabel';
                    lbl.textContent = meter.label;
                    headUsage.appendChild(lbl);
                }
                const val = document.createElement('span');
                val.className = 'ai-model-picker-usageval';
                val.textContent = meter.value;
                headUsage.appendChild(val);
            }
            if (meter.tip) headUsage.dataset.tip = meter.tip;
            return headUsage;
        }

        // 模型行：左侧勾选位 + 原始模型 ID（mono，有备注带备注）+ 右侧非自动强度徽标 / 上下文胶囊 / 星标。
        // flat = true（收藏 / 最近使用平铺）时在 ID 下方补一行供应商名，区分跨账号同名 ID。
        function appendEntryRows(container: HTMLElement, account: AISettingsProfile, entries: AISettingsModelEntry[], flat = false) {
            const page = advisorPage();
            const activeAccountId = (sessionRef.profile && sessionRef.profile.id) || '';
            const activeEntryId = (sessionRef.entry && sessionRef.entry.id) || '';
            for (const entry of entries) {
                const favKey = modelRefKey(account.id, entry.id);
                const isMain = account.id === activeAccountId && entry.id === activeEntryId;
                const isActive = page ? page.selected() === favKey : isMain;
                const isFav = favorites.includes(favKey);
                const item = createMarkerButton({
                    appearance: 'plain',
                    className: 'ai-model-picker-item' + (isActive ? ' active' : '') + (flat ? ' flat' : ''),
                    accessibleName: (account.name || '未命名账号') + ' ' + (entry.model || '未填写模型 ID'),
                });
                item.dataset.key = favKey;
                if (page) {
                    item.dataset.ref = favKey;
                    item.disabled = page.blocked() || isMain;
                    item.setAttribute('aria-pressed', String(isActive));
                    if (isMain) item.dataset.tip = '当前主模型';
                }

                const check = document.createElement('span');
                check.className = 'ai-model-picker-check';
                check.innerHTML = isActive ? iconSvg('check', 14) : '';

                const main = document.createElement('div');
                main.className = 'ai-model-picker-main';
                const nameLine = document.createElement('div');
                nameLine.className = 'ai-model-picker-namerow';
                const name = document.createElement('span');
                name.className = 'ai-model-picker-name';
                name.textContent = entry.model || '（未填写模型 ID）';
                nameLine.appendChild(name);
                // 用户备注小字（有备注才渲染）：模型名右侧的轻量记号，纯偏好不参与请求
                const noteText = String(entry.note || '').trim();
                if (noteText) {
                    const note = document.createElement('span');
                    note.className = 'ai-model-picker-note';
                    note.textContent = noteText;
                    nameLine.appendChild(note);
                }
                main.appendChild(nameLine);
                if (flat) {
                    const sub = document.createElement('div');
                    sub.className = 'ai-model-picker-sub';
                    sub.textContent = account.name || '未命名账号';
                    main.appendChild(sub);
                }

                const side = document.createElement('span');
                side.className = 'ai-model-picker-side';
                // 默认「自动 / 不设」不占列表空间，只有非自动档位才出徽标
                const hit = catalogLookupFor(modelCatalog, account, entry);
                const info = reasoningLevelInfo(account, isActive ? scopedReasoning(page ?? currentSession(), account, entry, hit) : entry, hit);
                const badge = rowEffortBadge(info);
                if (badge) {
                    const effort = document.createElement('span');
                    effort.className = 'ai-model-picker-effort';
                    effort.dataset.tone = badge.tone;
                    effort.textContent = badge.label;
                    side.appendChild(effort);
                }
                // 上下文胶囊：点击在行下展开分段选上下文上限（本次会话级）。
                const baseWindow = entry.contextWindow || 128000;
                const sessionLimit = !page && isActive ? normalizeCtxLimit(currentSession()?.ctxLimit) : 0;
                const win = page ? document.createElement('span') : createButton({
                    appearance: 'plain',
                    className: 'ai-model-picker-ctx',
                    label: formatTokenAmount(modelSessionWindow(entry, sessionLimit)),
                    tip: '选择本次会话的上下文上限',
                    onClick: (e: Event) => {
                        e.stopPropagation();
                        toggleContextQuickBar(account, entry);
                    },
                });
                if (page) {
                    win.className = 'ai-model-picker-ctx';
                    win.textContent = formatTokenAmount(baseWindow);
                } else win.setAttribute('aria-label', '上下文上限');
                const favBtn = createIconButton({
                    icon: 'star',
                    iconSize: 13,
                    appearance: 'plain',
                    accessibleName: isFav ? '取消收藏' : '收藏模型',
                    tip: isFav ? '取消收藏' : '收藏模型',
                    className: 'ai-model-picker-fav' + (isFav ? ' on' : ''),
                    onClick: (e: Event) => {
                        e.stopPropagation();
                        favorites = toggleFavoriteKey(favorites, favKey);
                        saveFavoriteKeys(favorites);
                        renderList();
                    },
                });
                favBtn.setAttribute('aria-pressed', isFav ? 'true' : 'false');
                side.append(win, favBtn);

                item.append(check, main, side);
                item.addEventListener('click', () => {
                    if (page) {
                        page.choose(favKey);
                        if (modelPickerEl === picker && page.selected() === favKey) centerSelected();
                        return;
                    }
                    recordRecentKey(favKey);
                    closeModelPicker();
                    switchModel(account.id, entry.id);
                });
                if (!item.disabled) flatItems.push(item);
                container.appendChild(item);
                // 上下文档位条是 item 的兄弟节点（按钮不能嵌套），展开态单开
                if (!page && favKey === expandedKey) {
                    const bar = buildContextQuickBar(account, entry);
                    if (bar) container.appendChild(bar);
                }
            }
        }

        // 散账号块：紧凑单行吸顶头（左折叠箭头 + 图标 + 名称，右单行额度），点标题折叠 / 展开模型。
        function renderAccountBlock(account: AISettingsProfile, entries: AISettingsModelEntry[], nested: boolean) {
            const collapsed = !search.value.trim() && collapsedAccounts.has(account.id);
            const group = document.createElement('div');
            group.className = 'ai-model-picker-group ai-model-picker-provider'
                + (nested ? ' ai-model-picker-member' : '');
            const head = createMarkerButton({
                appearance: 'plain',
                className: 'ai-model-picker-group-head ai-model-picker-provider-head',
                accessibleName: (account.name || '未命名账号') + (collapsed ? ' 展开模型' : ' 折叠模型'),
            });
            head.setAttribute('aria-expanded', collapsed ? 'false' : 'true');

            const headLeft = document.createElement('span');
            headLeft.className = 'ai-model-picker-headleft';
            const chev = document.createElement('span');
            chev.className = 'ai-model-picker-collapse-chev' + (collapsed ? '' : ' open');
            chev.innerHTML = iconSvg(collapsed ? 'chevron-right' : 'chevron-down', 12);
            const headIcon = document.createElement('span');
            headIcon.className = 'ai-model-picker-headicon';
            headIcon.innerHTML = providerIconTileHtml(account, 14);
            const headName = document.createElement('span');
            headName.className = 'ai-model-picker-provname';
            headName.textContent = account.name || '未命名账号';
            headLeft.append(chev, headIcon, headName);
            if (collapsed) {
                const count = document.createElement('span');
                count.className = 'ai-model-picker-gcount';
                count.textContent = String(entries.length);
                headLeft.appendChild(count);
            }
            head.appendChild(headLeft);
            const usage = buildUsageBadge(account);
            if (usage) head.appendChild(usage);
            head.addEventListener('click', () => {
                if (collapsedAccounts.has(account.id)) collapsedAccounts.delete(account.id);
                else collapsedAccounts.add(account.id);
                renderList();
            });
            group.appendChild(head);
            if (!collapsed) appendEntryRows(group, account, entries);
            return group;
        }

        // 组成员一行：圆环（展开始有）+ 图标 + 名字 + 额度；点一行 = 切到该成员
        //（会话 pin 过去、组默认同步、圆环原地更新，不关选择器）。plain = 折叠态的「当前成员」摘要行，
        // 不出圆环、不可点（下面就是它的模型）。groupId 为空（散账号不进这里）时忽略点击。
        function renderMemberRow(member: AISettingsProfile, selected: boolean, plain: boolean, groupId?: string) {
            const page = advisorPage();
            const row = document.createElement(plain ? 'div' : 'button');
            if (!plain) (row as HTMLButtonElement).type = 'button';
            row.className = 'ai-model-picker-memberrow' + (plain ? ' plain' : '') + (!plain && selected ? ' sel' : '');
            if (!plain) {
                const ring = document.createElement('span');
                ring.className = 'ai-model-picker-ring' + (selected ? ' on' : '');
                ring.setAttribute('aria-hidden', 'true');
                row.appendChild(ring);
            }
            const icon = document.createElement('span');
            icon.className = 'ai-model-picker-headicon';
            icon.innerHTML = providerIconTileHtml(member, 16);
            row.appendChild(icon);
            const name = document.createElement('span');
            name.className = 'ai-model-picker-membername';
            name.textContent = member.name || '未命名账号';
            row.appendChild(name);
            const usage = buildUsageBadge(member);
            if (usage) row.appendChild(usage);
            if (!plain) {
                row.addEventListener('click', () => {
                    // 切到组内该成员：会话 pin 过去、圆环原地更新（弹层不关）。
                    if (!groupId) return;
                    if (page) advisorMembers.set(groupId, member.id);
                    else switchGroupMember(groupId, member.id);
                    renderList();
                });
            }
            return row;
        }

        function appendAdvisorOff(page: NonNullable<typeof advisor>) {
            const checked = !page.selected();
            const button = createMarkerButton({appearance: 'plain', accessibleName: '无',
                className: 'ai-model-picker-item' + (checked ? ' active' : '')});
            button.dataset.ref = '';
            button.disabled = page.blocked();
            button.setAttribute('aria-pressed', String(checked));
            const check = document.createElement('span');
            check.className = 'ai-model-picker-check';
            if (checked) check.innerHTML = iconSvg('check', 14);
            const name = document.createElement('span');
            name.className = 'ai-model-picker-name';
            name.textContent = '无';
            button.append(check, name);
            button.addEventListener('click', () => page.choose(''));
            listBox.appendChild(button);
            if (!button.disabled) flatItems.push(button);
        }

        function renderList() {
            quickBarControl?.destroy();
            quickBarControl = null;
            // 重画前重算会话模型引用：切子账户后会话 pin 已变，圆环 / 高亮要落到新成员上
            sessionRef = sessionModelRef(currentSession());
            const query = search.value.trim().toLowerCase();
            const tokens = query.split(/\s+/).filter(Boolean);
            const prevScroll = listBox.scrollTop;
            const page = advisorPage();
            if (page && !page.valid()) return closeModelPicker();
            const focused = page && listBox.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.ref : undefined;
            listBox.innerHTML = '';
            flatItems = [];
            if (page) appendAdvisorOff(page);
            const config = getConfig();
            const profiles = config.profiles;
            const hasQuery = tokens.length > 0;

            // 平铺视图（收藏 / 最近使用）：不按供应商分组，副标题带供应商名区分同名模型
            if (activeTab === 'fav' || activeTab === 'recent') {
                const byKey = new Map<string, {account: AISettingsProfile; entry: AISettingsModelEntry}>();
                for (const profile of profiles) {
                    if (!profile) continue;
                    for (const entry of entriesOf(profile, tokens)) {
                        const key = modelRefKey(profile.id, entry.id);
                        if (!byKey.has(key)) byKey.set(key, {account: profile, entry});
                    }
                }
                const orderedKeys = activeTab === 'fav' ? favorites : loadRecentKeys();
                const seen = new Set<string>();
                for (const key of orderedKeys) {
                    const hit = byKey.get(key);
                    if (!hit || seen.has(key)) continue;
                    seen.add(key);
                    appendEntryRows(listBox, hit.account, [hit.entry], true);
                }
                filterCount.textContent = hasQuery ? '匹配 ' + flatItems.length : '共 ' + flatItems.length;
                if (!flatItems.length) {
                    listBox.appendChild(renderEmptyState({
                        title: hasQuery ? '没有匹配「' + search.value.trim() + '」的模型'
                            : (activeTab === 'fav' ? '还没有收藏的模型' : '暂无最近使用的模型'),
                        hint: activeTab === 'fav' && !hasQuery ? '点模型右侧的星标即可加入收藏' : '',
                    }));
                }
                navIndex = -1;
                listBox.scrollTop = 0;
                return;
            }

            const matchedTotal = profiles.reduce((sum, p) => sum + (p ? entriesOf(p, tokens).length : 0), 0);
            filterCount.textContent = hasQuery ? '匹配 ' + matchedTotal : '共 ' + matchedTotal;
            const groupMetas = (config.profileGroups || []).filter((g) => g && g.id);
            // 组块：折叠 = 只出「当前成员」一行 + 它的模型；展开 = 列出全部成员（圆环可切换），
            // 下面仍是选中那个成员的模型。搜索时全展开，便于看到所有命中项。
            const activeId = page ? page.target()?.account.id : sessionRef.profile?.id;
            function renderGroupBlock(groupMeta: AIProfileGroup, memberBlocks: MemberBlock[]) {
                const expanded = expandedGroups.has(groupMeta.id) || hasQuery;
                // 组块展示的「当前成员」优先用当前会话自己 pin 的成员（成员选择是会话级的），
                // 会话没 pin / 不在组内时退回组内部选中（currentMemberId）。
                const groupMemberId = groupCurrentMemberId(getConfig(), groupMeta.id);
                const sessionMemberId = memberBlocks.some((b) => b.member.id === activeId) ? activeId : '';
                const previewId = page && advisorMembers.get(groupMeta.id);
                const activeBlock = memberBlocks.find((b) => b.member.id === previewId)
                    || memberBlocks.find((b) => b.member.id === sessionMemberId)
                    || memberBlocks.find((b) => b.member.id === groupMemberId)
                    || memberBlocks[0] || null;
                const block = document.createElement('div');
                block.className = 'ai-model-picker-group ai-model-picker-accountgroup';
                // 组头整条可点：点哪都展开/收起，箭头只是状态指示（放最右）
                const head = document.createElement('button');
                head.type = 'button';
                head.className = 'ai-model-picker-group-head ai-model-picker-accountgroup-head';
                head.setAttribute('aria-expanded', expanded ? 'true' : 'false');
                head.setAttribute('aria-label', (groupMeta.name || '账号分组') + (expanded ? ' 收起成员' : ' 展开成员'));
                const headIcon = document.createElement('span');
                headIcon.className = 'ai-model-picker-headicon';
                headIcon.innerHTML = iconSvg('layers', 14);
                const headName = document.createElement('span');
                headName.className = 'ai-model-picker-gname';
                headName.textContent = groupMeta.name || '账号分组';
                const count = document.createElement('span');
                count.className = 'ai-model-picker-gcount';
                count.textContent = memberBlocks.length + ' 账号';
                const chevron = document.createElement('span');
                chevron.className = 'ai-model-picker-chev' + (expanded ? ' open' : '');
                chevron.innerHTML = iconSvg(expanded ? 'chevron-down' : 'chevron-right', 12);
                head.append(headIcon, headName, count, chevron);
                head.addEventListener('click', () => {
                    if (expandedGroups.has(groupMeta.id)) expandedGroups.delete(groupMeta.id);
                    else expandedGroups.add(groupMeta.id);
                    renderList();
                });
                block.appendChild(head);
                if (!activeBlock) {
                    // 空组：只出组头（可点开 / 加成员），没有可展示的成员
                    const empty = document.createElement('div');
                    empty.className = 'ai-model-picker-empty';
                    empty.textContent = '没有账号';
                    block.appendChild(empty);
                    return block;
                }
                if (expanded) {
                    for (const memberBlock of memberBlocks) {
                        block.appendChild(renderMemberRow(memberBlock.member, memberBlock.member === activeBlock.member, false, groupMeta.id));
                    }
                    const divider = document.createElement('div');
                    divider.className = 'ai-model-picker-sep';
                    block.appendChild(divider);
                } else {
                    block.appendChild(renderMemberRow(activeBlock.member, false, true));
                }
                appendEntryRows(block, activeBlock.member, activeBlock.entries);
                return block;
            }
            // 顺序真源 = profiles 数组：分组作为整块锚在该组第一个成员的位置，
            // 散账号就在它自己的位置上（不再把分组一律顶到最上面）。
            const renderedGroups = new Set<string>();
            const groupBlocks = new Map<string, {meta: AIProfileGroup; blocks: MemberBlock[]}>();
            for (const groupMeta of groupMetas) {
                const blocks = profiles
                    .filter((p) => p && p.groupId === groupMeta.id)
                    .map((member) => ({member, entries: entriesOf(member, tokens)}))
                    .filter((block) => block.entries.length);
                if (blocks.length) groupBlocks.set(groupMeta.id, {meta: groupMeta, blocks});
            }
            for (const profile of profiles) {
                const gid = String((profile && profile.groupId) || '');
                const memberBlocks = gid ? groupBlocks.get(gid) : null;
                if (memberBlocks) {
                    if (renderedGroups.has(gid)) continue;
                    renderedGroups.add(gid);
                    listBox.appendChild(renderGroupBlock(memberBlocks.meta, memberBlocks.blocks));
                    continue;
                }
                // 组内成员但该组没有命中（搜索过滤）：直接跳过，别降级成散账号
                if (gid && groupMetas.some((g) => g.id === gid)) continue;
                const entries = entriesOf(profile, tokens);
                if (!entries.length) continue;
                listBox.appendChild(renderAccountBlock(profile, entries, false));
            }
            // 空组（没有成员或全部未命中）：排在最后，仍可点头展开 / 加成员
            for (const groupMeta of groupMetas) {
                if (renderedGroups.has(groupMeta.id)) continue;
                if (groupBlocks.has(groupMeta.id)) continue;
                const members = profiles.filter((p) => p && p.groupId === groupMeta.id);
                if (!members.length) listBox.appendChild(renderGroupBlock(groupMeta, []));
            }
            if (!listBox.children.length || (page && !matchedTotal)) {
                listBox.appendChild(renderEmptyState({
                    title: query ? '没有匹配「' + search.value.trim() + '」的模型' : '还没有模型',
                }));
            }
            navIndex = -1;
            listBox.scrollTop = Math.min(prevScroll, listBox.scrollHeight);
            if (focused !== undefined) flatItems.find(item => item.dataset.ref === focused)?.focus({preventScroll: true});
        }

        // 0 继承模型默认档，保留显式用满窗口的选项。
        function contextStepsFor(entry: AISettingsModelEntry) {
            const base = (entry && entry.contextWindow) || 128000;
            const currentLimit = normalizeCtxLimit(currentSession()?.ctxLimit);
            const tiers = ctxLimitTiersFor(base, currentLimit);
            const steps = tiers.map((tier) => ({
                value: String(tier),
                label: formatTokenAmount(tier),
            }));
            const inherited = modelSessionWindow(entry);
            if (inherited < base) steps.push({value: String(base), label: formatTokenAmount(base)});
            if (steps.length) steps.push({value: '0', label: formatTokenAmount(inherited) + '·默认'});
            return {steps, currentLimit};
        }

        // 展开 / 收起某模型行下的上下文档位条（同弹层内只开一个）
        function toggleContextQuickBar(account: AISettingsProfile, entry: AISettingsModelEntry) {
            const key = account.id + '|' + entry.id;
            if (expandedKey === key) {
                expandedKey = '';
                renderList();
                return;
            }
            const {steps} = contextStepsFor(entry);
            if (!steps.length) {
                flash((entry.model || '该模型') + '没有可选的上下文档位');
                return;
            }
            expandedKey = key;
            renderList();
            const bar = listBox.querySelector('.ai-model-picker-quick');
            if (bar && bar.scrollIntoView) bar.scrollIntoView({block: 'nearest'});
        }

        // 上下文容量档位条：选项与写回由模型选择器定义，通用组件只负责分段渲染。
        function buildContextQuickBar(account: AISettingsProfile, entry: AISettingsModelEntry) {
            const {steps, currentLimit} = contextStepsFor(entry);
            if (!steps.length) return null;
            const selected = currentLimit > 0 && steps.some((step) => step.value === String(currentLimit))
                ? String(currentLimit)
                : '0';
            const bar = document.createElement('div');
            bar.className = 'ai-model-picker-quick';
            const control = createSegmentedControl(
                steps,
                {
                    value: selected,
                    ariaLabel: '上下文上限',
                    size: 'sm',
                    block: true,
                    semantics: 'radio',
                    onChange: (value) => {
                        applyCtxLimit(Number(value) || 0);
                        expandedKey = account.id + '|' + entry.id;
                        renderList();
                    },
                },
            );
            bar.appendChild(control.element);
            quickBarControl = control;
            return bar;
        }

        function setNav(next: number) {
            if (!flatItems.length) return;
            navIndex = (next + flatItems.length) % flatItems.length;
            flatItems.forEach((item, index) => item.classList.toggle('nav', index === navIndex));
            const target = flatItems[navIndex];
            if (target && target.scrollIntoView) target.scrollIntoView({block: 'nearest'});
        }

        // 底部思考强度：「自动 / 手动」分段控件切模式；滑杆按像素连续跟手，松手才吸附并写回。
        // 默认自动（不发送推理参数），由 reasoningLevelInfo 归一；写回仍走 setReasoningLevelFor
        // （会话级覆盖：各会话独立，首行右侧 ↺ 清掉覆盖回到「跟随模型设置」即模型条目默认档）。
        function renderLimits() {
            effortModeControl?.destroy();
            effortModeControl = null;
            limitRow.innerHTML = '';
            const page = advisorPage();
            const session = page ?? currentSession();
            const target = page?.target();
            const main = sessionModelRef(currentSession());
            const profile = page ? target?.account : main.profile;
            const entry = page ? target?.entry : main.entry;
            if (!session || !entry || !profile || page?.blocked()) {
                limitRow.style.display = 'none';
                return;
            }
            const role = page ? 'advisor' : 'main';
            const setReasoningLevelFor = (profile: AISettingsProfile, entry: AISettingsModelEntry, level: string) => {
                if (page) return page.setReasoningLevelFor(profile, entry, level);
                ctx.setReasoningLevelFor(profile, entry, level);
                return true;
            };
            const activeProfile = profile;
            const activeEntry = entry;
            const readInfo = () => {
                const hit = catalogLookupFor(modelCatalog, activeProfile, activeEntry);
                return reasoningLevelInfo(activeProfile, scopedReasoning(session, activeProfile, activeEntry, hit), hit);
            };
            const info = readInfo();
            const model = effortBarModel(info, lastEffortIdx[role]);
            if (!model.stops.length) {
                // 没有可选档位的模型（effort 不可用且不可关）通常整行隐藏；但会话带着旧覆盖时
                // 仍要露出清除入口，否则过期覆盖没有出口。
                limitRow.style.display = session.reasoningOverride ? '' : 'none';
                if (session.reasoningOverride) limitRow.appendChild(createButton({
                    appearance: 'plain', label: '跟随模型设置', className: 'ai-model-picker-effort-clear', onClick: () => {
                        if (setReasoningLevelFor(activeProfile, activeEntry, '') === false) return;
                        renderList();
                        renderLimits();
                    },
                }));
                return;
            }
            limitRow.style.display = '';
            if (!model.isAuto) lastEffortIdx[role] = model.index;

            const len = model.stops.length;
            let currentIndex = model.index;
            let currentIsAuto = model.isAuto;
            let dragging = false;
            let skipNextChange = false;

            const head = document.createElement('div');
            head.className = 'ai-model-picker-effort-head';
            const label = document.createElement('span');
            label.className = 'ai-model-picker-limits-label';
            label.textContent = '思考强度';
            const valueLabel = document.createElement('span');
            valueLabel.className = 'ai-model-picker-effort-value';
            const headLeft = document.createElement('div');
            headLeft.className = 'ai-model-picker-effort-title';
            headLeft.append(label, valueLabel);

            // 当前档位由首行「思考强度」右侧小读数与底部高亮刻度共同提示，不再放中间大号读数区。
            const body = document.createElement('div');
            body.className = 'ai-model-picker-effort-body' + (model.isAuto ? ' is-auto' : '');
            const followLabel = reasoningLevelInfo(activeProfile, activeEntry, catalogLookupFor(modelCatalog, activeProfile, activeEntry)).label;
            // 重置 = 清掉本会话的思考强度覆盖，回到「跟随模型设置」（模型条目默认档）；
            // 无覆盖时不显示，避免点了没反应的按钮。
            const resetBtn = createIconButton({
                icon: 'refresh',
                iconSize: 14,
                appearance: 'plain',
                accessibleName: '跟随模型设置',
                tip: '跟随模型设置（' + followLabel + '）',
                className: 'ai-model-picker-effort-reset',
                onClick: () => {
                    if (setReasoningLevelFor(activeProfile, activeEntry, '') === false) return;
                    flash((activeEntry.model || '未命名模型') + ' 思考强度已跟随模型设置：' + followLabel);
                    renderList();
                    renderLimits();
                },
            });
            const syncReset = () => { resetBtn.hidden = !session.reasoningOverride; };
            const headRight = document.createElement('div');
            headRight.className = 'ai-model-picker-effort-actions';
            headRight.appendChild(resetBtn);

            const sliderWrap = document.createElement('div');
            sliderWrap.className = 'ai-model-picker-slider-wrap' + (model.stops.length <= 1 ? ' is-disabled' : '');
            const trackEl = document.createElement('div');
            trackEl.className = 'ai-model-picker-effort-track';
            trackEl.setAttribute('aria-hidden', 'true');
            const railEl = document.createElement('div');
            railEl.className = 'ai-model-picker-effort-rail';
            const fillEl = document.createElement('span');
            fillEl.className = 'ai-model-picker-effort-fill';

            const dotsEl = document.createElement('div');
            dotsEl.className = 'ai-model-picker-effort-dots';
            dotsEl.setAttribute('aria-hidden', 'true');
            const dotNodes: HTMLSpanElement[] = [];
            model.stops.forEach((_, i) => {
                const dot = document.createElement('span');
                dot.style.left = (effortPositionRatio(i, len) * 100).toFixed(4) + '%';
                dotsEl.appendChild(dot);
                dotNodes.push(dot);
            });

            const thumbEl = document.createElement('div');
            thumbEl.className = 'ai-model-picker-effort-thumb';
            thumbEl.setAttribute('aria-hidden', 'true');

            let modeControl: ReturnType<typeof createSegmentedControl> | null = null;
            const paintPreview = (position: number) => {
                const maxPos = model.stops.length - 1;
                const pos = Math.min(maxPos, Math.max(0, Number.isFinite(position) ? position : currentIndex));
                const idx = nearestEffortIndex(pos, len);
                const pct = (effortPositionRatio(pos, len) * 100).toFixed(3) + '%';
                sliderWrap.classList.remove('is-snapping');
                body.classList.remove('is-auto');
                fillEl.style.width = pct;
                thumbEl.style.left = pct;
                valueLabel.textContent = model.stops[idx].label;
                valueLabel.classList.remove('is-auto');
                headLeft.dataset.tip = '松手吸附到「' + model.stops[idx].label + '」（档位 ' + (idx + 1) + ' / ' + len + '）';
                syncReset();
                modeControl?.setValue('manual');
                dotNodes.forEach((dot, i) => dot.classList.toggle('passed', i <= idx));
                tickNodes.forEach((tick, i) => {
                    tick.classList.toggle('active', i === idx);
                    tick.setAttribute('aria-pressed', i === idx ? 'true' : 'false');
                });
                slider.control.setAttribute('aria-valuetext', model.stops[idx].label);
            };

            // step 用 0.001 避开原生整数 step=1 的逐段跳动；拖动只改视觉，onChange / pointerup 才落档。
            const slider = createSlider({
                min: 0,
                max: len - 1,
                step: 0.001,
                value: model.index,
                showValue: false,
                className: 'ai-model-picker-slider',
                rangeClassName: 'opt-range ai-model-picker-range',
                onInput: (v: number) => {
                    dragging = true;
                    paintPreview(v);
                },
                onChange: (v: number) => {
                    if (skipNextChange) {
                        skipNextChange = false;
                        return;
                    }
                    commitPosition(v);
                },
            });
            slider.control.setAttribute('aria-label', '思考强度');
            if (len <= 1) slider.control.disabled = true;

            trackEl.appendChild(fillEl);
            railEl.append(dotsEl, thumbEl);
            sliderWrap.append(trackEl, railEl, slider.element);

            const ticks = document.createElement('div');
            ticks.className = 'ai-model-picker-effort-ticks';
            const tickNodes: HTMLButtonElement[] = [];
            model.stops.forEach((stop, i) => {
                const tick = createButton({
                    label: stop.label,
                    appearance: 'plain',
                    className: 'ai-model-picker-effort-tick',
                    disabled: len <= 1,
                    onClick: () => commitStopIndex(i),
                });
                tick.style.left = (effortPositionRatio(i, len) * 100).toFixed(4) + '%';
                tick.setAttribute('aria-label', '思考强度 ' + stop.label);
                ticks.appendChild(tick);
                tickNodes.push(tick);
            });
            body.append(sliderWrap, ticks);

            function applyLevel(level: string) {
                const current = readInfo();
                if (current.value === level) return;
                if (setReasoningLevelFor(activeProfile, activeEntry, level) === false) return;
                syncReset();
                const nextLabel = readInfo().label;
                flash('已更新 ' + (activeEntry.model || '未命名模型') + ' 思考强度：' + nextLabel);
                renderList();
            }

            function paintStop(rawIndex: number, autoMode: boolean, animate: boolean) {
                const idx = nearestEffortIndex(rawIndex, len);
                if (animate) {
                    sliderWrap.classList.remove('is-snapping');
                    void sliderWrap.offsetWidth;
                    sliderWrap.classList.add('is-snapping');
                } else {
                    sliderWrap.classList.remove('is-snapping');
                }
                slider.setValue(idx);
                body.classList.toggle('is-auto', autoMode);
                const pct = (effortPositionRatio(idx, len) * 100).toFixed(3) + '%';
                fillEl.style.width = pct;
                thumbEl.style.left = pct;
                valueLabel.textContent = autoMode ? model.autoLabel : model.stops[idx].label;
                valueLabel.classList.toggle('is-auto', autoMode);
                headLeft.dataset.tip = autoMode
                    ? '按任务自动匹配，不固定档位'
                    : (model.stops[idx].label + ' · 档位 ' + (idx + 1) + ' / ' + len);
                syncReset();
                modeControl?.setValue(autoMode ? 'auto' : 'manual');
                dotNodes.forEach((dot, i) => dot.classList.toggle('passed', !autoMode && i <= idx));
                tickNodes.forEach((tick, i) => {
                    const active = !autoMode && i === idx;
                    tick.classList.toggle('active', active);
                    tick.setAttribute('aria-pressed', active ? 'true' : 'false');
                });
                slider.control.setAttribute('aria-valuetext', autoMode
                    ? (model.autoLabel + '（参考 ' + model.stops[idx].label + '）')
                    : model.stops[idx].label);
            }

            function commitStopIndex(rawIndex: number) {
                const idx = nearestEffortIndex(rawIndex, len);
                dragging = false;
                currentIndex = idx;
                currentIsAuto = false;
                lastEffortIdx[role] = idx;
                paintStop(idx, false, true);
                applyLevel(model.stops[idx].value);
            }

            function commitPosition(position: number) {
                commitStopIndex(nearestEffortIndex(position, len));
            }

            function applyAuto() {
                dragging = false;
                currentIsAuto = true;
                lastEffortIdx[role] = currentIndex;
                paintStop(currentIndex, true, true);
                applyLevel('auto');
            }

            if (model.canAuto) {
                modeControl = createSegmentedControl([
                    {value: 'auto', label: model.autoLabel},
                    {value: 'manual', label: '手动'},
                ], {
                    value: model.isAuto ? 'auto' : 'manual',
                    size: 'sm',
                    semantics: 'radio',
                    ariaLabel: '思考模式',
                    className: 'ai-model-picker-effort-mode',
                    onChange: (value: string) => {
                        if (value === 'auto') applyAuto();
                        else commitStopIndex(currentIndex);
                    },
                });
                headRight.appendChild(modeControl.element);
                effortModeControl = modeControl;
            }
            head.append(headLeft, headRight);

            slider.control.addEventListener('pointerdown', (e) => {
                if (slider.control.disabled || e.button !== 0) return;
                dragging = true;
                skipNextChange = false;
                const current = Number.parseFloat(slider.control.value);
                paintPreview(Number.isFinite(current) ? current : currentIndex);
            });
            slider.control.addEventListener('pointerup', () => {
                if (!dragging) return;
                skipNextChange = true;
                commitPosition(Number.parseFloat(slider.control.value));
                setTimeout(() => { skipNextChange = false; }, 0);
            });
            slider.control.addEventListener('pointercancel', () => {
                if (!dragging) return;
                dragging = false;
                skipNextChange = true;
                paintStop(currentIndex, currentIsAuto, true);
            });
            slider.control.addEventListener('keydown', (e) => {
                const base = nearestEffortIndex(Number.parseFloat(slider.control.value), len);
                let next: number | null = null;
                if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = Math.max(0, base - 1);
                if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = Math.min(len - 1, base + 1);
                if (e.key === 'Home') next = 0;
                if (e.key === 'End') next = len - 1;
                if (next !== null) {
                    e.preventDefault();
                    skipNextChange = false;
                    commitStopIndex(next);
                }
            });

            paintStop(model.index, model.isAuto, false);
            limitRow.append(head, body);
        }

        search.addEventListener('input', () => {
            expandedKey = '';
            renderList();
        });
        search.addEventListener('keydown', (e) => {
            if (isComposingKey(e)) return;
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                setNav(navIndex < 0 ? 0 : navIndex + 1);
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setNav(navIndex < 0 ? flatItems.length - 1 : navIndex - 1);
            } else if (e.key === 'Enter') {
                e.preventDefault();
                // 顾问首行是「无」：仅显式导航到它才清空，搜索回车只选唯一可用模型。
                if (activeTab === 'advisor' && navIndex < 0) {
                    if (search.value.trim() && flatItems.length === 2) flatItems[1].click();
                    return;
                }
                const target = flatItems[navIndex >= 0 ? navIndex : 0];
                if (target) target.click();
            }
            // Esc 不在这里处理：浮层已进全局弹层栈，栈按层序关
        });

        function expandSelectedAccount() {
            const page = advisorPage();
            const account = page ? page.target()?.account : sessionModelRef(currentSession()).profile;
            if (account) collapsedAccounts.delete(account.id);
            if (page) advisorMembers.clear();
        }

        function centerSelected() {
            const row = listBox.querySelector<HTMLElement>('.ai-model-picker-item.active');
            if (!row || !listBox.clientHeight) return;
            const bounds = row.getBoundingClientRect();
            listBox.scrollTop += bounds.top - listBox.getBoundingClientRect().top + (bounds.height - listBox.clientHeight) / 2;
        }

        expandSelectedAccount();
        renderList();
        renderLimits();
        // 打开时对开启额度查询的账号补查一次：选择器只 peek 缓存，而缓存只在设置页 /
        // 轮末刷新——登录前落盘的错误快照（如「没有 OAuth 登录凭据」）会一直挂在成员行上。
        // sweep 自带 autoIntervalMin 节流与凭据类失败的短冷却，不会每次打开都打请求。
        const quota = usageQuota ? usageQuota() : null;
        if (quota && typeof quota.sweep === 'function') {
            const enabled = getConfig().profiles.filter((p) => p && p.usage && p.usage.enabled === true);
            if (enabled.length) {
                quota.sweep(enabled, () => {
                    if (modelPickerEl) renderList();
                    if (onUsageQuotaUpdated) onUsageQuotaUpdated();
                });
            }
        }
        document.body.appendChild(picker);
        picker.style.visibility = 'hidden';
        const width = Math.min(420, window.innerWidth - 16);
        picker.style.width = width + 'px';
        // 锁定打开时的高度：搜索过滤只重建列表内容，弹层高度不再随结果条数变化。
        // 列表自身 flex:1 + min-height:0 + overflow:auto，内容变少时留白、变多时内部滚动。
        // 放置侧取上/下可用空间更大的一侧，并把高度夹进该侧空间（chip 靠屏幕边时收高度而非伸出视口）。
        const margin = 8;
        const naturalHeight = picker.offsetHeight;
        const spaceUp = rect.top - margin;
        const spaceDown = window.innerHeight - rect.bottom - margin;
        const placeUp = spaceUp >= spaceDown;
        const avail = Math.max(placeUp ? spaceUp : spaceDown, 0);
        const height = Math.min(naturalHeight, Math.max(avail, 120));
        picker.style.height = height + 'px';
        const rawTop = placeUp ? rect.top - height - margin : rect.bottom + margin;
        const top = Math.max(margin, Math.min(rawTop, window.innerHeight - height - margin));
        picker.style.left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin)) + 'px';
        picker.style.top = top + 'px';
        centerSelected();
        picker.style.visibility = '';
        search.focus();
        if (modelPickerStackHandle) modelPickerStackHandle.dispose();
        modelPickerStackHandle = overlayStack.open({
            id: 'ai-model-picker', kind: 'popover', el: picker,
            closeOnOutsideClick: true, anchors: [el.modelChip],
            onClose: () => { closeModelPicker(); return true; },
        });
    }

    // 子视图只复用目录、配额和弹层，不使用主会话的配置写入口。
    function forSession(button:HTMLButtonElement, ports:Pick<AIModelPickerDeps, 'currentSession'|
        'switchModel'|'switchGroupMember'|'applyCtxLimit'|'setReasoningLevelFor'>):
        {showModelPicker:()=>void;closeModelPicker:()=>void} {
        return createAIModelPicker({...ctx,...ports,el:{modelChip:button} as AIDomRefs});
    }
    return {showModelPicker, closeModelPicker, forSession, refreshAdvisor: () => refreshAdvisorPage?.()};
}
