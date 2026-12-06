// ai/config/ai-config-normalize.ts：AI 配置的归一化（纯函数，无闭包状态）。
//
// 从 ai-panel.js 搬出（2026-12 拆分）：normalizeAIConfig 209 行 + normalizeProfile 27 行
// + normalizeActiveSessionMap 13 行，原本挤在 2 万行的工厂闭包里，无法单独测试也无人敢改。
//
// 这里的每个函数都是「输入任意脏数据 → 输出结构完整的配置」，不读全局、不写状态。
// 唯一的宿主耦合 isMock / mockEmpty（浏览器 dev mock 的演示配置）改成显式参数传入。
import {aiTextOf, aiClamp, aiClampInt, aiNormalizedPromptText, aiNowId,
    AI_BUILTIN_PROMPTS, AI_LEGACY_DEFAULT_PROMPTS, AI_PREF_TEXT_LIMIT, AI_PREF_LIMIT} from '../core/ai-constants.ts';
import {subAgentModelChoicesFrom, resolveModelId, resolveModelRef, normalizeUsageConfig,
    migrateAccountModels, findModelEntry,
    IDLE_TIMEOUT_MIN_SEC, IDLE_TIMEOUT_MAX_SEC, IDLE_TIMEOUT_DEFAULT_SEC} from '../core/ai-config-model.ts';
import {normalizePersona} from '../core/ai-persona.ts';
import {normalizeReadRoots} from '../security/ai-read-roots.ts';
import {resolveStoredDefaultScope, normalizeLocalClassifierStrictness} from '../security/ai-permissions.ts';
import {resolveToolFailureMax} from '../chat/ai-tool-failure-guard.ts';
import {normalizeGenModels} from '../gen/ai-gen-model.ts';
import {normalizeAgents} from '../agent/ai-agent-model.ts';
import {normalizeAgentRuns} from '../agent/ai-agent-resume.ts';
import {pluginAIAccounts} from '../../plugin/registries/plugin-ai-providers.ts';

export function normalizeProfile(raw: any, index: number): any {
    if (!raw || typeof raw !== 'object') return null;
    const account = {
        id: aiTextOf(raw.id) || aiNowId('profile-'),
        name: aiTextOf(raw.name) || ('配置 ' + (index + 1)),
        provider: ['anthropic', 'responses'].includes(raw.provider) ? raw.provider : 'openai',
        baseURL: aiTextOf(raw.baseURL),
        apiKey: aiTextOf(raw.apiKey),
        temperature: aiClamp(Number(raw.temperature) || 0, 0, 2),
        proxy: aiTextOf(raw.proxy),
        extraHeaders: raw.extraHeaders && typeof raw.extraHeaders === 'object' ? raw.extraHeaders : {},
        models: Array.isArray(raw.models) ? raw.models : [],
        lastModelId: aiTextOf(raw.lastModelId),
        // 额度查询配置：缺字段 = 关闭态，零迁移（normalizeUsageConfig 兜非法值）
        usage: normalizeUsageConfig(raw.usage),
        // 旧字段先原样带入，migrateAccountModels 会迁移成 models[] 并回写镜像
        model: aiTextOf(raw.model),
        maxTokens: aiClampInt(raw.maxTokens, 1, 393216, 4096),
        thinking: raw.thinking === true,
        thinkingBudget: aiClampInt(raw.thinkingBudget, 1024, 393215, 8000),
        reasoningEffort: ['low', 'medium', 'high'].includes(raw.reasoningEffort) ? raw.reasoningEffort : '',
        contextWindow: aiClampInt(raw.contextWindow, 2048, 1048576, 128000),
    };
    migrateAccountModels(account, account.lastModelId, () => aiNowId('model-'));
    if (!findModelEntry(account, account.lastModelId)) account.lastModelId = account.models[0].id;
    return account;
}

// activeSessionByWorkspace 归一：只留「非空 key → 非空字符串 id」，其它丢弃。
// 放在 ai-config 归一里而不是 scope 模块，是因为它属于配置结构本身（写入见 rememberActiveSession）。
function normalizeActiveSessionMap(raw: any) {
    const out: any = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const key of Object.keys(raw)) {
        const id = aiTextOf(raw[key]);
        const name = aiTextOf(key);
        if (!name || !id) continue;
        out[name] = id;
    }
    return out;
}

export function normalizeAIConfig(rawStored: any, env?: {isMock?: boolean; mockEmpty?: boolean}): any {
    const isMock = !!(env && env.isMock);
    const mockEmpty = !!(env && env.mockEmpty);
    const stored = rawStored && typeof rawStored === 'object' ? rawStored : {};
    // 旧版本没有 explicit 标记，缺省统一写成了 read。Docs/设置页的默认是「每次询问」，
    // 因此没有标记的旧 read 按隐式默认迁移到 edit；用户改过设置后一律带 explicit=true。
    const defaultScopeExplicit = stored.defaultScopeExplicit === true;
    const out: any = {
        profiles: [],
        activeProfileId: '',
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
        // 新会话默认桌面控制（设置 → AI → 权限 → 新会话下方）：默认关。开启前用户要过
        // 二次确认；桌面服务器未安装时该设置项在设置页呈禁用态（installedCount()===0）。
        defaultDesktopControl: stored.defaultDesktopControl === true,
        approvedPaths: Array.isArray(stored.approvedPaths) ? stored.approvedPaths : [],
        // 全局「总是允许」的工作区外读根（读审批卡「总是」档；判定见 ai-read-roots.js）
        approvedReadRoots: normalizeReadRoots(stored.approvedReadRoots),
        disabledSkills: Array.isArray(stored.disabledSkills) ? stored.disabledSkills : [],
        // hiddenSkills：仅「不在 AI 索引」的技能名单（仍可被输入框附加与 skill_use 加载）；与 disabledSkills 同按名小写匹配
        hiddenSkills: Array.isArray(stored.hiddenSkills) ? stored.hiddenSkills : [],
        // 技能索引的用户技能上限（内置技能不受限）：1–100，默认 100；溢出走 skill_list 查询
        skillIndexMaxUser: aiClampInt(stored.skillIndexMaxUser, 1, 100, 100),
        prompts: [],
        preferences: [],
        activePromptId: aiTextOf(stored.activePromptId),
        autoCompactThreshold: aiClamp(Number(stored.autoCompactThreshold) || 0.8, 0.5, 0.95),
        autoCompact: stored.autoCompact !== false,
        autoTitle: stored.autoTitle !== false,
        // 预测下一句（主动推荐）：默认开启；关闭时协调器立即取消在途预测并清预览
        suggestNext: stored.suggestNext !== false,
        // 辅助任务模型（设置 → AI → 辅助任务模型）：'账号id|模型id'；空串 = 跟随当前会话模型。
        // 用于自动标题、上下文摘要等后台小任务；失效引用在归一化末尾按账号表回收为空（回退默认）
        helperModel: aiTextOf(stored.helperModel),
        outputLanguage: ['zh', 'en', 'auto'].includes(stored.outputLanguage) ? stored.outputLanguage : 'zh',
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
        // 子代理自选模型的候选白名单（最多 3 条，同款引用）：非空才让主代理在 spawn_agent
        // 里点名模型；失效引用在归一化末尾按账号表回收（空数组 = 未启用自选）
        subAgentModelChoices: (Array.isArray(stored.subAgentModelChoices) ? stored.subAgentModelChoices : [])
            .map((ref: any) => aiTextOf(ref))
            .filter(Boolean)
            .slice(0, 3),
        autoClassifier: stored.autoClassifier === true,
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
        askTimeoutAction: ['recommended', 'wait', 'abort', 'ai_decide'].includes(stored.askTimeoutAction)
            ? stored.askTimeoutAction
            : 'recommended',
        // 响应空闲超时：连续 N 秒无数据即中断请求，默认 300 秒（30~3600）。
        idleTimeoutSec: aiClampInt(stored.idleTimeoutSec, IDLE_TIMEOUT_MIN_SEC, IDLE_TIMEOUT_MAX_SEC, IDLE_TIMEOUT_DEFAULT_SEC),
        // 个性化（身份命名 / 回复风格 / 人设 / 长期指令）：旧配置缺该字段即默认态，升级零迁移
        persona: normalizePersona(stored.persona),
        // 生图/视频生成条目（generate_image / generate_video 工具的服务商配置）：同上零迁移
        genModels: normalizeGenModels(stored.genModels, () => aiNowId('gen-')),
        // 智能体（群聊成员，方案 docs/finished-plans/ai-group-chat.md §6.1）：零迁移
        agents: normalizeAgents(stored.agents, () => aiNowId('agent-')),
        // 子代理运行态快照（S6）：重启后据此重建「可续」记录。坏数据整条丢弃。
        agentRuns: normalizeAgentRuns(stored.agentRuns),
    };
    if (Array.isArray(stored.prompts)) {
        stored.prompts.forEach((raw: any, index: number) => {
            if (!raw || typeof raw !== 'object') return;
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
    for (const builtin of AI_BUILTIN_PROMPTS as any[]) {
        const existing = out.prompts.find((prompt: any) => prompt.id === builtin.id);
        if (existing) {
            existing.builtin = true;
            if (!existing.name) existing.name = builtin.name;
            // 只升级未被用户改过的旧默认模板；用户自定义内容保持原样
            if (builtin.id === 'builtin-default' &&
                AI_LEGACY_DEFAULT_PROMPTS.some((legacy: any) => aiNormalizedPromptText(existing.content) === aiNormalizedPromptText(legacy))) {
                existing.content = builtin.content;
            }
        } else {
            out.prompts.push({...builtin});
        }
    }
    if (!out.prompts.some((prompt: any) => prompt.id === out.activePromptId)) {
        out.activePromptId = out.prompts[0] ? out.prompts[0].id : '';
    }
    if (Array.isArray(stored.preferences)) {
        const seenPrefIds = new Set();
        for (const raw of stored.preferences as any[]) {
            if (!raw || typeof raw !== 'object') continue;
            const text = aiTextOf(raw.text).trim().slice(0, AI_PREF_TEXT_LIMIT);
            if (!text) continue;
            let id = aiTextOf(raw.id).trim().slice(0, 64) || aiNowId('pref-');
            while (seenPrefIds.has(id)) id = aiNowId('pref-');
            seenPrefIds.add(id);
            out.preferences.push({
                id,
                text,
                source: raw.source === 'ai' ? 'ai' : 'user',
                createdAt: Number(raw.createdAt) || Date.now(),
                updatedAt: Number(raw.updatedAt) || Number(raw.createdAt) || Date.now(),
            });
            if (out.preferences.length >= AI_PREF_LIMIT) break;
        }
    }
    if (Array.isArray(stored.profiles)) {
        const seen = new Set();
        stored.profiles.forEach((raw: any, index: number) => {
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
    // 浏览器 dev mock 下给一个可点开即用的演示配置；真实应用首次运行保持空态。
    if (isMock && !mockEmpty && !out.profiles.length) {
        out.profiles.push(normalizeProfile({
            id: 'mock-demo',
            name: '演示配置',
            provider: 'openai',
            baseURL: 'https://api.deepseek.com/v1',
            apiKey: '',
            model: 'deepseek-flash',
            temperature: 0.7,
            maxTokens: 4096,
            contextWindow: 1048576,
        }, 0));
    }
    // 插件注册的 AI provider 以虚拟账号进入模型选择器；只存在于内存，
    // saveAIConfig 会剔除它们，用户 ai-config.json 不会被写入插件数据。
    {
        const seenPluginIds = new Set(out.profiles.map((p: any) => p.id));
        for (const account of pluginAIAccounts()) {
            if (seenPluginIds.has(account.id)) continue;
            out.profiles.push(account);
            seenPluginIds.add(account.id);
        }
    }
    if (!out.profiles.some((p: any) => p.id === out.activeProfileId)) {
        out.activeProfileId = out.profiles.length ? out.profiles[0].id : '';
    }
    // 激活模型条目必须落在激活账号下；旧 id 失效时依次回该账号记住的条目、首条目。
    // 用 resolveModelId 而非 modelEntryOf——后者找不到就返回首条，会让校验恒真、永远不回落。
    const activeAccount = out.profiles.find((p: any) => p.id === out.activeProfileId);
    if (activeAccount) {
        out.activeModelId = resolveModelId(activeAccount, out.activeModelId, activeAccount.lastModelId);
    } else {
        out.activeModelId = '';
    }
    // 分类器指定的模型已不存在（被删除 / 导入半程）时回退为跟随当前模型；
    // 旧格式（纯账号 id）在这里升级为 '账号id|模型id'
    out.autoClassifierModel = resolveModelRef(out.autoClassifierModel, out.profiles);
    // 子代理指定的模型同理：被删除 / 导入半程时回退为跟随派出方，旧格式升级为双 id
    out.subAgentModel = resolveModelRef(out.subAgentModel, out.profiles);
    // 辅助任务模型：失效（账号或条目被删）时清空为空串 = 回退到默认（会话自己的模型）
    out.helperModel = resolveModelRef(out.helperModel, out.profiles);
    // 自选候选白名单：逐条校验，失效的（账号或条目已删）直接剔掉并压回 ≤3
    out.subAgentModelChoices = subAgentModelChoicesFrom(out.subAgentModelChoices, out.profiles)
        .map((choice: any) => choice.ref)
        .slice(0, 3);
    return out;
}
