// @ts-check
// plan-cleanup.js：工作区 `.cadt/plan/` 计划文件的解析与「过期」分类（纯函数，可单测）。
//
// 只处理 `plan-<会话 slug>.md`（ai-plan-file.js 的固定命名），不碰仓库 `docs/*-plans/`
// 与 `.cadt/tmp/`。分类口径（docs/finished-plans/expired-plan-cleanup.md §3.2 + 附录 B2）：
//   · 孤儿（orphan）= 文件名里的 slug 找不到任何会话 → 唯一默认勾选的类别；
//   · 临时会话（temp）= 命中 `meta.temp` 会话：磁盘留档但会话列表不可见，仍可能在用；
//   · pending = 命中会话的计划未批准却已落盘（历史遗留 / 手工放置）；
//   · active = 命中会话的计划已批准（文件即在用版本）；
//   · stale = 命中会话仍在但会话里已无计划（磁盘残留）。
// mtime 阈值（默认 30 天）只是次要信号：产出 `expired` 标记供界面展示与排序，不参与默认勾选。
//
// **slug 清洗不可逆**，判定只能「对每个会话 id 调 planSessionSlug 生成集合再比对文件名」，
// 绝不能拿文件名里的 slug 反查会话表（会把活跃会话误判成孤儿）。

import {PLAN_DIR_REL, planSessionSlug} from './ai-plan-file.js';

/** 默认 mtime 阈值（天）：仅作展示与排序的次要信号。 */
export const PLAN_TTL_DAYS_DEFAULT = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

const PLAN_NAME_RE = /^plan-(.+)\.md$/;
// slug 只可能是 planSessionSlug 的输出（非 [A-Za-z0-9._-] 已压成 '-'）
const PLAN_SLUG_RE = /^[A-Za-z0-9._-]+$/;

/** 分类展示文案（徽标 / 说明用）。@type {Record<string, string>} */
export const PLAN_KIND_LABELS = {
    orphan: '孤儿',
    temp: '临时会话',
    pending: '未批准',
    stale: '残留',
    active: '在用',
    invalid: '未识别',
};

/** 分类排序权重（清单顺序：默认勾选 → 越可能该删的越靠前）。@type {Record<string, number>} */
export const PLAN_KIND_ORDER = {orphan: 0, temp: 1, pending: 2, stale: 3, active: 4, invalid: 5};

/**
 * 分类排序权重（未知分类排最后）。
 * @param {string} kind
 * @returns {number}
 */
function kindRank(kind) {
    const table = /** @type {Record<string, number>} */ (PLAN_KIND_ORDER);
    return table[kind] || 0;
}

/**
 * 解析计划文件名：只认 `plan-<slug>.md`，且 slug 已是文件名安全形态。
 * 含分隔符或 `..` 一律拒绝（与 Go 侧 ClearPlanFiles 的校验同口径）。
 * @param {unknown} name
 * @returns {{name: string, slug: string}|null} 不是计划文件名时 null
 */
export function parsePlanFileName(name) {
    const raw = String(name == null ? '' : name);
    if (!raw || raw !== raw.trim()) return null;
    if (raw.includes('/') || raw.includes('\\') || raw.includes('..')) return null;
    const m = PLAN_NAME_RE.exec(raw);
    if (!m) return null;
    const slug = m[1];
    if (!PLAN_SLUG_RE.test(slug)) return null;
    return {name: raw, slug};
}

/**
 * 计划文件绝对路径（预览 / 打开用）。文件名校验不过或根为空时返回空串。
 * @param {string} root 工作区根
 * @param {unknown} name 计划文件名
 * @returns {string}
 */
export function planCleanupPath(root, name) {
    const base = String(root == null ? '' : root).replace(/[\\/]+$/, '');
    const parsed = parsePlanFileName(name);
    if (!base || !parsed) return '';
    return base + '/' + PLAN_DIR_REL + '/' + parsed.name;
}

/**
 * @typedef {object} PlanSessionRef
 * @property {string} id 会话 id（原始值，未清洗）
 * @property {string} sessionTitle 会话标题
 * @property {string} planTitle 会话里 activePlan 的标题（没有计划时为空）
 * @property {boolean} temp 临时会话（磁盘留档、列表不可见）
 * @property {''|'pending'|'approved'} status activePlan 状态（没有计划时为空）
 */

/**
 * @typedef {object} PlanFileRef
 * @property {string} name 文件名
 * @property {number} mtimeMs 修改时间（毫秒）
 * @property {number} size 字节数
 */

/**
 * @typedef {object} PlanCleanupEntry
 * @property {string} name 文件名
 * @property {string} slug 文件名里的会话 slug
 * @property {number} mtimeMs 修改时间（毫秒）
 * @property {number} size 字节数
 * @property {boolean} expired 是否早于 mtime 阈值（次要信号）
 * @property {string} title 展示标题（计划标题 > 会话标题 > 文件名为空）
 * @property {string} kind orphan / temp / pending / stale / active / invalid
 * @property {string} reason 一句话分类理由
 * @property {string[]} sessionIds 命中的会话 id（删除后清 activePlan / 写墓碑用）
 * @property {boolean} defaultChecked 是否默认勾选（只孤儿）
 */

/**
 * 全局会话表 → slug 索引。**必须**逐会话算 slug（清洗不可逆，不能反查）。
 * 入参可以是 AISessionList 的 meta 原文解析结果，也可以是面板内存会话（字段同名）。
 * @param {unknown[]} sessions
 * @returns {Map<string, PlanSessionRef[]>}
 */
export function planSlugIndex(sessions) {
    /** @type {Map<string, PlanSessionRef[]>} */
    const index = new Map();
    for (const raw of Array.isArray(sessions) ? sessions : []) {
        if (!raw || typeof raw !== 'object') continue;
        const src = /** @type {{id?: unknown, title?: unknown, temp?: unknown, activePlan?: unknown}} */ (raw);
        const id = String(src.id == null ? '' : src.id);
        if (!id) continue;
        const plan = src.activePlan && typeof src.activePlan === 'object'
            ? /** @type {{title?: unknown, status?: unknown}} */ (src.activePlan)
            : null;
        const status = plan && plan.status === 'approved' ? 'approved' : (plan && plan.status === 'pending' ? 'pending' : '');
        /** @type {PlanSessionRef} */
        const ref = {
            id,
            sessionTitle: String(src.title == null ? '' : src.title),
            planTitle: plan && plan.title ? String(plan.title) : '',
            temp: src.temp === true,
            status,
        };
        const slug = planSessionSlug(id);
        const list = index.get(slug);
        if (list) list.push(ref);
        else index.set(slug, [ref]);
    }
    return index;
}

/**
 * 单个计划文件的分类。
 * @param {PlanFileRef} file
 * @param {{slugIndex?: Map<string, PlanSessionRef[]>, now?: number, ttlDays?: number}} [context]
 * @returns {PlanCleanupEntry}
 */
export function classifyPlanEntry(file, context) {
    const ctx = context || {};
    const now = Number(ctx.now) || Date.now();
    const ttlDays = Number(ctx.ttlDays) > 0 ? Number(ctx.ttlDays) : PLAN_TTL_DAYS_DEFAULT;
    const name = String((file && file.name) || '');
    const mtimeMs = Number(file && file.mtimeMs) || 0;
    const size = Number(file && file.size) || 0;
    const expired = mtimeMs > 0 && (now - mtimeMs) >= ttlDays * DAY_MS;
    /** @type {PlanCleanupEntry} */
    const entry = {
        name, slug: '', mtimeMs, size, expired, title: '',
        kind: 'invalid', reason: '文件名不符合 plan-*.md，未纳入清理范围',
        sessionIds: [], defaultChecked: false,
    };
    const parsed = parsePlanFileName(name);
    if (!parsed) return entry;
    entry.slug = parsed.slug;
    const matched = ctx.slugIndex instanceof Map ? (ctx.slugIndex.get(parsed.slug) || []) : [];
    if (!matched.length) {
        entry.kind = 'orphan';
        entry.reason = '对应会话已不存在（会话删除后留下的计划文件）';
        entry.defaultChecked = true;
        return entry;
    }
    entry.sessionIds = matched.map((sess) => sess.id);
    const titled = matched.find((sess) => sess.planTitle) || matched.find((sess) => sess.sessionTitle);
    if (titled) entry.title = titled.planTitle || titled.sessionTitle;
    // 临时会话：磁盘留档、列表不可见，但可能还活着（子代理 / 群聊成员），不默认清理
    const visible = matched.filter((sess) => sess.temp !== true);
    if (!visible.length) {
        entry.kind = 'temp';
        entry.reason = '对应会话是临时会话（列表不可见，可能仍在用）';
        return entry;
    }
    if (visible.some((sess) => sess.status === 'approved')) {
        entry.kind = 'active';
        entry.reason = '对应会话仍在，计划已批准（文件即当前版本）';
        return entry;
    }
    if (visible.some((sess) => sess.status === 'pending')) {
        entry.kind = 'pending';
        entry.reason = '计划未批准却已落盘（历史遗留或手工放置）';
        return entry;
    }
    entry.kind = 'stale';
    entry.reason = '对应会话仍在，但会话里已没有计划（磁盘残留）';
    return entry;
}

/**
 * 扫描结果 + 全局会话表 → 清单（默认勾选在前，同类按 mtime 从旧到新）。
 * @param {{files?: PlanFileRef[], sessions?: unknown[], now?: number, ttlDays?: number}} input
 * @returns {PlanCleanupEntry[]}
 */
export function buildPlanCleanupList(input) {
    const src = input || {};
    const slugIndex = planSlugIndex(Array.isArray(src.sessions) ? src.sessions : []);
    const context = {slugIndex, now: Number(src.now) || Date.now(), ttlDays: src.ttlDays};
    const entries = (Array.isArray(src.files) ? src.files : [])
        .filter((file) => !!file)
        .map((file) => classifyPlanEntry(file, context));
    entries.sort((a, b) => {
        if (a.defaultChecked !== b.defaultChecked) return a.defaultChecked ? -1 : 1;
        const rank = kindRank(a.kind) - kindRank(b.kind);
        if (rank) return rank;
        if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
        return a.name.localeCompare(b.name);
    });
    return entries;
}

/**
 * 清单汇总（界面说明与确认框文案用）。
 * @param {PlanCleanupEntry[]} entries
 * @param {Iterable<string>} [selectedNames]
 * @returns {{count: number, bytes: number, orphanCount: number, selectedCount: number, selectedBytes: number}}
 */
export function planCleanupTotals(entries, selectedNames) {
    const list = Array.isArray(entries) ? entries : [];
    const selected = selectedNames ? new Set(Array.from(selectedNames)) : new Set();
    let bytes = 0;
    let orphanCount = 0;
    let selectedCount = 0;
    let selectedBytes = 0;
    for (const entry of list) {
        const size = Number(entry.size) || 0;
        bytes += size;
        if (entry.kind === 'orphan') orphanCount++;
        if (selected.has(entry.name)) {
            selectedCount++;
            selectedBytes += size;
        }
    }
    return {count: list.length, bytes, orphanCount, selectedCount, selectedBytes};
}

/**
 * 墓碑守卫（附录 B3 方案 1）：标记时间不早于计划 ts 时拒绝补写与预览。
 * `planTs` 未知（0）时同样拦住——无法证明这份计划比「已清除」标记更新。
 * @param {number} clearedAt 标记文件里的毫秒时间戳（0 / 负数 = 没有标记）
 * @param {number} planTs session.activePlan.ts
 * @returns {boolean}
 */
export function shouldBlockPlanOpen(clearedAt, planTs) {
    const at = Number(clearedAt) || 0;
    if (at <= 0) return false;
    const ts = Number(planTs) || 0;
    return at >= ts;
}
