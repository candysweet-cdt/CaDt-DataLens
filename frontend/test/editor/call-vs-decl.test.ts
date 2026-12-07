// 函数「声明 / 调用」二分的纯函数护栏（editor/engine/editor-call-vs-decl.ts）。
//
// 判定依据是**前一个 token**：类型/修饰词 → 声明；开括号 / 赋值 / 控制流关键字 → 调用。
// 这里用真实模式实测过的 token 形状（2026-12-07 探针）当夹具，避免把 Java 的「调用也是
// entity.name.function」、Kotlin 的「声明是 entity.name.variable」这类坑弄丢。
import test from 'node:test';
import assert from 'node:assert/strict';
import {retagCallVsDecl} from '../../src/editor/engine/editor-call-vs-decl.ts';

type Tok = {type: string; value: string};

const T = (type: string, value: string): Tok => ({type, value});
const text = (value: string): Tok => ({type: 'text', value});

/** 名字后跟 `(`（真实模式里 `(` 是独立 token）。 */
function call(name: string, type = 'identifier'): Tok[] {
    return [T(type, name), T('lparen', '(')];
}

test('Java：声明 entity.name.function 保持声明色，调用同类型 token 降为调用色', () => {
    const decl = retagCallVsDecl([T('keyword', 'void'), text(' '), ...call('run', 'entity.name.function')]);
    assert.equal(decl[2].type, 'fn.decl');

    const callFromStatement = retagCallVsDecl([T('lparen', '{'), text(' '), ...call('helper', 'entity.name.function')]);
    assert.equal(callFromStatement[2].type, 'fn.call');

    const callAfterDot = retagCallVsDecl([T('identifier', 'obj'), T('punctuation.operator', '.'), ...call('run', 'entity.name.function')]);
    assert.equal(callAfterDot[2].type, 'fn.call');

    const callAfterReturn = retagCallVsDecl([T('keyword', 'return'), text(' '), ...call('helper', 'entity.name.function')]);
    assert.equal(callAfterReturn[2].type, 'fn.call');
});

test('Java：类型名（support.function 形状的 String/Foo）与首字母大写的标识符都算类型位置', () => {
    const supportType = retagCallVsDecl([T('support.function', 'String'), text(' '), ...call('parse', 'entity.name.function')]);
    assert.equal(supportType[2].type, 'fn.decl');

    const upperIdent = retagCallVsDecl([T('identifier', 'Foo'), text(' '), ...call('bar', 'entity.name.function')]);
    assert.equal(upperIdent[2].type, 'fn.decl');
});

test('Kotlin：`fun run(` 的名字是 entity.name.variable，仍判为声明', () => {
    const tokens = retagCallVsDecl([T('keyword.other.kotlin', 'fun'), text(' '), ...call('run', 'entity.name.variable.kotlin')]);
    assert.equal(tokens[2].type, 'fn.decl');
});

test('C / C++：`int run(` 与 `int *run(` 是声明，`return helper(` 是调用', () => {
    const plain = retagCallVsDecl([T('storage.type', 'int'), text(' '), ...call('run')]);
    assert.equal(plain[2].type, 'fn.decl');

    const pointer = retagCallVsDecl([
        T('storage.type', 'int'), text(' '), T('keyword.operator', '*'), ...call('run'),
    ]);
    assert.equal(pointer[3].type, 'fn.decl');

    const callExpr = retagCallVsDecl([T('keyword.control', 'return'), text(' '), ...call('helper')]);
    assert.equal(callExpr[2].type, 'fn.call');
});

test('C#：`void Run(` 是声明；语句首 `Helper(` 是调用', () => {
    const decl = retagCallVsDecl([T('keyword', 'void'), text(' '), ...call('Run')]);
    assert.equal(decl[2].type, 'fn.decl');
    const callTok = retagCallVsDecl([T('paren.rparen', '}'), text(' '), ...call('Helper')]);
    assert.equal(callTok[2].type, 'fn.call');
});

test('行首名字：行尾是 `{` 判声明（JS 方法简写），否则判调用（语句首调用）', () => {
    const method = retagCallVsDecl([...call('run')], '  run(x) {');
    assert.equal(method[0].type, 'fn.decl');
    const statement = retagCallVsDecl([...call('helper')], '  helper(x);');
    assert.equal(statement[0].type, 'fn.call');
});

test('上下文不明时保持原样（宁可不上色，也不误判）', () => {
    const tokens = retagCallVsDecl([T('identifier', 'obj'), text(' '), ...call('run', 'entity.name.function')], 'obj run(x)');
    assert.equal(tokens[2].type, 'entity.name.function');
});

test('没有 `(` 跟随的名字不参与判定；入参数组不被改写', () => {
    const raw: Tok[] = [T('keyword', 'void'), text(' '), T('entity.name.function', 'run'), text(' ')];
    const snapshot = JSON.stringify(raw);
    const out = retagCallVsDecl(raw);
    assert.equal(JSON.stringify(raw), snapshot);
    assert.equal(out[2].type, 'entity.name.function');
    assert.notEqual(out[0], raw[0]);
});
