// ai-action-approval-card.js：通用动作审批卡（composer 接管区的 kind='action'）。
// 高危 app_control 动作（修改危险设置 / 安装卸载插件）共用：动作、目标、原值→新值、
// 发起会话、来源与危险度（低/中/高）一眼可核对；一次性授权，不提供「记住」。
// ctx 与 ai-takeover 同源（el / decideApproval / takeover 访问器），分发器经 extras 惰性注入。
import {iconSvg} from '../../core/icons.ts';
import {createCheckbox} from '../../core/ui/form-controls.ts';

const RISK_LABELS = {low: '低风险', medium: '中风险', high: '高风险'};

/**
 * createAIActionApprovalCard 的依赖（由模块内实际用法反推，值类型暂标 any）。
 *
 * 依赖倒置第 1 步：先让 deps-shape 守卫能看见这个工厂，再做契约收口。
 */
export type AIActionApprovalCardDeps = {
    AI_CHEVRON_SVG: any;
    decideApproval: (...args: any[]) => any;
    el: any;
    getApprovalTakeoverCollapsed: (...args: any[]) => any;
    getApprovalTakeoverKey: (...args: any[]) => any;
    setApprovalTakeoverCollapsed: (...args: any[]) => any;
    setApprovalTakeoverKey: (...args: any[]) => any;
};

export function createAIActionApprovalCard(ctx: AIActionApprovalCardDeps, extras: any) {
    const el = ctx.el;
    const decideApproval = ctx.decideApproval;
    const getApprovalTakeoverKey = ctx.getApprovalTakeoverKey;
    const setApprovalTakeoverKey = ctx.setApprovalTakeoverKey;
    const getApprovalTakeoverCollapsed = ctx.getApprovalTakeoverCollapsed;
    const setApprovalTakeoverCollapsed = ctx.setApprovalTakeoverCollapsed;
    const AI_CHEVRON_SVG = ctx.AI_CHEVRON_SVG;
    const updateComposerTakeover = extras.updateComposerTakeover;

    function renderActionTakeover(entry: any) {
        const toolMessage = entry.toolMessage;
        const approval = entry.approval;
        const risk = ['low', 'medium', 'high'].includes(approval.risk) ? approval.risk : 'medium';
        const titleText = approval.actionTitle || '动作审批';
        // 「记住」勾选框文案：调用方给 rememberLabel 时用；旧的脚本审批沿用默认文案
        const rememberLabel = approval.rememberLabel || (approval.scriptHash ? '本会话允许相同脚本' : '');
        const takeoverKey = 'approval:' + (toolMessage.toolCallId || '');
        el.takeover.dataset.takeoverKey = takeoverKey;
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
            barIcon.innerHTML = iconSvg('shield', 14);
            const barText = document.createElement('span');
            barText.className = 'ai-takeover-bar-text';
            barText.textContent = '动作待审批 · ' + titleText;
            const chev = document.createElement('span');
            chev.className = 'ai-takeover-collapse';
            chev.innerHTML = AI_CHEVRON_SVG;
            bar.append(barIcon, barText, chev);
            bar.addEventListener('click', () => {
                setApprovalTakeoverCollapsed(false);
                updateComposerTakeover(true);
            });
            el.takeover.appendChild(bar);
            return;
        }
        const card = document.createElement('div');
        card.className = 'ai-takeover-card ai-approval-takeover ai-action-takeover risk-' + risk;
        const head = document.createElement('div');
        head.className = 'ai-takeover-head';
        const icon = document.createElement('span');
        icon.className = 'ai-takeover-icon';
        icon.innerHTML = iconSvg('shield', 14);
        const title = document.createElement('span');
        title.className = 'ai-takeover-title';
        title.textContent = titleText;
        const badge = document.createElement('span');
        badge.className = 'ai-action-risk risk-' + risk;
        badge.textContent = (RISK_LABELS as Record<string, string>)[String(risk)] || '';
        const collapse = document.createElement('button');
        collapse.type = 'button';
        collapse.className = 'ai-takeover-collapse';
        collapse.innerHTML = AI_CHEVRON_SVG;
        collapse.setAttribute('aria-label', '收起审批卡');
        collapse.addEventListener('click', () => {
            setApprovalTakeoverCollapsed(true);
            updateComposerTakeover(true);
        });
        head.append(icon, title, badge, collapse);

        const body = document.createElement('div');
        body.className = 'ai-takeover-body';
        const detail = document.createElement('div');
        detail.className = 'ai-action-detail';
        const addRow = (key: any, value: any, opts?: any) => {
            const options = opts || {};
            const row = document.createElement('div');
            row.className = 'ai-action-row';
            const keyEl = document.createElement('span');
            keyEl.className = 'ai-action-key';
            keyEl.textContent = key;
            const valEl = document.createElement('span');
            valEl.className = 'ai-action-val' + (options.mono ? ' mono' : '') + (options.scroll ? ' ai-action-script' : '');
            valEl.textContent = value == null || value === '' ? '—' : String(value);
            row.append(keyEl, valEl);
            detail.appendChild(row);
        };
        addRow('动作', approval.actionName === 'set_setting' ? '修改设置'
            : approval.actionName === 'install_plugin' ? '安装插件'
                : approval.actionName === 'uninstall_plugin' ? '卸载插件'
                    : (approval.actionName || '应用操作'));
        if (approval.scriptHash) {
            // 脚本审批：展示独立的 scriptText 全文（不经 target 截断），与执行的脚本是同一段。
            addRow('脚本', approval.scriptText || '（无内容）', {mono: true, scroll: true});
        } else if (approval.target) {
            addRow('目标', approval.target);
        }
        if (approval.oldValue || approval.newValue) {
            addRow('变更', (approval.oldValue || '—') + '  →  ' + (approval.newValue || '—'));
        }
        if (approval.origin) addRow('来源', approval.origin);
        const owner = approval.ownerSessionId || (entry.session && entry.session.id) || '';
        const ownerTitle = entry.session && entry.session.title ? entry.session.title : '';
        addRow('发起会话', (ownerTitle ? ownerTitle + ' · ' : '') + (owner || '—'), {mono: true});
        body.appendChild(detail);
        // 风险提示合并成一块面板 + 编号清单：原先是每条一个整行红底块，四条叠起来红色铺满半张卡，
        // 反而看不出哪条最关键。现在底色只铺一次（面板），条目之间靠细线分隔，红色只当墨水用。
        const noteTexts = (approval.warnings || []).map((warning: any) => String(warning));
        if (risk === 'high') {
            // 带「记住」勾选框时不能说「不会记住」（M2：文案自相矛盾）；文案跟着 rememberLabel 走
            noteTexts.push(rememberLabel
                ? '高风险操作：批准后会立即执行；勾选「' + rememberLabel + '」后，同类操作在本会话不再重复询问。'
                : '高风险操作：批准后会立即执行，且不会记住本次授权。');
        }
        if (noteTexts.length) {
            const notes = document.createElement('div');
            notes.className = 'ai-action-notes' + (risk === 'high' ? ' danger' : '');
            const notesHead = document.createElement('div');
            notesHead.className = 'ai-action-notes-head';
            const notesIcon = document.createElement('span');
            notesIcon.className = 'ai-action-notes-icon';
            notesIcon.innerHTML = iconSvg('warn', 12);
            const notesLabel = document.createElement('span');
            notesLabel.textContent = noteTexts.length + (risk === 'high' ? ' 项风险提示' : ' 项提示');
            notesHead.append(notesIcon, notesLabel);
            notes.appendChild(notesHead);
            noteTexts.forEach((text: any, index: number) => {
                const note = document.createElement('div');
                note.className = 'ai-action-note';
                const num = document.createElement('span');
                num.className = 'ai-action-note-num';
                num.textContent = String(index + 1);
                const noteText = document.createElement('span');
                noteText.className = 'ai-action-note-text';
                noteText.textContent = text;
                note.append(num, noteText);
                notes.appendChild(note);
            });
            body.appendChild(notes);
        }

        const foot = document.createElement('div');
        foot.className = 'ai-takeover-foot ai-approval-takeover-foot';
        const hint = document.createElement('span');
        hint.className = 'ai-takeover-hint';
        hint.textContent = '由 AI 发起 · 批准后才执行';
        // 「记住」勾选框：调用方给 rememberLabel 时画（页面操作「本会话允许操作该站点」）；
        // 旧的 scriptHash 审批沿用同一勾选框，文案缺省为「本会话允许相同脚本」。
        let sessionBox = null;
        if (rememberLabel) {
            const box = createCheckbox({
                label: rememberLabel,
                attrs: {'data-ai-action-remember': 'session'},
            });
            sessionBox = box.control;
            foot.appendChild(box.element);
        }
        const actions = document.createElement('div');
        actions.className = 'ai-approval-actions';
        const readRemember = () => (sessionBox && sessionBox.checked ? 'session' : '');
        const deny = document.createElement('button');
        deny.type = 'button';
        deny.className = 'dlg-btn';
        deny.textContent = '拒绝';
        // 拒绝不携带 remember：避免审计记录出现「已拒绝 + remember=session」的自相矛盾
        deny.addEventListener('click', () => decideApproval(toolMessage, false));
        const apply = document.createElement('button');
        apply.type = 'button';
        apply.className = 'dlg-btn ' + (risk === 'high' ? 'danger' : 'primary');
        apply.textContent = '批准并执行';
        apply.addEventListener('click', () => decideApproval(toolMessage, true, readRemember()));
        actions.append(deny, apply);
        foot.append(hint, actions);
        card.append(head, body, foot);
        el.takeover.appendChild(card);
    }

    return {renderActionTakeover};
}
