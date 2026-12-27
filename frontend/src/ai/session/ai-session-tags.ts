// ai-session-tags.ts：会话自定义标签（tags）的纯函数与纯簿记。
//
// 边界：本模块零 DOM、零 localStorage / kv-store 依赖（可被 ai-session-store.ts 直接 import，
// 也满足 packages-boundary 对 session-store 的约束）。持久化接线在 ai-session-store.ts /
// ai-session-normalize.ts，颜色偏好读写与弹层 DOM 在 ai-session-tags-view.ts。
//
// 规则真源：docs/unfinished-plans/ai-session-tags.md §3.3 / §3.4（D1 自适应 badge、D3 硬上限）。
//   · 单标签 ≤ 20 个 Unicode 码点（Array.from 计数，emoji 不按 2 码元算）；
//   · 每会话 ≤ 8 个标签；比较键为小写（Work 与 work 同标签，保留先出现的显示大小写）；
//   · 写入口（UI）超限拒绝并给错误文案；读入口（meta 归一）兜底截断清洗。

export const SESSION_TAG_MAX_LEN = 20;
export const SESSION_TAGS_MAX_COUNT = 8;
export const SESSION_TAG_PALETTE_SIZE = 8;
export const TAG_CHIP_COMPARE_LOCALE = 'zh-Hans-CN';

export type SessionTagTarget = {
    id: string;
    title?: string;
    tags?: string[];
    group?: string;
    archivedAt?: number | null;
};

export type TagFilterMode = 'any' | 'all';
export type TagBadgeLayout = 'none' | 'inline' | 'below';

/** 颜色偏好字典（键 = 标签显示名，值 = 0..7 色板序号）。 */
export type TagColorMap = Record<string, number>;

/** 单标签清洗（不截断字数）：去首尾空白、剥开头 #、剔控制字符、内部连续空白折叠。 */
function cleanTagRaw(raw: unknown): string {
    if (typeof raw !== 'string') return '';
    return raw
        .replace(/[\u0000-\u001F\u007F]/g, ' ')
        .trim()
        .replace(/^#+/, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/** 单标签完整归一（含 20 码点截断）；非字符串或清洗后为空返回 ''。 */
export function normalizeTag(raw: unknown): string {
    const cleaned = cleanTagRaw(raw);
    if (!cleaned) return '';
    return Array.from(cleaned).slice(0, SESSION_TAG_MAX_LEN).join('').trim();
}

/** 大小写无关的比较键（清洗 # / 控制字符 / 连续空白后小写；不截断字数，避免长名前 20 字误撞）。 */
export function tagKey(value: unknown): string {
    return cleanTagRaw(value).toLowerCase();
}

/** 会话 tags 字段的读盘 / 入参归一：非数组 → []，去脏、按小写去重保留先现写法、截前 8 个。 */
export function normalizeSessionTags(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        if (typeof item !== 'string') continue;
        const tag = normalizeTag(item);
        if (!tag) continue;
        const key = tagKey(tag);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(tag);
        if (out.length >= SESSION_TAGS_MAX_COUNT) break;
    }
    return out;
}

/**
 * 写入口（UI 添加标签）校验：超限不截断而是拒绝，返回可展示的中文错误原因。
 * 成功返回归一后的标签；重名 / 满 8 个 / 空名 / 超 20 码点都走 {ok:false}。
 */
export function validateSessionTagInput(
    currentTags: readonly string[] | undefined | null,
    raw: unknown,
): {ok: true; tag: string} | {ok: false; error: string} {
    const cleaned = cleanTagRaw(raw);
    if (!cleaned) return {ok: false, error: '标签名不能为空'};
    if (Array.from(cleaned).length > SESSION_TAG_MAX_LEN) {
        return {ok: false, error: '单个标签不能超过 ' + SESSION_TAG_MAX_LEN + ' 个字'};
    }
    const existing = normalizeSessionTags(currentTags);
    const key = tagKey(cleaned);
    if (existing.some((t) => tagKey(t) === key)) {
        return {ok: false, error: '该会话已有相同标签'};
    }
    if (existing.length >= SESSION_TAGS_MAX_COUNT) {
        return {ok: false, error: '每个会话最多 ' + SESSION_TAGS_MAX_COUNT + ' 个标签'};
    }
    return {ok: true, tag: cleaned};
}

/** 纯函数：在标签数组里切换一个已有标签（有则去、无则加）；超限或重名时不静默截断，原样返回。 */
export function toggleSessionTag(tags: readonly string[] | undefined, tag: string): string[] {
    const current = normalizeSessionTags(tags);
    const key = tagKey(tag);
    if (current.some((t) => tagKey(t) === key)) {
        return current.filter((t) => tagKey(t) !== key);
    }
    const check = validateSessionTagInput(current, tag);
    return check.ok ? [...current, check.tag] : current;
}

// ---------- 颜色偏好（纯字典运算；读写 localStorage 在 view 层） ----------

/** 稳定哈希取 0..7：同一标签名在未显式改色时永远同色。 */
export function tagHashIndex(tag: string): number {
    let h = 2166136261;
    for (const ch of String(tag || '')) {
        h ^= ch.codePointAt(0) || 0;
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0) % SESSION_TAG_PALETTE_SIZE;
}

/** 读盘归一：按 D3 清洗键名（剥 # / 控制字符 / 截 20 码点），同 tagKey 去重，值限 0..7。 */
export function normalizeTagColorMap(raw: unknown): TagColorMap {
    const out: TagColorMap = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [k, v] of Object.entries(raw)) {
        const name = normalizeTag(k);
        if (!name || typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v >= SESSION_TAG_PALETTE_SIZE) continue;
        for (const alias of Object.keys(out)) {
            if (tagKey(alias) === tagKey(name)) delete out[alias];
        }
        out[name] = v;
    }
    return out;
}

function colorMapKeyOf(colors: TagColorMap, tag: string): string | null {
    const key = tagKey(tag);
    return key ? Object.keys(colors).find((k) => tagKey(k) === key) || null : null;
}

/** 删除字典里所有与 tag 同比较键的键（含历史大小写 / # 前缀别名）。 */
function deleteColorAliases(colors: TagColorMap, tag: string): void {
    const key = tagKey(tag);
    if (!key) return;
    for (const k of Object.keys(colors)) {
        if (tagKey(k) === key) delete colors[k];
    }
}

/** 查标签颜色序号：显式偏好优先（大小写不敏感命中），缺省按标签名哈希。 */
export function resolveTagColorIndex(tag: string, colors: TagColorMap): number {
    const key = colorMapKeyOf(colors || {}, tag);
    const idx = key != null ? colors[key] : NaN;
    return Number.isInteger(idx) && idx >= 0 && idx < SESSION_TAG_PALETTE_SIZE ? idx : tagHashIndex(tag);
}

/** 返回新字典：给指定标签写颜色序号，清除全部别名并以归一显示名落键。 */
export function withTagColor(colors: TagColorMap, tag: string, colorIndex: number): TagColorMap {
    const name = normalizeTag(tag);
    if (!name) return {...colors};
    const idx = Math.max(0, Math.min(SESSION_TAG_PALETTE_SIZE - 1, Math.trunc(Number(colorIndex) || 0)));
    const next = {...colors};
    deleteColorAliases(next, name);
    next[name] = idx;
    return next;
}

/** 改名迁移颜色键：目标已有显式颜色则保留目标色，否则沿用源色；源键（含别名）清除。 */
export function renameTagColorEntry(colors: TagColorMap, from: string, to: string): TagColorMap {
    const target = normalizeTag(to);
    if (!target) return {...colors};
    const next = {...colors};
    const fromKey = colorMapKeyOf(next, from);
    const toKey = colorMapKeyOf(next, target);
    const sourceColor = fromKey != null ? next[fromKey] : undefined;
    // 仅当「目标另有独立的显式色」时保留目标色；同键改名（仅大小写）仍要迁移到新显示名
    const keepTargetColor = toKey != null && toKey !== fromKey;
    deleteColorAliases(next, from);
    if (fromKey != null && !keepTargetColor && sourceColor != null) next[target] = sourceColor;
    return next;
}

/** 删除标签时清理其颜色键（大小写不敏感，含历史别名）。 */
export function removeTagColorEntry(colors: TagColorMap, tag: string): TagColorMap {
    const next = {...colors};
    deleteColorAliases(next, tag);
    return next;
}

// ---------- D1 自适应 badge 布局（纯函数） ----------

/** 文本像素宽估算：CJK / 全角（码点 > 0x2E7F）按 fontSize 全宽，窄字符按 0.56 * fontSize。 */
export function estimateTextPx(text: unknown, fontSize = 11): number {
    let width = 0;
    for (const ch of String(text == null ? '' : text)) {
        const cp = ch.codePointAt(0) || 0;
        width += cp > 0x2E7F ? fontSize : fontSize * 0.56;
    }
    return width;
}

/** 单个 badge 估算宽：左右内边距 12 + 色点 5 + 边框 2（与 view 层 CSS 对应）+ 文字宽。 */
export function tagBadgeWidth(tag: string): number {
    return estimateTextPx(tag, 11) + 19;
}

export function badgesTotalPx(tags: readonly string[], count: number): number {
    const slice = tags.slice(0, Math.max(0, count));
    const total = slice.reduce((sum, tag) => sum + tagBadgeWidth(tag), 0);
    return total + Math.max(0, slice.length - 1) * 4;
}

/**
 * D1：0 → none；1 → 恒 inline；2 → 剩余标题宽 ≥ min(120, 行宽一半) 时 inline，否则 below；
 * ≥3 → below（视图层最多画 3 个 + +N）。rowContentPx 非法 / 未测到时回落 236。
 */
export function tagBadgeLayout(tags: readonly string[] | undefined | null, rowContentPx = 236): TagBadgeLayout {
    const list = Array.isArray(tags) ? tags.filter(Boolean) : [];
    if (!list.length) return 'none';
    if (list.length === 1) return 'inline';
    if (list.length >= 3) return 'below';
    const width = Number.isFinite(rowContentPx) && rowContentPx > 0 ? rowContentPx : 236;
    const minRemainPx = Math.min(120, Math.floor(width * 0.5));
    return width - badgesTotalPx(list, 2) >= minRemainPx ? 'inline' : 'below';
}

export type TagBadgeFlags = {
    pinned?: boolean;
    schedCount?: number;
    hasOrchBadges?: boolean;
    overLimit?: boolean;
};

/**
 * 条目内容区给标题 + tags 的可用宽度预算。渲染（renderItem）与结构键（itemTokenInputOf）
 * 必须共用同一个函数，否则会出现 token 判 inline 而 DOM 画 below 的错配。
 * 首帧 / 测试夹具未挂载测不到 clientWidth（=0）时回落 236。
 */
export function tagRowContentWidth(listWidthPx: number, flags: TagBadgeFlags = {}): number {
    if (!(Number(listWidthPx) > 0)) return 236;
    const schedCount = Math.min(3, Math.max(0, Math.floor(Number(flags.schedCount) || 0)));
    // 基础预留含工作区分组缩进（17px，子分组 37px 时仍略保守）+ 右侧操作区与 meta 文本净空
    const reserved = 113
        + (flags.pinned ? 20 : 0)
        + schedCount * 44
        + (flags.hasOrchBadges ? 100 : 0)
        + (flags.overLimit ? 40 : 0);
    return Math.max(120, Math.floor(listWidthPx) - reserved);
}

/** 计入条目 structure token 的 tags 指纹：含布局模式与全部有序 tags，不含颜色序号。 */
export function tagBadgeToken(tags: readonly string[], layout: TagBadgeLayout): string {
    return layout + ':' + tags.length + ':' + tags.join('\u001e');
}

export function tagBadgePlan(tags: unknown, listWidthPx: number, flags: TagBadgeFlags = {}): {
    layout: TagBadgeLayout;
    rowContentPx: number;
    token: string;
} {
    const list = Array.isArray(tags) ? tags.filter((t): t is string => typeof t === 'string' && !!t) : [];
    const rowContentPx = tagRowContentWidth(listWidthPx, flags);
    const layout = tagBadgeLayout(list, rowContentPx);
    return {layout, rowContentPx, token: tagBadgeToken(list, layout)};
}

// ---------- 聚合、筛选与生命周期清洗（纯函数） ----------

export function tagMatchesFilter(
    tags: readonly string[] | undefined | null,
    selected: readonly string[],
    mode: TagFilterMode = 'any',
): boolean {
    if (!selected || !selected.length) return true;
    const own = new Set((tags || []).map(tagKey));
    return mode === 'all'
        ? selected.every((t) => own.has(tagKey(t)))
        : selected.some((t) => own.has(tagKey(t)));
}

export type UsedTagCount = {name: string; count: number};

/**
 * 聚合标签名录与使用会话数（同名跨会话合并计数，大小写不敏感归并到首次出现的显示名）。
 * 默认统计全部会话（含归档，供标签管理弹窗显示总会话数）；includeArchived=false 时只算未归档（供 chips）。
 * 排序：使用数降序，再按 zh-Hans-CN 名称升序。
 */
export function collectUsedTags(
    sessions: readonly SessionTagTarget[] | undefined | null,
    opts: {includeArchived?: boolean} = {},
): UsedTagCount[] {
    const includeArchived = opts.includeArchived !== false;
    const buckets = new Map<string, {name: string; count: number}>();
    const seenSessions = new Set<string>();
    for (const session of sessions || []) {
        if (!session || !session.id || seenSessions.has(session.id)) continue;
        seenSessions.add(session.id);
        if (!includeArchived && session.archivedAt) continue;
        const tags = normalizeSessionTags(session.tags);
        if (!tags.length) continue;
        for (const tag of tags) {
            const key = tagKey(tag);
            const hit = buckets.get(key);
            if (hit) hit.count += 1;
            else buckets.set(key, {name: tag, count: 1});
        }
    }
    return [...buckets.values()].sort((a, b) =>
        b.count - a.count || a.name.localeCompare(b.name, TAG_CHIP_COMPARE_LOCALE));
}

/** 侧栏标签区是否存在（单一判据：有 ≥1 个未归档且归一后带有效标签的会话，由调用方决定过滤口径）。 */
export function hasTaggedSessions(sessions: readonly SessionTagTarget[] | undefined | null, opts: {includeArchived?: boolean} = {}): boolean {
    const includeArchived = !!opts.includeArchived;
    return (sessions || []).some((s) => !!s && (includeArchived || !s.archivedAt) && normalizeSessionTags(s.tags).length > 0);
}

/**
 * 过滤「标签 ›」分区内的会话：只取带标签会话（默认未归档），按 tagFilterSel（OR/AND）+ 额外
 * 过滤（如搜索词）过滤，按 id 去重，再按 activityOf 倒序（同刻按 id 稳定排序）。
 */
export function filterTaggedSessions<T extends SessionTagTarget>(
    sessions: readonly T[] | undefined | null,
    selected: readonly string[],
    mode: TagFilterMode = 'any',
    opts: {includeArchived?: boolean; extraFilter?: (session: T) => boolean; activityOf?: (session: T) => number} = {},
): T[] {
    const seen = new Set<string>();
    const out: T[] = [];
    const includeArchived = !!opts.includeArchived;
    const activityOf = opts.activityOf || ((s: T) => Number((s as Record<string, unknown>).updatedAt) || 0);
    for (const session of sessions || []) {
        if (!session || !session.id || seen.has(session.id)) continue;
        if (!includeArchived && session.archivedAt) continue;
        const tags = normalizeSessionTags(session.tags);
        if (!tags.length || !tagMatchesFilter(tags, selected, mode)) continue;
        if (opts.extraFilter && !opts.extraFilter(session)) continue;
        seen.add(session.id);
        out.push(session);
    }
    return out.sort((a, b) => activityOf(b) - activityOf(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * chip 选中集清洗：剔除已不在 usedTags 中的标签（使用数归零 / 全局删除）；
 * sectionVisible=false 时清空整个选中集（防分区隐藏后残留不可见筛选）。
 * 返回新数组；调用方比较引用或内容决定是否重绘。
 */
export function pruneTagFilterSelection(selected: readonly string[], usedNames: readonly string[], sectionVisible: boolean): string[] {
    if (!sectionVisible) return [];
    const allowed = new Set(usedNames.map(tagKey));
    const out: string[] = [];
    const seen = new Set<string>();
    for (const tag of selected) {
        const key = tagKey(tag);
        if (!allowed.has(key) || seen.has(key)) continue;
        seen.add(key);
        out.push(tag);
    }
    return out;
}

// ---------- 全局批量重命名 / 删除（就地改 session.tags，返回实际变更会话列表） ----------

/**
 * 批量把 from 改名为 to（大小写或精确相等由调用方先判；新名经 normalizeTag 清洗截断）。
 * 目标重名自动合并：会话里若已有 to（同 tagKey）则只移除 from 不重复追加，1:1 替换不会突破 8 上限。
 * 返回的 changed 数组供宿主一次性 persistSessions，避免 N 个会话触发 N 次全量写盘。
 */
export function renameTagEverywhere<T extends SessionTagTarget>(
    sessions: readonly T[],
    from: string,
    to: unknown,
): {from: string; to: string; changed: T[]} {
    const sourceKey = tagKey(from);
    const target = normalizeTag(to);
    const targetKey = tagKey(target);
    if (!sourceKey || !target) return {from, to: target, changed: []};
    const changed: T[] = [];
    for (const session of sessions || []) {
        if (!session || !Array.isArray(session.tags)) continue;
        let hit = false;
        const next: string[] = [];
        const seen = new Set<string>();
        for (const rawTag of session.tags) {
            const key = tagKey(rawTag);
            if (!key || seen.has(key)) continue;
            const value = key === sourceKey ? (hit ? '' : target) : normalizeTag(rawTag);
            hit = hit || key === sourceKey;
            const finalKey = tagKey(value);
            if (!value || !finalKey || seen.has(finalKey)) continue;
            seen.add(finalKey);
            next.push(value);
        }
        const normalized = normalizeSessionTags(next);
        const prev = normalizeSessionTags(session.tags);
        if (hit && (prev.length !== normalized.length || prev.some((t, i) => t !== normalized[i]))) {
            session.tags = normalized;
            changed.push(session);
        }
    }
    return {from, to: target, changed};
}

/** 从所有会话（含归档，由调用方传全集）剔除指定标签；返回实际变更会话列表。 */
export function removeTagEverywhere<T extends SessionTagTarget>(sessions: readonly T[], name: string): T[] {
    const targetKey = tagKey(name);
    if (!targetKey) return [];
    const changed: T[] = [];
    for (const session of sessions || []) {
        if (!session || !Array.isArray(session.tags) || !session.tags.length) continue;
        if (!session.tags.some((t) => tagKey(t) === targetKey)) continue;
        session.tags = session.tags.filter((t) => tagKey(t) !== targetKey);
        changed.push(session);
    }
    return changed;
}
