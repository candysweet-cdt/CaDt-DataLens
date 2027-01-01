// AI 表格菜单的数据转换：Markdown 始终取原文，其他格式按显示值生成。
// 不复制链接、图片节点或消息工具条；电子表格输出防止将模型文本当公式执行。
import Papa from 'papaparse';
import {escapeHtml} from '../../core/escape.ts';
import {canvasToPngBlob} from '../../core/image-clipboard.ts';

export type AIBlockGridFormat = 'md' | 'tsv' | 'csv' | 'json' | 'html';

function columnNames(headers: string[]) {
    const used = new Set<string>();
    return headers.map((text, index) => {
        const base = text.trim() || `列${index + 1}`;
        let name = base;
        for (let suffix = 2; used.has(name); suffix++) name = `${base}_${suffix}`;
        used.add(name);
        return name;
    });
}

export function formatAIGrid(rows: string[][], format: AIBlockGridFormat, source = ''): string {
    if (format === 'md') return source;
    if (!rows.length) return '';
    if (format === 'json') {
        const names = columnNames(rows[0]);
        return JSON.stringify(rows.slice(1).map(row => Object.fromEntries(names.map((name, i) => [name, row[i] ?? '']))), null, 2);
    }
    if (format === 'html') {
        const rowHtml = (row: string[], tag: string) => '<tr>' + row.map(value =>
            `<${tag}>${escapeHtml(value).replace(/\r?\n/g, '<br>')}</${tag}>`).join('') + '</tr>';
        return `<table><thead>${rowHtml(rows[0], 'th')}</thead><tbody>${rows.slice(1).map(row => rowHtml(row, 'td')).join('')}</tbody></table>`;
    }
    return Papa.unparse(rows, {delimiter: format === 'tsv' ? '\t' : ',', newline: '\r\n',
        escapeFormulae: /^\s*(?:[=@＝＠＋－]|[+\-](?!\d+(?:\.\d+)?(?:e[+-]?\d+)?\s*$))/i});
}

// 普通单元格不做克隆。软换行、图片替代文本和公式只保留一份可阅读内容。
function cellValue(cell: HTMLTableCellElement) {
    if (!cell.querySelector('br,img,.katex')) return cell.textContent || '';
    const copy = cell.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
    copy.querySelectorAll('img').forEach(img => img.replaceWith(img.alt));
    copy.querySelectorAll('.katex').forEach(math => math.replaceWith(math.querySelector('annotation')?.textContent || math.textContent || ''));
    return copy.textContent || '';
}

export function aiTableData(table: HTMLTableElement) {
    return Array.from(table.rows, row => Array.from(row.cells, cellValue));
}

// 直接画整表而不是截当前滚动窗口。限制画布与单元格数量，过大时明确失败，不裁掉列。
export async function aiGridImage(rows: string[][]): Promise<Blob> {
    const count = rows[0]?.length || 0;
    const tooLarge = new Error('表格太大，无法生成完整图片，请导出表格');
    if (!count || count * rows.length > 20000 || count > 120 || rows.length > 500) throw tooLarge;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法创建画布');
    const font = (r: number) => `${r ? 400 : 600} 14px "Microsoft YaHei", sans-serif`;
    const widths = Array<number>(count).fill(76);
    const heights = Array<number>(rows.length).fill(36);
    const cells = rows.map((row, r) => {
        ctx.font = font(r);
        return row.map((value, c) => {
            const lines: string[] = [];
            for (const part of value.split(/\r?\n/)) {
                let text = '';
                for (const ch of part) {
                    if (ctx.measureText(text + ch).width > 360) { lines.push(text); text = ''; }
                    if (lines.length > 500) throw tooLarge;
                    text += ch;
                }
                lines.push(text);
            }
            for (const line of lines) widths[c] = Math.max(widths[c], Math.ceil(ctx.measureText(line).width) + 24);
            heights[r] = Math.max(heights[r], 16 + lines.length * 20);
            return lines;
        });
    });
    const width = widths.reduce((a,b) => a+b, 1), height = heights.reduce((a,b) => a+b, 1);
    if (width > 12000 || height > 16000 || width * height > 24000000) throw tooLarge;
    const scale = width <= 6000 && height <= 8000 && width * height <= 6000000 ? 2 : 1;
    canvas.width = width * scale;
    canvas.height = height * scale;
    ctx.scale(scale, scale);
    ctx.strokeStyle = '#ced6e1';
    ctx.textBaseline = 'middle';
    let y = 0;
    cells.forEach((row, r) => {
        let x = 0;
        ctx.font = font(r);
        ctx.fillStyle = !r ? '#eaf0f9' : r % 2 ? '#ffffff' : '#f7f9fc';
        ctx.fillRect(0, y, width, heights[r]);
        ctx.fillStyle = '#202b3b';
        row.forEach((lines, c) => {
            ctx.strokeRect(x + .5, y + .5, widths[c], heights[r]);
            lines.forEach((line, i) => ctx.fillText(line, x + 12, y + 18 + i * 20));
            x += widths[c];
        });
        y += heights[r];
    });
    return canvasToPngBlob(canvas);
}
