// @ts-check
// mermaid-input.ts：适配内置引擎的中文语法限制。只处理送给引擎的副本，保留原行号与源码。
// 桑基图临时标识只出现在数据列，渲染后以文本节点恢复，不把标签当作 SVG 或 CSS 拼接。

export function prepareMermaidInput(source: string) {
    const names = new Map<string, string>();
    if (!/sankey-beta|quadrantChart/i.test(source)) return {code: source, names};
    const lines = source.split(/\r?\n/);
    let head = lines.findIndex(s => s.trim() !== '');
    if (lines[head]?.trim() === '---') head = lines.findIndex((s, i) => i > head && s.trim() === '---') + 1;
    while (head >= 0 && head < lines.length && /^(?:\s*%%|\s*$)/.test(lines[head])) head++;
    if (!/^\s*(?:sankey-beta|quadrantChart)\s*$/i.test(lines[head] || '')) {
        return {code: source, names};
    }
    const sankey = /sankey/i.test(lines[head]);
    const used = new Set(source.match(/DLNode\d+_/g));
    let next = 0;
    while (used.has('DLNode' + next + '_')) next++;
    const prefix = 'DLNode' + next + '_';
    const ids = new Map<string, string>();
    const token = (v: string) => {
        const name = v.trim().replace(/^"(.*)"$/, '$1').replaceAll('""', '"');
        if (!/[^\x00-\x7f]/.test(name)) return v;
        if (!ids.has(name)) {
            const id = prefix + ids.size;
            ids.set(name, id);
            names.set(id, name);
        }
        return ids.get(name)!;
    };
    const quoted = (s: string) => /[^\x00-\x7f]/.test(s) && !s.includes('"') ? '"' + s.trim() + '"' : s;
    for (let i = head + 1; i < lines.length; i++) {
        const line = lines[i];
        if (!/[^\x00-\x7f]/.test(line) || /^\s*%%/.test(line)) continue;
        if (sankey) {
            const row = line.match(/^(\s*"[^"]*(?:""[^"]*)*"\s*|[^",]+),(\s*"[^"]*(?:""[^"]*)*"\s*|[^",]+),([^,]+)$/);
            if (row) lines[i] = token(row[1]) + ',' + token(row[2]) + ',' + row[3];
            continue;
        }
        const axis = line.match(/^(\s*[xy]-axis\s+)(.*?)(?:\s*-->\s*(.+))?$/i);
        const point = line.match(/^(\s*)([^:]+)(:\s*\[.*)$/);
        const area = line.match(/^(\s*quadrant-[1-4]\s+)(.+)$/i);
        if (axis) lines[i] = axis[1] + quoted(axis[2]) + (axis[3] ? ' --> ' + quoted(axis[3]) : '');
        else if (point) lines[i] = point[1] + quoted(point[2]) + point[3];
        else if (area) lines[i] = area[1] + quoted(area[2]);
    }
    return {code: lines.join('\n'), names};
}

export function mermaidErrorDetail(error: unknown, code: string) {
    const message = String((error as Error)?.message || error || '未知错误');
    const line = Number(message.match(/\bline\s+(\d+)\b/i)?.[1]);
    const raw = code.split('\n')[line - 1]?.trim();
    const reason = message.trim().split('\n').filter(s => !s.endsWith('^')).at(-1)?.trim() || message;
    return 'Mermaid 渲染失败' + (line ? ' · 第 ' + line + ' 行' : '') +
        (raw ? '\n' + raw.slice(0, 180) : '') + '\n' + reason.slice(0, 340);
}
