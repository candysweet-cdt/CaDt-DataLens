// palette-model.ts：命令面板的纯逻辑（菜单展开 / 标签拆分 / 分组 / 模糊评分）。
// 从 palette.js 抽出，使这部分可脱离 DOM 单测；渲染仍留在 palette.js。

type PaletteMenuItem = {
    sep?: boolean;
    disabled?: boolean;
    pluginCommand?: unknown;
    submenu?: readonly (PaletteMenuItem | null | undefined)[];
    label?: unknown;
    shortcut?: string;
    action?: () => unknown;
    icon?: string;
    iconHtml?: string;
    iconClass?: string;
};

export function flattenPaletteMenuActions(prefix: string, items: readonly (PaletteMenuItem | null | undefined)[]) {
    const actions: PaletteMenuItem[] = [];

    function visit(item: PaletteMenuItem | null | undefined) {
        // 插件命令由组合根按类别另外加入命令面板。
        if (!item || item.sep || item.disabled || item.pluginCommand) return;
        if (item.submenu?.length) {
            for (const child of item.submenu) visit(child);
            return;
        }
        if (typeof item.action !== 'function') return;
        actions.push({...item, label: prefix + '： ' + item.label, shortcut: item.shortcut || ''});
    }

    for (const item of items) visit(item);
    return actions;
}

// 组名 → 命名图标（键必须已在 core/icons.js 注册，否则静默渲染为空）。

const GROUP_ICONS: Record<string, string> = {
    '文件': 'file',
    '编辑': 'code',
    '格式': 'braces',
    '视图': 'eye',
    '工具': 'gear',
    '主题': 'star',
    '帮助': 'question',
    'AI': 'sparkles',
    '书签': 'bookmark',
    '阅读': 'book-open',
    '数据': 'database',
    '设置': 'gear',
    '插件': 'puzzle',
};
export const DEFAULT_GROUP_ICON = 'chevron-right';

// 中文冒号前缀拆分：'文件： Markdown' → {group:'文件', text:'Markdown'}。
// 无前缀（或空段）归入 group=''，渲染时不显示组标题。只认中文冒号：
// label 里可能出现的英文冒号（如路径、URL）不应被误拆成组。
/** @param {unknown} label @returns {{group: string, text: string}} */
export function parsePaletteLabel(label: unknown): { group: string; text: string; } {
    const s = String(label == null ? '' : label);
    const m = s.match(/^([^：]+)：\s*(.*)$/);
    if (m && m[1].trim() && m[2].trim()) {
        return {group: m[1].trim(), text: m[2].trim()};
    }
    return {group: '', text: s};
}

// 词首判定（对齐 Zed SearchEverywhere 的 wordAligned）：位置 0、分隔符之后、
// 驼峰大写这三点算「词首」。用来给子序列命中分层，并挡掉全散落在单词中间的噪音——
// 例如查 "main" 不该被 "sMArt step INto" 那种散乱子序列命中。
function isWordStart(text: string, index: number): boolean {
    if (index === 0) return true;
    const prev = text[index - 1];
    const cur = text[index];
    if (!/[a-z0-9]/.test(prev)) return true;
    return cur !== cur.toLowerCase() && prev === prev.toLowerCase();
}

// 模糊评分：整串命中 > 任意位置命中 > 子序列命中；不命中返回 -1。
// 用完整 label（含前缀）评分，保证搜「文件」能命中整组、搜「Markdown」能命中项。
/** @param {unknown} label @param {unknown} query @returns {number} */
export function fuzzyScore(label: unknown, query: unknown): number {
    if (!query) return 1;
    const q = String(query).toLowerCase();
    const l = String(label == null ? '' : label).toLowerCase();
    const idx = l.indexOf(q);
    if (idx === 0) return 100;
    if (idx > 0) return 60 - Math.min(idx, 40);
    let pi = 0;
    let aligned = 0;
    for (let i = 0; i < l.length && pi < q.length; i++) {
        if (l[i] === q[pi]) {
            if (isWordStart(l, i)) aligned++;
            pi++;
        }
    }
    if (pi !== q.length) return -1;
    // 一个词首都没踩上 = 纯散乱命中，判为噪音
    if (!aligned) return -1;
    return 30 + Math.min(aligned, 5) * 4;
}

// 按前缀分组 + 查询过滤。组按首次出现顺序（actions 已按菜单分类排好），
// 组内保持原顺序；无 action 函数的项（分隔符等）直接跳过。
export function groupActions(actions?: ReadonlyArray<{ sep?: boolean; disabled?: boolean; action?: () => void; label?: unknown; }>, query: unknown = ''): Array<{ group: string; icon: string; items: Array<{ action: object; text: string; }>; }> {
    const map = new Map();
    for (const action of actions || []) {
        if (!action || action.sep || action.disabled || typeof action.action !== 'function') continue;
        const label = String(action.label == null ? '' : action.label);
        if (fuzzyScore(label, query) < 0) continue;
        const {group, text} = parsePaletteLabel(label);
        let entry = map.get(group);
        if (!entry) {
            entry = {
                group,
                icon: group ? (GROUP_ICONS[group] || DEFAULT_GROUP_ICON) : '',
                items: [],
            };
            map.set(group, entry);
        }
        entry.items.push({action, text});
    }
    return [...map.values()];
}

/** @param {string} [group] @returns {string} */
export function groupIcon(group?: string): string {
    return (group && GROUP_ICONS[group]) || DEFAULT_GROUP_ICON;
}
