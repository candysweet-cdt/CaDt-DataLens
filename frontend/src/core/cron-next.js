// @ts-check
// cron-next.js：5 字段 cron（分 时 日 月 周）的解析与下次执行时间——与 internal/aischedule 的
// aiParseCronSpec / aiCronMatchDate / aiCronNextAfter **同一语义**（工具箱「Cron 下次执行」
// 与 AI 定时任务的表达式口径必须一致，两边测试互为镜像）：
//   · 支持 `*` `,` `-` `/`（步进）；周字段 0 与 7 都是周日；
//   · 日（dom）与周（dow）都受限时命中其一即可，否则取受限的那个（标准 cron 语义）；
//   · 分钟粒度；向后扫描最多 366 天（与 Go 相同上限）。
// 纯函数零依赖；Go 侧语义变更时这里同步改。

const FIELD_RANGES = [
    {lo: 0, hi: 59}, // 分
    {lo: 0, hi: 23}, // 时
    {lo: 1, hi: 31}, // 日
    {lo: 1, hi: 12}, // 月
    {lo: 0, hi: 7},  // 周
];

/**
 * 解析单个字段（照 aiParseCronField 口径）。
 * @param {string} field @param {number} lo @param {number} hi @param {number} fieldNo
 * @returns {{star: boolean, vals: Set<number>}|{error: string}}
 */
function parseCronField(field, lo, hi, fieldNo) {
    const trimmed = field.trim();
    if (trimmed === '') return {error: `第 ${fieldNo} 个字段为空`};
    const vals = new Set();
    for (const rawPart of trimmed.split(',')) {
        const part = rawPart.trim();
        let step = 1;
        let rangePart = part;
        const slash = part.indexOf('/');
        if (slash >= 0) {
            rangePart = part.slice(0, slash);
            const stepNum = Number(part.slice(slash + 1));
            if (!Number.isInteger(stepNum) || stepNum <= 0) {
                return {error: `第 ${fieldNo} 个字段的步进无效："${part.slice(slash + 1)}"`};
            }
            step = stepNum;
        }
        let loV = lo;
        let hiV = hi;
        if (rangePart === '*' || rangePart === '') {
            if (rangePart === '') return {error: `第 ${fieldNo} 个字段无效："${part}"`};
        } else if (rangePart.includes('-')) {
            // 照 Go SplitN(2)+Atoi 口径：'-5' / '1-' 的空段、'1-2-3' 的多段都报「范围无效」
            const bits = rangePart.split('-');
            if (bits.length !== 2 || bits[0] === '' || bits[1] === '') {
                return {error: `第 ${fieldNo} 个字段的范围无效："${rangePart}"`};
            }
            const a = Number(bits[0]);
            const b = Number(bits[1]);
            if (!Number.isInteger(a) || !Number.isInteger(b)) {
                return {error: `第 ${fieldNo} 个字段的范围无效："${rangePart}"`};
            }
            loV = a;
            hiV = b;
        } else {
            const n = Number(rangePart);
            if (!Number.isInteger(n)) return {error: `第 ${fieldNo} 个字段的数值无效："${rangePart}"`};
            loV = n;
            hiV = n;
        }
        if (loV < lo || hiV > hi || loV > hiV) {
            return {error: `第 ${fieldNo} 个字段超出范围 ${lo}-${hi}："${part}"`};
        }
        for (let v = loV; v <= hiV; v += step) vals.add(v);
    }
    const star = trimmed === '*' || (trimmed.startsWith('*/') && vals.size === hi - lo + 1);
    return {star, vals};
}

/**
 * 解析 5 字段表达式。返回 {ok:true, fields}|{ok:false, error}。
 * @param {string} spec
 * @returns {{ok: true, fields: Array<{star: boolean, vals: Set<number>}>}|{ok: false, error: string}}
 */
export function parseCronSpec(spec) {
    const parts = String(spec ?? '').trim().split(/\s+/).filter((p) => p !== '');
    if (parts.length !== 5) {
        return {ok: false, error: `需要 5 个字段（分 时 日 月 周），实际 ${parts.length} 个`};
    }
    /** @type {Array<{star: boolean, vals: Set<number>}>} */
    const fields = [];
    for (let i = 0; i < 5; i++) {
        const parsed = parseCronField(parts[i], FIELD_RANGES[i].lo, FIELD_RANGES[i].hi, i + 1);
        if ('error' in parsed) return {ok: false, error: parsed.error};
        fields.push(parsed);
    }
    // 周 7 与 0 都是周日（照 Go 侧口径）
    if (fields[4].vals.has(7)) fields[4].vals.add(0);
    return {ok: true, fields};
}

/**
 * 时刻匹配（照 aiCronMatchDate：dom 与 dow 都受限取 OR）。
 * @param {Array<{star: boolean, vals: Set<number>}>} fields
 * @param {Date} t
 * @returns {boolean}
 */
function specMatches(fields, t) {
    if (!fields[0].star && !fields[0].vals.has(t.getMinutes())) return false;
    if (!fields[1].star && !fields[1].vals.has(t.getHours())) return false;
    if (!fields[3].star && !fields[3].vals.has(t.getMonth() + 1)) return false;
    return dayMatches(fields, t);
}

/**
 * 当日是否可能命中（只看日 / 月 / 周三个字段；dom 与 dow 都受限取 OR）。
 * @param {Array<{star: boolean, vals: Set<number>}>} fields
 * @param {Date} t
 * @returns {boolean}
 */
function dayMatches(fields, t) {
    if (!fields[3].star && !fields[3].vals.has(t.getMonth() + 1)) return false;
    const domOK = fields[2].star || fields[2].vals.has(t.getDate());
    const dowOK = fields[4].star || fields[4].vals.has(t.getDay());
    const domRestricted = !fields[2].star;
    const dowRestricted = !fields[4].star;
    if (domRestricted && dowRestricted) return domOK || dowOK;
    if (domRestricted) return domOK;
    if (dowRestricted) return dowOK;
    return true;
}

/**
 * 严格晚于 after 的下一个匹配时刻（本地时区）；366 天内无命中返回 null。
 * @param {string} spec
 * @param {Date} after
 * @returns {Date|null}
 */
export function cronNextAfter(spec, after) {
    const parsed = parseCronSpec(spec);
    if (!parsed.ok) return null;
    const fields = parsed.fields;
    // 对齐 Go：截断到分钟再 +1 分钟（严格晚于）
    const t = new Date(after.getTime());
    t.setSeconds(0, 0);
    t.setMinutes(t.getMinutes() + 1);
    const limit = new Date(after.getTime());
    limit.setFullYear(limit.getFullYear() + 1);
    while (t < limit) {
        if (dayMatches(fields, t)) {
            const dayEnd = new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1, 0, 0, 0, 0);
            while (t < dayEnd && t < limit) {
                if (specMatches(fields, t)) return new Date(t.getTime());
                t.setMinutes(t.getMinutes() + 1);
            }
            // 内层扫完把 t 推到了次日 00:00（或已达 limit）：直接 continue 让外层
            // 重判那一天——**不能再 setDate(+1)**，否则把下一个匹配日整日跳过
            // （`0 0 * * *` 会隔天跳，审查实测）。t 已达 limit 时外层 while 自然退出。
            continue;
        }
        // 当天不命中：跳到明天 00:00 起（命中点可能在午夜整点；严格晚于由起始 +1min 保证）
        t.setDate(t.getDate() + 1);
        t.setHours(0, 0, 0, 0);
    }
    return null;
}

/**
 * 从 after 起最多 count 个执行时刻（用于「下次执行时间预览」）。
 * @param {string} spec @param {number} count @param {Date} [after] 默认当前时刻
 * @returns {Array<Date>} 解析失败返回空数组（调用方用 parseCronSpec 拿错误文案）
 */
export function cronNextTimes(spec, count, after = new Date()) {
    const times = [];
    let cursor = after;
    for (let i = 0; i < count; i++) {
        const next = cronNextAfter(spec, cursor);
        if (!next) break;
        times.push(next);
        cursor = next;
    }
    return times;
}
