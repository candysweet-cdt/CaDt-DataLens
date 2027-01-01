// pure-imports.ts：零宿主闭包依赖、但依赖 1–2 个已导出符号的纯函数。
// 与 pure-misc.ts 的差别只是「需要 import」——判据仍是「不碰宿主状态」。

import {transcriptPageEdge} from '../chat/ai-transcript-window.ts';
import {isSessionListLoaded} from '../session/ai-session-list-state.ts';
import {aiTextOf} from '../core/ai-constants.ts';
import {turnStartMs} from '../panel/pure-metrics.ts';
import {turnClockLabel} from '../panel/pure-format.ts';
import {isTurnBoundaryMessage, normalizeSessionTags} from '../session/ai-session-store.ts';
import {normalizePath as aiNormalizePath, workspaceKey as aiWorkspaceKey} from '../session/ai-session-scope.ts';
import {normalizeReadRoot} from '../security/ai-read-roots.ts';
import {askTimeoutActionOf, sessionMessageCount} from '../panel/pure-misc.ts';
import {iconSvg} from '../../core/icons.ts';
import {formatWaitDuration} from '../tools/ai-terminal-tools.ts';

export function sessionsPending() {
    // 三条 bootstrap 路径都会置 isSessionListLoaded()=true（legacy 直通 / 磁盘读成功 / 失败回退），
    // 所以「未就绪」就等于「还没走到那一步」——不再看存储模式：模式在运行中被另一窗口
    // 翻转时，旧写法会瞬间变成「已就绪」并用占位会话写配置。
    return !isSessionListLoaded();
}

export function generatedTitle(text: any) {
    let value = aiTextOf(text).trim();
    if (!value) return '';
    // 成对的内联思考块先整体去掉；只剩闭合标签时（部分网关把思考「关掉」后会把
    // 思维链直接写进 content 并以 </think> 结尾）丢掉标签之前的所有分析文本。
    value = value.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, ' ');
    value = value.replace(/^[\s\S]*<\/think(?:ing)?>/i, '');
    value = value.replace(/^```[a-z]*\s*/i, '').replace(/```$/, '').trim();
    if (!value) return '';
    value = value.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
    value = value.replace(/^#+\s*/, '');
    value = value.replace(/^(标题|会话标题|title)\s*[:：]\s*/i, '');
    value = value.replace(/^[*_]+|[*_]+$/g, '');
    // 只剥「整条标题被同一对引号 / 书名号包裹」的外层，不再逐个剥首尾字符：
    // 实测《项脊轩志》赏析与可视化被旧的首尾 strip 剥掉开头《，留下孤立的》
    //（session-my4xh3zizxkvh，2026-12-27）。成对剥离既保留「《篇名》+ 后缀」里的
    // 专名书名号，也能逐层去掉 "《标题》" 这类多层包裹。
    const TITLE_QUOTE_PAIRS: [string, string][] = [
        ['"', '"'], ['“', '”'], ['"', '”'], ['“', '"'],
        ["'", "'"], ['‘', '’'], ["'", '’'], ['‘', "'"],
        ['「', '」'], ['『', '』'], ['《', '》'],
    ];
    for (let peeled = true; peeled;) {
        peeled = false;
        for (const [open, close] of TITLE_QUOTE_PAIRS) {
            if (value.length >= open.length + close.length && value.startsWith(open) && value.endsWith(close)) {
                value = value.slice(open.length, value.length - close.length).trim();
                peeled = true;
                break;
            }
        }
    }
    value = value.replace(/[。．.!！?？,，;；:：]+$/g, '');
    value = value.replace(/\s+/g, ' ').trim();
    if (value.length < 2) return '';
    // 元文本黑名单（实测）：默认开思考的模型即使被要求关思考，仍会把思考块的
    // **标题**当会话标题吐出来——纯文本「Thinking Process」「Thought Process」「Reasoning」
    // 等，没有 <think> 标签可剥。这些是模型的元描述、不是对话主题，落库只会污染会话列表。
    // 命中即丢弃，按「未返回有效标题」处理（允许下轮重试）。
    if (/^(?:thinking|thought|reasoning|reason)(?:\s*process)?$/i.test(value)) return '';
    if (/^(?:chain[- ]?of[- ]?thought|思考(?:过程|链)?|推理(?:过程)?|思维(?:过程|链)?)$/i.test(value)) return '';
    return value.slice(0, 24);
}

export function windowStartFrom(session: any, fromIndex: number, turns = 16) {
    return transcriptPageEdge(session, fromIndex, -1, turns);
}

export function turnDurationMs(group: any, finalItem: any, live: any) {
    if (live && finalItem) return Math.max(0, Date.now() - (Number(live.startedAt) || turnStartMs(group)));
    if (!finalItem) return 0;
    // 有结束时刻就按当前回合起点现算：落盘的 turnMs 可能是旧口径写入的（把轮中的
    // 信箱通知当成了起点，见 turnClockLabel 注释），现算连历史轮次一起改正。
    const started = turnStartMs(group);
    const finishedAt = Number(finalItem.message.finishedAt) || 0;
    if (started && finishedAt > started) return finishedAt - started;
    return Number(finalItem.message.turnMs) || 0;
}

export function lastUserIndex(session: any) {
    for (let i = session.messages.length - 1; i >= 0; i--) {
        // 与回合边界同源：steer 是本轮补充指示，systemNote / 信箱 notice 是机器注入，
        // 都不是用户发起的新问题——重新生成 / 编辑重发要回到原始用户消息。
        if (isTurnBoundaryMessage(session.messages[i])) return i;
    }
    return -1;
}

export function aiWorkspaceName(value: any) {
    const normalized = aiNormalizePath(value).replace(/\/+$/, '');
    const index = normalized.lastIndexOf('/');
    return index >= 0 ? (normalized.slice(index + 1) || normalized) : normalized;
}

export function inferSessionWorkspace(session: any, knownWorkspaces: any) {
    const paths = (session && Array.isArray(session.changes) ? session.changes : [])
        .map((change: any) => aiWorkspaceKey(change && change.path))
        .filter(Boolean);
    if (!paths.length || !Array.isArray(knownWorkspaces) || !knownWorkspaces.length) return '';
    let best = '';
    let bestLength = 0;
    for (const workspace of knownWorkspaces) {
        const key = aiWorkspaceKey(workspace);
        if (!key) continue;
        const hit = paths.some((path: any) => path === key || path.startsWith(key + '/'));
        if (hit && key.length > bestLength) {
            best = workspace;
            bestLength = key.length;
        }
    }
    return best;
}

export function aiPathInside(root: any, path: any) {
    const r = aiNormalizePath(root).replace(/\/+$/, '').toLowerCase();
    const p = aiNormalizePath(path).toLowerCase();
    if (!r) return false;
    return p === r || p.startsWith(r + '/');
}

export function readRootDirOf(abs: any) {
    const path = normalizeReadRoot(abs);
    const idx = path.lastIndexOf('/');
    if (idx < 0) return path;
    const parent = path.slice(0, idx);
    return /^[A-Za-z]:$/.test(parent) ? path : parent;
}

export function aiRelPath(root: any, path: any) {
    const base = aiNormalizePath(root).replace(/\/+$/, '');
    const full = aiNormalizePath(path);
    if (base && full.toLowerCase().startsWith(base.toLowerCase() + '/')) return full.slice(base.length + 1);
    return full;
}

export function askCountdownText(ask: any) {
    if (!ask || ask.state !== 'pending') return '';
    // 不限时（wait / 0 秒，无 deadline）不渲染倒计时：既没有秒数，也不显示任何
    // 提示文案——那类文字挤在收起条中间既突兀又无意义。
    if (!ask.deadline) return '';
    // 暂停时冻结在 remainingMs，不再随 wall clock 递减；继续后回到 deadline 计时。
    const leftMs = ask.paused ? ask.remainingMs : Math.max(0, ask.deadline - Date.now());
    const left = Math.ceil(leftMs / 1000);
    const mm = Math.floor(left / 60);
    const ss = left % 60;
    const time = mm + ':' + String(ss).padStart(2, '0');
    if (ask.paused) return '已暂停 · 剩余 ' + time;
    if (!left) return '';
    const action = askTimeoutActionOf(ask);
    const labels: Record<string, string> = {recommended: '按 AI 推荐项继续', abort: '停止本轮', ai_decide: '交给 AI 决定'};
    const label = labels[action] || '继续';
    return '超时后' + label + ' · 剩余 ' + time;
}

export function paintQueueNote(bar: any, note: any) {
    if (!bar || !note) return;
    let item = bar.querySelector('.ai-queue-note');
    if (!item) {
        item = document.createElement('span');
        item.className = 'ai-queue-note';
        const icon = document.createElement('span');
        icon.className = 'ai-queue-icon';
        icon.innerHTML = iconSvg('refresh', 12);
        item.append(icon);
        const timer = bar.querySelector('.ai-process-timer');
        bar.insertBefore(item, timer || null);
    }
    const waitMs = Math.max(0, Number(note.waitMs) || 0);
    item.dataset.waitMs = String(waitMs);
    // 两种排队必须分开说：本地窗口满（≤60s，自己收手就好）与服务端 429 冻结
    // （可能几小时后才恢复，删请求没用）。文案同源时用户会误判成因。
    const kind = note.kind === 'frozen' ? 'frozen' : 'rpm';
    const wait = formatWaitDuration(waitMs);
    item.dataset.kind = kind;
    if (note.roundId) item.dataset.roundId = String(note.roundId);
    else delete item.dataset.roundId;
    const label = item.querySelector('.ai-queue-text') || document.createElement('span');
    label.className = 'ai-queue-text';
    label.textContent = kind === 'frozen'
        ? '服务商配额已用尽 · 约 ' + wait + '后恢复'
        : '排队中 · 约 ' + wait;
    if (!label.parentNode) item.append(label);
}

export function sessionMetaMatches(meta: any, session: any) {
    if (!meta || !session) return false;
    for (const key of ['profileId', 'modelId', 'level']) {
        if (meta.reasoningOverride?.[key] !== session.reasoningOverride?.[key]) return false;
    }
    if (aiTextOf(meta.advisorModelRef) !== aiTextOf(session.advisorModelRef)) return false;
    if (aiTextOf(meta.advisorReasoningLevel) !== aiTextOf(session.advisorReasoningLevel)) return false;
    if (aiTextOf(meta.sideOf) !== aiTextOf(session.sideOf)) return false;
    if (aiTextOf(meta.title) !== aiTextOf(session.title)) return false;
    if ((Number(meta.updatedAt) || 0) !== (Number(session.updatedAt) || 0)) return false;
    if ((Number(meta.archivedAt) || 0) !== (Number(session.archivedAt) || 0)) return false;
    if (!!meta.sideArchivedWithParent !== !!session.sideArchivedWithParent) return false;
    if (!!meta.pinned !== !!session.pinned) return false;
    const unread = meta.unread === 'error' ? 'error' : (meta.unread === 'done' || meta.unread === true ? 'done' : '');
    if (unread !== (session.unread || '')) return false;
    if (aiTextOf(meta.workspace) !== aiTextOf(session.workspace)) return false;
    if ((Number(meta.messageCount) || 0) !== sessionMessageCount(session)) return false;
    // 标签差异也触发重读合并（磁盘空标签缺键时 normalize 为 [] 对比）
    const a = normalizeSessionTags(meta.tags), b = normalizeSessionTags(session.tags);
    if (a.length !== b.length || a.some((tag, i) => tag !== b[i])) return false;
    return true;
}
