// doc-sheets.ts：xlsx 提取文本 → 工作表段的纯解析（无 DOM）。
// 段格式与 Go 侧 internal/reading 的 extractXlsxText 同源：
//   ## 工作表名（N 行 × M 列）
//   \t 分隔的值行
// 解析结果供 editor-document-view 渲染表格，单测直接覆盖本文件。

export interface DocSheet {
    name: string;
    rows: string[][];
}

// Go 侧写入的段结束标记：整行、不含制表符、且是已知形状（数值会变、措辞不变）。
// 刻意按形状精确匹配而不是按前缀：单列表里首格以「…（」开头的行是合法数据，
// 前缀匹配会把它当标记、把后面的行整片丢掉。
const SHEET_END = /^…（(?:共 \d+ 个工作表，只显示前 \d+ 个|该表超过 \d+ 行 \/ \d+ 列，已截断)）$/;
const DATE_NOTE = /^（日期 \/ 时间单元格按原始序列号显示）$/;

export function parseSheetSections(text: unknown): DocSheet[] {
    const sheets: DocSheet[] = [];
    let cur: DocSheet | null = null;
    for (const line of String(text == null ? '' : text).split('\n')) {
        const m = /^## (.+?)（(\d+) 行 × (\d+) 列）$/.exec(line);
        if (m) {
            cur = {name: m[1], rows: []};
            sheets.push(cur);
            continue;
        }
        if (!cur) continue;
        if (!line.trim()) continue;
        if (!line.includes('\t') && (SHEET_END.test(line) || DATE_NOTE.test(line))) {
            cur = null;
            continue;
        }
        cur.rows.push(line.split('\t'));
    }
    return sheets;
}
