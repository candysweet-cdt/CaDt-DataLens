// external-service-bundle.ts：外部能力来源五工具的执行体（B9 自 ai-panel.js 的
// executeToolInner switch 抽出）——web_search / web_fetch / ocr / text_to_speech / transcribe_audio。
//
// 为什么这一族能搬（2026-12 实测）：五个 case 的执行体只读宿主 12 个符号（后端绑定、能力模式判定、
// 两条审批口、路径授权、会话根、MCP 转发、路径基名），其余格式函数都是纯 import。
//
// 两处必须照抄的语义：
//   ① **配置预载前移**：这五个工具原先挂在 switch 上，而 switch 之前有一段
//      `loadExternalToolsConfig()` 预载；收编进注册表后，查表**发生在预载之前**
//      （插桩顺序：计划模式闸 → 旁路 → deny-only → 查表 → 预载 → switch，不许动）。
//      所以每个 handler 首行自己 `await deps.loadConfig()`——缓存命中只是微任务，
//      与原先「预载一次、switch 内直接用」等价。少这一行的后果是模式判定读默认值：
//      off 的能力被当成内置通道跑，用户的关闭开关静默失效。
//   ② **mode 三分支逐字保留**：mcp（本地 MCP 转发，返回来源行）、provider（外部服务商，
//      web_search / web_fetch 失败回退内置并在结果里注明）、内置（Bing / WebFetch）。
//      回退与「失败已回退」的文案是用户唯一能看到的证据，不许合并成一条。
//
// 审批两条口不可互换：ocr / transcribe_audio 走 approveExternalProviderUpload（按页 /
// 按时长计费的批量上传），text_to_speech 走 approveExternalWrite（产生新文件）。

import {aiTextOf} from '../../core/ai-constants.ts';
import {toolErrorText} from '../../chat/ai-tool-failure-guard.ts';
import {
    defaultSearchCount,
    formatAsrOutput,
    formatMcpSourceLine,
    formatOcrOutput,
    formatTtsOutput,
    TTS_MAX_CHARS,
} from '../ai-external-tools.ts';
import {formatWebFetchOutput, formatWebSearchOutput} from '../../panel/pure-format.ts';
import {webToolLimit} from '../../panel/pure-misc.ts';
import {arrayBufferToBase64, isDirectAsrPath, transcodeAudioToWav16k} from '../ai-audio-transcode.ts';

export type ExternalServiceBundleDeps = {
    /** 后端绑定（WebSearch / ExternalSearch / ExternalOCR / ExternalTTS / ExternalASR…）。 */
    backend: any;
    /** 外部能力来源配置的预载（字段是 let，getter 读活值；预载缓存命中只是微任务）。 */
    loadConfig: () => Promise<any>;
    /** 当前配置（活引用：用户改绑定要立刻生效，不许在构造期拍快照）。 */
    config: () => any;
    /** 能力模式判定：off / mcp / provider / builtin（含「MCP server 是否真装了工具」）。 */
    modeOf: (capability: string) => string;
    /** 服务商主机名（审批卡上告诉用户文件发往哪里；按能力绑定的那一家取）。 */
    providerHost: (capability?: string) => string;
    /** 路径末段（审批卡与 ASR 的文件名）。 */
    fileNameOf: (path: any) => string;
    /** 目标域名规则闸（项目规则 deny 对所有来源都生效，返回非空即本次不抓）。 */
    gateWebTarget: (...args: any[]) => any;
    /** 工作区外读路径授权（ocr / transcribe_audio 的入参文件）。 */
    resolveReadPathWithApproval: (...args: any[]) => any;
    /** 会话作用域根（语音产物落到发起调用的会话，不是当前显示的会话）。 */
    sessionScopeRoot: (session: any) => string;
    /** 本地 MCP 转发（返回 {ok, text/message}）。 */
    invokeExternalMcp: (...args: any[]) => any;
    /** 上传文件到服务商的审批（按页 / 按时长计费）。 */
    approveProviderUpload: (...args: any[]) => any;
    /** 「会写出新文件」的外部调用审批。 */
    approveExternalWrite: (...args: any[]) => any;
};

/**
 * deps：后端绑定 + 配置活引用 + 两条审批口 + 路径授权。模块内零写宿主闭包状态。
 */
export function createExternalServiceToolHandlers(deps: ExternalServiceBundleDeps) {
    const {backend} = deps;

    return {
        web_search: async (input: any, ctx: any) => {
            await deps.loadConfig();
            const query = aiTextOf(input.query).trim();
            if (!query) throw new Error('搜索词为空');
            const mode = deps.modeOf('search');
            if (mode === 'off') throw new Error('网页搜索已被用户关闭（应用页面 → 外部工具）');
            const maxResults = webToolLimit(input.maxResults, 1, 10, defaultSearchCount(deps.config()));
            if (mode === 'mcp') {
                const routed = await deps.invokeExternalMcp('search', {query, count: maxResults}, ctx);
                if (!routed.ok) return routed.message;
                return formatMcpSourceLine(deps.config().mcpBindings.search) + '\n\n' + routed.text;
            }
            let fallbackNote = '';
            if (mode === 'provider') {
                try {
                    if (!backend.ExternalSearch) throw new Error('外部搜索通道不可用（请重新构建或更新应用）');
                    const result = await backend.ExternalSearch(query, maxResults);
                    return formatWebSearchOutput(query, result);
                } catch (e: any) {
                    fallbackNote = '外部搜索失败（' + ((e && e.message) || e) + '），已回退内置 Bing';
                }
            }
            if (!backend.WebSearch) throw new Error('联网搜索通道不可用（请重新构建或更新应用）');
            const result = await backend.WebSearch(query, maxResults);
            const output = formatWebSearchOutput(query, result);
            return fallbackNote ? output + '\n（' + fallbackNote + '）' : output;
        },

        web_fetch: async (input: any, ctx: any) => {
            await deps.loadConfig();
            const target = aiTextOf(input.url).trim();
            if (!/^https?:\/\//i.test(target)) throw new Error('URL 无效（需以 http:// 或 https:// 开头）');
            // 目标域名规则对所有来源都生效（项目规则 deny 仍应拦住）；返回非空即本次不抓
            const blocked = await deps.gateWebTarget(target, ctx, 'web_fetch');
            if (blocked) return blocked;
            const mode = deps.modeOf('fetch');
            const maxChars = webToolLimit(input.maxChars, 1000, 60000, 12000);
            if (mode === 'mcp') {
                try {
                    const routed = await deps.invokeExternalMcp('fetch', {url: target}, ctx);
                    if (!routed.ok) return routed.message;
                    return formatMcpSourceLine(deps.config().mcpBindings.fetch) + '\n\n' + routed.text;
                } catch (e: any) {
                    // 本地 MCP 抓取失败：回退内置并注明
                    if (!backend.WebFetch) throw new Error('本地 MCP 抓取失败（' + ((e && e.message) || e) + '），且内置通道不可用');
                    const result = await backend.WebFetch(target, maxChars);
                    return formatWebFetchOutput(result) + '\n（本地 MCP 抓取失败：' + ((e && e.message) || e) + '；已回退内置抓取）';
                }
            }
            let fallbackNote = '';
            if (mode === 'provider') {
                try {
                    if (!backend.ExternalFetch) throw new Error('外部抓取通道不可用（请重新构建或更新应用）');
                    const result = await backend.ExternalFetch(target, maxChars);
                    return formatWebFetchOutput(result);
                } catch (e: any) {
                    fallbackNote = '外部抓取失败（' + ((e && e.message) || e) + '），已回退内置抓取';
                }
            }
            if (!backend.WebFetch) throw new Error('网页抓取通道不可用（请重新构建或更新应用）');
            const result = await backend.WebFetch(target, maxChars);
            const output = formatWebFetchOutput(result);
            return fallbackNote ? output + '\n（' + fallbackNote + '）' : output;
        },

        ocr: async (input: any, ctx: any) => {
            await deps.loadConfig();
            const resolved = await deps.resolveReadPathWithApproval(ctx, 'ocr', input.path);
            if (!resolved.ok) return toolErrorText('DENY', resolved.message);
            const path = resolved.path;
            const mode = deps.modeOf('ocr');
            if (mode === 'off') throw new Error('OCR 未启用（应用页面 → 外部工具）');
            const purpose = input.purpose === 'rich_layout_recognition' ? 'rich_layout_recognition' : 'text_recognition';
            if (mode === 'mcp') {
                const routed = await deps.invokeExternalMcp('ocr', {path, purpose}, ctx);
                if (!routed.ok) return routed.message;
                return formatMcpSourceLine(deps.config().mcpBindings.ocr) + '\n\n' + routed.text;
            }
            const denied = await deps.approveProviderUpload('ocr', ctx,
                'ocr · ' + deps.fileNameOf(path) + ' → ' + deps.providerHost('ocr') + '（按页计费）');
            if (denied) return denied;
            if (!backend.ExternalOCR) throw new Error('外部 OCR 通道不可用（请重新构建或更新应用）');
            const result = await backend.ExternalOCR(path, purpose);
            return formatOcrOutput(result);
        },

        text_to_speech: async (input: any, ctx: any) => {
            await deps.loadConfig();
            const text = aiTextOf(input.text).trim();
            if (!text) throw new Error('朗读文本为空');
            if ([...text].length > TTS_MAX_CHARS) throw new Error('文本超过 ' + TTS_MAX_CHARS + ' 字符，请分段后再试');
            const mode = deps.modeOf('tts');
            if (mode === 'off') throw new Error('语音合成未启用（应用页面 → 外部工具）');
            const voice = input.voice === 'tide' ? 'tide' : 'stella';
            if (mode === 'mcp') {
                const routed = await deps.invokeExternalMcp('tts', {text, voice}, ctx);
                if (!routed.ok) return routed.message;
                return formatMcpSourceLine(deps.config().mcpBindings.tts) + '\n\n' + routed.text;
            }
            const denied = await deps.approveExternalWrite('text_to_speech', ctx,
                'text_to_speech · voice=' + voice + ' → ' + deps.providerHost('tts') + '：' + text.slice(0, 80) + (text.length > 80 ? '…' : ''));
            if (denied) return denied;
            const workspace = deps.sessionScopeRoot(ctx && ctx.session);
            if (!workspace) throw new Error('当前没有工作区，无法保存语音产物');
            if (!backend.ExternalTTS) throw new Error('外部语音合成通道不可用（请重新构建或更新应用）');
            const result = await backend.ExternalTTS(workspace, text, voice);
            if (ctx && ctx.toolMessage && result && result.path) ctx.toolMessage.targetPath = result.path;
            return formatTtsOutput(result);
        },

        transcribe_audio: async (input: any, ctx: any) => {
            await deps.loadConfig();
            const resolved = await deps.resolveReadPathWithApproval(ctx, 'transcribe_audio', input.path);
            if (!resolved.ok) return toolErrorText('DENY', resolved.message);
            const path = resolved.path;
            const mode = deps.modeOf('asr');
            if (mode === 'off') throw new Error('语音识别未启用（应用页面 → 外部工具）');
            const name = deps.fileNameOf(path);
            if (mode === 'mcp') {
                const routed = await deps.invokeExternalMcp('asr', {path}, ctx);
                if (!routed.ok) return routed.message;
                return formatMcpSourceLine(deps.config().mcpBindings.asr) + '\n\n' + routed.text;
            }
            const denied = await deps.approveProviderUpload('transcribe_audio', ctx,
                'transcribe_audio · ' + name + ' → ' + deps.providerHost('asr') + '（按音频时长计费）');
            if (denied) return denied;
            if (!backend.ExternalASR) throw new Error('外部语音识别通道不可用（请重新构建或更新应用）');
            let wavBase64 = '';
            if (!isDirectAsrPath(path)) {
                if (!backend.ReadAudioDataURL) throw new Error('当前版本不支持音频转码（请重新构建或更新应用）');
                const dataURL = await backend.ReadAudioDataURL(path);
                const wav = await transcodeAudioToWav16k(dataURL);
                wavBase64 = arrayBufferToBase64(wav);
            }
            const result = await backend.ExternalASR(name, path, wavBase64);
            return formatAsrOutput(result);
        },
    };
}
