// 同作用域同名 function 声明守卫。
//
// 背景（实测事故）：给 explorer.js 的树加「展开态快照」时新写了
// `function collectExpanded()`（无参，返回 Set），而同一个 `createExplorer` 作用域里
// 早已有 `function collectExpanded(node, out)`（按节点收集到数组，refreshTreeSilently 用）。
// JS 里**后一个声明覆盖前一个**，于是 saveRootSnapshot 调到的是两参版本：
// 传 undefined → 返回 undefined → `expanded.size` 抛
// TypeError: Cannot read properties of undefined (reading 'size')
// 表现是「切换到此工作区」点了没反应、几秒后调试台报未捕获异常。
//
// `node --check` 与 `tsc` 都发现不了（同名 function 声明是合法 JS），所以需要这条守卫。
//
// 判定口径：按**花括号作用域路径**判断，不是按缩进——
// · 同一作用域链内同名 → 后者覆盖前者，红
// · 不同函数内同名（各自局部 helper）→ 合法，不报
// 缩进不可靠：`ai-session-send.js` 里两个 `submit` 都是 8 空格缩进，但分属投递框与
// 通知框两个不同闭包，是合法写法（早期用缩进判定的版本在这里误报过）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, statSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join, relative} from 'node:path';
import ts from 'typescript';

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, '../../src');

function walkJs(dir, out = []) {
    for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walkJs(p, out);
        else if (name.endsWith('.js') || name.endsWith('.ts')) out.push(p);
    }
    return out;
}

// 用 TypeScript 解析真实实现。重载签名没有函数体，运行时不会覆盖任何实现。
export function scanFunctionDeclarations(text: string) {
    const file = ts.createSourceFile('guard.ts', text, ts.ScriptTarget.Latest, true);
    const decls: Array<{name: string; line: number; scope: string}> = [];
    const walk = (node: ts.Node) => {
        if (ts.isFunctionDeclaration(node) && node.body && node.name) {
            decls.push({name: node.name.text, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
                scope: String(node.parent.pos)});
        }
        ts.forEachChild(node, walk);
    };
    walk(file);
    return decls;
}

function duplicateDeclarations(text) {
    const seen = new Map(); // `${scope}|${name}` -> [lineNo]
    for (const d of scanFunctionDeclarations(text)) {
        const key = d.scope + '|' + d.name;
        if (!seen.has(key)) seen.set(key, []);
        seen.get(key).push(d.line);
    }
    const dups = [];
    for (const [key, lines] of seen) {
        if (lines.length > 1) dups.push(key.split('|')[1] + ' @ 行 ' + lines.join(', '));
    }
    return dups;
}

test('同作用域内不得出现同名 function 声明（后者会覆盖前者）', () => {
    const offenders = [];
    for (const file of walkJs(srcRoot)) {
        const dups = duplicateDeclarations(readFileSync(file, 'utf8'));
        if (dups.length) {
            offenders.push(relative(srcRoot, file).replace(/\\/g, '/') + ' :: ' + dups.join(' | '));
        }
    }
    assert.deepEqual(offenders, [],
        '这些文件里有同作用域同名 function 声明，后者会静默覆盖前者（实测会导致'
        + '「Cannot read properties of undefined (reading \'size\')」这类难查的运行时错误）：\n'
        + offenders.join('\n'));
});

test('守卫不误报：TypeScript 重载只有一个运行时函数体', () => {
    const sample = 'function helper(input: string): string;\nfunction helper(input: number): number;\nfunction helper(input: string | number) { return input; }';
    assert.deepEqual(duplicateDeclarations(sample), []);
    assert.equal(scanFunctionDeclarations(sample).length, 1);
});

test('守卫自身有效：同作用域同名能识别', () => {
    const sample = [
        'export function createX() {',
        '    function helper() { return 1; }',
        '    function other() { return 2; }',
        '    function helper() { return 3; }',
        '}',
    ].join('\n');
    const dups = duplicateDeclarations(sample);
    assert.equal(dups.length, 1, '应识别出一组重名');
    assert.match(dups[0], /^helper @ 行 2, 4$/);
});

test('守卫不误报：不同函数内的同名局部 helper 合法', () => {
    const sample = [
        'export function createA() {',
        '    function open() {',
        '        function submit() { return 1; }',
        '        return submit;',
        '    }',
        '    return open;',
        '}',
        'export function createB() {',
        '    function open() {',
        '        function submit() { return 2; }',
        '        return submit;',
        '    }',
        '    return open;',
        '}',
    ].join('\n');
    assert.deepEqual(duplicateDeclarations(sample), [],
        '两个不同闭包里的 submit 不构成覆盖');
});

test('守卫不误报：字符串与注释里的 function 字样不算声明', () => {
    const sample = [
        'export function createX() {',
        '    const a = "function helper() {}";',
        '    // function helper() {}',
        '    /* function helper() {} */',
        '    function helper() { return 1; }',
        '    return helper;',
        '}',
    ].join('\n');
    assert.deepEqual(duplicateDeclarations(sample), [], '字面量与注释里的不算声明');
});
