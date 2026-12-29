// external-service-bundle.ts：外部能力五工具的执行体（web_search / web_fetch / ocr /
// text_to_speech / transcribe_audio）。
//
// v3 执行模型：能力槽 = 有序后端列表。
//   ① 链级审批：含 MCP 后端时先弹一次卡，卡上列出整条候选链；切换不重新审批。
//   ② model 参数点名后端；不传用第一个可用后端。
//   ③ autoFallback 开（且列表 ≥2）时失败沿列表往后切，每个后端最多一次；结果注明已切换。
//   ④ 内置后端（bing / fetcher）由本模块直接执行；MCP 后端经 invokeBackend。
//
// 两处必须保留的语义：
//   - 配置预载前移：查表发生在主文件预载之前，每个 handler 首行自己 loadConfig。
//   - 审批一次覆盖整条链：否则用户批的是 A、数据进了 B，知情权落空。
import {aiTextOf} from '../../core/ai-constants.ts';
import {toolErrorText} from '../../chat/ai-tool-failure-guard.ts';
import {defaultSearchCount, externalErrorSwitchable, externalSlotTimeoutMs, TTS_MAX_CHARS} from '../ai-external-tools.ts';
import {formatWebFetchOutput, formatWebSearchOutput} from '../../panel/pure-format.ts';
import {webToolLimit} from '../../panel/pure-misc.ts';

export type ExternalServiceBundleDeps = {
    /** 后端绑定（WebSearch / WebFetch…）。 */
    backend: any;
    /** 外部能力来源配置的预载（缓存命中只是微任务）。 */
    loadConfig: () => Promise<any>;
    /** 当前配置（活引用）。 */
    config: () => any;
    /** 某槽可用的后端列表与 autoFallback（执行侧按快照过滤）。 */
    capabilityChain: (capability: string) => {backends: any[]; autoFallback: boolean};
    /** 链级审批：返回空串 = 已放行；非空 = 回给模型的拒绝/取消文案。 */
    approveCapabilityChain: (capability: string, backends: any[], ctx: any) => Promise<string>;
    /** 调一个 MCP 后端（已做过链级审批）。 */
    invokeBackend: (backend: any, input: any, ctx: any) => Promise<{ok?: boolean; text?: string; message?: string; denied?: boolean}>;
    /** 路径末段（ASR 的文件名）。 */
    fileNameOf: (path: any) => string;
    /** 目标域名规则闸。 */
    gateWebTarget: (...args: any[]) => any;
    /** 工作区外读路径授权（ocr / transcribe_audio 的入参文件）。 */
    resolveReadPathWithApproval: (...args: any[]) => any;
    /** 会话作用域根（MCP 后端的 workspace 宿主注入）。 */
    sessionScopeRoot: (session: any) => string;
};

// 桥的 tools/call 返回 JSON 文本（{ok,text,files,jobId}）；直接暴露给模型时取可读部分。
function externalToolText(raw: any) {
    const text = String(raw == null ? '' : raw);
    try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object') {
            let out = String(parsed.text || '');
            if (Array.isArray(parsed.files) && parsed.files.length) {
                const lines = parsed.files
                    .map((file: any) => '- ' + String(file.path || '') + '（' + String(file.mime || '') + '，' + Number(file.bytes || 0) + ' 字节）')
                    .join('\n');
                out += (out ? '\n' : '') + lines;
            }
            if (parsed.jobId) out += (out ? '\n' : '') + '任务 id：' + parsed.jobId;
            return out || text;
        }
    } catch (e) {
        // 非 JSON：原样返回（普通 MCP 工具的能力后端）
    }
    return text;
}

function backendLabel(backend: any) {
    return backend && backend.builtin ? '内置 ' + backend.builtin : String(backend && backend.source || '') + '/' + String(backend && backend.tool || '');
}

// 报错清单里的一项：后端名 + 与名字不同的内置实现名（那个实现名也能点名）。
function backendChoiceLabel(backend: any) {
    const name = String(backend && backend.name || '');
    const builtin = String(backend && backend.builtin || '');
    return builtin && builtin.toLowerCase() !== name.toLowerCase() ? name + '（内置 ' + builtin + '）' : name;
}

/**
 * deps：后端绑定 + 能力链 + 两条审批口。模块内零写宿主闭包状态。
 */
export function createExternalServiceToolHandlers(deps: ExternalServiceBundleDeps) {
    const {backend} = deps;

    // 统一执行链：选起点 → 链级审批 → 依次尝试（autoFallback）→ 归一结果。
    // 超时按能力取（槽 timeoutMs，缺省用该能力默认值），对本链每个候选后端生效：
    // 一个后端超时（硬取消，Go 侧 ctx 到期断连接）后按 autoFallback 继续下一个。
    async function runCapability(capability: string, input: any, ctx: any,
        runBuiltin: (backend: any, input: any, timeoutMs: number) => Promise<string>) {
        // 配置预载由各 handler 首行完成（查表发生在主文件预载之前），这里不重复预载。
        const chain = deps.capabilityChain(capability);
        const backends: any[] = chain.backends || [];
        if (!backends.length) {
            throw new Error('该能力未配置可用后端（应用页面 → 外部工具）');
        }
        const model = aiTextOf(input.model).trim();
        let start = 0;
        if (model) {
            // 点名按后端名精确匹配；内置后端再认一次实现名（bing / fetcher…）——
            // 界面上显示的是「内置：bing」而后端名可能是自动生成的 backend-2，模型照着前者点名不该扑空。
            const lower = model.toLowerCase();
            const index = backends.findIndex((item: any) => item.name === model
                || (item.builtin && String(item.builtin).toLowerCase() === lower));
            if (index < 0) {
                throw new Error('未找到后端「' + model + '」；可用：' + backends.map((item: any) => backendChoiceLabel(item)).join('、'));
            }
            start = index;
        }
        // 单选模式只尝试点中的那一个；回退模式从起点往后整条链都是候选。
        const candidates = chain.autoFallback ? backends.slice(start) : backends.slice(start, start + 1);
        const approval = await deps.approveCapabilityChain(capability, candidates, ctx);
        if (approval) return approval;
        const failures: string[] = [];
        const notes: string[] = [];
        const workspace = deps.sessionScopeRoot(ctx && ctx.session);
        const timeoutMs = externalSlotTimeoutMs(deps.config(), capability);
        for (let i = 0; i < candidates.length; i++) {
            const current = candidates[i];
            try {
                let text: string;
                if (current.builtin) {
                    text = await runBuiltin(current, input, timeoutMs);
                } else {
                    const routed = await deps.invokeBackend(current, {
                        ...input,
                        model: undefined,
                        // 能力级超时随入参下发：执行侧据它给 MCP 调用建 ctx，
                        // composeBackendArgs 会把它删掉，不会发给远端工具。
                        timeoutMs,
                        workspace,
                    }, ctx);
                    if (!routed || routed.ok === false) {
                        // 用户取消 / 审批拒绝不切换（重试也没用）
                        if (routed && routed.denied) return routed.message || '调用被拒绝';
                        throw new Error((routed && routed.message) || '调用失败');
                    }
                    text = externalToolText(routed.text);
                }
                return notes.join('') + text;
            } catch (e: any) {
                const message = String((e && e.message) || e);
                failures.push(backendLabel(current) + '：' + message);
                if (!chain.autoFallback || i === candidates.length - 1 || !externalErrorSwitchable(message)) {
                    const detail = failures.length > 1 ? '所有后端均失败：\n- ' + failures.join('\n- ') : failures[0];
                    throw new Error(detail);
                }
                notes.push('第 ' + (i + 1) + ' 个后端「' + backendLabel(current) + '」失败（' + message + '），已改用下一个\n\n');
            }
        }
        throw new Error('所有后端均失败：\n- ' + failures.join('\n- '));
    }

    return {
        web_search: async (input: any, ctx: any) => {
            await deps.loadConfig();
            const query = aiTextOf(input.query).trim();
            if (!query) throw new Error('搜索词为空');
            const maxResults = webToolLimit(input.maxResults, 1, 10, defaultSearchCount(deps.config()));
            return runCapability('search', {query, maxResults, model: input.model}, ctx, async (current: any, _input: any, timeoutMs: number) => {
                if (current.builtin !== 'bing' || !backend.WebSearch) {
                    throw new Error('内置搜索实现不可用（请重新构建或更新应用）');
                }
                // 第 4 参数 = 该后端的「走系统代理」设置（「服务高级 · bing」，缺省关 = 直连优先）。
                const result = await backend.WebSearch(query, maxResults, timeoutMs, current.systemProxy === true);
                return formatWebSearchOutput(query, result, current);
            });
        },

        web_fetch: async (input: any, ctx: any) => {
            await deps.loadConfig();
            const target = aiTextOf(input.url).trim();
            if (!/^https?:\/\//i.test(target)) throw new Error('URL 无效（需以 http:// 或 https:// 开头）');
            const blocked = await deps.gateWebTarget(target, ctx, 'web_fetch');
            if (blocked) return blocked;
            const maxChars = webToolLimit(input.maxChars, 1000, 60000, 12000);
            return runCapability('fetch', {url: target, maxChars, model: input.model}, ctx, async (current: any, _input: any, timeoutMs: number) => {
                if (current.builtin !== 'fetcher' || !backend.WebFetch) {
                    throw new Error('内置抓取实现不可用（请重新构建或更新应用）');
                }
                const result = await backend.WebFetch(target, maxChars, timeoutMs);
                return formatWebFetchOutput(result);
            });
        },

        ocr: async (input: any, ctx: any) => {
            await deps.loadConfig();
            const resolved = await deps.resolveReadPathWithApproval(ctx, 'ocr', input.path);
            if (!resolved.ok) return toolErrorText('DENY', resolved.message);
            const path = resolved.path;
            const purpose = input.purpose === 'rich_layout_recognition' ? 'rich_layout_recognition' : 'text_recognition';
            return runCapability('ocr', {path, purpose, model: input.model}, ctx, async () => {
                throw new Error('OCR 没有内置实现，请绑定工具来源或 HTTP 工具桥后端');
            });
        },

        translate_text: async (input: any, ctx: any) => {
            await deps.loadConfig();
            const text = aiTextOf(input.text).trim();
            if (!text) throw new Error('待翻译文本为空');
            const targetLang = aiTextOf(input.targetLang).trim();
            if (!targetLang) throw new Error('缺少目标语言（如 zh-CN / en）');
            const sourceLang = aiTextOf(input.sourceLang).trim();
            return runCapability('translate', {text, targetLang, sourceLang, model: input.model}, ctx, async (current: any) => {
                if (!String(current.builtin || '').startsWith('webmt-') || !backend.WebMTTranslate) {
                    throw new Error('内置翻译实现不可用（请重新构建或更新应用）');
                }
                const result = await backend.WebMTTranslate(text, targetLang, sourceLang, current.builtin);
                return String((result && result.text) || '');
            });
        },

        text_to_speech: async (input: any, ctx: any) => {
            await deps.loadConfig();
            const text = aiTextOf(input.text).trim();
            if (!text) throw new Error('朗读文本为空');
            if ([...text].length > TTS_MAX_CHARS) throw new Error('文本超过 ' + TTS_MAX_CHARS + ' 字符，请分段后再试');
            if (!deps.sessionScopeRoot(ctx && ctx.session)) throw new Error('当前没有工作区，无法保存语音产物');
            const voice = input.voice === 'tide' ? 'tide' : 'stella';
            return runCapability('tts', {text, voice, model: input.model}, ctx, async () => {
                throw new Error('语音合成没有内置实现，请绑定工具来源或 HTTP 工具桥后端');
            });
        },

        transcribe_audio: async (input: any, ctx: any) => {
            await deps.loadConfig();
            const resolved = await deps.resolveReadPathWithApproval(ctx, 'transcribe_audio', input.path);
            if (!resolved.ok) return toolErrorText('DENY', resolved.message);
            const path = resolved.path;
            return runCapability('asr', {path, model: input.model}, ctx, async () => {
                throw new Error('语音识别没有内置实现，请绑定工具来源或 HTTP 工具桥后端');
            });
        },
    };
}
