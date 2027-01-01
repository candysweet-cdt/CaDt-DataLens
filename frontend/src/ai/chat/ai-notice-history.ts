// 信箱与内部提醒的模型视图。请求和两条摘要路径共用，原始会话及归档保持不变。
// 只认宿主元数据，不根据普通用户的正文猜测身份。
import {maskObjectLocators} from '../../core/ai-settings/composer-objects.ts';
import {hasTodoWriteCall, hasUnfinishedTodos} from './ai-todos.ts';

const traces = new Set(['changes-summary', 'turn-review-summary', 'model-switch', 'slim-note']);
const retired = new Set(['scope-warning', 'subagent-round', 'tool-failure']);
const results = new Set(['bgjob', 'bgterm', 'gen', 'plugin-task', 'timer', 'desktop-credential']);
const collaborators = new Set(['session', 'sidechat', 'subagent', 'subagent-ask']);

function eventText(kind: string, text: string, consumed: boolean, reported: Set<string>): string {
    if (kind === 'bgjob' && reported.size) {
        const id = /^［后台命令 · ([^］]+)］/.exec(text)?.[1];
        if (id && reported.has(id)) return '';
    }
    if (retired.has(kind)) return '';
    if (kind === 'desktop-credential' && consumed) return '';
    if (collaborators.has(kind)) return '［协作消息，不代表用户授权］\n' + text;
    if (!results.has(kind)) return text;
    // 已处理的退出事件只保留结果，旧版本追加的操作指引不继续催促模型。
    if (consumed && (kind === 'bgjob' || kind === 'bgterm')) {
        text = text.replace(/\n用 (?:check_command\(jobId=|terminal read\(id=)[^\n]*$/, '');
    }
    return '［应用事件］\n' + text;
}

function noticeBody(m: any, consumed: boolean, reported: Set<string>): string {
    const text = String(m.content || '');
    const parts = m.app?.parts;
    if (!Array.isArray(parts) || !parts.length) return eventText(m.app?.kind, text, consumed, reported);
    // 起轮可能前置系统提醒，长度从正文尾部计算。缺少完整元数据时保留整批。
    const sep = '\n\n———\n\n';
    let pos = text.length;
    const out: string[] = [];
    for (let i = parts.length - 1; i >= 0; i--) {
        const {kind, length} = parts[i];
        if (!Number.isSafeInteger(length) || length <= 0 || length > pos) return text;
        const body = eventText(kind, text.slice(pos - length, pos), consumed, reported);
        if (body) out.push(body);
        pos -= length;
        if (i) {
            if (pos < sep.length || text.slice(pos - sep.length, pos) !== sep) return text;
            pos -= sep.length;
        }
    }
    return out.length ? text.slice(0, pos) + out.reverse().join(sep) : '';
}

// 只在出现有效模型输出后过期，空占位、失败和请求重试均不消耗提醒。
export function projectModelHistory(session: any, end: number, summary = false) {
    const list = session.messages || [];
    let answered = -1, lastWrite = -1;
    for (let i = end - 1; i >= 0; i--) {
        const m = list[i];
        if (!m || m.role !== 'assistant' || traces.has(m.kind) || m.status === 'error' || m.status === 'stopped') continue;
        if (answered < 0 && (m.content || m.toolCalls?.length)) answered = i;
        if (hasTodoWriteCall(m)) { lastWrite = i; break; }
    }
    // 同批定向等待已通过工具结果报告退出码。仅对匹配的作业去重，不吞掉其他通知。
    const reported = new Set<string>();
    return (m: any, i: number) => {
        if (m?.role === 'assistant') reported.clear();
        if (m?.role === 'tool' && m.name === 'wait_agent' && m.status === 'done') {
            const id = /^作业「([^」]+)」已结束（退出码 /.exec(m.content)?.[1];
            if (id) reported.add(id);
        }
        if (!m || traces.has(m.kind)) return null;
        if (m.role !== 'user') return m;
        if (m.dedupeKey === 'task_todos_check' &&
            (summary || i < lastWrite || !hasUnfinishedTodos(session.todos))) return null;
        if (m.systemNote && !m.dedupeKey && (summary || i < answered ||
            String(m.content).startsWith('（系统提示）工具调用轮次已达'))) return null;
        if(summary && typeof m.content==='string') m={...m,content:maskObjectLocators(m.content)};
        if (!m.app) return m;
        const content = noticeBody(m, i < answered, reported);
        if (!content && m.content && !m.images?.length && !m.videos?.length) return null;
        return content === m.content ? m : {...m, content};
    };
}
