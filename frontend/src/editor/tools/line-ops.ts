// editor/tools/line-ops.ts：编辑器内「行级操作」的纯函数。
//
// 来源：OpenIDEA / Zed 反向调研 #23——CSV/JSONL/清单类文本里「排序、去重、拼接、反序」
// 是高频手改动作，而本应用此前只有走批量转换工具才做得到。这里只放纯逻辑，
// 取行 / 回写（Ace session.replace 保住 undo）与菜单入口在 editor-menus.ts。
//
// 语义约定（对齐调研里点名的三个细节）：
//   - 空行：排序时按空串参与（稳定排序后聚到一起）；拼接时不产生分隔符；
//   - 注释前缀：拼接时后续行的 `//` `#` `*` `--` 去掉（首行保留），否则会拼出
//     `// a // b` 这种坏注释；
//   - 缩进：拼接以首行的缩进为准，其余行去掉行首空白后拼接。

// 行首标记前缀：`//` `#` `*` 这类注释，以及 `- ` 列表符号（拼接多条列表项时应去掉标记、
// 只留内容）。**不带空格的 `-5` 不算标记**——那是负号，属于内容。
const COMMENT_PREFIX_RE = /^\s*(\/\/+|#+|\*+|-{1,2}\s)/;

/** 排序键：忽略大小写时统一折叠成小写（不改变输出文本，只影响比较）。 */
function sortKey(line: string, ignoreCase: boolean) {
    return ignoreCase ? line.toLowerCase() : line;
}

export type SortOptions = { desc?: boolean; ignoreCase?: boolean; byLength?: boolean };

/**
 * 行排序。稳定排序：相等行保持原有先后（Ace undo 之后再加行不至于乱跳）。
 * byLength 时按字符长度排（长度相同再按原文，保证确定性）。
 */
export function sortLines(lines: readonly string[], opts: SortOptions = {}): string[] {
    const { desc = false, ignoreCase = false, byLength = false } = opts;
    const indexed = lines.map((line, index) => ({ line, index }));
    indexed.sort((a, b) => {
        let cmp = 0;
        if (byLength) {
            cmp = a.line.length - b.line.length;
            if (cmp === 0) cmp = sortKey(a.line, ignoreCase) < sortKey(b.line, ignoreCase) ? -1
                : (sortKey(a.line, ignoreCase) > sortKey(b.line, ignoreCase) ? 1 : 0);
        } else {
            const ka = sortKey(a.line, ignoreCase);
            const kb = sortKey(b.line, ignoreCase);
            cmp = ka < kb ? -1 : (ka > kb ? 1 : 0);
        }
        if (cmp === 0) return a.index - b.index; // 稳定
        return desc ? -cmp : cmp;
    });
    return indexed.map((entry) => entry.line);
}

/**
 * 去重：保留首次出现的位置（顺序不变）。ignoreCase 时按折叠大小写判等，
 * 但保留第一次出现的那一行原样文本。空行视为普通行参与判等（多行空行折成一行）。
 */
export function dedupeLines(lines: readonly string[], opts: { ignoreCase?: boolean } = {}): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const line of lines) {
        const key = opts.ignoreCase ? line.toLowerCase() : line;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(line);
    }
    return out;
}

/** 行反序（纯逆序，不排序）。 */
export function reverseLines(lines: readonly string[]): string[] {
    return [...lines].reverse();
}

/**
 * 拼接为一行。规则：
 *   - 空行不产生分隔符（避免出现 `a  b` 或尾部多余逗号）；
 *   - 后续行的注释前缀去掉；首行保留（它是用户选区的第一行，语义上是「主行」）；
 *   - 首行的缩进决定整行缩进，其余行去行首空白。
 */
export function joinLines(lines: readonly string[], sep = ' '): string {
    const parts: string[] = [];
    let indent = '';
    let first = true;
    for (const raw of lines) {
        const line = String(raw);
        if (!line.trim()) continue;
        if (first) {
            indent = line.match(/^\s*/)?.[0] || '';
            parts.push(line.slice(indent.length).replace(/\s+$/, ''));
            first = false;
            continue;
        }
        // 剥掉注释前缀后还要吃掉它后面的空格，否则会拼出 '// a  b' 这样的双空格
        const body = line.trim().replace(COMMENT_PREFIX_RE, '').trim();
        if (!body.trim()) continue;
        parts.push(body.replace(/\s+$/, ''));
    }
    if (!parts.length) return '';
    return indent + parts.join(sep);
}

/** 是否至少有一处可做的行级变换（空文档 / 单行时菜单项该置灰的逻辑判据）。 */
export function canOperateOnLines(lines: readonly string[]): boolean {
    return Array.isArray(lines) && lines.length > 1;
}
