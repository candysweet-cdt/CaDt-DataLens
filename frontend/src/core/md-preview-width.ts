// @ts-check
// md-preview-width.js：Markdown 预览宽度档位表与取值换算。
// 与 AI 内容宽度（settings.aiFullscreenWidth）同一套口径：'auto' 是默认档，
// 语义为 min(容器宽度, MD_PREVIEW_AUTO_MAX)；'0' 为完全跟随容器（不限宽）。
// 状态栏菜单 / 预览右键菜单 / 命令面板 / 设置应用共用本表，避免四处各写一份列表。

/** 自动档的列宽上限（px）：容器更窄时跟随容器，更宽时停在 1320px。 */
export const MD_PREVIEW_AUTO_MAX = 1320;


export const MD_PREVIEW_WIDTH_OPTIONS: Array<[ string, string ]> = [
    ['auto', '自动（默认）'],
    ['720', '720px'],
    ['860', '860px'],
    ['920', '920px'],
    ['1100', '1100px'],
    ['1300', '1300px'],
    ['0', '跟随'],
];

/**
 * 档位值 → 短标签（状态栏 / 弹出层脚注）。空值按默认档处理。
 * @param {unknown} value
 * @returns {string}
 */
export function mdPreviewWidthLabel(value: unknown): string {
    const current = String(value == null || value === '' ? 'auto' : value);
    if (current === 'auto') return '自动';
    return current === '0' ? '跟随' : current + 'px';
}

/**
 * 档位值 → `--md-preview-max` 的 CSS 值。'0' 用 none 表示不限宽。
 * @param {unknown} value
 * @returns {string}
 */
export function mdPreviewWidthCss(value: unknown): string {
    const current = String(value == null || value === '' ? 'auto' : value);
    if (current === 'auto') return 'min(100%, ' + MD_PREVIEW_AUTO_MAX + 'px)';
    return current === '0' ? 'none' : current + 'px';
}

/**
 * 就地归一化设置里的 mdPreviewWidth：非法值回落自动档，再把旧默认一次性迁到自动档。
 * 迁移标记（mdWidthAutoDefaultMigrated / mdWidthMigrated）写回设置对象、只生效一次：
 * 旧默认「跟随窗口宽度」('0') 与更早的 920px 出厂默认，都迁到新的默认档。
 * @param {{mdPreviewWidth?: unknown, mdWidthMigrated?: boolean, mdWidthAutoDefaultMigrated?: boolean}} settings
 * @returns {string} 归一后生效的档位值
 */
export function normalizeMdPreviewWidth(settings: { mdPreviewWidth?: unknown; mdWidthMigrated?: boolean; mdWidthAutoDefaultMigrated?: boolean; }): string {
    if (!settings || typeof settings !== 'object') return 'auto';
    let value = String(settings.mdPreviewWidth);
    if (!MD_PREVIEW_WIDTH_OPTIONS.some(([option]) => option === value)) value = 'auto';
    if (settings.mdWidthAutoDefaultMigrated !== true) {
        if (value === '0') value = 'auto';
        settings.mdWidthAutoDefaultMigrated = true;
    }
    // mdWidthMigrated 一律置 true：否则用户之后手动选回 920px 会被当成旧默认再迁走
    if (value === '920' && settings.mdWidthMigrated !== true) value = 'auto';
    settings.mdWidthMigrated = true;
    settings.mdPreviewWidth = value;
    return value;
}
