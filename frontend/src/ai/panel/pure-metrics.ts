import {aiEstimateTokens, aiTextOf} from '../core/ai-constants.ts';
import {aiFormatCompactTokens, turnUsageTotal} from '../usage/ai-usage-ui.ts';
import {isTurnBoundaryMessage} from '../session/ai-session-store.ts';
import {formatWaitDuration} from '../tools/ai-terminal-tools.ts';
import {iconSvg} from '../../core/icons.ts';

// ai/panel/pure-metrics.ts：面板的指标 / 计时 / 计数与文案片段。
//
// 从 ai-panel.js 搬出（P2）。这批函数要么收数据算数（token 数、轮次跨度、
// 归档总量），要么收参数画一小块 DOM（paintRetryNote(bar, note)）——**都不读面板
// 闭包**，所以搬走零风险。（判据：不碰闭包可变状态、不引用 opts.* 解构出来的常量。）
//
// 与 pure-normalizers.ts 的分工：那个负责「把落盘的脏数据收敛成安全形状」，
// 这个负责「把已收敛的数据算成要展示的数」。改任一侧都不需要动另一侧。

export function sessionImageBytes(images: any) {
    let bytes = 0;
    for (const image of images || []) bytes += image && image.data ? image.data.length : 0;
    return bytes;
}

// timerMarksText 计时器标记时间线（停止/到点投递用）：T+偏移 + 可选备注，分号连接。
export function timerMarksText(info: any) {
    const marks = Array.isArray(info && info.marks) ? info.marks : [];
    if (!marks.length) return '';
    const startMs = Number(info.startMs) || 0;
    const pad = (n: any) => String(n).padStart(2, '0');
    const offset = (mark: any) => {
        const s = Math.max(0, Math.round(((Number(mark.atMs) || 0) - startMs) / 1000));
        const hh = Math.floor(s / 3600);
        return (hh > 0 ? hh + ':' : '') + pad(Math.floor((s % 3600) / 60)) + ':' + pad(s % 60);
    };
    return marks.map((mark: any) => 'T+' + offset(mark) + (mark.note ? ' ' + String(mark.note) : '')).join('；');
}

// 计时器会话树：自身 + 父/根/最初发起会话（timer_list 可见性与 stop_timer 可停范围共用）。
export function timerTreeIdsOf(session: any) {
    if (!session) return [];
    return [session.id, session.parentSessionId, session.rootSessionId, session.originSessionId].filter(Boolean);
}

export function messageWindowTokens(message: any) {
    if (!message) return 0;
    let text = aiTextOf(message.content);
    if (message.reasoning) text += message.reasoning;
    if (message.arguments) text += message.arguments;
    return aiEstimateTokens(text);
}

export function alignWindowToTurn(session: any, start: any) {
    if (start <= 0) return 0;
    for (let i = start; i >= 0; i--) {
        // 与 groupTurns 同一套边界判定：窗口起点不落在截图附加这类中途注入消息上。
        if (isTurnBoundaryMessage(session.messages[i])) return i;
    }
    return 0;
}

// 归档总数单一来源：内存归档（vacuum 后新增的压缩）+ 侧车（vacuum 移入的历史）。
// vacuum 后内存归档清空，只看内存会把「还有历史」这件事显示成 0。
export function archivedTotalOf(session: any) {
    const memory = Array.isArray(session && session.archived) ? session.archived.length : 0;
    const sidecar = Math.max(0, Number(session && session._archiveSidecarTotal) || 0);
    return memory + sidecar;
}

// 回合分组按 isTurnBoundaryMessage 切轮（判定与列表排序键同源，见 ai-session-store.js）。
export function groupTurns(session: any, startIndex: any = 0, endIndex: any = session.messages.length) {
    const groups: any[] = [];
    let current = null;
    for (let i = Math.max(0, startIndex); i < endIndex; i++) {
        const message = session.messages[i];
        if (!current || isTurnBoundaryMessage(message)) {
            const boundary = isTurnBoundaryMessage(message);
            current = {
                user: boundary ? message : null,
                startIndex: i,
                items: [] as any[],
            };
            groups.push(current);
            if (boundary) continue;
        }
        current.items.push({message, index: i});
    }
    return groups;
}

export function turnStartMs(group: any) {
    if (!group.user) return 0;
    return Number(group.user.turnStartedAt) || Number(group.user.ts) || 0;
}

// 思考循环守卫的头部短标签：低阈值只是提示，停止后才占用「思考循环」说法。
export function loopGuardLabel(message: any) {
    const guard = message && message.guard;
    if (!guard) return '';
    if (guard.state === 'warned') return '重复思考';
    if (guard.state === 'pending') return '重复思考 · 待确认';
    if (guard.state === 'continued') return '重复思考 · 已继续';
    if (guard.state === 'stopped') return '思考循环 · 已停止';
    return '';
}

export function turnUsageChip(message: any, icons: any) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ai-msg-usage';
    button.dataset.aiAct = 'usage';
    button.setAttribute('aria-label', '本轮用量');
    const glyph = document.createElement('span');
    glyph.className = 'ai-msg-usage-icon';
    glyph.innerHTML = (icons && icons.database) || '';
    const text = document.createElement('span');
    text.textContent = '用量 ' + aiFormatCompactTokens(turnUsageTotal(message)) + ' tok';
    button.append(glyph, text);
    return button;
}

export function lastAssistantIndex(session: any) {
    for (let i = session.messages.length - 1; i >= 0; i--) {
        if (session.messages[i].role === 'assistant') return i;
    }
    return -1;
}

// 先按可见增量分段计时，终帧有解析层实测值时覆盖。清空起点使重复收尾无副作用。
export function commitThinkTime(s: any, measuredMs?: number) {
    if (!s?.assistant) return;
    if (typeof measuredMs === 'number' && Number.isFinite(measuredMs) && measuredMs > 0) {
        s.assistant.thinkMs = measuredMs;
    } else if (s.thinkStartedAt) {
        const elapsed = Math.max(0, Date.now() - s.thinkStartedAt);
        s.assistant.thinkMs = Math.max(1, (Number(s.assistant.thinkMs) || 0) + elapsed);
    }
    s.thinkStartedAt = 0;
}

export function markFirstToken(s: any) {
    if (s && !s.firstTokenAt) s.firstTokenAt = Date.now();
}

export function commitRoundTiming(s: any) {
    if (!s || !s.assistant) return;
    const started = Number(s.roundStartedAt) || 0;
    if (!started) return;
    s.assistant.modelMs = Math.max(0, Date.now() - started);
    s.assistant.firstTokenMs = s.firstTokenAt ? Math.max(0, s.firstTokenAt - started) : 0;
    s.roundStartedAt = 0;
}

export function noteRoundId(payload: any, current: any) {
    return String((payload && payload.id) || (current && current.roundId) || '');
}

// 在指定 bar 上按状态重画重试提示（bar 属于哪个会话由调用方保证）
export function paintRetryNote(bar: any, note: any) {
    if (!bar || !note) return;
    let item = bar.querySelector('.ai-retry-note');
    if (!item) {
        item = document.createElement('span');
        item.className = 'ai-retry-note';
        const icon = document.createElement('span');
        icon.className = 'ai-retry-icon';
        icon.innerHTML = iconSvg('refresh', 12);
        item.append(icon);
        const timer = bar.querySelector('.ai-process-timer');
        bar.insertBefore(item, timer || null);
    }
    const reason = note.reason || '请求失败';
    const attempt = Math.max(1, Math.round(Number(note.attempt) || 1));
    const max = Math.max(1, Math.round(Number(note.max) || 1));
    const retryAt = Number(note.retryAt) || 0;
    item.dataset.reason = reason;
    item.dataset.attempt = String(attempt);
    item.dataset.max = String(max);
    item.dataset.retryAt = String(retryAt);
    if (note.roundId) item.dataset.roundId = String(note.roundId);
    else delete item.dataset.roundId;
    const label = item.querySelector('.ai-retry-text') || document.createElement('span');
    label.className = 'ai-retry-text';
    // 首帧按剩余时间画；之后 tickRetryNote 每 100ms 用同一个 retryAt 覆盖
    const remain = Math.max(0, retryAt - Date.now());
    label.textContent = reason + ' · ' + (formatWaitDuration(remain) || '片刻') + '后重试 ' + attempt + '/' + max;
    if (!label.parentNode) item.append(label);
}

// 重试倒计时原位刷新：note.dataset.retryAt 记录到点时刻，表针每 100ms 重算剩余时长。
// 剩余时长走 formatWaitDuration（秒档取整）：显示 4.9 小时 / 42 秒，小数秒没有信息量。
export function tickRetryNote(bar: any) {
    const note = bar.querySelector('.ai-retry-note');
    if (!note) return;
    const retryAt = Number(note.dataset.retryAt) || 0;
    if (!retryAt) return;
    const remain = Math.max(0, retryAt - Date.now());
    const label = note.querySelector('.ai-retry-text');
    if (!label) return;
    const text = (note.dataset.reason || '请求失败') + ' · ' + (formatWaitDuration(remain) || '片刻') + '后重试 ' +
        (note.dataset.attempt || 1) + '/' + (note.dataset.max || 1);
    if (label.textContent !== text) label.textContent = text;
}

export function loopGuardStatsText(stats: any) {
    return '同一句已重复 ' + stats.maxRepeat + ' 次，最近 ' + stats.lines +
        ' 行里只有 ' + stats.uniq + ' 个不同行。';
}

export function loopGuardRecord(stats: any, state: any) {
    return {
        state,
        repeats: stats.maxRepeat,
        ratio: stats.ratio,
        chars: stats.chars,
        lines: stats.lines,
        detectedAt: Date.now(),
    };
}

// 用户按下停止后，卡片可能仍被「迟到」的审批 / 分类器回调点亮回 running：
// markCommandAutoApproved / decideApproval 都在 await 之后才执行，无条件写 status='running'
// 会把终止态盖掉——头部「已停止」+ spinner 继续转 + 正文「正在执行命令…」同框的自相矛盾卡片。
// 一旦 interrupted 落地，任何回调都只许收口，不许复活；渲染侧同口径见 ai-tool-cards.toolIsLive。
export function toolHalted(toolMessage: any) {
    return !!(toolMessage && toolMessage.interrupted);
}
