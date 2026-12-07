// settings/settings-dropdowns.ts：设置页的各类下拉——填充、订阅与事件绑定。
//
// 从 settings-ui.ts 搬出（2026-12 P2）。这一节与前面几节不同：它在模块加载时就
// 立即执行（渲染快捷键表、填下拉、绑 change 事件）。搬走如果照搬顶层执行，时序会
// 从「settings-ui 加载时」变成「本模块加载时」——表面等价，实际取决于 import 顺序，
// 出问题时极难查。所以这里改成 **工厂 + 显式 init()**：由组合根在依赖就绪后调用一次，
// 时序写在代码里而不是藏在模块加载顺序里。
import {CODE_SHOT_RADII, CODE_SHOT_SCALES} from '../../core/code-shot.ts';
import {renderEditorShortcutsTable} from '../../core/editor-keybindings.ts';
import {KEY_STYLES, renderShortcutsTable} from '../../core/keybindings.ts';
import {keymap} from '../../core/keymap.ts';
import {themeRegistry} from '../../core/theme/theme-registry.ts';
import {CODE_STYLE_AUTO} from './code-styles.ts';
import {elsSettings} from '../runtime/settings-els.ts';

export type SettingsDropdownsDeps = {
    settings: () => any;
    /** 滚动手感选项（core 侧不放业务表，由组合根注入）。 */
    scrollStyles: () => ReadonlyArray<{value: string; label: string}>;
    fonts: () => {ui: Array<{id: string; name: string}>; cjk: Array<{id: string; name: string}>; editor: Array<{id: string; name: string}>};
    /** applySettings 本体（留在 settings-ui）。 */
    applySettings: () => void;
    currentCodeStyle: () => string;
    setCodeStyle: (id: string) => void;
    setIconTheme: (id: string) => void;
    setKeyStyle: (id: string) => void;
};

export function createSettingsDropdowns(deps: SettingsDropdownsDeps) {
    // 快捷键表：由 core/keybindings.ts 单一来源渲染，不再在 index.html 手抄一份。
    // 表内容跟随当前快捷键风格（keymap.style），切换风格后立刻重绘。
    const shortcutsTable = document.getElementById('shortcuts-table');
    // 快捷键风格下拉（change 回调里二次解引用，模块级持有）
    const keyStyleSelect = document.getElementById('opt-key-style') as HTMLSelectElement | null;

    function renderShortcuts() {
        if (shortcutsTable) {
            shortcutsTable.innerHTML = renderShortcutsTable(keymap.style)
                + renderEditorShortcutsTable(keymap.style);
        }
    }

    function fillFontSelect(select: HTMLElement, list: ReadonlyArray<{id: string; name: string}>) {
        select.textContent = '';
        for (const face of list) {
            const opt = document.createElement('option');
            opt.value = face.id;
            opt.textContent = face.name;
            select.appendChild(opt);
        }
    }

    function fillThemeSelect(select: HTMLSelectElement | null,
        items: ReadonlyArray<{id: string; name: string}>, selected: string) {
        if (!select) return;
        select.textContent = '';
        for (const item of items) {
            const option = document.createElement('option');
            option.value = item.id;
            option.textContent = item.name;
            select.appendChild(option);
        }
        select.value = items.some((item) => item.id === selected) ? selected : (items[0]?.id || '');
    }

    function refreshThemeSelects() {
        fillThemeSelect(elsSettings.codeStyle, [
            {id: CODE_STYLE_AUTO, name: '跟随软件主题'},
            ...themeRegistry.listCodeThemes(),
        ], deps.currentCodeStyle());
        fillThemeSelect(elsSettings.iconTheme, themeRegistry.listIconThemes(), deps.settings().iconTheme || 'opensource');
    }

    /** 组合根在依赖就绪后调用一次：渲染 + 填选项 + 绑事件。 */
    function init() {
        renderShortcuts();
        // 风格一变（设置页切换，或 main.js 启动时按存档切换）就重绘文案表。
        keymap.subscribe(() => renderShortcuts());

        refreshThemeSelects();
        if (elsSettings.codeStyle) elsSettings.codeStyle.addEventListener('change', () => deps.setCodeStyle(elsSettings.codeStyle!.value));
        if (elsSettings.iconTheme) elsSettings.iconTheme.addEventListener('change', () => deps.setIconTheme(elsSettings.iconTheme!.value));

        // 快捷键风格下拉：选项来自 core/keybindings.ts 单一来源（同代码主题下拉），
        // 必须早于 createSettingsSelect 的行式下拉增强（增强时会读取 options 生成自定义面板）。
        if (keyStyleSelect) {
            keyStyleSelect.textContent = '';
            for (const style of KEY_STYLES) {
                const opt = document.createElement('option');
                opt.value = style.id;
                opt.textContent = style.name;
                keyStyleSelect.appendChild(opt);
            }
            keyStyleSelect.addEventListener('change', () => deps.setKeyStyle(keyStyleSelect.value));
        }

        // 滚动手感下拉：选项来自 editor-smooth-scroll.ts 的 SCROLL_STYLES 单一来源。
        if (elsSettings.scrollStyle) {
            elsSettings.scrollStyle.textContent = '';
            for (const style of deps.scrollStyles()) {
                const opt = document.createElement('option');
                opt.value = style.value;
                opt.textContent = style.label;
                elsSettings.scrollStyle.appendChild(opt);
            }
            elsSettings.scrollStyle.addEventListener('change', () => {
                deps.settings().scrollStyle = elsSettings.scrollStyle.value;
                deps.applySettings();
            });
        }

        // 便签字体档位：改完走 applySettings（落盘 + 广播 + 重绘），字号 CSS 变量在 applySettings 里写。
        if (elsSettings.memoFont) elsSettings.memoFont.addEventListener('change', () => {
            deps.settings().memoFont = elsSettings.memoFont!.value;
            deps.applySettings();
        });

        // 代码截图样式（渲染档位单一来源在 core/code-shot.ts 的 CODE_SHOT_RADII / CODE_SHOT_SCALES）
        elsSettings.codeShotTitle.addEventListener('change', () => {
            deps.settings().codeShotTitle = elsSettings.codeShotTitle.checked;
            deps.applySettings();
        });
        elsSettings.codeShotLineNumbers.addEventListener('change', () => {
            deps.settings().codeShotLineNumbers = elsSettings.codeShotLineNumbers.checked;
            deps.applySettings();
        });
        elsSettings.codeShotRadius.addEventListener('change', () => {
            const radius = Number(elsSettings.codeShotRadius.value);
            deps.settings().codeShotRadius = CODE_SHOT_RADII.includes(radius) ? radius : 10;
            deps.applySettings();
        });
        elsSettings.codeShotScale.addEventListener('change', () => {
            const scale = Number(elsSettings.codeShotScale.value);
            deps.settings().codeShotScale = CODE_SHOT_SCALES.includes(scale) ? scale : 2;
            deps.applySettings();
        });

        const fonts = deps.fonts();
        fillFontSelect(elsSettings.uiFont, fonts.ui);
        fillFontSelect(elsSettings.uiCjkFont, fonts.cjk);
        fillFontSelect(elsSettings.editorFontFamily, fonts.editor);
        fillFontSelect(elsSettings.editorCjkFont, fonts.cjk);
        fillFontSelect(elsSettings.aiChatFontEn, [
            {id: 'follow', name: '跟随界面英文字体'},
            ...fonts.ui.map((f) => ({id: 'ui:' + f.id, name: f.name})),
            ...fonts.editor.map((f) => ({id: 'mono:' + f.id, name: f.name + '（等宽）'})),
        ]);
        fillFontSelect(elsSettings.aiChatFontCjk, [
            {id: 'follow', name: '跟随界面中文字体'},
            ...fonts.cjk.map((f) => ({id: 'cjk:' + f.id, name: f.name})),
        ]);
        fillFontSelect(elsSettings.aiChatCodeFont, [
            {id: 'follow', name: '跟随编辑器字体'},
            ...fonts.editor.map((f) => ({id: 'mono:' + f.id, name: f.name})),
        ]);
    }

    return {init, keyStyleSelect: () => keyStyleSelect, refreshThemeSelects};
}
