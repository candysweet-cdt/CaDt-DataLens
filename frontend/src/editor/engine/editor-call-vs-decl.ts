// editor-call-vs-decl.ts：函数名「声明 / 调用」二分（对齐 JetBrains Language Defaults）。
//
// JetBrains 把函数名分成两档：**声明**用 DEFAULT_FUNCTION_DECLARATION（深 #56a8f5 / 浅 #00627a），
// **调用**用 DEFAULT_FUNCTION_CALL（深 #bcbec4 / 浅 #080808，即正文色）。Ace 各模式的词法
// 对这两件事的处理是分裂的，实测（2026-12-07 探针）：
//
//   Java      声明 entity.name.function，调用**也是** entity.name.function  → 调用会发蓝，错
//   Kotlin    `fun run(` 的名字是 entity.name.variable.kotlin                    → 声明不上色，错
//   C / C++   `int run(` 的名字是 identifier                                    → 声明不上色，错
//   C#        方法名 identifier                                                → 声明不上色，错
//   Rust      `fn run(` 是 entity.name.function.source.rust                     → 已正确
//   PHP       调用 support.function、声明 entity.name.function                  → 已正确
//   JS / TS   声明 entity.name.function、调用 identifier                         → 已正确
//
// 这一层只做一件保守的事：对「名字后面紧跟 (」的 token，看**前一个 token** 来决定它是不是声明：
//   · 前面是类型/修饰词（void / int / String / fun / fn / func / public …）→ 声明
//   · 前面是开括号、逗号、赋值、`.`、`return` / `if` / `new` 一类 → 调用
//   · 其余（行首、未知上下文）不动
// 只在没有更好信号的模式下启用（Go 走自己的语义层，Python 有自己的 PyCharm 规则）。

export type FnToken = {type: string; value: string};

/** 这些模式启用「声明 / 调用」判定；其余语言各自的词法已经分得清，或另有专门规则。 */
const MODES = new Set([
    'ace/mode/java', 'ace/mode/kotlin', 'ace/mode/c_cpp', 'ace/mode/csharp', 'ace/mode/rust',
    'ace/mode/swift', 'ace/mode/php', 'ace/mode/typescript', 'ace/mode/javascript',
]);

/** 出现在函数名前面就是「声明」的类型 / 修饰词（各语言并集，够用即可）。 */
const TYPE_WORDS = new Set([
    'void', 'int', 'long', 'short', 'byte', 'char', 'boolean', 'float', 'double', 'var', 'auto',
    'unsigned', 'signed', 'bool', 'string', 'String', 'fun', 'fn', 'func', 'function', 'def',
    'sub', 'proc', 'static', 'public', 'private', 'protected', 'internal', 'override', 'final',
    'abstract', 'virtual', 'inline', 'extern', 'async', 'suspend', 'sealed', 'data', 'operator',
    'const', 'let', 'mut', 'pub', 'export',
]);

/** 出现在函数名前面就是「调用」的 token（开括号 / 运算符 / 控制流关键字）。 */
const CALL_WORDS = new Set([
    '(', '[', '{', ',', ';', '=', '+', '-', '*', '/', '%', '&', '|', '!', '~', '<', '>', '?', ':',
    '.', ':', '::', ')', ']', '=>', '->', '&&', '||', '==', '!=', '+=', '-=', '<<', '>>',
    'return', 'if', 'while', 'for', 'switch', 'case', 'throw', 'new', 'await', 'yield', 'else',
    'do', 'catch', 'assert', 'typeof', 'instanceof', 'in', 'of', 'and', 'or', 'not', 'print',
    'elif', 'unless', 'when', 'println',
]);

/** 「这是不是个类型位置的 token」——具体类型名的 token 类别在不同模式下不一样。 */
function looksLikeType(type: string, value: string) {
    if (type.startsWith('support.')) return true;
    if (type === 'storage.type' || type === 'storage.modifier') return true;
    if (type.startsWith('keyword') && TYPE_WORDS.has(value)) return true;
    if (type.startsWith('entity.name.type') || type.startsWith('entity.name.class')) return true;
    if (type === 'identifier' && /^[A-Z]/.test(value)) return true;
    return false;
}


/** 从 `(` 起配对到 `)`，再看下一个有内容的 token 是不是 `{`（方法体 / 构造函数体）。 */
function bodyFollows(tokens: FnToken[], openIndex: number): boolean {
    let depth = 0;
    for (let i = openIndex; i < tokens.length; i++) {
        const value = tokens[i].value;
        for (const ch of value) {
            if (ch === '(') depth++;
            else if (ch === ')') depth--;
        }
        if (depth === 0 && i > openIndex) {
            for (let j = i + 1; j < tokens.length; j++) {
                const next = tokens[j].value.trim();
                if (!next) continue;
                return next.startsWith('{');
            }
            return false;
        }
    }
    return false;
}

/** 该 token 是否是「函数名候选」：紧跟 `(` 的标识符类 token。 */
function isNameCandidate(type: string) {
    return type === 'identifier'
        || type === 'entity.name.function'
        || type.startsWith('entity.name.function')
        || type.startsWith('entity.name.variable')
        || type === 'support.function';
}

/**
 * 重写一行 token 的类型：声明 → fn.decl，调用 → fn.call。纯函数，不改写入参。
 * `line` 用来判「行首方法简写」——`run(x) {` 这种没有返回类型的写法（JS / TS 类体、
 * 对象字面量），只有拿到整行文本才分得清声明与语句首调用。
 */
export function retagCallVsDecl(tokens: FnToken[], line = ''): FnToken[] {
    const out = tokens.map((token) => ({type: token.type, value: token.value}));
    const meaningful = (i: number) => !!out[i] && !!out[i].value.trim();
    for (let i = 0; i < out.length; i++) {
        if (!isNameCandidate(out[i].type) || !out[i].value.trim()) continue;
        let next = i + 1;
        while (next < out.length && !meaningful(next)) next++;
        if (next >= out.length || !out[next].value.startsWith('(')) continue;
        let prev = i - 1;
        while (prev >= 0 && !meaningful(prev)) prev--;
        if (prev < 0) {
            // 行首名字：参数表后面接 `{` 的是方法简写（声明），否则按调用处理（`helper(x);`）
            out[i].type = bodyFollows(out, next) || /\{\s*$/.test(line) ? 'fn.decl' : 'fn.call';
            continue;
        }
        const prevToken = out[prev];
        const prevType = prevToken.type;
        const prevValue = prevToken.value;
        if (looksLikeType(prevType, prevValue)) {
            out[i].type = 'fn.decl';
            continue;
        }
        // `*name(` / `&name(` 这类：再看一层，`int *run(` 仍是声明
        if ((prevValue === '*' || prevValue === '&') && prev - 1 >= 0) {
            let before = prev - 1;
            while (before >= 0 && !meaningful(before)) before--;
            if (before >= 0 && looksLikeType(out[before].type, out[before].value)) {
                out[i].type = 'fn.decl';
                continue;
            }
        }
        if (CALL_WORDS.has(prevValue) || prevType === 'punctuation.operator' || prevType.startsWith('paren.')) {
            out[i].type = 'fn.call';
            continue;
        }
        // 未知上下文：保持原样（宁可不上色，也不误判成调用）
    }
    return out;
}

/** 挂到 Ace 会话：与 Go 的语义层同一个入口（session.getTokens），只对白名单模式生效。幂等。 */
export function hookCallVsDeclTokens(ace: any) {
    const session = ace && ace.session;
    if (!session || session._callDeclHooked) return;
    if (typeof session.getTokens !== 'function') return;
    session._callDeclHooked = true;
    const original = session.getTokens.bind(session);
    session.getTokens = function (row: number) {
        const tokens = original(row);
        if (!tokens || !tokens.length) return tokens;
        let mode = '';
        try {
            mode = String(session.getMode().$id || '');
        } catch (e: any) {
            return tokens;
        }
        if (!MODES.has(mode)) return tokens;
        const raw = tokens._fnRaw || (tokens._fnRaw = tokens.slice());
        if (tokens._fnTags) return tokens._fnTags;
        let line = '';
        try {
            line = String(session.getLine(row) || '');
        } catch (e: any) {
            // 忽略原因：取不到行文本只影响「行首方法简写」这一条启发式，其余判定照旧
        }
        const tagged = retagCallVsDecl(raw, line);
        tokens._fnTags = tagged;
        return tagged;
    };
    // 同 Go 侧：挂上包装后强制重排一次，否则已渲染的行还留着旧 token（见 editor-go-highlight.ts）
    try {
        const mode = String(session.getMode().$id || '');
        if (MODES.has(mode) && session.bgTokenizer && typeof session.bgTokenizer.start === 'function') {
            session.bgTokenizer.start(0);
        }
    } catch (e: any) {
        // 忽略原因：重排失败只会让首屏沿用未着色的旧 token，下一次编辑/滚动自愈
    }
}
