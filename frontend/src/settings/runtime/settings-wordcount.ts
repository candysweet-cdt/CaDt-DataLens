// settings/settings-wordcount.ts：字数统计与光标位置（settings-ui 的「字数统计」分节）。
//
// P2 试点：settings-ui.ts（1510 行 / 11 个分节）按分节拆成独立工厂的第一个。
// 选它的理由：分节内的状态（两份正则缓存 + 一个防抖计时器）只被本节的函数使用，
// 与其余 10 个分节零共享——这正是「分节即 Feature 边界」的判据。
//
// 口径（沿用原注释）：
//   · CJK 字符逐个计 + 拉丁单词计 1（IDEA 风格）
//   · 缓存最近一次输入：updateWordCount 与写作统计同 tick 各调一次，大文本免二次正则
//   · 防抖 150ms（编辑器每次按键都触发，不能每次都全量扫文本）

export type WordCountDoc = {
    binary?: boolean;
    large?: boolean;
    pane?: {querySelector: (sel: string) => any} | null;
    editor?: {
        getText: () => string;
        aceEditor?: {
            getCursorPosition: () => {row: number; column: number};
            getSelectedText: () => string;
            selection: {isEmpty: () => boolean};
        };
    } | null;
};

export type WordCountDeps = {
    getFile: () => WordCountDoc | null;
    getMode: () => string;
    /** 状态栏「字数」元素。 */
    els: {stCount: HTMLElement | null};
    /** 写作统计重算（与字数同 tick，由组合根注入）。 */
    updateWritingStats: () => void;
};

export function createWordCount(deps: WordCountDeps) {
    // 对最近一次输入做备忘：updateWordCount 与写作统计同 tick 各调一次，大文本免二次正则
    let cacheText: string | null = null;
    let cacheTotal = 0;
    let wordCountTimer: ReturnType<typeof setTimeout> | 0 = 0;

    function cursorPositionForDoc() {
        const file = deps.getFile();
        if (!file) return null;
        if (deps.getMode() === 'code' && file.editor && file.editor.aceEditor) {
            const pos = file.editor.aceEditor.getCursorPosition();
            return {line: pos.row + 1, column: pos.column + 1};
        }
        if (deps.getMode() === 'text' && file.pane) {
            const textarea = file.pane.querySelector('textarea.jsoneditor-text') as HTMLTextAreaElement | null;
            if (textarea) {
                const lines = textarea.value.slice(0, textarea.selectionEnd).split('\n');
                return {line: lines.length, column: lines[lines.length - 1].length + 1};
            }
        }
        return null;
    }

    function countWords(text: string) {
        const s = String(text || '');
        if (!s) return 0;
        if (s === cacheText) return cacheTotal;
        const cjk = (s.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
        const latin = (s.match(/[A-Za-z0-9]+(?:[''-][A-Za-z0-9]+)*/g) || []).length;
        cacheText = s;
        cacheTotal = cjk + latin;
        return cacheTotal;
    }

    function updateWordCount() {
        const stCount = deps.els.stCount;
        if (!stCount) return;
        const file = deps.getFile();
        const show = !!(file && file.editor && !file.binary && !file.large);
        stCount.style.display = show ? '' : 'none';
        if (!show || !file || !file.editor) return;
        let sel = 0;
        const ace = file.editor.aceEditor;
        if (ace && !ace.selection.isEmpty()) {
            sel = countWords(ace.getSelectedText());
        } else if (deps.getMode() === 'preview') {
            // getSelection 在部分上下文返回 null（原代码会 TypeError），补空值回退
            sel = countWords(String(window.getSelection ? (window.getSelection()?.toString() || '') : ''));
        }
        const total = countWords(file.editor.getText());
        stCount.textContent = sel > 0 ? ('选中 ' + sel + ' · 全文 ' + total + ' 字') : ('全文 ' + total + ' 字');
        stCount.dataset.tip = '字数统计（CJK 字符数 + 英文单词数）';
    }

    function scheduleWordCount() {
        if (wordCountTimer) clearTimeout(wordCountTimer);
        wordCountTimer = setTimeout(() => {
            updateWordCount();
            deps.updateWritingStats();
        }, 150);
    }

    return {countWords, cursorPositionForDoc, scheduleWordCount, updateWordCount};
}
