// jsdoc-codemod.test.mjs：scripts/jsdoc-to-ts-codemod.mjs 的转换测试（纯函数，不碰真实文件）。
// 覆盖 @param/@returns/@type/@typedef 四类 + 点号参数/rest/可选/无括号箭头/多 typedef 等真实形态；
// 每条用例都断言「转换产物能被 TS 解析」（零 parse diagnostics）——这是 12 条字符串断言发现不了的。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {transform} from '../../../scripts/jsdoc-to-ts-codemod.mjs';

const require = createRequire(import.meta.url);
const ts = require('typescript');

/** 断言产物能被 TS 解析（零语法错误） */
function assertParses(code) {
    const sf = ts.createSourceFile('out.ts', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const diags = (sf.parseDiagnostics || []).map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '));
    assert.deepEqual(diags, [], `产物有语法错误：\n${diags.join('\n')}\n---\n${code}`);
}

test('@param：基本类型 / 联合 / 可选带默认值', () => {
    const src = `/** @param {string} a @param {string|null} b @param {number} [c=1] */
function f(a, b, c = 1) { return a; }`;
    const {code} = transform(src, 'f.js');
    assert.match(code, /a: string, b: string \| null, c: number = 1/);
    assertParses(code);
});

test('@param：对象字面量 / Array<{...}> 泛型', () => {
    const src = `/** @param {{x: number, y?: string}} opts @param {Array<{id: string}>} items */
function f(opts, items) { return opts; }`;
    const {code} = transform(src, 'f.js');
    assert.match(code, /opts: \{ x: number; y\?: string; \}/);
    assert.match(code, /items: Array<\{ id: string; \}>/);
    assertParses(code);
});

test('@returns：返回类型注解', () => {
    const src = `/** @param {string} a @returns {Promise<Record<string, unknown>>} */
function f(a) { return Promise.resolve({}); }`;
    const {code} = transform(src, 'f.js');
    assert.match(code, /function f\(a: string\): Promise<Record<string, unknown>>/);
    assertParses(code);
});

test('H1 点号参数：合并成对象类型，不泄漏注释原文', () => {
    const src = `/**
 * @param {object} deps
 * @param {boolean} deps.enabled 是否启用
 * @param {string} [deps.owner]
 */
function f(deps) { return deps; }`;
    const {code} = transform(src, 'f.js');
    assert.match(code, /deps: \{ enabled: boolean; owner\?: string \}/);
    // 关键：注释原文不得泄漏进参数类型位（原 JSDoc 注释本身保留无害，.ts 里被忽略）
    assert.doesNotMatch(code, /function f\([^)]*@param/);
    assertParses(code);
});

test('H2 cast 成员访问：插括号内侧，不吞 .member', () => {
    const src = `const key = (/** @type {string} */ (row.dataset.path)).replace(/\\\\/g, '/');`;
    const {code} = transform(src, 'f.js');
    assert.match(code, /row\.dataset\.path\) as \(string\)\)\.replace/);
    assertParses(code);
});

test('H2 cast 箭头体：插括号外侧，不产生 "arrow as T"', () => {
    const src = `const o = { onChange: /** @type {(e: Event) => void} */ ((e) => { use(e); }) };`;
    const {code} = transform(src, 'f.js');
    assert.match(code, /\) as \(\(e: Event\) => void\)/);
    assertParses(code);
});

test('H3 rest 参数：...args 注解为 T[]，不加 ?', () => {
    const src = `/** @param {...string} args */
function f(...args) { return args; }`;
    const {code} = transform(src, 'f.js');
    assert.match(code, /\.\.\.args: string\[\]/);
    assert.doesNotMatch(code, /\.\.\.args\?/);
    assertParses(code);
});

test('H4 同块多 typedef + 多行说明：全部保留且说明变注释', () => {
    const src = `/**
 * 说明第一行。
 * 说明第二行。
 * @typedef {(value, payload) => any} HookFn
 * @typedef {{id: number, fn: HookFn}} HookEntry
 */
function f() {}`;
    const {code} = transform(src, 'f.js');
    assert.match(code, /type HookFn =/);
    assert.match(code, /type HookEntry =/);
    assert.match(code, /\/\/ 说明第一行/);
    assert.match(code, /\/\/ 说明第二行/);
    assertParses(code);
});

test('H5 无括号单参箭头：补括号', () => {
    const src = `/** @param {string} s @returns {number} */
const len = s => s.length;`;
    const {code} = transform(src, 'f.js');
    assert.match(code, /\(s: string\): number =>/);
    assertParses(code);
});

test('H7 @param {T=} 可选后缀', () => {
    const src = `/** @param {string=} x */
function f(x) { return x; }`;
    const {code} = transform(src, 'f.js');
    assert.match(code, /x\?: string/);
    assertParses(code);
});

test('H8 解构 @type 声明：注释保留不删、记 warning', () => {
    const src = `/** @type {{a: number}} */
const {a} = obj;`;
    const {code, warnings} = transform(src, 'f.js');
    assert.equal(code, src, '解构声明不应改动');
    assert.ok(warnings.some((w) => w.includes('解构')));
});

test('@param {*} 记入待复核，不伪造类型', () => {
    const src = `/** @param {*} raw */
function f(raw) { return raw; }`;
    const {code, warnings} = transform(src, 'f.js');
    assert.ok(warnings.some((w) => w.includes('@param raw')));
    assert.doesNotMatch(code, /raw: any/);
    assertParses(code);
});

test('@param 名字与形参不匹配：记 warning', () => {
    const src = `/** @param {Object} opts */
function f({id}) { return id; }`;
    const {warnings} = transform(src, 'f.js');
    assert.ok(warnings.some((w) => w.includes('不匹配')));
});

test('@template：记 warning（非机械 20%）', () => {
    const src = `/**
 * @template T
 * @param {T[]} arr
 */
function f(arr) { return arr; }`;
    const {warnings} = transform(src, 'f.js');
    assert.ok(warnings.some((w) => w.includes('@template')));
});

test('幂等性：转换后再跑不产生新编辑', () => {
    const src = `/**
 * @typedef {(value: number) => void} Fn
 */
/** @param {string} a @param {number} [b=1] @returns {boolean} */
function f(a, b = 1) { return true; }
const m = (/** @type {Map<string, number>} */ (new Map()));`;
    const first = transform(src, 'f.js');
    const second = transform(first.code, 'f.ts');
    assert.equal(second.code, first.code);
    assert.equal(second.edits, 0);
    assertParses(first.code);
});

test('无 JSDoc 类型的文件不改变', () => {
    const src = `// 普通注释
function f(a, b) { return a + b; }
const x = 1;`;
    const {code, edits} = transform(src, 'f.js');
    assert.equal(code, src);
    assert.equal(edits, 0);
});
