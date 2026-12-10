// 插件后台服务注册表（纯逻辑，无 DOM 依赖）：插件经 cadt.registerService 声明一个
// 后台进程，本模块规范化声明、维护「插件内短 id → Go 侧全局 id」映射，并在所有插件
// 加载完成后由 loadPlugins 统一 AppServiceSync 推送给 Go。启停/状态/日志操作转发 backend。
//
// 设计边界：进程真正的启停/健康检查/退出清理都在 Go 侧 internal/appservices；
// 本模块只管声明与转发，不持有进程，也不做协议改写。

const ID_RULE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FULL_ID_RULE = /^[a-z0-9][a-z0-9-]{0,127}$/;
const MAX_REQUIREMENTS = 8;
const MAX_PORT_BINDINGS = 8;
const EXECUTABLE_NAME_RULE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PORT_ENV_RULE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MIN_VERSION_RULE = /^v?\d+(?:\.\d+){0,2}$/;

const services = new Map();
let backend: any = null;

function bad(message: any) {
    throw new Error('[registerService] ' + message);
}

function isPlainObject(value: any) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

// 绑定当前 backend（loadPlugins 每次调用时设置；启停操作据此转发）。
export function bindServiceBackend(b: any) {
    backend = b || null;
}

// Go 侧服务 id 只允许 [a-z0-9-]，故用连字符拼接插件 id 与短 id 形成全局唯一 id。
function fullServiceId(pluginId: any, shortId: any) {
    return String(pluginId) + '-' + String(shortId);
}

// requires 声明额外运行时依赖（宿主探测 + 版本检查），ports 请宿主分配端口并注入环境变量。
// 两边都做校验（这里先报给插件作者，Go 侧是权威判定），形状与 internal/appservices 一致。
function normalizeRequires(serviceId: any, raw: any) {
    if (raw == null) return [];
    if (!Array.isArray(raw)) bad(`服务 ${serviceId} 的 requires 必须是数组`);
    if (raw.length > MAX_REQUIREMENTS) bad(`服务 ${serviceId} 的 requires 超过 ${MAX_REQUIREMENTS} 条`);
    const seen = new Set();
    const out: any[] = [];
    for (const item of raw) {
        if (!isPlainObject(item)) bad(`服务 ${serviceId} 的 requires 条目必须是对象`);
        const name = String(item.name || '').trim();
        if (!EXECUTABLE_NAME_RULE.test(name)) bad(`服务 ${serviceId} 的依赖名无效：${JSON.stringify(item.name)}`);
        const key = name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const minVersion = String(item.minVersion == null ? '' : item.minVersion).trim();
        if (minVersion && !MIN_VERSION_RULE.test(minVersion)) {
            bad(`服务 ${serviceId} 的依赖 ${name} 版本号无效：${JSON.stringify(item.minVersion)}（需形如 24.9 或 v24.9.0）`);
        }
        out.push({name, minVersion});
    }
    return out;
}

function normalizePorts(serviceId: any, raw: any, healthURL: any) {
    if (raw == null) return [];
    if (!Array.isArray(raw)) bad(`服务 ${serviceId} 的 ports 必须是数组`);
    if (raw.length > MAX_PORT_BINDINGS) bad(`服务 ${serviceId} 的 ports 超过 ${MAX_PORT_BINDINGS} 条`);
    const seen = new Set();
    let healthSeen = false;
    const out: any[] = [];
    for (const item of raw) {
        if (!isPlainObject(item)) bad(`服务 ${serviceId} 的 ports 条目必须是对象`);
        const env = String(item.env || '').trim();
        if (!PORT_ENV_RULE.test(env)) bad(`服务 ${serviceId} 的端口环境变量名无效：${JSON.stringify(item.env)}`);
        if (seen.has(env)) continue;
        seen.add(env);
        const health = item.health === true;
        if (health) {
            if (healthSeen) bad(`服务 ${serviceId} 只能有一个端口绑定 health 占位`);
            if (!String(healthURL || '').includes('{PORT}')) {
                bad(`服务 ${serviceId} 声明了 health 端口，但 healthURL 里没有 {PORT} 占位`);
            }
            healthSeen = true;
        }
        out.push({env, health});
    }
    return out;
}

function normalizeSpec(pluginId: any, pluginDir: any, raw: any) {
    if (!isPlainObject(raw)) bad('需要一个服务对象');
    const id = String(raw.id || '').trim();
    if (!ID_RULE.test(id)) bad(`id 无效：${JSON.stringify(raw.id)}`);
    const exe = String(raw.exe || '').trim();
    if (!exe) bad(`服务 ${id} 缺少 exe`);
    const args = Array.isArray(raw.args) ? raw.args.map((a: any) => String(a)).slice(0, 128) : [];
    // cwd 为空时退回插件目录；相对路径也以插件目录为基准（Windows 正/反斜杠都保留）。
    let cwd = String(raw.cwd == null ? '' : raw.cwd).trim();
    if (!cwd) cwd = String(pluginDir || '');
    else if (!/^[a-zA-Z]:[\\/]/.test(cwd) && !cwd.startsWith('\\\\') && !cwd.startsWith('/')) {
        const base = String(pluginDir || '').replace(/[\\/]+$/, '');
        cwd = base ? base + (cwd.startsWith('\\') || cwd.startsWith('/') ? '' : '/') + cwd : cwd;
    }
    const healthURL = String(raw.healthURL || '').trim();
    if (healthURL && !/^https?:\/\//i.test(healthURL)) bad(`服务 ${id} 的 healthURL 仅支持 http/https`);
    const pollIntervalMs = Math.max(500, Math.round(Number(raw.pollIntervalMs)) || 3000);
    const logCapBytes = Math.max(1024, Math.round(Number(raw.logCapBytes)) || 262144);
    // pluginDir 原样传给 Go：自带运行时从 <pluginDir>/runtime/ 找（cwd 可能已指向 server/ 子目录）。
    const pluginDirAbs = String(pluginDir || '').trim();
    return {
        id, exe, args, cwd, pluginDir: pluginDirAbs, healthURL,
        autoStart: raw.autoStart === true,
        pollIntervalMs,
        logCapBytes,
        requires: normalizeRequires(id, raw.requires),
        ports: normalizePorts(id, raw.ports, healthURL),
    };
}

// 注册一个服务。spec 形状见 docs/plugins/README.md「注册后台服务」。
export function registerPluginService(pluginId: any, pluginDir: any, spec: any) {
    const owner = String(pluginId || '').trim();
    if (!owner) bad('缺少插件 id');
    const normalized = normalizeSpec(owner, pluginDir, spec);
    const fullId = fullServiceId(owner, normalized.id);
    if (!FULL_ID_RULE.test(fullId)) bad(`拼出的服务 id 无效：${fullId}`);
    if (services.has(fullId)) bad(`服务 ${normalized.id} 已注册`);
    const record = {pluginId: owner, shortId: normalized.id, fullId, spec: normalized};
    services.set(fullId, record);
    return record;
}

export function clearPluginServices() {
    services.clear();
}

export function getPluginServices() {
    return [...services.values()];
}

// 组装推送给 Go AppServiceSync 的数组（id 换成全局 id）。
export function buildServiceSpecs() {
    return getPluginServices().map((r: any) => ({...r.spec, id: r.fullId}));
}

function resolveFullId(pluginId: any, shortId: any) {
    const fullId = fullServiceId(pluginId, shortId);
    if (!services.has(fullId)) throw new Error('服务未注册：' + shortId);
    return fullId;
}

function requireBackend() {
    if (!backend || typeof backend.AppServiceStart !== 'function') {
        throw new Error('当前版本不支持插件后台服务');
    }
    return backend;
}

export function startService(pluginId: any, shortId: any) {
    try { return Promise.resolve(requireBackend().AppServiceStart(resolveFullId(pluginId, shortId))); }
    catch (e) { return Promise.reject(e); }
}

export function stopService(pluginId: any, shortId: any) {
    try { return Promise.resolve(requireBackend().AppServiceStop(resolveFullId(pluginId, shortId))); }
    catch (e) { return Promise.reject(e); }
}

export function serviceStatus(pluginId: any, shortId: any) {
    try { return Promise.resolve(requireBackend().AppServiceStatus(resolveFullId(pluginId, shortId))); }
    catch (e) { return Promise.reject(e); }
}

export function serviceLogs(pluginId: any, shortId: any) {
    try { return Promise.resolve(requireBackend().AppServiceLogs(resolveFullId(pluginId, shortId))); }
    catch (e) { return Promise.reject(e); }
}

// 供插件设置页按插件 id 列出其服务（短 id + 全局 id）。
export function servicesOfPlugin(pluginId: any) {
    return getPluginServices().filter((r: any) => r.pluginId === pluginId);
}

// 内置语音只在选择离线来源时使用这条可选服务。
const offlineVoicePluginId = 'offline-voice-input';
const offlineVoiceServiceId = 'speech';
export const offlineVoiceEngine = {
    available: () => servicesOfPlugin(offlineVoicePluginId).some(service => service.shortId === offlineVoiceServiceId),
    start: () => startService(offlineVoicePluginId, offlineVoiceServiceId),
    status: () => serviceStatus(offlineVoicePluginId, offlineVoiceServiceId) as Promise<{state: string; pid: number} | null>,
    logs: () => serviceLogs(offlineVoicePluginId, offlineVoiceServiceId) as Promise<string[]>,
};

// 路径归一（归因用）：正斜杠 + 小写 + 去尾斜杠。
function servicePathKey(path: any) {
    return String(path || '').replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
}

/**
 * 某路径被哪些**正在运行**的插件服务覆盖（写盘归因的启发式判定）。
 *
 * 只用 spec.cwd 做前缀比对：判断不出真正是谁写的（sidecar 是独立进程，宿主看不见它的
 * 写调用），但足以把「文件已在外部修改」补成「插件 X 的服务改的」——用户才知道该信任谁。
 * statuses 来自 AppServiceList()（{id, state, ...}）。
 */
export function runningServicesFor(path: any, statuses: any) {
    const target = servicePathKey(path);
    if (!target) return [];
    const running = new Set();
    for (const item of Array.isArray(statuses) ? statuses : []) {
        if (item && item.state === 'running' && item.id) running.add(String(item.id));
    }
    if (!running.size) return [];
    const out: any[] = [];
    for (const record of services.values()) {
        if (!running.has(record.fullId)) continue;
        const base = servicePathKey(record.spec.cwd);
        if (!base) continue;
        if (target === base || target.startsWith(base + '/')) out.push(record);
    }
    return out;
}

// —— 写盘归因（宿主接线用）——————————————————————————————————————

/**
 * 工作区文件变更的插件服务归因：宿主把本工厂的返回值挂到 workspace-changed 事件上。
 *
 * sidecar 是独立进程，宿主看不见它的写调用，只能事后按「运行中的服务 × spec.cwd 前缀」
 * 做启发式归因（runningServicesFor）——把「文件已在外部修改」补成「插件 X 的服务改的」，
 * 让用户知道该信任谁；不改任何重载 / 冲突判定逻辑。防抖计时器归属本工厂实例。
 */
type ServiceAttributionDeps = {
    backend?: { AppServiceList?: () => Promise<unknown> | unknown } | null;
    flash: (msg: string) => void;
};

export function createServiceWriteAttribution(deps: ServiceAttributionDeps) {
    let timer: ReturnType<typeof setTimeout> | 0 = 0;
    return function attributeServiceWrites(payload: any) {
        if (!payload || payload.overflow) return;
        const paths = Array.isArray(payload.paths) ? payload.paths : [];
        const root = String(payload.root || '');
        if (!paths.length || !root) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
            const be = deps.backend;
            Promise.resolve(be && be.AppServiceList ? be.AppServiceList() : [])
                .then((list: any) => {
                    const owners = new Map();
                    // 一批事件最多取前 50 条做归因：批量写入时结果一样，多的只是开销
                    for (const rel of paths.slice(0, 50)) {
                        for (const record of runningServicesFor(root + '/' + rel, list)) {
                            owners.set(record.pluginId, record);
                        }
                    }
                    if (!owners.size) return;
                    const names = [...new Set([...owners.values()].map((r: any) => r.pluginName || r.pluginId))];
                    deps.flash('插件「' + names.join('、') + '」的后台服务修改了工作区文件');
                })
                .catch(() => {}); // 归因是尽力而为的提示：backend 不在 / 服务清单失败时静默放弃
        }, 400);
    };
}
