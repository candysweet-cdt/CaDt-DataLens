// 录音转写适配器。离线引擎是可选能力，MCP 和服务商直接使用宿主绑定。
import type {Backend} from '../../types/backend';
import {externalBoundProvider} from '../tools/ai-external-tools.ts';
import {encodeWav, hasRecordingSpeech, recordingToWav} from './voice-audio.ts';

export type VoiceBackend = Pick<Backend, 'MCPRecordingTools' | 'MCPTranscribeRecording'
    | 'WebToolsConfigGet' | 'ExternalASRRecording' | 'CopyText'>;
export class VoiceSetupRequired extends Error {}
export type WavTranscriber = (wav: Blob, signal: AbortSignal) => Promise<string>;
export type OfflineVoiceEngine = {
    available: () => boolean;
    start: () => Promise<unknown>;
    status: () => Promise<{state: string; pid: number} | null>;
    logs: () => Promise<string[]>;
};
function errorText(error: unknown) {
    return error instanceof Error ? error.message : String(error);
}

export function localRequest(port: number, path: string, signal: AbortSignal, body?: Blob) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('本机语音端口无效');
    return fetch(`http://127.0.0.1:${port}${path}`, {
        method: body ? 'POST' : 'GET', body, signal,
        redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    });
}

export function readyPort(logs: string[] | null, pid: number) {
    if (!Number.isInteger(pid) || pid < 1) return 0;
    for (const line of (logs || []).slice().reverse()) {
        const match = /^CADT_VOICE_READY (\d+) (\d{1,5})$/.exec(line);
        if (match && Number(match[1]) === pid) {
            const port = Number(match[2]);
            if (port >= 1 && port <= 65535) return port;
        }
    }
    return 0;
}

export async function prepareEngine(offline: OfflineVoiceEngine, signal: AbortSignal) {
    signal.throwIfAborted();
    try {
        await offline.start();
    } catch (error) {
        throw new Error(`无法启动本机语音引擎，请确认已导入 Windows x64 完整包（${errorText(error)}）`);
    }
    const deadline = performance.now() + 15000;
    while (performance.now() < deadline) {
        signal.throwIfAborted();
        const status = await offline.status();
        if (status?.state === 'failed') throw new Error('本机语音引擎启动失败，请重新导入 Windows x64 完整包后重试');
        const port = status?.state === 'running' ? readyPort(await offline.logs(), status.pid) : 0;
        if (port) {
            const response = await localRequest(port, '/health', AbortSignal.any([signal, AbortSignal.timeout(6000)]))
                .catch(error => {
                    signal.throwIfAborted();
                    throw new Error('无法访问本机语音引擎，请检查 WebView2 的本地网络权限', {cause: error});
                });
            if (!response.ok) throw new Error('本机语音引擎未就绪，请重试');
            return port;
        }
        await new Promise(resolve => setTimeout(resolve, 150));
    }
    throw new Error('本机语音引擎加载超时，请重试');
}

export async function transcribeOffline(wav: Blob, port: number, signal: AbortSignal) {
    const response = await localRequest(port, '/inference', AbortSignal.any([signal, AbortSignal.timeout(120000)]), wav);
    if (response.status === 429) throw new Error('本机语音引擎正在处理另一段录音，请稍后重试');
    if (!response.ok) throw new Error(`本机识别服务返回 HTTP ${response.status}`);
    return response.text();
}

async function encodeRecordingForBackend(wav: Blob, signal: AbortSignal) {
    const bytes = new Uint8Array(await wav.arrayBuffer());
    signal.throwIfAborted();
    let binary = '';
    for (let start = 0; start < bytes.length; start += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
    }
    return btoa(binary);
}

export async function prepareMcpRecording(prefs: {mcpTool?: string},
    backend: Pick<VoiceBackend, 'MCPRecordingTools' | 'MCPTranscribeRecording'>): Promise<WavTranscriber> {
    const {mcpTool} = prefs;
    if (!mcpTool) throw new VoiceSetupRequired('请在设置 → AI 助手选择 MCP 转写工具');
    if (!backend?.MCPRecordingTools || !backend?.MCPTranscribeRecording) {
        throw new Error('当前应用版本不支持麦克风录音走 MCP');
    }
    const tools = await backend.MCPRecordingTools();
    if (!tools?.includes(mcpTool)) throw new VoiceSetupRequired('MCP 转写工具未就绪，请在设置中检查');
    return async (wav, signal) => backend.MCPTranscribeRecording(mcpTool, await encodeRecordingForBackend(wav, signal));
}

export async function prepareProviderRecording(backend: Pick<VoiceBackend, 'WebToolsConfigGet' | 'ExternalASRRecording'>)
    : Promise<{transcribeWav: WavTranscriber; host: string; origin: string}> {
    if (!backend?.WebToolsConfigGet || !backend?.ExternalASRRecording) {
        throw new Error('请更新 CaDt-DataLens 后使用服务商转写');
    }
    const config = await backend.WebToolsConfigGet();
    // 服务提供商可配置多家：语音识别绑定的那一家（capabilities.asr.providerId）
    // 必须已启用且配了 Key；旧单份配置形状（enabled/apiKeySet/baseUrl）仍兼容读。
    const asrCap = (config?.capabilities as {asr?: {mode?: string}} | undefined)?.asr;
    const bound = externalBoundProvider(config, 'asr');
    const ready = bound
        ? (bound.enabled === true && bound.apiKeySet === true)
        : (config?.enabled === true && config.apiKeySet === true && asrCap?.mode === 'provider');
    if (!ready) {
        throw new VoiceSetupRequired('请在外部工具中启用服务提供商、填写 API Key，并将语音识别来源设为服务提供商');
    }
    const baseUrl = String((bound && bound.baseUrl) || config.baseUrl || config.defaultBaseUrl || 'https://api.deepseek.com/v1/tools');
    let destination;
    try {
        destination = new URL(baseUrl);
    } catch (e) {
        throw new VoiceSetupRequired('服务商基础地址无效，请到「应用页面 → 外部工具」检查绑定提供商的地址');
    }
    if (!['http:', 'https:'].includes(destination.protocol) || !destination.hostname || destination.username || destination.password) {
        throw new VoiceSetupRequired('服务商基础地址无效，请到「应用页面 → 外部工具」检查绑定提供商的地址');
    }
    const transcribeWav: WavTranscriber = async (wav, signal) => {
        const audio = await encodeRecordingForBackend(wav, signal);
        signal.throwIfAborted();
        const result = await backend.ExternalASRRecording(baseUrl, audio);
        return String(result?.text ?? '');
    };
    return {transcribeWav, host: destination.host, origin: destination.origin};
}

export async function transcribe(recording: Blob, convert: WavTranscriber, signal: AbortSignal, chinesePunctuation: boolean) {
    const pcm = await recordingToWav(recording);
    signal.throwIfAborted();
    if (!hasRecordingSpeech(pcm)) throw new Error('没有检测到说话，请再试一次');
    const wav = new Blob([encodeWav(pcm)], {type: 'audio/wav'});
    const text = (await convert(wav, signal)).trim();
    return !chinesePunctuation ? text : normalizeChinesePunctuation(text);
}

export function normalizeChinesePunctuation(text: string) {
    const fullWidth: Record<string, string> = {',': '，', '.': '。', '?': '？', '!': '！', ':': '：', ';': '；'};
    // 先跳过网址、反引号内的代码和数字内部的分隔符，再逐句统一标点。
    const tokens = /`[^`\r\n]*`|https?:\/\/[^\s\p{Script=Han}，。！？；：、<>"`]*[A-Za-z0-9#/_=%+\-]|(?<=[A-Za-z0-9])\.(?=[A-Za-z0-9])|(?<=\d)[,:](?=\d)|\.{2,}|(?:(?<end>[.?!]+|[。！？\r\n]+)|(?<separator>[,;:]))[ \t]*/giu;
    const result: string[] = [];
    const marks: Array<{start: number; end: number; value: string}> = [];
    let sentenceStart = 0;
    function appendSentence(end: number) {
        if (/\p{Script=Han}/u.test(text.slice(sentenceStart, end))) {
            for (const mark of marks) {
                result.push(text.slice(sentenceStart, mark.start).replace(/[ \t]+$/, ''), mark.value);
                sentenceStart = mark.end;
            }
        }
        result.push(text.slice(sentenceStart, end));
        sentenceStart = end;
        marks.length = 0;
    }
    for (const match of text.matchAll(tokens)) {
        const {end, separator} = match.groups!;
        const punctuation = separator || (end && /^[.?!]/.test(end) ? end : '');
        if (punctuation) marks.push({
            start: match.index,
            end: match.index + match[0].length,
            value: Array.from(punctuation, char => fullWidth[char]).join(''),
        });
        if (end) appendSentence(match.index + match[0].length);
    }
    appendSentence(text.length);
    return result.join('');
}

// 只在两个拉丁/数字词边界之间补空格，中文和标点原样插入。
