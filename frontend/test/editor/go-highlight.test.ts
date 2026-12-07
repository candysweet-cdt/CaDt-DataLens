// Go 语义着色的纯函数护栏（editor/engine/editor-go-highlight.ts）。
//
// 目标色值来自 GoLand 官方配色（见模块头注释的取色记录），本测试只管「哪个 token 该落到哪一类」。
// 为了不把 Ace 的词法再实现一遍，这里用一个极小分词器模拟 golang 模式的 token 输出
// （关键字 / 内置类型 / 内置函数 / 标识符 / 字符串 / 数字 / 注释 / 标点），与真实模式同构。
import test from 'node:test';
import assert from 'node:assert/strict';
import {buildGoIndex, maskGoLine, retagGoTokens} from '../../src/editor/engine/editor-go-highlight.ts';

const KEYWORDS = new Set([
    'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough', 'for',
    'func', 'go', 'goto', 'if', 'import', 'interface', 'map', 'package', 'range', 'return', 'select',
    'struct', 'switch', 'type', 'var',
]);
const BUILTIN_TYPES = new Set([
    'string', 'uint8', 'uint16', 'uint32', 'uint64', 'int8', 'int16', 'int32', 'int64', 'float32',
    'float64', 'complex64', 'complex128', 'byte', 'rune', 'uint', 'int', 'uintptr', 'bool', 'error',
]);
const BUILTIN_FUNCS = new Set([
    'new', 'close', 'cap', 'copy', 'panic', 'print', 'println', 'len', 'make', 'delete', 'real',
    'recover', 'imag', 'append',
]);
const LITERALS = new Set(['nil', 'true', 'false', 'iota']);
const OPERATORS = new Set(['=', ':=', '+', '-', '*', '/', '&', '!', '<', '>', '%', '|', '^', '~']);

type Tok = {type: string; value: string};

/** 模拟 ace/mode/golang 的 token 输出（够用即可：本文测试只依赖分类差异）。 */
function tokenize(line: string): Tok[] {
    const out: Tok[] = [];
    const push = (type: string, value: string) => {
        const last = out[out.length - 1];
        if (last && last.type === type) last.value += value;
        else out.push({type, value});
    };
    let i = 0;
    while (i < line.length) {
        const ch = line[i];
        const next = line[i + 1];
        if (/\s/.test(ch)) {
            push('text', ch);
            i++;
            continue;
        }
        if (ch === '/' && next === '/') {
            push('comment', line.slice(i));
            break;
        }
        if (ch === '"' || ch === '`') {
            let j = i + 1;
            while (j < line.length && line[j] !== ch) j += line[j] === '\\' ? 2 : 1;
            push('string', line.slice(i, Math.min(j + 1, line.length)));
            i = j + 1;
            continue;
        }
        if (/[0-9]/.test(ch)) {
            let j = i;
            while (j < line.length && /[0-9a-fA-FxX.]/.test(line[j])) j++;
            push('constant.numeric', line.slice(i, j));
            i = j;
            continue;
        }
        if (/[A-Za-z_]/.test(ch)) {
            let j = i;
            while (j < line.length && /[A-Za-z0-9_]/.test(line[j])) j++;
            const word = line.slice(i, j);
            // 与真实 golang 模式同构：内置函数 → support.function；其余「名字(」也一律 support.function
            const followedByParen = line[j] === '(';
            const type = KEYWORDS.has(word) ? 'keyword'
                : LITERALS.has(word) ? 'constant.language'
                : BUILTIN_TYPES.has(word) ? 'support.type'
                : BUILTIN_FUNCS.has(word) || followedByParen ? 'support.function'
                : 'identifier';
            push(type, word);
            i = j;
            continue;
        }
        if (ch === '(' || ch === '[' || ch === '{') {
            push('paren.lparen', ch);
            i++;
            continue;
        }
        if (ch === ')' || ch === ']' || ch === '}') {
            push('paren.rparen', ch);
            i++;
            continue;
        }
        if (ch === '.' || ch === ',' || ch === ';') {
            push('punctuation.operator', ch);
            i++;
            continue;
        }
        if (OPERATORS.has(ch)) {
            const two = line.slice(i, i + 2);
            if (two === ':=' || two === '==' || two === '!=' || two === '<=' || two === '>=') {
                push('keyword.operator', two);
                i += 2;
                continue;
            }
            push('keyword.operator', ch);
            i++;
            continue;
        }
        push('text', ch);
        i++;
    }
    return out;
}

const SOURCE = [
    'package patch',
    '',
    'import (',
    '\t"context"',
    '\t"fmt"',
    '\t"github.com/oraskyc/datalens/internal/storage"',
    ')',
    '',
    'type App struct {',
    '\tstorage *storage.Service',
    '\tName    string',
    '\tdone    bool',
    '\tcloseAction string',
    '}',
    '',
    'type Runner interface {',
    '\tRun(ctx context.Context) error',
    '}',
    '',
    '// NewApp 构造 App。',
    'func NewApp(path string) *App {',
    '\tapp := &App{Name: "x"}',
    '\tfmt.Println(app.Name, len(app.Name), true, nil)',
    '\treturn app',
    '}',
    '',
    'func (a *App) Close() error {',
    '\treturn nil',
    '}',
];

/** 跑完一整份文档，返回 [行号][值] → token 类型。 */
function taggedDocument(lines = SOURCE): Tok[][] {
    const index = buildGoIndex(lines);
    return lines.map((line, row) => retagGoTokens(tokenize(line), row, index));
}

/** 按内容定位样例行（行号随样例改动会漂，不写死数字）。 */
function rowOf(needle: string): number {
    const index = SOURCE.findIndex((line) => line.includes(needle));
    assert.ok(index >= 0, '样例里找不到：' + needle);
    return index;
}

/** 按出现顺序取第 n 个值为 value 的 token 的类型。 */
function typeOf(tokens: Tok[], value: string, nth = 0): string {
    let seen = 0;
    for (const token of tokens) {
        if (token.value !== value) continue;
        if (seen === nth) return token.type;
        seen++;
    }
    return '<missing>';
}

test('maskGoLine 把字符串与注释抹成等长空格，块注释 / 反引号跨行保持', () => {
    const state = {blockComment: false, rawString: false};
    const masked = maskGoLine('\tx := "a//b" // tail', state);
    assert.equal(masked.length, '\tx := "a//b" // tail'.length);
    assert.equal(masked.trim(), 'x :=');
    assert.equal(state.blockComment, false);

    const block = maskGoLine('/* hello', state);
    assert.equal(block.trim(), '');
    assert.equal(state.blockComment, true);
    const block2 = maskGoLine('still comment */ code()', state);
    assert.ok(block2.endsWith(' code()'));
    assert.equal(state.blockComment, false);

    const raw = maskGoLine('s := `a', state);
    assert.equal(state.rawString, true);
    const raw2 = maskGoLine('b` + done', state);
    assert.ok(raw2.endsWith(' + done'));
    assert.equal(state.rawString, false);
    assert.equal(raw.length, 's := `a'.length);
});

test('符号表：包名 / 类型名 / 字段名 / 文档注释行', () => {
    const index = buildGoIndex(SOURCE);
    assert.deepEqual([...index.packages].sort(), ['context', 'fmt', 'storage']);
    assert.ok(index.types.has('App'));
    assert.ok(index.types.has('Runner'));
    assert.ok(index.fields.has('storage'));
    assert.ok(index.fields.has('Name'));
    assert.ok(index.fields.has('done'));
    assert.ok(index.docRows.has(rowOf('// NewApp')), '紧贴 func NewApp 的注释行是文档注释');
    assert.ok(!index.docRows.has(rowOf('type Runner interface')), '没有紧贴声明的注释不算文档注释');
});

test('字段行 / 内嵌字段：字段名进字段色，包限定取包名色与类型色', () => {
    const rows = taggedDocument();
    // \tstorage *storage.Service —— 字段名 / 包限定 / 类型三分
    const field = rows[rowOf('*storage.Service')];
    assert.equal(typeOf(field, 'storage', 0), 'go.field');
    assert.equal(typeOf(field, 'storage', 1), 'go.pkg');
    assert.equal(typeOf(field, 'Service'), 'go.typ');
    // \tName    string
    const named = rows[rowOf('Name    string')];
    assert.equal(typeOf(named, 'Name'), 'go.field');
    assert.equal(typeOf(named, 'string'), 'go.builtin');
});

test('接口方法名按函数声明色，参数类型名走包 / 类型 / 内置三分', () => {
    const rows = taggedDocument();
    const method = rows[rowOf('Run(ctx context.Context)')];
    assert.equal(typeOf(method, 'Run'), 'go.fdecl');
    assert.equal(typeOf(method, 'ctx'), 'identifier');
    assert.equal(typeOf(method, 'context'), 'go.pkg');
    assert.equal(typeOf(method, 'Context'), 'go.typ');
    assert.equal(typeOf(method, 'error'), 'go.builtin');
});

test('文档注释整行改写；函数声明 / 调用 / 类型引用各自着色', () => {
    const rows = taggedDocument();
    const doc = rows[rowOf('// NewApp')];
    assert.equal(doc.filter((token) => token.type === 'go.doc').length, 1, '// NewApp 构造 App。整行都是文档注释');
    assert.ok(doc.every((token) => token.type === 'go.doc' || token.type === 'text'));
    const decl = rows[rowOf('func NewApp')];
    assert.equal(typeOf(decl, 'NewApp'), 'go.fdecl');
    assert.equal(typeOf(decl, 'path'), 'identifier');
    assert.equal(typeOf(decl, 'App'), 'go.typ');
    assert.equal(typeOf(rows[rowOf('&App{')], 'App'), 'go.typ');
    const call = rows[rowOf('fmt.Println')];
    assert.equal(typeOf(call, 'fmt'), 'go.pkg');
    assert.equal(typeOf(call, 'Println'), 'go.fcall');
    assert.equal(typeOf(call, 'app'), 'identifier');
    assert.equal(typeOf(call, 'Name'), 'go.field');
    assert.equal(typeOf(call, 'len'), 'go.builtin');
    assert.equal(typeOf(call, 'true'), 'constant.language');
    const literal = rows[rowOf('&App{')];
    assert.equal(typeOf(literal, 'Name'), 'go.field');
    assert.equal(typeOf(rows[rowOf('func (a *App) Close')], 'Close'), 'go.fdecl');
    assert.equal(typeOf(rows[rowOf('return nil')], 'nil'), 'constant.language');
});

test('类型声明名保持正文色（与 GoLand 实测一致），普通语句不被乱改', () => {
    const rows = taggedDocument();
    // type App struct { —— App 是声明名，struct 是关键字
    const decl = rows[rowOf('type App struct')];
    assert.equal(typeOf(decl, 'App'), 'identifier');
    assert.equal(typeOf(decl, 'struct'), 'keyword');
    const head = rows[rowOf('package patch')];
    assert.equal(typeOf(head, 'patch'), 'identifier');
    assert.equal(typeOf(head, 'package'), 'keyword');
});

test('retagGoTokens 不改写入参数组（Ace 的 token 数组按行缓存，必须可重复调用）', () => {
    const index = buildGoIndex(SOURCE);
    const raw = tokenize(SOURCE[rowOf('fmt.Println')]);
    const snapshot = JSON.stringify(raw);
    const first = retagGoTokens(raw, rowOf('fmt.Println'), index);
    const second = retagGoTokens(raw, rowOf('fmt.Println'), index);
    assert.equal(JSON.stringify(raw), snapshot);
    assert.deepEqual(first, second);
    assert.notEqual(first[0], raw[0]);
});
