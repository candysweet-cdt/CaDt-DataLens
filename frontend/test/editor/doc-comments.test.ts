// `///` 文档注释 token 的纯函数护栏（editor/engine/editor-doc-comments.ts）。
//
// Ace 只把 `/** */` 标成 comment.doc，C# / C++ 的 `///` 退化成普通注释；这一层补上，
// 让它们和 Java / PHP 的文档注释同色（深 #5f826b / 浅 #8c8c8c）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {isSlashDocLine, retagSlashDocTokens} from '../../src/editor/engine/editor-doc-comments.ts';

test('isSlashDocLine：`///` 是文档注释，`////` 与 `//` 不是', () => {
    assert.equal(isSlashDocLine('/// <summary>doc</summary>'), true);
    assert.equal(isSlashDocLine('\t/// <param name="x"/>'), true);
    assert.equal(isSlashDocLine('///'), true);
    assert.equal(isSlashDocLine('//// 普通注释'), false);
    assert.equal(isSlashDocLine('// 普通注释'), false);
    assert.equal(isSlashDocLine(' * 块注释续行'), false);
    assert.equal(isSlashDocLine(''), false);
});

test('retagSlashDocTokens：comment 提升为 comment.doc，其它 token 不动', () => {
    const tokens = [
        {type: 'text', value: '    '},
        {type: 'comment', value: '/// <summary>doc</summary>'},
    ];
    const out = retagSlashDocTokens(tokens);
    assert.equal(out[1].type, 'comment.doc');
    assert.equal(out[0].type, 'text');
    assert.equal(tokens[1].type, 'comment', '入参不被改写');
});

test('已经是 comment.doc 的 token 保持原样（不重复套壳）', () => {
    const out = retagSlashDocTokens([{type: 'comment.doc', value: '/** doc */'}]);
    assert.equal(out[0].type, 'comment.doc');
});
