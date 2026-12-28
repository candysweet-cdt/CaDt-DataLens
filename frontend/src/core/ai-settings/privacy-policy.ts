// AI 隐私模式：tier 0 共享类型、归一函数与账号/会话策略合成。
// 只依赖本目录或更低层模块，绝不 import ai/ 或 settings/（arch R1 约束）。

export type PrivacyLevel = 'l1' | 'l2' | 'l3';
export type PrivacyLevelSetting = 'auto' | PrivacyLevel;
export type PrivacyStyle = 'smart' | 'placeholder';
export type PrivacyMediaMode = 'keep' | 'omit';
export type AccountPrivacyConfig = {enabled: boolean; level: PrivacyLevel};
export type SessionPrivacyMode = 'inherit' | 'on' | 'off';

export type PrivacyKind =
    | 'private_key' | 'api_key' | 'id_card' | 'bank_card' | 'phone' | 'email'
    | 'address' | 'custom' | 'cookie' | 'webhook' | 'username'
    | 'credit_code' | 'passport' | 'iban';

export type PrivacyKindMeta = {
    kind: PrivacyKind;
    label: string;
    /** 提醒条短展示名（如「手机号 ×1」用）。 */
    shortLabel: string;
    description: string;
    sampleSmart: string;
    defaultEnabled: boolean;
    highSensitivity?: boolean;
};

/** 识别优先级与默认开关的唯一真源；设置页与提醒条都按此顺序/文案渲染。 */
export const PRIVACY_KIND_META: readonly PrivacyKindMeta[] = [
    {kind: 'api_key', label: 'API Key、密码与令牌', shortLabel: 'API Key', defaultEnabled: true, highSensitivity: true,
        description: '常见厂商密钥、密码/密钥键值对、JWT、Bearer、连接串密码、bcrypt/Argon2 哈希', sampleSmart: 'sk-… → [PRIV_KEY_1]'},
    {kind: 'private_key', label: '私钥文件块', shortLabel: '私钥', defaultEnabled: true, highSensitivity: true,
        description: 'PEM 格式的 RSA/EC/OPENSSH 私钥整段', sampleSmart: '-----BEGIN… → [PRIV_KEY_1]'},
    {kind: 'phone', label: '手机号', shortLabel: '手机号', defaultEnabled: true,
        description: '11 位大陆手机号（含 +86 与空格/短横分隔）', sampleSmart: '138****5438'},
    {kind: 'id_card', label: '身份证', shortLabel: '身份证', defaultEnabled: true, highSensitivity: true,
        description: '过日期与国标校验位的 18 位身份证号', sampleSmart: '110***********1234'},
    {kind: 'bank_card', label: '银行卡', shortLabel: '银行卡', defaultEnabled: true,
        description: '过 Luhn 校验的 16–19 位卡号（常贴订单长串编码可关）', sampleSmart: '6228********1234'},
    {kind: 'email', label: '邮箱地址', shortLabel: '邮箱', defaultEnabled: true,
        description: '标准邮箱（保留首字母与域名便于识别）', sampleSmart: 'z***@example.com'},
    {kind: 'cookie', label: 'Cookie 与登录会话', shortLabel: 'Cookie/会话', defaultEnabled: true,
        description: 'Cookie 头里的会话值与 sessionid 等凭据', sampleSmart: 'sessionid=[PRIV_COOKIE_1]'},
    {kind: 'webhook', label: 'Webhook 与签名链接', shortLabel: 'Webhook', defaultEnabled: true,
        description: '群机器人 key、URL 里的 token/签名参数', sampleSmart: '…hook/[PRIV_WEBHOOK_1]'},
    {kind: 'username', label: '路径中的本机用户名', shortLabel: '路径用户名', defaultEnabled: true,
        description: 'C:\\Users\\…、/Users/…、/home/… 里的账户名段', sampleSmart: 'C:\\Users\\[PRIV_USER_1]\\…'},
    {kind: 'address', label: '地址', shortLabel: '地址', defaultEnabled: true,
        description: '有「地址/收货」等上下文且含区划门牌结构的地址', sampleSmart: '杭州市西湖区****'},
    {kind: 'custom', label: '自定义敏感词', shortLabel: '自定义词', defaultEnabled: true,
        description: '你在下方词表里填写的词或短语（关闭开关则词表保留但暂不生效）', sampleSmart: '[PRIV_WORD_1]'},
    {kind: 'credit_code', label: '统一社会信用代码', shortLabel: '信用代码', defaultEnabled: true,
        description: '过 GB 32100 mod 31 校验位的 18 位企业税号', sampleSmart: '9133**********1234'},
    {kind: 'passport', label: '护照号（带锚点）', shortLabel: '护照', defaultEnabled: true,
        description: '仅在「护照 / passport」上下文附近识别的证件号，不裸扫设备型号', sampleSmart: 'E1****678'},
    {kind: 'iban', label: 'IBAN 国际银行账号', shortLabel: 'IBAN', defaultEnabled: true,
        description: '过 ISO 13616 mod 97 校验的国际银行账号', sampleSmart: 'DE89 **** … 3000'},
];

export const PRIVACY_LEVELS: readonly PrivacyLevel[] = ['l1', 'l2', 'l3'];
export const PRIVACY_STYLES: readonly PrivacyStyle[] = ['smart', 'placeholder'];
export const PRIVACY_MEDIA_MODES: readonly PrivacyMediaMode[] = ['keep', 'omit'];

/** 非枚举语义的安全 Symbol：JSON.stringify 自动忽略，浅拷贝 {...cfg} 保留，不进 IPC / Go。 */
export const PRIVACY_OWNER: unique symbol = Symbol('ai-privacy-owner');

const KIND_SET = new Set<string>(PRIVACY_KIND_META.map(m => m.kind));
const DEFAULT_KIND_ENABLED: Record<string, boolean> = {};
for (const m of PRIVACY_KIND_META) DEFAULT_KIND_ENABLED[m.kind] = m.defaultEnabled;
export {DEFAULT_KIND_ENABLED};

export function levelRank(level: PrivacyLevel): number {
    return level === 'l3' ? 3 : level === 'l2' ? 2 : 1;
}

export function normalizePrivacyLevel(raw: unknown, fallback: PrivacyLevel = 'l2'): PrivacyLevel {
    return raw === 'l1' || raw === 'l2' || raw === 'l3' ? raw : fallback;
}

export function normalizeAccountPrivacy(raw: unknown): AccountPrivacyConfig {
    const obj = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    return {
        enabled: obj.enabled === true,
        level: normalizePrivacyLevel(obj.level, 'l2'),
    };
}

export function normalizeSessionPrivacyMode(raw: unknown): SessionPrivacyMode {
    return raw === 'on' || raw === 'off' ? raw : 'inherit';
}

export function normalizePrivacyStyle(raw: unknown): PrivacyStyle {
    return raw === 'placeholder' ? 'placeholder' : 'smart';
}

export function normalizePrivacyMediaMode(raw: unknown): PrivacyMediaMode {
    return raw === 'omit' ? 'omit' : 'keep';
}

export function normalizePrivacyKinds(raw: unknown): Partial<Record<PrivacyKind, boolean>> {
    const out: Partial<Record<PrivacyKind, boolean>> = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (!KIND_SET.has(k) || typeof v !== 'boolean') continue;
        if (v === DEFAULT_KIND_ENABLED[k]) continue;
        out[k as PrivacyKind] = v;
    }
    return out;
}

export function isPrivacyKindEnabled(kind: PrivacyKind, map?: Partial<Record<PrivacyKind, boolean>> | null): boolean {
    const v = map?.[kind];
    return typeof v === 'boolean' ? v : DEFAULT_KIND_ENABLED[kind] !== false;
}

export function setPrivacyKindEnabled(
    map: Partial<Record<PrivacyKind, boolean>> | undefined,
    kind: PrivacyKind,
    enabled: boolean,
): Partial<Record<PrivacyKind, boolean>> {
    const next: Partial<Record<PrivacyKind, boolean>> = {...(map || {})};
    if (enabled === DEFAULT_KIND_ENABLED[kind]) delete next[kind];
    else next[kind] = enabled;
    return next;
}

export function stripControlChars(s: string): string {
    return s.replace(/[\x00-\x1f\x7f]/g, '');
}

export function customWordCodePoints(s: string): number {
    return Array.from(s).length;
}

/** 把 textarea 原文或字符串数组拆成词表并报告忽略数（供设置页实时计数与持久化共用）。 */
export function inspectCustomWords(input: unknown): {words: string[]; ignored: number} {
    const lines = Array.isArray(input)
        ? input.filter((x): x is string => typeof x === 'string')
        : typeof input === 'string' ? input.split(/\r?\n/) : [];
    const words: string[] = [];
    const seen = new Set<string>();
    let ignored = 0;
    for (const line of lines) {
        const w = stripControlChars(line).trim();
        if (!w) continue;
        const len = customWordCodePoints(w);
        if (len < 2 || len > 100 || seen.has(w) || words.length >= 100) {
            ignored++;
            continue;
        }
        seen.add(w);
        words.push(w);
    }
    return {words, ignored};
}

export function normalizeCustomWords(input: unknown): string[] {
    return inspectCustomWords(input).words;
}

const disabledKindsCache = new WeakMap<object, ReadonlySet<PrivacyKind>>();

/** 由 privacyKinds 布尔映射算出禁用集合（WeakMap 缓存避免每次发送重复建 Set）。 */
export function disabledKindsFromMap(map?: Partial<Record<PrivacyKind, boolean>> | null): ReadonlySet<PrivacyKind> {
    if (map && typeof map === 'object') {
        const cached = disabledKindsCache.get(map);
        if (cached) return cached;
    }
    const set = new Set<PrivacyKind>();
    for (const m of PRIVACY_KIND_META) {
        if (!isPrivacyKindEnabled(m.kind, map)) set.add(m.kind);
    }
    const result: ReadonlySet<PrivacyKind> = set;
    if (map && typeof map === 'object') disabledKindsCache.set(map, result);
    return result;
}

export type EffectivePrivacy = {
    active: boolean;
    level: PrivacyLevel;
    source: 'account' | 'session' | 'both';
    mediaOmit: boolean;
    /** 会话 off 试图关闭但账号底线仍生效（UI 提示用）。 */
    accountForced?: boolean;
};

export function resolvePrivacyDecision(opts: {
    sessionMode?: SessionPrivacyMode | string | null;
    sessionLevel?: PrivacyLevel | string | null;
    accountPrivacy?: AccountPrivacyConfig | {enabled?: unknown; level?: unknown} | null;
    mediaMode?: PrivacyMediaMode | string | null;
}): EffectivePrivacy {
    const account = normalizeAccountPrivacy(opts.accountPrivacy);
    const mode = normalizeSessionPrivacyMode(opts.sessionMode);
    const sessionLevel = normalizePrivacyLevel(opts.sessionLevel, 'l2');
    const accountLevel = account.level;

    let active = false;
    let level: PrivacyLevel = accountLevel;
    let source: 'account' | 'session' | 'both' = 'account';
    let accountForced = false;

    if (account.enabled && mode === 'off') {
        active = true;
        level = accountLevel;
        source = 'account';
        accountForced = true;
    } else if (account.enabled && mode === 'on') {
        active = true;
        level = levelRank(accountLevel) >= levelRank(sessionLevel) ? accountLevel : sessionLevel;
        source = 'both';
    } else if (account.enabled) {
        active = true;
        level = accountLevel;
        source = 'account';
    } else if (mode === 'on') {
        active = true;
        level = sessionLevel;
        source = 'session';
    } else {
        level = sessionLevel;
        source = 'session';
    }

    return {
        active,
        level,
        source,
        mediaOmit: level === 'l3' || opts.mediaMode === 'omit',
        ...(accountForced ? {accountForced: true} : {}),
    };
}

/** §10.1 别名，便于网关/外部调用统一命名。 */
export const resolveEffectivePrivacy = resolvePrivacyDecision;

/** 把接收方账号隐私底线以可枚举 Symbol 挂到 cfg 上：浅拷贝保留、JSON.stringify 忽略。 */
export function attachPrivacyOwner<T extends object>(cfg: T, account?: {privacy?: unknown} | null): T {
    const snap = normalizeAccountPrivacy(account?.privacy);
    Object.defineProperty(cfg, PRIVACY_OWNER, {
        value: snap, enumerable: true, configurable: true, writable: true,
    });
    return cfg;
}

export function readPrivacyOwner(cfg: unknown): AccountPrivacyConfig {
    if (!cfg || typeof cfg !== 'object') return {enabled: false, level: 'l2'};
    return normalizeAccountPrivacy((cfg as Record<symbol, unknown>)[PRIVACY_OWNER]);
}
