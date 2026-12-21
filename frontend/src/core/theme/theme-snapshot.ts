// core/theme/theme-snapshot.ts：自定义（插件）主题的首帧快照。
//
// 背景：独立窗口不加载插件运行时，themeRegistry 里只有内置主题；主窗口选中的插件主题
// 在独立窗口里既拿不到首帧底色（启动脚本只认内置 id），后续 applyAppearance 也查不到
// 主题对象而退回第一个内置主题。这里在**主窗口成功应用主题后**把解析完成的视觉变量
// 存进 localStorage 的受控快照；独立窗口启动时由 index.html 的同步引导脚本读取它，
// 在首帧前定色；主题系统就绪后仍由正式机制接管。
//
// 安全边界：快照只接受白名单变量名（UI_THEME_VARS，构建期从 themes.json 派生）与
// 经过校验的 CSS 值，**不接受任意 CSS 文本 / URL / HTML / 脚本**；主题自带的 `css`
// 扩展字段不落快照（由插件运行时在主窗口内挂载）。
import {UI_THEME_VARS} from './theme-model.ts';
import {THEME_SNAPSHOT_KEY} from '../storage-keys.ts';

export {THEME_SNAPSHOT_KEY};
export const THEME_SNAPSHOT_VERSION = 1;

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const MAX_VARS = 256;
const MAX_VALUE_LENGTH = 2048;
// 值里出现这些片段一律拒绝：声明分隔、块边界、反斜杠转义、外部资源与脚本入口。
const UNSAFE_VALUE = /[;{}<>\r\n\\]|url\s*\(|expression\s*\(|@import|javascript:/i;

export type ThemeSnapshot = {
    v: number;
    id: string;
    colorScheme: 'dark' | 'light';
    bg: string;
    vars: Record<string, string>;
};

/** 与启动脚本同一口径的单值校验：白名单变量名 + 安全 CSS 值。 */
export function safeThemeVarValue(key: unknown, raw: unknown, allowed: ReadonlySet<string> = new Set(UI_THEME_VARS)): string | null {
    if (typeof key !== 'string' || !allowed.has(key)) return null;
    if (typeof raw !== 'string') return null;
    const value = raw.trim();
    if (!value || value.length > MAX_VALUE_LENGTH) return null;
    if (UNSAFE_VALUE.test(value)) return null;
    return value;
}

/** 校验任意输入为合法快照（缓存损坏 / 版本变化 / 字段越界都返回 null）。 */
export function normalizeThemeSnapshot(input: unknown): ThemeSnapshot | null {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const raw = input as Record<string, unknown>;
    if (raw.v !== THEME_SNAPSHOT_VERSION) return null;
    if (typeof raw.id !== 'string' || !ID_PATTERN.test(raw.id)) return null;
    const colorScheme = raw.colorScheme === 'light' ? 'light' : raw.colorScheme === 'dark' ? 'dark' : null;
    if (!colorScheme) return null;
    if (typeof raw.bg !== 'string' || !HEX_COLOR.test(raw.bg)) return null;
    if (!raw.vars || typeof raw.vars !== 'object' || Array.isArray(raw.vars)) return null;
    const entries = Object.entries(raw.vars as Record<string, unknown>);
    if (!entries.length || entries.length > MAX_VARS) return null;
    const allowed = new Set(UI_THEME_VARS);
    const vars: Record<string, string> = {};
    for (const [key, value] of entries) {
        const safe = safeThemeVarValue(key, value, allowed);
        if (safe === null) return null;
        vars[key] = safe;
    }
    return {v: THEME_SNAPSHOT_VERSION, id: raw.id, colorScheme, bg: raw.bg, vars};
}

/** 由已解析的界面主题生成受控快照（只取白名单变量，丢弃任意 css 扩展）。 */
export function snapshotFromTheme(theme: any): ThemeSnapshot | null {
    if (!theme || typeof theme !== 'object') return null;
    const allowed = new Set(UI_THEME_VARS);
    const vars: Record<string, string> = {};
    for (const [key, value] of Object.entries(theme.vars || {})) {
        const safe = safeThemeVarValue(key, value, allowed);
        if (safe !== null) vars[key] = safe;
    }
    if (!Object.keys(vars).length) return null;
    const colorScheme = theme.colorScheme === 'light' ? 'light' : 'dark';
    const bg = typeof theme.bg === 'string' && HEX_COLOR.test(theme.bg) ? theme.bg : null;
    if (!bg) return null;
    return normalizeThemeSnapshot({v: THEME_SNAPSHOT_VERSION, id: theme.id, colorScheme, bg, vars});
}

/** 快照编译成 CSS 文本（选择器只由已校验 id 拼出）。 */
export function themeSnapshotCss(snapshot: ThemeSnapshot): string {
    const decls = Object.entries(snapshot.vars).map(([key, value]) => `${key}: ${value};`).join(' ');
    return `html[data-theme="${snapshot.id}"] { color-scheme: ${snapshot.colorScheme}; ${decls} }`;
}

function storage(): Storage | null {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage;
    } catch (e) {
        return null;
    }
}

/** 主窗口应用主题后调用：内置主题清掉快照；自定义主题写入受控快照。 */
export function rememberThemeSnapshot(theme: any): void {
    const store = storage();
    if (!store) return;
    try {
        if (!theme || theme.builtin) {
            store.removeItem(THEME_SNAPSHOT_KEY);
            return;
        }
        const snapshot = snapshotFromTheme(theme);
        if (snapshot) store.setItem(THEME_SNAPSHOT_KEY, JSON.stringify(snapshot));
        else store.removeItem(THEME_SNAPSHOT_KEY);
    } catch (e) { /* 存储不可用时静默降级到默认主题 */ }
}

export function clearThemeSnapshot(): void {
    const store = storage();
    if (!store) return;
    try { store.removeItem(THEME_SNAPSHOT_KEY); } catch (e) { /* 忽略 */ }
}

/** 读取快照；只有它正是当前选中的主题时才返回（设置已切走 / 损坏 / 版本不符都返回 null）。 */
export function readThemeSnapshot(selectedTheme: string): ThemeSnapshot | null {
    if (typeof selectedTheme !== 'string' || !ID_PATTERN.test(selectedTheme)) return null;
    const store = storage();
    if (!store) return null;
    try {
        const raw = JSON.parse(store.getItem(THEME_SNAPSHOT_KEY) || 'null');
        const snapshot = normalizeThemeSnapshot(raw);
        return snapshot && snapshot.id === selectedTheme ? snapshot : null;
    } catch (e) {
        return null;
    }
}

/** 在 document 里挂/更新/移除首帧快照样式（独立窗口主题系统查不到插件主题时用）。 */
export function applyThemeSnapshotStyle(snapshot: ThemeSnapshot | null): void {
    if (typeof document === 'undefined' || !document.head) return;
    let style = document.head.querySelector('style[data-theme-snapshot]') as HTMLStyleElement | null;
    if (!snapshot) {
        style?.remove();
        return;
    }
    if (!style) {
        style = document.createElement('style');
        style.dataset.themeSnapshot = '1';
        document.head.appendChild(style);
    }
    style.textContent = themeSnapshotCss(snapshot);
}
