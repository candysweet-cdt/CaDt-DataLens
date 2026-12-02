// ai-path.ts：AI 域的路径拼接与判定（纯函数，零依赖宿主）。
//
// 为什么单独成模块（2026-12-02 依赖倒置 R1）：
// 这三个函数原本定义在 ai-panel 的闭包里，然后靠 deps/ctx 注入给
// memory-bundle、ai-personalization-ui、ai-permission-settings、ai-manage-dialogs
// 等六七个模块——每个模块都拿到同样的三行纯逻辑，却都通过依赖传递。
//
// 判据来自 docs/unfinished-plans/ai-module-dependency-inversion.md §2 的 C 类：
// **无副作用、不读宿主状态、不写 DOM → 它从来就不该是依赖**。
//
// 语义原样保留（含 Windows 反斜杠与 mock:// 特例），逐字搬迁自 ai-panel.js。

import {aiTextOf} from './ai-constants.ts';

/** 是否绝对路径（Windows 驱动器 / POSIX 根 / UNC / mock 协议）。 */
export function aiIsAbsolutePath(value: any): boolean {
    const text = aiTextOf(value);
    return /^[A-Za-z]:[\\/]/.test(text) || text.startsWith('/') || text.startsWith('\\\\') || text.startsWith('mock://');
}

/** 取父目录（末尾无分隔符时去掉最后一段）。 */
export function aiPathDir(value: any): string {
    return aiTextOf(value).replace(/[\\/][^\\/]*$/, '');
}

/**
 * 拼接路径：base 末尾分隔符归一，rel 为绝对路径时直接返回 rel。
 * 分隔符风格跟随 base（base 含反斜杠且不是 mock:// 时用反斜杠）。
 */
export function aiJoinPath(root: any, rel: any): string {
    const base = aiTextOf(root).replace(/[\\/]+$/, '');
    if (!rel || rel === '.') return base;
    if (aiIsAbsolutePath(rel)) return rel;
    const useBackslash = base.includes('\\') && !base.startsWith('mock://');
    return base + (useBackslash ? '\\' : '/') + String(rel).replace(/^\.?[\\/]+/, '');
}
