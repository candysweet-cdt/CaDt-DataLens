// model-catalog-validator.ts：模型目录 v2 的全量校验器（纯逻辑，无运行时依赖）。
// 校验范围覆盖 docs/unfinished-plans/model-catalog-v2.schema.json：未知字段、非法枚举、
// 空 ID、悬空 profile 引用、重复 JSON 键（原文分词阶段检查，不依赖 JSON.parse 后的对象）、
// 档位重复/逆序与 limits 范围。`$schema` 只检查类型，不做任何网络加载。
// 校验通过产出深冻结的只读快照；错误带路径、原因与（已知时的）条目 ID。

export const CATALOG_V2_EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type CatalogEffortLevel = typeof CATALOG_V2_EFFORT_LEVELS[number];
export const CATALOG_V2_CHAT_OFF = ['thinking.disabled', 'enable_thinking.false', 'effort.none', 'forbidden'] as const;
export type CatalogChatOff = typeof CATALOG_V2_CHAT_OFF[number];
export const CATALOG_V2_RESPONSES_OFF = ['effort.none', 'forbidden'] as const;
export type CatalogResponsesOff = typeof CATALOG_V2_RESPONSES_OFF[number];
export const CATALOG_V2_ANTHROPIC_OFF = ['thinking.disabled', 'forbidden'] as const;
export type CatalogAnthropicOff = typeof CATALOG_V2_ANTHROPIC_OFF[number];

export type CatalogChatControl = {
    readonly effort?: boolean | readonly CatalogEffortLevel[];
    readonly off?: CatalogChatOff;
};
export type CatalogResponsesControl = {
    readonly effort?: boolean | readonly CatalogEffortLevel[];
    readonly off?: CatalogResponsesOff;
};
export type CatalogAnthropicControl = {
    readonly thinking?: boolean;
    readonly budget?: boolean;
    readonly off?: CatalogAnthropicOff;
};
export type CatalogProfileV2 = {
    readonly openai?: CatalogChatControl;
    readonly responses?: CatalogResponsesControl;
    readonly anthropic?: CatalogAnthropicControl;
};
export type CatalogLimitsV2 = {
    readonly context?: number;
    readonly output?: number;
};
export type CatalogInputV2 = {
    readonly text?: boolean;
    readonly image?: boolean;
    readonly video?: boolean;
    readonly audio?: boolean;
};
export type CatalogModelV2 = {
    readonly id: string;
    readonly vendor?: string;
    readonly platform?: string;
    readonly label?: string;
    readonly preview?: boolean;
    readonly aliases?: readonly string[];
    readonly profile?: string;
    readonly limits?: CatalogLimitsV2;
    readonly input?: CatalogInputV2;
};
export type ModelCatalogV2 = {
    readonly $schema?: string;
    readonly schemaVersion: 2;
    readonly revision: number;
    readonly source: string;
    readonly profiles: Readonly<Record<string, CatalogProfileV2>>;
    readonly models: readonly CatalogModelV2[];
};

export type CatalogValidationError = {
    path: string;
    reason: string;
    id?: string;
};

export type CatalogValidationResult =
    | {ok: true; catalog: ModelCatalogV2; errors: []}
    | {ok: false; catalog: null; errors: CatalogValidationError[]};

// 与 schema 一致的范围（不与 ai-config-model 共用常量，避免后者的消费者反向依赖这里）。
export const CATALOG_V2_CONTEXT_MIN = 2048;
export const CATALOG_V2_CONTEXT_MAX = 8388608;
export const CATALOG_V2_OUTPUT_MIN = 1;
export const CATALOG_V2_OUTPUT_MAX = 2097152;
export const CATALOG_V2_REVISION_MAX = 9007199254740991;

const NAME_RE = /^\S(?:.*\S)?$/;
const TOP_KEYS = new Set(['$schema', 'schemaVersion', 'revision', 'source', 'profiles', 'models']);
const MODEL_KEYS = new Set(['id', 'vendor', 'platform', 'label', 'preview', 'aliases', 'profile', 'limits', 'input']);
const PROFILE_KEYS = new Set(['openai', 'responses', 'anthropic']);
const CHAT_KEYS = new Set(['effort', 'off']);
const ANTHROPIC_KEYS = new Set(['thinking', 'budget', 'off']);
const INPUT_KEYS = new Set(['text', 'image', 'video', 'audio']);
const LIMIT_KEYS = new Set(['context', 'output']);
const EFFORT_RANK = new Map<string, number>(CATALOG_V2_EFFORT_LEVELS.map((level, index) => [level, index]));

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isName(value: unknown): value is string {
    return typeof value === 'string' && NAME_RE.test(value);
}

function isIntInRange(value: unknown, min: number, max: number): boolean {
    return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function joinPath(base: string, key: string): string {
    return /^[A-Za-z_$][\w$-]*$/.test(key) ? (base ? base + '.' + key : key) : base + '[' + JSON.stringify(key) + ']';
}

function modelIdOf(raw: unknown): string | undefined {
    if (isPlainObject(raw) && typeof raw.id === 'string' && raw.id.trim()) return raw.id;
    return undefined;
}

// ---------- 原文分词阶段的重复键检查 ----------

type JsonToken = {type: 'string'; value: string} | {type: 'punct'; value: string} | {type: 'atom'; value: string};

class JsonScanError extends Error {}

function tokenizeJson(text: string): JsonToken[] {
    const tokens: JsonToken[] = [];
    let i = 0;
    const n = text.length;
    while (i < n) {
        const ch = text[i];
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
            i += 1;
            continue;
        }
        if (ch === '{' || ch === '}' || ch === '[' || ch === ']' || ch === ':' || ch === ',') {
            tokens.push({type: 'punct', value: ch});
            i += 1;
            continue;
        }
        if (ch === '"') {
            let j = i + 1;
            let closed = false;
            while (j < n) {
                const c = text[j];
                if (c === '\\') {
                    j += 2;
                    continue;
                }
                if (c === '"') {
                    closed = true;
                    j += 1;
                    break;
                }
                j += 1;
            }
            if (!closed) throw new JsonScanError('JSON 字符串未闭合');
            const rawToken = text.slice(i, j);
            let decoded = '';
            try {
                decoded = JSON.parse(rawToken) as string;
            } catch (e) {
                throw new JsonScanError('JSON 字符串转义非法');
            }
            tokens.push({type: 'string', value: decoded});
            i = j;
            continue;
        }
        let j = i;
        while (j < n && !' \t\n\r{}[],:"'.includes(text[j]!)) j += 1;
        if (j === i) throw new JsonScanError('非法 JSON 字符');
        const atom = text.slice(i, j);
        if (!/^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)$/.test(atom)) {
            throw new JsonScanError('非法 JSON 字面量：' + atom.slice(0, 16));
        }
        tokens.push({type: 'atom', value: atom});
        i = j;
    }
    return tokens;
}

/**
 * 扫描 JSON 原文的重复键（分词后按对象键集合检查）。
 * 返回错误列表；语法无法分词时返回一条 path='' 的语法错误。
 */
export function findDuplicateJsonKeys(text: string): CatalogValidationError[] {
    const errors: CatalogValidationError[] = [];
    if (typeof text !== 'string') return errors;
    let tokens: JsonToken[];
    try {
        tokens = tokenizeJson(text);
    } catch (e) {
        return [{path: '', reason: (e as Error).message || 'JSON 原文无法分词'}];
    }
    let pos = 0;
    const peek = (): JsonToken | undefined => tokens[pos];
    const isPunct = (token: JsonToken | undefined, value: string): boolean =>
        !!token && token.type === 'punct' && token.value === value;

    function walkValue(path: string): void {
        const token = peek();
        if (!token) throw new JsonScanError('意外的 JSON 结尾');
        if (isPunct(token, '{')) {
            pos += 1;
            walkObject(path);
            return;
        }
        if (isPunct(token, '[')) {
            pos += 1;
            walkArray(path);
            return;
        }
        if (isPunct(token, '}') || isPunct(token, ']') || isPunct(token, ',') || isPunct(token, ':')) {
            throw new JsonScanError('意外的 JSON 标点：' + (token as {value: string}).value);
        }
        pos += 1;
    }

    function walkObject(path: string): void {
        const keys = new Set<string>();
        if (isPunct(peek(), '}')) {
            pos += 1;
            return;
        }
        while (true) {
            const keyToken = peek();
            if (!keyToken || keyToken.type !== 'string') throw new JsonScanError('对象键必须是字符串');
            pos += 1;
            const key = keyToken.value;
            const keyPath = joinPath(path, key);
            if (keys.has(key)) {
                errors.push({path: keyPath, reason: '重复的 JSON 键：' + key});
            }
            keys.add(key);
            if (!isPunct(peek(), ':')) throw new JsonScanError('对象键后缺少冒号');
            pos += 1;
            walkValue(keyPath);
            if (isPunct(peek(), ',')) {
                pos += 1;
                continue;
            }
            if (isPunct(peek(), '}')) {
                pos += 1;
                return;
            }
            throw new JsonScanError('对象成员之间缺少逗号');
        }
    }

    function walkArray(path: string): void {
        if (isPunct(peek(), ']')) {
            pos += 1;
            return;
        }
        let index = 0;
        while (true) {
            walkValue(path ? path + '[' + index + ']' : '[' + index + ']');
            index += 1;
            if (isPunct(peek(), ',')) {
                pos += 1;
                continue;
            }
            if (isPunct(peek(), ']')) {
                pos += 1;
                return;
            }
            throw new JsonScanError('数组元素之间缺少逗号');
        }
    }

    try {
        walkValue('');
        if (pos < tokens.length) throw new JsonScanError('JSON 末尾存在多余内容');
    } catch (e) {
        errors.push({path: '', reason: (e as Error).message || 'JSON 语法错误'});
    }
    return errors;
}

// ---------- 结构校验 ----------

function validateEffort(value: unknown, path: string, id: string | undefined, fail: (path: string, reason: string, id?: string) => void): void {
    if (typeof value === 'boolean') return;
    if (!Array.isArray(value)) {
        fail(path, 'effort 必须是布尔值或档位数组', id);
        return;
    }
    if (!value.length) {
        fail(path, 'effort 数组不能为空', id);
        return;
    }
    const seen = new Set<string>();
    let lastRank = -1;
    let ordered = true;
    for (let i = 0; i < value.length; i += 1) {
        const item = value[i];
        const itemPath = path + '[' + i + ']';
        if (typeof item !== 'string' || !EFFORT_RANK.has(item)) {
            fail(itemPath, '非法档位：' + String(item), id);
            ordered = false;
            continue;
        }
        if (seen.has(item)) {
            fail(itemPath, '档位重复：' + item, id);
            continue;
        }
        seen.add(item);
        const rank = EFFORT_RANK.get(item)!;
        if (rank <= lastRank) ordered = false;
        lastRank = rank;
    }
    if (!ordered) fail(path, '档位必须按 minimal→low→medium→high→xhigh→max 升序排列且不重复', id);
}

function validateChatBlock(
    raw: Record<string, unknown>,
    protocol: 'openai' | 'responses',
    path: string,
    id: string | undefined,
    fail: (path: string, reason: string, id?: string) => void,
): void {
    if (!Object.keys(raw).length) {
        fail(path, protocol + ' 协议块不能为空', id);
        return;
    }
    for (const key of Object.keys(raw)) {
        if (!CHAT_KEYS.has(key)) fail(joinPath(path, key), '未知字段：' + key, id);
    }
    if ('effort' in raw) validateEffort(raw.effort, joinPath(path, 'effort'), id, fail);
    if ('off' in raw) {
        const allowed: readonly string[] = protocol === 'responses' ? CATALOG_V2_RESPONSES_OFF : CATALOG_V2_CHAT_OFF;
        if (typeof raw.off !== 'string' || !allowed.includes(raw.off)) {
            fail(joinPath(path, 'off'), protocol + ' 协议不支持关闭方式：' + String(raw.off), id);
        } else if (raw.off === 'effort.none') {
            if (!('effort' in raw) || raw.effort === false) {
                fail(joinPath(path, 'off'), 'off=effort.none 要求声明 effort 且不能为 false', id);
            }
        }
    }
}

function validateAnthropicBlock(
    raw: Record<string, unknown>,
    path: string,
    id: string | undefined,
    fail: (path: string, reason: string, id?: string) => void,
): void {
    if (!Object.keys(raw).length) {
        fail(path, 'anthropic 协议块不能为空', id);
        return;
    }
    for (const key of Object.keys(raw)) {
        if (!ANTHROPIC_KEYS.has(key)) fail(joinPath(path, key), '未知字段：' + key, id);
    }
    if ('thinking' in raw && typeof raw.thinking !== 'boolean') {
        fail(joinPath(path, 'thinking'), 'thinking 必须是布尔值', id);
    }
    if ('budget' in raw && typeof raw.budget !== 'boolean') {
        fail(joinPath(path, 'budget'), 'budget 必须是布尔值', id);
    }
    if ('off' in raw && (typeof raw.off !== 'string' || !(CATALOG_V2_ANTHROPIC_OFF as readonly string[]).includes(raw.off))) {
        fail(joinPath(path, 'off'), 'anthropic 协议不支持关闭方式：' + String(raw.off), id);
    }
    if (raw.thinking === false && Object.keys(raw).length > 1) {
        fail(path, 'thinking=false 的 anthropic 块不能再声明其它字段', id);
    }
}

type FailFn = (path: string, reason: string, id?: string) => void;

function validateRootFields(raw: Record<string, unknown>, fail: FailFn): void {
    for (const key of Object.keys(raw)) {
        if (!TOP_KEYS.has(key)) fail(key, '未知的顶层字段：' + key);
    }
    if ('$schema' in raw && typeof raw.$schema !== 'string') fail('$schema', '$schema 必须是字符串');
    if (raw.schemaVersion !== 2) fail('schemaVersion', 'schemaVersion 必须为 2');
    if (!isIntInRange(raw.revision, 1, CATALOG_V2_REVISION_MAX)) {
        fail('revision', 'revision 必须是 1..9007199254740991 的整数');
    }
    if (!isName(raw.source)) fail('source', 'source 必须是非空字符串且首尾不能有空白');
}

function validateProfileBlock(profile: Record<string, unknown>, base: string, fail: FailFn): void {
    for (const protocol of Object.keys(profile)) {
        const protocolPath = joinPath(base, protocol);
        if (protocol === 'openai' || protocol === 'responses') {
            if (!isPlainObject(profile[protocol])) {
                fail(protocolPath, protocol + ' 协议块必须是对象');
                continue;
            }
            validateChatBlock(profile[protocol] as Record<string, unknown>, protocol, protocolPath, undefined, fail);
        } else if (protocol === 'anthropic') {
            if (!isPlainObject(profile.anthropic)) {
                fail(protocolPath, 'anthropic 协议块必须是对象');
                continue;
            }
            validateAnthropicBlock(profile.anthropic as Record<string, unknown>, protocolPath, undefined, fail);
        } else {
            fail(protocolPath, '未知协议：' + protocol);
        }
    }
}

function validateProfiles(rawProfiles: unknown, fail: FailFn): Set<string> {
    const profileNames = new Set<string>();
    if (!isPlainObject(rawProfiles)) {
        fail('profiles', 'profiles 必须是对象');
        return profileNames;
    }
    for (const [name, profile] of Object.entries(rawProfiles)) {
        const base = joinPath('profiles', name);
        if (!isName(name)) fail(base, 'profile 名称必须是非空且首尾无空白的字符串');
        profileNames.add(name);
        if (!isPlainObject(profile)) {
            fail(base, 'profile 必须是对象');
            continue;
        }
        if (!Object.keys(profile).length) {
            fail(base, 'profile 至少声明一个协议');
            continue;
        }
        validateProfileBlock(profile, base, fail);
    }
    return profileNames;
}

function validateLimitsField(rawLimits: unknown, base: string, tag: (path: string, reason: string) => void): void {
    if (!isPlainObject(rawLimits)) {
        tag(joinPath(base, 'limits'), 'limits 必须是对象');
        return;
    }
    const limitsPath = joinPath(base, 'limits');
    if (!Object.keys(rawLimits).length) tag(limitsPath, 'limits 至少包含 context 或 output');
    for (const key of Object.keys(rawLimits)) {
        if (!LIMIT_KEYS.has(key)) tag(joinPath(limitsPath, key), '未知字段：' + key);
    }
    if ('context' in rawLimits && !isIntInRange(rawLimits.context, CATALOG_V2_CONTEXT_MIN, CATALOG_V2_CONTEXT_MAX)) {
        tag(joinPath(limitsPath, 'context'), 'context 必须是 2048..8388608 的整数');
    }
    if ('output' in rawLimits && !isIntInRange(rawLimits.output, CATALOG_V2_OUTPUT_MIN, CATALOG_V2_OUTPUT_MAX)) {
        tag(joinPath(limitsPath, 'output'), 'output 必须是 1..2097152 的整数');
    }
}

function validateInputField(rawInput: unknown, base: string, tag: (path: string, reason: string) => void): void {
    const inputPath = joinPath(base, 'input');
    if (!isPlainObject(rawInput)) {
        tag(inputPath, 'input 必须是对象');
        return;
    }
    if (!Object.keys(rawInput).length) tag(inputPath, 'input 至少包含一个模态');
    for (const [key, value] of Object.entries(rawInput)) {
        if (!INPUT_KEYS.has(key)) {
            tag(joinPath(inputPath, key), '未知模态：' + key);
            continue;
        }
        if (typeof value !== 'boolean') tag(joinPath(inputPath, key), '模态取值必须是布尔值');
    }
}

function registerModelKeys(
    item: Record<string, unknown>,
    base: string,
    scopeKeys: Map<string, Map<string, string>>,
    tag: (path: string, reason: string) => void,
): void {
    if (!isName(item.id)) return;
    const idPath = joinPath(base, 'id');
    const scope = typeof item.platform === 'string' && item.platform ? item.platform : '';
    let keys = scopeKeys.get(scope);
    if (!keys) {
        keys = new Map<string, string>();
        scopeKeys.set(scope, keys);
    }
    const allKeys: Array<{key: string; path: string}> = [{key: item.id, path: idPath}];
    if (Array.isArray(item.aliases)) {
        for (let j = 0; j < item.aliases.length; j += 1) {
            const alias = item.aliases[j];
            if (typeof alias === 'string' && alias) {
                allKeys.push({key: alias, path: joinPath(base, 'aliases') + '[' + j + ']'});
            }
        }
    }
    const seenOwn = new Set<string>([item.id.toLowerCase()]);
    for (const entry of allKeys) {
        const lower = entry.key.toLowerCase();
        if (entry.path !== idPath && seenOwn.has(lower)) {
            tag(entry.path, '别名与同条 ID/其它别名冲突：' + entry.key);
            continue;
        }
        seenOwn.add(lower);
        const owner = keys.get(lower);
        if (owner && owner !== item.id) {
            tag(entry.path, '同作用域键冲突：' + entry.key + ' 已被 ' + owner + ' 占用');
        } else if (!owner) {
            keys.set(lower, item.id);
        }
    }
}

function validateModelEntry(
    item: unknown,
    index: number,
    profileNames: Set<string>,
    scopeKeys: Map<string, Map<string, string>>,
    fail: FailFn,
): void {
    const base = 'models[' + index + ']';
    const id = modelIdOf(item);
    const tag = (path: string, reason: string) => fail(path, reason, id);
    if (!isPlainObject(item)) {
        tag(base, '模型条目必须是对象');
        return;
    }
    for (const key of Object.keys(item)) {
        if (!MODEL_KEYS.has(key)) tag(joinPath(base, key), '未知字段：' + key);
    }
    if (!isName(item.id)) tag(joinPath(base, 'id'), 'id 必须是非空字符串且首尾不能有空白');
    for (const field of ['vendor', 'platform', 'label', 'profile'] as const) {
        if (field in item && !isName(item[field])) {
            tag(joinPath(base, field), field + ' 必须是非空字符串且首尾不能有空白');
        }
    }
    if ('preview' in item && typeof item.preview !== 'boolean') {
        tag(joinPath(base, 'preview'), 'preview 必须是布尔值');
    }
    if ('profile' in item && isName(item.profile) && !profileNames.has(item.profile)) {
        tag(joinPath(base, 'profile'), '引用了不存在的 profile：' + item.profile);
    }
    if ('aliases' in item) {
        if (!Array.isArray(item.aliases)) {
            tag(joinPath(base, 'aliases'), 'aliases 必须是数组');
        } else {
            for (let j = 0; j < item.aliases.length; j += 1) {
                if (!isName(item.aliases[j])) {
                    tag(joinPath(base, 'aliases') + '[' + j + ']', '别名必须是非空字符串且首尾不能有空白');
                }
            }
        }
    }
    if ('limits' in item) validateLimitsField(item.limits, base, tag);
    if ('input' in item) validateInputField(item.input, base, tag);
    registerModelKeys(item, base, scopeKeys, tag);
}

/**
 * 校验已解析的 v2 目录对象。成功时返回深冻结的只读快照。
 */
export function validateModelCatalogV2(raw: unknown): CatalogValidationResult {
    const errors: CatalogValidationError[] = [];
    const fail: FailFn = (path, reason, id) => {
        errors.push(id ? {path, reason, id} : {path, reason});
    };
    if (!isPlainObject(raw)) {
        fail('', '目录根必须是对象');
        return {ok: false, catalog: null, errors};
    }
    validateRootFields(raw, fail);
    const profileNames = validateProfiles(raw.profiles, fail);
    const scopeKeys = new Map<string, Map<string, string>>();
    if (!Array.isArray(raw.models)) {
        fail('models', 'models 必须是数组');
    } else if (!raw.models.length) {
        fail('models', 'models 至少包含一条模型');
    } else {
        for (let index = 0; index < raw.models.length; index += 1) {
            validateModelEntry(raw.models[index], index, profileNames, scopeKeys, fail);
        }
    }
    if (errors.length) return {ok: false, catalog: null, errors};
    // 校验通过：深拷贝后冻结为只读快照，避免调用方改到验证结果。
    const clone = JSON.parse(JSON.stringify(raw)) as ModelCatalogV2;
    deepFreeze(clone);
    return {ok: true, catalog: clone, errors: []};
}

function deepFreeze<T>(value: T): T {
    if (value && typeof value === 'object') {
        for (const key of Object.keys(value as Record<string, unknown>)) {
            deepFreeze((value as Record<string, unknown>)[key]);
        }
        Object.freeze(value);
    }
    return value;
}

/** 校验 JSON 原文：先分词查重复键，再解析，再结构校验。 */
export function parseModelCatalogV2Text(text: string): CatalogValidationResult {
    if (typeof text !== 'string') {
        return {ok: false, catalog: null, errors: [{path: '', reason: '目录原文必须是字符串'}]};
    }
    const duplicateErrors = findDuplicateJsonKeys(text);
    let parsed: unknown;
    let parseError: string | null = null;
    try {
        parsed = JSON.parse(text);
    } catch (e) {
        parseError = (e as Error).message || 'JSON 解析失败';
    }
    if (parseError) {
        const errors = duplicateErrors.length ? duplicateErrors.slice() : [];
        errors.push({path: '', reason: 'JSON 解析失败：' + parseError});
        return {ok: false, catalog: null, errors};
    }
    const result = validateModelCatalogV2(parsed);
    if (duplicateErrors.length) {
        const errors = [...duplicateErrors, ...(result.ok ? [] : result.errors)];
        return {ok: false, catalog: null, errors};
    }
    return result;
}

/** 校验失败时抛出带路径的 Error（用于内置快照加载 fail-fast）。 */
export function assertValidModelCatalogV2(raw: unknown): ModelCatalogV2 {
    const result = validateModelCatalogV2(raw);
    if (result.ok) return result.catalog;
    const detail = result.errors.slice(0, 5)
        .map((e) => (e.id ? e.id + ' ' : '') + (e.path || '$') + '：' + e.reason)
        .join('；');
    throw new Error('模型目录 v2 校验失败（' + result.errors.length + ' 项）：' + detail);
}
