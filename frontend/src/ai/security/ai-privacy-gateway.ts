// 统一出站隐私网关：策略合成、不可变副本脱敏、tokenScope 令牌表、<privacy_notice> 说明块与 5 参发送包装。
import {
    PRIVACY_OWNER,
    disabledKindsFromMap,
    normalizeAccountPrivacy,
    readPrivacyOwner,
    resolveEffectivePrivacy,
    type AccountPrivacyConfig,
    type PrivacyKind,
    type PrivacyMediaMode,
    type PrivacyStyle,
} from '../../core/ai-settings/privacy-policy.ts';
import {
    redactPrivacyText,
    redactToolArgumentsJson,
    type MessagePrivacyInfo,
} from '../../core/ai-settings/privacy-redact.ts';

export {PRIVACY_OWNER};

/** 固定逐字节文案（绝不带动态计数，保证跨轮一致与提示词前缀缓存稳定）。 */
export const PRIVACY_NOTICE_BLOCK = `<privacy_notice>
说明：你在对话内容中看到的掩码或编号占位符（例如 138****5438、[PRIV_KEY_1] 等）是内容发送给你之前自动生成的隐私脱敏标记，并非原始真实值。
- 请勿猜测、补全或编造其对应的真实号码/密钥；在回答中可以直接引用这些掩码或占位符来指代对应的信息。
- 若后续操作必须使用真实值（如写入配置、执行请求），请勿反复要求用户在对话中粘贴明文密钥：优先使用环境变量方式（引导用户通过 env_create 在审批卡中填写、模型只用变量名）；若用户希望本条内容以真实原文提供，可提示用户在输入框上方的隐私提醒条上关闭「本次脱敏」开关后重发。
</privacy_notice>`;

const MEDIA_OMIT_NOTE = '[图片/视频附件已按隐私模式省略，未发送内容]';

export function appendPrivacyNoticeOnce(content: string): string {
    if (typeof content !== 'string' || !content) return content;
    if (content.includes('<privacy_notice>')) return content;
    return content + '\n\n' + PRIVACY_NOTICE_BLOCK;
}

// tokenScope → tokenMap 的模块级 LRU（上限 50 个 scope，纯内存不落盘）。
const tokenScopeMaps = new Map<string, Map<string, string>>();
const TOKEN_SCOPE_LIMIT = 50;

function tokenMapFor(scope: string): Map<string, string> {
    const key = scope || 'anon';
    const existing = tokenScopeMaps.get(key);
    if (existing) {
        tokenScopeMaps.delete(key);
        tokenScopeMaps.set(key, existing);
        return existing;
    }
    const created = new Map<string, string>();
    tokenScopeMaps.set(key, created);
    if (tokenScopeMaps.size > TOKEN_SCOPE_LIMIT) {
        const oldest = tokenScopeMaps.keys().next().value;
        if (oldest !== undefined) tokenScopeMaps.delete(oldest);
    }
    return created;
}

type RuntimePrivacyConfig = {
    privacyCustomWords?: readonly string[];
    privacyStyle?: PrivacyStyle;
    privacyKinds?: Partial<Record<PrivacyKind, boolean>>;
    privacyMediaMode?: PrivacyMediaMode;
};

// 运行时全局隐私偏好 getter：由组合根注册一次，压缩/子代理/群聊等深层调用无需逐个透传 getConfig。
let runtimeConfigGetter: (() => RuntimePrivacyConfig | null | undefined) | null = null;
export function setPrivacyRuntimeConfigGetter(fn: (() => RuntimePrivacyConfig | null | undefined) | null): void {
    runtimeConfigGetter = fn;
}

function runtimeConfig(): RuntimePrivacyConfig {
    try {
        return runtimeConfigGetter?.() || {};
    } catch {
        return {};
    }
}

export type PrivacySendContext = {
    session?: any;
    accountPrivacy?: AccountPrivacyConfig | null;
    exemptValues?: ReadonlySet<string>;
    customWords?: readonly string[];
    style?: PrivacyStyle;
    privacyKinds?: Partial<Record<PrivacyKind, boolean>>;
    disabledKinds?: ReadonlySet<PrivacyKind>;
    mediaMode?: PrivacyMediaMode;
    tokenScope?: string;
    omitMedia?: boolean;
    source?: string;
    l1Target?: {rawInput: string; bundleText?: string};
    protectedMessageTexts?: string[];
};

export type RedactMessagesResult = {
    messages: any[];
    applied: boolean;
    count: number;
    exemptedCount: number;
    omittedMedia: number;
    byKind: Record<string, number>;
    noticeAttached?: boolean;
    missedTarget?: boolean;
};

function mergeRedactCtx(ctx: {customWords?: readonly string[]; style?: PrivacyStyle; privacyKinds?: Partial<Record<PrivacyKind, boolean>>; mediaMode?: PrivacyMediaMode; disabledKinds?: ReadonlySet<PrivacyKind>}) {
    const rc = runtimeConfig();
    return {
        customWords: ctx.customWords ?? rc.privacyCustomWords,
        style: ctx.style ?? rc.privacyStyle ?? 'smart',
        privacyKinds: ctx.privacyKinds ?? rc.privacyKinds,
        mediaMode: ctx.mediaMode ?? rc.privacyMediaMode ?? 'keep',
        disabledKinds: ctx.disabledKinds ?? disabledKindsFromMap(ctx.privacyKinds ?? rc.privacyKinds),
    };
}

export const resolvePrivacyScanDefaults = mergeRedactCtx;

/** 计算本条用户消息将要落盘的 privacyInfo（push 前调用，保证 JSONL 首写即含完整提示与指纹）。 */
/** turn-start 单行挂载辅助：返回本回合生效的豁免集合（供流对象 s.privacyExemptValues 使用）。 */
export function attachTurnUserPrivacyInfo(
    userMessage: {content?: string; privacyInfo?: MessagePrivacyInfo} & Record<string, any>,
    opts: {
        session?: any; profileCfg?: any; privacyRawValues?: unknown; config?: any;
        imageCount?: number; videoCount?: number;
    },
): Set<string> | null {
    const rv = opts.privacyRawValues as Iterable<string> | null | undefined;
    const set = rv ? new Set<string>(Array.from(rv).map(String).filter(Boolean)) : null;
    const activeExempt = set && set.size ? set : null;
    const cfg = opts.config || {};
    const info = computeUserPrivacyInfo({
        content: String(userMessage.content || ''),
        imageCount: opts.imageCount ?? userMessage.images?.length ?? 0,
        videoCount: opts.videoCount ?? userMessage.videos?.length ?? 0,
        session: opts.session, profileCfg: opts.profileCfg, exemptValues: activeExempt,
        customWords: cfg.privacyCustomWords, style: cfg.privacyStyle,
        privacyKinds: cfg.privacyKinds, mediaMode: cfg.privacyMediaMode,
    });
    if (info) userMessage.privacyInfo = info;
    else delete userMessage.privacyInfo;
    return activeExempt;
}

export function computeUserPrivacyInfo(opts: {
    content: string;
    imageCount?: number;
    videoCount?: number;
    session?: any;
    profileCfg?: any;
    accountPrivacy?: AccountPrivacyConfig;
    customWords?: readonly string[];
    style?: PrivacyStyle;
    privacyKinds?: Partial<Record<PrivacyKind, boolean>>;
    mediaMode?: PrivacyMediaMode;
    exemptValues?: ReadonlySet<string> | null;
    rotated?: boolean;
}): MessagePrivacyInfo | undefined {
    const merged = mergeRedactCtx(opts);
    const accountPrivacy = opts.accountPrivacy || readPrivacyOwner(opts.profileCfg);
    const policy = resolveEffectivePrivacy({
        sessionMode: opts.session?.privacyMode,
        sessionLevel: opts.session?.privacyLevel,
        accountPrivacy,
        mediaMode: merged.mediaMode,
    });
    if (!policy.active) return undefined;

    const by = policy.source;
    if (opts.exemptValues && opts.exemptValues.size > 0) {
        // 单次放行：本条用户输入按原文发送（下一回合恢复脱敏）
        const ownRaw = redactPrivacyText(opts.content || '', {
            customWords: merged.customWords, style: merged.style, disabledKinds: merged.disabledKinds,
        });
        if (ownRaw.count === 0 && ownRaw.exemptedCount === 0) return undefined;
        return {
            mode: 'raw',
            by,
            level: policy.level,
            count: 0,
            byKind: {},
            pairs: [],
        };
    }

    const omitMedia = policy.mediaOmit || opts.mediaMode === 'omit' || merged.mediaMode === 'omit';
    const omittedMedia = omitMedia ? (opts.imageCount || 0) + (opts.videoCount || 0) : 0;
    const scan = redactPrivacyText(opts.content || '', {
        customWords: merged.customWords, style: merged.style, disabledKinds: merged.disabledKinds,
        tokenMap: tokenMapFor(opts.session?.id || opts.profileCfg?.model || 'anon'),
    });
    if (scan.count === 0 && omittedMedia === 0) return undefined;
    return {
        mode: 'masked',
        by,
        level: policy.level,
        count: scan.count,
        byKind: scan.byKind as Record<string, number>,
        pairs: scan.pairs.slice(0, 50),
        ...(scan.pairs.length > 50 ? {pairsTruncated: true} : {}),
        ...(omittedMedia ? {omittedMedia} : {}),
        ...(opts.rotated ? {rotated: true} : {}),
    };
}

export function applyOutboundPrivacy(
    messages: any[],
    ctx: PrivacySendContext = {},
    accountPrivacy?: AccountPrivacyConfig | null,
): RedactMessagesResult {
    const input = Array.isArray(messages) ? messages : [];
    const account = accountPrivacy !== undefined && accountPrivacy !== null
        ? normalizeAccountPrivacy(accountPrivacy)
        : (ctx.accountPrivacy ? normalizeAccountPrivacy(ctx.accountPrivacy) : readPrivacyOwner((ctx as any).profileCfg));

    const merged = mergeRedactCtx(ctx);
    const policy = resolveEffectivePrivacy({
        sessionMode: ctx.session?.privacyMode,
        sessionLevel: ctx.session?.privacyLevel,
        accountPrivacy: account,
        mediaMode: merged.mediaMode,
    });

    const protectedTexts = (ctx.protectedMessageTexts || []).filter(t => typeof t === 'string' && t.length >= 2);
    if (!policy.active && !protectedTexts.length) {
        return {messages: input, applied: false, count: 0, exemptedCount: 0, omittedMedia: 0, byKind: {}, noticeAttached: false};
    }

    const hasExempt = !!(ctx.exemptValues && ctx.exemptValues.size > 0);
    const omitMedia = (policy.mediaOmit || ctx.omitMedia === true) && !hasExempt;

    // L1 目标定位：最后一条非 steer 且包含本条原文的 user 消息；找不到不乱改其它消息
    let l1Index = -1;
    let missedTarget = false;
    if (policy.active && policy.level === 'l1') {
        const rawInput = ctx.l1Target?.rawInput || '';
        if (rawInput) {
            for (let i = input.length - 1; i >= 0; i--) {
                const m = input[i];
                if (m && m.role === 'user' && !m.steer && typeof m.content === 'string' && m.content.includes(rawInput)) {
                    l1Index = i;
                    break;
                }
            }
        }
        if (l1Index < 0) missedTarget = true;
    }

    const tokenMap = tokenMapFor(ctx.tokenScope || ctx.session?.id || 'anon');
    const maskedToRaw = new Map<string, string>();
    const ro = {
        level: policy.level,
        style: merged.style,
        customWords: merged.customWords,
        disabledKinds: merged.disabledKinds,
        exemptValues: ctx.exemptValues,
        tokenMap,
        maskedToRaw,
    };

    let count = 0;
    let exemptedCount = 0;
    let omittedMedia = 0;
    const byKind: Record<string, number> = {};

    const addKindCounts = (k: Partial<Record<string, number>>) => {
        for (const [key, v] of Object.entries(k)) byKind[key] = (byKind[key] || 0) + (v || 0);
    };

    const outList: any[] = input.map((m, idx) => {
        if (!m || typeof m !== 'object') return m;
        const out = {...m};
        let content = typeof out.content === 'string' ? out.content : '';
        let contentChanged = false;

        if (policy.active && (policy.level !== 'l1' || idx === l1Index)) {
            if (typeof out.content === 'string') {
                const r = redactPrivacyText(out.content, ro);
                if (r.text !== out.content) {
                    content = r.text;
                    contentChanged = true;
                }
                count += r.count;
                exemptedCount += r.exemptedCount;
                addKindCounts(r.byKind);
            }
            if (Array.isArray(out.toolCalls)) {
                out.toolCalls = out.toolCalls.map((tc: any) => {
                    if (!tc || typeof tc !== 'object' || typeof tc.arguments !== 'string') return tc ? {...tc} : tc;
                    return {...tc, arguments: redactToolArgumentsJson(tc.arguments, ro)};
                });
            }
            // Anthropic 签名思考：只有实际改写思考文本才成对摘除 thinking + thinkingSignature
            if (typeof out.thinking === 'string' && out.thinking) {
                const tr = redactPrivacyText(out.thinking, ro);
                if (tr.count > 0) {
                    delete out.thinking;
                    delete out.thinkingSignature;
                    count += tr.count;
                    addKindCounts(tr.byKind);
                }
            }
        }

        // 跨会话来源保护：只要消息携带 privacyOrigin 内容，即使目标会话策略未激活也局部脱敏
        if (protectedTexts.length && typeof content === 'string' && content) {
            const hitProtected = protectedTexts.some(t => content.includes(t));
            if (hitProtected && (policy.level === 'l1' || !policy.active)) {
                const pr = redactPrivacyText(content, {...ro, exemptValues: undefined});
                if (pr.text !== content) {
                    content = pr.text;
                    contentChanged = true;
                }
                count += pr.count;
                addKindCounts(pr.byKind);
            }
        }

        if (omitMedia) {
            const imgs = Array.isArray(out.images) ? out.images.length : 0;
            const vids = Array.isArray(out.videos) ? out.videos.length : 0;
            if (imgs || vids) {
                omittedMedia += imgs + vids;
                delete out.images;
                delete out.videos;
                const nextContent = (typeof content === 'string' ? content : '') + (content ? '\n' : '') + MEDIA_OMIT_NOTE;
                content = nextContent;
                contentChanged = true;
            }
        }

        if (contentChanged) out.content = content;
        return out;
    });

    const noticeAttached = count > 0 || omittedMedia > 0;
    if (noticeAttached) {
        for (let i = outList.length - 1; i >= 0; i--) {
            const m = outList[i];
            if (m && m.role === 'user' && typeof m.content === 'string') {
                outList[i] = {...m, content: appendPrivacyNoticeOnce(m.content)};
                break;
            }
        }
        // 全文没有 user 消息时退回第一条 system
        if (!outList.some(m => m && m.role === 'user' && typeof m.content === 'string' && m.content.includes('<privacy_notice>'))) {
            const sysIdx = outList.findIndex(m => m && m.role === 'system' && typeof m.content === 'string');
            if (sysIdx >= 0) outList[sysIdx] = {...outList[sysIdx], content: appendPrivacyNoticeOnce(outList[sysIdx].content)};
        }
    }

    return {
        messages: outList,
        applied: true,
        count,
        exemptedCount,
        omittedMedia,
        byKind,
        noticeAttached,
        ...(missedTarget ? {missedTarget: true} : {}),
    };
}

/** 换号重发降级（§5.5）：把先前按单次放行豁免给 A 的原值无条件补掩码，再叠加新账号/会话策略。 */
export function redactValuesOnRotate(
    messages: any[],
    values: Iterable<string>,
    ctx: PrivacySendContext = {},
    accountPrivacy?: AccountPrivacyConfig | null,
): any[] {
    const list = Array.from(values || []).filter(v => typeof v === 'string' && v).sort((a, b) => b.length - a.length);
    if (!list.length) return messages;
    const merged = mergeRedactCtx(ctx);
    const base = applyOutboundPrivacy(messages, {...ctx, exemptValues: undefined}, accountPrivacy).messages;
    const tokenMap = tokenMapFor(ctx.tokenScope || ctx.session?.id || 'anon');
    let anyChanged = false;
    const pieces: any[] = base.map((m: any) => {
        if (!m || typeof m !== 'object') return m;
        const out = {...m};
        let changed = false;
        for (const key of ['content', 'thinking']) {
            if (typeof out[key] !== 'string' || !out[key]) continue;
            let text = out[key];
            for (const raw of list) {
                if (!text.includes(raw)) continue;
                // 与出站共用同一作用域 tokenMap，保证不同原值绝不撞同一个占位编号
                const probe = redactPrivacyText(raw, {customWords: [], style: merged.style, tokenMap});
                const masked = probe.text !== raw ? probe.text : `[PRIV_KEY_${tokenMap.size + 1}]`;
                if (probe.text === raw) tokenMap.set(raw, masked);
                text = text.split(raw).join(masked);
                changed = true;
            }
            if (changed) out[key] = text;
        }
        if (changed) anyChanged = true;
        return out;
    });
    if (anyChanged) {
        for (let i = pieces.length - 1; i >= 0; i--) {
            const m = pieces[i];
            if (m && m.role === 'user' && typeof m.content === 'string') {
                pieces[i] = {...m, content: appendPrivacyNoticeOnce(m.content)};
                break;
            }
        }
    }
    return pieces;
}

/** 5 参发送包装：内部永远显式传满 (sessionId, cfg, finalMessages, tools ?? [], retryMax ?? 0)。 */
export function sendChatWithPrivacy(
    backend: {AISendChat?: Function},
    sessionId: string, cfg: any, messages: any[], tools: any[], retryMax: number,
    ctx: PrivacySendContext = {},
): any {
    const accountPrivacy = ctx.accountPrivacy !== undefined ? ctx.accountPrivacy : readPrivacyOwner(cfg);
    const finalMessages = applyOutboundPrivacy(messages, ctx, accountPrivacy).messages;
    return backend.AISendChat!(sessionId, cfg, finalMessages, tools ?? [], retryMax ?? 0);
}
