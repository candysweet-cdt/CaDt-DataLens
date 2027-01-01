// account-editor-model.ts：模型账号编辑器（主窗口内置 + 独立设置窗共用）的纯函数口径。
// 只依赖 core 内模块（tier 0），不 import ai/ 或 settings/；DOM 组件在 account-editor-view.ts。
import {
    OPENAI_REASONING_LEVELS, openaiReasoningLabel, parseReasoningCustom,
} from '../reasoning/levels.ts';

export const EDITOR_CONTEXT_MIN = 2048;
export const EDITOR_CONTEXT_MAX = 8388608;
export const EDITOR_OUTPUT_MIN = 1;
export const EDITOR_OUTPUT_MAX = 2097152;
export const MODALITY_KEYS = ['text', 'image', 'video', 'audio'] as const;
export const MODALITY_LABELS: Record<string, string> = {text: '文本', image: '图像', video: '视频', audio: '音频'};

export type EditorEffortOption = {value: string; label: string};

export type EditorModelShape = {
    id: string;
    model: string;
    contextWindow: number;
    outputWindow: number;
    defaultCtxLimit?: number;
    roundLimit?: number;
    rpm: number;
    modalities: Record<string, boolean>;
    reasoningMode: string;
    reasoningEffort: string;
    reasoningCustom: string;
    thinking: boolean;
    thinkingBudget: number;
    note: string;
};

export function clampEditorInt(value: unknown, min: number, max: number, fallback: number): number {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

export function createDefaultEditorModel(id: string): EditorModelShape {
    return {
        id,
        model: '',
        contextWindow: 262144,
        outputWindow: 65536,
        rpm: 0,
        modalities: {text: true, image: true, video: false, audio: false},
        reasoningMode: 'default',
        reasoningEffort: '',
        reasoningCustom: '',
        thinking: false,
        thinkingBudget: 8000,
        note: '',
    };
}

// K / M 按二进制 1024 换算（与 ai-config-model 同一口径；ai-config-model 直接委托这里）。
export function parseTokenAmount(raw: unknown): number | null {
    if (typeof raw === 'number') {
        if (!Number.isFinite(raw) || raw <= 0) return null;
        return Math.round(raw);
    }
    const text = String(raw == null ? '' : raw).trim().replace(/[,\s_]/g, '');
    if (!text) return null;
    const match = text.match(/^(\d+(?:\.\d+)?)([kKmM])?$/);
    if (!match) return null;
    const base = Number(match[1]);
    if (!Number.isFinite(base) || base <= 0) return null;
    const unit = (match[2] || '').toLowerCase();
    const scale = unit === 'k' ? 1024 : (unit === 'm' ? 1024 * 1024 : 1);
    const value = Math.round(base * scale);
    return value > 0 ? value : null;
}

function decimalCompact(n: number): string {
    if (n >= 1000000) {
        const m = n / 1000000;
        return (Number.isInteger(m) ? m : Number(m.toFixed(2))) + 'M';
    }
    const k = n / 1000;
    return (Number.isInteger(k) ? k : Number(k.toFixed(1))) + 'K';
}

export function formatTokenAmount(value: number | string | null | undefined): string {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n >= 1048576 && n % 1048576 === 0) return (n / 1048576) + 'M';
    if (n >= 1024 && n % 1024 === 0) return (n / 1024) + 'K';
    if (n >= 1000) return decimalCompact(n);
    return String(n);
}

export function editorWindowValue(value: unknown, min: number, max: number, fallback: number): number {
    const parsed = parseTokenAmount(value);
    return clampEditorInt(parsed != null ? parsed : value, min, max, fallback);
}

export function exactTokenLabel(value: unknown): string {
    const n = Math.round(Number(value) || 0);
    return n > 0 ? n.toLocaleString('en-US') + ' tokens' : '—';
}

export function modalitiesSummary(modalities: Record<string, boolean> | null | undefined): string {
    const m = modalities || {};
    const parts = MODALITY_KEYS.filter(key => m[key] === true).map(key => MODALITY_LABELS[key]);
    return parts.join('/') || '无';
}

export function modelMetaLine(model: {contextWindow?: number; outputWindow?: number; modalities?: Record<string, boolean>}): string {
    return formatTokenAmount(model.contextWindow || 0) + ' / ' + formatTokenAmount(model.outputWindow || 0)
        + ' · ' + modalitiesSummary(model.modalities);
}

export function baseUrlPlaceholder(provider: string, fullUrl: boolean): string {
    if (fullUrl) {
        if (provider === 'anthropic') return 'https://api.anthropic.com/v1/messages';
        if (provider === 'responses') return 'https://api.openai.com/v1/responses';
        return 'https://api.example.com/v1/chat/completions';
    }
    return provider === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.example.com/v1';
}

type WebSocketAccount = {provider?: unknown; baseURL?: unknown; fullUrl?: unknown; preferWebSocket?: unknown};

/** 与 Go wsProjection 保持一致：Chat 只推导标准基址，Responses 允许完整 URL。 */
export function supportsAccountWebSocket(profile: WebSocketAccount): boolean {
    const address = typeof profile?.baseURL === 'string' ? profile.baseURL.trim().replace(/\/+$/, '') : '';
    if (profile?.provider !== 'responses' && !(profile?.provider === 'openai' && profile.fullUrl !== true)) return false;
    const origin = /^https?:\/\/([^/@]+)(?:\/|$)/i.exec(address);
    if (!origin || /[\\\s?#\u0000-\u001f\u007f]/.test(address)) return false;
    try {
        const url = new URL(address);
        if (url.protocol === 'https:') return true;
        // 不接受浏览器自动展开的短地址、整数或八进制 IP，保证与原始握手地址一致。
        const literal = origin[1].replace(/:\d+$/, '').toLowerCase();
        return (literal === url.hostname && (literal === 'localhost' || /^127\./.test(literal) && /^\d+(?:\.\d+){3}$/.test(literal))) ||
            literal.startsWith('[') && url.hostname === '[::1]';
    } catch {
        return false;
    }
}

export function accountWebSocketEnabled(profile: WebSocketAccount): boolean {
    return profile?.preferWebSocket === true && supportsAccountWebSocket(profile);
}

export function protocolShortLabel(provider: string): string {
    if (provider === 'anthropic') return 'Anthropic Messages';
    if (provider === 'responses') return 'Responses';
    return 'Chat Completions';
}

export function accountAvatarText(name: string): string {
    return (String(name || '').trim().slice(0, 1) || '账').toUpperCase();
}

export function accountAvatarTone(id: string): string {
    let sum = 0;
    for (const ch of String(id || '')) sum = (sum + ch.charCodeAt(0)) % 4;
    return 't' + (sum + 1);
}

export function isGptNewFamily(modelId: string): boolean {
    const short = String(modelId || '').split('/').pop() || '';
    return /^gpt-(?:5\.(?:1-codex-max|[2-9])|[6-9])/i.test(short);
}

// 推理强度分段器：2–5 档且标签均短（≤4 字）时用分段器，其余（如 OpenAI 原生 8 档）回退下拉。
export function canUseEffortSegment(options: readonly EditorEffortOption[]): boolean {
    if (!options || options.length < 2 || options.length > 5) return false;
    return options.every(opt => {
        const label = String(opt.label || '').trim();
        return label.length > 0 && Array.from(label).length <= 4;
    });
}

// 独立设置窗推理强度选项（主窗口由 ai-config-model 的 reasoningLevelInfo 给更细的厂商方言档位）。
export function editorEffortOptions(
    provider: string,
    modelId: string,
    reasoningMode: string,
    reasoningCustom: string,
): EditorEffortOption[] {
    if (provider === 'anthropic') return [];
    if (reasoningMode === 'openai') {
        return [
            {value: '', label: '自动'},
            ...OPENAI_REASONING_LEVELS.map(id => ({value: id, label: openaiReasoningLabel(id) || id})),
        ];
    }
    if (reasoningMode === 'custom') {
        const parsed = parseReasoningCustom(reasoningCustom);
        if (!parsed.error && parsed.levels.length) {
            return [
                {value: '', label: '自动'},
                ...parsed.levels.map(level => ({value: level.id, label: level.label || level.id})),
            ];
        }
    }
    const levels = isGptNewFamily(modelId) ? ['low', 'medium', 'high', 'xhigh'] : ['low', 'medium', 'high'];
    return [
        {value: '', label: '自动'},
        ...levels.map(id => ({value: id, label: id === 'xhigh' ? '极高' : (openaiReasoningLabel(id) || id)})),
    ];
}
