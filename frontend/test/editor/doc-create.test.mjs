// doc-create.test.mjs：新建未命名文档（editor/tools/doc-create.ts）的契约。
// 从 main.ts 下沉；序号随工厂走，文档列表经活引用读取（替换列表后新文档进当前列表）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createDocCreate, untitledDocName} from '../../src/editor/tools/doc-create.ts';

function makeEnv(docs = []) {
    const calls = [];
    const docsRef = {list: docs};
    const created = [];
    const mod = createDocCreate({
        docs: () => docsRef.list,
        createDoc: (spec) => { const doc = {...spec, format: {id: 'json'}}; created.push(doc); return doc; },
        activityLog: {log: (...args) => calls.push(['log', ...args])},
        activateDoc: (doc) => calls.push(['activate', doc]),
    });
    return {mod, calls, created, docsRef};
}

test('未命名文档显示名：首个不带序号，之后「主干 序号.扩展名」', () => {
    assert.equal(untitledDocName('未命名.json', 1), '未命名.json');
    assert.equal(untitledDocName('未命名.json', 2), '未命名 2.json');
    assert.equal(untitledDocName('notes.md', 12), 'notes 12.md');
    assert.equal(untitledDocName('README', 3), 'README 3', '没有扩展名就只加序号');
    assert.equal(untitledDocName('.env', 2), '.env 2', '开头的点不算扩展名分隔符');
});

test('newDocument：建一个路径为空、未保存的 JSON 文档，推进文档列表并切过去', () => {
    const {mod, calls, created} = makeEnv();
    mod.newDocument();
    assert.equal(created.length, 1);
    const doc = created[0];
    assert.equal(doc.path, null, '未命名文档没有落盘路径');
    assert.equal(doc.name, '未命名.json');
    assert.equal(doc.content, '{}');
    assert.equal(doc.size, 2, '字节数按 UTF-8 编码后的长度算');
    assert.equal(doc.eol, 'lf');
    assert.equal(doc.hasBom, false);
    assert.equal(doc.large, false);
    assert.equal(doc.enc, 'utf-8');
    assert.equal(doc.untitled, true);
    assert.equal(doc.dirty, true, '未命名文档一建出来就是未保存状态');
    assert.equal(calls[0][0], 'log');
    assert.deepEqual(calls[0].slice(1), ['tab.open', '未命名.json', {format: 'json'}]);
    assert.equal(calls[1][0], 'activate');
    assert.equal(calls[1][1], doc);
});

test('序号跨调用累加；文档列表每次现取，列表被替换后新文档进当前列表', () => {
    const first = [];
    const {mod, docsRef} = makeEnv(first);
    mod.newDocument();
    mod.newDocumentWith('笔记.md', null);
    assert.equal(first.length, 2);
    assert.equal(first[1].name, '笔记 2.md', '序号是全局的：第二个未命名文档带序号，哪怕扩展名不同');
    assert.equal(first[1].content, '', '内容传 null 时按空文本处理');
    const second = [];
    docsRef.list = second; // 会话恢复等路径会整体替换文档列表
    mod.newDocumentWith('x.json', '{"a":1}');
    assert.equal(second.length, 1, '新文档要进替换后的列表，而不是工厂创建时拍到的那份');
    assert.equal(first.length, 2);
    assert.equal(second[0].name, 'x 3.json');
    assert.equal(second[0].content, '{"a":1}');
});
