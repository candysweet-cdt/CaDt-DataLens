// AI 隐私识别与脱敏纯函数引擎（tier 0，零依赖、零网络、无 DOM）。
// 位置说明：独立设置窗（settings 分区，tier 2）与账号/页面字段归一（core，tier 0）也要直接调用本引擎，
// 按 arch R1（不得从低 tier import 高 tier 的 ai/）把纯实现放在 core/ai-settings/；
// ai/security/ai-privacy-redact.ts 仅做转出，保持方案约定的 import 路径可用。

import {
    PRIVACY_KIND_META,
    customWordCodePoints,
    normalizePrivacyLevel,
    type PrivacyKind,
    type PrivacyLevel,
    type PrivacyStyle,
} from './privacy-policy.ts';

export type {PrivacyKind, PrivacyStyle} from './privacy-policy.ts';

export type PrivacyHit = {
    kind: PrivacyKind; start: number; end: number; raw: string; masked: string; priority: number;
};

export type RedactOptions = {
    level?: PrivacyLevel;
    style?: PrivacyStyle;
    customWords?: readonly string[];
    exemptValues?: ReadonlySet<string>;
    /** 会话级令牌占位分配表（key = raw，value = masked），跨轮复用保证同值同 token。 */
    tokenMap?: Map<string, string>;
    /** 本次扫描作用域的碰撞检测表（masked → raw）。 */
    maskedToRaw?: Map<string, string>;
    disabledKinds?: ReadonlySet<PrivacyKind>;
};

export type PrivacyPair = {kind: PrivacyKind; raw: string; masked: string};

export type RedactResult = {
    text: string;
    count: number;
    exemptedCount: number;
    byKind: Partial<Record<PrivacyKind, number>>;
    pairs: PrivacyPair[];
};

type Candidate = {start: number; end: number; kind: PrivacyKind; priority: number};

const PRIORITY: Record<PrivacyKind, number> = {
    private_key: 100, api_key: 95, cookie: 92, webhook: 93, credit_code: 86, id_card: 90,
    custom: 85, bank_card: 80, phone: 70, email: 60, passport: 58, username: 55, address: 50, iban: 88,
};

const TOKEN_PREFIX: Record<PrivacyKind, string> = {
    private_key: 'PRIV_KEY', api_key: 'PRIV_KEY', id_card: 'PRIV_IDCARD', bank_card: 'PRIV_BANK',
    phone: 'PRIV_PHONE', email: 'PRIV_EMAIL', address: 'PRIV_ADDR', custom: 'PRIV_WORD',
    cookie: 'PRIV_COOKIE', webhook: 'PRIV_WEBHOOK', username: 'PRIV_USER',
    credit_code: 'PRIV_CREDIT', passport: 'PRIV_PASSPORT', iban: 'PRIV_IBAN',
};

/** smart 模式下直接用编号占位、不露首尾字符的类别。 */
const TOKEN_ONLY_IN_SMART = new Set<PrivacyKind>([
    'private_key', 'api_key', 'custom', 'cookie', 'webhook', 'username',
]);

export const PRIVACY_KIND_SHORT_LABEL: Record<PrivacyKind, string> = (() => {
    const out = {} as Record<PrivacyKind, string>;
    for (const m of PRIVACY_KIND_META) out[m.kind] = m.shortLabel;
    return out;
})();

// ---------- 校验位与序列判定 ----------

const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const ID_CHECK_CHARS = '10X98765432';

export function isValidIdCard(value: string): boolean {
    if (!/^[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[0-9Xx]$/.test(value)) return false;
    const year = Number(value.slice(6, 10));
    const month = Number(value.slice(10, 12));
    const day = Number(value.slice(12, 14));
    if (year < 1900 || year > new Date().getFullYear() || month < 1 || month > 12) return false;
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    if (day < 1 || day > daysInMonth) return false;
    let sum = 0;
    for (let i = 0; i < 17; i++) sum += Number(value[i]) * ID_WEIGHTS[i];
    return ID_CHECK_CHARS[sum % 11] === value[17].toUpperCase();
}

export function passesLuhn(digits: string): boolean {
    let sum = 0;
    let double = false;
    for (let i = digits.length - 1; i >= 0; i--) {
        let d = digits.charCodeAt(i) - 48;
        if (d < 0 || d > 9) return false;
        if (double) {
            d *= 2;
            if (d > 9) d -= 9;
        }
        sum += d;
        double = !double;
    }
    return sum % 10 === 0;
}

function isTrivialDigitSequence(digits: string): boolean {
    if (/^(\d)\1+$/.test(digits)) return true;
    let ascending = true;
    let descending = true;
    for (let i = 1; i < digits.length; i++) {
        const prev = digits.charCodeAt(i - 1) - 48;
        const cur = digits.charCodeAt(i) - 48;
        if (cur !== (prev + 1) % 10) ascending = false;
        if (cur !== (prev + 9) % 10) descending = false;
    }
    return ascending || descending;
}

const USCC_CHARSET = '0123456789ABCDEFGHJKLMNPQRTUWXY';
const USCC_WEIGHTS = [1, 3, 9, 27, 19, 26, 16, 17, 20, 29, 25, 13, 8, 24, 10, 30, 28];

export function isValidUscc(value: string): boolean {
    if (value.length !== 18) return false;
    let sum = 0;
    for (let i = 0; i < 17; i++) {
        const idx = USCC_CHARSET.indexOf(value[i]);
        if (idx < 0) return false;
        sum += idx * USCC_WEIGHTS[i];
    }
    return USCC_CHARSET[(31 - (sum % 31)) % 31] === value[17];
}

export function passesIbanMod97(compact: string): boolean {
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(compact)) return false;
    const rearranged = compact.slice(4) + compact.slice(0, 4);
    let rem = 0;
    for (let i = 0; i < rearranged.length; i++) {
        const ch = rearranged[i];
        const code = ch.charCodeAt(0);
        if (code >= 65 && code <= 90) rem = (rem * 100 + (code - 55)) % 97;
        else rem = (rem * 10 + (code - 48)) % 97;
    }
    return rem === 1;
}

// ---------- 密钥值五关过滤 ----------

const STRONG_SECRET_PREFIX = /^(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{15,}|AKIA[0-9A-Z]{16}|LTAI[A-Za-z0-9]{12,20}|AKID[A-Za-z0-9]{13,32}|xox[baprs]-[A-Za-z0-9-]{10,})/;

const SECRET_BLACKLIST = new Set([
    'true', 'false', 'null', 'undefined', 'nil', 'yes', 'no', 'on', 'off',
    'password', 'passwd', 'secret', 'token', 'apikey', 'api_key',
    'example', 'placeholder', 'dummy', 'sample', 'change-me', 'changeme', 'changeit',
    'redacted', 'replace-me', 'todo', 'tbd',
]);

export function isOwnMaskPlaceholder(value: string): boolean {
    return /^\[PRIV_[A-Z]+_\d+\]$/.test(value);
}

export function looksLikeSecretValue(value: string, minLength = 10): boolean {
    if (!value || isOwnMaskPlaceholder(value)) return false;
    if (STRONG_SECRET_PREFIX.test(value)) return true;

    // 第 2 关：代码表达式 / 属性路径 / 模板插值 / 环境变量引用
    if (/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)+$/.test(value)) return false;
    if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\(/.test(value) || /^[A-Za-z_$][\w$]*\[[^\]]+\]/.test(value)) return false;
    if (/\$\{[^}]*\}|\{\{[^}]*\}\}/.test(value)) return false;
    if (/^<[^>\s]+>$/.test(value) || value.startsWith('$env:') || value.startsWith('$ENV:')) return false;

    // 第 3 关：占位字面量黑名单与自述占位模板
    const lower = value.toLowerCase();
    if (SECRET_BLACKLIST.has(lower)) return false;
    if (/^[xX*_.-]{8,}$/.test(value)) return false;
    if (/^(your[-_].+|my[-_]?(api[-_]?)?key|.*[-_](here|placeholder|redacted)|(placeholder|dummy|example|sample)[-_].+)$/i.test(value)) return false;

    // 第 4 关：长度与字符多样性
    if (value.length < minLength) return false;
    const hasDigit = /\d/.test(value);
    const hasLetter = /[A-Za-z]/.test(value);
    if (/\s/.test(value) && !hasDigit) return false;
    if (!((hasDigit && hasLetter) || /[-_+/=.~]/.test(value))) return false;
    return true;
}

// ---------- 正则常量（局部 lastIndex 或 matchAll，绝不共享可变 lastIndex） ----------

const RE_PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const RE_KEY_PREFIX = /(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{15,}|AKIA[0-9A-Z]{16}|LTAI[A-Za-z0-9]{12,20}|AKID[A-Za-z0-9]{13,32}|xox[baprs]-[A-Za-z0-9-]{10,})(?![A-Za-z0-9])/g;
const RE_PASSWORD_HASH = /\$2[aby]\$\d{2}\$[A-Za-z0-9./]{53}|\$argon2(?:id|i|d)\$[^\s"']+/g;
const RE_JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const KEY_NAMES = 'api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|secret[_-]?key|access[_-]?key|secretid|secret[_-]?id|api[_-]?secret|private[_-]?key|mnemonic|authorization';
const RE_SECRET_KV = new RegExp(
    `(?<![A-Za-z0-9_-])(?<![?&])(?:${KEY_NAMES})(?![A-Za-z0-9_-])\\s*[:=]\\s*(?:"([^"\\r\\n]{8,})"|'([^'\\r\\n]{8,})'|([^\\s"',;\`#]{8,}))`,
    'gid',
);
const RE_BEARER = /\bBearer[ \t]+([A-Za-z0-9._~+/=-]{12,})/gd;
const RE_DSN = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:/@\s]+:)([^@/\s]{4,})(@)/gd;

const RE_COOKIE_HEADER = /(?:^|[\s{"'])(?:Cookie|Set-Cookie)\s*[:=]\s*([^\r\n}]{8,})/gimd;
const RE_COOKIE_PAIR = /([^;=\s]+)\s*=\s*([^;]+)/gd;
const RE_COOKIE_STANDALONE = /(?<![A-Za-z0-9])(?:sessionid|session_id|PHPSESSID|JSESSIONID)\s*=\s*([^\s;"',]{8,})/gid;
const RE_COOKIE_KEY = /(?:session|sess|sid|token|auth|csrf|jwt|sso|ticket)/i;

const RE_WEBHOOK_FIXED: readonly {re: RegExp; group: number}[] = [
    {re: /https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/([a-zA-Z0-9-]{16,})/gd, group: 1},
    {re: /qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=([a-zA-Z0-9-]{16,})/gd, group: 1},
    {re: /oapi\.dingtalk\.com\/robot\/send\?access_token=([a-zA-Z0-9]{32,})/gd, group: 1},
    {re: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/([A-Za-z0-9]{20,})/gd, group: 1},
];
const RE_WEBHOOK_QUERY = /[?&](access_token|api_key|apikey|auth_token|password|signature|x-amz-signature|x-amz-security-token|token)=([^&#\s]{6,})/gd;

const RE_ID_CARD = /(?<![0-9A-Za-z])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[0-9Xx](?![0-9A-Za-z])/g;
const RE_BANK_CARD = /(?<!\d)(?:\d[ -]?){15,18}\d(?!\d)/g;
const RE_PHONE = /(?<!\d)(?:\+?86[- ]?)?1[3-9]\d[- ]?\d{4}[- ]?\d{4}(?!\d)/g;
const RE_EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g;

const RE_ADDRESS = /(?:地址|住址|收货(?:地址)?|快递到|户籍地|联系地址|address)\s*[:：]?\s*((?:[一-龥]{2,}(?:省|自治区))?(?:[一-龥]{2,}(?:市|自治州|地区))[一-龥]{0,8}(?:区|县|旗)?[一-龥\d]{1,12}(?:路|街|大道|巷|弄|小区|大厦|广场)[一-龥\d\-号栋单元室座楼层]{1,24})/gid;
const RE_ADDRESS_KEEP = /^((?:[一-龥]{2,}(?:省|自治区))?(?:[一-龥]{2,}(?:市|自治州|地区))(?:[一-龥]{1,8}(?:区|县|旗))?)/;

const RE_USERNAME = /(?:[A-Za-z]:\\Users\\|\/Users\/|\/home\/)([A-Za-z0-9._-]{1,32})(?=[\\/])/gd;
const USERNAME_WHITELIST = new Set([
    'public', 'default', 'default user', 'all users', 'administrator', 'admin',
    'nobody', 'root', 'user', 'test', 'username', 'your-username', 'xxx', '.', '..',
]);

const RE_USCC = /(?<![0-9A-Z])9[1-9][0-9A-HJ-NP-RTUWXY]{16}(?![0-9A-Z])/g;
const RE_USCC_ANCHORED = /(?:信用代码|税号|纳税人识别号)[\s:：]*([0-9A-HJ-NP-RTUWXY]{18})/gd;
const RE_IBAN = /(?<![A-Z0-9])[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?(?![A-Z0-9])/g;
const RE_PASSPORT_ANCHOR = /(?:护照|passport)[^0-9A-Za-z\r\n]{0,12}\s*((?:E\d{8}|[A-Z]\d{7,8}))(?![0-9A-Za-z])/gid;

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function groupRange(match: RegExpExecArray, groupIndex: number): {start: number; end: number} | null {
    const indices = (match as unknown as {indices?: Array<[number, number] | undefined>}).indices;
    const span = indices?.[groupIndex];
    if (span) return {start: span[0], end: span[1]};
    const g = match[groupIndex];
    if (g == null) return null;
    const base = match.index ?? 0;
    const at = match[0].indexOf(g);
    if (at < 0) return null;
    return {start: base + at, end: base + at + g.length};
}

function overlapsAccepted(start: number, end: number, accepted: Candidate[]): boolean {
    let lo = 0;
    let hi = accepted.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const item = accepted[mid];
        if (end <= item.start) hi = mid - 1;
        else if (start >= item.end) lo = mid + 1;
        else return true;
    }
    return false;
}

function insertSorted(item: Candidate, sorted: Candidate[]): void {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (sorted[mid].start < item.start) lo = mid + 1;
        else hi = mid;
    }
    sorted.splice(lo, 0, item);
}

function makeMasked(kind: PrivacyKind, raw: string, style: PrivacyStyle): string {
    if (kind === 'private_key' || kind === 'api_key') return ''; // 由编号分配器填充
    if (style === 'placeholder') return ''; // 非令牌型在 placeholder 下也走编号
    switch (kind) {
        case 'phone': {
            const prefix = raw.startsWith('+86') ? '+86 ' : /^86/.test(raw) ? '86 ' : '';
            const digits = raw.replace(/^\+?86[- ]?/, '').replace(/[- ]/g, '');
            return `${prefix}${digits.slice(0, 3)}****${digits.slice(-4)}`;
        }
        case 'id_card':
            return `${raw.slice(0, 3)}${'*'.repeat(11)}${raw.slice(-4).toUpperCase()}`;
        case 'bank_card': {
            const digits = raw.replace(/[- ]/g, '');
            return `${digits.slice(0, 4)}********${digits.slice(-4)}`;
        }
        case 'email': {
            const at = raw.indexOf('@');
            return `${raw.slice(0, 1)}***@${raw.slice(at + 1)}`;
        }
        case 'address': {
            const m = RE_ADDRESS_KEEP.exec(raw);
            return `${m ? m[1] : raw.slice(0, 6)}****`;
        }
        case 'credit_code':
            return `${raw.slice(0, 4)}${'*'.repeat(10)}${raw.slice(-4)}`;
        case 'passport':
            return `${raw.slice(0, 2)}****${raw.slice(-3)}`;
        case 'iban': {
            const compact = raw.replace(/ /g, '');
            return `${compact.slice(0, 4)} **** … ${compact.slice(-4)}`;
        }
        default:
            return '';
    }
}

/** 自定义词合并正则按 (长度降序) 缓存，避免每次输入预览重编译。 */
let cachedWordsKey = '';
let cachedWordsRe: RegExp | null = null;

function getCustomWordsRegex(words: readonly string[]): RegExp | null {
    const clean = words.filter(w => typeof w === 'string' && customWordCodePoints(w) >= 2).slice(0, 100);
    if (!clean.length) return null;
    const sorted = [...new Set(clean)].sort((a, b) => customWordCodePoints(b) - customWordCodePoints(a));
    const key = sorted.join('');
    if (key !== cachedWordsKey || !cachedWordsRe) {
        cachedWordsKey = key;
        cachedWordsRe = new RegExp(sorted.map(escapeRegExp).join('|'), 'g');
    }
    cachedWordsRe.lastIndex = 0;
    return cachedWordsRe;
}

function collectCandidates(input: string, opts: RedactOptions): Candidate[] {
    const out: Candidate[] = [];
    const disabled = opts.disabledKinds;
    const off = (kind: PrivacyKind) => disabled?.has(kind) === true;
    const push = (start: number, end: number, kind: PrivacyKind, priority = PRIORITY[kind]) => {
        if (end > start) out.push({start, end, kind, priority});
    };

    if (!off('private_key')) {
        for (const m of input.matchAll(RE_PRIVATE_KEY)) push(m.index, m.index + m[0].length, 'private_key');
    }

    if (!off('api_key')) {
        for (const m of input.matchAll(RE_KEY_PREFIX)) push(m.index, m.index + m[0].length, 'api_key');
        for (const m of input.matchAll(RE_PASSWORD_HASH)) push(m.index, m.index + m[0].length, 'api_key', 96);
        for (const m of input.matchAll(RE_JWT)) push(m.index, m.index + m[0].length, 'api_key');
        for (const m of input.matchAll(RE_SECRET_KV)) {
            for (let g = 1; g <= 3; g++) {
                const val = m[g];
                if (val == null) continue;
                const range = groupRange(m, g);
                if (range && looksLikeSecretValue(val, g === 3 ? 12 : 10)) push(range.start, range.end, 'api_key');
                break;
            }
        }
        for (const m of input.matchAll(RE_BEARER)) {
            const val = m[1];
            const range = groupRange(m, 1);
            if (range && looksLikeSecretValue(val, 12)) push(range.start, range.end, 'api_key');
        }
        for (const m of input.matchAll(RE_DSN)) {
            const val = m[2];
            const range = groupRange(m, 2);
            if (range && looksLikeSecretValue(val, 4)) push(range.start, range.end, 'api_key');
        }
    }

    if (!off('webhook')) {
        for (const {re, group} of RE_WEBHOOK_FIXED) {
            for (const m of input.matchAll(re)) {
                const range = groupRange(m, group);
                if (range) push(range.start, range.end, 'webhook');
            }
        }
        for (const m of input.matchAll(RE_WEBHOOK_QUERY)) {
            const val = m[2];
            const range = groupRange(m, 2);
            if (range && looksLikeSecretValue(val, 6)) push(range.start, range.end, 'webhook');
        }
    }

    if (!off('cookie')) {
        for (const m of input.matchAll(RE_COOKIE_HEADER)) {
            const cookieRange = groupRange(m, 1);
            if (!cookieRange) continue;
            const cookieStr = input.slice(cookieRange.start, cookieRange.end);
            for (const cm of cookieStr.matchAll(RE_COOKIE_PAIR)) {
                const vr = groupRange(cm, 2);
                if (!vr) continue;
                const key = cm[1];
                const rawVal = cm[2];
                const val = rawVal.trim();
                const trimOffset = rawVal.length - rawVal.trimStart().length;
                const start = cookieRange.start + vr.start + trimOffset;
                const end = start + val.length;
                if (!val || val.startsWith('"') || val.startsWith("'")) continue;
                const keyOk = RE_COOKIE_KEY.test(key) && val.length >= 6 && looksLikeSecretValue(val, 6);
                const lenOk = val.length >= 16 && looksLikeSecretValue(val, 16);
                if (keyOk || lenOk) push(start, end, 'cookie');
            }
        }
        for (const m of input.matchAll(RE_COOKIE_STANDALONE)) {
            const val = m[1];
            const range = groupRange(m, 1);
            if (range && looksLikeSecretValue(val, 8)) push(range.start, range.end, 'cookie');
        }
    }

    if (!off('id_card')) {
        for (const m of input.matchAll(RE_ID_CARD)) {
            if (isValidIdCard(m[0])) push(m.index, m.index + m[0].length, 'id_card');
        }
    }

    if (!off('custom')) {
        const re = getCustomWordsRegex(opts.customWords || []);
        if (re) {
            re.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = re.exec(input)) !== null) {
                push(m.index, m.index + m[0].length, 'custom');
                if (m[0].length === 0) re.lastIndex++;
            }
        }
    }

    if (!off('credit_code')) {
        for (const m of input.matchAll(RE_USCC)) {
            if (isValidUscc(m[0])) push(m.index, m.index + m[0].length, 'credit_code');
        }
        for (const m of input.matchAll(RE_USCC_ANCHORED)) {
            const val = m[1];
            const range = groupRange(m, 1);
            if (range && isValidUscc(val)) push(range.start, range.end, 'credit_code');
        }
    }

    if (!off('iban')) {
        for (const m of input.matchAll(RE_IBAN)) {
            const compact = m[0].replace(/ /g, '');
            if (compact.length >= 15 && passesIbanMod97(compact)) push(m.index, m.index + m[0].length, 'iban');
        }
    }

    if (!off('bank_card')) {
        for (const m of input.matchAll(RE_BANK_CARD)) {
            const digits = m[0].replace(/[- ]/g, '');
            if (digits.length < 16 || digits.length > 19) continue;
            if (isTrivialDigitSequence(digits)) continue;
            if (passesLuhn(digits)) push(m.index, m.index + m[0].length, 'bank_card');
        }
    }

    if (!off('phone')) {
        for (const m of input.matchAll(RE_PHONE)) {
            const norm = m[0].replace(/^\+?86[- ]?/, '').replace(/[- ]/g, '');
            if (/^1[3-9]\d{9}$/.test(norm)) push(m.index, m.index + m[0].length, 'phone');
        }
    }

    if (!off('email')) {
        for (const m of input.matchAll(RE_EMAIL)) push(m.index, m.index + m[0].length, 'email');
    }

    if (!off('passport')) {
        for (const m of input.matchAll(RE_PASSPORT_ANCHOR)) {
            const range = groupRange(m, 1);
            if (range) push(range.start, range.end, 'passport');
        }
    }

    if (!off('username')) {
        for (const m of input.matchAll(RE_USERNAME)) {
            const name = m[1];
            if (USERNAME_WHITELIST.has(name.toLowerCase())) continue;
            const range = groupRange(m, 1);
            if (range) push(range.start, range.end, 'username');
        }
    }

    if (!off('address')) {
        for (const m of input.matchAll(RE_ADDRESS)) {
            const range = groupRange(m, 1);
            if (range) push(range.start, range.end, 'address');
        }
    }

    return out;
}

const EMPTY_RESULT = (text: string): RedactResult => ({text, count: 0, exemptedCount: 0, byKind: {}, pairs: []});

export function redactPrivacyText(input: string, opts: RedactOptions = {}): RedactResult {
    if (!input || typeof input !== 'string') return EMPTY_RESULT(input || '');
    const style: PrivacyStyle = opts.style === 'placeholder' ? 'placeholder' : 'smart';
    const candidates = collectCandidates(input, opts);
    if (!candidates.length) return EMPTY_RESULT(input);

    // 区间冲突消解：priority 降序 → 区间长度降序；接受后按 start 有序维护
    candidates.sort((a, b) => b.priority - a.priority || (b.end - b.start) - (a.end - a.start) || a.start - b.start);
    const accepted: Candidate[] = [];
    for (const c of candidates) {
        if (!overlapsAccepted(c.start, c.end, accepted)) insertSorted(c, accepted);
    }

    const tokenMap = opts.tokenMap;
    const maskedToRaw = opts.maskedToRaw || new Map<string, string>();
    // 碰撞检测表先回填已有 tokenMap，保证跨轮编号不与既有掩码冲突
    if (tokenMap && tokenMap.size) {
        for (const [k, v] of tokenMap) if (!maskedToRaw.has(v)) maskedToRaw.set(v, k);
    }

    const nextNumByPrefix = new Map<string, number>();
    const allocToken = (prefix: string, raw: string): string => {
        let next = nextNumByPrefix.get(prefix) || 0;
        let candidate = '';
        while (true) {
            next++;
            candidate = `[${prefix}_${next}]`;
            const owner = maskedToRaw.get(candidate);
            if (owner === undefined || owner === raw) break;
        }
        nextNumByPrefix.set(prefix, next);
        maskedToRaw.set(candidate, raw);
        return candidate;
    };

    const resolveMasked = (kind: PrivacyKind, raw: string): string => {
        if (tokenMap && tokenMap.has(raw)) return tokenMap.get(raw)!;
        let masked = makeMasked(kind, raw, style);
        if (!masked) masked = allocToken(TOKEN_PREFIX[kind], raw);
        else if (TOKEN_ONLY_IN_SMART.has(kind)) masked = allocToken(TOKEN_PREFIX[kind], raw);
        else {
            const existingOwner = maskedToRaw.get(masked);
            if (existingOwner !== undefined && existingOwner !== raw) {
                // 碰撞：升级为编号占位保证模型不把两个不同值当成同一个
                masked = allocToken(TOKEN_PREFIX[kind], raw);
            } else {
                maskedToRaw.set(masked, raw);
            }
        }
        if (tokenMap) tokenMap.set(raw, masked);
        return masked;
    };

    const parts: string[] = [];
    let cursor = 0;
    let count = 0;
    let exemptedCount = 0;
    const byKind: Partial<Record<PrivacyKind, number>> = {};
    const pairs: PrivacyPair[] = [];
    const seenRaw = new Set<string>();

    for (const item of accepted) {
        const raw = input.slice(item.start, item.end);
        if (opts.exemptValues?.has(raw)) {
            exemptedCount++;
            continue;
        }
        const masked = resolveMasked(item.kind, raw);
        parts.push(input.slice(cursor, item.start), masked);
        cursor = item.end;
        count++;
        byKind[item.kind] = (byKind[item.kind] || 0) + 1;
        if (!seenRaw.has(raw)) {
            seenRaw.add(raw);
            pairs.push({kind: item.kind, raw, masked});
        }
    }

    if (count === 0) return {text: input, count: 0, exemptedCount, byKind: {}, pairs: []};
    parts.push(input.slice(cursor));
    return {text: parts.join(''), count, exemptedCount, byKind, pairs};
}

/** 工具调用 arguments JSON 字符串递归脱敏：只改字符串 value，不动 key / id / name。 */
export function redactToolArgumentsJson(argumentsText: string, opts: RedactOptions): string {
    if (typeof argumentsText !== 'string' || !argumentsText) return argumentsText;
    try {
        const parsed = JSON.parse(argumentsText);
        let changed = false;
        const walk = (node: unknown): unknown => {
            if (typeof node === 'string') {
                const r = redactPrivacyText(node, opts);
                if (r.text !== node) changed = true;
                return r.text;
            }
            if (Array.isArray(node)) return node.map(walk);
            if (node && typeof node === 'object') {
                const out: Record<string, unknown> = {};
                for (const [k, v] of Object.entries(node as Record<string, unknown>)) out[k] = walk(v);
                return out;
            }
            return node;
        };
        const next = walk(parsed);
        return changed ? JSON.stringify(next) : argumentsText;
    } catch {
        return redactPrivacyText(argumentsText, opts).text;
    }
}

/**
 * 用已记录的 pairs 在本地原文上重放脱敏（用于「发送预览 ›」，不依赖当前规则版本）。
 * opts.exemptRaws 支持对照浮层里「本条不掩码」临时把某原值从预览中排除（不影响已发出的历史事实）。
 */
export function previewMaskedFromPairs(
    content: string,
    pairs: ReadonlyArray<{raw: string; masked: string}>,
    opts?: {exemptRaws?: ReadonlySet<string>},
): string {
    if (!content || !pairs?.length) return content;
    const spans: Array<{start: number; end: number; masked: string}> = [];
    const sortedPairs = [...pairs]
        .filter(p => p && typeof p.raw === 'string' && p.raw && !opts?.exemptRaws?.has(p.raw))
        .sort((a, b) => b.raw.length - a.raw.length);

    for (const p of sortedPairs) {
        let from = 0;
        while (from <= content.length - p.raw.length) {
            const idx = content.indexOf(p.raw, from);
            if (idx < 0) break;
            const end = idx + p.raw.length;
            const conflict = spans.some(s => idx < s.end && end > s.start);
            if (!conflict) {
                spans.push({start: idx, end, masked: p.masked});
                spans.sort((a, b) => a.start - b.start);
            }
            from = end;
        }
    }
    if (!spans.length) return content;
    spans.sort((a, b) => a.start - b.start);
    const parts: string[] = [];
    let cursor = 0;
    for (const s of spans) {
        parts.push(content.slice(cursor, s.start), s.masked);
        cursor = s.end;
    }
    parts.push(content.slice(cursor));
    return parts.join('');
}

export type MessagePrivacyInfo = {
    mode: 'masked' | 'raw';
    by: 'session' | 'account' | 'both';
    level: PrivacyLevel;
    count: number;
    byKind: Partial<Record<string, number>>;
    pairs: Array<{kind: string; raw: string; masked: string}>;
    pairsTruncated?: boolean;
    omittedMedia?: number;
    rotated?: boolean;
};

export function normalizeMessagePrivacyInfo(raw: unknown): MessagePrivacyInfo | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const obj = raw as Record<string, unknown>;
    const mode = obj.mode === 'raw' ? 'raw' : obj.mode === 'masked' ? 'masked' : null;
    if (!mode) return undefined;
    const by = obj.by === 'account' || obj.by === 'both' ? obj.by : 'session';
    const count = Number.isFinite(obj.count) && Number(obj.count) >= 0 ? Math.floor(Number(obj.count)) : 0;
    const omittedMedia = Number.isFinite(obj.omittedMedia) && Number(obj.omittedMedia) > 0 ? Math.floor(Number(obj.omittedMedia)) : 0;
    if (count === 0 && omittedMedia === 0 && mode !== 'raw') return undefined;

    const byKind: Partial<Record<string, number>> = {};
    if (obj.byKind && typeof obj.byKind === 'object' && !Array.isArray(obj.byKind)) {
        for (const [k, v] of Object.entries(obj.byKind as Record<string, unknown>)) {
            if (Number.isFinite(v) && Number(v) > 0) byKind[k] = Math.floor(Number(v));
        }
    }

    const pairs: Array<{kind: string; raw: string; masked: string}> = [];
    let truncated = obj.pairsTruncated === true;
    if (Array.isArray(obj.pairs)) {
        for (const item of obj.pairs) {
            if (!item || typeof item !== 'object') continue;
            const p = item as Record<string, unknown>;
            if (typeof p.raw !== 'string' || typeof p.masked !== 'string' || !p.raw) continue;
            if (p.raw.length > 500 || p.masked.length > 500) continue;
            if (pairs.length >= 50) {
                truncated = true;
                break;
            }
            pairs.push({kind: typeof p.kind === 'string' ? p.kind : 'custom', raw: p.raw, masked: p.masked});
        }
    }

    return {
        mode,
        by,
        level: normalizePrivacyLevel(obj.level, 'l2'),
        count,
        byKind,
        pairs,
        ...(truncated ? {pairsTruncated: true} : {}),
        ...(omittedMedia ? {omittedMedia} : {}),
        ...(obj.rotated === true ? {rotated: true} : {}),
    };
}

/** 把 byKind 按类别优先级整理成「手机号 ×1、API Key ×1」短文案（最多前 3 类）。 */
export function formatPrivacyByKindSummary(byKind: Partial<Record<string, number>>, maxKinds = 3): string {
    const ordered: Array<{label: string; n: number}> = [];
    for (const meta of PRIVACY_KIND_META) {
        const n = byKind[meta.kind] || 0;
        if (n > 0) ordered.push({label: meta.shortLabel, n});
    }
    for (const [k, n] of Object.entries(byKind)) {
        if (!PRIVACY_KIND_META.some(m => m.kind === k) && (n || 0) > 0) ordered.push({label: k, n: n!});
    }
    const head = ordered.slice(0, maxKinds).map(x => `${x.label} ×${x.n}`).join('、');
    return ordered.length > maxKinds ? `${head} 等` : head;
}
