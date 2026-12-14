// CLI 专用：在共享驱动完成语法校验后直接排版原始 JSON token。
// 不用 JS Number 重建数字，也不依赖新版 WebView2 才有的 JSON.rawJSON。
const tokens = /"(?:[^"\\]|\\.)*"|[^\s",:{}[\]]+|[,:{}[\]]/g;

function layout(text: string, pretty: boolean, splitArray: boolean): string {
    let depth = 0;
    let previous = '';
    const parts: string[] = [];
    const indent = () => '\n' + '  '.repeat(depth);
    for (const [token] of text.matchAll(tokens)) {
        const open = token === '[' || token === '{';
        const close = token === ']' || token === '}';
        if (close) depth--;
        if (splitArray && depth === 0 && (token === '[' || token === ']')) {
            if (open) depth++;
            continue;
        }
        if (splitArray && token === ',' && depth === 1) {
            parts.push('\n');
        } else {
            if (pretty) {
                const afterOpen = previous === '[' || previous === '{';
                if (close ? !afterOpen : afterOpen || previous === ',') parts.push(indent());
                if (previous === ':') parts.push(' ');
            }
            parts.push(token);
        }
        if (open) depth++;
        previous = token;
    }
    return parts.join('');
}

function decimalKey(token: string): string {
    const [significand, exponent = '0'] = token.split(/e/i);
    const [integer, fraction = ''] = significand.split('.');
    const digits = (integer.replace(/^-/, '') + fraction).replace(/^0+/, '');
    if (!digits) return '0';
    const significant = digits.replace(/0+$/, '');
    return (token.startsWith('-') ? '-' : '') + significant + 'e' +
        (Number(exponent) - fraction.length + digits.length - significant.length);
}

// 对非 JSON 驱动，只允许能按原数值往返的有限数。字符串中的数字不受影响。
function checkJsonNumbers(text: string, format: string) {
    for (const match of text.matchAll(tokens)) {
        const token = match[0];
        if (!/^[-0-9]/.test(token)) continue;
        const value = Number(token);
        if (Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))
            && decimalKey(token) === decimalKey(String(value))) continue;
        const start = match.index ?? 0;
        const line = text.slice(0, start).split('\n').length;
        const column = start - text.lastIndexOf('\n', start);
        throw new Error('第 ' + line + ' 行第 ' + column + ' 列：' + format +
            ' 转换无法无损保留此数字，请改用 JSON 或 JSONL');
    }
}

// YAML 等驱动返回的超范围整数也不能再交给 JSON.stringify 或其它序列化器。
function checkParsedNumbers(value: unknown, path: string, visited: WeakSet<object>) {
    if (typeof value === 'number' &&
        (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
        throw new Error(path + '：源格式包含无法无损转换的数字');
    }
    if (value == null || typeof value !== 'object' || visited.has(value)) return;
    visited.add(value);
    for (const [key, child] of Object.entries(value)) {
        checkParsedNumbers(child, path + (Array.isArray(value) ? '[' + key + ']' : '.' + key), visited);
    }
}

// 调用者已用 source.parse 验证语法；undefined 表示继续使用原目标驱动。
export function exactJsonOutput(from: string, to: string, text: string, parsed: unknown): string | undefined {
    if (from !== 'json' && from !== 'jsonl') {
        checkParsedNumbers(parsed, '$', new WeakSet());
        return;
    }
    if (to !== 'json' && to !== 'jsonl') {
        checkJsonNumbers(text, to);
        return;
    }
    if (from === 'jsonl') {
        const rows = text.split(/\r?\n/).filter(line => line.trim());
        if (to === 'jsonl') return rows.map(line => layout(line, false, false)).join('\n');
        return layout('[' + rows.join(',') + ']', true, false);
    }
    return layout(text, to === 'json', to === 'jsonl' && Array.isArray(parsed));
}
