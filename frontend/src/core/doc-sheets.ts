// doc-sheets.ts：xlsx 提取文本 → 工作表段的纯解析（无 DOM）。
// 段格式与 Go 侧 internal/reading 的 extractXlsxText 同源：
//   ## 工作表名（N 行 × M 列）
//   \t 分隔的值行
// 解析结果供 editor-document-view 渲染表格，单测直接覆盖本文件。

export interface DocSheet {
    name: string;
    rows: string[][];
}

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
        if (line.startsWith('…（') || line.startsWith('（日期')) {
            cur = null;
            continue;
        }
        cur.rows.push(line.split('\t'));
    }
    return sheets;
}
