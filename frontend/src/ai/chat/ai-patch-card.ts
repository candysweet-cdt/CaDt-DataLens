// ai-patch-card.js：补丁审批卡（composer 接管区的待审批卡 + 已裁决后的结果态正文）。
// 从 ai-takeover.js 拆出（frontend-split-phase3 A2，同域兄弟模块）；ctx 与宿主同源，
// 宿主分发器 updateComposerTakeover 经 extras 注入（构造期分发器未定义，惰性箭头延迟解析）。
// 函数体逐字搬移；el0 随唯一消费域迁入本模块。
import {bindObjectSource} from '../../core/ai-settings/composer-objects.ts';
import {el as domEl} from '../../core/dom.ts';
import {createSegmentedControl} from '../../core/ui/segmented-control.ts';
import {iconSvg} from '../../core/icons.ts';
import {aiNowId} from '../core/ai-constants.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';
import type {AIDomRefs} from '../panel/ai-dom-refs.ts';
import type {SessionLike} from '../core/ai-contract-types.ts';

/**
 * createAIPatchCard 的依赖。
 *
 * 值类型按**本模块内实际的 `ctx.xxx` 用法**写（deps 契约类型化 S5 收窄）。
 * 本模块是 propose_patch 审批卡的宿主：只碰接管区 DOM、审批登记口与落盘，不持有审批表。
 */
export type AIPatchCardDeps = {
    /** 宿主界面重绘出口（D 类：散回调收成 1 个契约，见 core/ai-ui-port.ts）。 */
    ui: AIUiPort;
    /** 折叠态箭头 SVG 字面量（直接赋 `innerHTML`）。 */
    AI_CHEVRON_SVG: string;
    /** 审批决定；补丁卡不给授权粒度（第三参恒为 ''，即仅本次）。 */
    decideApproval: (toolMessage: unknown, approved: boolean, remember?: string) => unknown;
    el: Pick<AIDomRefs,'takeover'>;
    getApprovalTakeoverCollapsed: () => boolean;
    /** 当前接管卡的 key（换卡时据此复位收起态）。 */
    getApprovalTakeoverKey: () => string;
    /** 审批在等人时响一次的提醒（宿主 markWaitingOnUser）；未注入时静默跳过。 */
    notifyWaiting: ((session: SessionLike, approval: unknown, title: string, body: string) => void) | null;
    /** 打开补丁文件（真路径）或虚拟预览。 */
    openPath: (path: string) => unknown;
    /**
     * 登记一条待审批（真实现是宿主 `pendingApprovals.set(key, entry)`）。
     * 收成函数：审批表是宿主的审批通道（写 / 命令 / 动作 / worktree 共用，
     * 20 处读写），补丁卡只是其中一个登记方，不该拿到整张表。
     */
    registerPending: (key: string, entry: unknown) => void;
    /** 会话落盘（补丁待审批状态要能跨重启读到）。 */
    persistSessions: () => unknown;
    setApprovalTakeoverCollapsed: (collapsed: boolean) => void;
    setApprovalTakeoverKey: (key: string) => void;
};

function bindPatchCardSource(el: HTMLElement, approval: any) {
    const {root, patchId, summary} = approval;
    if (!root || !patchId || !approval.patchPath || approval.preview?.provider === 'snapshot') return;
    bindObjectSource(el, () => [{kind: 'patch', id: patchId, root, label: summary || '补丁'}]);
}

export function createAIPatchCard(ctx: AIPatchCardDeps, extras?: any) {
    const el = ctx.el;
    const openPath = ctx.openPath;
    const persistSessions = ctx.persistSessions;
    const decideApproval = ctx.decideApproval;
    // 登记入口（宿主审批通道的写口）——本模块不持有审批表
    const registerPending = ctx.registerPending;
    const getApprovalTakeoverKey = ctx.getApprovalTakeoverKey;
    const setApprovalTakeoverKey = ctx.setApprovalTakeoverKey;
    const getApprovalTakeoverCollapsed = ctx.getApprovalTakeoverCollapsed;
    const setApprovalTakeoverCollapsed = ctx.setApprovalTakeoverCollapsed;
    const AI_CHEVRON_SVG = ctx.AI_CHEVRON_SVG;
    // 等待用户拍板的统一提醒（ai-panel 的 markWaitingOnUser）：补丁审批走的是本模块自己的
    // 登记路径（不经 registerPendingApproval），不单独接一下就会「卡片在等人、通知不响」。
    const notifyWaiting = typeof ctx.notifyWaiting === 'function' ? ctx.notifyWaiting : null;
    const updateComposerTakeover = extras.updateComposerTakeover;

    function requestPatchApproval(session?: any, toolMessage?: any, preview?: any, allowApply?: any) {
        // 停止竞态：PatchSave / 导出等 await 期间用户可能已停止本工具；此时再注册 pending
        // 卡会永久挂起并顶掉下一轮的审批（复查）。
        if (toolMessage && toolMessage.interrupted) {
            return Promise.resolve({approved: false, cancelled: true});
        }
        const approval = {
            kind: 'patch',
            state: 'pending',
            summary: preview.summary || toolMessage.name,
            relPath: preview.summary || '补丁',
            planId: preview.planId,
            patchId: preview.patchId,
            patchPath: preview.patchPath,
            root: preview.root,
            mode: 'partial', // AI 侧默认允许部分成功（§9.7.1）
            selected: (preview.files || []).filter((f?: any) => f.status === 'ok').map((f?: any) => f.relPath),
            preview,
            allowApply: allowApply !== false,
        };
        toolMessage.approval = approval;
        toolMessage.status = 'pending';
        toolMessage.content = '等待用户审批补丁…';
        persistSessions();
        ctx.ui.refreshToolWrap(session, toolMessage);
        const key = toolMessage.toolCallId || aiNowId('patch-');
        const entry = {session, toolMessage, resolve: null, approval};
        registerPending(key, entry);
        updateComposerTakeover(true);
        ctx.ui.renderSessionList();
        if (notifyWaiting) {
            notifyWaiting(session, approval, 'AI 待审批',
                (session.title || '会话') + ' · 补丁待审批：' + (approval.summary || approval.relPath || '未命名'));
        }
        return new Promise((resolve?: any) => {
            entry.resolve = resolve;
        });
    }

    function renderPatchTakeover(entry?: any) {
        const toolMessage = entry.toolMessage;
        const approval = entry.approval;
        const preview = approval.preview || {files: []};
        const files = preview.files || [];
        const takeoverKey = 'patch:' + (toolMessage.toolCallId || aiNowId('patch-'));
        el.takeover.dataset.takeoverKey = takeoverKey;
        // 与单文件审批一致：临时收起只影响显示，审批本身不取消
        if (getApprovalTakeoverKey() !== takeoverKey) {
            setApprovalTakeoverKey(takeoverKey);
            setApprovalTakeoverCollapsed(false);
        }
        el.takeover.textContent = '';
        if (getApprovalTakeoverCollapsed()) {
            const bar = document.createElement('button');
            bar.type = 'button';
            bar.className = 'ai-takeover-bar';
            const barIcon = document.createElement('span');
            barIcon.className = 'ai-takeover-icon';
            barIcon.innerHTML = iconSvg('diff', 14);
            const barText = document.createElement('span');
            barText.className = 'ai-takeover-bar-text';
            barText.textContent = '补丁待审批 · ' + (approval.summary || '未命名');
            bindPatchCardSource(bar, approval);
            const barStat = document.createElement('span');
            barStat.className = 'ai-approval-stat';
            barStat.append(domEl('span', 'add', '+' + (preview.added || 0)), domEl('span', 'del', '−' + (preview.removed || 0)));
            const chev = document.createElement('span');
            chev.className = 'ai-takeover-collapse';
            chev.innerHTML = AI_CHEVRON_SVG;
            bar.append(barIcon, barText, barStat, chev);
            bar.addEventListener('click', () => {
                setApprovalTakeoverCollapsed(false);
                updateComposerTakeover(true);
            });
            el.takeover.appendChild(bar);
            return;
        }
        const card = document.createElement('div');
        card.className = 'ai-takeover-card ai-patch-takeover';
        const head = document.createElement('div');
        head.className = 'ai-takeover-head';
        const icon = document.createElement('span');
        icon.className = 'ai-takeover-icon';
        icon.innerHTML = iconSvg('diff', 14);
        const title = document.createElement('span');
        title.className = 'ai-takeover-title';
        title.textContent = '补丁审批 · ' + (approval.summary || '未命名');
        bindPatchCardSource(head, approval);
        const stat = document.createElement('span');
        stat.className = 'ai-takeover-stat';
        stat.append(
            domEl('span', 'add', '+' + (preview.added || 0)),
            domEl('span', 'del', '−' + (preview.removed || 0)),
            domEl('span', 'files', files.length + ' 文件'),
        );
        // 临时收起：折叠整卡为细条，方便继续查看上方消息；审批本身不受影响
        const collapse = document.createElement('button');
        collapse.type = 'button';
        collapse.className = 'ai-takeover-collapse';
        collapse.innerHTML = AI_CHEVRON_SVG;
        collapse.setAttribute('aria-label', '收起补丁审批卡');
        collapse.addEventListener('click', () => {
            setApprovalTakeoverCollapsed(true);
            updateComposerTakeover(true);
        });
        head.append(icon, title, stat, collapse);
        card.appendChild(head);

        const body = document.createElement('div');
        body.className = 'ai-takeover-body';
        const list = document.createElement('div');
        list.className = 'ai-patch-filelist';
        for (const f of files) {
            const row = document.createElement('label');
            row.className = 'ai-patch-filerow ' + (f.status || '');
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = approval.selected.includes(f.relPath);
            box.disabled = f.status !== 'ok' && (preview.provider === 'snapshot' || approval.mode === 'atomic');
            box.addEventListener('change', () => {
                const set = new Set(approval.selected);
                if (box.checked) set.add(f.relPath);
                else set.delete(f.relPath);
                approval.selected = Array.from(set);
                persistSessions();
                updateComposerTakeover(true);
            });
            const path = document.createElement('span');
            path.className = 'ai-patch-path';
            path.textContent = f.relPath;
            const statEl = document.createElement('span');
            statEl.className = 'ai-patch-stat';
            statEl.append(domEl('span', 'add', '+' + (f.added || 0)), domEl('span', 'del', '−' + (f.removed || 0)));
            const badge = document.createElement('span');
            badge.className = 'ai-patch-badge ' + (f.status || '');
            badge.textContent = ({ok: '可应用', skipped: '已包含', conflict: '冲突', blocked: '不可用', unsupported: '不支持'} as Record<string, any>)[f.status] || f.status;
            row.append(box, path);
            if (f.kind === 'add') row.appendChild(domEl('span', 'ai-patch-kind', '新建'));
            else if (f.kind === 'delete') row.appendChild(domEl('span', 'ai-patch-kind danger', '删除'));
            row.append(statEl, badge);
            list.appendChild(row);
            if (preview.provider === 'snapshot' && f.detail) {
                const view = document.createElement('details');
                view.append(domEl('summary', 'ai-patch-reason', '审阅三方合并结果'),
                    domEl('pre', 'ai-patch-reason', f.detail));
                list.appendChild(view);
            }
            if (f.reason) {
                const reason = document.createElement('div');
                reason.className = 'ai-patch-reason';
                reason.textContent = '→ ' + f.reason;
                list.appendChild(reason);
            }
        }
        body.appendChild(list);

        const modeRow = document.createElement('div');
        modeRow.className = 'ai-approval-remember ai-patch-moderow';
        const modeLabel = document.createElement('label');
        const modeText = document.createElement('span');
        modeText.textContent = '应用模式：';
        // 两段式切换钮：选项与业务回调由补丁卡定义，通用组件只负责渲染和选中态。
        const modeGroup = createSegmentedControl([
            {value: 'partial', label: '允许部分成功'},
            {value: 'atomic', label: '整体成功'},
        ], {
            value: approval.mode,
            ariaLabel: '补丁应用模式',
            semantics: 'radio',
            size: 'sm',
            onChange: (value) => {
                approval.mode = value;
                persistSessions();
                updateComposerTakeover(true);
            },
        }).element;
        modeLabel.append(modeText, modeGroup);
        modeRow.appendChild(modeLabel);
        if (preview.provider !== 'snapshot') body.appendChild(modeRow);
        card.appendChild(body);

        const foot = document.createElement('div');
        foot.className = 'ai-takeover-foot ai-approval-takeover-foot';
        // 详情入口：打开 .patch 的补丁视图（逐文件状态、逐行 diff、撤销都在那边）
        const detail = document.createElement('button');
        detail.type = 'button';
        detail.className = 'dlg-btn';
        detail.textContent = '查看详情';
        detail.disabled = !approval.patchPath;
        detail.addEventListener('click', () => {
            if (approval.patchPath) openPath(approval.patchPath);
        });
        if (preview.provider !== 'snapshot') foot.appendChild(detail);
        const actions = document.createElement('div');
        actions.className = 'ai-approval-actions';
        const deny = document.createElement('button');
        deny.type = 'button';
        deny.className = 'dlg-btn';
        deny.textContent = '放弃';
        deny.addEventListener('click', () => decideApproval(toolMessage, false, ''));
        const apply = document.createElement('button');
        apply.type = 'button';
        apply.className = 'dlg-btn primary';
        const okCount = files.filter((f?: any) => f.status === 'ok' && approval.selected.includes(f.relPath)).length;
        apply.textContent = '应用（' + okCount + ' 个' + (approval.mode === 'partial' ? '，其余跳过' : '') + '）';
        apply.disabled = okCount === 0;
        apply.addEventListener('click', () => decideApproval(toolMessage, true, ''));
        actions.append(deny, apply);
        foot.appendChild(actions);
        card.appendChild(foot);
        el.takeover.appendChild(card);
    }

    // 结果态（已裁决）：展示逐文件结果与撤销提示
    function renderPatchApprovalBody(container?: any, message?: any, approval?: any) {
        const meta = document.createElement('div');
        meta.className = 'ai-approval-meta';
        const path = document.createElement('span');
        path.className = 'ai-approval-path';
        path.textContent = approval.summary || '补丁';
        bindPatchCardSource(meta, approval);
        meta.appendChild(path);
        const stat = document.createElement('span');
        stat.className = 'ai-approval-stat';
        stat.textContent = '模式：' + (approval.mode === 'partial' ? '允许部分成功' : '整体成功');
        meta.appendChild(stat);
        container.appendChild(meta);

        const res = approval.result;
        // 已裁决后仍可跳回补丁视图：逐文件状态、逐行 diff、撤销都在那边
        const appendDetailLink = (applied?: any) => {
            if (!approval.patchPath) return;
            const more = domEl('div', 'ai-approval-more');
            const link = domEl('button', 'patch-link', applied ? '在补丁视图中查看 / 撤销' : '在补丁视图中查看详情') as HTMLButtonElement;
            link.type = 'button';
            link.addEventListener('click', () => openPath(approval.patchPath));
            more.appendChild(link);
            container.appendChild(more);
        };
        if (approval.state === 'denied') {
            container.appendChild(domEl('div', 'ai-approval-result denied', '已放弃，文件未修改'));
            appendDetailLink(false);
            return;
        }
        if (approval.state === 'cancelled') {
            container.appendChild(domEl('div', 'ai-approval-result cancelled', '审批已取消'));
            appendDetailLink(false);
            return;
        }
        if (!res) {
            container.appendChild(domEl('div', 'ai-approval-result', '正在应用补丁…'));
            return;
        }
        const box = domEl('div', 'ai-approval-result ' + (res.applied > 0 ? 'approved' : 'failed'));
        if (res.applied > 0) {
            box.textContent = '已应用 ' + res.applied + ' 个文件' + (res.skipped ? '，跳过 ' + res.skipped + ' 个' : '') + (approval.patchPath && res.mode === 'partial' && res.skipped ? '（可在补丁视图里撤销）' : '');
        } else {
            box.textContent = '未应用任何更改' + (res.message ? '：' + res.message : '');
        }
        container.appendChild(box);
        if (res.files && res.files.length) {
            const list = domEl('div', 'ai-approval-output');
            list.textContent = res.files.map((f?: any) => {
                const label = ({applied: '✓ 已应用', skipped: '⚠ 已跳过', failed: '✗ 失败', notapplied: '· 未执行'} as Record<string, any>)[f.status] || f.status;
                return label + ' ' + f.relPath + (f.reason ? '（' + f.reason + '）' : '');
            }).join('\n');
            container.appendChild(list);
        }
        appendDetailLink(res.applied > 0);
    }

    return {requestPatchApproval, renderPatchTakeover, renderPatchApprovalBody};
}
