// @ts-check
// 零依赖 JSONPath 子集：$ . [] * .. 过滤/切片/联合，以及 JSON 源码路径→行列映射。

/**
 * 把对象键转成 JSONPath 括号路径段（如 key → ['key']）。
 * 转义 \\ ' 与换行/回车——路径要进剪贴板和单行输入框，裸换行会贴成两行；
 * parseJsonPath 的 unquote 能把 \n \r 还原回真名，查询链不受影响。
 * @param {string} key 对象键名
 * @returns {string} JSONPath 路径片段
 */
export function jsonPathKey(key: string): string {
    return "['" + String(key)
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n') + "']";
}

function isObject(value: unknown) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(value: object, key: PropertyKey) {
    return Object.prototype.hasOwnProperty.call(value, key);
}

function unquote(text: string) {
    const body = text.slice(1, -1);
    let out = '';
    for (let i = 0; i < body.length; i++) {
        const ch = body[i];
        if (ch !== '\\') {
            out += ch;
            continue;
        }
        const next = body[++i];
        switch (next) {
        case 'n': out += '\n'; break;
        case 'r': out += '\r'; break;
        case 't': out += '\t'; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case 'u': {
            const hex = body.slice(i + 1, i + 5);
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
                out += String.fromCharCode(parseInt(hex, 16));
                i += 4;
            }
            break;
        }
        default: out += next == null ? '' : next;
        }
    }
    return out;
}

function splitTopLevel(text: string): string[] {
    const parts: string[] = [];
    let start = 0;
    let depth = 0;
    let quote = null;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (ch === '\\') i++;
            else if (ch === quote) quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }
        if (ch === '(' || ch === '[') depth++;
        else if (ch === ')' || ch === ']') depth--;
        else if (ch === ',' && depth === 0) {
            parts.push(text.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(text.slice(start));
    return parts;
}

function parseSlice(text: string) {
    const segs = text.split(':');
    if (segs.length < 2 || segs.length > 3) throw new Error('切片格式无效：' + text);
    const nums = segs.map((seg: string) => {
        const trimmed = seg.trim();
        if (!trimmed) return null;
        if (!/^-?\d+$/.test(trimmed)) throw new Error('切片必须是整数：' + text);
        return Number(trimmed);
    });
    return {start: nums[0], end: nums[1], step: nums[2] == null ? 1 : nums[2]};
}

function parseBracketStep(content: string): any {
    const text = content.trim();
    if (text === '*') return {type: 'wildcard'};
    if (text.startsWith('?(') && text.endsWith(')')) {
        return {type: 'filter', predicate: new FilterParser(text.slice(2, -1)).parse()};
    }
    const parts = splitTopLevel(text);
    if (parts.length > 1) {
        return {
            type: 'union',
            items: parts.map((part: string) => parseBracketStep(part)),
        };
    }
    if ((text.startsWith("'") && text.endsWith("'")) || (text.startsWith('"') && text.endsWith('"'))) {
        return {type: 'key', key: unquote(text)};
    }
    if (/^-?\d+$/.test(text)) return {type: 'index', index: Number(text)};
    if (text.includes(':')) return {type: 'slice', ...parseSlice(text)};
    throw new Error('无法解析方括号内容：[' + text + ']');
}

function readBracketContent(text: string, start: number) {
    let depth = 0;
    let quote = null;
    for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (ch === '\\') i++;
            else if (ch === quote) quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }
        if (ch === '[') depth++;
        else if (ch === ']') {
            depth--;
            if (depth === 0) return {content: text.slice(start + 1, i), end: i + 1};
        }
    }
    throw new Error('方括号未闭合');
}

function readPathName(text: string, start: number) {
    let i = start;
    while (i < text.length && !'.[] \t\r\n'.includes(text[i])) i++;
    return {name: text.slice(start, i), end: i};
}

/**
 * 解析 JSONPath 表达式为步骤序列。
 * @param {string} expr JSONPath 表达式（可省略前导 $）
 * @returns {Array<object>} 步骤数组，每项含 type（key/wildcard/index/slice/filter/union/recursive/recursiveKey）
 * @throws {Error} 表达式为空、路径段缺失或语法非法时抛错
 */
export function parseJsonPath(expr: string): PathStep[] {
    const text = String(expr || '').trim();
    if (!text) throw new Error('请输入 JSONPath');
    const steps = [];
    let i = 0;
    if (text[i] === '$') i++;
    while (i < text.length) {
        if (text.startsWith('..', i)) {
            i += 2;
            if (text[i] === '*') {
                steps.push({type: 'recursive'});
                i++;
            } else if (text[i] === '[') {
                const bracket = readBracketContent(text, i);
                steps.push({type: 'recursive'});
                steps.push(parseBracketStep(bracket.content));
                i = bracket.end;
            } else {
                const part = readPathName(text, i);
                if (!part.name) throw new Error('.. 后缺少名称');
                steps.push({type: 'recursiveKey', key: part.name});
                i = part.end;
            }
            continue;
        }
        if (text[i] === '.') {
            i++;
            if (text[i] === '*') {
                steps.push({type: 'wildcard'});
                i++;
            } else {
                const part = readPathName(text, i);
                if (!part.name) throw new Error('. 后缺少名称');
                steps.push({type: 'key', key: part.name});
                i = part.end;
            }
            continue;
        }
        if (text[i] === '[') {
            const bracket = readBracketContent(text, i);
            steps.push(parseBracketStep(bracket.content));
            i = bracket.end;
            continue;
        }
        const part = readPathName(text, i);
        if (!part.name) throw new Error('无法解析：' + text.slice(i));
        steps.push({type: 'key', key: part.name});
        i = part.end;
    }
    if (!steps.length) throw new Error('JSONPath 缺少路径段');
    return steps;
}

type JsonNode = { path: string; value: any; };
type PathStep = { type: string; [key: string]: any; };
type ScanState = { text: string; i: number; };

function pushUnique(out: JsonNode[], seen: Set<string>, node: JsonNode) {
    if (seen.has(node.path)) return;
    seen.add(node.path);
    out.push(node);
}

function applyStep(node: JsonNode, step: PathStep, out: JsonNode[], seen: Set<string>) {
    const value = node.value;
    switch (step.type) {
    case 'key':
        if (isObject(value) && hasOwn(value, step.key)) {
            pushUnique(out, seen, {path: node.path + jsonPathKey(step.key), value: value[step.key]});
        } else if (Array.isArray(value) && /^-?\d+$/.test(step.key)) {
            applyStep(node, {type: 'index', index: Number(step.key)}, out, seen);
        }
        break;
    case 'wildcard':
        if (Array.isArray(value)) {
            for (let i = 0; i < value.length; i++) {
                pushUnique(out, seen, {path: node.path + '[' + i + ']', value: value[i]});
            }
        } else if (isObject(value)) {
            for (const key of Object.keys(value)) {
                pushUnique(out, seen, {path: node.path + jsonPathKey(key), value: value[key]});
            }
        }
        break;
    case 'index':
        if (Array.isArray(value)) {
            const index = step.index < 0 ? value.length + step.index : step.index;
            if (index >= 0 && index < value.length) {
                pushUnique(out, seen, {path: node.path + '[' + index + ']', value: value[index]});
            }
        } else if (isObject(value) && hasOwn(value, String(step.index))) {
            pushUnique(out, seen, {path: node.path + jsonPathKey(step.index), value: value[String(step.index)]});
        }
        break;
    case 'slice':
        if (Array.isArray(value)) {
            const stepValue = step.step || 1;
            const len = value.length;
            let start = step.start == null ? (stepValue > 0 ? 0 : len - 1) : step.start;
            let end = step.end == null ? (stepValue > 0 ? len : -1) : step.end;
            if (start < 0) start += len;
            if (end < 0 && step.end != null) end += len;
            if (stepValue > 0) {
                start = Math.max(0, start);
                end = Math.min(len, end);
                for (let i = start; i < end; i += stepValue) {
                    pushUnique(out, seen, {path: node.path + '[' + i + ']', value: value[i]});
                }
            } else {
                start = Math.min(len - 1, start);
                end = Math.max(-1, end);
                for (let i = start; i > end; i += stepValue) {
                    pushUnique(out, seen, {path: node.path + '[' + i + ']', value: value[i]});
                }
            }
        }
        break;
    case 'filter':
        if (Array.isArray(value)) {
            for (let i = 0; i < value.length; i++) {
                if (step.predicate(value[i])) {
                    pushUnique(out, seen, {path: node.path + '[' + i + ']', value: value[i]});
                }
            }
        } else if (isObject(value)) {
            for (const key of Object.keys(value)) {
                if (step.predicate(value[key])) {
                    pushUnique(out, seen, {path: node.path + jsonPathKey(key), value: value[key]});
                }
            }
        }
        break;
    case 'union':
        for (const item of step.items) applyStep(node, item, out, seen);
        break;
    case 'recursiveKey':
        (function walk(currentPath: any, currentValue: any) {
            if (isObject(currentValue) && hasOwn(currentValue, step.key)) {
                pushUnique(out, seen, {path: currentPath + jsonPathKey(step.key), value: currentValue[step.key]});
            }
            if (Array.isArray(currentValue)) {
                for (let i = 0; i < currentValue.length; i++) walk(currentPath + '[' + i + ']', currentValue[i]);
            } else if (isObject(currentValue)) {
                for (const key of Object.keys(currentValue)) walk(currentPath + jsonPathKey(key), currentValue[key]);
            }
        })(node.path, value);
        break;
    case 'recursive':
        (function walk(currentPath: any, currentValue: any) {
            if (Array.isArray(currentValue)) {
                for (let i = 0; i < currentValue.length; i++) {
                    const childPath = currentPath + '[' + i + ']';
                    pushUnique(out, seen, {path: childPath, value: currentValue[i]});
                    walk(childPath, currentValue[i]);
                }
            } else if (isObject(currentValue)) {
                for (const key of Object.keys(currentValue)) {
                    const childPath = currentPath + jsonPathKey(key);
                    pushUnique(out, seen, {path: childPath, value: currentValue[key]});
                    walk(childPath, currentValue[key]);
                }
            }
        })(node.path, value);
        break;
    default:
        break;
    }
}

/**
 * 在 JSON 根值上执行 JSONPath 查询。
 * @param {*} root JSON 解析后的根值
 * @param {string} expr JSONPath 表达式
 * @returns {Array<{path: string, value: *}>} 命中节点数组，path 为完整 JSONPath，value 为节点值；无命中返回空数组
 */
export function queryJsonPath(root: any, expr: string): JsonNode[] {
    const text = String(expr || '').trim();
    if (text === '$') return [{path: '$', value: root}];
    let nodes = [{path: '$', value: root}];
    for (const step of parseJsonPath(text)) {
        const next: JsonNode[] = [];
        const seen = new Set<string>();
        for (const node of nodes) applyStep(node, step, next, seen);
        nodes = next;
        if (!nodes.length) break;
    }
    return nodes;
}

// ---- 过滤表达式 ----

class FilterParser {
    text: string;
    i: number;
    constructor(text: any) {
        this.text = String(text || '');
        this.i = 0;
    }

    skip() {
        while (this.i < this.text.length && /\s/.test(this.text[this.i])) this.i++;
    }

    peek() {
        return this.text[this.i];
    }

    match(token: any) {
        if (this.text.startsWith(token, this.i)) {
            this.i += token.length;
            return true;
        }
        return false;
    }

    expect(token: any) {
        if (!this.match(token)) throw new Error('过滤表达式缺少 ' + token);
    }

    parse() {
        const fn = this.parseOr();
        this.skip();
        if (this.i < this.text.length) throw new Error('过滤表达式无法解析：' + this.text.slice(this.i));
        return fn;
    }

    parseOr(): any {
        let left: any = this.parseAnd();
        for (;;) {
            this.skip();
            if (!this.match('||')) break;
            const right = this.parseAnd();
            const prev = left;
            left = (value: any) => prev(value) || right(value);
        }
        return left;
    }

    parseAnd(): any {
        let left: any = this.parseNot();
        for (;;) {
            this.skip();
            if (!this.match('&&')) break;
            const right = this.parseNot();
            const prev = left;
            left = (value: any) => prev(value) && right(value);
        }
        return left;
    }

    parseNot(): any {
        this.skip();
        if (this.match('!')) {
            const inner = this.parseNot();
            return (value: any) => !inner(value);
        }
        if (this.match('(')) {
            const inner: any = this.parseOr();
            this.skip();
            this.expect(')');
            return inner;
        }
        return this.parseComparison();
    }

    parseComparison(): any {
        const left: any = this.parseOperand();
        this.skip();
        let op = null;
        for (const candidate of ['==', '!=', '>=', '<=', '=~', '>', '<']) {
            if (this.match(candidate)) {
                op = candidate;
                break;
            }
        }
        if (!op) return (value: any) => left(value).exists;
        const right = this.parseOperand();
        if (op === '=~') {
            return (value: any) => {
                const a = left(value);
                const b = right(value);
                return a.exists && b.value instanceof RegExp && b.value.test(String(a.value));
            };
        }
        return (value: any) => {
            const a = left(value);
            const b = right(value);
            if (!a.exists || !b.exists) return false;
            switch (op) {
            case '==': return a.value == b.value; // eslint-disable-line eqeqeq
            case '!=': return a.value != b.value; // eslint-disable-line eqeqeq
            case '>': return a.value > b.value;
            case '>=': return a.value >= b.value;
            case '<': return a.value < b.value;
            case '<=': return a.value <= b.value;
            default: return false;
            }
        };
    }

    parseOperand(): any {
        this.skip();
        if (this.match('@')) {
            const segments = this.readSegments();
            return (value: any) => {
                let current = value;
                let exists = true;
                for (const segment of segments) {
                    if (current == null) {
                        exists = false;
                        break;
                    }
                    if (segment.type === 'key') {
                        const key = segment.key as string;
                        if (isObject(current) && hasOwn(current, key)) current = current[key];
                        else {
                            exists = false;
                            break;
                        }
                    } else {
                        if (!Array.isArray(current)) {
                            exists = false;
                            break;
                        }
                        const idx = segment.index as number;
                        const index = idx < 0 ? current.length + idx : idx;
                        if (index < 0 || index >= current.length) {
                            exists = false;
                            break;
                        }
                        current = current[index];
                    }
                }
                return {value: current, exists};
            };
        }
        if (this.match('(')) {
            const inner: any = this.parseOr();
            this.skip();
            this.expect(')');
            return (value: any) => ({value: inner(value), exists: true});
        }
        const ch = this.peek();
        if (ch === "'" || ch === '"') {
            const value = this.readString();
            return () => ({value, exists: true});
        }
        if (ch === '/') {
            const regex = this.readRegex();
            return () => ({value: regex, exists: true});
        }
        const number = this.readNumber();
        if (number != null) return () => ({value: number, exists: true});
        const ident = this.readIdent();
        if (ident === 'true') return () => ({value: true, exists: true});
        if (ident === 'false') return () => ({value: false, exists: true});
        if (ident === 'null') return () => ({value: null, exists: true});
        throw new Error('无法解析过滤操作数：' + this.text.slice(this.i));
    }

    readSegments() {
        const segments = [];
        for (;;) {
            this.skip();
            if (this.match('.')) {
                let name = '';
                while (this.i < this.text.length && /[A-Za-z0-9_$@-]/.test(this.text[this.i])) {
                    name += this.text[this.i++];
                }
                if (!name) throw new Error('过滤路径缺少字段名');
                segments.push({type: 'key', key: name});
                continue;
            }
            if (this.peek() === '[') {
                const bracket = readBracketContent(this.text, this.i);
                const text = bracket.content.trim();
                if (/^-?\d+$/.test(text)) {
                    segments.push({type: 'index', index: Number(text)});
                } else if ((text.startsWith("'") && text.endsWith("'")) || (text.startsWith('"') && text.endsWith('"'))) {
                    segments.push({type: 'key', key: unquote(text)});
                } else {
                    throw new Error('过滤路径只支持数字下标或引号键名');
                }
                this.i = bracket.end;
                continue;
            }
            break;
        }
        return segments;
    }

    readString() {
        const quote = this.text[this.i];
        let end = this.i + 1;
        for (; end < this.text.length; end++) {
            if (this.text[end] === '\\') end++;
            else if (this.text[end] === quote) break;
        }
        if (end >= this.text.length) throw new Error('字符串未闭合');
        const raw = this.text.slice(this.i, end + 1);
        this.i = end + 1;
        return unquote(raw);
    }

    readRegex() {
        let end = this.i + 1;
        for (; end < this.text.length; end++) {
            if (this.text[end] === '\\') end++;
            else if (this.text[end] === '/') break;
        }
        if (end >= this.text.length) throw new Error('正则未闭合');
        const body = this.text.slice(this.i + 1, end);
        let flags = '';
        end++;
        while (end < this.text.length && /[gimsuy]/.test(this.text[end])) flags += this.text[end++];
        this.i = end;
        return new RegExp(body, flags.replace(/g/g, ''));
    }

    readNumber() {
        const match = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(this.text.slice(this.i));
        if (!match) return null;
        this.i += match[0].length;
        return Number(match[0]);
    }

    readIdent() {
        let end = this.i;
        while (end < this.text.length && /[A-Za-z]/.test(this.text[end])) end++;
        const word = this.text.slice(this.i, end);
        this.i = end;
        return word;
    }
}

// ---- JSON 源码路径→行列映射（1 基） ----

function lineColAt(starts: number[], index: number) {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
        const mid = (low + high + 1) >> 1;
        if (starts[mid] <= index) low = mid;
        else high = mid - 1;
    }
    return {line: low + 1, column: index - starts[low] + 1};
}

function jsonStringAt(sc: ScanState) {
    const quote = sc.text[sc.i];
    let i = sc.i + 1;
    for (; i < sc.text.length; i++) {
        if (sc.text[i] === '\\') i++;
        else if (sc.text[i] === quote) break;
    }
    if (i >= sc.text.length) throw new Error('字符串未闭合');
    const raw = sc.text.slice(sc.i, i + 1);
    sc.i = i + 1;
    return unquote(raw);
}

function skipJsonSpace(sc: ScanState) {
    while (sc.i < sc.text.length && /\s/.test(sc.text[sc.i])) sc.i++;
}

function parseJsonValue(sc: ScanState, path: string, starts: number[], map: Map<string, { line: number; column: number; }>) {
    skipJsonSpace(sc);
    map.set(path, lineColAt(starts, sc.i));
    const ch = sc.text[sc.i];
    if (ch === '{') {
        sc.i++;
        skipJsonSpace(sc);
        if (sc.text[sc.i] === '}') {
            sc.i++;
            return;
        }
        for (;;) {
            skipJsonSpace(sc);
            if (sc.text[sc.i] !== '"') throw new Error('对象键必须是字符串');
            const key = jsonStringAt(sc);
            skipJsonSpace(sc);
            if (sc.text[sc.i] !== ':') throw new Error('缺少冒号');
            sc.i++;
            parseJsonValue(sc, path + jsonPathKey(key), starts, map);
            skipJsonSpace(sc);
            if (sc.text[sc.i] === ',') {
                sc.i++;
                continue;
            }
            if (sc.text[sc.i] === '}') {
                sc.i++;
                return;
            }
            throw new Error('对象未正确结束');
        }
    }
    if (ch === '[') {
        sc.i++;
        skipJsonSpace(sc);
        if (sc.text[sc.i] === ']') {
            sc.i++;
            return;
        }
        let index = 0;
        for (;;) {
            parseJsonValue(sc, path + '[' + index + ']', starts, map);
            index++;
            skipJsonSpace(sc);
            if (sc.text[sc.i] === ',') {
                sc.i++;
                continue;
            }
            if (sc.text[sc.i] === ']') {
                sc.i++;
                return;
            }
            throw new Error('数组未正确结束');
        }
    }
    if (ch === '"') {
        jsonStringAt(sc);
        return;
    }
    const start = sc.i;
    while (sc.i < sc.text.length && !',]} \t\r\n'.includes(sc.text[sc.i])) sc.i++;
    if (sc.i === start) throw new Error('缺少值');
}

/**
 * 构建 JSON 源码路径→行列映射（1 基），供错误定位与跳转使用。
 * @param {string} text JSON 源码文本
 * @returns {Map<string, {line: number, column: number}>} 键为 JSONPath（如 $['a'][0]），值为该节点在源码中的行列；解析失败返回空 Map
 */
export function buildJsonLineMap(text: string): Map<string, { line: number; column: number; }> {
    const source = String(text == null ? '' : text);
    const map = new Map();
    try {
        const starts = [0];
        for (let i = 0; i < source.length; i++) {
            if (source[i] === '\n') starts.push(i + 1);
        }
        const sc = {text: source, i: 0};
        parseJsonValue(sc, '$', starts, map);
        skipJsonSpace(sc);
        if (sc.i < source.length) throw new Error('JSON 末尾有多余内容');
    } catch (e) {
        return new Map();
    }
    return map;
}

// ---- 光标位置 → JSONPath（jsonPathAt：「源码 → 路径」反向通道） ----

/**
 * 迭代式容错扫描：从源码起点走到 target（绝对 index），维护容器栈，返回光标处的 JSONPath。
 * 不要求全文合法——结构编到一半（未闭合括号 / 悬挂逗号 / 未闭合字符串）返回「到光标为止」的
 * 路径并标 truncated；只有空文本 / 越界才让上层返回 null。
 * 口径：键一律 jsonPathKey 括号记法（与 buildJsonLineMap / queryJsonPath 同源，复制即可粘贴查询）；
 * 光标压在键 token（含两引号）上时路径含该键；压在数组元素首字符上时路径含该下标；
 * 压在元素间空白上停在容器层。
 * @param {string} text 单份 JSON 源码
 * @param {number} target 目标绝对字符 index
 * @returns {{path: string, truncated: boolean}}
 */
function scanJsonPath(text: string, target: number): { path: string; truncated: boolean; } {
    
    const frames: Array<{ kind: string; key: string | null; index: number; started: boolean; }> = [];
    let pos = 0;
    let crossed = false;
    let best = '$';
    let truncated = false;
    let state = 'value'; // value=期待值起点 / objectKey=期待键或} / objectColon=期待冒号 / after=期待逗号或收括号

    const pathString = () => {
        let out = '$';
        for (const f of frames) {
            if (f.kind === 'object') {
                if (f.key != null) out += jsonPathKey(f.key);
            } else if (f.started) {
                out += '[' + f.index + ']';
            }
        }
        return out;
    };
    const snap = () => {
        if (crossed) return;
        best = pathString();
        crossed = true;
    };
    // pos 压在引号上：消费整个字符串（转义逐段吞），返回是否闭合；pos 停在收引号之后 / 末尾
    const consumeString = () => {
        const quote = text[pos];
        let i = pos + 1;
        let closed = false;
        while (i < text.length) {
            const ch = text[i];
            if (ch === '\\') {
                i += 2;
                continue;
            }
            if (ch === quote) {
                closed = true;
                i++;
                break;
            }
            i++;
        }
        pos = Math.min(i, text.length);
        return closed;
    };

    while (pos < text.length) {
        const ch = text[pos];
        const isWs = ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
        // 数组元素起点的登记要赶在快照之前：光标压在元素首字符上时路径应含该下标。
        // 收括号/收括号位不算元素起点（审查 P2：'[]' 上光标会登记出不存在的 $[0]）
        if (state === 'value' && !isWs && ch !== ']' && ch !== '}') {
            const top = frames[frames.length - 1];
            if (top && top.kind === 'array' && !top.started) top.started = true;
        }
        if (!crossed && pos >= target) snap();
        if (isWs) {
            pos++;
            continue;
        }
        if (state === 'value') {
            if (ch === '{') {
                frames.push({kind: 'object', key: null, index: 0, started: false});
                pos++;
                state = 'objectKey';
                continue;
            }
            if (ch === '[') {
                frames.push({kind: 'array', key: null, index: 0, started: false});
                pos++;
                state = 'value';
                continue;
            }
            if (ch === '"') {
                if (!consumeString()) truncated = true; // 编到一半的字符串值：路径仍给出，标不完整
                state = 'after';
                continue;
            }
            const start = pos;
            while (pos < text.length && !',]} \t\n\r'.includes(text[pos])) pos++;
            if (pos === start) {
                truncated = true; // 值位置没有值（悬挂逗号等）
                break;
            }
            state = 'after';
            continue;
        }
        if (state === 'objectKey') {
            const top = frames[frames.length - 1];
            if (ch === '}') {
                frames.pop();
                pos++;
                state = 'after';
                continue;
            }
            if (ch !== '"') {
                truncated = true;
                break;
            }
            const keyStart = pos;
            const closed = consumeString();
            const keyEnd = pos;
            if (!closed) {
                truncated = true; // 未闭合的键：路径锁在上一级
                break;
            }
            top.key = unquote(text.slice(keyStart, keyEnd));
            // 光标压在键 token 上（含两个引号）：键名已落地，路径补上它——
            // 不看 crossed：压在开引号上时通用快照已先行触发，这里要用更深的键路径覆盖它
            if (target >= keyStart && target <= keyEnd) {
                best = pathString();
                crossed = true;
            }
            state = 'objectColon';
            continue;
        }
        if (state === 'objectColon') {
            if (ch === ':') {
                pos++;
                state = 'value';
                continue;
            }
            truncated = true;
            break;
        }
        // state === 'after'
        const top = frames[frames.length - 1];
        if (!top) break; // 根值已完结，后面的内容与本光标无关
        if (top.kind === 'object') {
            if (ch === ',') {
                pos++;
                top.key = null;
                state = 'objectKey';
                continue;
            }
            if (ch === '}') {
                frames.pop();
                pos++;
                state = 'after';
                continue;
            }
            truncated = true;
            break;
        }
        if (ch === ',') {
            pos++;
            top.index++;
            top.started = true;
            state = 'value';
            continue;
        }
        if (ch === ']') {
            frames.pop();
            pos++;
            state = 'after';
            continue;
        }
        truncated = true;
        break;
    }
    if (!crossed) {
        // 光标在文件末尾（target ≥ length）：停在已扫出的状态上
        best = pathString();
    }
    if (frames.length > 0) truncated = true; // 扫描停在未闭合结构里（含「光标早于结构错误点」）
    return {path: best, truncated};
}

/**
 * 光标位置 → JSONPath（1 基行列）。轻量扫描器，不要求全文是合法 JSON（见 scanJsonPath）。
 * @param {string} text JSON / JSONL 源码
 * @param {number} line 1 基行号
 * @param {number} column 1 基列号
 * @param {{jsonl?: boolean}} [opts] jsonl=true：按第 line 行独立解析（路径不带行号前缀，与
 *        queryJsonPath 对 JSONL 的逐行口径一致）
 * @returns {{path: string, truncated: boolean}|null} 空文本 / 行列越界返回 null（调用方菜单项置灰）
 */
export function jsonPathAt(text: string, line: number, column: number, opts: { jsonl?: boolean; } = {}): { path: string; truncated: boolean; } | null {
    const source = String(text == null ? '' : text);
    const ln = Math.max(1, Math.round(Number(line) || 1));
    const col = Math.max(1, Math.round(Number(column) || 1));
    if (opts.jsonl) {
        const lines = source.split('\n');
        if (lines[ln - 1] == null) return null;
        const lineText = lines[ln - 1].replace(/\r$/, '');
        if (!lineText.trim()) return null;
        const target = Math.min(col - 1, lineText.length);
        return scanJsonPath(lineText, target);
    }
    if (!source.trim()) return null;
    let lineStart = 0;
    let row = 1;
    while (row < ln) {
        const nl = source.indexOf('\n', lineStart);
        if (nl < 0) return null; // 行号超出文件行数
        lineStart = nl + 1;
        row++;
    }
    let lineEnd = source.indexOf('\n', lineStart);
    if (lineEnd < 0) lineEnd = source.length;
    if (lineEnd > lineStart && source[lineEnd - 1] === '\r') lineEnd--;
    if (col - 1 > lineEnd - lineStart) return null; // 列越界（行尾后一格允许：光标吸在行尾）
    const target = lineStart + (col - 1);
    return scanJsonPath(source, target);
}
