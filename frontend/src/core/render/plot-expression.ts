// plot-expression.ts：plot 围栏的声明和算式。只从受限记号构造数值运算，不解释 JavaScript。
// 参数按声明顺序映射到数值数组。解析一次，拖动和采样只调用同一批纯函数。
import {VISUAL_BUDGET} from './visual-spec.ts';

type Formula = (x: number, values: readonly number[]) => number;
type Range = readonly [number, number];
type Slider = {name: string; min: number; max: number; value: number; step?: number};
export type PlotSpec = {
    curves: {label: string; at: Formula}[];
    sliders: Slider[];
    x: Range;
    y?: Range;
};

const functions = new Map<string, (v: number) => number>([
    ['sin', Math.sin], ['cos', Math.cos], ['tan', Math.tan],
    ['asin', Math.asin], ['acos', Math.acos], ['atan', Math.atan],
    ['sqrt', Math.sqrt], ['cbrt', Math.cbrt], ['exp', Math.exp], ['abs', Math.abs],
    ['ln', Math.log], ['log', Math.log], ['log10', Math.log10], ['log2', Math.log2],
    ['floor', Math.floor], ['ceil', Math.ceil], ['round', Math.round], ['sign', Math.sign],
]);
const precedence = new Map([['+', 1], ['-', 1], ['*', 2], ['/', 2], ['^', 4]]);
const numberToken = /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/;

function tokenize(source: string, sliders: Pick<Slider, 'name'>[]) {
    const tokens: string[] = [];
    const scan = /\s+|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|[a-z]+(?:10|2)?|π|[()+*/^-]/y;
    while (scan.lastIndex < source.length) {
        const token = scan.exec(source)?.[0];
        if (!token) throw new Error('算式含不支持的字符');
        if (!token.trim()) continue;
        // 接受 ax、bx 等简写，只拆分确实存在的变量，不按子串猜测函数。
        if (/^[a-z]{2,}$/.test(token) && token !== 'pi' && !functions.has(token) &&
            [...token].every(k => k === 'x' || sliders.some(s => s.name === k))) {
            tokens.push(...token);
        } else tokens.push(token);
        if (tokens.length > 96) throw new Error('算式过长');
    }
    return tokens;
}

function combine(op: string, left: Formula, right: Formula): Formula {
    switch (op) {
        case '+': return (x, p) => left(x, p) + right(x, p);
        case '-': return (x, p) => left(x, p) - right(x, p);
        case '*': return (x, p) => left(x, p) * right(x, p);
        case '/': return (x, p) => left(x, p) / right(x, p);
        case '^': return (x, p) => left(x, p) ** right(x, p);
        default: throw new Error('不支持的运算符');
    }
}

function compile(source: string, sliders: Pick<Slider, 'name'>[], constant = false): Formula {
    const tokens = tokenize(source, sliders);
    let i = 0;
    function group(): Formula {
        if (tokens[i++] !== '(') throw new Error('函数参数须用圆括号');
        const inner = expression(1);
        if (tokens[i++] !== ')') throw new Error('缺少右括号');
        return inner;
    }
    function prefix(): Formula {
        const key = tokens[i];
        if (!key) throw new Error('算式不完整');
        if (key === '(') return group();
        i++;
        if (key === '+' || key === '-') {
            const operand = expression(3);
            return key === '-' ? (x, p) => -operand(x, p) : operand;
        }
        if (key === 'x' && !constant) return x => x;
        if (key === 'pi' || key === 'π') return () => Math.PI;
        if (key === 'e') return () => Math.E;
        if (numberToken.test(key) && Number.isFinite(Number(key))) {
            const n = Number(key);
            return () => n;
        }
        const index = sliders.findIndex(s => s.name === key);
        if (index !== -1) return (_, p) => p[index];
        const fn = functions.get(key);
        if (!fn) throw new Error('无法识别 ' + key);
        const arg = group();
        return (x, p) => fn(arg(x, p));
    }
    // 幂右结合且比一元负号优先。2pi、2x、2(x+1) 和相邻括号按乘法处理。
    function expression(min: number): Formula {
        let left = prefix();
        while (i < tokens.length) {
            const key = tokens[i];
            const implicit = /^[a-zπ(]/.test(key);
            const op = implicit ? '*' : key;
            const priority = precedence.get(op);
            if (!priority || priority < min) break;
            if (!implicit) i++;
            left = combine(op, left, expression(op === '^' ? priority : priority + 1));
        }
        return left;
    }
    const formula = expression(1);
    if (i !== tokens.length) throw new Error('意外的记号 ' + tokens[i]);
    return formula;
}

function scalar(s: string) {
    const n = compile(s, [], true)(0, []);
    if (!Number.isFinite(n) || Math.abs(n) > 1e12) throw new Error('常量须在 ±10^12 内');
    return n;
}

function bounds(a: string, b: string): Range {
    const lo = scalar(a), hi = scalar(b);
    if (hi - lo < Math.max(1e-9, Math.abs(lo) * 1e-11)) throw new Error('区间须递增且跨度不能过小');
    return [lo, hi];
}

function slider(name: string, source: string): Slider {
    const match = /^([^[\]]+)\[([^,[\]]+),([^,[\]]+)(?:,([^,[\]]+))?\]$/.exec(source);
    if (!match) throw new Error('参数格式为 a = 1 [-3, 3]，可在区间内追加步长');
    const [min, max] = bounds(match[2], match[3]);
    const value = scalar(match[1]);
    if (value < min || value > max) throw new Error('参数初值须在区间内');
    const step = match[4] === undefined ? undefined : scalar(match[4]);
    if (step !== undefined) {
        const count = (value - min) / step;
        if (step <= 0 || step > max - min || (max - min) / step > 1e6 || Math.abs(count - Math.round(count)) > 1e-7) {
            throw new Error('步长须为正、适合区间且与初值对齐');
        }
    }
    return {name, value, min, max, step};
}

function onLine<T>(line: number, parse: () => T): T {
    try { return parse(); }
    catch (err) { throw new Error('第 ' + line + ' 行 · ' + (err as Error).message); }
}

function declarations(code: string, surface: boolean) {
    const axis = surface ? 'z' : 'y';
    if (code.length > 4096) throw new Error('函数图声明过长');
    const sliders: Slider[] = [];
    const ranges: {x?: Range; y?: Range; z?: Range} = {};
    const formulas: {line: number; source: string}[] = [];
    code.split(/\r?\n/).forEach((raw, index) => {
        const row = raw.trim().toLowerCase().replaceAll('−', '-').replaceAll('×', '*').replaceAll('÷', '/');
        if (!row) return;
        const line = index + 1;
        onLine(line, () => {
            if (row.length > 256) throw new Error('单行过长');
            const assignment = /^([a-z]|f\(x\))\s*=\s*(.+)$/.exec(row);
            if (!assignment) throw new Error('请每行写一个等式，例如 y = sin(x)');
            const [, key, source] = assignment;
            if (key === 'x' || (surface && key === 'y') || (key === axis && source.startsWith('['))) {
                const interval = /^\[([^,]+),([^,]+)\]$/.exec(source);
                if (!interval || ranges[key]) throw new Error('每个坐标范围只写一次，例如 x = [-2pi, 2pi]');
                ranges[key] = bounds(interval[1], interval[2]);
            } else if (key === axis || (!surface && key === 'f(x)')) {
                if (surface && formulas.length) throw new Error('每张三维图只支持一条 z 等式');
                if (formulas.length >= VISUAL_BUDGET.plotCurves) throw new Error('函数数量超限');
                formulas.push({source, line});
            } else {
                if (key === 'e' || key === 'f(x)' || sliders.some(s => s.name === key)) throw new Error('参数名重复或保留');
                if (sliders.length >= VISUAL_BUDGET.plotSliders) throw new Error('参数数量超限');
                sliders.push(slider(key, source));
            }
        });
    });
    if (!formulas.length) throw new Error(surface ? '缺少曲面，例如 z = sin(x)*cos(y)' : '缺少函数，例如 y = sin(x)');
    return {ranges, sliders, formulas};
}

// y 作为最后一个只读数值槽参与编译，不占用滑块额度。采样时每批只创建一个参数数组。
export function parsePlot3D(code: string) {
    const {ranges, sliders, formulas: [{source, line}]} = declarations(code, true);
    const at = onLine(line, () => compile(source, [...sliders, {name: 'y'}]));
    const fallback: Range = [-5, 5];
    return {label: 'z = ' + source, sliders, at, x: ranges.x ?? fallback, y: ranges.y ?? fallback, z: ranges.z};
}

export function parsePlotFence(code: string): PlotSpec {
    const {ranges, sliders, formulas} = declarations(code, false);
    const curves = formulas.map(({source, line}) => ({
        label: 'y = ' + source, at: onLine(line, () => compile(source, sliders)),
    }));
    return {curves, sliders, x: ranges.x ?? [-5, 5], y: ranges.y};
}
