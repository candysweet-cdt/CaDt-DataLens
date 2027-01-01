// ai-mailbox-view.ts：会话信箱的头部胶囊与弹层内容（B30b 自 ai-panel.js 迁出）。
//
// 「信箱」= 已排入、等轮边界注入的通知（子代理回执 / 提问、后台命令与终端退出、会话间投递、
// 计时器到点唤醒）。**没到点的运行中计时器不算**——它还没产生消息，由计时胶囊负责。
//
// 只显示**当前会话**（作者裁定）：别的会话（含后台会话）的通知不串到本面板，
// 切过去才看得到。所以 groups() 以 currentSession().id 过滤，角标与弹层同源。
//
// 本模块只读通知记录，不持有任何队列：弹层生命周期仍归宿主（toggleChipsPop / 弹层栈）。

import {iconSvg} from '../../core/icons.ts';
import type {AIDomRefs} from '../panel/ai-dom-refs.ts';
import type {SessionLike} from '../core/ai-contract-types.ts';

/** 信箱通知类别 → 短标签（弹层 meta 行的小徽标）。只认白名单才上色。 */
const MAILBOX_KIND_LABEL: Record<string, string> = {
    bgjob: '后台命令', bgterm: '后台终端',
    subagent: '子代理', 'subagent-ask': '待拍板', sidechat: '支线结论',
    session: '会话消息', 'session-user': '用户消息', schedule: '定时任务',
    wipeguard: '工作区防护', error: '错误',
    'ask-answer': '提问回答',
};

/** 停泊原因 → 短文案（未知原因原样显示）。 */
const PARKED_REASON: Record<string, string> = {
    no_profile: '无模型', no_backend: '后端不可用', load_failed: '加载失败',
    too_long: '内容过长', over_budget: '上下文超阈',
};

export type AIMailboxViewDeps = {
    el: AIDomRefs;
    /** 信箱里等轮边界注入的通知（按会话分组）。 */
    notices: {listPending: () => Array<{sessionId: string; items: unknown[]}>};
    session: {current: () => SessionLike | null; byId: (sessionId: string) => SessionLike | null};
    /** 头部胶囊角标（只管数字；显隐由本模块 toggle）。 */
    setChipCount: (chip: Element | null, count: number, level: number) => void;
    /** 当前展开的弹层类别（不是 mailbox 时不重绘）。 */
    popKind: () => string;
    renderPop: (kind: string) => void;
    hidePop: () => void;
    switchSession: (sessionId: string, reason: string) => void;
    /** 信箱数量/列表变化后通知外部视图（如摘要面板）。 */
    onChanged?: () => void;
};

export function createAIMailboxView(deps: AIMailboxViewDeps) {
    /** 当前会话的信箱分组（角标与弹层共用这一个来源）。 */
    function groups(session = deps.session.current()): Array<{sessionId: string; items: any[]}> {
        const id = session ? String(session.id) : '';
        if (!id) return [];
        return deps.notices.listPending().filter((group) => group.sessionId === id);
    }

    function count(session = deps.session.current()): number {
        let total = 0;
        for (const group of groups(session)) total += group.items.length;
        return total;
    }

    function updateChip(): void {
        const total = count();
        if (typeof deps.onChanged === 'function') deps.onChanged();
        const chip = deps.el && deps.el.chipQueue;
        if (!chip) return;
        // setChipCount 只管角标数字，胶囊自身显隐要在这里摘：初始是 hidden，
        // 漏了这行胶囊就永远看不见（信箱有数据也藏着）。
        chip.classList.toggle('hidden', total <= 0);
        deps.setChipCount(chip, total, 0);
        // 弹层开着时后台冲刷消费了条目：内容与角标一起原位刷新。
        if (deps.popKind() === 'mailbox') deps.renderPop('mailbox');
    }

    // 单行构造：meta 行（会话名 + 类别徽标）+ 摘要独立占满宽，杜绝长命令被会话名挤成窄列竖排。
    function row(host: any, sessionId: string, notice: any, onNavigate?: () => void): void {
        const owner = deps.session.byId(sessionId);
        const kind = notice.kind || '';
        // kind 来自外部数据，不直接拼进 class：只有白名单内的才加类别色。
        const knownKind = Object.prototype.hasOwnProperty.call(MAILBOX_KIND_LABEL, kind) ? kind : '';
        const content = String(notice.content || '');
        const head = content.split('\n')[0].trim().slice(0, 240);
        const rowEl = document.createElement('div');
        rowEl.className = 'ai-mailbox-row' + (knownKind ? ' ai-mailbox-' + knownKind : '');
        const body = document.createElement('div');
        body.className = 'ai-mailbox-body';
        const meta = document.createElement('div');
        meta.className = 'ai-mailbox-meta';
        const sessionEl = document.createElement('span');
        sessionEl.className = 'ai-mailbox-session';
        sessionEl.textContent = (owner && owner.title) || '其他会话';
        const kindEl = document.createElement('span');
        kindEl.className = 'ai-mailbox-kind';
        kindEl.textContent = knownKind ? MAILBOX_KIND_LABEL[knownKind] : '通知';
        const state = notice.state || 'queued';
        const stateText = state === 'in_flight' ? '投递中' : (state === 'parked' ? '已停泊' : '待投递');
        const reasonText = state === 'parked' && notice.parkedReason
            ? (PARKED_REASON[notice.parkedReason] || notice.parkedReason)
            : '';
        const stateEl = document.createElement('span');
        stateEl.className = 'ai-mailbox-kind';
        stateEl.textContent = reasonText ? stateText + ' · ' + reasonText : stateText;
        if (state === 'queued' && notice.blockReason) stateEl.dataset.tip = '等待原因：' + notice.blockReason;
        meta.append(sessionEl, kindEl, stateEl);
        const text = document.createElement('div');
        text.className = 'ai-mailbox-text';
        text.textContent = head;
        if (content.length > 60 || content.includes('\n')) text.dataset.tip = content.slice(0, 4000);
        body.append(meta, text);
        const go = document.createElement('span');
        go.className = 'ai-chips-go';
        go.innerHTML = iconSvg('chevron-right', 12);
        rowEl.append(body, go);
        rowEl.addEventListener('click', () => {
            if (onNavigate) return onNavigate();
            deps.hidePop();
            deps.switchSession(sessionId, 'mailbox-click');
        });
        host.appendChild(rowEl);
    }

    /** 弹层内容：只列当前会话（与角标同源），content 首行做摘要。 */
    function renderInto(host: any, session = deps.session.current(), onNavigate?: () => void): void {
        if (!host) return;
        host.innerHTML = '';
        let rows = 0;
        for (const group of groups(session)) {
            for (const notice of group.items) {
                rows += 1;
                row(host, group.sessionId, notice, onNavigate);
            }
        }
        if (!rows) {
            const empty = document.createElement('div');
            empty.className = 'ai-chips-empty';
            empty.textContent = '信箱空：当前会话没有挂着待注入的消息';
            host.appendChild(empty);
        }
    }

    return {groups, count, updateChip, renderInto, kindLabel: (kind: string) => MAILBOX_KIND_LABEL[kind] || '通知'};
}
