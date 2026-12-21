// new-file-menu.js：资源管理器「新建」子菜单的条目注册表、配置归一化与合成（纯函数）。
//
// 背景（docs/finished-plans/feature-evaluations-2026-11-18.md §1）：
// 菜单运行时 contextmenu.js 只认数据、条目没有稳定 id；这里把 id 化与配置合成收成单一来源。
// 配置进 settings.newFileMenu，沿用 datalens-settings 的 localStorage 通道，缺省零迁移。
//
// 语义约定：
//   - order 是一级条目的**显式顺序**（含 file.dialog / scratch / dir.dialog 三个结构项）。
//   - moreOrder 是「更多」二级的**显式顺序**；两个列表都没出现的内置类型按注册表 group 缺省归属。
//   - hidden 才是「不出现」；未知 id 一律丢弃，不 throw。

import {fileIconSpec} from '../core/fileicons.ts';
import {normalizeScratchExt} from '../core/scratch.ts';

export const SPECIAL_IDS = ['file.dialog', 'scratch', 'dir.dialog'];
export const SPECIAL_LABELS: Record<string, string> = {
    'file.dialog': '文件…',
    'scratch': '临时文件',
    'dir.dialog': '目录…',
};

// 内置文件类型单一来源。group 只决定「缺省落在哪」：top 一级 / more 「更多」二级。
export const BUILTIN_FILE_TYPES = [
    {id: 'type.md', label: 'Markdown 文件', name: '新建文件.md', group: 'top'},
    {id: 'type.txt', label: '文本文件', name: '新建文件.txt', group: 'top'},
    {id: 'type.py', label: 'Python 文件', name: '新建文件.py', group: 'top'},
    {id: 'type.js', label: 'JavaScript 文件', name: '新建文件.js', group: 'top'},
    {id: 'type.json', label: 'JSON 文件', name: '新建文件.json', group: 'top'},
    {id: 'type.go', label: 'Go 文件', name: '新建文件.go', group: 'top'},
    {id: 'type.java', label: 'Java 文件', name: '新建文件.java', group: 'top'},
    {id: 'type.csv', label: 'CSV 文件', name: '新建文件.csv', group: 'top'},
    {id: 'type.cpp', label: 'C++ 文件', name: '新建文件.cpp', group: 'top'},
    {id: 'type.vue', label: 'Vue 文件', name: '新建文件.vue', group: 'top'},
    {id: 'type.ts', label: 'TypeScript 文件', name: '新建文件.ts', group: 'more'},
    {id: 'type.html', label: 'HTML 文件', name: '新建文件.html', group: 'more'},
    {id: 'type.css', label: 'CSS 文件', name: '新建文件.css', group: 'more'},
    {id: 'type.sql', label: 'SQL 文件', name: '新建文件.sql', group: 'more'},
    {id: 'type.sh', label: 'Shell 脚本', name: '新建文件.sh', group: 'more'},
    {id: 'type.ps1', label: 'PowerShell 脚本', name: '新建文件.ps1', group: 'more'},
    {id: 'type.bat', label: '批处理文件', name: '新建文件.bat', group: 'more'},
    {id: 'type.kt', label: 'Kotlin 文件', name: '新建文件.kt', group: 'more'},
    {id: 'type.lua', label: 'Lua 脚本', name: '新建文件.lua', group: 'more'},
    {id: 'type.cdt', label: 'CaDt 文件', name: '新建文件.cdt', group: 'more'},
    {id: 'type.yaml', label: 'YAML 文件', name: '新建文件.yaml', group: 'more'},
    {id: 'type.xml', label: 'XML 文件', name: '新建文件.xml', group: 'more'},
    {id: 'type.toml', label: 'TOML 文件', name: '新建文件.toml', group: 'more'},
    {id: 'type.jsonl', label: 'JSONL 文件', name: '新建文件.jsonl', group: 'more'},
    {id: 'type.ini', label: 'INI 文件', name: '新建文件.ini', group: 'more'},
    {id: 'type.properties', label: 'Properties 文件', name: '新建文件.properties', group: 'more'},
];

export const DEFAULT_ORDER = [...SPECIAL_IDS, ...BUILTIN_FILE_TYPES.filter((t) => t.group === 'top').map((t) => t.id)];
export const DEFAULT_MORE_ORDER = BUILTIN_FILE_TYPES.filter((t) => t.group === 'more').map((t) => t.id);

export function defaultNewFileMenu() {
    return {order: [...DEFAULT_ORDER], moreOrder: [...DEFAULT_MORE_ORDER], hidden: []};
}

// normalizeNewFileMenu：损坏配置回退默认，绝不 throw。未知 id 与重复 id 直接丢弃。
export function normalizeNewFileMenu(raw: any) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaultNewFileMenu();
    const known = new Set([...SPECIAL_IDS, ...BUILTIN_FILE_TYPES.map((t) => t.id)]);
    const hidden = Array.isArray(raw.hidden)
        ? [...new Set(raw.hidden.filter((id: any) => typeof id === 'string' && known.has(id)))]
        : [];
    const order: any[] = [];
    if (Array.isArray(raw.order)) {
        for (const id of raw.order) {
            if (typeof id !== 'string' || !known.has(id) || order.includes(id)) continue;
            order.push(id);
        }
    }
    // 结构项即便不在 order 里也要有落点（否则用户再也找不到它）；
    // 内置类型不在 order 里是有意义的 —— 表示收进「更多」。
    // 反序遍历 + unshift，保证三个结构项即便全缺失也按 file.dialog / scratch / dir.dialog 归位
    for (const id of [...SPECIAL_IDS].reverse()) {
        if (!hidden.includes(id) && !order.includes(id)) order.unshift(id);
    }
    // moreOrder：显式化「更多」二级顺序；只保留已知且不在 order 的 id
    const moreOrder: any[] = [];
    if (Array.isArray(raw.moreOrder)) {
        for (const id of raw.moreOrder) {
            if (typeof id !== 'string' || !known.has(id) || order.includes(id) || moreOrder.includes(id)) continue;
            moreOrder.push(id);
        }
    }
    // 补全：内置类型不在 order 也不在 moreOrder → 按 DEFAULT_MORE_ORDER 顺序追加
    // （已在 order 的不补：它属于一级，不该同时出现在「更多」）
    for (const id of DEFAULT_MORE_ORDER) {
        if (!order.includes(id) && !moreOrder.includes(id)) moreOrder.push(id);
    }
    return {order, moreOrder, hidden};
}

// resolveNewFileMenu：配置 → 一级 / 「更多」二级条目。两组共用同一份注册表。
// 「更多」顺序由 moreOrder 显式决定（不再是无序兜底桶）。
export function resolveNewFileMenu(raw: any) {
    const config = normalizeNewFileMenu(raw);
    const hidden = new Set(config.hidden);
    const ordered = new Set(config.order);
    const byId = new Map();
    for (const type of BUILTIN_FILE_TYPES) byId.set(type.id, type);

    const typeEntry = (type: any) => ({
        id: type.id, kind: 'type', label: type.label, name: type.name, content: type.content || '',
    });
    const top: any[] = [];
    for (const id of config.order) {
        if (hidden.has(id)) continue;
        if (SPECIAL_IDS.includes(id)) {
            top.push({id, kind: 'special', label: SPECIAL_LABELS[id]});
            continue;
        }
        const type = byId.get(id);
        if (type) top.push(typeEntry(type));
    }
    const more: any[] = [];
    for (const id of config.moreOrder) {
        if (hidden.has(id) || ordered.has(id)) continue;
        const type = byId.get(id);
        if (type) more.push(typeEntry(type));
    }
    return {top, more, config};
}

// 以下函数供设置页使用：全部「输入旧配置 → 输出新配置」，不修改入参。

export function setMenuItemHidden(config: any, id: any, hidden: any) {
    const next = normalizeNewFileMenu(config);
    const wanted = !!hidden;
    next.hidden = wanted
        ? [...new Set([...next.hidden, id])]
        : next.hidden.filter((item: any) => item !== id);
    return next;
}

// reorderMenuItem：拖拽排序（区域感知）。
// 目标条目在哪个区域（order 一级 / moreOrder「更多」），拖动项就加入哪个区域：
//   - 目标在 order → 拖动项插到它前/后，并从 moreOrder 移除（若是「更多」条目则提升进一级）。
//   - 目标在 moreOrder → 拖动项插到它前/后，并从 order 移除（若是一级条目则降级进「更多」）。
// 未知 id / 同一条目 / 缺目标一律原样返回。
export function reorderMenuItem(config: any, draggedId: any, targetId: any, after: any) {
    const next = normalizeNewFileMenu(config);
    if (!draggedId || !targetId || draggedId === targetId) return next;
    const known = new Set([...SPECIAL_IDS, ...BUILTIN_FILE_TYPES.map((t) => t.id)]);
    if (!known.has(draggedId) || !known.has(targetId)) return next;
    const inOrder = next.order.includes(targetId);
    const inMore = next.moreOrder.includes(targetId);
    if (!inOrder && !inMore) return next;
    const from = inOrder ? 'order' : 'moreOrder';
    const to = inOrder ? 'order' : 'moreOrder';
    // 先从两个区都移除拖动项：跨区拖动（提升 / 降级）时不能残留在原区
    const list = next[to].filter((id: any) => id !== draggedId);
    let i = list.indexOf(targetId);
    if (i < 0) {
        list.push(draggedId);
    } else {
        if (after) i += 1;
        list.splice(i, 0, draggedId);
    }
    next[to] = list;
    const other = to === 'order' ? 'moreOrder' : 'order';
    next[other] = next[other].filter((id: any) => id !== draggedId);
    return next;
}

// fileTypeMenuItem：通用菜单项构造（iconHtml/iconClass 走 fileIconSpec，与既有外观一致）。
// action 收到的是完整 entry（含 name / content），调用方据此决定建空文件还是写模板。
export function fileTypeMenuItem(type: any, action: any) {
    const spec = fileIconSpec(type.name);
    const dot = type.name.lastIndexOf('.');
    return {
        label: type.label,
        shortcut: dot >= 0 ? type.name.slice(dot) : '',
        // iconHtml-exception: 文件类型图标走 fileIconSpec 域（core/fileicons*.js），非通用注册表语义
        iconHtml: spec.svg,
        iconClass: spec.className,
        action: () => action(type),
    };
}

// MB2：从 main.js 搬入的「新建文件类型」菜单项合成（纯函数，复用模块内 BUILTIN_FILE_TYPES）。
const NEW_FILE_TYPES = BUILTIN_FILE_TYPES.filter((t) => t.group === 'top').map(({id, ...type}) => type);
const NEW_FILE_TYPES_MORE = BUILTIN_FILE_TYPES.filter((t) => t.group === 'more').map(({id, ...type}) => type);

export function newFileTypeMenuItems(action: any) {
    return [
        ...NEW_FILE_TYPES.map((type) => fileTypeMenuItem(type, action)),
        {sep: true},
        {
            label: '更多',
            icon: 'more',
            submenu: NEW_FILE_TYPES_MORE.map((type) => fileTypeMenuItem(type, action)),
        },
    ];
}

// MB2：临时草稿「上次用过的扩展名」——走 persistSettingsLight 轻量出口（不触发全量重绘）。
// settings 是活对象，经 getter 延迟求值；persistSettingsLight 由宿主注入。
export function createRememberScratchExt(deps: {getSettings: () => any; persistSettingsLight: () => void}) {
    return function rememberScratchExt(ext: any) {
        const next = normalizeScratchExt(ext);
        const settings = deps.getSettings();
        if (settings.scratchExt === next) return next;
        settings.scratchExt = next;
        deps.persistSettingsLight();
        return next;
    };
}
