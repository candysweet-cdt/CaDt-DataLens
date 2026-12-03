// plugin-db-drivers.ts：插件数据库驱动（cadt.registerDbDriver）注册表——纯逻辑、无 DOM，可单测。
//
// 「其他数据库交给插件」的扩展面：插件声明一个驱动（label + 连接表单字段 + connect(config)），
// 侧栏「数据库」面板据此动态出表单，内容区「数据库」标签页复用既有对象树 / 网格 / 控制台。
// 传输与协议实现全在插件侧（HTTP 型数据库直接 fetch；带 sidecar 的走 registerService；
// 裸 TCP 协议见 docs/plugins/README.md 的限制说明）。会话形状契约见同文档「注册数据库驱动」。
//
// kind 串约定：`plugin:<插件id>:<驱动id>`——工作区清单条目用它分组与分派；
// 插件禁用 / 卸载后 kind 查不到驱动，标签页打开时给出明确错误而不是静默空白。

export const PLUGIN_DB_KIND_PREFIX = 'plugin:';

// 上限：注册期严格拒绝（插件作者立刻看到错误），执行期不静默丢弃。
export const MAX_DRIVERS_TOTAL = 20;
export const MAX_DRIVERS_PER_PLUGIN = 5;
export const MAX_DRIVER_FIELDS = 12;
export const MAX_DRIVER_LABEL = 40;
// 驱动可选声明「自定义渲染视图」（如 Neo4j 的 graph）：数据表标签页多出视图切换，
// 插件负责画（mount/destroy/setTheme 契约同 cadt.registerViewer），宿主只给数据通道。
export const MAX_DRIVER_VIEWS = 3;
export const MAX_VIEW_LABEL = 20;
// 驱动可选声明「自由查询控制台」（如 Cypher）：表标签页顶部给一个输入框，
// 让用户直接敲该驱动的查询语言，既看图也跑临时查询。
export const MAX_CONSOLE_LABEL = 20;
export const MAX_CONSOLE_PLACEHOLDER = 120;
export const DRIVER_FIELD_TYPES = ['text', 'number', 'password'];

const ID_RULE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FIELD_KEY_RULE = /^[a-z0-9_]{1,32}$/;

// 驱动声明与归一化记录（边界动态数据，插件传入；connect/mount 是回调）。
type Dict = Record<string, any>;
interface DriverSpec {
    id?: unknown; label?: unknown; fields?: unknown; views?: unknown;
    console?: unknown; connect?: (config: Dict) => unknown;
    [key: string]: unknown;
}
interface DriverField {
    key: string; label: string; type: string; default: string;
    required: boolean; hint: string; secret: boolean;
}
interface DriverView {id: string; label: string; mount: (...args: unknown[]) => unknown}
interface DriverConsole {label: string; placeholder: string; limit: number}
interface DriverRecord {
    key: string; kind: string; pluginId: string; pluginName: string; id: string;
    label: string; fields: DriverField[]; views: DriverView[];
    console: DriverConsole | null; connect: (config: Dict) => unknown;
}

const drivers: Map<string, DriverRecord> = new Map(); // driverId → 归一化记录

function bad(message: string): never {
    throw new Error('[registerDbDriver] ' + message);
}

function isPlainObject(value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

export function pluginDbKind(pluginId: unknown, driverId: unknown): string {
    return PLUGIN_DB_KIND_PREFIX + pluginId + ':' + driverId;
}

export function isPluginDbKind(kind: unknown): boolean {
    const k = String(kind || '');
    if (!k.startsWith(PLUGIN_DB_KIND_PREFIX)) return false;
    // 冒号判定只看前缀之后的剩余段（前缀自身含冒号，'plugin:acme' 不是合法 kind）
    const rest = k.slice(PLUGIN_DB_KIND_PREFIX.length);
    return rest.length > 0 && rest.includes(':');
}

// kind → {pluginId, driverId}；非插件 kind 返回 null。
export function splitPluginDbKind(kind: unknown): {pluginId: string, driverId: string} | null {
    if (!isPluginDbKind(kind)) return null;
    const rest = String(kind).slice(PLUGIN_DB_KIND_PREFIX.length);
    const at = rest.indexOf(':');
    return {pluginId: rest.slice(0, at), driverId: rest.slice(at + 1)};
}

function normalizeFields(driverId: string, raw: unknown): DriverField[] {
    const rawList = Array.isArray(raw) ? raw : [];
    if (!rawList.length) bad(`驱动 ${driverId} 缺少 fields（连接表单字段声明）`);
    if (rawList.length > MAX_DRIVER_FIELDS) bad(`驱动 ${driverId} 的 fields 超过 ${MAX_DRIVER_FIELDS} 项`);
    const fields: DriverField[] = [];
    for (const f of rawList) {
        if (!isPlainObject(f)) bad(`驱动 ${driverId} 的 fields 项必须是对象`);
        const field = f as Dict;
        const key = String(field.key || '').trim();
        if (!FIELD_KEY_RULE.test(key)) bad(`驱动 ${driverId} 的字段键无效：${JSON.stringify(field.key)}（小写字母/数字/下划线，≤32）`);
        const type = DRIVER_FIELD_TYPES.includes(field.type) ? field.type : 'text';
        if (fields.some((x) => x.key === key)) bad(`驱动 ${driverId} 的字段键重复：${key}`);
        fields.push({
            key,
            label: String(field.label == null ? key : field.label).trim().slice(0, 40) || key,
            type,
            default: field.default == null ? '' : String(field.default),
            required: !!field.required,
            // hint：字段级说明，渲染在输入框下一行（驱动用它解释语义，如「库名 = instance 内的逻辑库」）
            hint: String(field.hint == null ? '' : field.hint).trim().slice(0, 120),
            // password 字段天然是密文面：宿主存 dpapi 凭据库，不进工作区清单（localStorage）
            secret: type === 'password' || !!field.secret,
        });
    }
    return fields;
}

// views 声明：数据表标签页可选的「自定义渲染视图」（图 / 画布 / 时间线…）。
// 契约与 cadt.registerViewer 一致（mount 返回 {resize?, setTheme?, destroy}），
// 差别是数据来源：ctx 给的是「库 + 表 + 查询通道」，不是文件文本。
function normalizeViews(driverId: string, raw: unknown): DriverView[] {
    if (raw == null) return [];
    if (!Array.isArray(raw)) bad(`驱动 ${driverId} 的 views 必须是数组`);
    if (raw.length > MAX_DRIVER_VIEWS) bad(`驱动 ${driverId} 的 views 超过 ${MAX_DRIVER_VIEWS} 项`);
    const out: DriverView[] = [];
    for (const v of raw) {
        if (!isPlainObject(v)) bad(`驱动 ${driverId} 的 views 项必须是对象`);
        const view = v as Dict;
        const id = String(view.id || '').trim();
        if (!ID_RULE.test(id)) bad(`驱动 ${driverId} 的视图 id 无效：${JSON.stringify(view.id)}`);
        if (typeof view.mount !== 'function') bad(`驱动 ${driverId} 的视图 ${id} 缺少 mount(container, ctx) 函数`);
        if (out.some((x) => x.id === id)) bad(`驱动 ${driverId} 的视图 id 重复：${id}`);
        out.push({
            id,
            label: String(view.label == null ? id : view.label).trim().slice(0, MAX_VIEW_LABEL) || id,
            mount: view.mount,
        });
    }
    return out;
}

// console 声明：表标签页顶部的自由查询输入框。
// 只描述「什么语言、怎么写提示」，执行一律走会话门面的 query（只读、受行数上限约束），
// 与图视图的 ctx.query 同一条路——插件不需要为它再写执行逻辑。
function normalizeConsole(driverId: string, raw: unknown): DriverConsole | null {
    if (raw == null) return null;
    if (!isPlainObject(raw)) bad(`驱动 ${driverId} 的 console 必须是对象`);
    const c = raw as Dict;
    // 非法 / 非正数的 limit 回落默认值（不是夹到 1，那等于把结果截成一行）
    const n = Math.floor(Number(c.limit));
    const limit = Number.isFinite(n) && n > 0 ? Math.min(2000, n) : 200;
    return {
        label: String(c.label == null ? '查询' : c.label).trim().slice(0, MAX_CONSOLE_LABEL) || '查询',
        placeholder: String(c.placeholder == null ? '' : c.placeholder).trim().slice(0, MAX_CONSOLE_PLACEHOLDER),
        limit,
    };
}

export function normalizePluginDbDriver(pluginId: unknown, pluginName: unknown, spec: DriverSpec): DriverRecord {
    const owner = String(pluginId || '').trim();
    if (!ID_RULE.test(owner)) bad(`插件 id 无效：${JSON.stringify(pluginId)}`);
    if (!isPlainObject(spec)) bad('需要一个驱动对象');
    const id = String(spec.id || '').trim();
    if (!ID_RULE.test(id)) bad(`id 无效：${JSON.stringify(spec.id)}`);
    if (typeof spec.connect !== 'function') bad(`驱动 ${id} 缺少 connect(config) 函数`);
    const fields = normalizeFields(id, spec.fields);
    const views = normalizeViews(id, spec.views);
    const consoleSpec = normalizeConsole(id, spec.console);
    const label = String(spec.label == null ? id : spec.label).trim().slice(0, MAX_DRIVER_LABEL) || id;
    return {
        key: owner + ':' + id,
        kind: pluginDbKind(owner, id),
        pluginId: owner,
        pluginName: String(pluginName || owner),
        id,
        label,
        fields,
        views,
        console: consoleSpec,
        connect: spec.connect!,
    };
}

export function registerPluginDbDriver(pluginId: unknown, pluginName: unknown, spec: DriverSpec): DriverRecord {
    const record = normalizePluginDbDriver(pluginId, pluginName, spec);
    if (drivers.has(record.kind)) bad(`驱动 ${record.id} 已注册`);
    if (drivers.size >= MAX_DRIVERS_TOTAL) bad(`数据库驱动总数超过上限 ${MAX_DRIVERS_TOTAL}`);
    let mine = 0;
    for (const d of drivers.values()) {
        if (d.pluginId === record.pluginId) mine += 1;
    }
    if (mine >= MAX_DRIVERS_PER_PLUGIN) bad(`单插件驱动数超过上限 ${MAX_DRIVERS_PER_PLUGIN}`);
    drivers.set(record.kind, record);
    return record;
}

export function clearPluginDbDrivers(): void {
    drivers.clear();
}

export function getPluginDbDrivers(): DriverRecord[] {
    return [...drivers.values()].sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
}

export function getPluginDbDriverByKind(kind: unknown): DriverRecord | null {
    return drivers.get(String(kind || '')) || null;
}
