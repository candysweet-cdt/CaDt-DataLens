// select-model.ts：统一下拉的纯计算层——零 DOM、零 window，全部可单测。
// 数据归一 / 分组 / 搜索打分 / 对齐判定 / 浮层几何 / 触发器文案 / 值集合运算都在这里；
// select-dom 只负责把这些结果画出来，select.ts 只管状态与事件。
//
// 与旧实现的数值兼容是硬要求：computePanelWidth / computePanelGeometry 从
// select-dropdown.ts 的 computePopWidth / computePopGeometry 原样迁移（含 up 翻转、
// 视口钳制、widen 两种宽度模式），默认 align='start' 时输出逐值相同。

import {scoreMatch} from '../completion.ts';
import type {
    SelectAlign, SelectChange, SelectLimits, SelectOption, SelectOptionInput,
    SelectOptions, SelectRect, SelectSearchFn, SelectSearchScope, SelectValue,
    SelectViewport, SelectWidthOptions,
} from './select-types.ts';
import {SELECT_LIMITS, SELECT_SEARCH_THRESHOLD, SELECT_WIDEN_DEFAULT} from './select-types.ts';

/** 原生 <option> 的最小结构（避免 model 依赖 DOM 类型）。 */
export type OptionLike = { text?: string; dataset?: { subtitle?: string; }; } | null;

/** 分组结果（保序）。 */
export type SelectGroup = { group: string; items: SelectOption[]; };

/**
 * 归一单个选项：字符串简写转对象，value 一律 String()，label 缺省补 value。
 * 缺 value（null / undefined）的输入直接丢弃——没有键的选项无法参与选中集合；
 * 但空字符串是合法键（「自动 / 默认 / 全部」这类占位选项），必须保留，否则会被丢成空下拉。
 */
export function normalizeOption(input: SelectOptionInput): SelectOption | null {
    if (input == null) return null;
    if (typeof input === 'string' || typeof input === 'number') {
        const value = String(input);
        return {value, label: value};
    }
    if (typeof input !== 'object') return null;
    if (input.value == null) return null;
    const value = String(input.value);
    const out: SelectOption = {value};
    if (input.label != null) out.label = String(input.label);
    else out.label = value;
    if (input.desc != null) out.desc = String(input.desc);
    if (input.group != null) out.group = String(input.group);
    if (input.icon != null) out.icon = String(input.icon);
    if (input.brandIcon != null) out.brandIcon = String(input.brandIcon);
    if (input.badge != null) out.badge = String(input.badge);
    if (input.disabled) out.disabled = true;
    if (Array.isArray(input.keywords) && input.keywords.length) out.keywords = input.keywords.map((k) => String(k));
    if (input.data !== undefined) out.data = input.data;
    return out;
}

/** 归一候选数组；重复 value 只保留首次出现（后出现的忽略，保持顺序稳定）。 */
export function normalizeItems(inputs: SelectOptionInput[] | null | undefined): SelectOption[] {
    const out: SelectOption[] = [];
    const seen = new Set<string>();
    for (const input of Array.isArray(inputs) ? inputs : []) {
        const opt = normalizeOption(input);
        if (!opt || seen.has(opt.value)) continue;
        seen.add(opt.value);
        out.push(opt);
    }
    return out;
}

/** 分组：无 group 的条目归到空串桶（不渲染组头），组头按首次出现顺序排列。 */
export function groupItems(items: SelectOption[], groupBy?: (opt: SelectOption) => string): SelectGroup[] {
    const groups: SelectGroup[] = [];
    const byKey = new Map<string, SelectGroup>();
    for (const opt of items) {
        const raw = typeof groupBy === 'function' ? groupBy(opt) : opt.group;
        const key = String(raw == null ? '' : raw);
        let bucket = byKey.get(key);
        if (!bucket) {
            bucket = {group: key, items: []};
            byKey.set(key, bucket);
            groups.push(bucket);
        }
        bucket.items.push(opt);
    }
    return groups;
}

/**
 * 默认打分（searchScope 三档）：
 *   · visible  —— label（缺省回退 value）+ desc + group，严格「所见即所得」
 *   · extended —— 再加 keywords
 *   · all      —— 再加 value
 * 命中权重：label 原始分，desc / group −200，keywords / value −300；同分由调用方保序。
 * 空查询返回 0（全量），不匹配返回 false。
 */
export function defaultSearchScore(query: string, opt: SelectOption, scope: SelectSearchScope = 'visible'): number | false {
    const q = String(query == null ? '' : query).trim();
    if (!q) return 0;
    const label = opt.label == null ? opt.value : opt.label;
    let best = -1;
    const mLabel = scoreMatch(q, label);
    if (mLabel) best = mLabel.score;
    if (opt.desc) {
        const m = scoreMatch(q, opt.desc);
        if (m) best = Math.max(best, m.score - 200);
    }
    if (opt.group) {
        const m = scoreMatch(q, opt.group);
        if (m) best = Math.max(best, m.score - 200);
    }
    if (scope === 'extended' || scope === 'all') {
        for (const kw of opt.keywords || []) {
            const m = scoreMatch(q, kw);
            if (m) best = Math.max(best, m.score - 300);
        }
    }
    if (scope === 'all') {
        const m = scoreMatch(q, opt.value);
        if (m) best = Math.max(best, m.score - 300);
    }
    return best >= 0 ? best : false;
}

/**
 * 过滤 + 分组：空查询全量按原顺序；非空按分数降序、同分保序，再按 groupBy 归组。
 * 过滤只影响展示，不改变已选集合。
 */
export function filterItems(
    items: SelectOption[],
    query: string,
    options: { search?: SelectSearchFn; scope?: SelectSearchScope; groupBy?: (opt: SelectOption) => string; } = {},
): SelectGroup[] {
    const q = String(query == null ? '' : query).trim();
    if (!q) return groupItems(items, options.groupBy);
    const scope = options.scope || 'visible';
    const scored: {opt: SelectOption; score: number; at: number;}[] = [];
    items.forEach((opt, at) => {
        const score = typeof options.search === 'function'
            ? options.search(q, opt)
            : defaultSearchScore(q, opt, scope);
        if (score === false || score < 0) return;
        scored.push({opt, score, at});
    });
    scored.sort((a, b) => b.score - a.score || a.at - b.at);
    return groupItems(scored.map((s) => s.opt), options.groupBy);
}

/** 当前筛选结果里的可选项数量（selectAll 的作用范围）。 */
export function countSelectable(groups: SelectGroup[]): number {
    return groups.reduce((sum, g) => sum + g.items.filter((it) => !it.disabled).length, 0);
}

/**
 * 水平对齐判定（align='auto' 时）。优先级：
 *   1. 弹层不比触发器宽 → start（两边等价）
 *   2. 右放不下、左放得下 → end
 *   3. 左放不下、右放得下 → start
 *   4. 两边都放不下 → 取空间大的一侧
 *   5. 两边都放得下 → 控件中心在视口右半 ? end : start
 * 第 5 条是「朝屏幕内侧展开」：纯空间判断会让设置页右侧的宽弹层继续向外伸，越飘越远。
 */
export function resolveAlign(
    rect: SelectRect,
    width: number,
    viewport: SelectViewport,
    edge: number = SELECT_LIMITS.edge,
    align: SelectAlign = 'auto',
): 'start' | 'end' {
    if (align === 'start' || align === 'end') return align;
    if (width - rect.width <= 0) return 'start';
    const spaceRight = viewport.width - edge - rect.left;
    const spaceLeft = rect.right - edge;
    const fitsRight = spaceRight >= width;
    const fitsLeft = spaceLeft >= width;
    if (!fitsRight && fitsLeft) return 'end';
    if (fitsRight && !fitsLeft) return 'start';
    if (!fitsRight && !fitsLeft) return spaceRight >= spaceLeft ? 'start' : 'end';
    return rect.left + rect.width / 2 > viewport.width / 2 ? 'end' : 'start';
}

/** 浮层宽度（迁自 computePopWidth，逐值一致）。 */
export function computePanelWidth(
    rect: SelectRect,
    viewport: SelectViewport,
    limits: SelectLimits = SELECT_LIMITS,
    options: SelectWidthOptions = {},
): number {
    const maxByViewport = Math.max(0, viewport.width - limits.edge * 2);
    const fixed = Number(options.fixedWidth);
    if (Number.isFinite(fixed) && fixed > 0) return Math.min(fixed, maxByViewport);
    const base = Math.max(rect.width, limits.minWidth);
    const ratio = Number(options.widenRatio);
    if (!(ratio > 1)) return Math.min(base, maxByViewport);
    const cap = Math.min(Math.max(base, rect.width * ratio), maxByViewport);
    const content = Number(options.contentWidth);
    const wanted = Number.isFinite(content) ? Math.max(base, content) : base;
    return Math.min(wanted, cap);
}

/**
 * 浮层几何（迁自 computePopGeometry，新增 align）：优先向下，下方放不下且上方更宽裕时向上；
 * 高度同时受 maxHeight 与可用空间约束；水平按 resolveAlign 定左右缘。
 */
export function computePanelGeometry(
    rect: SelectRect,
    viewport: SelectViewport,
    naturalHeight: number,
    limits: SelectLimits = SELECT_LIMITS,
    options: SelectWidthOptions = {},
): { width: number; height: number; left: number; top: number; up: boolean; align: 'start' | 'end'; } {
    const {gap, edge, maxHeight} = limits;
    const width = computePanelWidth(rect, viewport, limits, options);
    const below = Math.max(0, viewport.height - rect.bottom - gap - edge);
    const above = Math.max(0, rect.top - gap - edge);
    const wanted = Math.min(Math.max(0, naturalHeight), maxHeight);
    const up = below < wanted && above > below;
    const available = up ? above : below;
    const height = Math.min(wanted, available);
    const align = resolveAlign(rect, width, viewport, edge, options.align || 'start');
    const rawLeft = align === 'end' ? rect.right - width : rect.left;
    const left = Math.max(edge, Math.min(rawLeft, viewport.width - width - edge));
    const top = up
        ? Math.max(edge, rect.top - gap - height)
        : Math.max(edge, Math.min(rect.bottom + gap, viewport.height - edge - height));
    return {width, height, left, top, up, align};
}

/**
 * 浮层超宽倍数：读 data-pop-widen / data-pop-widen-max（静态声明与动态创建共用）。
 * 默认 0（宽度 = 触发器宽）：不放大，也不截断——超宽文本由 CSS 断行
 * （.ss-opt .ss-label 默认 white-space:normal），打开下拉看到的永远是全文。
 * 只有显式声明 data-pop-widen 才允许拉宽（data-pop-widen-max 给倍数，默认 1.5）。
 */
export function widenRatioOf(attrs: { getAttribute(name: string): string | null; } | null): number {
    if (!attrs) return 0;
    const flag = attrs.getAttribute('data-pop-widen');
    if (flag == null || flag === 'false' || flag === '0') return 0;
    const ratio = parseFloat(String(attrs.getAttribute('data-pop-widen-max') || ''));
    return Number.isFinite(ratio) && ratio > 1 ? ratio : SELECT_WIDEN_DEFAULT;
}

/**
 * 超宽倍数：直接读参数对象（核心路径）。默认 0（宽度 = 触发器宽，超宽文本断行不截断）；
 * 显式 widen:true 用默认 1.5 倍，数字 >1 即自定义倍数。
 */
export function widenRatioFromOptions(o: SelectOptions): number {
    if (o.widen === true) return SELECT_WIDEN_DEFAULT;
    if (typeof o.widen === 'number') return o.widen > 1 ? o.widen : 0;
    return 0;
}

/** 原生 <option> 的主/副标题拆分（静态声明适配用）。 */
export function optionLabelParts(option: OptionLike): { title: string; subtitle: string; } {
    return {
        title: option ? String(option.text || '') : '',
        subtitle: option && option.dataset ? String(option.dataset.subtitle || '') : '',
    };
}

/** 触发器文案：多选走计数/空选文案，单选走选中项 label 或 placeholder。 */
export function resolveTriggerText(picked: SelectOption[], o: SelectOptions): string {
    if (o.multiple) {
        const count = picked.length;
        if (!count) return o.emptyLabel == null ? '未启用' : String(o.emptyLabel);
        return typeof o.countLabel === 'function' ? o.countLabel(count, picked) : '已勾选 ' + count + ' 个';
    }
    const one = picked[0];
    if (one) return one.label == null ? one.value : one.label;
    return o.placeholder == null ? '' : String(o.placeholder);
}

/** 是否显示搜索框：'auto' 按候选数，布尔直接取值。 */
export function resolveSearchable(o: SelectOptions, itemCount: number): boolean {
    if (o.searchable === 'auto') return itemCount > (o.searchThreshold == null ? SELECT_SEARCH_THRESHOLD : o.searchThreshold);
    return !!o.searchable;
}

/** 按 items 顺序排列的已选值（副本），过滤掉失效引用。 */
export function orderedValues(items: SelectOption[], selected: ReadonlySet<SelectValue>): SelectValue[] {
    return items.map((it) => it.value).filter((v) => selected.has(v));
}

/** 按 items 顺序排列的已选对象。 */
export function orderedItems(items: SelectOption[], selected: ReadonlySet<SelectValue>): SelectOption[] {
    return items.filter((it) => selected.has(it.value));
}

/** 切换一个值的选中态，返回按 items 顺序排列的新数组（去重）。 */
export function toggleValue(values: SelectValue[], items: SelectOption[], value: SelectValue): SelectValue[] {
    const set = new Set((Array.isArray(values) ? values : []).map((v) => String(v)));
    const key = String(value);
    if (set.has(key)) set.delete(key);
    else set.add(key);
    return orderedValues(items, set);
}

/** 下一个可选项索引（循环、跳过 disabled）；没有可选项返回 -1。 */
export function nextEnabledIndex(items: SelectOption[], from: number, delta: number): number {
    const n = items.length;
    if (!n) return -1;
    let i = from < 0 ? (delta > 0 ? -1 : 0) : from;
    for (let k = 0; k < n; k++) {
        i = (i + delta + n) % n;
        if (!items[i].disabled) return i;
    }
    return -1;
}

/** 首个 / 末个可选项索引；没有返回 -1。 */
export function edgeEnabledIndex(items: SelectOption[], first: boolean): number {
    if (first) return items.findIndex((it) => !it.disabled);
    for (let i = items.length - 1; i >= 0; i--) if (!items[i].disabled) return i;
    return -1;
}

/** 组装变更快照。 */
export function buildChange(
    items: SelectOption[],
    selected: ReadonlySet<SelectValue>,
    source: 'user' | 'api',
    delta?: { added?: SelectValue; removed?: SelectValue; },
): SelectChange {
    const picked = orderedItems(items, selected);
    const change: SelectChange = {
        values: picked.map((it) => it.value),
        items: picked,
        source,
    };
    if (delta && delta.added != null) change.added = delta.added;
    if (delta && delta.removed != null) change.removed = delta.removed;
    return change;
}
