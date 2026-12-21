// ai/git/git-repo-msg.ts：提交信息（与可选的文件子集）的来源与解析。
//
// 分工：**模型只提供提交信息文本（可选地指认要提交哪些文件）**，
// 仓库集合 / 分支 / 远端 / 目标分支一律来自冻结计划，模型碰不到。
// 模型给不出可用信息时回落到宿主草稿（由真实改动文件数与仓库名算出），
// 执行前还会让用户在确认界面里逐仓改写提交信息——最终写进 Git 的是用户看过的那一条。
//
// 模型指认的文件子集一律**按宿主持有的真实改动清单校验**：
// 不在清单里的路径直接丢掉，清单外的文件模型说了也不算。
// 模型这一轮拿到的只有宿主已经核实过的改动路径清单（不含远端地址、不含凭据），
// 提示词里明确要求「不要执行任何命令」：模型不需要、也不允许自己去动 Git。

import type {GitRepoPlan, GitRepoPlanEntry} from './git-repo-plan.ts';

/** 提交信息表：按候选 ID 给一条文本。 */
export type GitRepoCommitMessages = Record<string, string>;

/** 文件子集表：按候选 ID 给本次要提交的路径（仓库相对路径）。 */
export type GitRepoCommitFiles = Record<string, string[]>;

/** 一次解析的结果：提交信息 + 文件子集。 */
export type GitRepoCommitProposals = {
    messages: GitRepoCommitMessages;
    files: GitRepoCommitFiles;
};

/** 宿主草稿：没有模型提议时的兜底提交信息（只用真实改动，不编造内容）。 */
export function hostDraftCommitMessage(entry: GitRepoPlanEntry): string {
    const count = (entry.commitPaths || []).length;
    const scope = entry.name ? '(' + entry.name + ')' : '';
    if (!count) return 'chore' + scope + ': 同步工作区状态';
    if (count === 1) {
        const file = (entry.commitPaths || [])[0] || '';
        const tail = file ? '（' + file.split('/').pop() + '）' : '';
        return 'chore' + scope + ': 更新 1 个文件' + tail;
    }
    return 'chore' + scope + ': 更新 ' + count + ' 个文件';
}

/** 从模型回话里解析逐仓提交信息。模型可能回 JSON 对象或 JSON 数组，两种都认。 */
export function parseGitCommitMessageProposals(text: string): GitRepoCommitProposals {
    const out: GitRepoCommitProposals = {messages: {}, files: {}};
    const raw = String(text || '').trim();
    if (!raw) return out;
    const json = extractJsonBlock(raw);
    if (!json) return out;
    let parsed: unknown;
    try {
        parsed = JSON.parse(json);
    } catch {
        return out;
    }
    const put = (key: string, value: unknown) => {
        const name = String(key || '').trim();
        if (!name) return;
        if (typeof value === 'string') {
            const message = value.trim();
            if (message) out.messages[name] = message;
            return;
        }
        if (!value || typeof value !== 'object') return;
        const item = value as Record<string, unknown>;
        const message = String(item.message ?? item.commit ?? item.text ?? '').trim();
        if (message) out.messages[name] = message;
        const files = item.files ?? item.paths;
        if (Array.isArray(files)) {
            const list = files.map((entry) => String(entry || '').trim()).filter(Boolean);
            if (list.length) out.files[name] = list;
        }
    };
    if (Array.isArray(parsed)) {
        for (const item of parsed) {
            if (!item || typeof item !== 'object') continue;
            const record = item as Record<string, unknown>;
            const key = String(record.name ?? record.repo ?? record.repository ?? '');
            put(key, record);
        }
        return out;
    }
    if (parsed && typeof parsed === 'object') {
        const record = parsed as Record<string, unknown>;
        const inner = record.repos || record.repositories || record.commits;
        if (Array.isArray(inner)) {
            return parseGitCommitMessageProposals(JSON.stringify(inner));
        }
        for (const [key, value] of Object.entries(record)) {
            put(key, value);
        }
    }
    return out;
}

/** 从回话里抠出 JSON 片段（模型常把 JSON 包在围栏里）。 */
function extractJsonBlock(text: string): string {
    const fence = String.fromCharCode(96, 96, 96);
    const fenced = new RegExp(fence + '(?:json)?\\s*([\\s\\S]*?)' + fence, 'i').exec(text);
    if (fenced && fenced[1]) return fenced[1].trim();
    const start = text.indexOf('{');
    const arrayStart = text.indexOf('[');
    let from = start;
    if (arrayStart >= 0 && (from < 0 || arrayStart < from)) from = arrayStart;
    if (from < 0) return '';
    const closer = text[from] === '{' ? '}' : ']';
    const end = text.lastIndexOf(closer);
    if (end <= from) return '';
    return text.slice(from, end + 1);
}

export type GitRepoMessageResolverOptions = {
    /** 模型提议（拿到模型的回话原文即可，解析在内部做）。 */
    propose?: (plan: GitRepoPlan) => Promise<string>;
};

/**
 * 逐仓解析提交信息：先要模型的提议，缺项用宿主草稿补齐。
 * 返回值一定覆盖计划里的每一个仓库（不让任何一仓因为「没消息」而静默跳过）。
 * 模型指认的文件子集按宿主持有的真实改动清单校验后才采纳。
 */
export async function resolveGitCommitMessages(
    plan: GitRepoPlan,
    options: GitRepoMessageResolverOptions = {},
): Promise<GitRepoCommitProposals> {
    const messages: GitRepoCommitMessages = {};
    const files: GitRepoCommitFiles = {};
    let proposals: GitRepoCommitProposals = {messages: {}, files: {}};
    if (options.propose) {
        try {
            const text = await options.propose(plan);
            proposals = parseGitCommitMessageProposals(text);
        } catch (error) {
            // 忽略原因：模型没给出可用信息不是致命错误——回落宿主草稿，
            // 并且用户在确认界面里还能逐条改写。
            proposals = {messages: {}, files: {}};
        }
    }
    for (const entry of plan.entries) {
        const picked = proposals.messages[entry.name] || proposals.messages[entry.candidateId] || '';
        messages[entry.candidateId] = picked || hostDraftCommitMessage(entry);
        files[entry.candidateId] = validatedFiles(entry, proposals.files[entry.name] || proposals.files[entry.candidateId]);
    }
    return {messages, files};
}

/** 模型指认的文件子集只认宿主清单里的路径；空 / 全不合法 = 用全部。 */
function validatedFiles(entry: GitRepoPlanEntry, proposed: string[] | undefined): string[] {
    const all = entry.commitPaths || [];
    if (!proposed || !proposed.length) return [...all];
    const allow = new Set(all);
    const picked = proposed.filter((path) => allow.has(path));
    return picked.length ? picked : [...all];
}

/**
 * 等待当前会话里「本轮之后」的助手回话（模型给提交信息用）。
 *
 * 只读会话的消息数组，不改它；返回最后一条**已收口**（status 不再是 streaming）
 * 且有正文的助手消息。超时返回空串——调用方据此回落到宿主草稿。
 */
export async function waitForAssistantMessage(
    session: unknown,
    fromIndex: number,
    timeoutMs: number,
    options: {pollMs?: number} = {},
): Promise<string> {
    const pollMs = options.pollMs && options.pollMs > 0 ? options.pollMs : 400;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (Date.now() < deadline) {
        const messages = readMessages(session);
        for (let i = messages.length - 1; i >= fromIndex; i--) {
            const message = messages[i];
            if (!message || message.role !== 'assistant') continue;
            if (message.status === 'streaming') continue;
            const content = String(message.content || '').trim();
            if (content) return content;
        }
        await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    return '';
}

function readMessages(session: unknown): any[] {
    if (!session || typeof session !== 'object') return [];
    const messages = (session as {messages?: unknown}).messages;
    return Array.isArray(messages) ? messages : [];
}