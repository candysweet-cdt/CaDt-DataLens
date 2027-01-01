// ai-team-model.js：智能体团队详情页的纯数据模型（主代理根 + 子树、统计、卡片副行文案）。
// 树的父子归属与排序复用 ai-agent-tree.js；这里只做「主代理置顶」与展示文案。
import {buildAgentTree} from '../agent/ai-agent-tree.ts';
import {sandboxModeLabel} from '../security/ai-sandbox-grant.ts';
import {ADVISOR_ANSWER_PREFIX, supportsAdvisorSession} from '../core/ai-advisor-model.ts';
import type {SessionLike} from '../core/ai-contract-types.ts';

export const TEAM_MAIN_KEY = '__main__';

// 标签页按所属会话复用，不能让不同会话的顾问共用同一个详情页。
export function advisorViewKey(sessionId: string) {
    return '__advisor__:' + sessionId;
}

// 只读成员。仅展示实际发送的脱敏文本，旧记录不从原始工具参数推测问题。
export function makeAdvisorTeamNode(session: SessionLike, currentModel: string, earlier: any[] = []) {
    if (!supportsAdvisorSession(session)) return null;
    const calls = [];
    for (const messages of [earlier, session.archived, session.messages]) {
        if (!Array.isArray(messages)) continue;
        for (const message of messages) {
            if (message?.role !== 'tool' || message.name !== 'consult_advisor' || !message.advisorName) continue;
            // 分叉保留源消息，但不把源会话的顾问计入新团队。
            if (message.sideInherited || (message.advisorSessionId && message.advisorSessionId !== session.id)) continue;
            const state = message.interrupted || message.status === 'stopped' ? 'stopped' : message.status === 'running' ? 'running'
                : message.status === 'error' ? 'error' : 'done';
            const label = {stopped: '已停止', running: '咨询中', error: '失败', done: '已回复'}[state];
            calls.push({state, label, model: message.advisorName, ref: message.advisorRef, prompt: message.advisorPrompt,
                ts: message.ts, content: message.content || '', id: message._mid || message.toolCallId});
        }
    }
    if (!session.advisorModelRef && !calls.length) return null;
    const latest = calls.at(-1);
    const selected = !!session.advisorModelRef;
    const same = latest && latest.model === currentModel && (!latest.ref || latest.ref === session.advisorModelRef);
    const current = same || latest?.state === 'running' ? latest : undefined;
    const label = current?.label || (!selected ? '已关闭' : currentModel ? '待命' : '不可用');
    const state = current?.state || 'idle';
    const count = calls.length ? '已咨询 ' + calls.length + ' 次' : '未咨询';
    const model = current?.model || (selected ? currentModel : latest?.model);
    return {
        key: '__advisor__', toolCallId: advisorViewKey(session.id), parentSessionId: session.id, depth: 1, name: '顾问代理',
        task: [count, model].filter(Boolean).join(' · '), startedAt: latest?.ts || 0,
        state, advisor: {label, calls, count},
    };
}

// 普通子代理的会话视图按 user / assistant 分轮。每轮保留当时实际应答的模型。
export function projectAdvisorConversation(sessionId: string, node: ReturnType<typeof makeAdvisorTeamNode>) {
    const messages = [];
    for (const call of node?.advisor.calls || []) {
        const prompt = typeof call.prompt === 'string' ? call.prompt.replace(/^问题：\s*\n/, '') : '';
        messages.push({role: 'user', ts: call.ts, status: 'done', content: prompt || '这次咨询未保存提问内容。'});
        const text = String(call.content || '');
        const answer = text.startsWith(ADVISOR_ANSWER_PREFIX) ? text.slice(ADVISOR_ANSWER_PREFIX.length)
            : call.state === 'error' ? text.replace(/^【tool:error】[^\n]*\n/, '') : text;
        messages.push({role: 'assistant', ts: call.ts, model: call.model, status: call.state === 'error' ? 'error' : 'done',
            content: call.state === 'running' ? '正在等待顾问回复…' : call.state === 'stopped' ? '本次咨询已停止。'
                : answer || (call.state === 'error' ? '本次咨询失败。' : '没有可用的回复。')});
    }
    return {id: advisorViewKey(sessionId), parentSessionId: sessionId, title: '顾问代理', advisorDialogue: true,
        messages, archived: []};
}

// 主代理的合成根条目：subId 用会话 id，一级子代理的 parentSessionId 正好指向它。
export function makeMainAgentNode(info: any) {
    const main = info || {};
    return {
        key: TEAM_MAIN_KEY,
        toolCallId: TEAM_MAIN_KEY,
        subId: String(main.sessionId || ''),
        parentSessionId: '',
        name: String(main.title || '').trim() || '主代理',
        task: '',
        depth: 0,
        state: main.state || 'idle',
        startedAt: 0,
        main: true,
    };
}

// 返回根节点数组；主代理节点永远排第一（不受「运行中优先、新派在前」影响）。
export function buildTeamTree(mainAgent: any, agents: any) {
    const list = Array.isArray(agents) ? agents.filter(Boolean) : [];
    const main = mainAgent && mainAgent.key ? mainAgent : makeMainAgentNode({});
    const roots = buildAgentTree([main, ...list]);
    const idx = roots.findIndex((node) => node.agent === main);
    if (idx > 0) {
        const [mainNode] = roots.splice(idx, 1);
        roots.unshift(mainNode);
    }
    return roots;
}

// 层号文案的单一来源：内部 depth 以主代理为 0，而人读的层号以主代理为第 1 层
// （直接派出的子代理 = 第 2 层）。所有界面与工具文案都必须走这里，不要直接用 depth。
export function agentLevelText(depth: any) {
    return '第 ' + ((Number(depth) || 0) + 1) + ' 层';
}

export function teamAgentStats(agents: any) {
    const stats = {total: 0, running: 0, done: 0, error: 0, stopped: 0};
    for (const agent of Array.isArray(agents) ? agents : []) {
        if (!agent) continue;
        stats.total++;
        if (Object.prototype.hasOwnProperty.call(stats, agent.state) && agent.state !== 'total') (stats as Record<string, number>)[agent.state]++;
    }
    return stats;
}

export function formatDuration(ms: any) {
    const total = Math.max(0, Math.round(Number(ms) || 0) / 1000);
    if (total < 60) return Math.round(total) + 's';
    const minutes = Math.floor(total / 60);
    const seconds = Math.round(total % 60);
    if (minutes < 60) return seconds ? minutes + '分' + seconds + '秒' : minutes + '分钟';
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest ? hours + '小时' + rest + '分' : hours + '小时';
}

export function formatTokens(n: any) {
    const total = Math.max(0, Math.round(Number(n) || 0));
    if (!total) return '';
    if (total < 1000) return total + ' tokens';
    if (total < 1000000) return (total / 1000).toFixed(1).replace(/\.0$/, '') + 'K tokens';
    return (total / 1000000).toFixed(1).replace(/\.0$/, '') + 'M tokens';
}

// 详情卡片的副行文案：层级 / 沙箱档 / 模式 / 轮次 / 用时 / token / 待处理消息。
export function agentNodeMeta(agent: any) {
    const a = agent || {};
    const bits: any[] = [];
    if (Number(a.depth) >= 1) bits.push(agentLevelText(a.depth));
    if (a.sandboxMode) bits.push('沙箱 ' + sandboxModeLabel(a.sandboxMode));
    if (a.mode === 'background') bits.push('后台');
    if (Number(a.rounds) > 0) bits.push(a.rounds + ' 轮');
    if (Number(a.ms) > 0) bits.push(formatDuration(a.ms));
    const tokens = formatTokens(a.tokens);
    if (tokens) bits.push(tokens);
    if (a.compacting) bits.push('压缩中');
    if (Number(a.inboxCount) > 0) bits.push('待处理 ' + a.inboxCount);
    return bits;
}

export function taskSnippet(task: any, max: any) {
    const limit = Math.max(8, Number(max) || 120);
    const line = String(task || '').replace(/\s+/g, ' ').trim();
    return line.length > limit ? line.slice(0, limit) + '…' : line;
}

// ---- agent_tree 工具的文本输出：供模型看清团队结构、拿各层级 id 与自己的身份 ----
const TREE_STATE_LABEL = {running: '运行中', done: '已完成', error: '失败', stopped: '已停止'};

function subtreeAgents(node: any) {
    const out = [node.agent];
    for (const child of node.children) out.push(...subtreeAgents(child));
    return out;
}

function agentTreeLine(agent: any, viewerId: any) {
    const bits = ['[' + ((TREE_STATE_LABEL as Record<string, string>)[agent.state] || agent.state || '已完成') + '] '
        + (agent.name || '子代理')];
    if (agent.subId) bits.push('id=' + agent.subId);
    if (Number(agent.depth) >= 1) bits.push(agentLevelText(agent.depth));
    if (agent.sandboxMode) bits.push('沙箱 ' + sandboxModeLabel(agent.sandboxMode));
    if (agent.mode === 'background') bits.push('后台');
    if (Number(agent.rounds) > 0) bits.push(agent.rounds + ' 轮');
    const task = taskSnippet(agent.task, 40);
    if (task) bits.push(task);
    if (viewerId && String(agent.subId || '') === viewerId) bits.push('（你）');
    return bits.join(' · ');
}

// viewer: {isMain, id, name?, title?, depth?}；agents: listAgentsForHud 的条目。
// 主代理看整棵树；子代理只看自己这一支，并在自己那行标「（你）」。
export function agentTreeText(viewer: any, agents: any) {
    // 只读顾问没有可收信、派单或续跑的子会话，不把展示节点作为 agent_tree 的可操作目标。
    const list = (Array.isArray(agents) ? agents : []).filter(agent => agent && !agent.advisor);
    const isMain = !viewer || !!viewer.isMain;
    const viewerId = String((viewer && viewer.id) || '');
    const roots = buildAgentTree(list);
    type AgentTreeNode = ReturnType<typeof buildAgentTree>[number];
    const find = (nodes: AgentTreeNode[]): AgentTreeNode | null => {
        for (const node of nodes) {
            if (viewerId && String(node.agent.subId || '') === viewerId) return node;
            const hit = find(node.children);
            if (hit) return hit;
        }
        return null;
    };
    const selfNode = isMain ? null : find(roots);
    // 记录同步期间无法确定分支时，连其他分支的计数也不能当成本支统计。
    if (!isMain && !selfNode) {
        return '团队记录里暂时查不到你自己，当前分支不可用。' + (viewerId ? '你的 id=' + viewerId : '');
    }
    const scoped = selfNode ? [selfNode] : roots;
    const scopedAgents = selfNode ? subtreeAgents(selfNode) : list;
    const stats = teamAgentStats(scopedAgents);

    const lines: any[] = [];
    if (isMain) {
        lines.push('你是：主代理（根节点）');
        lines.push('团队：运行中 ' + stats.running + ' · 共 ' + stats.total);
        lines.push('- [主代理] ' + ((viewer && viewer.title) || '当前会话') + '（根）');
    } else {
        const name = (viewer && viewer.name) || (selfNode && selfNode.agent && String(selfNode.agent.name || '')) || '子代理';
        lines.push('你是：「' + name + '」' + (viewerId ? ' id=' + viewerId : '') +
            (viewer && Number(viewer.depth) >= 1 ? '（' + agentLevelText(viewer.depth) + '）' : ''));
        lines.push('本支：运行中 ' + stats.running + ' · 共 ' + stats.total);
    }
    const walk = (nodes: any, level: any) => {
        for (const node of nodes) {
            lines.push('  '.repeat(level) + '- ' + agentTreeLine(node.agent, viewerId));
            walk(node.children, level + 1);
        }
    };
    walk(scoped, isMain ? 1 : 0);
    if (!list.length) lines.push(isMain ? '（还没有派出子代理）' : '（你还没有派出子代理）');
    return lines.join('\n');
}
