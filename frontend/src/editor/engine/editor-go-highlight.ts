// editor-go-highlight.ts：Go 语义 token 着色（对齐 GoLand / JetBrains 官方配色）。
//
// 为什么需要这一层：Ace 的 golang 模式只做**词法**——关键字 / 字符串 / 数字 / 注释分得清楚，
// 但所有标识符都落在同一个 ace_identifier 桶里。JetBrains 的 Go 配色按**语义**区分：
//
//   GO.PACKAGE           包名限定（`patch` in `patch.Service`）  橄榄绿 #a9bb75 / #526a25
//   GO.TYPE              类型引用（`Service` / `*reading.Reader`）青色   #6bb7c8 / #007083
//   GO.FUNCTION_CALL     函数 / 方法调用（`f()` / `x.M()`）      土黄   #bda77a / #7d5d26
//   DEFAULT_FUNCTION_DECL 函数声明（`func Foo`、`func (r T) Foo`）蓝    #56a8f5 / #00627a
//   结构体字段             `Name string` / `Name: v`             洋红   #c77dbb / #871094
//   文档注释               紧贴声明的 `//` 块                    墨绿   #5f826b / #8c8c8c
//   内置类型 / 内置函数      `int` / `string` / `len` / `make`      关键字色（同关键字）
//
// 三张 GoLand 截图（2026-12-06）逐像素取色验证了前三条：`patch.Service` 的 `patch`
// 落在 #afbf7e（经 ClearType 混色后的 #a9bb75）、`Service` 落在 #6fafbd（混色后的 #6bb7c8），
// 而变量名 / 类型声明名保持正文色 #bcbec4。官方色值取自 openidea（JetBrains 配色的移植实现）。
//
// 实现方式：包一层 `session.getTokens(row)`（Ace 渲染每一行都必经此路），在词法 token 上
// 叠一次「文档级符号表 + 行上下文」判定，把 token 类型改写成 go.* 系列。改写只发生在
// 需要着色的 token 上，其余原样返回；缓存挂在原始 token 数组上，按文档修订号失效。
//
// 不做真实类型推导（本应用不带索引 / 语言服务器，见 AGENTS.md「单 exe、零依赖」）：
// 跨包成员按「后面跟 ( 是调用，否则首字母大写当类型」判，同包字段名靠文档内 struct 声明表。

export type GoToken = {type: string; value: string};

/** 文档级符号表：一次扫描，按修订号缓存。 */
export type GoIndex = {
    /** import 进来的包名（含别名）。 */
    packages: Set<string>;
    /** 文档内声明的类型名。 */
    types: Set<string>;
    /** 文档内声明的结构体字段名（跨 struct 并集，用于 `x.Name` 的保守判定）。 */
    fields: Set<string>;
    /** 函数声明名所在列（含方法）。 */
    funcDecls: Map<number, number>;
    /** 结构体字段名所在列。 */
    fieldCols: Map<number, number[]>;
    /** 接口方法名所在列。 */
    methodCols: Map<number, number[]>;
    /** 文档注释行。 */
    docRows: Set<number>;
};

/** 掩码状态：块注释与反引号字符串可以跨行。 */
export type MaskState = {blockComment: boolean; rawString: boolean};

const IDENT = /^[A-Za-z_]\w*$/;
/** Ace golang 模式自带的内置函数表（support.function 里只有这些算「内置」）。 */
const BUILTIN_FUNCS = new Set(['new', 'close', 'cap', 'copy', 'panic', 'panicln', 'print', 'println', 'len', 'make', 'delete', 'real', 'recover', 'imag', 'append']);

/** 把字符串字面量与注释替换成等长空格（保留列号，便于后续按列定位）。纯函数，除 state 外无副作用。 */
export function maskGoLine(line: string, state: MaskState): string {
    const out = line.split('');
    let i = 0;
    const blank = (from: number, to: number) => {
        for (let k = from; k < to && k < out.length; k++) out[k] = ' ';
    };
    while (i < line.length) {
        if (state.blockComment) {
            const end = line.indexOf('*/', i);
            if (end < 0) {
                blank(i, line.length);
                break;
            }
            blank(i, end + 2);
            state.blockComment = false;
            i = end + 2;
            continue;
        }
        if (state.rawString) {
            const end = line.indexOf('`', i);
            if (end < 0) {
                blank(i, line.length);
                break;
            }
            blank(i, end + 1);
            state.rawString = false;
            i = end + 1;
            continue;
        }
        const ch = line[i];
        const next = line[i + 1];
        if (ch === '/' && next === '/') {
            blank(i, line.length);
            break;
        }
        if (ch === '/' && next === '*') {
            state.blockComment = true;
            continue;
        }
        if (ch === '"' || ch === '\'') {
            let j = i + 1;
            while (j < line.length) {
                if (line[j] === '\\') {
                    j += 2;
                    continue;
                }
                if (line[j] === ch) {
                    j++;
                    break;
                }
                j++;
            }
            blank(i, j);
            i = j;
            continue;
        }
        if (ch === '`') {
            state.rawString = true;
            i++;
            continue;
        }
        i++;
    }
    return out.join('');
}

/** 取 import 路径的最后一段当包名（`a/b/v2` 的包名通常是 `b`，但 vN 段要跳过）。 */
function packageNameOfPath(path: string): string {
    const segs = path.split('/').filter(Boolean);
    while (segs.length && /^v\d+$/.test(segs[segs.length - 1])) segs.pop();
    const last = segs.length ? segs[segs.length - 1] : '';
    return last.replace(/\.v\d+$/, '');
}

/** 文档级符号表。 */
export function buildGoIndex(lines: string[]): GoIndex {
    const index: GoIndex = {
        packages: new Set(),
        types: new Set(),
        fields: new Set(),
        funcDecls: new Map(),
        fieldCols: new Map(),
        methodCols: new Map(),
        docRows: new Set(),
    };
    const state: MaskState = {blockComment: false, rawString: false};
    const masked: string[] = lines.map((line) => maskGoLine(line, state));

    // ---- 包名：import 单行 / 括号块（路径是字符串，掩码里已抹掉，这里回读原文） ----
    let inImport = false;
    for (let row = 0; row < lines.length; row++) {
        const code = masked[row].trim();
        if (!inImport && /^import\s*\($/.test(code)) {
            inImport = true;
            continue;
        }
        if (inImport) {
            if (code.startsWith(')')) {
                inImport = false;
                continue;
            }
            const m = /^(?:([A-Za-z_]\w*|\.)\s+)?"([^"]+)"/.exec(lines[row].trim());
            if (m) index.packages.add(m[1] ? m[1] : packageNameOfPath(m[2]));
            continue;
        }
        const single = /^\s*import\s+(?:([A-Za-z_]\w*|\.)\s+)?"([^"]+)"/.exec(lines[row]);
        if (single) index.packages.add(single[1] ? single[1] : packageNameOfPath(single[2]));
    }

    // ---- 花括号上下文：struct / interface 体内才算「字段行」「方法行」 ----
    type Frame = {kind: 'struct' | 'interface'; depth: number};
    const stack: Frame[] = [];
    let depth = 0;
    let pending: 'struct' | 'interface' | null = null;
    for (let row = 0; row < masked.length; row++) {
        const code = masked[row];
        const top = stack.length ? stack[stack.length - 1] : null;
        if (top && depth === top.depth) {
            const cols = top.kind === 'struct' ? fieldNameCols(code) : methodNameCols(code);
            if (cols.length) {
                if (top.kind === 'struct') {
                    index.fieldCols.set(row, cols);
                    for (const col of cols) index.fields.add(wordAt(code, col));
                } else {
                    index.methodCols.set(row, cols);
                }
            }
        }
        const re = /\b(struct|interface)\b|[{}]/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(code))) {
            if (m[1]) {
                pending = m[1] as 'struct' | 'interface';
                continue;
            }
            if (m[0] === '{') {
                depth++;
                if (pending) {
                    stack.push({kind: pending, depth});
                    pending = null;
                }
                continue;
            }
            if (stack.length && stack[stack.length - 1].depth === depth) stack.pop();
            depth = Math.max(0, depth - 1);
        }
    }

    // ---- 声明名：type（含 `type (` 块）/ func（含方法） ----
    let inTypeBlock = false;
    for (let row = 0; row < masked.length; row++) {
        const code = masked[row];
        const text = code.trim();
        if (inTypeBlock) {
            if (text.startsWith(')')) {
                inTypeBlock = false;
                continue;
            }
            const m = /^([A-Za-z_]\w*)\s+(?:struct|interface|map|chan|\[|\*|func|[A-Za-z_])/.exec(text);
            if (m) index.types.add(m[1]);
            continue;
        }
        if (/^type\s*\(\s*$/.test(text)) {
            inTypeBlock = true;
            continue;
        }
        const typeDecl = /^type\s+([A-Za-z_]\w*)/.exec(code);
        if (typeDecl) {
            index.types.add(typeDecl[1]);
            continue;
        }
        const plainFunc = /^func\s+([A-Za-z_]\w*)/.exec(code);
        const methodFunc = /^func\s*\([^)]*\)\s*([A-Za-z_]\w*)/.exec(code);
        const funcName = plainFunc ? plainFunc[1] : methodFunc ? methodFunc[1] : '';
        if (funcName) index.funcDecls.set(row, code.indexOf(funcName));
    }

    // ---- 文档注释：紧贴声明的连续 `//` 块 ----
    for (let row = 0; row < lines.length; row++) {
        if (!/^\s*\/\//.test(lines[row])) continue;
        let end = row;
        while (end + 1 < lines.length && /^\s*\/\//.test(lines[end + 1])) end++;
        let next = end + 1;
        while (next < lines.length && !masked[next].trim()) next++;
        if (next < lines.length && isDeclRow(masked[next], index, next)) {
            for (let k = row; k <= end; k++) index.docRows.add(k);
        }
        row = end;
    }
    return index;
}

/** 该行是否是「值得挂文档注释」的声明行。 */
function isDeclRow(code: string, index: GoIndex, row: number): boolean {
    if (index.fieldCols.has(row) || index.methodCols.has(row)) return true;
    const text = code.trim();
    if (text.length === code.length) {
        // 顶格声明
        return /^(?:func|type|var|const|package)\b/.test(text);
    }
    return false;
}

/** 结构体体内的一行：返回字段名起始列（`Name string` / `A, B int`）；内嵌字段返回空。 */
function fieldNameCols(code: string): number[] {
    const text = code.trim();
    if (!text || text.startsWith('}') || text.startsWith('//')) return [];
    const lead = code.length - code.replace(/^\s+/, '').length;
    // 内嵌字段：`*pkg.Type`、`pkg.Type`、`Type`
    if (/^\*?\s*[A-Za-z_]\w*\s*(\.|\{|$|`|\/\/)/.test(text)) return [];
    if (/^\*/.test(text)) return [];
    const m = /^([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s+\S/.exec(text);
    if (!m) return [];
    const cols: number[] = [];
    let cursor = 0;
    for (const name of m[1].split(',')) {
        const trimmed = name.trim();
        cols.push(lead + cursor + name.indexOf(trimmed));
        cursor += name.length + 1;
    }
    return cols;
}

/** 接口体内的一行：方法名起始列（`Run(ctx) error`）；内嵌接口返回空。 */
function methodNameCols(code: string): number[] {
    const text = code.trim();
    if (!text || text.startsWith('}')) return [];
    const lead = code.length - code.replace(/^\s+/, '').length;
    return /^[A-Za-z_]\w*\s*\(/.test(text) ? [lead] : [];
}

/** 取该列上的标识符（列可能落在前导空白里，向前后对齐）。 */
function wordAt(code: string, col: number): string {
    const m = /[A-Za-z_]\w*/.exec(code.slice(col));
    return m ? m[0] : '';
}

/** 重写一行 token 的类型。纯函数：不修改入参数组，返回新数组。 */
export function retagGoTokens(tokens: GoToken[], row: number, index: GoIndex): GoToken[] {
    const out = tokens.map((token) => ({type: token.type, value: token.value}));
    if (!index) return out;
    const starts: number[] = [];
    let cursor = 0;
    for (const token of out) {
        starts.push(cursor);
        cursor += token.value.length;
    }
    const isSpace = (i: number) => !out[i].value.trim();
    const prevAt = (from: number): number => {
        for (let i = from - 1; i >= 0; i--) if (!isSpace(i)) return i;
        return -1;
    };
    const nextAt = (from: number): number => {
        for (let i = from + 1; i < out.length; i++) if (!isSpace(i)) return i;
        return -1;
    };
    const indexAtCol = (col: number): number => {
        for (let i = 0; i < out.length; i++) if (starts[i] <= col && col < starts[i] + out[i].value.length) return i;
        return -1;
    };

    // 文档注释整行改写（注释 token 全部走文档注释色）
    if (index.docRows.has(row)) {
        for (let i = 0; i < out.length; i++) {
            if (out[i].type.startsWith('comment')) out[i].type = 'go.doc';
        }
        return out;
    }

    // 声明位置：函数名 → 函数声明色；结构体字段 / 接口方法 → 各自颜色。
    // 注意 Ace 的 golang 模式把「单词后面跟 (」一律标成 support.function（连 `Run(` 这种接口
    // 方法声明也是），所以这里认的「名字 token」必须把 support.* 一起算上。
    const isNameToken = (type: string) => type === 'identifier' || type === 'support.function' || type === 'support.type';
    const funcCol = index.funcDecls.get(row);
    if (funcCol != null) {
        const at = indexAtCol(funcCol);
        if (at >= 0 && isNameToken(out[at].type)) out[at].type = 'go.fdecl';
    }
    for (const col of index.fieldCols.get(row) || []) {
        const at = indexAtCol(col);
        if (at >= 0 && isNameToken(out[at].type)) out[at].type = 'go.field';
    }
    for (const col of index.methodCols.get(row) || []) {
        const at = indexAtCol(col);
        if (at >= 0 && isNameToken(out[at].type)) out[at].type = 'go.fdecl';
    }

    for (let i = 0; i < out.length; i++) {
        const token = out[i];
        const type = token.type;
        const supportFn = type === 'support.function';
        const supportType = type === 'support.type';
        if (!supportFn && !supportType && (type !== 'identifier' || !IDENT.test(token.value))) continue;
        const prev = prevAt(i);
        const next = nextAt(i);
        const prevValue = prev >= 0 ? out[prev].value : '';
        const nextValue = next >= 0 ? out[next].value : '';
        const isCall = supportFn || nextValue.startsWith('(');
        if (prevValue === '.') {
            const before = prevAt(prev);
            const base = before >= 0 ? out[before].value : '';
            const fromPackage = !!base && index.packages.has(base);
            if (fromPackage && out[before].type === 'identifier') out[before].type = 'go.pkg';
            if (fromPackage) {
                // 包名限定：限定词是橄榄绿的 GO.PACKAGE；成员按「调用 / 大写类型 / 小写变量」分
                if (isCall) token.type = 'go.fcall';
                else if (/^[A-Z]/.test(token.value)) token.type = 'go.typ';
                continue;
            }
            // 值上的成员访问：调用 → 调用色；已知字段名 → 字段色；其余保持正文色（无索引时不猜）
            if (isCall) token.type = 'go.fcall';
            else if (index.fields.has(token.value)) token.type = 'go.field';
            continue;
        }
        if (supportType) {
            // 模式里的 support.type 只有 Go 内置类型（int/string/error…），与关键字同色
            token.type = 'go.builtin';
            continue;
        }
        if (supportFn) {
            // 模式的分词把每个「名字(」都算 support.function；只有内置函数才是内置色，其余是调用色
            token.type = BUILTIN_FUNCS.has(token.value) ? 'go.builtin' : 'go.fcall';
            continue;
        }
        if (prevValue === 'func') {
            token.type = 'go.fdecl';
            continue;
        }
        if (prevValue === 'type') continue; // 类型声明名：GoLand 实测保持正文色
        if (nextValue.startsWith(':')) {
            // 复合字面量的键（`App{Name: "x"}`）与已知结构体字段同名 → 字段色
            if (index.fields.has(token.value)) token.type = 'go.field';
            continue;
        }
        if (isCall) {
            token.type = 'go.fcall';
            continue;
        }
        if (index.types.has(token.value)) token.type = 'go.typ';
    }
    return out;
}

/** 只在 Go 模式生效；返回 null 表示当前 session 不需要这套着色。 */
function goModeOf(session: any): boolean {
    try {
        return String(session.getMode().$id || '') === 'ace/mode/golang';
    } catch (e: any) {
        return false;
    }
}

type HookState = {rev: number; index: GoIndex | null; stale: boolean; builtAt: number};

/** 符号表重建的最短间隔：连续击键时最多每 150ms 扫一次全文，期间先用旧表（错觉级延迟）。 */
const REBUILD_INTERVAL_MS = 150;

/**
 * 挂到 Ace 会话上：`getTokens` 是渲染每行的必经入口，在这里做语义改写不会闪色，
 * 也不依赖 DOM 结构（折叠 / 换行 / 局部重绘都走同一条路）。幂等。
 */
export function hookGoSemanticTokens(ace: any) {
    const session = ace && ace.session;
    if (!session || session._goSemanticHooked) return;
    if (typeof session.getTokens !== 'function' || typeof session.getLine !== 'function') return;
    session._goSemanticHooked = true;
    const state: HookState = {rev: 0, index: null, stale: true, builtAt: 0};
    session.on('change', () => {
        // 行增删会平移行→列映射，声明变化会改符号表；两种都只能靠重建。
        // 这里只标脏，真正的重建压到下次渲染且受 REBUILD_INTERVAL_MS 限流。
        state.rev++;
        state.stale = true;
    });
    const original = session.getTokens.bind(session);
    session.getTokens = function (row: number) {
        const tokens = original(row);
        if (!tokens || !tokens.length || !goModeOf(session)) return tokens;
        if (!state.index || (state.stale && Date.now() - state.builtAt > REBUILD_INTERVAL_MS)) {
            state.index = buildGoIndex(session.getDocument().getAllLines());
            state.stale = false;
            state.builtAt = Date.now();
        }
        // 缓存挂在原始 token 数组上：Ace 的 bgTokenizer 按行缓存 token 数组，
        // 同一行重绘会复用同一个数组对象，命中缓存后零分配。
        const raw = tokens._goRaw || (tokens._goRaw = tokens.slice());
        if (tokens._goRev === state.rev && tokens._goTags) return tokens._goTags;
        const tagged = retagGoTokens(raw, row, state.index as GoIndex);
        tokens._goTags = tagged;
        tokens._goRev = state.rev;
        return tagged;
    };
    retokenizeIfActive(session);
}

/** 挂上钩子后强制重新分词：Ace 的 token 数组按行缓存在 bgTokenizer.lines 里，
    已经渲染过的行不会因为「换了包装」而重算——不重排的话首屏会保留未着色的旧 token。 */
function retokenizeIfActive(session: any) {
    try {
        if (!goModeOf(session)) return;
        if (session.bgTokenizer && typeof session.bgTokenizer.start === 'function') session.bgTokenizer.start(0);
    } catch (e: any) {}
}
