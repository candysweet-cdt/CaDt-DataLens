// editor/engine/long-line.ts：单行超长时的「显示截断」纯函数（调研 #1）。
//
// 背景：minified JSON / 压缩后的 JS 常常是一行几 MB。Ace 的折行与 token 化都按
// 行长线性增长，这种文档一打开就卡死，用户连查找都点不动。Zed 的做法是把超过
// MAX_LINE_LEN 的行在**缓冲区层面**截断——代价是那一行不可编辑，且它**不给任何提示**
// （这是调研里点名批评的短板）。我们照抄机制，但补两件事：
//   1) 明确提示：编辑器横幅写清「第 N 行共 X 字符，只显示前 64 KB」；
//   2) 明确后果：整篇置为固定只读（readonly.ts 的 lineTruncated），避免保存时把
//      被截掉的内容写回磁盘——这是截断方案唯一的数据风险点。
//
// 纯函数，不做 DOM、不碰 Ace；接线在 editor-groups.ts 的 createDocEditor。

/** 单行显示上限：64 KB 字符（UTF-16 码元计）。超过此长度的行只渲染前缀。 */
export const MAX_EDIT_LINE_CHARS = 64 * 1024;

export type TruncatedLine = { row: number; length: number };

export type LongLineResult = {
    /** 截断后的文本（未触发截断时与入参相同） */
    text: string;
    /** 触发截断的行（0 基行号 + 原始长度），按行号升序 */
    rows: TruncatedLine[];
    /** 是否有任意一行被截断 */
    truncated: boolean;
};

/**
 * 按行扫描文本，把超过 maxChars 的行截到 maxChars。
 * 仅遇到超长行才切片：没有超长行时原样返回同样的字符串引用，避免大文件多一次拷贝。
 */
export function truncateLongLines(text: string, maxChars: number = MAX_EDIT_LINE_CHARS): LongLineResult {
    const source = String(text == null ? '' : text);
    if (!source) return {text: source, rows: [], truncated: false};
    // 快速路径：整体长度都没超过单行上限，不可能有超长行
    if (source.length <= maxChars) return {text: source, rows: [], truncated: false};

    const rows: TruncatedLine[] = [];
    const chunks: string[] = [];
    let copyFrom = 0;
    for (let start = 0, row = 0; start < source.length; row++) {
        const newline = source.indexOf('\n', start);
        const end = newline < 0 ? source.length : newline;
        if (end - start > maxChars) {
            rows.push({row, length: end - start});
            chunks.push(source.slice(copyFrom, start + maxChars));
            copyFrom = end;
        }
        start = end + 1;
    }
    if (!rows.length) return {text: source, rows, truncated: false};
    chunks.push(source.slice(copyFrom));
    return {text: chunks.join(''), rows, truncated: true};
}

/**
 * 横幅文案（纯函数，便于测试）：把截断清单压缩成一句人话。
 * 只列前两行，其余合并成「等 N 行」，避免几十条超长行的文件把横幅撑爆。
 */
export function longLineBanner(rows: readonly TruncatedLine[], maxChars: number = MAX_EDIT_LINE_CHARS): string {
    if (!rows.length) return '';
    const limit = Math.round(maxChars / 1024) + ' KB';
    const shown = rows.slice(0, 2).map((row) => '第 ' + (row.row + 1) + ' 行 ' + Math.round(row.length / 1024) + ' KB');
    const rest = rows.length > 2 ? ' 等 ' + rows.length + ' 行' : '';
    return '单行过长：' + shown.join('、') + rest + '，编辑器只显示每行前 ' + limit +
        '。为免保存时丢掉被截掉的内容，本文档已设为只读（可用「用默认应用打开」查看原文）。';
}
