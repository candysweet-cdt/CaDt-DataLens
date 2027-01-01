// ai-session-fork.js：会话分叉的纯逻辑（支线对话与「从这里分支」共用一份）。
// 抽出：两个入口原本各写一份深拷贝，且都漏掉 approvedPaths / readRoots——
// 分叉出来的会话第一次写文件要全部重新审批，母会话刚批过的路径不算数。
// 纯函数、无 DOM、无闭包状态，可直接单测；「能不能分叉」的运行时判定（正在流式 /
// 正在压缩 / index 必须落在 assistant 消息上）留在面板里。

import type {SessionLike} from './ai-session-normalize.ts';
import {normalizeSessionTags} from './ai-session-tags.ts';
import {normalizeSessionPrivacyMode, normalizePrivacyLevel} from '../../core/ai-settings/privacy-policy.ts';

// 纯 UI 注记：改动汇总卡只属于原会话的界面产物，分叉不带过去
const DROP_KINDS = new Set(['changes-summary', 'turn-review-summary']);

// 工作侧聊沿用分支正文和摘要。主会话可以仍在生成，只带走已配对的工具结果，
// 不复制活跃任务、计费锚点或消息主键。计划和待办仅作为可压缩的历史资料。
export function forkSideHistory(source:any) {
    const fork = forkMessages(source);
    if (!fork.ok) return null;
    const messages:any[]=[];
    let pending = new Set<string>();
    for (let i=0;i<fork.messages.length;i++) {
        const m:any=fork.messages[i];
        if (m.role==='tool') {
            if (m.status==='running' || !pending.delete(m.toolCallId)) continue;
        } else {
            pending.clear();
            if (m.role==='assistant' && Array.isArray(m.toolCalls)) {
                const results=new Set<string>();
                for (let j=i+1;j<fork.messages.length;j++) {
                    const next:any=fork.messages[j];
                    if (next.role!=='tool') break;
                    if (next.status!=='running') results.add(next.toolCallId);
                }
                m.toolCalls=m.toolCalls.filter((c:any)=>c.id && results.has(c.id));
                pending=new Set(m.toolCalls.map((c:any)=>c.id));
                if (!pending.size && !m.content) continue;
            }
        }
        delete m._mid;
        delete m.usage;
        delete m.agent;
        m.sideInherited=true;
        messages.push(m);
    }
    const state=[];
    if (source.activePlan?.markdown) state.push('计划 ['+source.activePlan.status+'] '+source.activePlan.markdown);
    if (Array.isArray(source.todos)) for (const t of source.todos) state.push('['+t.status+'] '+t.content);
    if (state.length) messages.push({role:'user',systemNote:true,dedupeKey:'side_parent_state',sideInherited:true,
        content:'以下是来源会话的状态，仅供参考，不续做。\n'+state.join('\n'),ts:Date.now()});
    return {messages,summary:forkSettings(source).summary};
}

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
function inheritedSummary(raw:unknown) {
    const copy = cloneJson(raw,null) as any;
    // 归档键仅在原会话有效，不向新会话暴露不可读取的检索入口。
    for (let part=copy; part && typeof part==='object'; part=part.prev) {
        delete part.archiveKey;
        delete part.archiveBytes;
        delete part.archiveTruncated;
    }
    return copy;
}

export function forkSettings(source?: unknown): Record<string, unknown> {
    const src =  (source || {}) as (Record<string, unknown>);
    // 会话级思考覆盖随 fork 继承（与 ctxLimit 同口径），但只带键仍指向继承到的账号+模型的那份。
    const rawOverride = src.reasoningOverride as {profileId?: unknown; modelId?: unknown; level?: unknown} | undefined;
    const reasoningOverride = rawOverride && typeof rawOverride === 'object'
        && typeof rawOverride.profileId === 'string' && rawOverride.profileId
        && typeof rawOverride.modelId === 'string' && rawOverride.modelId
        && typeof rawOverride.level === 'string' && rawOverride.level
        && rawOverride.profileId === (src.profileId || '') && rawOverride.modelId === (src.modelId || '')
        ? {profileId: rawOverride.profileId, modelId: rawOverride.modelId, level: rawOverride.level} : null;
    return {
        ...(reasoningOverride ? {reasoningOverride} : {}),
        workspace: src.workspace || '',
        // 自定义分组随支线继承：母会话在某分组下，派生支线默认同一分组
        group: src.group || '',
        tags: normalizeSessionTags(src.tags),
        privacyMode: normalizeSessionPrivacyMode(src.privacyMode),
        privacyLevel: normalizePrivacyLevel(src.privacyLevel, 'l2'),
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
        advisorModelRef: '',
        advisorReasoningLevel: '',
        // 账号分组轮换：支线 / 分支继承母会话跟随的组（此前漏拷，分叉后组跟随丢失）
        accountGroupId: src.accountGroupId || '',
        // 本次会话上下文上限随 fork 继承（会话级模型设置的一部分，之后各自演化不联动）
        ctxLimit: Number(src.ctxLimit) || 0,
        systemPrompt: src.systemPrompt || '',
        promptTemplateId: src.promptTemplateId || '',
        summary: inheritedSummary(src.summary),
        approvedPaths: cloneJson(src.approvedPaths, []),
        readRoots: cloneJson(src.readRoots, []),
    };
}
