// ai-cross-session-source.ts：跨会话消息来源头的纯构造（只进 API 请求，不落盘、不改气泡正文）。
// 先例同 formatSteerMessage：落盘仍是用户原文，buildApiMessages 组装请求时前置一段来源元数据，
// 让新会话里的模型知道「这条消息来自哪个会话、要回报用 session_send 回哪个 id」。
import {normalizeSourceSessionId} from '../security/ai-app-message.ts';

const SOURCE_TITLE_MAX = 60;

/** 标题是用户可控字符串：压平空白并剥掉结构符号，只能出现在元数据块里。 */
function flattenSourceTitle(raw: unknown): string {
    return String(raw == null ? '' : raw)
        .replace(/[［］「」]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, SOURCE_TITLE_MAX);
}

export function formatCrossSessionSourceHeader(cross: unknown): string {
    if (!cross || typeof cross !== 'object') return '';
    const source = cross as Record<string, unknown>;
    const id = normalizeSourceSessionId(source.fromSessionId);
    if (!id) return '';
    const title = flattenSourceTitle(source.fromSessionTitle);
    const ref = '会话 ' + id + (title ? '「' + title + '」' : '');
    return '［来源会话 · ' + ref + '］这条消息由另一个会话发出；' +
        '如需回报请用 session_send(targetSessionIds=["' + id + '"], message=…)。';
}
