// editor/engine/sticky-context.ts：粘性滚动要显示的「当前上下文」纯函数（调研 #26）。
//
// 粘性滚动的意思是：滚动到长文件中部时，把「你现在处于哪个结构里」钉在视口顶部。
// 本应用没有 Ace 的层内排版能力，做法是取当前视口首行的上下文标签，用一个绝对定位
// 的小条贴在编辑区顶部（DOM 层），不做内容挤压——成本低，也不会打乱 Ace 的行高计算。
//
// 这里只负责「给定文本和行号，应该显示什么」，两种文本分别处理：
//   - Markdown：最近的上层标题（# / ## / ###…），连同级别一起返回；
//   - 代码：最近一层「打开块」的行（行尾是 { ( [ 或块关键字），按缩进判定层级。

export type StickyContext = {
    /** 上下文所在行（0 基），点击时跳到这里 */
    line: number;
    /** 显示文案（已去缩进、截断过长行） */
    label: string;
    /** 层级：0 = 最外层，数字越大越深（用于决定是否显示） */
    depth: number;
};

const MAX_LABEL = 120;

// 块起始行判定：缩进 + 行尾开括号，或常见块关键字开头。
// 刻意保守——宁可少显示，也不要钉一个错的行在顶部（Zed 的粘性滚动也是这个取舍）。
const BLOCK_KEYWORD_RE = /^\s*(?:export\s+|public\s+|private\s+|protected\s+|static\s+|async\s+)*(?:function|class|interface|struct|enum|impl|def|fn|func|namespace|module|type)\b/;

function indentOf(line: string): number {
    let n = 0;
    for (const ch of line) {
        if (ch === ' ') n += 1;
        else if (ch === '\t') n += 4;
        else break;
    }
    return n;
}

function clipLabel(text: string): string {
    const trimmed = text.replace(/\s+$/, '');
    if (trimmed.length <= MAX_LABEL) return trimmed;
    return trimmed.slice(0, MAX_LABEL) + '…';
}

function isMarkdownHeading(line: string): {level: number, text: string} | null {
    const m = line.match(/^(#{1,6})\s+(.*)$/);
    if (!m) return null;
    return {level: m[1].length, text: m[2].trim()};
}

/**
 * 求当前行的粘性上下文。
 * @param lines 全文行数组（不含换行符）
 * @param row 当前视口首行（0 基）
 * @param markdown 是否按 Markdown 标题规则取上下文
 * @returns null = 当前不该显示粘性条（首屏、找不到上层结构、行号越界）
 */
export function stickyContextFor(lines: readonly string[], row: number, markdown = false): StickyContext | null {
    if (!Array.isArray(lines) || row <= 0 || row >= lines.length) return null;
    if (markdown) {
        // 从当前行本身开始往上找：视口首行正好是标题时也要显示它
        for (let i = row; i >= 0; i -= 1) {
            const heading = isMarkdownHeading(String(lines[i] || ''));
            if (heading) {
                return {line: i, label: clipLabel(heading.text || lines[i]), depth: heading.level - 1};
            }
        }
        return null;
    }
    const currentIndent = indentOf(String(lines[row] || ''));
    // 从当前行本身开始：当前行就是块起始行时显示它自己（缩进相等会被下面的
    // `indent >= currentIndent` 判掉，所以不会出现「自己包含自己」的错配）
    for (let i = row; i >= 0; i -= 1) {
        const text = String(lines[i] || '');
        if (!text.trim()) continue;
        const indent = indentOf(text);
        // 只看比当前行更浅的层：同级或更深都不算「包含当前行的结构」
        if (indent >= currentIndent) continue;
        const opens = /[({[]\s*$/.test(text) || BLOCK_KEYWORD_RE.test(text);
        if (!opens) continue;
        return {line: i, label: clipLabel(text), depth: Math.floor(indent / 4)};
    }
    return null;
}
