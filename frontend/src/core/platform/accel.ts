// accel.ts：快捷键「主修饰键」（accel）的单一来源——显示文案与事件判定都走这里。
//
// 背景：快捷键表（core/keybindings.ts 与 core/editor-keybindings.ts）用规范串
// 'Ctrl+…' 写成，它在 Windows / Linux 就是 Control 键；macOS 用户的主修饰键是
// Command（e.metaKey），显示习惯是 ⌘。如果各处自己判 e.ctrlKey 或手写 'Ctrl+' 文案，
// mac 上必然出现「表里有、按了没反应」和「文案写 Ctrl、实际要按 Cmd」。
//
// 平台化全部收在本文件三件事里：
//   1) isAccel(e)：判定事件是否按了当前平台的主修饰键（mac = metaKey，其它 = ctrlKey）；
//   2) displayAccel(text)：把规范文案里的 Ctrl 换成当前平台的显示字符（mac 为 ⌘）；
//   3) aceKeyForPlatform(key)：Ace bindKey 语法在 mac 上把 Ctrl- 换成 Command-。

import {IS_MAC} from './platform.ts';

/** 键盘事件的最小面（只需要修饰键）。 */
export type AccelEventLike = {ctrlKey?: boolean; metaKey?: boolean;} | null | undefined;

/** 事件是否按了当前平台的主修饰键（mac = Cmd/metaKey；其它 = Ctrl/ctrlKey）。 */
export function isAccel(e: AccelEventLike, isMac: boolean = IS_MAC): boolean {
    if (!e) return false;
    return isMac ? !!e.metaKey : !!e.ctrlKey;
}

/** 规范组合串 / 提示文案 → 当前平台的显示文案（只换修饰键写法，非 mac 原样返回）。 */
export function displayAccel(text: string | null | undefined, isMac: boolean = IS_MAC): string {
    const raw = String(text == null ? '' : text);
    if (!isMac) return raw;
    return raw.replace(/\bCtrl\b/g, '⌘').replace(/\bMeta\b/g, '⌘');
}

/** Ace bindKey 写法 → 当前平台写法：mac 上 Ctrl- 换 Command-（Ace 的 Command = metaKey）。 */
export function aceKeyForPlatform(aceKey: string | null | undefined, isMac: boolean = IS_MAC): string {
    const raw = String(aceKey == null ? '' : aceKey);
    if (!isMac) return raw;
    return raw.replace(/(^|-)Ctrl(?=-|$)/g, '$1Command');
}
