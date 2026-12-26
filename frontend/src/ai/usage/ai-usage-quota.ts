// ai-usage-quota.js：账号额度查询管线——模板/脚本拼装请求规格 → Go 哑通道
//（AIUsageHTTPRequest 转发 aigen.HTTPRequest）发同步 HTTP → Worker 沙箱执行
// extractor → 归一化 → 内存 + localStorage 缓存。「官方」模板不走脚本，直接用
// AIUsageQuery 白名单引擎。展示在 ai-model-settings / ai-panel 弹层，配置在
// ai-usage-config-dialog。extractor 沙箱：Worker 全局没有 window.go / DOM，
// prelude 再禁掉网络与派生原语，超时 terminate——导入的配置按不可信输入对待。
import {
    USAGE_CODE_MAX_LENGTH,
    USAGE_TIMEOUT_MAX_SEC,
    USAGE_TIMEOUT_MIN_SEC,
    normalizeUsageConfig,
} from '../core/ai-config-model.ts';
import {
    OFFICIAL_USAGE_HOSTS,
    renderUsageVars,
    usageTemplatePresetCode,
} from './ai-usage-templates.ts';
import {parseJson} from '../../core/json/json-safe.ts';
import {AI_USAGE_CACHE_KEY} from '../../core/storage-keys.ts';

// 沙箱单阶段（解析脚本 / 跑 extractor）的硬超时；查询整体另有 HTTP 超时兜底。
const USAGE_WORKER_TIMEOUT_MS = 5000;
// 脚本响应体上限：余额响应远小于生图，256KB 足够。
const USAGE_RESPONSE_MAX_BYTES = 262144;
const USAGE_SNAPSHOT_ITEMS_MAX = 24;
// localStorage 快照键：只存展示数据（items/error/at），绝不存 override apiKey。
// v2：条目结构升级（结构化 resetAt + 百分比优先 used），旧版快照直接作废重查
const USAGE_SNAPSHOT_STORAGE_KEY = AI_USAGE_CACHE_KEY;

// ===== 用量快照归一化 =====
// resetAt 归一：number 按 <1e12 视为秒、否则毫秒；字符串先试数字再按 ISO 解析。
// 无效 / 非正数返回 0（调用方据此不显示倒计时）。
export function normalizeResetAt(raw: any) {
    if (typeof raw === 'number') {
        if (!Number.isFinite(raw) || raw <= 0) return 0;
        return raw < 1e12 ? raw * 1000 : raw;
    }
    const text = String(raw == null ? '' : raw).trim();
    if (!text) return 0;
    const numeric = Number(text);
    if (Number.isFinite(numeric) && numeric > 0) return numeric < 1e12 ? numeric * 1000 : numeric;
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

// ── 纯函数（可单测）──────────────────────────────────────────

// 结果条目形状：{planName?, isValid, invalidMessage?, remaining?/total?/used?,
// unit?, extra?, label?/value?（官方引擎条目）}。snapshot：{state:'ok'|'error',
// items, error, at}。
export function normalizeUsageResult(raw: any) {
    const list = Array.isArray(raw) ? raw : (raw === undefined || raw === null ? [] : [raw]);
    if (!list.length) return {items: [], error: 'extractor 没有返回结果'};
    if (list.length > USAGE_SNAPSHOT_ITEMS_MAX) list.length = USAGE_SNAPSHOT_ITEMS_MAX;
    const items: any[] = [];
    for (const entry of list) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            return {items: [], error: 'extractor 返回的每个套餐必须是对象'};
        }
        // 字符串字段限长：恶意/异常 extractor 的超长串不进 localStorage 快照
        const str = (value: any) => (typeof value === 'string' ? value.slice(0, 200) : '');
        const item = {
            planName: str(entry.planName),
            poolName: str(entry.poolName),
            isValid: entry.isValid !== false,
            invalidMessage: str(entry.invalidMessage),
            unit: str(entry.unit),
            extra: str(entry.extra),
        };
        const fields = entry as Record<string, unknown>;
        const out = item as Record<string, unknown>;
        // resetAt：epoc 秒 / 毫秒 / ISO 字符串统一成毫秒时间戳，显示层按倒计时渲染
        if (fields.resetAt != null && fields.resetAt !== '') {
            const resetMs = normalizeResetAt(fields.resetAt);
            if (resetMs > 0) out.resetAt = resetMs;
        }
        // 返赠余额（SenseNova 这类）：外显时并入总额，详情层仍看 extra 文案
        const grant = Number(fields.grantBalance);
        if (Number.isFinite(grant) && grant > 0) out.grantBalance = grant;
        let hasNumber = false;
        for (const key of ['remaining', 'total', 'used']) {
            const value = Number(fields[key]);
            if (Number.isFinite(value)) {
                out[key] = value;
                hasNumber = true;
            }
        }
        if (item.isValid && !hasNumber) {
            return {items: [], error: 'extractor 返回缺少 remaining/total/used 数值字段'};
        }
        items.push(item);
    }
    return {items, error: ''};
}

// 官方白名单引擎（AIUsageResult）→ snapshot。Supported=false 给出选模板的引导文案。
export function officialSnapshotFromResult(result: any) {
    if (!result || typeof result !== 'object') {
        return {state: 'error', items: [], error: '查询无结果', at: Date.now()};
    }
    if (result.error) {
        return {state: 'error', items: [], error: String(result.error), at: Date.now()};
    }
    if (!result.supported) {
        return {
            state: 'error',
            items: [],
            error: '该服务商不在官方查询白名单（已内置 DeepSeek / OpenRouter / SiliconFlow）；其他服务商请选脚本模板',
            at: Date.now(),
        };
    }
    const items = (Array.isArray(result.items) ? result.items : []).map((item: any) => ({
        label: String((item && item.label) || ''),
        value: String((item && item.value) || ''),
        isValid: true,
        planName: '',
        invalidMessage: '',
        unit: '',
        extra: '',
    }));
    if (!items.length) {
        return {state: 'error', items: [], error: '响应中没有可展示的余额条目', at: Date.now()};
    }
    return {state: 'ok', items, at: Date.now()};
}

function usageErrorSnippet(body: any) {
    const text = String(body || '').trim();
    if (!text) return '';
    return text.length > 200 ? text.slice(0, 200) + '…' : text;
}

// 沙箱脚本（prelude + 消息处理）。网络原语必须从**实例与原型链两层摘除**：
// WebIDL 把 fetch/XHR 等定义在 DedicatedWorkerGlobalScope.prototype 上，只写
// `self[name] = undefined` 是在 globalThis 建 own property 遮蔽，恶意脚本经
// `Object.getPrototypeOf(self).fetch` 能拿回原生函数（审查在 Chromium
// 实测复现）。原型属性是 configurable 的，delete 生效；被摘引用不保留，用户代码
// 无法还原。prelude 先于消息处理运行，用户代码拿不到未摘除的窗口期。
// 返回值是字符串方便测试断言禁用表；实际由 Blob URL 加载。
export function buildUsageWorkerScript() {
    return [
        "'use strict';",
        "const _deny = (name) => {",
        "  try { delete self[name]; } catch (_) {}",
        "  try { self[name] = undefined; } catch (_) {}",
        "  const proto = Object.getPrototypeOf(self);",
        "  try { delete proto[name]; } catch (_) {}",
        "};",
        "['fetch','XMLHttpRequest','WebSocket','EventSource','importScripts','Worker',",
        " 'SharedWorker','indexedDB','open','caches','sendBeacon'].forEach(_deny);",
        "try {",
        "  navigator.sendBeacon = undefined;",
        "  delete Object.getPrototypeOf(navigator).sendBeacon;",
        "} catch (_) {}",
        'let _cfg = null;',
        'let _rawRequests = null;',
        'self.onmessage = (event) => {',
        '  const data = event.data || {};',
        '  try {',
        "    if (data.type === 'run') {",
        "      _cfg = new Function('return (' + data.code + ')')();",
        "      if (!_cfg || typeof _cfg !== 'object' || Array.isArray(_cfg)) throw new Error('脚本顶层必须是对象字面量');",
        '      const rawList = Array.isArray(_cfg.requests) ? _cfg.requests : (Array.isArray(_cfg.request) ? _cfg.request : (_cfg.request ? [_cfg.request] : null));',
        "      if (!Array.isArray(rawList) || !rawList.length) throw new Error('缺少 request 配置');",
        "      if (rawList.length > 8) throw new Error('requests 最多 8 个查询');",
        '      _rawRequests = rawList;',
        '      const normalized = [];',
        '      for (let index = 0; index < rawList.length; index++) {',
        '        const req = rawList[index];',
        "        if (!req || typeof req !== 'object' || Array.isArray(req)) throw new Error('第 ' + (index + 1) + ' 个 request 配置必须是对象');",
        "        if (typeof req.url !== 'string' || !req.url.trim()) throw new Error('缺少 request.url');",
        '        const url = req.url.trim().toLowerCase();',
        "        if (!url.startsWith('http://') && !url.startsWith('https://')) throw new Error('request.url 必须以 http(s):// 开头');",
        '        const headers = {};',
        '        if (req.headers != null && typeof req.headers === \'object\') {',
        '          for (const [name, value] of Object.entries(req.headers)) {',
        "            if (typeof value !== 'string' && typeof value !== 'number') throw new Error('request.headers 的值必须是字符串');",
        '            headers[String(name)] = String(value);',
        '          }',
        '        }',
        '        let body = \'\';',
        '        if (req.body != null) body = typeof req.body === \'string\' ? req.body : JSON.stringify(req.body);',
        "        const method = typeof req.method === 'string' && req.method.trim() ? req.method.trim().toUpperCase() : 'GET';",
        '        normalized.push({ url: req.url.trim(), method, headers, body });',
        '      }',
        '      if (normalized.length === 1) self.postMessage({ type: \'request\', request: normalized[0] });',
        '      else self.postMessage({ type: \'requests\', requests: normalized });',
        "    } else if (data.type === 'response') {",
        "      if (!_cfg || typeof _cfg.extractor !== 'function') throw new Error('缺少 extractor 函数');",
        '      const resp = data.response || {};',
        '      const reqIndex = typeof data.index === \'number\' ? data.index : 0;',
        '      let parsed = resp.body;',
        '      try { parsed = JSON.parse(resp.body); } catch (_) { /* 非 JSON 响应原样传字符串 */ }',
        '      const meta = _rawRequests && _rawRequests[reqIndex] ? _rawRequests[reqIndex] : null;',
        '      const raw = _cfg.extractor(parsed, meta, reqIndex);',
        '      let safe;',
        '      try { safe = JSON.parse(JSON.stringify(raw)); } catch (_) { throw new Error(\'extractor 返回值无法序列化（含函数或循环引用）\'); }',
        "      self.postMessage({ type: 'result', raw: safe, index: reqIndex });",
        '    }',
        "  } catch (err) { self.postMessage({ type: 'error', error: String((err && err.message) || err) }); }",
        '};',
    ].join('\n');
}

// 脚本 → 请求规格（发给 Go 哑通道的字段名与 aigen.HTTPSpec 对齐）。
export function buildUsageSpec(request: any, profile: any, usage: any) {
    const timeoutSec = Math.min(Math.max(Number(usage.timeoutSec) || 10, USAGE_TIMEOUT_MIN_SEC), USAGE_TIMEOUT_MAX_SEC);
    return {
        url: String(request.url || ''),
        method: String(request.method || 'GET'),
        headers: request.headers && typeof request.headers === 'object' ? request.headers : {},
        body: String(request.body || ''),
        proxy: String((profile && profile.proxy) || ''),
        timeoutSec,
        maxBytes: USAGE_RESPONSE_MAX_BYTES,
    };
}

// 查询节流：有缓存且未到 autoIntervalMin 视为新鲜（0 = 不自动查，只在手动时刷）。
export function usageStale(snapshot: any, intervalMin: any, now: any = Date.now()) {
    const interval = Number(intervalMin) || 0;
    if (interval <= 0) return !snapshot || !snapshot.at;
    if (!snapshot || !snapshot.at) return true;
    return (now - snapshot.at) >= interval * 60000;
}

// 凭据类失败（空密钥 / 401 / 403）且账号现在已有密钥：这类失败快照可能来自
// 「配置尚未从磁盘载完」的窗口（内存只是脱敏镜像，apiKey 为空）——独立设置窗冷启动
// 时 AI 面板刷新设置页会抢先 sweep。它不该被 autoIntervalMin 长节流当成新鲜结果。
// 自动重试用短冷却，避免真失效密钥在页面反复重绘时连续打请求。
export const USAGE_AUTH_RETRY_COOLDOWN_MS = 60000;
const USAGE_AUTH_ERROR_RE = /API Key 未配置|HTTP\s*40[13](?=\D|$)/i;
// OAuth 模板的凭据类失败（未登录 / token 失效 / 自动重登失败）：登录后就会消失，
// 与 API Key 无关，同样不能被 autoIntervalMin 长节流当成新鲜结果——否则登录完的
// 账号仍挂着登录前落盘的「没有 OAuth 登录凭据」，composer 选择器一直显示旧错误。
const USAGE_OAUTH_AUTH_ERROR_RE = /没有 OAuth 登录凭据|缺少账号标识|凭据已过期|自动重登失败|invalid_grant/i;
export function usageAuthErrorRetryable(snapshot: any, profile: any) {
    if (!snapshot || snapshot.state !== 'error') return false;
    const error = String(snapshot.error || '');
    const usage = profile && profile.usage && typeof profile.usage === 'object' ? profile.usage : {};
    if (usage.template === 'oauth' && USAGE_OAUTH_AUTH_ERROR_RE.test(error)) return true;
    const key = String(usage.apiKey || (profile && profile.apiKey) || '').trim();
    if (!key) return false;
    return USAGE_AUTH_ERROR_RE.test(error);
}
export function usageAuthRetryDue(snapshot: any, profile: any, now: any = Date.now()) {
    if (!usageAuthErrorRetryable(snapshot, profile)) return false;
    return (now - Number(snapshot.at || 0)) >= USAGE_AUTH_RETRY_COOLDOWN_MS;
}

// 配置读盘完成后的用量快照自愈：独立设置窗冷启动时 AI 面板首次刷新可能早于读盘完成，
// sweep 曾拿脱敏镜像（apiKey 为空）的账号查询，把假的「API Key 未配置 / HTTP 401」写进
// 与主窗口共享的快照缓存。这里对「现在已有密钥、快照仍是凭据类失败」的账号后台重查一次。
//
// 纯接线：账号清单 / 查询管线 / 两个重绘入口全部由调用方注入（宿主是 ai-panel，它只转发）。
// 不在这里记「已跑过」——调用点（boot / bootSettings）本身由 bootState.done 守卫且互斥。
export function healUsageAuthErrors(deps: {
    profiles: () => any[];
    quota: () => { peek: (id: string) => any; queryAccountUsage: (profile: any, opts?: any) => Promise<unknown>; };
    refreshLine: (profile: any) => void;
    renderPill: () => void;
}): void {
    const quota = deps.quota();
    for (const profile of deps.profiles() || []) {
        if (!profile || !profile.usage || profile.usage.enabled !== true) continue;
        if (!usageAuthErrorRetryable(quota.peek(profile.id), profile)) continue;
        Promise.resolve(quota.queryAccountUsage(profile, {force: true})).then(() => {
            deps.refreshLine(profile);
            deps.renderPill();
        }, () => {
            // 忽略原因：自愈重查失败会落成快照，不打断启动（下次 sweep / 手动刷新再试）
        });
    }
}

// ===== 用量文本格式化 =====
export function formatUsageAmount(value: any, unit: any) {
    if (value === -1) return '∞';
    const text = Number(value).toFixed(2);
    return unit === '%' ? text + '%' : (text + (unit ? ' ' + unit : ''));
}

// cc-switch 口径：颜色一律按**剩余**算（不是已用），只给数值上色。
// 剩余 >20% 绿(normal)、≤20% 橙(warning)、≤0 红(danger)；没有比例（余额）不上色。
// 对齐 cc-switch quotaRules.ts 的 WARN_BELOW_PERCENT=20 / toneForLeft。
export const USAGE_WARN_BELOW_PERCENT = 20;
export function usageTone(item: any) {
    if (!item || item.isValid === false) return 'danger';
    if (Number.isFinite(item.total) && item.total > 0 && Number.isFinite(item.remaining)) {
        const left = Math.max(0, (item.remaining / item.total) * 100);
        if (left <= 0) return 'danger';
        if (left < USAGE_WARN_BELOW_PERCENT) return 'warning';
        return 'normal';
    }
    // 有已用百分比（unit=%）但没 total：按 100-used 当剩余
    if (item.unit === '%' && Number.isFinite(item.used)) {
        const left = 100 - item.used;
        if (left <= 0) return 'danger';
        if (left < USAGE_WARN_BELOW_PERCENT) return 'warning';
        return 'normal';
    }
    return 'normal';
}

// 单条目的展示文案（余额行主句 + 弹层行共用）。
// 百分比条目（unit === '%'）一律显示「已用 X%」——remaining 是原始额度数（token 数），
// 不能套 % 单位（修复「112911.76%」）。
export function usageItemText(item: any) {
    if (!item) return '';
    if (item.isValid === false) return item.invalidMessage || '已失效';
    if (item.label && item.value) return item.label + ' ' + item.value;
    const unit = item.unit || '';
    if (unit === '%' && Number.isFinite(item.used)) {
        return (item.planName ? item.planName + ' ' : '') + '已用 ' + formatUsageAmount(item.used, unit);
    }
    // unit=% 时 remaining 实际是 token 数（SenseNova 这类），不能拼成 660000.00%
    if (Number.isFinite(item.remaining)) return '余额 ' + formatUsageAmount(item.remaining, unit === '%' ? '' : unit);
    if (Number.isFinite(item.used)) return (item.planName ? item.planName + ' ' : '') + '已用 ' + formatUsageAmount(item.used, unit);
    if (Number.isFinite(item.total)) return (item.planName ? item.planName + ' ' : '') + '总额 ' + formatUsageAmount(item.total, unit);
    return item.planName || '';
}

// 重置倒计时：只剩两个单位（27d2h / 1h55m / 55m），对齐 cc-switch countdownStr。
// 到期或没有 resetAt 返回 ''。
export function formatUsageCountdown(resetAt: any, now: any = Date.now()) {
    const ms = normalizeResetAt(resetAt);
    if (!ms) return '';
    const diff = ms - now;
    if (diff <= 0) return '';
    const totalMinutes = Math.floor(diff / 60000);
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    const minutes = totalMinutes % 60;
    if (days > 0) return days + 'd' + hours + 'h';
    if (hours > 0) return hours + 'h' + minutes + 'm';
    return minutes + 'm';
}

// 余额行结构化文案：segments 数组，每段 {label 灰字前缀, value 上色值, tone}。
// 对齐 cc-switch：档名/「余额」等文案灰、只有数字上色；多套餐**完整列出**每段
//（不聚合「N 个套餐」）；官方条目过滤零信息量的「账户可用」。
export function usageHeadlineParts(snapshot: any, now: any = Date.now()) {
    if (!snapshot) return {segments: [{label: '', value: '待查询', tone: 'muted'}]};
    if (snapshot.state === 'error') return {segments: [{label: '', value: snapshot.error || '查询失败', tone: 'danger'}]};
    const items = (Array.isArray(snapshot.items) ? snapshot.items : []).filter((item: any) => item);
    if (!items.length) return {segments: []};

    const segments: any[] = [];
    for (const item of items) {
        if (item.isValid === false) {
            segments.push({label: item.planName ? item.planName + ' · ' : '', value: item.invalidMessage || '已失效', tone: 'danger'});
            continue;
        }
        // 官方引擎条目：label/value 是明细行；「账户可用」零信息量，有别的行时跳过
        if (item.label && item.value) {
            if (item.label === '账户可用' && items.length > 1) continue;
            segments.push({label: item.label + ' ', value: item.value, tone: 'normal'});
            continue;
        }
        const unit = item.unit || '';
        const prefix = item.planName ? item.planName + ' ' : '';
        let value;
        if (unit === '%' && Number.isFinite(item.used)) value = '已用 ' + formatUsageAmount(item.used, unit);
        else if (Number.isFinite(item.remaining)) value = formatUsageAmount(item.remaining, unit === '%' ? '' : unit);
        else if (Number.isFinite(item.used)) value = '已用 ' + formatUsageAmount(item.used, unit);
        else if (Number.isFinite(item.total)) value = '总额 ' + formatUsageAmount(item.total, unit);
        else value = '';
        if (!value) continue;
        segments.push({label: prefix, value, tone: usageTone(item)});
    }
    if (!segments.length) {
        const only = items.find((item: any) => item.label && item.value);
        if (only) segments.push({label: only.label + ' ', value: only.value, tone: 'normal'});
    }
    return {segments};
}

// ── 显示规范 v1（全文见 docs/finished-plans/ai-quota-display.md §11）──
// 账号卡外显与选择器分组头的唯一口径：币种只留符号（¥48.47，不写 CNY/USD）；
// 窗口短名 5 小时→5h / 每周→7d / 每月→30d；百分比最多 1 位小数；倒计时 ⏱ + 两单位；
// 段间「 · 」；只有数值上色，按剩余比例 ≤0 红 / <20% 橙 / 其余绿，币种数值不上色。

// ===== 错误归类 =====
// 外显用的失败文案：原始报错（HTTP 状态 + 响应体片段、脚本沙箱栈等）只留在快照里供
// 详情弹层 / 配置排查看；选择器分组头这类紧凑位只给一句能看懂的原因。
export function usageErrorLabel(error: any) {
    const text = String(error == null ? '' : error).trim();
    if (!text) return '查询失败';
    if (/API Key 未配置|api[ _-]?key\s*(为空|缺失|未配置)/i.test(text)) return '未配置密钥';
    if (/没有 OAuth 登录凭据|未登录/i.test(text)) return '未登录';
    if (/凭据已过期|自动重登失败|invalid_grant|令牌失效|重新登录/i.test(text)) return '登录已失效';
    const http = /HTTP\s*(\d{3})/i.exec(text);
    if (http) {
        const status = Number(http[1]);
        if (status === 401) return '认证失败';
        if (status === 403) return '无访问权限';
        if (status === 404) return '查询地址不存在';
        if (status === 429) return '请求过于频繁';
        if (status >= 500) return '服务暂不可用';
        return '查询失败';
    }
    if (/超时|timeout/i.test(text)) return '查询超时';
    if (/白名单|仅支持官方查询/.test(text)) return '不支持官方查询';
    if (/当前版本不支持/.test(text)) return '当前版本不支持';
    if (/模板预设缺失/.test(text)) return '模板缺失';
    if (/无结果|没有可展示的余额条目|没有返回结果/.test(text)) return '无可用数据';
    if (/沙箱|extractor|脚本|request 配置|缺少 request/i.test(text)) return '脚本配置有误';
    if (/请求失败|网络|连接|net down|fetch|ECONN|socket|dial|EOF/i.test(text)) return '网络错误';
    return '查询失败';
}

// ===== 紧凑摘要与窗口名 =====
// 窗口短名：匹配不上时去空格原样保留。
export function shortWindowName(name: any) {
    const text = String(name || '').trim();
    if (!text) return '';
    if (/^5\s*小时$/.test(text)) return '5h';
    if (/^(每周|7\s*天|本周)$/.test(text)) return '7d';
    if (/^(每月|30\s*天|月)$/.test(text)) return '30d';
    return text.replace(/\s+/g, '');
}

// 货币单位 → 符号；其余（'%' / 'tokens' / 空）返回 ''。
export function currencySymbolOf(unit: any) {
    const text = String(unit || '').trim().toLowerCase();
    if (text === 'cny' || text === 'rmb' || text === '元' || text === '人民币') return '¥';
    if (text === 'usd' || text === '美元') return '$';
    return '';
}

// 百分比紧凑文案：clamp 0–100，最多 1 位小数，整数不带小数（0.00% → 0%）。
export function formatPercentCompact(pct: any) {
    const value = Math.min(100, Math.max(0, Number(pct) || 0));
    const rounded = Math.round(value * 10) / 10;
    return (Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)) + '%';
}

function toneForLeft(leftPct: any) {
    if (leftPct <= 0) return 'danger';
    if (leftPct < USAGE_WARN_BELOW_PERCENT) return 'warning';
    return 'normal';
}

// planName「通用池 · 5 小时」→ {pool:'通用池', window:'5h'}；无「·」时池名取 poolName。
function poolAndWindow(item: any) {
    const planText = String(item.planName || '').trim();
    const sep = planText.indexOf('·');
    if (sep >= 0) {
        return {
            pool: String(item.poolName || '').trim() || planText.slice(0, sep).trim(),
            window: shortWindowName(planText.slice(sep + 1)),
        };
    }
    return {pool: String(item.poolName || '').trim(), window: shortWindowName(planText)};
}

const CURRENCY_PAREN_RE = /[（(]\s*(cny|rmb|usd|美元|人民币|元)\s*[）)]/i;

// 官方条目的币种与数值：label「总额余额（CNY）」+ value「49.05」→ ¥49.05；
// value 自带 ¥/$ 前缀时直接沿用（SiliconFlow「总余额 ¥4.7」），不重复加符号。
function currencyOfOfficialItem(item: any) {
    const label = String(item.label || '');
    const value = String(item.value || '').trim();
    let symbol = '';
    const paren = CURRENCY_PAREN_RE.exec(label);
    if (paren) symbol = currencySymbolOf(paren[1]);
    let amount = value;
    const lead = /^[¥$]\s*/.exec(amount);
    if (lead) {
        symbol = symbol || lead[0].trim();
        amount = amount.slice(lead[0].length);
    }
    return {symbol, amount};
}

// 主余额条目：总额 → 总余额 → 剩余 → 余额 → 首行（OpenRouter 只有「剩余」，落第三档）。
function primaryOfficialItem(items: any) {
    const byKeyword = (keyword: any) => items.find((item: any) => String(item.label).includes(keyword));
    return byKeyword('总额') || byKeyword('总余额') || byKeyword('剩余') || byKeyword('余额') || items[0];
}

function invalidPart(item: any) {
    const {pool, window} = poolAndWindow(item);
    return {
        label: (pool + window) || String(item.label || item.planName || ''),
        value: item.invalidMessage || '已失效',
        tone: 'danger',
        countdown: '',
    };
}

// 紧凑段（账号卡行与 tooltip 共用）：{prefix, parts:[{label, value, tone, countdown}]}。
// 形态判定：官方 label/value 或货币 remaining → 币种型（只显示总额）；remaining+total
//（非货币单位，SenseNova 积分这类）→ 剩余型（换算百分比）；unit=% 只剩 used → 已用型。
// extra（"已用 $X / $Y"、"返赠 N"）与绝对值不上外显行，留给详情弹层。
// now 可注入（倒计时按分钟向下取整，测试要钉住与时钟同一瞬点，否则跨 1ms 就掉进上一分钟）。
function usageCompactParts(snapshot: any, now: any = Date.now()) {
    if (!snapshot) return null;
    if (snapshot.state === 'error') {
        return {prefix: '', parts: [{label: '', value: snapshot.error || '查询失败', tone: 'danger', countdown: ''}]};
    }
    const items = (Array.isArray(snapshot.items) ? snapshot.items : []).filter((item: any) => item);
    if (!items.length) return null;
    const valid = items.filter((item: any) => item.isValid !== false);
    if (!valid.length) return {prefix: '', parts: items.map(invalidPart)};
    const invalidParts = () => items.filter((item: any) => item.isValid === false).map(invalidPart);

    // ① 币种型（官方引擎 label/value）：只显示总额，赠送/充值/可用留详情层
    const official = valid.filter((item: any) => item.label && item.value && item.label !== '账户可用' && item.label !== '账户');
    if (official.length) {
        const primary = primaryOfficialItem(official);
        const {symbol, amount} = currencyOfOfficialItem(primary);
        const value = symbol
            ? symbol + amount
            : String(primary.label).replace(CURRENCY_PAREN_RE, '').trim() + ' ' + amount;
        return {prefix: '', parts: [{label: '', value, tone: '', countdown: ''}, ...invalidParts()]};
    }

    // ② 币种 remaining（NewAPI 这类）：同货币求和，符号前缀
    const currencyParts: any[] = [];
    const seenSymbols = new Set();
    for (const item of valid) {
        if (!Number.isFinite(item.remaining)) continue;
        const symbol = currencySymbolOf(item.unit);
        if (!symbol || seenSymbols.has(symbol)) continue;
        seenSymbols.add(symbol);
        let sum = 0;
        for (const row of valid) {
            if (currencySymbolOf(row.unit) === symbol) sum += Number(row.remaining) || 0;
        }
        currencyParts.push({label: '', value: symbol + sum.toFixed(2), tone: '', countdown: ''});
    }
    if (currencyParts.length) return {prefix: '', parts: [...currencyParts, ...invalidParts()]};

    // ③ 剩余型：remaining/total 换算成剩余百分比，池名直接拼在窗口短名前
    const remainingItems = valid.filter((item: any) =>
        Number.isFinite(item.remaining) && Number.isFinite(item.total) && item.total > 0);
    if (remainingItems.length) {
        const parts: any[] = [];
        for (const item of items) {
            if (item.isValid === false) {
                parts.push(invalidPart(item));
                continue;
            }
            if (!remainingItems.includes(item)) continue;
            const {pool, window} = poolAndWindow(item);
            const leftPct = Math.min(100, Math.max(0, (item.remaining / item.total) * 100));
            parts.push({
                label: pool + window,
                value: formatPercentCompact(leftPct),
                tone: toneForLeft(leftPct),
                countdown: formatUsageCountdown(item.resetAt, now),
            });
        }
        return {prefix: '剩余：', parts};
    }

    // ④ 已用型：unit=% 只有 used（cc-switch 系窗口档）
    const usedItems = valid.filter((item: any) => item.unit === '%' && Number.isFinite(item.used));
    if (usedItems.length) {
        const parts: any[] = [];
        for (const item of items) {
            if (item.isValid === false) {
                parts.push(invalidPart(item));
                continue;
            }
            if (!usedItems.includes(item)) continue;
            const {pool, window} = poolAndWindow(item);
            const usedPct = Math.min(100, Math.max(0, item.used));
            parts.push({
                label: pool + window,
                value: formatPercentCompact(usedPct),
                tone: toneForLeft(100 - usedPct),
                countdown: formatUsageCountdown(item.resetAt, now),
            });
        }
        return {prefix: '已用：', parts};
    }

    // ⑤ 兜底：headline 首段原样
    const segments = usageHeadlineParts(snapshot, now).segments || [];
    if (!segments.length) return null;
    return {
        prefix: '',
        parts: segments.map((segment: any) => ({
            label: '',
            value: String(segment.label || '').trim() + String(segment.value || ''),
            tone: segment.tone || '',
            countdown: '',
        })),
    };
}

// ===== 紧凑行与时效文本 =====
// 账号卡外显的紧凑行（显示规范 v1）；null = 无数据（调用方显示「待查询」）。
export function usageCompactLine(snapshot: any, now: any = Date.now()) {
    return usageCompactParts(snapshot, now);
}

// 纯文本版（tooltip / 单行场景）：倒计时作「（3h15m 后重置）」后缀。
export function formatUsageCompactText(snapshot: any, now: any = Date.now()) {
    const compact = usageCompactParts(snapshot, now);
    if (!compact) return '';
    const body = compact.parts.map((part: any) => {
        const head = part.label ? part.label + ': ' : '';
        const tail = part.countdown ? '（' + part.countdown + ' 后重置）' : '';
        return head + part.value + tail;
    }).join(' · ');
    return compact.prefix + body;
}

// 选择器分组头的单值摘要：取「最紧」的约束——
// 已用型取已用最高窗口（5h 70%）；剩余型取剩余最低段（通用池5h 1.8%）；币种型取总额。
export function usageTightSummary(snapshot: any) {
    const compact = usageCompactParts(snapshot);
    if (!compact || !compact.parts.length) return null;
    if (compact.prefix) {
        const numeric = compact.parts
            .map((part: any) => ({part, pct: parseFloat(part.value)}))
            .filter((row: any) => Number.isFinite(row.pct));
        if (!numeric.length) return null;
        const pick = compact.prefix === '已用：'
            ? numeric.reduce((best: any, row: any) => (row.pct > best.pct ? row : best))
            : numeric.reduce((best: any, row: any) => (row.pct < best.pct ? row : best));
        return {label: pick.part.label ? pick.part.label + ' ' : '', value: pick.part.value, tone: pick.part.tone};
    }
    const first = compact.parts[0];
    return {label: '', value: first.value, tone: first.tone || ''};
}

// 查询时间相对文案（data-tip 里给绝对时间）。
export function formatUsageAge(at: any, now: any) {
    if (!at) return '';
    const diff = Math.max(0, (now || Date.now()) - at);
    if (diff < 60000) return '刚刚查询';
    if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前查询';
    if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前查询';
    return Math.floor(diff / 86400000) + ' 天前查询';
}

// ── 快照存储（localStorage 只存展示数据）───────────────────────

// ===== 快照存储读写 =====
function loadSnapshotStore(storage: any) {
    try {
        const raw = storage.getItem(USAGE_SNAPSHOT_STORAGE_KEY);
        if (!raw) return {};
        const parsed = parseJson(raw, null);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
        return {}; // 损坏即弃：快照只是展示缓存，重新查询即可
    }
}

function saveSnapshotStore(storage: any, store: any) {
    try {
        storage.setItem(USAGE_SNAPSHOT_STORAGE_KEY, JSON.stringify(store));
    } catch (_) {
        // 尽力而为：隐私模式 / 配额满时静默放弃持久化，内存缓存仍然生效
    }
}

// ── 查询管线 ─────────────────────────────────────────────────

// ===== 用量查询服务 =====
type UsageQuotaBackend = import('../../types/backend').Backend;
type UsageQuotaDeps = {
    // getter（组合根约定）或直接对象（测试）两种形态
    backend: UsageQuotaBackend | (() => UsageQuotaBackend | null) | null;
    workerFactory?: (url: string) => Worker;
};

export function createAIUsageQuota(deps: UsageQuotaDeps) {
    // deps.backend 是 getter（组合根约定）：求值兼容直接传对象（测试）与传 getter 两种形态
    const backend = () => (typeof deps.backend === 'function' ? deps.backend() : (deps.backend || null));
    // workerFactory：沙箱 Worker 的构造缝（默认真 Worker；node 测试环境没有 Worker，注入假件走同一消息协议）
    const makeWorker = typeof deps.workerFactory === 'function'
        ? deps.workerFactory
        : (url: string) => new Worker(url);
    const cache = new Map(); // profileId → snapshot（模块级活状态，getter 语义）
    const inflight = new Map(); // profileId → Promise（并发去重）
    let store: any = null; // localStorage 快照，首次用到时懒加载

    function ensureStore() {
        if (!store) {
            try {
                store = loadSnapshotStore(window.localStorage);
            } catch (_) {
                store = {};
            }
            for (const [id, snapshot] of Object.entries(store)) {
                if (!cache.has(id) && snapshot && typeof snapshot === 'object') cache.set(id, snapshot);
            }
        }
        return store;
    }

    function persist() {
        const target = ensureStore();
        for (const [id, snapshot] of cache.entries()) target[id] = snapshot;
        try {
            saveSnapshotStore(window.localStorage, target);
        } catch (_) {
            // window 不可用（测试环境）时静默放弃
        }
    }

    function peek(profileId: any) {
        ensureStore();
        return cache.get(profileId) || null;
    }

    function invalidate(profileId: any) {
        cache.delete(profileId);
        const target = ensureStore();
        delete target[profileId];
        try {
            saveSnapshotStore(window.localStorage, target);
        } catch (_) { /* 同上：尽力而为 */ }
    }

    function errorSnapshot(error: any) {
        return {state: 'error', items: [], error, at: Date.now()};
    }

// ===== 官方查询配置 =====
    // 「官方」模板的查询入参：连接字段取账号，apiKey/baseUrl 允许覆盖。
    function officialQueryConfig(profile: any, usage: any) {
        return {
            baseURL: String(usage.baseUrl || (profile && profile.baseURL) || ''),
            apiKey: String(usage.apiKey || (profile && profile.apiKey) || ''),
            proxy: String((profile && profile.proxy) || ''),
            extraHeaders: (profile && profile.extraHeaders && typeof profile.extraHeaders === 'object')
                ? profile.extraHeaders : {},
        };
    }

    // host 是否在官方白名单（sweep 用来避免对白名单外账号反复自动查询）。
    function officialSupported(profile: any, usage: any) {
        const base = String(usage.baseUrl || (profile && profile.baseURL) || '');
        const match = base.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]+)/);
        const hostport = match ? match[1] : base.split('/')[0];
        const at = hostport.lastIndexOf('@');
        let host = at >= 0 ? hostport.slice(at + 1) : hostport;
        const colon = host.lastIndexOf(':');
        if (colon > 0 && /^\d+$/.test(host.slice(colon + 1))) host = host.slice(0, colon);
        host = host.toLowerCase();
        return OFFICIAL_USAGE_HOSTS.some((known) => host === known || host.endsWith('.' + known));
    }

// ===== 脚本查询与轮转 =====
    function usageVarsFor(profile: any, usage: any) {
        const vars = {
            baseUrl: String(usage.baseUrl || (profile && profile.baseURL) || ''),
            apiKey: String(usage.apiKey || (profile && profile.apiKey) || ''),
        };
        const extra = usage.extraFields && typeof usage.extraFields === 'object' ? usage.extraFields : {};
        for (const [key, value] of Object.entries(extra)) {
            (vars as Record<string, string>)[key] = String(value);
        }
        return vars;
    }

    // 沙箱单阶段通信：发消息 → 等对应回包，超时 terminate。wantType 可为数组（如 request / requests）。
    function workerPhase(worker: any, message: any, wantType: any, phaseLabel: any): Promise<{raw?: unknown; request?: {url?: string} & Record<string, unknown>; requests?: Array<Record<string, unknown>>}> {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                cleanup();
                reject(new Error(phaseLabel + '超时（沙箱已终止）'));
            }, USAGE_WORKER_TIMEOUT_MS);
            const wants = Array.isArray(wantType) ? wantType : [wantType];
            const onMessage = (event: any) => {
                const data = event.data || {};
                if (data.type === 'error') {
                    cleanup();
                    reject(new Error(data.error || '沙箱执行失败'));
                    return;
                }
                if (!wants.includes(data.type)) return;
                cleanup();
                resolve(data);
            };
            const cleanup = () => {
                clearTimeout(timer);
                // 真 Worker 恒有 removeEventListener；测试假件可能只实现 addEventListener
                if (typeof worker.removeEventListener === 'function') {
                    worker.removeEventListener('message', onMessage);
                }
            };
            worker.addEventListener('message', onMessage);
            worker.postMessage(message);
        });
    }

    // 脚本模板查询：Worker 解析脚本 → request 出沙箱 → Go 发请求 → 响应回沙箱跑 extractor。
    async function runScriptQuery(profile: any, usage: any) {
        const backendRef = backend();
        const isOAuth = usage.template === 'oauth';
        const sendName = isOAuth ? 'AIOAuthQuotaFetch' : 'AIUsageHTTPRequest';
        if (!backendRef || typeof backendRef[sendName] !== 'function') {
            throw new Error('当前版本不支持' + (isOAuth ? 'OAuth 额度查询' : '脚本额度查询') + '通道');
        }
        const code = String(usage.code || '').trim();
        if (!code) throw new Error('脚本是空的（先选模板或粘贴脚本）');
        if (code.length > USAGE_CODE_MAX_LENGTH) throw new Error('脚本超过 64KB 上限');
        const rendered = renderUsageVars(code, usageVarsFor(profile, usage));
        const blobURL = URL.createObjectURL(new Blob([buildUsageWorkerScript()], {type: 'text/javascript'}));
        let worker: any = null;
        try {
            // Worker 构造也可能同步抛（极端环境无 Worker 构造器），放进 try 才能保证 blob 释放
            worker = makeWorker(blobURL);
            const parsedMsg = await workerPhase(worker, {type: 'run', code: rendered}, ['request', 'requests'], '脚本解析');
            const requests: Array<Record<string, any>> = Array.isArray(parsedMsg.requests)
                ? parsedMsg.requests
                : (parsedMsg.request ? [parsedMsg.request] : []);
            if (!requests.length) throw new Error('沙箱没有解析出请求');
            if (isOAuth && requests.length > 1) throw new Error('OAuth 模板只支持单个请求');
            const raws: unknown[] = [];
            for (let index = 0; index < requests.length; index++) {
                const request = requests[index];
                let result;
                try {
                    result = isOAuth
                        ? await backendRef.AIOAuthQuotaFetch(usage.planProvider, String(profile.id || ''), String(request.url || ''))
                        : await backendRef.AIUsageHTTPRequest(JSON.stringify(buildUsageSpec(request, profile, usage)));
                } catch (err) {
                    const reason = (err as Error)?.message || String(err);
                    throw new Error(requests.length > 1 ? '第 ' + (index + 1) + ' 个查询：' + reason : reason);
                }
                if (!result || typeof result !== 'object') throw new Error('查询通道无返回');
                const resp = result as {error?: string; status?: number; body?: string};
                if (resp.error && !resp.status) {
                    throw new Error((requests.length > 1 ? '第 ' + (index + 1) + ' 个查询：' : '') + resp.error);
                }
                if (Number(resp.status) >= 400) {
                    const snippet = usageErrorSnippet(resp.body);
                    throw new Error((requests.length > 1 ? '第 ' + (index + 1) + ' 个查询：' : '') +
                        'HTTP ' + resp.status + (snippet ? '：' + snippet : ''));
                }
                let extracted;
                try {
                    extracted = await workerPhase(
                        worker,
                        {type: 'response', index, response: {status: resp.status, body: String(resp.body || '')}},
                        'result',
                        '响应提取',
                    );
                } catch (err) {
                    const reason = (err as Error)?.message || String(err);
                    throw new Error(requests.length > 1 ? '第 ' + (index + 1) + ' 个查询：' + reason : reason);
                }
                raws.push(extracted.raw);
            }
            if (raws.length === 1) return normalizeUsageResult(raws[0]);
            const combined: unknown[] = [];
            for (const raw of raws) {
                if (raw == null) continue;
                if (Array.isArray(raw)) combined.push(...raw);
                else combined.push(raw);
            }
            return normalizeUsageResult(combined);
        } finally {
            if (worker) worker.terminate();
            URL.revokeObjectURL(blobURL);
        }
    }

    async function runQuery(profile: any, usage: any) {
        if (!profile || !usage.enabled) return errorSnapshot('用量查询未启用');
        try {
            if (usage.template === 'official') {
                const backendRef = backend();
                if (!backendRef || typeof backendRef.AIUsageQuery !== 'function') {
                    return errorSnapshot('当前版本不支持官方用量查询');
                }
                return officialSnapshotFromResult(await backendRef.AIUsageQuery(officialQueryConfig(profile, usage)));
            }
            if (usage.template !== 'custom' && !usageTemplatePresetCode(usage.template, usage.planProvider)) {
                return errorSnapshot('模板预设缺失');
            }
            // 预设模板的脚本运行时取自预设表（修正随版本走，不落盘）；自定义用 code 本体
            const code = usage.template === 'custom'
                ? usage.code
                : usageTemplatePresetCode(usage.template, usage.planProvider);
            const norm = await runScriptQuery(profile, {...usage, code});
            if (norm.error) return errorSnapshot(norm.error);
            return {state: 'ok', items: norm.items, at: Date.now()};
        } catch (err) {
            return errorSnapshot(((err as Error)?.message) || String(err));
        }
    }

    // 查询一个账号（结果写缓存，绝不 throw——失败也是 snapshot）。force 绕过节流。
    async function queryAccountUsage(profile: any, opts: any = {}) {
        const id = profile && profile.id;
        const usage = normalizeUsageConfig(profile && profile.usage);
        if (!id) return errorSnapshot('账号无效');
        ensureStore();
        if (!opts.force) {
            const cached = cache.get(id);
            if (!usageStale(cached, usage.autoIntervalMin, Date.now())) return cached;
        }
        const pending = inflight.get(id);
        if (pending) return pending;
        const job = runQuery(profile, usage).finally(() => inflight.delete(id));
        inflight.set(id, job);
        const snapshot = await job;
        cache.set(id, snapshot);
        persist();
        return snapshot;
    }

    // 弹窗「测试脚本」：同一条管线但不写缓存。
    async function testConfig(profile: any, usageDraft: any) {
        const usage = normalizeUsageConfig(usageDraft);
        return runQuery(profile, usage);
    }

    // 卡片自动刷新：对开启查询且过期的账号并发补查，批完回调一次（触发重渲染）。
    // 白名单外的「官方」模板不打扰（查了也只得到不支持文案）。
    function sweep(profiles: any, onChange: any) {
        const now = Date.now();
        const jobs: any[] = [];
        for (const profile of profiles || []) {
            const usage = normalizeUsageConfig(profile && profile.usage);
            if (!usage.enabled || inflight.has(profile.id)) continue;
            if (usage.template === 'official' && !officialSupported(profile, usage)) continue;
            const cached = peek(profile.id);
            // 凭据类失败但账号现在有密钥：上次可能用了未载完的脱敏配置，不能被长节流挡住重查。
            const retryAuth = usageAuthRetryDue(cached, profile, now);
            if (!retryAuth && !usageStale(cached, usage.autoIntervalMin, now)) continue;
            jobs.push(retryAuth ? queryAccountUsage(profile, {force: true}) : queryAccountUsage(profile));
        }
        if (!jobs.length) return;
        Promise.all(jobs).then(() => {
            if (typeof onChange === 'function') onChange();
        });
    }

    return {queryAccountUsage, testConfig, peek, invalidate, sweep};
}
