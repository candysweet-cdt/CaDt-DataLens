// ai-session-model-ref.ts：会话级模型解析（单一来源）。
// 从 ai-panel.js 的 sessionModelRef 搬出（事故：账号失效时静默回落窗口默认，
// 起轮又无条件把回落值 pin 回会话，把一次「读不到」永久改写成另一个账号）。
//
// fallback=true 表示「会话自己绑定的账号/条目已经不存在，本结果只是回落值」：
//   · 可用于本次请求（不能因为账号被删就发不出消息）；
//   · 绝不可写回会话、也不可写回窗口默认（否则失效绑定被静默替换并扩散到别的会话）。
// 纯函数、无 DOM、无闭包状态：面板侧只做 config 取值与薄转发。
import type {AIAppConfig, AIAppProfile, AIAppModelEntry} from '../core/ai-contract-types.ts';
import {aiTextOf} from '../core/ai-constants.ts';
import {effectiveContextWindow, findModelEntry, modelEntryOf} from '../core/ai-config-model.ts';
import {effectiveLastModelIdOf, effectiveModelsOf} from '../config/ai-account-groups.ts';

export type SessionModelRef = {
    profile: AIAppProfile | null;
    entry: AIAppModelEntry | null;
    /** 会话自己绑定的账号+条目仍然有效（可安全写回会话） */
    pinned: boolean;
    /** 结果来自回落（账号被删 / 条目被删）：只用于本次请求 */
    fallback: boolean;
    /** fallback 且原因是账号不存在时，给出那个失效的账号 id（诊断/提示用） */
    missingProfileId?: string;
};

export type SessionModelRefConfig = Partial<Pick<AIAppConfig, 'profiles' | 'profileGroups' | 'activeProfileId' | 'activeModelId'>>;
type SessionModelBinding = {id?: string; profileId?: string; modelId?: string; ctxLimit?: number} | null | undefined;

// 窗口默认账号（与 ai-panel 的 activeProfile 同口径：按 id 匹配，缺省退首条目）
function activeProfileOf(config: SessionModelRefConfig) {
    const list = Array.isArray(config?.profiles) ? config.profiles : [];
    return list.find((profile) => profile && profile.id === config.activeProfileId) || list[0] || null;
}

export function resolveSessionModelRef(session: SessionModelBinding, config: SessionModelRefConfig): SessionModelRef {
    const cfg = config || {};
    const list = Array.isArray(cfg.profiles) ? cfg.profiles : [];
    const activeProfile = activeProfileOf(cfg);
    // 条目归分组：组内成员的生效清单是分组的 models[]，散账号是自己的（effectiveModelsOf 单点）
    const activeEntry = activeProfile
        ? modelEntryOf({models: effectiveModelsOf(cfg, activeProfile)}, cfg.activeModelId) : null;
    const activeRef: SessionModelRef = {profile: activeProfile, entry: activeEntry, pinned: false, fallback: false};

    const pinnedProfileId = aiTextOf(session && session.profileId);
    // 没绑过账号：新会话 / 老会话，按窗口默认用，首次发送时才 pin
    if (!pinnedProfileId) return activeRef;
    const pinnedProfile = list.find((profile) => profile && profile.id === pinnedProfileId);
    // 账号已被删除 / 改名换了 id：回落窗口默认，但标记 fallback 且不视为 pinned
    if (!pinnedProfile) return Object.assign({}, activeRef, {fallback: true, missingProfileId: pinnedProfileId});

    const rawModelId = aiTextOf(session && session.modelId);
    const effective = {models: effectiveModelsOf(cfg, pinnedProfile)};
    // 旧会话只有账号没有条目：按窗口当前条目 / 生效清单记住的条目回落（账号本身有效，不算失效）
    const modelId = rawModelId
        || (pinnedProfile.id === cfg.activeProfileId ? cfg.activeModelId : effectiveLastModelIdOf(cfg, pinnedProfile));
    // 条目 id 失效（生效清单被改过 / 导入覆盖）：同样按回落处理，不写回会话
    const missedEntry = !!rawModelId && !findModelEntry(effective, rawModelId);
    return {
        profile: pinnedProfile,
        entry: modelEntryOf(effective, modelId),
        pinned: !missedEntry,
        fallback: missedEntry,
    };
}

// 会话自己的上下文窗口（预算 / 压缩估算用）：模型条目窗口被「本次会话上下文上限」
// 收窄（取 min，永不放大）。用量百分比 / auto-compact / 发送预检等消费方全部经此单点。
// 原为 ai-panel.js 闭包内的 contextWindowOf（依赖倒置 R1 下沉）；
// 闭包那份只剩「session 缺省取 currentSession()」的薄转发，config 由调用方传入。
export function sessionContextWindow(session: SessionModelBinding, config: SessionModelRefConfig) {
    const entry = resolveSessionModelRef(session, config).entry;
    return effectiveContextWindow((entry && entry.contextWindow) || 128000, session && session.ctxLimit);
}

// 输出预留：模型条目自己的 outputWindow 优先，否则用配置的 maxTokens。
// 压缩时它决定「给回答留多少」，算错会把窗口让给回复或让给历史——两头都会炸。
// 原为 ai-panel.js 闭包内的 outputReserveOf（依赖倒置 R6 下沉）。
export function outputReserveOf(session: SessionModelBinding, config: SessionModelRefConfig & {maxTokens?: number}) {
    const entry = resolveSessionModelRef(session, config).entry;
    const entryOutput = Number(entry && entry.outputWindow) || 0;
    if (entryOutput > 0) return entryOutput;
    return Number(config && config.maxTokens) || 0;
}
