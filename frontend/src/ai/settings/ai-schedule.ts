// ai-schedule.js：定时任务域（设置页任务列表/编辑器 + sched-fire 触发执行与多窗口认领）。
// 从 ai-panel.js 拆出（docs/unfinished-plans/structure-cleanup.md 阶段 3），函数体逐字搬移；
// sessions 为重赋值 let 且模块内只读，经 getSessions() 访问。
import {el as domEl} from '../../core/dom.ts';
import {iconSvg} from '../../core/icons.ts';
import {createButton, createInput, createSegmentedControl, createSelect, createTextarea, IconButton} from '../../core/ui/public.ts';
import {pageHeader, commandBar, filterChips, statusBadge, stateBlock, relativeTime, copyButton} from '../../core/ui-kit.ts';
import {describeAISchedule, aiFormatLocalMs, aiClampInt, aiTextOf} from '../core/ai-constants.ts';
import {kvGet, kvSet} from '../../core/kv-store.ts';
import {schedFireKey} from '../../core/storage-keys.ts';
import {normalizeScheduleScope, resolveScheduleScope, resolveOnceAt, splitOnceAt} from './ai-schedule-scope.ts';
import {createDateTimePicker, FIELDS_DATETIME} from './ai-datetime-picker.ts';
import {hasArchivedSideOwner, setSessionArchiveGroup} from '../session/side-work.ts';
import {
    buildTargetChoices, buildScopeChoices, previewOnce, previewInterval, previewCron, buildScheduleSummary,
} from './ai-schedule-plan.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';
import type {AIAppConfig, AIFlash, SessionLike} from '../core/ai-contract-types.ts';
import type {AIDomRefs} from '../panel/ai-dom-refs.ts';
import type {Backend} from '../../types/backend.d.ts';

/**
 * createAISchedule 的依赖。
 *
 * **类型由本模块内实际的 `ctx.xxx` 用法反推**（依赖倒置第 1 步：
 * 先让 deps-shape 守卫能看见这个工厂，再做契约收口）。值类型一律暂标 any ——
 * 这一步只求「零行为变化地把盲区变成可检查面」，精确签名留给后续按 A/B/D/E 归类时补。
 */
export type AIScheduleDeps = {
    /** 宿主界面重绘出口（D 类：散回调收成 1 个契约，见 core/ai-ui-port.ts）。 */
    ui: AIUiPort;
    /** 通用确认框（删除任务时用）；action 只在确认后执行。 */
    askConfirm: (message: string, action: () => void, okLabel?: string, title?: string) => void;
    /** Wails 绑定面：AIScheduleList / Create / Update / Toggle / Delete / SetResult。 */
    backend: Backend;
    /** 头部「定时任务」胶囊（el.chipSchedules；面板没这个节点时为 null）。 */
    chipSchedules: HTMLElement | null;
    closeAIDialog: () => void;
    /** 会话的压缩 oneShot（喂 createSessionBusyProbe / 忙判定）。 */
    compactOf: (sessionId: string) => unknown;
    /** full 档确认框（任务把权限抬到 full 时弹）。 */
    confirmFullPermission: (onConfirm: () => void, options?: {top?: boolean; title?: string; intro?: string; note?: string}) => void;
    /** 权限档口径归一（core/ai-constants.ts 的 aiScopeOf）：吃会话对象，返回档位 id。 */
    currentScopeOf: (session: unknown) => string;
    /** 当前会话（无会话时 null）。 */
    currentSession: () => SessionLike | null;
    /**
     * 会话信箱投递（阶段 I：定时任务改走「一个通知发送方」）。
     * 返回回执：`{ok: false, reason: 'gone'|'archived'|…}` 表示没投进去，
     * `woke: true` 表示当场起了一轮（false = 排进目标会话的信箱等下一轮边界）。
     */
    deliverAgentNotice: ((session: unknown, notice: {kind: string; label: string; content: string})
        => {ok?: boolean; woke?: boolean; reason?: string} | null) | null;
    dialogButton: (label: string, className?: string, onClick?: (...args: any[]) => void) => HTMLButtonElement;
    /** 面板 DOM 引用表（本模块只用 el.dialog 判「弹窗基建是否就绪」）。 */
    el: AIDomRefs;
    /** 状态条 / 提示出口（第二参 true = 错误态）。 */
    flash: AIFlash;
    /** 全量 AI 配置（本模块只读 defaultScope，但走同一个 getter，见 ai-contract-types 的口径）。 */
    getConfig: () => AIAppConfig;
    /** 当前会话 id（胶囊口径：只统计绑定当前会话的启用任务），无会话时空串。 */
    getSessionId: () => string;
    /** 会话列表（按 id 找目标会话、按最近活动排序）。 */
    getSessions: () => SessionLike[];
    /** 收起 chips 弹层（打开编辑器 / 跳页面之前先收）。 */
    hideChipsPop: () => void;
    /** 该会话是否属于本窗口工作区（多工作区下自动化弹层只列本地会话）。 */
    isSessionLocal: (session: unknown) => boolean;
    /** 模型下拉选项：value = 'profileId|modelId'，空值 = 跟随会话默认。 */
    modelChoices: () => Array<{value: string; label: string}>;
    /** 新建会话并切过去（「每次新建会话」形态的任务触发时用）。 */
    newSession: () => unknown;
    /** 后台失败通知（定时任务触发失败必须进消息中心：无人在场看状态条）。 */
    notifyFailure: (title: string, detail: string, options?: {key?: string; kind?: string}) => void;
    /** 任务数据变化后原位重绘 chips 弹层（仅当弹层开着时宿主才重绘）。 */
    onSchedulesChanged: () => void;
    /** 打开面板（force = 无视当前状态）。 */
    open: (force?: boolean) => void;
    openAIDialog: (title: string, bodyNodes: unknown[], footerNodes?: unknown[], options?: Record<string, unknown>) => void;
    /** 「全部管理」→ 定时任务应用页面标签页；宿主未注入时为 null（回落 openSettings）。 */
    openSchedulesPage: (() => void) | null;
    /** 跳设置页指定标签。 */
    openSettings: (page?: string) => void;
    /**
     * 设置页节点表。
     *
     * **保持 any 是刻意的**：本模块只读 `opt.schedules`（且该节点在定时任务迁成应用页面
     * 标签页后已从 index.html 移除，恒为 null —— 见 renderScheduleSettings 的注释）。
     * 为这一个键给整张 165 键的表造类型不划算，等 settings 域统一收口时一起做。
     */
    opt: any;
    /** 落盘会话（取消归档后要立刻写回）。 */
    persistSessions: () => void;
    /** 权限档唯一写口（B37）：写 + 落盘 + 通知面板收敛胶囊。 */
    writeScope: (session: any, scope: string) => boolean;
    /**
     * 触发时把模型钉到会话上（profileId / modelId 是 id 串，不是对象）。
     * 宿主未注入时为 null（老版本无此能力）。
     */
    pinSessionModel: ((session: SessionLike, profileId: string, modelId: string) => void) | null;
    /** 向会话投递应用侧消息。 */
    sendAppMessage: (options: unknown) => unknown;
    /**
     * 会话最近活动时间（毫秒时间戳，**不是**日志对象）：
     * 自动化弹层的分组排序用 `sessionActivity(b) - sessionActivity(a)` 做减法。
     */
    sessionActivity: (session: unknown) => number;
    /** 会话标题（任务行展示；找不到时调用方自己回落）。 */
    sessionTitleById: (sessionId: string) => string;
    /** 会话的在飞流（无则 null）。 */
    streamOf: (sessionId: string) => unknown;
    /** 切到指定会话。 */
    switchSession: (id: string, origin?: unknown) => unknown;
    /** 开关 chips 弹层（kind 由本模块固定为 'schedules'）。 */
    togglePop: (chip: unknown) => void;
};

// 会话 id 形如 session-<随机串>：直接截前 8 位只剩「session-」前缀（无辨识度），
// 表格与下拉统一跳过前缀后取前 8 位；完整 id 仍留在 tooltip / 复制内容里。
function shortSessionId(id: string): string {
    const body = String(id || '').replace(/^session-/, '');
    return body.slice(0, 8);
}

// 表格「下次触发」列 116px，装不下含秒的完整时间（2026-12-26 05:56:00 会被截成 05:5…）：
// 同年显示 MM-DD HH:mm，跨年保留年份；悬停 tooltip 给秒级完整时间。
function shortNextRun(ms: any): string {
    const full = aiFormatLocalMs(ms);
    if (full === '—') return '—';
    const yearPrefix = String(new Date().getFullYear()) + '-';
    return full.startsWith(yearPrefix) ? full.slice(yearPrefix.length) : full;
}

export function createAISchedule(ctx: AIScheduleDeps) {
    const opt = ctx.opt;
    const el = ctx.el;
    const backend = ctx.backend;
    const flash = ctx.flash;
    const notifyFailure = typeof ctx.notifyFailure === 'function' ? ctx.notifyFailure : () => {};
    const askConfirm = ctx.askConfirm;
    const openAIDialog = ctx.openAIDialog;
    const closeAIDialog = ctx.closeAIDialog;
    const dialogButton = ctx.dialogButton;
    const sessionTitleById = ctx.sessionTitleById;
    const sessionActivity = ctx.sessionActivity;
    const currentSession = ctx.currentSession;
    const getSessions = ctx.getSessions;
    const open = ctx.open;
    const newSession = ctx.newSession;
    const persistSessions = ctx.persistSessions;
    const switchSession = ctx.switchSession;
    const streamOf = ctx.streamOf;
    const compactOf = ctx.compactOf;
    const sendAppMessage = ctx.sendAppMessage;
    // 会话信箱（阶段 I）：定时任务改成「一个通知发送方」——与子代理结算走同一条注入管道
    const deliverAgentNotice = typeof ctx.deliverAgentNotice === 'function' ? ctx.deliverAgentNotice : null;
    // 权限档 / 模型：读设置默认档、会话权限，full 确认框，模型固定（触发时落值）。
    // 契约里 getConfig 是必填函数（宿主恒传 `() => config`），不再留 `() => ({})` 兜底——
    // 那个兜底会返回空对象，读 defaultScope 得 undefined，静默退化成 read 档。
    const getConfig = ctx.getConfig;
    const currentScopeOf = typeof ctx.currentScopeOf === 'function' ? ctx.currentScopeOf : (s: any) => (s && s.scope) || 'read';
    const confirmFullPermission = typeof ctx.confirmFullPermission === 'function' ? ctx.confirmFullPermission : null;
    const pinSessionModel = typeof ctx.pinSessionModel === 'function' ? ctx.pinSessionModel : null;
    // 模型下拉选项：[{value:'profileId|modelId', label}]，空值 = 跟随会话默认。
    const modelChoices = typeof ctx.modelChoices === 'function' ? ctx.modelChoices : () => [];
    // 打开定时任务管理的统一出口（虚拟标签页改造后开应用页面标签页，悬浮窗降级回对话框）
    const openSchedulesPage = typeof ctx.openSchedulesPage === 'function' ? ctx.openSchedulesPage : null;

    // ---- 应用页面：定时任务（core/app-pages.js 的 schedules）----
    // host 由应用页面标签页传入（视图工厂 bridge-app-page-view 调 mount）；
    // 不传时优先用「当前已挂载的列表容器」——AI 的 schedule_* 工具在 CRUD 后调
    // renderScheduleSettings() 要能刷新正在看的那个标签页，否则只能看见陈旧列表。

    let mountedList: HTMLElement | null = null;

    function renderScheduleSettings(host?: any) {
        // 刷新顺序很重要：缓存 / 头部胶囊的更新**不依赖任何容器**（胶囊在面板头部，与
        // 「定时任务页是否开着」无关），所以必须放在 target 判空之前。
        // 踩过的坑：opt.schedules 指向的设置页容器（#ai-opt-schedules）在定时任务迁成
        // 应用页面标签页后已从 index.html 移除 → 它恒为 null → 只要定时任务页没开着，
        // 这里就 `return` 掉，缓存永不更新，头部胶囊永远不显示（AI 用 schedule_create
        // 建完任务同样看不到）。
        refreshSchedulesUI();
        const target = host || mountedList || opt.schedules;
        if (!target) return;
        if (!backend.AIScheduleList) {
            target.innerHTML = '';
            const empty = document.createElement('span');
            empty.className = 'ai-pref-empty';
            empty.textContent = '（当前版本不支持定时任务）';
            target.appendChild(empty);
            return;
        }
        Promise.resolve(backend.AIScheduleList()).then((list: any) => {
            if (!target.isConnected) return;
            schedCache = Array.isArray(list) ? list : [];
            target.innerHTML = '';
            // 应用页表格容器走筛选/表格行；弹层与对话框仍用窄列表行
            if (target.classList.contains('ap-sched-table')) {
                paintScheduleTable(target);
                return;
            }
            if (!schedCache.length) {
                const empty = document.createElement('span');
                empty.className = 'ai-pref-empty';
                empty.textContent = '（暂无任务）';
                target.appendChild(empty);
                return;
            }
            for (const s of schedCache) {
                target.appendChild(renderScheduleRow(s));
            }
        }).catch((e: any) => {
            if (target.isConnected) target.textContent = '加载失败：' + ((e && e.message) || e);
        });
    }

    // 应用页面列表的筛选状态（仅影响页面表格，不碰胶囊/弹层的「当前会话」口径）
    let schedFilter = {status: 'all', keyword: ''};
    let schedCache: any[] = []; // 最近一次 AIScheduleList 结果，供前端筛选复用

    // 立即执行一次：不经过调度器的 nextRunAt，也不改下次触发时间/启用状态——按任务当前配置
    // 当场投递给目标会话（空闲起一轮，忙则排进信箱）。停用中的任务同样可以手动跑一次，
    // 这正是「先试跑再启用」的用法。与自动触发同一条注入管道（runScheduledTurn），
    // 权限档 / full 告警 / 归档唤醒 / 结果回写的语义完全一致。
    async function runScheduleNow(s: any, afterChange?: any): Promise<void> {
        if (!s || !s.id) return;
        const name = aiTextOf(s.name) || s.id;
        const prompt = aiTextOf(s.prompt);
        if (!prompt) {
            flash('任务没有触发指令，无法立即执行：' + name, true);
            return;
        }
        const target = s.sessionId ? getSessions().find((x: any) => x.id === s.sessionId) : null;
        if (s.sessionId && !target) {
            flash('目标会话不存在，无法立即执行：' + s.sessionId, true);
            return;
        }
        await runScheduledTurn({
            scheduleId: s.id,
            sessionId: s.sessionId || '',
            name: s.name,
            prompt: s.prompt,
            // 只用于提示文案（「第 N 次」）：手动执行不占触发次数，调度器那边不会推进 runCount。
            runNo: (Number(s.runCount) || 0) + 1,
            scope: s.scope,
            profileId: s.profileId || '',
            modelId: s.modelId || '',
        }, target, '[定时任务 · ' + name + ']', prompt);
        if (typeof afterChange === 'function') afterChange();
    }

    // 应用页表格行：列对齐（任务 / 类型+排程 / 下次触发 / 目标会话 / 状态 / 操作），
    // 与弹层/对话框共用的 renderScheduleRow 分开——那行是窄列表，本行是宽表格。
    function renderScheduleTableRow(s: any) {
        const row = document.createElement('div');
        row.className = 'ap-sched-row' + (s.enabled ? '' : ' disabled');
        const kindLabel = s.kind === 'once' ? '单次' : (s.kind === 'interval' ? '循环' : 'cron');
        // 绑定已有会话时 scope 不生效（只对「每次新建会话」生效）：显示「沿用会话」，
        // 免得把 full 会话的任务误读成用 chat 权限唤醒（便签待修改⑩）。
        const boundSession = !!s.sessionId;
        const scopeBadge = statusBadge(boundSession ? '沿用会话' : s.scope, !boundSession && s.scope === 'edit' ? 'warn' : 'neutral');
        const target = s.sessionId
            ? (sessionTitleById(s.sessionId) || '（未命名会话）')
            : '每次新建';
        const status = statusBadge(s.enabled ? '启用' : '停用', s.enabled ? 'success' : 'neutral');
        const nextText = s.nextRunAt ? shortNextRun(s.nextRunAt) : '—';
        // 未来时间的 relativeTime 返回秒级完整时间（如 2026-12-26 05:56:00），正好当 tooltip
        const nextTip = s.nextRunAt ? relativeTime(s.nextRunAt) : '—';
        const cells = [
            {cls: 'ap-sched-name', text: s.name, tip: ''},
            {cls: 'ap-sched-kind', text: kindLabel + ' · ' + describeAISchedule(s).replace(/^[^·]+·\s*/, ''), tip: ''},
            {cls: 'ap-sched-next', text: nextText, tip: nextTip},
            {cls: 'ap-sched-target', text: target, tip: ''},
        ];
        for (const c of cells) {
            const el = document.createElement('span');
            el.className = c.cls;
            el.textContent = c.text;
            el.dataset.tip = c.tip || c.text;
            row.appendChild(el);
        }
        // 会话 ID 单独一列：整格可点复制完整 id（复用 ui-kit 的 copyButton）。
        const sidCell = document.createElement('span');
        sidCell.className = 'ap-sched-sid';
        if (s.sessionId) {
            sidCell.appendChild(copyButton(() => s.sessionId, {
                flash, tip: '复制会话 ID', label: shortSessionId(s.sessionId),
            }));
            sidCell.dataset.tip = s.sessionId;
        } else {
            sidCell.textContent = '—';
        }
        row.appendChild(sidCell);
        const scopeCell = document.createElement('span');
        scopeCell.className = 'ap-sched-scope';
        scopeCell.dataset.tip = boundSession
            ? '唤醒已有会话：沿用该会话自身的权限档，任务权限档仅对「每次新建会话」生效'
            : '新建会话时采用的权限档';
        scopeCell.appendChild(scopeBadge);
        row.appendChild(scopeCell);
        row.appendChild(status);
        const actions = document.createElement('span');
        actions.className = 'ap-sched-actions';
        const toggle = IconButton({icon: s.enabled ? 'pause' : 'play', accessibleName: s.enabled ? '暂停任务' : '启用任务'});
        toggle.addEventListener('click', () => {
            Promise.resolve(backend.AIScheduleToggle(s.id, !s.enabled)).then(() => {
                renderScheduleSettings();
                flash((s.enabled ? '已停用：' : '已启用：') + s.name);
            }).catch((e: any) => flash('操作失败：' + ((e && e.message) || e), true));
        });
        const runNow = IconButton({icon: 'zap', accessibleName: '立即执行一次（不改下次触发时间）'});
        runNow.addEventListener('click', () => {
            // runScheduledTurn 内部已 try/catch 并把失败 flash + 送消息中心，这里不会再拒；
            // 用 void 明确「不等结果」，也不写空的 .catch 掩盖可能的意外。
            void runScheduleNow(s, () => renderScheduleSettings());
        });
        const edit = IconButton({icon: 'rename', accessibleName: '编辑任务'});
        edit.addEventListener('click', () => openScheduleEditor(s));
        const remove = IconButton({icon: 'trash', accessibleName: '删除任务', tone: 'danger'});
        remove.addEventListener('click', () => {
            askConfirm('删除定时任务「' + s.name + '」？', () => {
                Promise.resolve(backend.AIScheduleDelete(s.id)).then(() => {
                    renderScheduleSettings();
                    flash('已删除定时任务：' + s.name);
                }).catch((e: any) => flash('删除失败：' + ((e && e.message) || e), true));
            });
        });
        actions.append(toggle, runNow, edit, remove);
        row.appendChild(actions);
        return row;
    }

    // 按筛选条件过滤应用页列表
    function filteredSchedules() {
        return schedCache.filter((s: any) => {
            if (schedFilter.status === 'enabled' && !s.enabled) return false;
            if (schedFilter.status === 'disabled' && s.enabled) return false;
            if (schedFilter.keyword) {
                const hay = (s.name + ' ' + (s.prompt || '') + ' ' + describeAISchedule(s)).toLowerCase();
                if (!hay.includes(schedFilter.keyword.toLowerCase())) return false;
            }
            return true;
        });
    }

    function paintScheduleTable(listEl: any) {
        if (!listEl) return;
        listEl.textContent = '';
        const rows = filteredSchedules();
        if (!rows.length) {
            const cta = document.createElement('button');
            cta.type = 'button';
            cta.className = 'dlg-btn primary';
            cta.textContent = '新建第一个任务';
            cta.addEventListener('click', () => openScheduleEditor(null, {top: true}));
            listEl.appendChild(stateBlock('empty', schedCache.length ? '没有符合条件的任务' : '还没有定时任务。设一个到点提醒，AI 会自动唤醒并干活。', cta));
            return;
        }
        for (const s of rows) listEl.appendChild(renderScheduleTableRow(s));
    }

    // 应用页面标签页的挂载入口：页头 + 命令栏 + 表格式列表 + 事件订阅。
    function mountSchedules(host: any) {
        if (!host) return null;
        host.textContent = '';
        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'dlg-btn primary';
        addBtn.textContent = '新建任务';
        addBtn.addEventListener('click', () => openScheduleEditor(null, {top: true}));
        host.appendChild(pageHeader({
            title: '定时任务',
            desc: '应用运行时生效 · 关闭挂起 · 错过不补跑',
            actions: [addBtn],
        }));

        const chips = filterChips({
            items: [
                {value: 'all', label: '全部'},
                {value: 'enabled', label: '启用中'},
                {value: 'disabled', label: '已停用'},
            ],
            value: schedFilter.status,
            onChange: (v: any) => { schedFilter.status = v; paintScheduleTable(listEl); },
        });
        const bar = commandBar({
            placeholder: '搜索名称、指令或排程',
            onSearch: (v: any) => { schedFilter.keyword = v; paintScheduleTable(listEl); },
            filters: [chips.element],
        });
        host.appendChild(bar.element);

        const head = document.createElement('div');
        head.className = 'ap-sched-thead';
        for (const label of ['任务', '排程', '下次触发', '目标会话', '会话 ID', '权限', '状态', '操作']) {
            const cell = document.createElement('span');
            cell.textContent = label;
            head.appendChild(cell);
        }
        host.appendChild(head);
        const listEl = document.createElement('div');
        listEl.className = 'ap-sched-table';
        host.appendChild(listEl);
        mountedList = listEl;

        // 跨窗口/工具 CRUD 后的刷新由 main.js 的 schedules-changed 订阅统一驱动
        // （refreshScheduleSettings 会传 mountedList，即本标签页的 listEl）。
        renderScheduleSettings(listEl);
        return () => {
            if (typeof bar.destroy === 'function') bar.destroy();
            if (mountedList === listEl) mountedList = null;
        };
    }

    // ---- 头部定时任务胶囊与弹层（kind=schedules，与计时器胶囊同机制） ----
    // 胶囊 = 当前会话口径：只显示/统计绑定当前会话的启用任务；
    // 其他会话与未绑定任务在「自动化」对话框与设置页可见。
    // 列表缓存一份供弹层同步渲染（避免异步填充把弹层定位撑偏）。
    let scheduleListCache: any[] = [];
    // 是否成功拉过一次列表：syncChip 据此决定「按缓存重算」还是「先拉一次」。
    // 面板初始化时 currentSession 可能还没就绪，那次 renderChip 算出来的 mine 是空的；
    // 之后切会话只读缓存就永远显示不出来（缓存有数据，但没人拿新 sid 重算过）。
    let scheduleLoaded = false;
    // 弹层口径覆盖：从会话列表的「定时」胶囊点进来时，弹层按那条会话取数（而非当前会话）；
    // 头部胶囊点击会清空它。空串 = 当前会话口径，与历史行为一致。
    let popSessionId = '';

    function chipEl() {
        return ctx.chipSchedules || null;
    }

    // 按 sid 取该会话的启用任务（纯过滤，供头部胶囊与会话列表胶囊共用同一口径）。
    function tasksOfSession(sid: any) {
        sid = String(sid || '');
        if (!sid) return [];
        return scheduleListCache.filter((s: any) => s && s.enabled === true && s.sessionId === sid);
    }

    // 胶囊 = 当前会话口径（与计时胶囊一致）：只显示/统计绑定当前会话的启用任务；
    // 其他会话与未绑定任务在「自动化」对话框与设置页可见。
    function currentSessionTasks() {
        const sid = typeof ctx.getSessionId === 'function' ? ctx.getSessionId() : '';
        return tasksOfSession(sid);
    }

    // 胶囊 DOM 按缓存同步刷新（无后端往返）：显隐与角标都是「绑定当前会话」口径，
    // 切会话走 syncChip 原位重算，不残留上一个会话的任务数。
    function updateChipFromCache() {
        const chip = chipEl();
        if (!chip) return;
        const mine = currentSessionTasks();
        chip.classList.toggle('hidden', !mine.length);
        const countEl = chip.querySelector('.ai-chip-count');
        if (countEl) {
            countEl.textContent = String(mine.length);
            countEl.classList.toggle('hidden', !mine.length);
        }
        ctx.ui.onSummaryInvalidate?.('schedules');
        // querySelector 给的是 Element（没有 dataset），这里要的是带 dataset 的 HTMLElement
        const iconEl = chip.querySelector<HTMLElement>('.ai-chip-icon');
        if (iconEl && !iconEl.dataset.ready) {
            iconEl.dataset.ready = '1';
            iconEl.innerHTML = iconSvg('clock', 12);
        }
    }

    function refreshSchedulesUI(onReady?: any) {
        // 旧后端不支持定时任务：标记为「已加载」，免得 syncChip 每次切会话都重试一遍空拉取。
        if (!backend.AIScheduleList) { scheduleLoaded = true; return; }
        Promise.resolve(backend.AIScheduleList()).then((list: any) => {
            scheduleListCache = Array.isArray(list) ? list : [];
            scheduleLoaded = true;
            updateChipFromCache();
            // 弹层开着时原位重渲染（重新定位）
            if (typeof ctx.onSchedulesChanged === 'function') ctx.onSchedulesChanged();
            // 会话列表条目的「定时」胶囊按同一份缓存取数，任务 CRUD / 触发后跟着重绘。
            if (typeof ctx.ui.renderSessionList === 'function') ctx.ui.renderSessionList();
            if (typeof onReady === 'function') onReady(scheduleListCache);
        }).catch(() => {
            // 列表读取失败：胶囊回退隐藏（设置页打开时已有错误呈现）
            const chip = chipEl();
            if (chip) chip.classList.add('hidden');
        });
    }

    function renderChip() {
        refreshSchedulesUI();
    }

    // 切会话时的胶囊同步（syncActiveSessionUI 调用）：按缓存重算显隐/角标。
    // 缓存从没拉过（面板刚建 / 首次拉取失败）时补一次——初始化那次 renderChip 可能早于
    // 会话恢复，sid 还是空的，只按空缓存算会让胶囊永久隐藏。
    function syncChip() {
        if (!scheduleLoaded) {
            refreshSchedulesUI();
            return;
        }
        updateChipFromCache();
    }

    // 头部胶囊点击开关弹层（chip 是静态 DOM，工厂时接线一次；与计时胶囊 ai-timer.js 同款）
    const schedChip = chipEl();
    if (schedChip && typeof ctx.togglePop === 'function') {
        schedChip.addEventListener('click', () => {
            // 头部胶囊 = 当前会话口径：清空会话列表胶囊可能留下的覆盖值。
            popSessionId = '';
            // 打开弹层前拉一次最新列表：数据回来后 onSchedulesChanged 会重绘弹层。
            // 注意：renderSchedulePop 内绝不能再调 refreshSchedulesUI，否则
            //   refresh → onSchedulesChanged → renderChipsPop → renderSchedulePop → refresh
            // 会无限递归，弹层按钮在点击前被反复销毁重建，出现「新建任务/全部管理点不了」。
            refreshSchedulesUI();
            ctx.togglePop(schedChip);
        });
    }

    // 弹层（胶囊点开）：只列绑定**当前会话**的启用任务（与胶囊口径一致）；
    // 其他任务在「自动化」对话框与设置页。行点击进编辑器，底部新建与全部管理入口。
    function renderSchedulePop(host: any, opts?: {showTitle?: boolean; currentSessionOnly?: boolean; sessionId?: string}) {
        if (!host) return;
        host.textContent = '';
        // currentSessionOnly：摘要分区固定跟随当前会话，不受会话列表弹层残留的 popSessionId 串扰。
        const usePopSession = !!popSessionId && !(opts && opts.currentSessionOnly);
        if (!opts || opts.showTitle !== false) {
            const title = document.createElement('div');
            title.className = 'ai-chips-pop-title';
            // 会话列表胶囊点进来时标题带上会话名，避免和「当前会话」口径混淆。
            const popSession = usePopSession ? getSessions().find((s: any) => s.id === popSessionId) : null;
            title.textContent = popSession
                ? '会话「' + (popSession.title || '新会话') + '」的定时任务'
                : '本会话的定时任务';
            host.appendChild(title);
        }
        // 纯渲染：只读 scheduleListCache，不发后端请求。刷新由胶囊点击处负责，
        // 数据回来经 onSchedulesChanged → renderChipsPop 重绘，避免递归重建打断点击。
        const sorted = opts?.sessionId ? tasksOfSession(opts.sessionId) : usePopSession ? tasksOfSession(popSessionId) : currentSessionTasks();
        for (const s of sorted) {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'ai-chips-row';
            const badge = document.createElement('span');
            badge.className = 'ai-sched-badge' + (s.enabled ? ' on' : '');
            badge.textContent = s.enabled ? '启用' : '停用';
            const main = document.createElement('span');
            main.className = 'ai-chips-main';
            const nameSpan = document.createElement('span');
            nameSpan.className = 'ai-chips-name';
            nameSpan.textContent = s.name || s.id;
            const subSpan = document.createElement('span');
            subSpan.className = 'ai-chips-sub';
            subSpan.textContent = describeAISchedule(s);
            main.append(nameSpan, subSpan);
            row.append(badge, main);
                        row.addEventListener('click', () => {
                if (typeof ctx.hideChipsPop === 'function') ctx.hideChipsPop();
                openScheduleEditor(s);
            });
            host.appendChild(row);
        }
        if (!sorted.length) {
            const empty = document.createElement('div');
            empty.className = 'ai-chips-empty';
            empty.textContent = '本会话暂无定时任务';
            host.appendChild(empty);
        }
        // 新建动作使用主面板当前会话，异会话摘要仅允许查看和编辑已绑定的任务。
        if (opts?.sessionId && opts.sessionId !== currentSession()?.id) return;
        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'ai-chips-row ai-timer-back';
        const addIco = document.createElement('span');
        addIco.className = 'ai-chips-go';
        addIco.innerHTML = iconSvg('plus', 12);
        const addLabel = document.createElement('span');
        addLabel.className = 'ai-chips-name';
        addLabel.textContent = '新建任务…';
        addBtn.append(addIco, addLabel);
        addBtn.addEventListener('click', () => {
            if (typeof ctx.hideChipsPop === 'function') ctx.hideChipsPop();
            openScheduleEditor(null);
        });
        host.appendChild(addBtn);
        const manageBtn = document.createElement('button');
        manageBtn.type = 'button';
        manageBtn.className = 'ai-chips-row ai-timer-back';
        const manageIco = document.createElement('span');
        manageIco.className = 'ai-chips-go';
        manageIco.innerHTML = iconSvg('chevron-right', 12);
        const manageLabel = document.createElement('span');
        manageLabel.className = 'ai-chips-name';
        manageLabel.textContent = '全部管理…';
        manageBtn.append(manageIco, manageLabel);
        manageBtn.addEventListener('click', () => {
            if (typeof ctx.hideChipsPop === 'function') ctx.hideChipsPop();
            if (openSchedulesPage) openSchedulesPage();
            else if (typeof ctx.openSettings === 'function') ctx.openSettings('schedules');
        });
        host.appendChild(manageBtn);
    }

    // onChange：可选的「任务数据变化后」回调（自动化对话框传入以原位重建）；缺省只刷设置列表
    function renderScheduleRow(s: any, onChange?: any) {
        const afterChange = () => { renderScheduleSettings(); if (typeof onChange === 'function') onChange(); };
        const row = document.createElement('div');
        row.className = 'ai-sched-row' + (s.enabled ? '' : ' disabled');
        const main = document.createElement('div');
        main.className = 'ai-sched-main';
        const name = document.createElement('span');
        name.className = 'ai-sched-name';
        name.textContent = s.name;
        const badge = document.createElement('span');
        badge.className = 'ai-sched-badge' + (s.enabled ? ' on' : '');
        badge.textContent = s.enabled ? '启用' : '停用';
        const desc = document.createElement('span');
        desc.className = 'ai-sched-desc';
        desc.textContent = describeAISchedule(s) +
            // 绑定已有会话时 scope 不生效：沿用会话自身权限，避免误读成按任务权限降级（便签待修改⑩）
            (s.sessionId ? ' · 唤醒会话「' + (sessionTitleById(s.sessionId) || '（未命名会话）') + '」id=' + s.sessionId + '（沿用该会话权限）'
                : ' · 每次新建会话 · 权限 ' + s.scope) +
            (s.lastResult ? ' · 最近：' + s.lastResult : '');
        main.append(name, badge, desc);
        const actions = document.createElement('div');
        actions.className = 'ai-sched-actions';
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'ai-pref-btn';
        toggle.dataset.tip = s.enabled ? '暂停任务' : '继续任务';
        toggle.setAttribute('aria-label', toggle.dataset.tip);
        toggle.innerHTML = iconSvg(s.enabled ? 'pause' : 'play', 12);
        toggle.addEventListener('click', () => {
            Promise.resolve(backend.AIScheduleToggle(s.id, !s.enabled)).then(() => {
                afterChange();
                flash((s.enabled ? '已停用：' : '已启用：') + s.name);
            }).catch((e: any) => flash('操作失败：' + ((e && e.message) || e), true));
        });
        const runNow = document.createElement('button');
        runNow.type = 'button';
        runNow.className = 'ai-pref-btn';
        runNow.dataset.tip = '立即执行一次（不改下次触发时间）';
        runNow.setAttribute('aria-label', runNow.dataset.tip);
        runNow.innerHTML = iconSvg('zap', 12);
        runNow.addEventListener('click', () => {
            // 同上：失败由 runScheduledTurn 自己呈现，这里只发起。
            void runScheduleNow(s, afterChange);
        });
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'ai-pref-btn';
        edit.dataset.tip = '编辑任务';
        edit.setAttribute('aria-label', '编辑任务');
        edit.innerHTML = iconSvg('rename', 12);
        edit.addEventListener('click', () => openScheduleEditor(s));
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'ai-pref-btn';
        remove.dataset.tip = '删除任务';
        remove.setAttribute('aria-label', '删除任务');
        remove.innerHTML = iconSvg('close', 12);
        remove.addEventListener('click', () => {
            askConfirm('删除定时任务「' + s.name + '」？', () => {
                Promise.resolve(backend.AIScheduleDelete(s.id)).then(() => {
                    afterChange();
                    flash('已删除定时任务：' + s.name);
                }).catch((e: any) => flash('删除失败：' + ((e && e.message) || e), true));
            });
        });
        actions.append(toggle, runNow, edit, remove);
        row.append(main, actions);
        return row;
    }

    function openScheduleEditor(existing: any, opts?: any) {
        if (!el.dialog || !backend.AIScheduleCreate) return;
        const isEdit = !!existing;
        const creatorScope = currentScopeOf(currentSession());
        const curSession = currentSession();
        const preselectId = isEdit ? (existing.sessionId || '') : (curSession ? curSession.id : '');
        const initialOnce = isEdit && (existing.kind || 'once') === 'once'
            ? splitOnceAt(existing.at || (existing.nextRunAt ? new Date(existing.nextRunAt).toISOString() : ''))
            : {mode: 'countdown', minutes: 30, datetime: ''};
        const initialScope = isEdit
            ? normalizeScheduleScope(existing.scope)
            : (preselectId ? 'inherit' : normalizeScheduleScope(getConfig().defaultScope));

        // 表单控件一律走公共工厂；类型与单次方式用分段选择，三个执行环境下拉走 createSelect。
        // 下拉不传 dlg-input 外观类（避免外层 wrap 叠出双层边框）。
        const nameCtl = createInput({className: 'dlg-input ai-settings-input', placeholder: '省略则取指令前 30 字', attrs: {'aria-label': '任务名称'}});
        const promptCtl = createTextarea({className: 'dlg-input ai-settings-input ai-sched-prompt-input', rows: 8, placeholder: '到点注入给 AI 的指令，例如：检查构建进度并汇报', attrs: {'aria-label': '触发指令'}});
        const kindSeg = createSegmentedControl([
            {value: 'once', label: '单次', icon: 'clock'},
            {value: 'interval', label: '间隔', icon: 'refresh'},
            {value: 'cron', label: 'Cron', icon: 'calendar'},
        ], {value: isEdit ? (existing.kind || 'once') : 'once', block: true, semantics: 'radio', ariaLabel: '任务类型', onChange: () => refreshView()});
        const onceModeSeg = createSegmentedControl([
            {value: 'countdown', label: '倒计时'},
            {value: 'datetime', label: '日期时间'},
        ], {value: initialOnce.mode, size: 'sm', semantics: 'radio', ariaLabel: '单次触发方式', onChange: () => refreshView()});

        const countdownCtl = createInput({type: 'number', className: 'dlg-input ai-settings-input', min: 1, placeholder: '30', attrs: {'aria-label': '倒计时分钟数'}});
        const dtPicker = createDateTimePicker({fields: FIELDS_DATETIME, placeholder: 'YYYY-MM-DD HH:mm'});
        const datetimeCtl = dtPicker.createTrigger({ariaLabel: '触发时刻'});
        const intervalCtl = createInput({type: 'number', className: 'dlg-input ai-settings-input', min: 1, max: 525600, placeholder: '如 30', attrs: {'aria-label': '循环间隔分钟数'}});
        const cronCtl = createInput({className: 'dlg-input ai-settings-input ai-sched-cron-input', placeholder: '分 时 日 月 周，如 0 9 * * 1-5', spellcheck: false, attrs: {'aria-label': 'Cron 表达式'}});
        const targetCtl = createSelect({searchable: true, searchPlaceholder: '搜索会话标题或 ID…', attrs: {'data-search-scope': 'extended', 'aria-label': '目标会话'}});
        const scopeCtl = createSelect({attrs: {'aria-label': '权限档'}});
        const modelCtl = createSelect({options: modelChoices(), attrs: {'aria-label': '模型'}});
        const maxRunsCtl = createInput({type: 'number', className: 'dlg-input ai-settings-input', min: 0, placeholder: '0 = 不限', attrs: {'aria-label': '最多触发次数'}});
        const targetSel = targetCtl.control;

        const ed: any = {
            isEdit, nameCtl, promptCtl, kindSeg, onceModeSeg,
            countdownCtl, datetimeCtl, intervalCtl, cronCtl,
            targetCtl, scopeCtl, modelCtl, maxRunsCtl, targetSel,
            cancel: closeAIDialog, refreshView: () => refreshView(),
            submit: () => submitScheduleEditor(ed, {existing, backend, flash, getConfig, closeAIDialog, confirmFullPermission, onDone: () => renderScheduleSettings()}),
        };
        const shell = buildScheduleEditorShell(ed);

        function refreshScope(desired?: string) {
            const bound = !!targetSel.value;
            const targetSession = bound ? getSessions().find((s: any) => s.id === targetSel.value) : null;
            const targetScope = bound && targetSession ? currentScopeOf(targetSession) : '';
            const cur = desired != null ? desired : String(scopeCtl.control.value || 'inherit');
            const built = buildScopeChoices({targetScope, creatorScope, bound, current: cur});
            scopeCtl.setOptions(built.options, built.value);
            ed.scopeWarnEl.hidden = built.value !== 'full';
        }

        function refreshView() {
            const kind = kindSeg.getValue();
            const onceMode = onceModeSeg.getValue();
            shell.oncePanel.hidden = kind !== 'once';
            shell.intervalPanel.hidden = kind !== 'interval';
            shell.cronPanel.hidden = kind !== 'cron';
            shell.countdownBox.hidden = onceMode !== 'countdown';
            shell.datetimeBox.hidden = onceMode !== 'datetime';

            const oc = previewOnce({mode: onceMode, minutes: countdownCtl.control.value, datetime: datetimeCtl.control.value});
            shell.onceHint.hidden = !oc.text;
            shell.onceHint.textContent = oc.text;
            shell.onceHint.classList.toggle('is-err', !oc.ok);
            const iv = previewInterval(intervalCtl.control.value);
            shell.intervalHint.hidden = !iv.text;
            shell.intervalHint.textContent = iv.text;
            shell.intervalHint.classList.toggle('is-err', !iv.ok);
            const cr = previewCron(cronCtl.control.value);
            shell.cronHint.hidden = !cr.text;
            shell.cronHint.textContent = cr.text;
            shell.cronHint.classList.toggle('is-err', !cr.ok);

            for (const chip of shell.intervalChips) chip.el.classList.toggle('is-on', intervalCtl.control.value.trim() !== '' && Number(chip.min) === Number(intervalCtl.control.value));
            for (const chip of shell.cronChips) chip.el.classList.toggle('is-on', chip.expr === cronCtl.control.value.trim());

            const bound = !!targetSel.value;
            modelCtl.element.hidden = bound;
            ed.modelFixedEl.hidden = !bound;
            const maxN = Number(maxRunsCtl.control.value);
            ed.maxRunsUnitEl.textContent = maxN > 0 ? '次' : '不限';
            ed.charCountEl.textContent = promptCtl.control.value.length + ' 字符';

            const targetSession = bound ? getSessions().find((s: any) => s.id === targetSel.value) : null;
            const targetTitle = bound
                ? String((targetSession && targetSession.title) || (typeof sessionTitleById === 'function' ? sessionTitleById(targetSel.value) : '') || '目标会话')
                : '';
            const sum = buildScheduleSummary({
                kind, onceMode,
                minutes: countdownCtl.control.value, datetime: datetimeCtl.control.value,
                intervalMinutes: intervalCtl.control.value, cron: cronCtl.control.value,
                targetTitle, scope: scopeCtl.control.value || 'inherit', maxRuns: maxRunsCtl.control.value,
            });
            ed.summaryTxtEl.textContent = sum.text;
            ed.summaryEl.classList.toggle('is-err', !sum.ok);
            ed.summaryEl.dataset.tip = sum.text;
        }

        // 回填与初始候选
        nameCtl.control.value = existing ? (existing.name || '') : '';
        promptCtl.control.value = existing ? (existing.prompt || '') : '';
        countdownCtl.control.value = String(initialOnce.minutes || 30);
        datetimeCtl.control.value = initialOnce.datetime ? initialOnce.datetime.replace('T', ' ') : '';
        intervalCtl.control.value = isEdit && existing.kind === 'interval' ? String(existing.intervalMinutes || existing.intervalMin || '') : '';
        cronCtl.control.value = isEdit && existing.kind === 'cron' ? String(existing.cron || '') : '';
        maxRunsCtl.control.value = isEdit ? String(existing.maxRuns || 0) : '';

        targetCtl.setOptions(buildTargetChoices({
            preselectId,
            sessions: getSessions(),
            activityOf: (s: unknown) => (typeof sessionActivity === 'function' ? sessionActivity(s) : 0),
            titleOf: (id: unknown) => (typeof sessionTitleById === 'function' ? String(sessionTitleById(String(id)) || '') : ''),
        }), preselectId);
        targetSel.value = preselectId;
        refreshScope(initialScope);

        const initialModelRef = isEdit && existing.profileId && existing.modelId ? existing.profileId + '|' + existing.modelId : '';
        modelCtl.control.value = (initialModelRef && !targetSel.value && [...modelCtl.control.options].some((o: any) => o.value === initialModelRef))
            ? initialModelRef : '';

        targetSel.addEventListener('change', () => { refreshScope(); refreshView(); });
        scopeCtl.control.addEventListener('change', () => {
            ed.scopeWarnEl.hidden = scopeCtl.control.value !== 'full';
            refreshView();
        });
        for (const c of [countdownCtl, intervalCtl, cronCtl, maxRunsCtl]) c.control.addEventListener('input', refreshView);
        datetimeCtl.control.addEventListener('input', refreshView);
        datetimeCtl.control.addEventListener('change', refreshView);
        promptCtl.control.addEventListener('input', refreshView);
        refreshView();

        openAIDialog(isEdit ? '编辑定时任务' : '新建定时任务', [ed.body], [ed.foot],
            {wide: true, cardClass: 'ai-dialog-card-sched', top: !!(opts && opts.top)});
        kindSeg.refreshThumb();
        onceModeSeg.refreshThumb();
    }

    // ---- 定时任务编辑器装配辅助（纯 DOM 拼装，状态联动统一走上面的 refreshView） ----
    const schedMk: (tag: string, cls?: string, text?: string) => any = domEl;

    function scheduleBlockField(labelText: string, controlEl: HTMLElement, extraCls = '') {
        const wrap = schedMk('div', ('ai-sched-block ' + extraCls).trim());
        wrap.append(schedMk('span', 'ai-sched-label', labelText), controlEl);
        return wrap;
    }

    function scheduleSectionHead(iconName: string, label: string) {
        const head = schedMk('div', 'ai-sched-sec-head');
        const ico = schedMk('span', 'ai-sched-sec-ico');
        ico.innerHTML = iconSvg(iconName, 14);
        head.append(ico, document.createTextNode(label));
        return head;
    }

    function scheduleSuffixBox(controlEl: HTMLElement, suffixText: string) {
        const box = schedMk('div', 'ai-sched-suffix-box');
        box.append(controlEl, schedMk('span', 'ai-sched-input-suffix', suffixText));
        return box;
    }

    function scheduleChipGroup(items: Array<{label: string}>, onPick: (idx: number) => void) {
        const row = schedMk('div', 'ai-sched-chips');
        const els: HTMLElement[] = [];
        items.forEach((it, idx) => {
            const b = createButton({label: it.label, appearance: 'plain', onClick: () => onPick(idx)});
            b.classList.add('ai-sched-chip');
            els.push(b);
            row.append(b);
        });
        return {row, els};
    }

    function buildScheduleLeftPane(ed: any) {
        const left = schedMk('div', 'ai-sched-col-left');
        const promptBar = schedMk('div', 'ai-sched-prompt-bar');
        promptBar.append(schedMk('span', 'ai-sched-label', '触发指令'));
        const expandBtn = IconButton({
            icon: 'expand-diagonal', accessibleName: '展开指令编辑区', tip: '展开指令编辑区（隐藏右侧设置）', iconSize: 12, variant: 'ghost',
        });
        expandBtn.setAttribute('aria-pressed', 'false');
        expandBtn.addEventListener('click', () => {
            const on = !ed.body.classList.contains('is-prompt-focus');
            ed.body.classList.toggle('is-prompt-focus', on);
            expandBtn.classList.toggle('is-on', on);
            expandBtn.setAttribute('aria-pressed', String(on));
        });
        promptBar.append(expandBtn);

        const meta = schedMk('div', 'ai-sched-prompt-meta');
        ed.charCountEl = schedMk('span', 'ai-sched-char-count', '0 字符');
        meta.append(schedMk('span', 'ai-sched-fmt-chip', 'Markdown'), ed.charCountEl);

        left.append(
            scheduleBlockField('任务名称', ed.nameCtl.element),
            promptBar,
            ed.promptCtl.element,
            meta,
        );
        return left;
    }

    function buildSchedulePlanArea(ed: any) {
        const root = schedMk('div', 'ai-sched-plan-box');

        // once：倒计时与日期时间互斥显隐，只保留当前模式对应的输入控件
        const oncePanel = schedMk('div', 'ai-sched-plan-pane');
        const countdownBox = scheduleSuffixBox(ed.countdownCtl.element, '分钟后');
        const datetimeBox = schedMk('div', 'ai-sched-datetime-box');
        datetimeBox.append(ed.datetimeCtl.element);
        const onceHint = schedMk('div', 'ai-sched-plan-hint');
        oncePanel.append(ed.onceModeSeg.element, countdownBox, datetimeBox, onceHint);

        // interval：独立输入控件 + 常用间隔快捷档位（不再与 cron 共用同一个 input）
        const intervalPanel = schedMk('div', 'ai-sched-plan-pane');
        const intervalBox = scheduleSuffixBox(ed.intervalCtl.element, '分钟');
        const intervalPresets = [{label: '10 分钟', min: 10}, {label: '30 分钟', min: 30}, {label: '1 小时', min: 60}, {label: '每天', min: 1440}];
        const intervalHint = schedMk('div', 'ai-sched-plan-hint');
        const ivChips = scheduleChipGroup(intervalPresets, (i) => {
            ed.intervalCtl.control.value = String(intervalPresets[i].min);
            ed.refreshView();
        });
        intervalPanel.append(intervalBox, ivChips.row, intervalHint);

        // cron：等宽输入 + 常用模板 + 下次触发预览
        const cronPanel = schedMk('div', 'ai-sched-plan-pane');
        const cronPresets = [{label: '每天 09:00', expr: '0 9 * * *'}, {label: '工作日 09:00', expr: '0 9 * * 1-5'}, {label: '每小时', expr: '0 * * * *'}];
        const cronHint = schedMk('div', 'ai-sched-plan-hint');
        const crChips = scheduleChipGroup(cronPresets, (i) => {
            ed.cronCtl.control.value = cronPresets[i].expr;
            ed.refreshView();
        });
        cronPanel.append(ed.cronCtl.element, crChips.row, cronHint);

        root.append(oncePanel, intervalPanel, cronPanel);
        return {
            root, oncePanel, intervalPanel, cronPanel, countdownBox, datetimeBox,
            onceHint, intervalHint, cronHint,
            intervalChips: intervalPresets.map((p, i) => ({el: ivChips.els[i], min: p.min})),
            cronChips: cronPresets.map((p, i) => ({el: crChips.els[i], expr: p.expr})),
        };
    }

    function buildScheduleEnvArea(ed: any) {
        const wrap = schedMk('div', 'ai-sched-env-area');
        wrap.append(scheduleSectionHead('layers', '执行环境'), scheduleBlockField('目标会话', ed.targetCtl.element, 'ai-sched-target-block'));

        const envRow = (label: string, rightNode: HTMLElement) => {
            const r = schedMk('div', 'ai-sched-env-row');
            const ctl = schedMk('div', 'ai-sched-env-ctl');
            ctl.append(rightNode);
            r.append(schedMk('span', 'ai-sched-env-label', label), ctl);
            return r;
        };

        // 模型：唤醒已有会话时由目标会话决定（只读展示），只有「每次新建会话」才可选模型
        const modelSlot = schedMk('div', 'ai-sched-model-slot');
        ed.modelFixedEl = schedMk('div', 'ai-sched-model-fixed', '跟随会话默认');
        ed.modelFixedEl.dataset.tip = '唤醒已有会话时使用该会话当前模型；仅「每次新建会话」可指定模型';
        modelSlot.append(ed.modelCtl.element, ed.modelFixedEl);

        ed.scopeWarnEl = schedMk('div', 'ai-sched-scope-warn', '完全权限：后台触发时命令不进沙箱、不进写审批。');
        ed.scopeWarnEl.hidden = true;
        const scopeWrap = schedMk('div', 'ai-sched-scope-wrap');
        scopeWrap.append(envRow('权限档', ed.scopeCtl.element), ed.scopeWarnEl);

        ed.maxRunsUnitEl = schedMk('span', 'ai-sched-unit-note', '次');
        const runsBox = schedMk('div', 'ai-sched-maxruns-box');
        runsBox.append(ed.maxRunsCtl.element, ed.maxRunsUnitEl);

        wrap.append(envRow('模型', modelSlot), scopeWrap, envRow('最多触发次数', runsBox));
        return wrap;
    }

    function buildScheduleEditorShell(ed: any) {
        ed.body = schedMk('div', 'ai-sched-editor');
        const left = buildScheduleLeftPane(ed);
        const right = schedMk('div', 'ai-sched-col-right');
        const planArea = buildSchedulePlanArea(ed);
        right.append(
            scheduleSectionHead('clock', '触发计划'),
            ed.kindSeg.element,
            planArea.root,
            schedMk('div', 'ai-sched-sep'),
            buildScheduleEnvArea(ed),
        );
        ed.body.append(left, right);

        ed.summaryEl = schedMk('div', 'ai-sched-summary');
        ed.summaryTxtEl = schedMk('span', 'ai-sched-summary-txt');
        ed.summaryEl.append(ed.summaryTxtEl);
        const cancelBtn = createButton({label: '取消', onClick: () => ed.cancel()});
        const saveBtn = createButton({label: ed.isEdit ? '保存' : '创建', variant: 'primary', onClick: () => ed.submit()});
        const footBtns = schedMk('div', 'ai-sched-foot-btns');
        footBtns.append(cancelBtn, saveBtn);
        ed.foot = schedMk('div', 'ai-sched-foot');
        ed.foot.append(ed.summaryEl, footBtns);
        return planArea;
    }

    function submitScheduleEditor(ed: any, io: any) {
        const isEdit = ed.isEdit;
        const input: any = {
            name: ed.nameCtl.control.value.trim(),
            kind: ed.kindSeg.getValue(),
            prompt: ed.promptCtl.control.value.trim(),
            sessionId: ed.targetSel.value,
            scope: ed.scopeCtl.control.value,
            maxRuns: aiClampInt(ed.maxRunsCtl.control.value, 0, 1000000, 0),
        };
        const commit = () => {
            const call = isEdit
                ? io.backend.AIScheduleUpdate(io.existing.id, input)
                : io.backend.AIScheduleCreate(input);
            Promise.resolve(call).then(() => {
                io.closeAIDialog();
                io.onDone();
                io.flash((isEdit ? '已保存定时任务：' : '已创建定时任务：') + (input.name || '（未命名）'));
            }).catch((e: any) => io.flash('保存失败：' + ((e && e.message) || e), true));
        };
        if (input.kind === 'once') {
            const parsed = resolveOnceAt({
                mode: ed.onceModeSeg.getValue() as 'countdown' | 'datetime',
                minutes: Number(ed.countdownCtl.control.value),
                datetime: ed.datetimeCtl.control.value,
            });
            if (!parsed.ok) { io.flash(parsed.error, true); return; }
            input.at = parsed.at;
        } else if (input.kind === 'interval') {
            input.intervalMinutes = aiClampInt(ed.intervalCtl.control.value.trim(), 0, 525600, 0);
            if (input.intervalMinutes <= 0) { io.flash('请填写循环间隔（分钟）', true); return; }
        } else {
            input.cron = ed.cronCtl.control.value.trim();
            if (!input.cron) { io.flash('请填写 cron 表达式', true); return; }
        }
        // 新建会话的模型：拆 'profileId|modelId'（绑定已有会话由会话自身模型决定）
        if (!input.sessionId) {
            const ref = ed.modelCtl.control.value;
            if (ref && ref.includes('|')) {
                const [pid, mid] = ref.split('|');
                input.profileId = pid;
                input.modelId = mid;
            }
        }
        const settingsDefault = normalizeScheduleScope(io.getConfig().defaultScope);
        if (input.scope === 'full' && settingsDefault !== 'full' && io.confirmFullPermission) {
            io.confirmFullPermission(commit, {
                top: true,
                title: '允许定时任务使用完全权限？',
                intro: '该任务触发时，AI 将以完全权限运行：命令不进沙箱、可写工作区外任意路径、且不进写审批。',
                note: '任务在后台触发，无人在场确认写操作。请只在信任当前设备与触发时段上下文时开启。',
            });
        } else {
            commit();
        }
    }
    // ---- 定时任务触发（sched-fire）----
    // 多窗口去重：广播会被所有窗口收到。指定目标会话的任务只由持有该会话的窗口执行，
    // 无人认领则 700ms 后由第一个收到的窗口报告失败；新建会话类任务优先由聚焦窗口执行，
    // 其余窗口让路 250ms 后先到先得（localStorage 标记）。

    function aiDelay(ms: any) {
        return new Promise((resolve: any) => setTimeout(resolve, ms));
    }

    async function handleScheduleFire(fire: any) {
        if (!fire || !fire.scheduleId) return;
        const key = schedFireKey(fire.scheduleId, fire.runNo);
        const claimed = () => {
            if (kvGet(key)) return false;
            kvSet(key, String(Date.now())); // 写不进（配额/隐私模式）也算认领，同原实现
            return true;
        };
        const prompt = aiTextOf(fire.prompt);
        const prefix = '[定时任务 · ' + (aiTextOf(fire.name) || fire.scheduleId) + ']';
        const target = fire.sessionId ? getSessions().find((s: any) => s.id === fire.sessionId) : null;
        if (fire.sessionId && !target) {
            // 本窗口不持有目标会话：等可能的持有窗口认领，无人认领则报告失败
            setTimeout(() => {
                if (kvGet(key) || !claimed()) return;
                flash('定时任务「' + (aiTextOf(fire.name) || fire.scheduleId) + '」的目标会话不存在', true);
                if (backend.AIScheduleSetResult) {
                    Promise.resolve(backend.AIScheduleSetResult(fire.scheduleId, false, '目标会话不存在')).catch(() => {});
                }
            }, 700);
            return;
        }
        if (!document.hasFocus()) {
            await aiDelay(250);
            if (kvGet(key)) return;
        }
        if (!claimed()) return;
        await runScheduledTurn(fire, target, prefix, prompt);
    }

    // 注入走「会话信箱」（§4.13）：不再 open(true) 强开面板、不再 switchSession 切走用户视图，
    // 也不再 30s 忙等——目标空闲时静默起一轮，忙则排到它下一轮边界（本轮结束后消费）。
    // 失败才 flash + 回写 AIScheduleSetResult（语义与改造前一致）。
    async function runScheduledTurn(fire: any, target: any, prefix: any, prompt: any) {
        const name = aiTextOf(fire.name) || fire.scheduleId;
        try {
            if (!deliverAgentNotice) throw new Error('当前版本不支持静默注入');
            // 跨工作区口径（§4.13.4）：系统上下文按「本窗口工作区」解析，跨工作区目标注入会拿到
            // 错的工作区规则——保持改造前的失败分支，不在这儿顺手改权限语义。
            if (target && typeof ctx.isSessionLocal === 'function' && !ctx.isSessionLocal(target)) {
                throw new Error('目标会话属于其他工作区，请到对应工作区的窗口处理');
            }
            if (target && hasArchivedSideOwner(target, getSessions())) throw new Error('主会话已归档，请先取消归档');
            let session = target;
            const bound = !!session;
            if (!session) {
                // 「每次新建会话」形态：没有目标就没有可注入的对象，仍然建一个（用户预期是新对话）
                newSession();
                session = currentSession();
                if (!session) throw new Error('无法创建会话');
                // 触发时落模型（profileId/modelId 仅在新建会话任务里有意义）
                if (pinSessionModel && (fire.profileId || fire.modelId)) {
                    try { pinSessionModel(session, fire.profileId || '', fire.modelId || ''); } catch (e: any) {}
                }
            }
            // 解析任务权限档：inherit+绑定会话→沿用会话档；inherit+新建→设置默认档；显式档直接用。
            const cfg = getConfig() || {};
            const settingsDefault = cfg.defaultScope || 'auto';
            const effectiveScope = resolveScheduleScope(
                fire.scope, currentScopeOf(session), settingsDefault, bound);
            const beforeScope = currentScopeOf(session);
            // 档位写口归 session/ai-session-permission：面板外地改档也要通知当前面板收敛胶囊
            ctx.writeScope(session, effectiveScope);
            // 权限变化只提醒用户，任务正文独立投递。
            if (effectiveScope === 'full' && beforeScope !== 'full') {
                const detail = '定时任务「' + name + '」已将「' + (session.title || session.id) +
                    '」设为完全权限。命令不进沙箱，可写工作区外路径，无写审批。可在会话权限菜单调低。';
                flash(detail, true);
                notifyFailure('定时任务 · 完全权限提醒', detail, {key: 'schedule-scope-' + session.id, kind: 'warn'});
            }
            if (session.archivedAt) {
                // 用户自己设的定时任务，唤醒即恢复归档（§4.13.4：与「外部投递拒收归档会话」是两套语义）
                setSessionArchiveGroup(session, getSessions(), false);
                persistSessions();
                ctx.ui.renderSessionList();
                flash('定时任务目标会话已归档，已自动取消归档：' + (session.title || '新会话'));
            }
            const receipt = deliverAgentNotice(session, {
                kind: 'schedule',
                label: '定时任务 · ' + name,
                content: prefix + '\n' + prompt,
            });
            if (!receipt || !receipt.ok) {
                const reason = receipt && receipt.reason;
                throw new Error(reason === 'gone' ? '目标会话已不存在'
                    : (reason === 'archived' ? '目标会话已归档' : '注入失败（' + (reason || '未知') + '）'));
            }
            const woke = receipt.woke === true;
            flash('定时任务「' + name + '」已触发（第 ' + (fire.runNo || 1) + ' 次' +
                (woke ? '' : '，已排入目标会话的信箱') + '）');
            if (backend.AIScheduleSetResult) {
                Promise.resolve(backend.AIScheduleSetResult(fire.scheduleId, true,
                    '第 ' + (fire.runNo || 1) + ' 次触发已注入会话' + (woke ? '' : '（排队等待中）'))).catch(() => {});
            }
        } catch (e: any) {
            const detail = String((e && e.message) || e);
            flash('定时任务「' + name + '」触发失败：' + detail, true);
            // A 级：定时任务在后台触发，失败没人盯着状态栏——必须送消息中心。
            notifyFailure('定时任务触发失败', '「' + name + '」：' + detail, {key: 'schedule-fire', kind: 'error'});
            if (backend.AIScheduleSetResult) {
                Promise.resolve(backend.AIScheduleSetResult(fire.scheduleId, false, String((e && e.message) || e))).catch(() => {});
            }
        }
    }

    // ---- 自动化对话框（会话侧栏「自动化」按钮）：设置面板同款模态，任务按对话分组 + 全套操作 ----
    // 行操作（启停 / 编辑 / 删除）复用设置页的 renderScheduleRow，变化后原位重建本对话框。
    function openAutomationDialog() {
        if (!backend.AIScheduleList || !backend.AIScheduleCreate) {
            flash('当前版本不支持定时任务');
            return;
        }
        const body = document.createElement('div');
        body.className = 'ai-automation-body';
        const build = (list: any) => {
            body.textContent = '';
            const tasks = Array.isArray(list) ? list : [];
            const localGroups = new Map(); // sessionId → tasks（保持首次出现顺序）
            let unbound: any[] = [];
            let foreign = 0;
            for (const s of tasks) {
                if (!s.sessionId) {
                    unbound.push(s);
                    continue;
                }
                const session = getSessions().find((x: any) => x.id === s.sessionId);
                const local = session && (typeof ctx.isSessionLocal !== 'function' || ctx.isSessionLocal(session));
                if (!local) {
                    foreign += 1;
                    continue;
                }
                if (!localGroups.has(s.sessionId)) localGroups.set(s.sessionId, []);
                localGroups.get(s.sessionId).push(s);
            }
            const addGroup = (title: any, rows: any) => {
                const groupTitle = document.createElement('div');
                groupTitle.className = 'ai-automation-group';
                groupTitle.textContent = title;
                body.appendChild(groupTitle);
                for (const s of rows) body.appendChild(renderScheduleRow(s, openAutomationDialog));
            };
            // 组间按会话最近活动排序（最近用过的对话靠上）
            const orderedSessions = [...localGroups.keys()].map((id: any) => getSessions().find((x: any) => x.id === id))
                .filter((s: SessionLike | undefined): s is SessionLike => !!s)
                .sort((a: any, b: any) => sessionActivity(b) - sessionActivity(a));
            for (const session of orderedSessions) {
                addGroup('会话「' + (session.title || '新会话') + '」', localGroups.get(session.id));
            }
            if (unbound.length) addGroup('每次新建会话', unbound);
            if (foreign) {
                const note = document.createElement('div');
                note.className = 'ai-automation-group';
                note.textContent = '另有 ' + foreign + ' 个任务在其他工作区 / 已失效的会话';
                body.appendChild(note);
            }
            if (!localGroups.size && !unbound.length) {
                const empty = document.createElement('div');
                empty.className = 'ai-automation-empty';
                const span = document.createElement('span');
                span.textContent = foreign ? '本工作区还没有定时任务' : '还没有定时任务';
                empty.appendChild(span);
                body.appendChild(empty);
            }
        };
        build(scheduleListCache);
        // 统一刷新：走 refreshSchedulesUI（缓存 / 头部胶囊 / chips 弹层一起更新），
        // 完成后对话框仍开着才原位重建（用户可能已切到编辑器）
        refreshSchedulesUI((list: any) => {
            if (body.isConnected) build(list);
        });
        const foot = [
            dialogButton('全部管理…', 'dlg-btn', () => { closeAIDialog(); if (openSchedulesPage) openSchedulesPage(); else if (typeof ctx.openSettings === 'function') ctx.openSettings('schedules'); }),
            dialogButton('新建任务…', 'dlg-btn primary', () => openScheduleEditor(null)),
            dialogButton('关闭', 'dlg-btn', closeAIDialog),
        ];
        openAIDialog('自动化 · 定时任务', [body], foot);
    }

    // 供会话列表的「定时」胶囊取数：按 sid 返回该会话启用的任务（与头部胶囊同源口径）。
    function tasksOf(sid: any) {
        return tasksOfSession(sid);
    }

    // 供会话列表的「定时」胶囊点击：把弹层口径切到那条会话并打开，锚点用被点的胶囊。
    function openPopForSession(session: any, anchor: any) {
        if (!session || !session.id) return;
        popSessionId = session.id;
        refreshSchedulesUI();
        // 先收再开：toggle 语义下若弹层正开着 schedules，直接 toggle 会关掉它。
        if (typeof ctx.hideChipsPop === 'function') ctx.hideChipsPop();
        if (typeof ctx.togglePop === 'function') ctx.togglePop(anchor || chipEl());
    }

    function summaryState(sessionId?: string) {
        const mine = sessionId ? tasksOfSession(sessionId) : currentSessionTasks();
        return {visible: mine.length > 0, count: mine.length, text: mine.length ? String(mine.length) : ''};
    }

    return {renderScheduleSettings, mountSchedules, renderScheduleRow, renderSchedulePop, renderChip, syncChip, summaryState, openScheduleEditor, openAutomationDialog, openPopForSession, tasksOf, aiDelay, handleScheduleFire, runScheduledTurn};
}
