// keybindings.ts：快捷键动作的单一来源（显示 + 分发共用同一张表）。
//
// 背景：设置页快捷键表原先是 index.html 里手抄的一份静态 HTML，与 main.js 的真实绑定
// 各自维护、已经漂移——表里写「全屏 F11」「重命名 F2 / Shift+F6」，而代码里 F11 实为
// 「切换行书签」、F2/Shift+F2 实为「跳书签」，重命名根本没有键盘快捷键（只有右键菜单）。
// 现在这张表由本文件生成，文案只有一份；护栏测试再把它与 main.js 的真实绑定对账。
//
// 三套风格（settings.keyStyle；运行时由 core/keymap.js 查表分发，切换立即生效）：
//   - candysweet（默认）：本软件当前实际生效的键位（JetBrains / VS Code 混合体）。
//     **这一列必须与真实绑定逐字一致**，否则表格又会骗人。
//   - jetbrains：对齐 IDEA / DataGrip。
//   - vscode：对齐 VS Code。
//
// 一个动作可以绑多个组合：keys[style] 是数组，数组里每一项都能独立触发该动作
// （例：重做 = Ctrl+Y / Ctrl+Shift+Z；VS Code 风格的全局搜索 = Ctrl+P / Ctrl+Shift+F）。
// 非组合键的特殊触发（双击 Shift）用 DOUBLE_SHIFT 表示，不进分发索引，由
// core/shift-double-tap.js 单独结算——该风格不含 DOUBLE_SHIFT 时双击 Shift 不触发。
//
// kind：
//   - 'key'  真实键盘组合，参与风格内冲突检测；**在风格间有差异时必须能被 keymap 分发**
//   - 'text' 描述性文本（鼠标手势 / 菜单路径 / 多键组合说明），不参与冲突检测
//
// 平台化：表里的 'Ctrl+' 是规范写法（Windows / Linux 的 Control 键，mac 上由
// core/keymap.ts 归一成 Cmd）。**显示文案一律走本文件的 getShortcut /
// shortcutsByGroup / renderShortcutsTable（内部经 core/platform/accel.ts 的 displayAccel），
// 不要在业务代码里手拼 'Ctrl+' 字符串**——mac 上那样会显示错。

import {displayAccel} from './platform/accel.ts';
import {IS_MAC} from './platform/platform.ts';

// 一条快捷键绑定。keys 按风格 id 索引（三套风格），数组里每项都能独立触发。
type KeyBinding = {
    id: string;
    group: string;
    label: string;
    kind: 'key' | 'text';
    keys: Record<string, string[]>;
};

export const KEY_STYLE_CANDYSWEET = 'candysweet';
export const KEY_STYLE_JETBRAINS = 'jetbrains';
export const KEY_STYLE_VSCODE = 'vscode';
export const DEFAULT_KEY_STYLE = KEY_STYLE_CANDYSWEET;

// 特殊触发（非组合键）：双击 Shift → 全局搜索
export const DOUBLE_SHIFT = '双击 Shift';

export const KEY_STYLES = [
    {id: KEY_STYLE_CANDYSWEET, name: 'CandySweet（默认）'},
    {id: KEY_STYLE_JETBRAINS, name: 'IDEA / JetBrains'},
    {id: KEY_STYLE_VSCODE, name: 'VS Code'},
];

// 分组顺序 = 设置页表格的展示顺序
export const KEY_GROUPS = ['文件', '编辑', '运行', '视图与窗口', 'AI 助手', '文件树', '编辑器'];

// 漂移已修正：全屏无键（菜单操作）、重命名无键（右键菜单）、书签 F11 / F2 / Shift+F2 补录。

export const KEY_BINDINGS: KeyBinding[] = [
    // —— 文件 ——
    {id: 'file.new', group: '文件', label: '新建', kind: 'key', keys: {candysweet: ['Ctrl+N'], jetbrains: ['Ctrl+N'], vscode: ['Ctrl+N']}},
    {id: 'file.newWindow', group: '文件', label: '新建窗口', kind: 'key', keys: {candysweet: ['Ctrl+Shift+N'], jetbrains: ['Ctrl+Shift+N'], vscode: ['Ctrl+Shift+N']}},
    {id: 'file.newBrowserTab', group: '文件', label: '新建浏览器标签页', kind: 'key', keys: {candysweet: ['Ctrl+Alt+B'], jetbrains: ['Ctrl+Alt+B'], vscode: ['Ctrl+Alt+B']}},
    {id: 'file.newMemo', group: '文件', label: '快捷便签面板', kind: 'key', keys: {candysweet: ['Ctrl+Alt+M'], jetbrains: ['Ctrl+Alt+M'], vscode: ['Ctrl+Alt+M']}},
    {id: 'file.open', group: '文件', label: '打开', kind: 'key', keys: {candysweet: ['Ctrl+O'], jetbrains: ['Ctrl+O'], vscode: ['Ctrl+O']}},
    {id: 'file.save', group: '文件', label: '保存', kind: 'key', keys: {candysweet: ['Ctrl+S'], jetbrains: ['Ctrl+S'], vscode: ['Ctrl+S']}},
    {id: 'file.saveAs', group: '文件', label: '另存为', kind: 'key', keys: {candysweet: ['Ctrl+Shift+S'], jetbrains: ['Ctrl+Shift+S'], vscode: ['Ctrl+Shift+S']}},
    {id: 'file.closeTab', group: '文件', label: '关闭标签', kind: 'key', keys: {candysweet: ['Ctrl+W'], jetbrains: ['Ctrl+W'], vscode: ['Ctrl+W']}},
    {id: 'file.reopenTab', group: '文件', label: '重新打开关闭的标签页', kind: 'key', keys: {candysweet: ['Ctrl+Shift+T'], jetbrains: ['Ctrl+Shift+T'], vscode: ['Ctrl+Shift+T']}},
    {id: 'file.settings', group: '文件', label: '设置', kind: 'key', keys: {candysweet: ['Ctrl+,'], jetbrains: ['Ctrl+Alt+S'], vscode: ['Ctrl+,']}},
    {id: 'file.openInNewWindow', group: '文件', label: '在独立窗口打开当前文件', kind: 'key', keys: {candysweet: ['Shift+F4'], jetbrains: ['Shift+F4'], vscode: ['Shift+F4']}},

    // —— 编辑 ——
    {id: 'edit.undo', group: '编辑', label: '撤销', kind: 'key', keys: {candysweet: ['Ctrl+Z'], jetbrains: ['Ctrl+Z'], vscode: ['Ctrl+Z']}},
    // CandySweet / JetBrains 风格下编辑器内 Ctrl+Y 让给「删除行」（见 editor-keybindings.js），
    // 重做只保留 Ctrl+Shift+Z；VSCode 风格删除行是 Ctrl+Shift+K，Ctrl+Y 仍是重做。
    {id: 'edit.redo', group: '编辑', label: '重做', kind: 'key', keys: {candysweet: ['Ctrl+Shift+Z'], jetbrains: ['Ctrl+Shift+Z'], vscode: ['Ctrl+Y', 'Ctrl+Shift+Z']}},
    {id: 'edit.format', group: '编辑', label: '格式化', kind: 'key', keys: {candysweet: ['Ctrl+Alt+L'], jetbrains: ['Ctrl+Alt+L'], vscode: ['Alt+Shift+F']}},
    {id: 'edit.find', group: '编辑', label: '查找', kind: 'key', keys: {candysweet: ['Ctrl+F'], jetbrains: ['Ctrl+F'], vscode: ['Ctrl+F']}},
    {id: 'edit.globalSearch', group: '编辑', label: '全局搜索', kind: 'key', keys: {candysweet: [DOUBLE_SHIFT], jetbrains: [DOUBLE_SHIFT], vscode: ['Ctrl+P', 'Ctrl+Shift+F']}},
    {id: 'edit.gotoLine', group: '编辑', label: '代码/文本视图转到行:列', kind: 'key', keys: {candysweet: ['Ctrl+G'], jetbrains: ['Ctrl+G'], vscode: ['Ctrl+G']}},
    {id: 'edit.copyJsonPath', group: '编辑', label: '复制光标处 JSON 路径', kind: 'key', keys: {candysweet: ['Alt+Shift+P'], jetbrains: ['Alt+Shift+P'], vscode: ['Alt+Shift+P']}},
    // 导航历史（docs/unfinished-plans/cursor-nav-history.md）：JetBrains 风格用 Ctrl+Alt+±（Alt+± 留给返回编辑器内文本导航）。
    // 组合串用规范名 ArrowLeft/ArrowRight——keymap.comboFromEvent 对方向键产出 e.key 原文，写 'Alt+Left' 永远命中不了分发
    {id: 'edit.navBack', group: '编辑', label: '导航返回（跳转历史）', kind: 'key', keys: {candysweet: ['Alt+ArrowLeft'], jetbrains: ['Ctrl+Alt+ArrowLeft'], vscode: ['Alt+ArrowLeft']}},
    {id: 'edit.navForward', group: '编辑', label: '导航前进（跳转历史）', kind: 'key', keys: {candysweet: ['Alt+ArrowRight'], jetbrains: ['Ctrl+Alt+ArrowRight'], vscode: ['Alt+ArrowRight']}},
    {id: 'edit.toggleBookmark', group: '编辑', label: '切换当前行书签', kind: 'key', keys: {candysweet: ['F11'], jetbrains: ['F11'], vscode: ['F11']}},
    {id: 'edit.nextBookmark', group: '编辑', label: '跳到下一个书签', kind: 'key', keys: {candysweet: ['F2'], jetbrains: ['F2'], vscode: ['F2']}},
    {id: 'edit.prevBookmark', group: '编辑', label: '跳到上一个书签', kind: 'key', keys: {candysweet: ['Shift+F2'], jetbrains: ['Shift+F2'], vscode: ['Shift+F2']}},
    {id: 'edit.bookmarkList', group: '编辑', label: '书签总览（跨文件，Delete 删除选中项）', kind: 'key', keys: {candysweet: ['Shift+F11'], jetbrains: ['Shift+F11'], vscode: ['Shift+F11']}},

    // —— 运行 ——
    {id: 'run.current', group: '运行', label: '运行当前文件', kind: 'key', keys: {candysweet: ['F5'], jetbrains: ['Shift+F10'], vscode: ['F5']}},
    {id: 'run.stop', group: '运行', label: '停止运行', kind: 'key', keys: {candysweet: ['Shift+F5'], jetbrains: ['Ctrl+F10'], vscode: ['Shift+F5']}},
    {id: 'run.project', group: '运行', label: '运行项目', kind: 'key', keys: {candysweet: ['Ctrl+F5'], jetbrains: ['Ctrl+F5'], vscode: ['Ctrl+F5']}},
    {id: 'run.panel', group: '运行', label: '运行面板', kind: 'key', keys: {candysweet: ['Alt+F11'], jetbrains: ['Alt+F11'], vscode: ['Ctrl+J']}},

    // —— 视图与窗口 ——
    {id: 'view.sidebar', group: '视图与窗口', label: '文件侧边栏', kind: 'key', keys: {candysweet: ['Ctrl+B', 'Alt+1'], jetbrains: ['Alt+1'], vscode: ['Ctrl+B']}},
    {id: 'view.structure', group: '视图与窗口', label: '结构视图', kind: 'key', keys: {candysweet: ['Alt+7'], jetbrains: ['Alt+7'], vscode: ['Ctrl+Shift+O']}},
    {id: 'view.chats', group: '视图与窗口', label: '群聊侧栏', kind: 'key', keys: {candysweet: ['Alt+8'], jetbrains: ['Alt+8'], vscode: ['Alt+8']}},
    {id: 'view.terminal', group: '视图与窗口', label: '终端', kind: 'key', keys: {candysweet: ['Alt+F12'], jetbrains: ['Alt+F12'], vscode: ['Ctrl+`']}},
    {id: 'view.debug', group: '视图与窗口', label: '调试控制台（开发者模式）', kind: 'key', keys: {candysweet: ['F12'], jetbrains: ['F12'], vscode: ['F12']}},
    // Shift+Esc 关闭底部面板：JetBrains 语义（工具窗口统一收起），三套风格同键——
    // VS Code 默认把 Shift+Esc 绑在「面板最大化」，本应用无该动作，故不冲突。
    {id: 'view.closeDockPanel', group: '视图与窗口', label: '关闭底部面板（终端 / 调试 / 运行 / Git 图谱）', kind: 'key', keys: {candysweet: ['Shift+Escape'], jetbrains: ['Shift+Escape'], vscode: ['Shift+Escape']}},
    {id: 'view.quickSwitch', group: '视图与窗口', label: '快速切换（主题 / 视图 / 字体）', kind: 'key', keys: {candysweet: ['Ctrl+`'], jetbrains: ['Ctrl+`'], vscode: ['Ctrl+Shift+`']}},
    {id: 'view.palette', group: '视图与窗口', label: '命令面板', kind: 'key', keys: {candysweet: ['Ctrl+Shift+P'], jetbrains: ['Ctrl+Shift+A'], vscode: ['Ctrl+Shift+P']}},
    {id: 'view.jsonQuery', group: '视图与窗口', label: 'JSON 查询', kind: 'key', keys: {candysweet: ['Ctrl+Shift+J'], jetbrains: ['Ctrl+Shift+J'], vscode: ['Ctrl+Shift+J']}},
    {id: 'view.fontSize', group: '视图与窗口', label: '编辑器字号', kind: 'text', keys: {candysweet: ['Ctrl+滚轮'], jetbrains: ['Ctrl+滚轮'], vscode: ['Ctrl+滚轮']}},
    {id: 'view.fullscreen', group: '视图与窗口', label: '全屏 / 退出全屏', kind: 'text', keys: {candysweet: ['菜单操作'], jetbrains: ['菜单操作'], vscode: ['菜单操作']}},

    // —— AI 助手 ——
    {id: 'ai.togglePanel', group: 'AI 助手', label: '打开 / 关闭 AI 面板', kind: 'key', keys: {candysweet: ['Alt+9'], jetbrains: ['Alt+9'], vscode: ['Alt+9']}},
    // 指向内置浏览器里的网页元素提问：只在当前标签是浏览器时生效（焦点在网页内时用工具栏按钮）
    {id: 'ai.pickBrowserElement', group: 'AI 助手', label: '指向网页元素提问', kind: 'key', keys: {candysweet: ['Ctrl+Shift+.'], jetbrains: ['Ctrl+Shift+.'], vscode: ['Ctrl+Shift+.']}},
    {id: 'ai.send', group: 'AI 助手', label: '发送 / 换行', kind: 'text', keys: {candysweet: ['Enter / Shift+Enter'], jetbrains: ['Enter / Shift+Enter'], vscode: ['Enter / Shift+Enter']}},
    // 双击 Esc 停止生成：与全局搜索的双击 Shift 同一判定器（core/shift-double-tap.js），
    // 手势固定不随风格变（对齐 JetBrains 双击手势惯例），故 kind: 'text'。
    {id: 'ai.stopGeneration', group: 'AI 助手', label: '停止生成（输入区聚焦时）', kind: 'text', keys: {candysweet: ['双击 Esc'], jetbrains: ['双击 Esc'], vscode: ['双击 Esc']}},
    {id: 'ai.voiceInput', group: 'AI 助手', label: '开始或停止录音（输入区聚焦时）', kind: 'text', keys: {candysweet: ['Ctrl+Shift+Space'], jetbrains: ['Ctrl+Shift+Space'], vscode: ['Ctrl+Shift+Space']}},
    {id: 'ai.voiceHold', group: 'AI 助手', label: '按住录音，松开转写（语音设置中可关闭）', kind: 'text', keys: {candysweet: ['Ctrl+Alt'], jetbrains: ['Ctrl+Alt'], vscode: ['Ctrl+Alt']}},
    {id: 'ai.sendToggle', group: 'AI 助手', label: '切换为 Ctrl+Enter 发送', kind: 'text', keys: {candysweet: ['设置 · AI 助手'], jetbrains: ['设置 · AI 助手'], vscode: ['设置 · AI 助手']}},
    // composer 局部作用域键位（挂输入框 keydown，不进全局 keymap 索引；默认 ↑↓ 可在设置中改绑）
    {id: 'ai.composerHistoryRecall', group: 'AI 助手', label: '召回上一条 / 下一条历史输入（composer 局部，可改键）', kind: 'text', keys: {candysweet: ['↑ / ↓（输入框为空时）'], jetbrains: ['↑ / ↓（输入框为空时）'], vscode: ['↑ / ↓（输入框为空时）']}},

    // —— 文件树 ——
    {id: 'tree.open', group: '文件树', label: '打开 / 展开', kind: 'text', keys: {candysweet: ['双击'], jetbrains: ['双击'], vscode: ['双击']}},
    {id: 'tree.toggleDir', group: '文件树', label: '展开 / 收起目录', kind: 'text', keys: {candysweet: ['单击箭头'], jetbrains: ['单击箭头'], vscode: ['单击箭头']}},
    {id: 'tree.multi', group: '文件树', label: '多选', kind: 'text', keys: {candysweet: ['Ctrl+单击'], jetbrains: ['Ctrl+单击'], vscode: ['Ctrl+单击']}},
    {id: 'tree.range', group: '文件树', label: '连续选择', kind: 'text', keys: {candysweet: ['Shift+单击'], jetbrains: ['Shift+单击'], vscode: ['Shift+单击']}},
    {id: 'tree.addRange', group: '文件树', label: '追加范围选择', kind: 'text', keys: {candysweet: ['Ctrl+Shift+单击'], jetbrains: ['Ctrl+Shift+单击'], vscode: ['Ctrl+Shift+单击']}},
    {id: 'tree.rename', group: '文件树', label: '重命名', kind: 'text', keys: {candysweet: ['右键菜单'], jetbrains: ['右键菜单'], vscode: ['右键菜单']}},
    {id: 'tree.copy', group: '文件树', label: '复制选中项', kind: 'key', keys: {candysweet: ['Ctrl+C'], jetbrains: ['Ctrl+C'], vscode: ['Ctrl+C']}},
    {id: 'tree.cut', group: '文件树', label: '剪切选中项', kind: 'key', keys: {candysweet: ['Ctrl+X'], jetbrains: ['Ctrl+X'], vscode: ['Ctrl+X']}},
    {id: 'tree.paste', group: '文件树', label: '粘贴', kind: 'key', keys: {candysweet: ['Ctrl+V'], jetbrains: ['Ctrl+V'], vscode: ['Ctrl+V']}},
    {id: 'tree.delete', group: '文件树', label: '删除选中项', kind: 'key', keys: {candysweet: ['Delete'], jetbrains: ['Delete'], vscode: ['Delete']}},

    // —— 编辑器 ——
    {id: 'editor.multiCursor', group: '编辑器', label: '多光标（添加 / 列光标）', kind: 'text', keys: {candysweet: ['Alt+单击 / 中键拖动'], jetbrains: ['Alt+单击 / 中键拖动'], vscode: ['Alt+单击 / 中键拖动']}},
    {id: 'editor.fold', group: '编辑器', label: '展开 / 收起节点（树视图）', kind: 'key', keys: {candysweet: ['Ctrl+=', 'Ctrl+-'], jetbrains: ['Ctrl+=', 'Ctrl+-'], vscode: ['Ctrl+=', 'Ctrl+-']}},
    {id: 'editor.foldAll', group: '编辑器', label: '全部展开 / 收起', kind: 'key', keys: {candysweet: ['Ctrl+Shift+=', 'Ctrl+Shift+-'], jetbrains: ['Ctrl+Shift+=', 'Ctrl+Shift+-'], vscode: ['Ctrl+Shift+=', 'Ctrl+Shift+-']}},
];

/** @param {string} id @returns {boolean} */
export function isValidKeyStyleId(id: string): boolean {
    return KEY_STYLES.some((s) => s.id === id);
}

/** @param {string} id @returns {string} */
export function keyStyleName(id: string): string {
    const style = KEY_STYLES.find((s) => s.id === id);
    return style ? style.name : id;
}

// 某个动作在某风格下的键位列表（数组；可能含 DOUBLE_SHIFT 这类特殊触发）。
/** @param {KeyBinding | null | undefined} binding @param {string} [style=DEFAULT_KEY_STYLE] @returns {string[]} */
export function keyListFor(binding: KeyBinding | null | undefined, style: string = DEFAULT_KEY_STYLE): string[] {
    if (!binding || !binding.keys) return [];
    const list = binding.keys[style];
    if (!list) return binding.keys[DEFAULT_KEY_STYLE] || [];
    return Array.isArray(list) ? list : [list];
}

// 展示用文案：多组合用 ' / ' 连接（'Ctrl+Y / Ctrl+Shift+Z'）；mac 上显示为 '⌘+Y / ⌘+Shift+Z'。
/** @param {string} id @param {string} [style=DEFAULT_KEY_STYLE] @param {boolean} [isMac=IS_MAC] @returns {string} */
export function getShortcut(id: string, style: string = DEFAULT_KEY_STYLE, isMac: boolean = IS_MAC): string {
    const binding = KEY_BINDINGS.find((b) => b.id === id);
    if (!binding) return '';
    return displayAccel(keyListFor(binding, style).join(' / '), isMac);
}

/** @param {string} [style=DEFAULT_KEY_STYLE] @param {boolean} [isMac=IS_MAC] @returns {Map<string, Array<{id: string, label: string, key: string}>>} */
export function shortcutsByGroup(style: string = DEFAULT_KEY_STYLE, isMac: boolean = IS_MAC): Map<string, Array<{ id: string; label: string; key: string; }>> {
    
    const groups: Map<string, Array<{ id: string; label: string; key: string; }>> = new Map(KEY_GROUPS.map((g) => [g, []]));
    for (const binding of KEY_BINDINGS) {
        let rows = groups.get(binding.group);
        if (!rows) {
            rows = [];
            groups.set(binding.group, rows);
        }
        rows.push({
            id: binding.id,
            label: binding.label,
            key: displayAccel(keyListFor(binding, style).join(' / '), isMac),
        });
    }
    return groups;
}

// 生成设置页「快捷键」表格内容（.popover-shortcuts 的内部 HTML）。
/** @param {string} [style=DEFAULT_KEY_STYLE] @param {boolean} [isMac=IS_MAC] @returns {string} */
export function renderShortcutsTable(style: string = DEFAULT_KEY_STYLE, isMac: boolean = IS_MAC): string {
    let html = '';
    for (const [group, rows] of shortcutsByGroup(style, isMac)) {
        if (!rows.length) continue;
        html += '<div class="settings-section-title">' + group + '</div>';
        for (const row of rows) {
            html += '<div><span>' + row.label + '</span><span class="kbd">' + row.key + '</span></div>';
        }
    }
    return html;
}

// 供测试做风格内冲突检测：只返回真实键盘组合，跳过描述性文本与特殊触发。
/** @param {string} [style=DEFAULT_KEY_STYLE] @returns {Array<{id: string, combo: string}>} */
export function keyBindingsForStyle(style: string = DEFAULT_KEY_STYLE): Array<{ id: string; combo: string; }> {
    
    const out: Array<{ id: string; combo: string; }> = [];
    for (const b of KEY_BINDINGS) {
        if (b.kind !== 'key') continue;
        for (const combo of keyListFor(b, style)) {
            if (combo === DOUBLE_SHIFT) continue;
            out.push({id: b.id, combo});
        }
    }
    return out;
}

// 同一风格内两个动作抢同一个组合 → 返回冲突清单（正常应为空）。
/** @param {string} [style=DEFAULT_KEY_STYLE] @returns {Array<{combo: string, ids: string[]}>} */
export function findStyleConflicts(style: string = DEFAULT_KEY_STYLE): Array<{ combo: string; ids: string[]; }> {
    
    const seen: Map<string, string> = new Map();
    
    const conflicts: Array<{ combo: string; ids: string[]; }> = [];
    for (const {id, combo} of keyBindingsForStyle(style)) {
        if (seen.has(combo)) {
            const hit = conflicts.find((c) => c.combo === combo);
            if (hit) hit.ids.push(id);
            // seen.has(combo) 保证 get 必有值
            else conflicts.push({combo, ids: [ (seen.get(combo)) as (string), id]});
        } else {
            seen.set(combo, id);
        }
    }
    return conflicts;
}

// 该动作在各风格下的键位（不一致 = 风格切换会改变行为，必须能被 keymap 分发）。
/** @param {string} id @returns {Record<string, string>} */
export function styleVariants(id: string): Record<string, string> {
    const binding = KEY_BINDINGS.find((b) => b.id === id);
    if (!binding) return {};
    
    const out: Record<string, string> = {};
    for (const style of KEY_STYLES) out[style.id] = keyListFor(binding, style.id).join(' / ');
    return out;
}

/** @param {string} id @returns {boolean} */
export function variesByStyle(id: string): boolean {
    const values = Object.values(styleVariants(id));
    return values.some((v) => v !== values[0]);
}
