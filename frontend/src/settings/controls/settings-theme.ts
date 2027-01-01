// settings/settings-theme.ts：主题与代码样式（settings-ui 的「主题与代码样式」分节）。
//
// P2 第三分节。本节三个「已应用值」缓存（appliedTheme / appliedCodeStyle /
// appliedIconTheme）是「值未变就不重绘」的守卫——applySettings 是高频出口，
// 每处重绘都要它们挡一道。缓存随实现搬走后，本模块与 settings-ui 只经 api 交互。
//
// 与「快捷键与主题下拉」节的分工：那边负责**填选项 + 绑事件**（含顶层执行，暂未拆），
// 这边负责**应用值与切换**。refreshThemes 需要重填下拉，所以 refreshThemeSelects
// 与 enhanceSelect 经 deps 注入，不反向 import。
import {CODE_STYLE_AUTO, currentCodeStyleName, isValidCodeStyleId} from './code-styles.ts';
import {isValidKeyStyleId, keyStyleName} from '../../core/keybindings.ts';
import {refreshFileIconElements, setFileIconTheme} from '../../core/fileicons.ts';
import {keymap} from '../../core/keymap.ts';
import {themeRegistry} from '../../core/theme/theme-registry.ts';
import {applyThemeSnapshotStyle, readThemeSnapshot, rememberThemeSnapshot} from '../../core/theme/theme-snapshot.ts';

export type SettingsThemeDeps = {
    settings: () => any;
    backend: () => any;
    flash: (message: string, isError?: boolean) => void;
    getFile: () => any;
    els: () => {codeStyle?: HTMLSelectElement | null; iconTheme?: HTMLSelectElement | null};
    /** applySettings 本体（留在 settings-ui，它是跨节总出口）。 */
    applySettings: () => void;
    renderMarkdownPreview: (doc: any) => void;
    /** 重填代码主题 / 图标主题下拉（在「快捷键与主题下拉」节，含顶层执行）。 */
    refreshThemeSelects: () => void;
    /** 行式下拉增强（兄弟模块 settings-select）。 */
    enhanceSelect: (el: any) => void;
    /** 快捷键风格下拉元素（在「快捷键与主题下拉」节）。 */
    keyStyleSelect: () => HTMLSelectElement | null;
    /** 编辑器内键位重绑（非全局 keymap 管辖）。 */
    applyEditorKeybindingsToAll?: () => void;
};

export function createSettingsTheme(deps: SettingsThemeDeps) {
    let appliedTheme = '';

    function currentTheme() {
        return themeRegistry.getUiTheme(deps.settings().theme) || themeRegistry.listUiThemes()[0];
    }

    function applyTheme(force = false) {
        const selected = deps.settings().theme;
        const auxiliary = document.body?.classList?.contains('settings-window');
        // 设置窗不一定加载主题插件。沿用首帧的受控快照，不让内置兜底覆盖主窗的选色。
        const snapshot = auxiliary && !themeRegistry.hasUiTheme(selected) ? readThemeSnapshot(selected) : null;
        const theme = snapshot || currentTheme();
        if (!force && appliedTheme === theme.id && !snapshot) return;
        if (auxiliary) applyThemeSnapshotStyle(snapshot);
        document.documentElement.dataset.theme = theme.id;
        appliedTheme = theme.id;
        if (!snapshot && (!auxiliary || theme.id === selected)) rememberThemeSnapshot(theme);
        const backend = deps.backend();
        if (backend && backend.SetWindowBg) {
            const n = parseInt(theme.bg.slice(1), 16);
            try {
                backend.SetWindowBg((n >> 16) & 255, (n >> 8) & 255, n & 255);
            } catch (e) {}
        }
    }

    // 代码主题独立于界面主题；auto 不写属性，让 token 自然回落到界面变量。
    let appliedCodeStyle: string | null = null;

    function currentCodeStyle() {
        return String(deps.settings().codeStyle || CODE_STYLE_AUTO);
    }

    function applyCodeStyle(force = false) {
        const requested = currentCodeStyle();
        const id = isValidCodeStyleId(requested, themeRegistry.listCodeThemes()) ? requested : CODE_STYLE_AUTO;
        if (!force && appliedCodeStyle === id) return;
        if (id === CODE_STYLE_AUTO) delete (document.documentElement.dataset as any).codeStyle;
        else document.documentElement.dataset.codeStyle = id;
        appliedCodeStyle = id;
        const select = deps.els().codeStyle;
        if (select && [...select.options].some((option) => option.value === requested)) {
            select.value = requested;
        }
    }

    function setCodeStyle(id: string) {
        const value = String(id || CODE_STYLE_AUTO);
        if (!isValidCodeStyleId(value, themeRegistry.listCodeThemes())) return;
        deps.settings().codeStyle = value;
        deps.applySettings();
        deps.flash('代码主题：' + currentCodeStyleName(deps.settings().theme, value, themeRegistry.listCodeThemes(), themeRegistry.listUiThemes()));
    }

    let appliedIconTheme = '';

    function applyFileIconTheme(force = false) {
        const id = themeRegistry.hasIconTheme(deps.settings().iconTheme) ? deps.settings().iconTheme : 'opensource';
        if (!force && appliedIconTheme === id) return;
        setFileIconTheme(id, themeRegistry.iconThemeMap());
        refreshFileIconElements();
        appliedIconTheme = id;
        const select = deps.els().iconTheme;
        if (select && [...select.options].some((option) => option.value === id)) {
            select.value = id;
        }
    }

    function setIconTheme(id: string) {
        if (!themeRegistry.hasIconTheme(id)) return;
        deps.settings().iconTheme = id;
        deps.applySettings();
        deps.flash('文件图标主题：' + (themeRegistry.getIconTheme(id)?.name || id));
    }

    function reconcileThemes() {
        return themeRegistry.reconcileSettings(deps.settings());
    }

    function refreshThemes() {
        deps.refreshThemeSelects();
        applyTheme(true);
        applyCodeStyle(true);
        applyFileIconTheme(true);
        deps.enhanceSelect(deps.els().codeStyle);
        deps.enhanceSelect(deps.els().iconTheme);
    }

    // 快捷键风格：切换整套键位方案（settings.keyStyle）。
    // 运行时索引在 core/keymap.ts（全局单例，main.js 的按键链查同一份），
    // 这里切完立即生效；文案表同步重绘，两者同源（core/keybindings.ts 一张表）。
    function setKeyStyle(id: string) {
        const value = String(id || '');
        if (!isValidKeyStyleId(value)) return;
        deps.settings().keyStyle = value;
        keymap.setStyle(value);   // 运行时索引立即切换，行为随之生效；文案表由订阅回调重绘
        // 编辑器内键位（Ace CommandManager）不走全局 keymap，需单独重绑所有已开编辑器
        if (typeof deps.applyEditorKeybindingsToAll === 'function') deps.applyEditorKeybindingsToAll();
        const select = deps.keyStyleSelect();
        if (select) select.value = value;
        deps.applySettings();
        deps.flash('快捷键风格：' + keyStyleName(value));
    }

    function setTheme(id: string) {
        if (!themeRegistry.hasUiTheme(id)) return;
        deps.settings().theme = id;
        deps.applySettings();
        // 主题切换后必须重绘预览：mermaid 出的 SVG 颜色是渲染时写死的，不重绘会把深色图表贴在浅色界面上。
        // （原先这里有一行 `&& doc && false` 的残留判断，preview 下会先抛 ReferenceError 把重绘掐掉。）
        // 分屏视图 currentMode 是 'code' 但右侧预览同样挂着 mermaid 图，一并重绘（报告 §1.3.2）。
        const file = deps.getFile();
        if (file && (String((file as any).currentMode || '') === 'preview' || file.splitActive)) {
            deps.renderMarkdownPreview(file);
        }
        deps.flash('主题：' + currentTheme().name);
    }

    // 主题注册表变更（安装/卸载主题插件）时重绘下拉并强制应用：订阅随实现走，
    // 不再由组合根记得补一行。
    themeRegistry.subscribe(() => refreshThemes());

    return {
        applyCodeStyle,
        applyFileIconTheme,
        applyTheme,
        currentCodeStyle,
        currentTheme,
        reconcileThemes,
        refreshThemes,
        setCodeStyle,
        setIconTheme,
        setKeyStyle,
        setTheme,
    };
}
