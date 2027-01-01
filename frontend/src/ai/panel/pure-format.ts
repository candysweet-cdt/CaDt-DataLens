// pure-format.ts：「回合失败 / 工具报错 / 技能来源 / 时间」等纯格式化函数
// （自 ai-panel.js 迁出，依赖倒置收尾）。
//
// 选入标准：**零宿主闭包依赖**且无副作用——只做字符串拼装与条件分支，
// 不读 config / sessions / DOM。满足这条才敢整块搬离宿主闭包。
//
// 宿主侧改为 import 同名函数，调用点零改动。

import {aiTextOf, AI_CHAT_INPUT_LIMIT, AI_CTX_SEND_BLOCK_RATIO} from '../core/ai-constants.ts';
import {turnStartAt} from '../session/ai-session-store.ts';
import {loopGuardLabel} from './pure-metrics.ts';

export function formatWebFetchOutput(result: any) {
    if (!result) return '抓取失败：没有返回内容。';
    const lines = ['网页：' + (aiTextOf(result.title).trim() || '（无标题）')];
    if (result.finalUrl) lines.push('URL：' + result.finalUrl);
    const meta = [];
    if (result.status) meta.push('HTTP ' + result.status);
    if (result.contentType) meta.push(result.contentType);
    if (result.charset) meta.push(result.charset);
    if (result.bytes) meta.push(result.bytes + ' 字节');
    if (meta.length) lines.push(meta.join(' · '));
    if (result.truncated) lines.push('（正文已截断；可提高 maxChars 后重试，最大 60000）');
    lines.push('', '---', aiTextOf(result.text).trim() || '（页面没有可读正文）', '---');
    const links = Array.isArray(result.links) ? result.links.slice(0, 20) : [];
    if (links.length) {
        lines.push('', '页面链接：');
        links.forEach((link: any, index: any) => {
            lines.push((index + 1) + '. ' + (link.text || '') + ' — ' + (link.url || ''));
        });
    }
    return lines.join('\n');
}

export function formatWebSearchOutput(query: any, result: any, backend?: any) {
    const results = (result && Array.isArray(result.results)) ? result.results : [];
    if (!results.length) {
        return '搜索「' + query + '」没有找到结果。换更短的关键词，或直接用 web_fetch 打开已知 URL。';
    }
    const engine = String((result && result.engine) || 'bing');
    const engineLabel = engine === 'bing' ? '内置 Bing' : (engine === 'mcp' ? '本地 MCP' : '外部来源');
    // 回显实际后端名（model 参数按它点名）；内置实现名与后端名不同时两个都写，免得模型照着
    // 「内置 Bing」去点名却撞上后端名 backend-2 报「未找到后端」。
    const backendName = String((backend && backend.name) || '').trim();
    const builtinName = String((backend && backend.builtin) || '').trim();
    const via = backendName && backendName.toLowerCase() !== builtinName.toLowerCase()
        ? '后端 ' + backendName + ' · ' + engineLabel
        : engineLabel;
    const searched = String(result.searchedQuery || query);
    const label = searched === query ? via : via + ' · 已改用短词「' + searched + '」补搜';
    const lines = ['搜索「' + query + '」（' + label + '）：共 ' + results.length + ' 条', ''];
    results.forEach((item: any, index: any) => {
        lines.push((index + 1) + '. ' + (item.title || '（无标题）'));
        if (item.url) lines.push('   ' + item.url);
        if (item.snippet) lines.push('   ' + item.snippet);
        if (item.published) lines.push('   日期：' + item.published);
    });
    lines.push('', '需要正文时用 web_fetch 打开具体 URL；引用时附上来源链接。');
    return lines.join('\n');
}

// 本轮耗时 → 00:34 / 1:02:03（不足 1 秒不显示）
// turnMs 是收尾时落盘的；旧版本把轮中的信箱通知当成了回合起点（见 ai-session-store.js
// isTurnBoundaryMessage 的 notice 分支），落盘值会比真实耗时短一大截。有 finishedAt 就按
// 当前口径现算，历史轮次显示的耗时跟着一起改正。
export function turnClockLabel(message: any, session: any, index: any) {
    let ms = Math.max(0, Number(message && message.turnMs) || 0);
    const finishedAt = Number(message && message.finishedAt) || 0;
    if (session && finishedAt && index != null) {
        const started = turnStartAt(session, index);
        if (started && finishedAt > started) ms = finishedAt - started;
    }
    if (ms < 1000) return '';
    const total = Math.round(ms / 1000);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    const pad = (n: any) => String(n).padStart(2, '0');
    return hours > 0 ? (hours + ':' + pad(minutes) + ':' + pad(seconds)) : (pad(minutes) + ':' + pad(seconds));
}

export function aiThinkLabel(message: any, streaming: any) {
    const guard = loopGuardLabel(message);
    const suffix = guard ? ' · ' + guard : '';
    if (streaming) {
        // 还没收到任何思考 token 时别谎报「正在思考」：此时请求可能正卡在限流重试 /
        // 本地排队（429 冻结可达数小时），诚实说「等待模型响应」。
        return (message && message.reasoning ? '正在思考…' : '等待模型响应…') + suffix;
    }
    const chars = String(message && message.reasoning || '').length;
    const ms = Number(message && message.thinkMs) || 0;
    const time = ms > 0 ? (ms < 1000 ? '<1 秒' : Math.max(1, Math.round(ms / 1000)) + ' 秒') : '';
    return '已深度思考' + (time ? ' · ' + time : '') + ' · ' + chars + ' 字' + suffix;
}

// 引用块样式思考行的追加式跑马灯：压成单行，新 token 只追加增量到轨道右端，
// 左侧滚出视口的内容由 DOM 环形缓冲回收（不按字符数截断正文，展开详情看全文）。
export function aiThinkTickerFlat(reasoning: any): string {
    return String(reasoning || '').replace(/\s+/g, ' ').trim();
}

// 与上一帧已消费的完整文本比较，返回新增后缀；非追加（重置 / 回退 / 切会话）返回 null 重建轨道。
export function aiThinkTickerAppend(prev: string, next: string): string | null {
    if (next === prev) return '';
    return next.startsWith(prev) ? next.slice(prev.length) : null;
}

// 环形缓冲回收：丢掉头部 dropChars 个字符，并把轨道位移补偿 deltaPx（由 DOM 实测渲染宽度），
// 保证视觉连续不跳；至少保留 1 个字符，避免空轨道吞掉正在输入的内容。
export function aiThinkTickerTrim(buf: string, dropChars: number, offsetPx: number, deltaPx: number) {
    const n = Math.max(0, Math.min(Math.floor(dropChars), Math.max(0, buf.length - 1)));
    return {buf: buf.slice(n), offsetPx: Math.max(0, offsetPx - Math.max(0, deltaPx)), dropped: n};
}

export function formatAskAnswers(ask: any, answers: any, prefix: any) {
    const lines = [prefix];
    ask.questions.forEach((question: any, index: any) => {
        const answer = (answers || []).find((item: any) => item && item.id === question.id) || (answers || [])[index] || {selected: [], custom: ''};
        lines.push((index + 1) + '. ' + question.question);
        const selected = Array.isArray(answer.selected) ? answer.selected : [];
        if (selected.length) lines.push('   选择：' + selected.join('、'));
        if (answer.custom) lines.push('   补充：' + answer.custom);
        if (!selected.length && !answer.custom) lines.push('   未回答');
    });
    return lines.join('\n');
}

export function askAnswerSummary(ask: any, answers: any) {
    for (const answer of answers || []) {
        if (answer && answer.selected && answer.selected.length) return answer.selected.join('、');
        if (answer && answer.custom) return answer.custom;
    }
    return '';
}

export function toolArgsErrorText(name: any, raw: any) {
    const snippet = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim().slice(0, 240);
    return '工具调用参数不是合法 JSON，本次「' + (name || '工具') + '」未执行。' +
        '请重新发起调用，并输出完整、合法的 JSON 参数。' +
        (snippet ? '\n原始参数片段：' + snippet : '');
}

// 起轮失败 → 用户人话：**单一来源**由手动发送（submitText）/ 原地编辑 / 排队冲刷共用，
// 加新 reason 或改措辞只改这里，不要再在调用点各写一份（历史上 submitText 与队列冲刷
// 各有一张表，同一失败两套说法且覆盖的 reason 不一致）。
// opts.queued：消息已退回队列——措辞要带「留在队列」的语境，用户才不会以为消息丢了；
// opts.sessionTitle：非当前会话时带上会话名，让用户认出是哪个会话的队列；
// opts.context: 'inline-edit'：原地编辑保存的语境——只有 busy / empty 两条文案不同
//   （「稍后再保存」/「消息不能为空」），其余 reason 全部复用主表（收口）。
// 返回空串表示这条失败不产文案（no_backend / no_profile 由调用方各自处理）。
export function turnStartFailureText(result: any, opts: any) {
    if (!result || result.ok) return '';
    const o = opts || {};
    const title = o.sessionTitle ? '「' + o.sessionTitle + '」' : '';
    const editing = o.context === 'inline-edit';
    switch (result.reason) {
    case 'archived':
        return o.queued ? title + '已归档：排队消息未发送' : '该会话已归档，取消归档后再发送';
    case 'other_window':
        if (o.queued) return title + '正被另一个窗口使用：排队消息留队稍后重试';
        {
            const pid = result.owner && result.owner.pid;
            return '该会话正在另一窗口运行' + (pid ? '（PID ' + pid + '）' : '') + '，请稍后再试';
        }
    case 'session_deleted':
        return '该会话已被删除，请从列表重新打开';
    case 'stale_reload':
        return '会话已被其他窗口更新，重读失败：' + (result.error || '未知错误');
    case 'stale_anchor':
        return '会话已被其他窗口更新，编辑目标已不存在，请刷新后重试';
    case 'starting':
        return '正在准备发送，请稍候';
    case 'busy':
        return editing ? '该会话刚开始新一轮，稍后再保存' : '该会话正忙，请稍后再试';
    case 'empty':
        return editing ? '消息不能为空' : '消息为空，无法发送';
    case 'cancelled':
        return '';
    case 'save_failed':
        return '上一次会话保存失败，暂不能开始新回合：' + (result.error || '未知错误');
    case 'lease_failed':
        return o.queued ? title + '正被另一个窗口使用：排队消息留队稍后重试'
            : '无法获取会话写权：' + (result.error || '另一窗口正在使用');
    // 这几个是用户可自行解决的原因：给可读文案，不要把 reason 码摆给用户
    case 'images_too_large':
        return result.message || '图片总量超过上限，请减少图片';
    case 'too_long':
        return '消息过长（上限 ' + AI_CHAT_INPUT_LIMIT + ' 字符）';
    case 'sessions_pending':
        return '正在读取会话，稍等一下再发送';
    case 'load_failed':
        return '会话正文读取失败，请检查 ai-sessions 目录';
    case 'video_protocol':
        return '当前模型或协议不支持视频输入：需 OpenAI 兼容协议且模型条目勾选了「视频输入」，请换模型或移除视频附件';
    case 'over_budget': {
        const overWindow = Number(result.tokens) >= Number(result.windowSize);
        const head = result.tokens && result.windowSize
            ? (overWindow
                ? '上下文预计约 ' + result.tokens + ' tokens，已超过窗口 ' + result.windowSize
                : '上下文预计约 ' + result.tokens + ' tokens，超过发送上限（窗口 ' + result.windowSize +
                    ' 的 ' + Math.round(AI_CTX_SEND_BLOCK_RATIO * 100) + '%）')
            : '上下文已超阈';
        if (o.queued) return title + head + '：消息已留在队列，压缩后自动重发';
        return overWindow
            ? head + '：可压缩上下文（/compact，摘要略粗），或切换更大上下文的模型'
            : head + '，请先 /compact 压缩上下文或减少附加内容';
    }
    default:
        return o.queued
            ? title + '的排队消息未能发出（' + (result.reason || 'unknown') + '），已留在队列'
            : '发送失败：' + (result.reason || 'unknown');
    }
}
