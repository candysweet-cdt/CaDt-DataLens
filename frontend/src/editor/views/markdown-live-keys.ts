// Markdown 即时编辑的局部快捷键路由：在全局 keydown 链的弹层之后、侧栏与 Git 之前结算
// （交接文档 §2：main.ts 的 handleGlobalKeydown 注册在 window 捕获阶段，
// .md-live 冒泡阶段抢不过它，因此沿全局路由注入本入口）。
// 键位为 Windows 固定默认值（参考 Typora），不随三套键位风格变化。
// 命令未命中（焦点不在即时编辑正文 / 命令不适用）时返回 none，全局键位照常生效。

import {liveTableShortcut} from './markdown-live-table-tools.ts';

type Result = 'consumed' | 'none';

const plainCtrl = (e: any) => e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
const ctrlShift = (e: any) => e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey;
// 删除线用 Alt+Shift+5（Typora Windows 键位，无 Ctrl）
const altShift = (e: any) => e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey;

type Entry = {match: (e: any) => boolean; command: string; args?: (e: any) => any};

const COMMANDS: Entry[] = [
    {match: e => plainCtrl(e) && /^[0-6]$/.test(e.key), command: 'heading', args: e => ({level: Number(e.key)})},
    // 标题升降级（Typora：Ctrl+= / Ctrl+-）；e.code 判定避免键盘布局差异
    {match: e => plainCtrl(e) && e.code === 'Equal', command: 'heading-up'},
    {match: e => plainCtrl(e) && e.code === 'Minus', command: 'heading-down'},
    {match: e => plainCtrl(e) && (e.key === 'b' || e.key === 'B'), command: 'bold'},
    {match: e => plainCtrl(e) && (e.key === 'i' || e.key === 'I'), command: 'italic'},
    {match: e => plainCtrl(e) && (e.key === 'u' || e.key === 'U'), command: 'underline'},
    {match: e => plainCtrl(e) && e.code === 'Backslash', command: 'clear-format'},
    {match: e => altShift(e) && (e.key === '5' || e.code === 'Digit5'), command: 'strike'},
    // 块插入（对应能力已接入）：与 Git 的 Ctrl+K / Ctrl+T / Ctrl+Shift+K 同键，
    // 但作用域判定保证焦点在即时编辑正文内才结算，其他位置仍走 Git（交接文档 §2）
    {match: e => plainCtrl(e) && (e.key === 'k' || e.key === 'K'), command: 'link'},
    {match: e => plainCtrl(e) && (e.key === 't' || e.key === 'T'), command: 'table'},
    {match: e => ctrlShift(e) && (e.key === 'k' || e.key === 'K'), command: 'code-block'},
    {match: e => ctrlShift(e) && (e.key === 'm' || e.key === 'M'), command: 'math-block'},
    {match: e => ctrlShift(e) && (e.key === 'i' || e.key === 'I'), command: 'image'},
    {match: e => ctrlShift(e) && (e.key === 'q' || e.key === 'Q'), command: 'blockquote'},
    // Typora / 交接文档口径：Ctrl+Shift+[ = 有序列表，Ctrl+Shift+] = 无序列表
    {match: e => ctrlShift(e) && e.code === 'BracketLeft', command: 'ordered-list'},
    {match: e => ctrlShift(e) && e.code === 'BracketRight', command: 'bullet-list'},
    {match: e => ctrlShift(e) && (e.code === 'Backquote' || e.key === '~'), command: 'inline-code'},
];

export function dispatchMarkdownLiveKey(e: any, docs: any[]): Result {
    const hasCtrl = e.ctrlKey && !e.altKey && !e.metaKey;
    if ((!hasCtrl && !e.altKey) || e.defaultPrevented || e.isComposing) return 'none';
    // 作用域：焦点在某个已挂载即时编辑视图的预览容器内
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    const host = active && typeof active.closest === 'function' ? active.closest('.md-live') : null;
    if (!host) return 'none';
    const doc = docs.find(d => d.markdownLive && d.previewBody === host);
    if (!doc || typeof doc.markdownLive.runCommand !== 'function') return 'none';
    const action = liveTableShortcut(e);
    if (action && doc.markdownLive.runCommand('table-action', action)) {
        e.preventDefault();
        e.stopPropagation();
        return 'consumed';
    }
    for (const entry of COMMANDS) {
        if (!entry.match(e)) continue;
        if (doc.markdownLive.runCommand(entry.command, entry.args ? entry.args(e) : undefined)) {
            e.preventDefault();
            e.stopPropagation();
            return 'consumed';
        }
        return 'none';
    }
    return 'none';
}
