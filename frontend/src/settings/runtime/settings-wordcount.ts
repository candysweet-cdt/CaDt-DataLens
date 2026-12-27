// settings/settings-wordcount.ts：字数统计与光标位置（settings-ui 的「字数统计」分节）。
//
// P2 试点：settings-ui.ts（1510 行 / 11 个分节）按分节拆成独立工厂的第一个。
// 选它的理由：分节内的状态（两份正则缓存 + 一个防抖计时器）只被本节的函数使用，
// 与其余 10 个分节零共享——这正是「分节即 Feature 边界」的判据。
//
// 口径（沿用原注释）：
//   · CJK 字符逐个计 + 拉丁单词计 1（IDEA 风格）
//   · 缓存最近一次输入：updateWordCount 与写作统计同 tick 各调一次，大文本免二次正则
//   · 防抖 300ms（编辑器每次按键都触发，不能每次都全量扫文本；与光标位置同一节奏）
//   · 口径分工：本模块只报「全文 N 字」；选中统计（字符数/行数）并入状态栏行:列，
//     由 writing-mode.ts 的 updateCursorPosition 渲染成 JetBrains 风格。

export type WordCountDoc = {
    binary?: boolean;
    large?: boolean;
    heavy?: boolean;
    text?: string | null;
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
        // 单次遍历，不为每个汉字或单词构造匹配数组。
        let total = 0, word = false, connector = false;
        for (let i = 0; i < s.length; i++) {
            const c = s.charCodeAt(i);
            if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)) {
                if (!word && !connector) total++;
                word = true;
                connector = false;
                continue;
            }
            if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3040 && c <= 0x30ff) ||
                (c >= 0xac00 && c <= 0xd7af)) total++;
            connector = word && (c === 39 || c === 45);
            word = false;
        }
        cacheText = s;
        cacheTotal = total;
        return cacheTotal;
    }

    function updateWordCount() {
        const stCount = deps.els.stCount;
        if (!stCount) return;
        const file = deps.getFile();
        const show = !!(file && file.editor && !file.binary && !file.large);
        stCount.style.display = show ? '' : 'none';
        if (!show || !file || !file.editor) { cacheText = null; return; }
        // 选中统计已并入「行:列」（JetBrains 风格），这里只保留全文总字数，
        // 两个数字分开落在不同格子，各自变化互不推挤。
        // 降能力档的代码编辑器已在 onChange 同步全文，复用该快照。
        const total = countWords(file.heavy && deps.getMode() === 'code' && file.text != null
            ? file.text : file.editor.getText());
        stCount.textContent = '全文 ' + total + ' 字';
        stCount.dataset.tip = '全文总字数（CJK 字符数 + 英文单词数）；选中字符数见光标位置';
    }

    function scheduleWordCount() {
        if (wordCountTimer) clearTimeout(wordCountTimer);
        wordCountTimer = setTimeout(() => {
            updateWordCount();
            deps.updateWritingStats();
        }, 300);
    }

    return {countWords, cursorPositionForDoc, scheduleWordCount, updateWordCount};
}
