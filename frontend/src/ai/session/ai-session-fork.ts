// ai-session-fork.js：会话分叉的纯逻辑（支线对话与「从这里分支」共用一份）。
// 抽出：两个入口原本各写一份深拷贝，且都漏掉 approvedPaths / readRoots——
// 分叉出来的会话第一次写文件要全部重新审批，母会话刚批过的路径不算数。
// 纯函数、无 DOM、无闭包状态，可直接单测；「能不能分叉」的运行时判定（正在流式 /
// 正在压缩 / index 必须落在 assistant 消息上）留在面板里。

import type {SessionLike} from './ai-session-normalize.ts';
import {normalizeSessionTags} from './ai-session-tags.ts';

// 纯 UI 注记：改动汇总卡只属于原会话的界面产物，分叉不带过去
const DROP_KINDS = new Set(['changes-summary', 'turn-review-summary']);

function cloneJson(value: unknown, fallback: unknown): unknown {
    if (value == null) return fallback;
    try {
        return JSON.parse(JSON.stringify(value));
    } catch (e) {
        return fallback;
    }
}

// 取源会话的消息快照。index 为有效整数时取 [0..index]（「从这一轮分叉」），
// 否则取全部（从列表 / 头部创建支线时没有具体轮次）。返回深拷贝，改结果不影响源。
// 已归一会话的正文是 JSON 数据；深拷贝保留消息字段，唯一的状态改写 streaming→done 也在消息协议内。
export function forkMessages(source: SessionLike, index?: number): {ok: boolean; reason: string; messages: SessionLike['messages']};
export function forkMessages(source: unknown, index?: unknown): {ok: boolean; reason: string; messages: unknown[]};
export function forkMessages(source: unknown, index?: unknown): {ok: boolean; reason: string; messages: unknown[]} {
    const src =  (source) as ({ messages?: unknown[]; } | null);
    const messages = src && Array.isArray(src.messages) ? src.messages : [];
    const atIndex = typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < messages.length;
    const slice = atIndex ? messages.slice(0, index + 1) : messages;
    const copied = cloneJson(slice, null);
    if (!Array.isArray(copied)) return {ok: false, reason: 'clone_failed', messages: []};
    // 万一残留生成态也按已完成处理，否则新会话会一直显示流式中
    const out = copied
        .filter((item) => item && !DROP_KINDS.has(item.kind))
        .map((item) => (item.status === 'streaming' ? Object.assign({}, item, {status: 'done'}) : item));
    return {ok: true, reason: '', messages: out};
}

// 会话级设置的一次性快照。授权凭据（approvedPaths / readRoots）随快照继承，之后各自
// 演化、不联动——不继承的话用户刚在母会话批过的路径在支线里要全部重批一遍。
// workspace 保留原值（可能为空），由调用方按当前工作区兜底。
export function forkSettings(source?: unknown): Record<string, unknown> {
    const src =  (source || {}) as (Record<string, unknown>);
    return {
        workspace: src.workspace || '',
        // 自定义分组随支线继承：母会话在某分组下，派生支线默认同一分组
        group: src.group || '',
        tags: normalizeSessionTags(src.tags),
        scope: src.scope || 'read',
        // 无工作区会话派生出来的会话同样不绑工作区；语义不能因分支/支线漂移成工作区会话。
        noWorkspace: src.noWorkspace === true,
        // 会话模式随快照继承：从聊天会话 fork 出来的会话仍在聊天段、仍注入聊天提示词。
        mode: src.mode === 'chat' ? 'chat' : 'work',
        // 工作工具开关随快照继承：母会话已进入工作面，派生出来的会话不该悄悄掉回聊天面。
        workTools: src.workTools === true,
        // 配图倾向随快照继承：用户在母会话里调过的档位，不该在派生会话里悄悄回到默认
        visualMode: src.mode === 'chat' ? (src.visualMode as string) : '',
        profileId: src.profileId || '',
        modelId: src.modelId || '',
        // 账号分组轮换：支线 / 分支继承母会话跟随的组（此前漏拷，分叉后组跟随丢失）
        accountGroupId: src.accountGroupId || '',
        // 本次会话上下文上限随 fork 继承（会话级模型设置的一部分，之后各自演化不联动）
        ctxLimit: Number(src.ctxLimit) || 0,
        systemPrompt: src.systemPrompt || '',
        promptTemplateId: src.promptTemplateId || '',
        summary: cloneJson(src.summary, null),
        approvedPaths: cloneJson(src.approvedPaths, []),
        readRoots: cloneJson(src.readRoots, []),
    };
}
