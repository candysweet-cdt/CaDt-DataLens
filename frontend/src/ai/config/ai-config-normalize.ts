// ai/config/ai-config-normalize.ts：AI 配置的归一化（纯函数，无闭包状态）。
//
// 从 ai-panel.js 搬出（拆分）：normalizeAIConfig 209 行 + normalizeProfile 27 行
// + normalizeActiveSessionMap 13 行，原本挤在 2 万行的工厂闭包里，无法单独测试也无人敢改。
//
// 这里的每个函数都是「输入任意脏数据 → 输出结构完整的配置」，不读全局、不写状态。
// 唯一的宿主耦合 isMock / mockEmpty（浏览器 dev mock 的演示配置）改成显式参数传入。
import {aiTextOf, aiClamp, aiClampInt, aiNormalizedPromptText, aiNowId,
    AI_BUILTIN_PROMPTS, AI_LEGACY_DEFAULT_PROMPTS} from '../core/ai-constants.ts';
import {accountWebSocketEnabled} from '../../core/ai-settings/account-editor-model.ts';
import {normalizePreferenceList} from '../../core/ai-settings/shared.ts';
import {normalizeAccountPrivacy, normalizePrivacyKinds, normalizeCustomWords, normalizePrivacyStyle, normalizePrivacyMediaMode} from '../../core/ai-settings/privacy-policy.ts';
import {AUX_TASK_KINDS, normalizeHelperTaskModels} from '../../core/ai-settings/helper-models.ts';
import type {AIAppProfile, AIAppConfig, AIProfileGroup} from '../core/ai-contract-types.ts';
import {isConfigObject, subAgentModelChoicesFrom, resolveModelId, resolveModelRef, normalizeUsageConfig,
    migrateAccountModels, findModelEntry, normalizeModelEntry,
    IDLE_TIMEOUT_MIN_SEC, IDLE_TIMEOUT_MAX_SEC, IDLE_TIMEOUT_DEFAULT_SEC} from '../core/ai-config-model.ts';
import {normalizePersona} from '../core/ai-persona.ts';
import {normalizeReadRoots} from '../security/ai-read-roots.ts';
import {resolveStoredDefaultScope, normalizeLocalClassifierStrictness} from '../security/ai-permissions.ts';
import {normalizeReasoningEffortForMode, normalizeReasoningMode} from '../../core/reasoning/levels.ts';
import {resolveToolFailureMax} from '../chat/ai-tool-failure-guard.ts';
import {normalizeAgents} from '../agent/ai-agent-model.ts';
import {normalizeAgentRuns} from '../agent/ai-agent-resume.ts';
import {pluginAIAccounts} from '../../plugin/registries/plugin-ai-providers.ts';
import {alignActiveGroupSelection} from './ai-account-groups.ts';
import {clampToolParallelLimit} from '../tools/ai-tool-schedule.ts';

export function normalizeProfile(raw: unknown, index: number): AIAppProfile | null {
    if (!isConfigObject(raw)) return null;
    const reasoningMode = normalizeReasoningMode(raw.reasoningMode);
    const reasoningCustom = typeof raw.reasoningCustom === 'string' ? raw.reasoningCustom.slice(0, 65536) : '';
    const account = {
        id: aiTextOf(raw.id) || aiNowId('profile-'),
        name: aiTextOf(raw.name) || ('配置 ' + (index + 1)),
        provider: typeof raw.provider === 'string' && ['anthropic', 'responses'].includes(raw.provider) ? raw.provider : 'openai',
        baseURL: aiTextOf(raw.baseURL),
        apiKey: aiTextOf(raw.apiKey),
        temperature: aiClamp(Number(raw.temperature) || 0, 0, 2),
        proxy: aiTextOf(raw.proxy),
        extraHeaders: isConfigObject(raw.extraHeaders) ? raw.extraHeaders : {},
        // 完整 URL：把 baseURL 当完整端点原样使用，不再拼接协议路径（给端点路径不标准的网关用）
        fullUrl: raw.fullUrl === true,
        preferWebSocket: accountWebSocketEnabled(raw),
        // 平台键（模型目录 v2）：只透传归一为字符串并 trim，缺省空串 = 通用；绝不按 vendor / 显示名 / URL 猜
        catalogPlatform: aiTextOf(raw.catalogPlatform).trim(),
        // 请求体覆盖：用户手填的 JSON 对象，每轮合并进请求体（缺省 {} = 不覆盖）
        extraBody: isConfigObject(raw.extraBody) && !Array.isArray(raw.extraBody) ? raw.extraBody : {},
        // 系统提示词注入：每轮拼在系统提示词最前面的文本（缺省 '' = 不注入；上限与 Go 侧 16KB 对齐）
        systemPromptInject: aiTextOf(raw.systemPromptInject).trim().slice(0, 16384),
        models: Array.isArray(raw.models) ? raw.models : [],
        lastModelId: aiTextOf(raw.lastModelId),
        // 额度查询配置：缺字段 = 关闭态，零迁移（normalizeUsageConfig 兜非法值）
        usage: normalizeUsageConfig(raw.usage),
        // 旧字段先原样带入，migrateAccountModels 会迁移成 models[] 并回写镜像
        model: aiTextOf(raw.model),
        maxTokens: aiClampInt(raw.maxTokens, 1, 393216, 4096),
        thinking: raw.thinking === true,
        thinkingBudget: aiClampInt(raw.thinkingBudget, 1024, 393215, 8000),
        reasoningMode,
        reasoningEffort: normalizeReasoningEffortForMode(reasoningMode, raw.reasoningEffort, reasoningCustom),
        reasoningCustom,
        contextWindow: aiClampInt(raw.contextWindow, 2048, 1048576, 128000),
        // 账号分组（方案 docs/unfinished-plans/ai-api-key-rotation.md）：成员关系标记，
        // 只透传不校验——指向不存在的组在 normalizeAIConfig 末尾统一回收为普通账号
        groupId: aiTextOf(raw.groupId),
        // 成员备注（方案 B：建组时可逐个给克隆写备注，如用途/密钥归属）
        note: aiTextOf(raw.note),
    };
    const accountPrivacy = normalizeAccountPrivacy(raw.privacy);
    const normalized = {
        ...account,
        ...(accountPrivacy.enabled ? {privacy: accountPrivacy} : {}),
    };
    migrateAccountModels(normalized, normalized.lastModelId, () => aiNowId('model-'));
    if (!findModelEntry(normalized, normalized.lastModelId)) normalized.lastModelId = normalized.models[0].id;
    return normalized;
}

// activeSessionByWorkspace 归一：只留「非空 key → 非空字符串 id」，其它丢弃。
// 放在 ai-config 归一里而不是 scope 模块，是因为它属于配置结构本身（写入见 rememberActiveSession）。
function normalizeActiveSessionMap(raw: unknown): Record<string, string> {
    const out: Record<string, string> = {};
    if (!isConfigObject(raw) || Array.isArray(raw)) return out;
    for (const key of Object.keys(raw)) {
        const id = aiTextOf(raw[key]);
        const name = aiTextOf(key);
        if (!name || !id) continue;
        out[name] = id;
    }
    return out;
}

// 组注册表归一（§3.1）：[{id, name}]，id 必填且去重、坏条目丢弃。轻量结构——
// 只存 id + 名称 + 轮换开关，成员关系在 profiles[].groupId 上；缺名给兜底文案。
// currentMemberId 是「组内部选中」，与窗口默认选中的组（activeGroupId）解耦；
// 这里只透传，成员有效性在 normalizeAIConfig 末尾（有 profiles 之后）统一校正。
// models / lastModelId 是「模型归分组」的真源：条目形状与 normalizeModelEntry 一致，
// 这里只透传数组，逐条归一与成员清单的提升在末尾统一做。
function normalizeProfileGroups(raw: unknown): AIProfileGroup[] {
    const out: AIProfileGroup[] = [];
    if (!Array.isArray(raw)) return out;
    const seen = new Set();
    for (const item of raw) {
        if (!isConfigObject(item)) continue;
        const id = aiTextOf(item.id);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push({
            id,
            name: aiTextOf(item.name).trim() || '账号分组',
            // 自动轮换：缺省 true（兼容旧配置）；false = 纯分类组，成员不随 401/429 自动切换
            rotation: item.rotation !== false,
            // 组内当前成员（内部选中态）；失效 / 缺失在末尾校正为第一个成员
            currentMemberId: aiTextOf(item.currentMemberId),
            // 分组模型清单（模型归分组的真源）：条目逐条归一在末尾与成员提升一并做
            models: Array.isArray(item.models) ? item.models : [],
            // 分组记住的条目（替代成员各自的 lastModelId）
            lastModelId: aiTextOf(item.lastModelId),
        });
    }
    return out;
}

// 克隆账号进组（§3.1）：深拷贝模板 + 换 id + 标 groupId；传输偏好须逐账号明确开启。
// 成员是完整 profile——key / 代理 / 用量等由调用方（组管理 UI）随后覆盖；这里只保证
// 「不串 id、不共享引用」两件事。配置是纯 JSON，深拷贝用 JSON 往返即可。
type GroupProfileCopy<T> = Omit<T, 'id' | 'groupId' | 'preferWebSocket'> & {id: string; groupId: string; preferWebSocket: boolean};
export function cloneProfileForGroup<T>(template: T, groupId: string): GroupProfileCopy<T> | null {
    if (!template || typeof template !== 'object') return null;
    const clone: GroupProfileCopy<T> = JSON.parse(JSON.stringify(template));
    clone.preferWebSocket = false;
    clone.id = aiNowId('profile-');
    clone.groupId = aiTextOf(groupId);
    return clone;
}

import {normalizeTurnReviewPolicy} from '../chat/ai-turn-review.ts';

export function normalizeAIConfig(rawStored: unknown, env?: {isMock?: boolean; mockEmpty?: boolean}): AIAppConfig {
    const isMock = !!(env && env.isMock);
    const mockEmpty = !!(env && env.mockEmpty);
    const stored = isConfigObject(rawStored) ? rawStored : {};
    // 旧版本没有 explicit 标记，缺省统一写成了 read（当时的默认档）。隐式 read 在读取时
    // 迁移为当前默认档（自动审批，见 resolveStoredDefaultScope）；用户改过设置后一律带 explicit=true。
    const defaultScopeExplicit = stored.defaultScopeExplicit === true;
    const out: AIAppConfig = {
        profiles: [],
        activeProfileId: '',
        // 窗口默认「外部选中」的组（'' = 散账号 / 未选组）。与 activeProfileId 解耦：
        // 选组时 activeProfileId 跟随组内当前成员（profileGroups[].currentMemberId），
        // 组内换成员只改 currentMemberId、不改这里——这正是「(分组, 子账号)」两层选中。
        activeGroupId: aiTextOf(stored.activeGroupId),
        // 激活账号下激活的模型条目 id；配合 profiles[].lastModelId 记住每个账号的选择
        activeModelId: aiTextOf(stored.activeModelId),
        activeSessionId: aiTextOf(stored.activeSessionId),
        // 各工作区各自的「上次打开的会话」（key = workspaceKey）；面板当前会话按本窗口
        // 工作区读它，多个窗口才不会互相改写同一个 activeSessionId。值归一成字符串。
        activeSessionByWorkspace: normalizeActiveSessionMap(stored.activeSessionByWorkspace),
        memoryMode: stored.memoryMode === 'app' ? 'app' : 'workspace',
        // 新会话默认权限档（设置 → AI → 权限 → 新会话）；只对新建会话生效，历史会话保持各自设置
        defaultScope: resolveStoredDefaultScope(stored.defaultScope, defaultScopeExplicit),
        defaultScopeExplicit,
        turnReview: normalizeTurnReviewPolicy(stored.turnReview),
        // 新会话默认桌面控制（设置 → AI → 权限 → 新会话下方）：默认关。开启前用户要过
        // 二次确认；桌面服务器未安装时该设置项在设置页呈禁用态（installedCount()===0）。
        defaultDesktopControl: stored.defaultDesktopControl === true,
        approvedPaths: Array.isArray(stored.approvedPaths) ? stored.approvedPaths : [],
        // 全局「总是允许」的工作区外读根（读审批卡「总是」档；判定见 ai-read-roots.js）
        approvedReadRoots: normalizeReadRoots(stored.approvedReadRoots),
        disabledSkills: Array.isArray(stored.disabledSkills) ? stored.disabledSkills : [],
        // hiddenSkills：仅「不在 AI 索引」的技能名单（仍可被输入框附加与 skill_use 加载）；与 disabledSkills 同按名小写匹配
        hiddenSkills: Array.isArray(stored.hiddenSkills) ? stored.hiddenSkills : [],
        // 用户技能数量上限 1–100，默认 100。内置与外部各有字符预算，溢出走 skill_list 查询。
        skillIndexMaxUser: aiClampInt(stored.skillIndexMaxUser, 1, 100, 100),
        prompts: [],
        preferences: [],
        activePromptId: aiTextOf(stored.activePromptId),
        autoCompact: stored.autoCompact !== false,
        autoTitle: stored.autoTitle !== false,
        // 随对话更新标题（实验性）：默认关。开启后按所有用户消息定期重算会话标题，
        // 首条模式（autoTitle）随即让位；手动改过名的会话不受影响。
        autoTitleRefresh: stored.autoTitleRefresh === true,
        // 预测下一句（主动推荐）：默认开启；关闭时协调器立即取消在途预测并清预览
        suggestNext: stored.suggestNext !== false,
        suggestStyle: stored.suggestStyle === true,
        suggestAdaptive: stored.suggestAdaptive === true,
        suggestBehavior: stored.suggestBehavior === true,
        suggestBehaviorUse: stored.suggestBehaviorUse === true,
        // 辅助任务模型（设置 → AI → 辅助任务模型）：'账号id|模型id'；空串 = 跟随当前会话模型。
        // 用于自动标题和输入建议；失效引用在归一化末尾按账号表回收为空（回退默认）
        helperModel: aiTextOf(stored.helperModel),
        // 隐私识别偏好（运行时主发送链从 getConfig() 读，必须与 page-fields 双侧归一一致）
        privacyKinds: normalizePrivacyKinds(stored.privacyKinds),
        privacyCustomWords: normalizeCustomWords(stored.privacyCustomWords),
        privacyStyle: normalizePrivacyStyle(stored.privacyStyle),
        privacyMediaMode: normalizePrivacyMediaMode(stored.privacyMediaMode),
        helperPerTask: stored.helperPerTask === true,
        helperTaskModels: normalizeHelperTaskModels(stored.helperTaskModels),
        outputLanguage: stored.outputLanguage === 'zh' || stored.outputLanguage === 'en' || stored.outputLanguage === 'auto' ? stored.outputLanguage : 'zh',
        logEnabled: stored.logEnabled !== false,
        // AI 工作日志（write_worklog 工具，写入工作区 .cadt/logs/）；默认开启
        worklogEnabled: stored.worklogEnabled !== false,
        appControlEnabled: stored.appControlEnabled !== false,
        retryMax: aiClampInt(stored.retryMax, 0, 10, 5),
        // 工具连续失败熔断阈值：0 = 关闭，非零有效值 3–20，缺省 5（resolveToolFailureMax 钳制）
        toolFailureMax: resolveToolFailureMax(stored.toolFailureMax),
        // 子代理总数（含递归派出的全部层级，不含主代理）；递归层级 0 = 不设限
        subAgentMax: aiClampInt(stored.subAgentMax, 1, 20, 20),
        // 层级上限含主代理，默认 3 = 主代理 + 2 层子代理（子代理可再派孙代理，孙代理不能再派）。
        // 字段从 0 起计数且 0 是「不设限」这个特殊值，所以层数永远比「子代理嵌套层数」大 1。
        // 旧配置存的是 0（不设限），这里只有缺字段时才回落 3。
        subAgentMaxDepth: aiClampInt(stored.subAgentMaxDepth, 0, 20, 3),
        // 子代理默认轮次预算（spawn_agent 未指定 maxRounds 时用）：一轮 = 一次模型请求
        // 嵌套派单另有预算继承（继承派出方的上限），这里只兜主代理直派的底。
        subAgentRounds: aiClampInt(stored.subAgentRounds, 3, 200, 200),
        // 子代理请求模型：'账号id|模型id'；空串 = 跟随派出它的会话（与分类器模型同款引用）
        subAgentModel: aiTextOf(stored.subAgentModel),
        // 子代理自选模型的候选白名单（同款引用，个数不限）：非空才让主代理在 spawn_agent
        // 里点名模型；失效引用在归一化末尾按账号表回收（空数组 = 未启用自选）
        subAgentModelChoices: (Array.isArray(stored.subAgentModelChoices) ? stored.subAgentModelChoices : [])
            .map((ref: unknown) => aiTextOf(ref))
            .filter(Boolean),
        autoClassifier: stored.autoClassifier !== false,
        // 自动审批分类器的请求模型：'账号id|模型id'；空串 = 跟随当前模型
        autoClassifierModel: aiTextOf(stored.autoClassifierModel),
        // 端侧命令分类器（内置线性模型，离线毫秒级；docs/finished-plans/local-command-classifier.md）
        // 默认启用（作者拍板）。总开关保留为迁移兼容：旧配置显式 false 时迁移为「线性关闭」
        // （新 UI 没有总开关位，用户经线性/语义两个模型位重新开启），新配置直接用两个模型位
        localClassifierEnabled: stored.localClassifierEnabled !== false,
        localClassifierLinear: stored.localClassifierLinear
            ? (stored.localClassifierLinear === 'off' ? 'off' : 'builtin')
            : (stored.localClassifierEnabled === false ? 'off' : 'builtin'),
        // 语义模型位：'' = 全部已装（默认）；'off' = 关闭；否则为指定分类器的 fullId（插件id:分类器id）
        localClassifierSemantic: typeof stored.localClassifierSemantic === 'string' ? stored.localClassifierSemantic : '',
        localClassifierStrictness: normalizeLocalClassifierStrictness(stored.localClassifierStrictness),
        // 个性化蒸馏学习：端侧只学大模型的判定（云端 AI 分类器结论 / 语义插件结论）；
        // 用户的允许 / 拒绝不回流——审批是一次性授权语境，回流会把临时授权学成永久放行
        localClassifierPersonalize: stored.localClassifierPersonalize !== false,
        // 应用内 toast 默认关（作者反馈：太烦人）；开关存值要如实生效——「任务完成不弹」
        // 由 ai-notify-policy 的 completion 档管，不在这里一刀切（否则设置页开关是死的）
        notifyInApp: stored.notifyInApp === true,
        notifySystem: stored.notifySystem !== false,
        notifyFinish: stored.notifyFinish !== false,
        notifyError: stored.notifyError !== false,
        notifyAsk: stored.notifyAsk !== false,
        notifyApprove: stored.notifyApprove !== false,
        notifySound: stored.notifySound !== false,
        askTimeout: aiClampInt(stored.askTimeout, 0, 3600, 300),
        askTimeoutAction: stored.askTimeoutAction === 'recommended' || stored.askTimeoutAction === 'wait' ||
            stored.askTimeoutAction === 'abort' || stored.askTimeoutAction === 'ai_decide'
            ? stored.askTimeoutAction
            : 'recommended',
        // 响应空闲超时：连续 N 秒无数据即中断请求，默认 300 秒（30~3600）。
        idleTimeoutSec: aiClampInt(stored.idleTimeoutSec, IDLE_TIMEOUT_MIN_SEC, IDLE_TIMEOUT_MAX_SEC, IDLE_TIMEOUT_DEFAULT_SEC),
        // 工具并行与熔断总开关（设置 → AI → 工具执行）：默认开；关 = 逐条串行 + 不熔断（分项保留）
        toolExecEnabled: stored.toolExecEnabled !== false,
        // 工具并行等级上限（设置 → AI → 工具并行）：缺省取 PARALLEL_TIER_LIMITS，钳到 1~32。
        toolParallelLiteRead: clampToolParallelLimit(stored.toolParallelLiteRead, 'lite-read'),
        toolParallelScan: clampToolParallelLimit(stored.toolParallelScan, 'scan'),
        toolParallelWeb: clampToolParallelLimit(stored.toolParallelWeb, 'web'),
        toolParallelWrite: clampToolParallelLimit(stored.toolParallelWrite, 'write'),
        toolParallelSpawn: clampToolParallelLimit(stored.toolParallelSpawn, 'spawn'),
        // 个性化（身份命名 / 回复风格 / 人设 / 长期指令）：旧配置缺该字段即默认态，升级零迁移
        persona: normalizePersona(stored.persona),
        // 生图/视频生成条目（generate_image / generate_video 工具的服务商配置）：同上零迁移
        // 智能体（群聊成员，方案 docs/finished-plans/ai-group-chat.md §6.1）：零迁移
        agents: normalizeAgents(stored.agents, () => aiNowId('agent-')),
        // 账号分组注册表（方案 docs/unfinished-plans/ai-api-key-rotation.md）：零迁移
        profileGroups: normalizeProfileGroups(stored.profileGroups),
        // 子代理运行态快照（S6）：重启后据此重建「可续」记录。坏数据整条丢弃。
        agentRuns: normalizeAgentRuns(stored.agentRuns),
    };
    if (Array.isArray(stored.prompts)) {
        stored.prompts.forEach((raw: unknown, index) => {
            if (!isConfigObject(raw)) return;
            const id = aiTextOf(raw.id);
            const content = aiTextOf(raw.content);
            if (!id || !content.trim()) return;
            out.prompts.push({
                id,
                name: aiTextOf(raw.name) || ('模板 ' + (index + 1)),
                content,
                builtin: !!raw.builtin,
            });
        });
    }
    for (const builtin of AI_BUILTIN_PROMPTS) {
        const existing = out.prompts.find((prompt) => prompt.id === builtin.id);
        if (existing) {
            existing.builtin = true;
            if (!existing.name) existing.name = builtin.name;
            // 只升级未被用户改过的旧默认模板；用户自定义内容保持原样
            if (builtin.id === 'builtin-default' &&
                AI_LEGACY_DEFAULT_PROMPTS.some((legacy) => aiNormalizedPromptText(existing.content) === aiNormalizedPromptText(legacy))) {
                existing.content = builtin.content;
            }
        } else {
            out.prompts.push({...builtin});
        }
    }
    if (!out.prompts.some((prompt) => prompt.id === out.activePromptId)) {
        out.activePromptId = out.prompts[0] ? out.prompts[0].id : '';
    }
    // preferences 归一唯一实现已下沉 core/ai-settings/shared.ts：这里只把结果挂回配置。
    out.preferences = normalizePreferenceList(stored.preferences);
    if (Array.isArray(stored.profiles)) {
        const seen = new Set();
        stored.profiles.forEach((raw: unknown, index) => {
            const profile = normalizeProfile(raw, index);
            if (!profile) return;
            let id = profile.id;
            let suffix = 2;
            while (seen.has(id)) id = profile.id + '-' + suffix++;
            profile.id = id;
            seen.add(id);
            out.profiles.push(profile);
        });
    }
    // 孤儿成员回收：groupId 指向的组已不存在（被解散 / 导入半程）时清掉标记，
    // 成员退回普通账号（§3.1 兼容口径）。组没有成员是合法中间态（刚建组还没加人），不删组。
    {
        const groupIds = new Set(out.profileGroups.map((g) => g.id));
        for (const profile of out.profiles) {
            if (profile.groupId && !groupIds.has(profile.groupId)) profile.groupId = '';
        }
    }
    // 浏览器 dev mock 下给一个可点开即用的演示配置；真实应用首次运行保持空态。
    if (isMock && !mockEmpty && !out.profiles.length) {
        const demoProfile = normalizeProfile({
            id: 'mock-demo',
            name: '演示配置',
            provider: 'openai',
            baseURL: 'https://api.deepseek.com/v1',
            apiKey: '',
            model: 'deepseek-flash',
            temperature: 0.7,
            maxTokens: 4096,
            contextWindow: 1048576,
        }, 0);
        if (demoProfile) out.profiles.push(demoProfile);
    }
    // 插件注册的 AI provider 以虚拟账号进入模型选择器；只存在于内存，
    // saveAIConfig 会剔除它们，用户 ai-config.json 不会被写入插件数据。
    {
        const seenPluginIds = new Set(out.profiles.map((p) => p.id));
        for (const account of pluginAIAccounts()) {
            if (seenPluginIds.has(account.id)) continue;
            out.profiles.push(account);
            seenPluginIds.add(account.id);
        }
    }
    if (!out.profiles.some((p) => p.id === out.activeProfileId)) {
        out.activeProfileId = out.profiles.length ? out.profiles[0].id : '';
    }
    // 激活模型条目必须落在激活账号下；旧 id 失效时依次回该账号记住的条目、首条目。
    // 用 resolveModelId 而非 modelEntryOf——后者找不到就返回首条，会让校验恒真、永远不回落。
    const activeAccount = out.profiles.find((p) => p.id === out.activeProfileId);
    if (activeAccount) {
        out.activeModelId = resolveModelId(activeAccount, out.activeModelId, activeAccount.lastModelId);
    } else {
        out.activeModelId = '';
    }
    // 账号分组：组内当前成员校正（失效 / 缺失 → 第一个成员，空组 → ''）；外部选中的组
    // （activeGroupId）与实际生效账号对齐（组不存在 / 空组 → 清外部选中）。归一化与导入共用。
    for (const group of out.profileGroups) {
        const members = out.profiles.filter((profile) => profile.groupId === group.id);
        const wanted = aiTextOf(group.currentMemberId);
        group.currentMemberId = members.some((profile) => profile.id === wanted)
            ? wanted
            : (members[0] ? members[0].id : '');
    }
    // 模型归分组：分组清单为空时把第一个成员的清单提升为分组清单（旧配置迁移），
    // 然后逐条归一（与成员条目同口径），组内成员的 models[] 一律清空（分组为唯一真源）。
    for (const group of out.profileGroups) {
        const members = out.profiles.filter((profile) => profile.groupId === group.id);
        if (!Array.isArray(group.models) || !group.models.length) {
            const source = members.find((profile) => Array.isArray(profile.models) && profile.models.length);
            group.models = source ? source.models : [];
            if (!group.lastModelId && source) group.lastModelId = aiTextOf(source.lastModelId);
        }
        const seenEntry = new Set<string>();
        group.models = group.models
            .map((raw) => normalizeModelEntry(raw, () => aiNowId('model-')))
            .filter((entry) => {
                if (seenEntry.has(entry.id)) return false;
                seenEntry.add(entry.id);
                return true;
            });
        if (!findModelEntry({models: group.models}, group.lastModelId)) {
            group.lastModelId = group.models[0] ? group.models[0].id : '';
        }
        for (const member of members) {
            member.models = [];
            member.lastModelId = '';
        }
    }
    alignActiveGroupSelection(out);
    // 分类器指定的模型已不存在（被删除 / 导入半程）时回退为跟随当前模型；
    // 旧格式（纯账号 id）在这里升级为 '账号id|模型id'
    out.autoClassifierModel = resolveModelRef(out.autoClassifierModel, out.profiles, out.profileGroups);
    // 子代理指定的模型同理：被删除 / 导入半程时回退为跟随派出方，旧格式升级为双 id
    out.subAgentModel = resolveModelRef(out.subAgentModel, out.profiles, out.profileGroups);
    // 辅助任务模型：失效（账号或条目被删）时清空为空串 = 回退到默认（会话自己的模型）
    out.helperModel = resolveModelRef(out.helperModel, out.profiles, out.profileGroups);
    for (const kind of AUX_TASK_KINDS) {
        out.helperTaskModels[kind] = resolveModelRef(out.helperTaskModels[kind], out.profiles, out.profileGroups);
    }
    // 自选候选白名单：逐条校验，失效的（账号或条目已删）直接剔掉
    out.subAgentModelChoices = subAgentModelChoicesFrom(out.subAgentModelChoices, out.profiles, out.profileGroups)
        .map((choice) => choice.ref);
    return out;
}
