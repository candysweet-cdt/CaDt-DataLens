// ai-model-picker.js：双层级模型选择器（搜索 + 按账号分组 + 行内思考等级 + 会话上下文上限）。
// 方案 M1 从 ai-panel.js 逐字搬入（docs/finished-plans/side-chat-tab.md §7.4）。
// 状态自持（弹层节点与文档监听器）；配置 / 会话 / 动作经 ctx 注入，档位与窗口计算
// 直接复用 ai-config-model.js 的纯函数（单一来源）。
import {iconSvg} from '../../core/icons.ts';
import {overlayStack} from '../../core/ui/overlay-stack.ts';
import {createInput} from '../../core/ui/form-controls.ts';
import {createSegmentedControl} from '../../core/ui/segmented-control.ts';
import type {AIAppConfig, AIFlash, SessionLike} from '../core/ai-contract-types.ts';
import type {AIDomRefs} from '../panel/ai-dom-refs.ts';
import type {AISettingsModelEntry, AISettingsProfile, AIUsageSnapshotPort} from './ai-settings-shapes.ts';
import {ctxLimitTiersFor, formatTokenAmount, normalizeCtxLimit, reasoningLevelInfo} from '../core/ai-config-model.ts';
import {groupCurrentMemberId, effectiveModelsOf} from '../config/ai-account-groups.ts';
import {providerIconTileHtml} from '../core/ai-provider-icons.ts';
import {formatUsageCompactText, usageTightSummary} from '../usage/ai-usage-quota.ts';

/**
 * createAIModelPicker 的依赖（由模块内实际用法反推，值类型暂标 any）。
 *
 * 依赖倒置第 1 步：先让 deps-shape 守卫能看见这个工厂，再做契约收口。
 */
export type AIModelPickerDeps = {
    /** 把上下文上限写到当前会话（会话级，不动模型条目）。 */
    applyCtxLimit: (value: number) => void;
    /** 当前会话（选择器展示 / 勾选的都是「当前会话」的模型）。 */
    currentSession: () => SessionLike | null;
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
    /** 给某条模型设置推理强度档位。 */
    setReasoningLevelFor: (profile: AISettingsProfile, entry: AISettingsModelEntry, level: string) => void;
    /** 切到指定账号下的指定模型条目。 */
    switchModel: (accountId: string, entryId: string) => unknown;
    /** 切到组内某成员（点子账户行）：会话 pin 过去 + 同步组默认成员；不关选择器（圆环原地重画）。 */
    switchGroupMember: (groupId: string, memberId: string) => unknown;
    /** 账号用量快照源（分组头右侧的「最紧」单值）：peek 取缓存，不触发查询。 */
    usageQuota: () => {peek: (accountId: string) => AIUsageSnapshotPort | null};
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
    const setReasoningLevelFor = ctx.setReasoningLevelFor;
    const applyCtxLimit = ctx.applyCtxLimit;
    const flash = ctx.flash;
    // 额度外显（可选依赖）：分组头右侧显示余额主句；管线未注入时保持原样
    const usageQuota = typeof ctx.usageQuota === 'function' ? ctx.usageQuota : null;

    let modelPickerEl: HTMLElement | null = null;
    let quickBarControl: ReturnType<typeof createSegmentedControl> | null = null;
    // 浮层的弹层栈条目（页面级 body 浮层，popover 档）：Esc 与外点关闭都由栈处理
    let modelPickerStackHandle: { dispose: Function } | null = null;

    function closeModelPicker() {
        quickBarControl?.destroy();
        quickBarControl = null;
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
        if (!config.profiles.length) {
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
        const listBox = document.createElement('div');
        listBox.className = 'ai-model-picker-list';
        const limitRow = document.createElement('div');
        limitRow.className = 'ai-model-picker-limits';
        picker.append(topRow, listBox, limitRow);

        let flatItems: any[] = [];
        let navIndex = -1;
        // 行内展开的思考等级档位条（accountId|entryId）；搜索重建列表时收起
        let expandedKey = '';
        // 账号分组的展开态：组内成员默认折叠成「当前成员」一行；
        // 搜索时全展开（要能看到所有命中项）。散账号（不属于任何组）永远直接展示。
        const expandedGroups = new Set<string>();
        // 搜索过滤（备注也进搜索，与旧口径一致）：返回该账号命中的模型条目。
        // 模型归分组后组内成员的清单看分组的 models[]（effectiveModelsOf 单点）。
        function entriesOf(account: AISettingsProfile, tokens: string[]) {
            return effectiveModelsOf(getConfig(), account).filter((entry: any) => {
                if (!tokens.length) return true;
                const haystack = ((entry.model || '') + ' ' + (account.name || '') + ' ' + (entry.note || '')).toLowerCase();
                return tokens.every((token: string) => haystack.includes(token));
            });
        }

        // 额度单值徽标：开启了查询的账号显示「最紧」那一档（显示规范 v1），悬浮看全量行
        function buildUsageBadge(account: AISettingsProfile) {
            if (!usageQuota) return null;
            const snapshot = usageQuota().peek(account.id);
            if (!snapshot || (snapshot.state !== 'error' && !(snapshot.items || []).length)) return null;
            const headUsage = document.createElement('span');
            headUsage.className = 'ai-model-picker-usage' + (snapshot.state === 'error' ? ' error' : '');
            const tight = snapshot.state === 'error' ? null : usageTightSummary(snapshot);
            if (tight) {
                if (tight.label) headUsage.appendChild(document.createTextNode(tight.label));
                const value = document.createElement('b');
                value.className = 'ai-usage-value' + (tight.tone ? ' tone-' + tight.tone : '');
                value.textContent = tight.value;
                headUsage.appendChild(value);
            } else {
                headUsage.textContent = snapshot.state === 'error' ? (snapshot.error || '查询失败') : '';
            }
            // 悬浮提示给全量行（全部窗口 + 倒计时）；与单值相同时（币种）不挂
            const full = snapshot.state === 'error' ? '' : formatUsageCompactText(snapshot);
            if (full && full !== headUsage.textContent) headUsage.dataset.tip = full;
            else delete headUsage.dataset.tip;
            return headUsage;
        }

        // 模型行（账号块 / 组块共用）：名称 + 备注 + 思考等级 + 窗口 + 勾选
        function appendEntryRows(container: HTMLElement, account: AISettingsProfile, entries: any[]) {
            const activeAccountId = (sessionRef.profile && sessionRef.profile.id) || '';
            const activeEntryId = (sessionRef.entry && sessionRef.entry.id) || '';
            for (const entry of entries) {
                const isActive = account.id === activeAccountId && entry.id === activeEntryId;
                const item = document.createElement('button');
                item.type = 'button';
                item.className = 'ai-model-picker-item' + (isActive ? ' active' : '');
                const name = document.createElement('span');
                name.className = 'ai-model-picker-name';
                name.textContent = entry.model || '（未填写模型 ID）';
                // 用户备注小字（有备注才渲染）：模型名右侧的轻量记号，纯偏好不参与请求
                const noteText = String(entry.note || '').trim();
                let note: HTMLElement | null = null;
                if (noteText) {
                    note = document.createElement('span');
                    note.className = 'ai-model-picker-note';
                    note.textContent = noteText;
                }
                // 思考等级徽标：每个模型条目自己的等级（分色见 --ai-lv-*），
                // 点击在行下展开档位条直接改该模型 —— 弹层不关，可连续配置多个
                const info = reasoningLevelInfo(account, entry);
                const effort = document.createElement('button');
                effort.type = 'button';
                effort.className = 'ai-model-picker-effort';
                effort.dataset.tone = info.tone;
                effort.textContent = info.label;
                effort.addEventListener('click', (e: any) => {
                    e.stopPropagation();
                    toggleQuickBar(account, entry);
                });
                const win = document.createElement('span');
                win.className = 'ai-model-picker-win';
                win.textContent = formatTokenAmount(entry.contextWindow || 128000);
                const check = document.createElement('span');
                check.className = 'ai-model-picker-check';
                check.innerHTML = isActive ? iconSvg('check', 14) : '';
                item.append(...(note ? [name, note, effort, win, check] : [name, effort, win, check]));
                item.addEventListener('click', () => {
                    closeModelPicker();
                    switchModel(account.id, entry.id);
                });
                flatItems.push(item);
                container.appendChild(item);
                // 档位条是 item 的兄弟节点（按钮不能嵌套），展开态单开
                if (account.id + '|' + entry.id === expandedKey) container.appendChild(buildQuickBar(account, entry));
            }
        }

        // 一个账号块（散账号用）：头 = provider 图标 + 名称 + 额度外显；下面是模型行。
        function renderAccountBlock(account: AISettingsProfile, entries: any[], nested: boolean) {
            const group = document.createElement('div');
            group.className = 'ai-model-picker-group' + (nested ? ' ai-model-picker-member' : '');
            const head = document.createElement('div');
            head.className = 'ai-model-picker-group-head';
            const headIcon = document.createElement('span');
            headIcon.className = 'ai-model-picker-headicon';
            headIcon.innerHTML = providerIconTileHtml(account, 16);
            head.appendChild(headIcon);
            const headName = document.createElement('span');
            headName.textContent = account.name || '未命名账号';
            head.append(headName);
            const usage = buildUsageBadge(account);
            if (usage) head.appendChild(usage);
            group.appendChild(head);
            appendEntryRows(group, account, entries);
            return group;
        }

        // 组成员一行：圆环（展开始有）+ 图标 + 名字 + 额度；点一行 = 切到该成员
        //（会话 pin 过去、组默认同步、圆环原地更新，不关选择器）。plain = 折叠态的「当前成员」摘要行，
        // 不出圆环、不可点（下面就是它的模型）。groupId 为空（散账号不进这里）时忽略点击。
        function renderMemberRow(member: AISettingsProfile, selected: boolean, plain: boolean, groupId?: string) {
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
                    switchGroupMember(groupId, member.id);
                    renderList();
                });
            }
            return row;
        }

        function renderList() {
            quickBarControl?.destroy();
            quickBarControl = null;
            // 重画前重算会话模型引用：切子账户后会话 pin 已变，圆环 / 高亮要落到新成员上
            sessionRef = sessionModelRef(currentSession());
            const query = search.value.trim().toLowerCase();
            const tokens = query.split(/\s+/).filter(Boolean);
            listBox.innerHTML = '';
            flatItems = [];
            const config = getConfig();
            const profiles = config.profiles as AISettingsProfile[];
            // 契约里 profiles 是 unknown[]（normalizeProfile 返回 any），按本域账号投影断言
            const hasQuery = tokens.length > 0;
            const groupMetas = ((config.profileGroups || []) as any[]).filter((g: any) => g && g.id);
            // 组块：折叠 = 只出「当前成员」一行 + 它的模型；展开 = 列出全部成员（圆环可切换），
            // 下面仍是选中那个成员的模型。搜索时全展开，便于看到所有命中项。
            const activeId = (sessionRef.profile && sessionRef.profile.id) || '';
            function renderGroupBlock(groupMeta: any, memberBlocks: any[]) {
                const expanded = expandedGroups.has(groupMeta.id) || hasQuery;
                // 组块展示的「当前成员」优先用当前会话自己 pin 的成员（成员选择是会话级的），
                // 会话没 pin / 不在组内时退回组内部选中（currentMemberId）。
                const groupMemberId = groupCurrentMemberId(getConfig(), groupMeta.id);
                const sessionMemberId = memberBlocks.some((b: any) => b.member.id === activeId) ? activeId : '';
                const activeBlock = memberBlocks.find((b: any) => b.member.id === sessionMemberId)
                    || memberBlocks.find((b: any) => b.member.id === groupMemberId)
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
            const groupBlocks = new Map<string, any[]>();
            for (const groupMeta of groupMetas) {
                const blocks = profiles
                    .filter((p: any) => p && p.groupId === groupMeta.id)
                    .map((member: any) => ({member, entries: entriesOf(member, tokens)}))
                    .filter((block: any) => block.entries.length);
                if (blocks.length) groupBlocks.set(groupMeta.id, blocks);
            }
            for (const profile of profiles) {
                const gid = String((profile && (profile as any).groupId) || '');
                const memberBlocks = gid ? groupBlocks.get(gid) : null;
                if (memberBlocks) {
                    if (renderedGroups.has(gid)) continue;
                    renderedGroups.add(gid);
                    listBox.appendChild(renderGroupBlock(groupMetas.find((g: any) => g.id === gid), memberBlocks));
                    continue;
                }
                // 组内成员但该组没有命中（搜索过滤）：直接跳过，别降级成散账号
                if (gid && groupMetas.some((g: any) => g.id === gid)) continue;
                const entries = entriesOf(profile, tokens);
                if (!entries.length) continue;
                listBox.appendChild(renderAccountBlock(profile, entries, false));
            }
            // 空组（没有成员或全部未命中）：排在最后，仍可点头展开 / 加成员
            for (const groupMeta of groupMetas) {
                if (renderedGroups.has(groupMeta.id)) continue;
                if (groupBlocks.has(groupMeta.id)) continue;
                const members = profiles.filter((p: any) => p && p.groupId === groupMeta.id);
                if (!members.length) listBox.appendChild(renderGroupBlock(groupMeta, []));
            }
            if (!flatItems.length) {
                const empty = document.createElement('div');
                empty.className = 'ai-model-picker-empty';
                empty.textContent = query
                    ? '没有匹配「' + search.value.trim() + '」的模型'
                    : '还没有模型';
                listBox.appendChild(empty);
            }
            navIndex = -1;
        }

        // 展开 / 收起某模型行下的思考等级档位条（同弹层内只开一个）
        function toggleQuickBar(account: any, entry: any) {
            const key = account.id + '|' + entry.id;
            expandedKey = expandedKey === key ? '' : key;
            renderList();
            const bar = expandedKey ? listBox.querySelector('.ai-model-picker-quick') : null;
            if (bar && bar.scrollIntoView) bar.scrollIntoView({block: 'nearest'});
        }

        // 思考等级档位条：选项与写回由模型选择器定义，通用组件只负责分段渲染。
        function buildQuickBar(account: any, entry: any) {
            const info = reasoningLevelInfo(account, entry);
            const bar = document.createElement('div');
            bar.className = 'ai-model-picker-quick';
            const control = createSegmentedControl(
                info.options.map(([value, label]) => ({value, label})),
                {
                    value: info.value,
                    ariaLabel: '思考等级',
                    size: 'sm',
                    block: true,
                    semantics: 'radio',
                    onChange: (value) => {
                        setReasoningLevelFor(account, entry, value);
                        flash('已更新 ' + (entry.model || '未命名模型') + ' 思考等级：' + reasoningLevelInfo(account, entry).label);
                        expandedKey = account.id + '|' + entry.id;
                        renderList();
                    },
                },
            );
            bar.appendChild(control.element);
            quickBarControl = control;
            return bar;
        }

        function setNav(next: any) {
            if (!flatItems.length) return;
            navIndex = (next + flatItems.length) % flatItems.length;
            flatItems.forEach((item: any, index: any) => item.classList.toggle('nav', index === navIndex));
            const target = flatItems[navIndex];
            if (target && target.scrollIntoView) target.scrollIntoView({block: 'nearest'});
        }

        // 本次会话上下文上限（会话级，不动模型条目）：档位只列 < 模型窗口的固定档
        //（CTX_LIMIT_TIERS），模型窗口不大于最小档（如上限就 256K 的模型）时整行隐藏。
        // 用滑动条代替一排按钮：从左到右窗口递增，最右 = 默认（用满模型窗口）。
        // 默认停在最右（不设限），用户按需往左收窄；拖动即时生效并回写会话。
        function renderLimits() {
            const session = currentSession();
            const entry = entryOf(session);
            const base = (entry && entry.contextWindow) || 128000;
            const tiers = ctxLimitTiersFor(base);
            limitRow.innerHTML = '';
            if (!session || !entry || !tiers.length) {
                limitRow.style.display = 'none';
                return;
            }
            limitRow.style.display = '';

            // 档位从小到大排列，末尾追加「默认」（value=0，用满模型窗口）。
            // 这样滑块最右 = 最大上下文，符合「默认划到最右」的直觉。
            const steps = tiers.slice().sort((a: any, b: any) => a - b).map((tier: any) => ({
                value: tier,
                label: formatTokenAmount(tier) + ' 上下文',
            }));
            steps.push({value: 0, label: formatTokenAmount(base) + ' 上下文 · 默认'});

            const wrap = document.createElement('div');
            wrap.className = 'ai-ctx-slider';
            const title = document.createElement('div');
            title.className = 'ai-ctx-slider-title';
            title.textContent = steps[steps.length - 1].label;
            const range = createInput({
                type: 'range',
                className: 'ai-ctx-slider-range',
                min: 0,
                max: steps.length - 1,
                step: 1,
                value: steps.length - 1,
                tabFillPlaceholder: false,
            }).control;
            // 当前会话已设上限时，滑块落在对应档位（找不到精确档就停最右的「默认」）。
            const currentLimit = normalizeCtxLimit(session.ctxLimit);
            const currentIdx = currentLimit > 0
                ? steps.findIndex((step: any) => step.value === currentLimit)
                : steps.length - 1;
            range.value = String(currentIdx < 0 ? steps.length - 1 : currentIdx);

            const apply = () => {
                const step = steps[Number(range.value)] || steps[steps.length - 1];
                title.textContent = step.label;
                applyCtxLimit(step.value);
            };
            range.addEventListener('input', apply);
            wrap.append(title, range);
            limitRow.appendChild(wrap);
        }

        search.addEventListener('input', () => {
            expandedKey = '';
            renderList();
        });
        search.addEventListener('keydown', (e: any) => {
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                setNav(navIndex < 0 ? 0 : navIndex + 1);
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setNav(navIndex < 0 ? flatItems.length - 1 : navIndex - 1);
            } else if (e.key === 'Enter') {
                e.preventDefault();
                const target = flatItems[navIndex >= 0 ? navIndex : 0];
                if (target) target.click();
            }
            // Esc 不在这里处理：浮层已进全局弹层栈，栈按层序关
        });

        renderList();
        renderLimits();
        document.body.appendChild(picker);
        picker.style.visibility = 'hidden';
        const width = Math.min(360, window.innerWidth - 16);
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
        picker.style.visibility = '';
        search.focus();
        if (modelPickerStackHandle) modelPickerStackHandle.dispose();
        modelPickerStackHandle = overlayStack.open({
            id: 'ai-model-picker', kind: 'popover', el: picker,
            closeOnOutsideClick: true, anchors: [el.modelChip],
            onClose: () => { closeModelPicker(); return true; },
        });
    }

    return {showModelPicker, closeModelPicker};
}
