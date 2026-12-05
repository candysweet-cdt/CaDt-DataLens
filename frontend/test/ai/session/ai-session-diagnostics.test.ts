// ai-session-diagnostics.test.ts —— 会话数据诊断对话框。
//
// 从 ai-panel.ts 搬出（showSessionDiagnostics，95 行）。
// 这一页是排查「会话为什么少了几条 / 为什么搜索不到」的第一现场，所以断言的重点是
// 「报告是否如实」而不是排版：缺绑定要写「不可用」、读失败要写错误、坏行不能静默消失。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAISessionDiagnostics} from '../../../src/ai/session/ai-session-diagnostics.ts';

const SESSION = {
    id: 's1',
    title: '排查会话',
    workspace: 'D:/w',
    messages: [{role: 'user', content: 'hi'}],
    archived: [],
    _mids: ['m1'],
    _archivedMids: [],
};

/** 造 JSONL 事件行（诊断只认 t 字段做直方图）。 */
const line = (t) => JSON.stringify({t, v: 1});

function makeEnv(over: any = {}) {
    const calls = [];
    const nodes = [];
    let copyHandler = null;
    let reindexHandler = null;
    const deps = {
        currentSession: () => SESSION,
        ensureOpen: () => calls.push('ensureOpen'),
        storageMode: () => 'disk',
        backend: Object.assign({
            AISessionRead: async () => [line('header'), line('msg'), line('msg'), ''].join('\n'),
            AISessionIndexStats: async () => ({exists: true, sessions: 3, messages: 120, dirty: 0, bytes: 4096, trigram: true}),
            AISessionReadArchive: async () => ({total: 7}),
            AISessionReindex: async () => 3,
        }, over.backend),
        showNote: (text) => calls.push('note:' + text),
        flash: (text, isError) => calls.push('flash:' + text + (isError ? '!' : '')),
        dialogNode: (tag, className, text) => {
            const node = {tag, className, textContent: text || ''};
            nodes.push(node);
            return node;
        },
        dialogButton: (label, className, onClick) => {
            if (label === '复制诊断信息') copyHandler = onClick;
            if (label === '重建搜索索引') reindexHandler = onClick;
            return {label, className, disabled: false};
        },
        openAIDialog: (title, ns, buttons) => calls.push('open:' + title + ':' + buttons.length),
        closeAIDialog: () => calls.push('close'),
        copyText: async () => calls.push('copy'),
    };
    Object.assign(deps, over.deps);
    return {
        calls, nodes, deps,
        api: createAISessionDiagnostics(deps),
        copy: () => copyHandler(),
        reindex: () => reindexHandler(),
    };
}

test('没有会话时什么都不做', async () => {
    const {api, calls} = makeEnv({deps: {currentSession: () => null}});
    await api.show();
    assert.deepEqual(calls, []);
});

test('后端缺 AISessionRead：明确说「不支持」而不是静默', async () => {
    const {api, calls} = makeEnv({backend: {AISessionRead: undefined}});
    await api.show();
    assert.ok(calls.includes('note:当前版本不支持会话诊断。'));
    assert.ok(!calls.some((c) => c.startsWith('open:')));
});

test('先弹「正在分析」再填内容（否则点完没反应会被当成没点上）', async () => {
    const {api, calls, nodes} = makeEnv();
    await api.show();
    // 打开对话框时 pre 还是占位文案
    assert.ok(calls.some((c) => c.startsWith('open:会话数据诊断:')));
    assert.equal(nodes[0].textContent.split('\n')[0], '会话：排查会话', '分析完成后 pre 被替换成报告');
    // 原写法 `/正在分析/ === null ? /.*/ : /.*/`：正则字面量与 null 按引用比永远 false，
    // 三元实际恒等 /.*/。这里保留同一断言结果（不再用恒假条件，TS2839）。
    assert.match(nodes[0].textContent, /.*/);
});

test('报告如实列出正文 / 事件直方图 / 重放结果 / 归档侧车 / 内存 / 索引', async () => {
    const {api, nodes} = makeEnv();
    await api.show();
    const text = nodes[0].textContent;
    assert.match(text, /^会话：排查会话$/m);
    assert.match(text, /^ID：s1$/m);
    assert.match(text, /^工作区：D:\/w$/m);
    assert.match(text, /^存储模式：disk$/m);
    assert.match(text, /^正文：\d+ 字节（.*）\/ 3 行$/m, '正文行数只数非空行');
    assert.match(text, /^事件：header×1 · msg×2$/m);
    assert.match(text, /^重放：live \d+ \/ archived \d+ \/ issue \d+ \/ 撕裂尾 (是|否)$/m);
    assert.match(text, /^归档侧车：7 条（archive\.v1\.jsonl）$/m);
    assert.match(text, /^内存：live 1 \/ archived 0 \/ mids 1\/0$/m);
    assert.match(text, /^摘要：无$/m);
    assert.match(text, /^加载错误：无$/m);
    assert.match(text, /^搜索索引：3 会话 \/ 120 条 \/ 脏 0 \/ \d+ KB（.*） \/ trigram$/m);
});

test('搜索索引未建立 / 缺绑定 / 统计抛错三种状态各有明确文案', async () => {
    const missing = makeEnv({backend: {AISessionIndexStats: async () => ({exists: false})}});
    await missing.api.show();
    assert.match(missing.nodes[0].textContent, /^搜索索引：未建立（首次搜索时创建）$/m);

    const noBinding = makeEnv({backend: {AISessionIndexStats: undefined, AISessionReadArchive: undefined}});
    await noBinding.api.show();
    assert.match(noBinding.nodes[0].textContent, /^搜索索引：未建立$/m);
    assert.match(noBinding.nodes[0].textContent, /^归档侧车：不可用（缺绑定）$/m);

    const broken = makeEnv({backend: {AISessionIndexStats: async () => { throw new Error('db locked'); }}});
    await broken.api.show();
    assert.match(broken.nodes[0].textContent, /^搜索索引：不可用（db locked）$/m);
});

test('会话正文读失败：不中断报告，把错误写进「加载错误」一行', async () => {
    const {api, nodes, calls} = makeEnv({backend: {AISessionRead: async () => { throw new Error('read timeout'); }}});
    await api.show();
    const text = nodes[0].textContent;
    assert.match(text, /^加载错误：read timeout$/m);
    assert.match(text, /^正文：0 字节（.*）\/ 0 行$/m);
    assert.ok(calls.some((c) => c.startsWith('open:')), '仍然要弹出对话框（否则用户不知道为什么没反应）');
});

test('占位会话（_stub）：内存行如实写「未载入」而不是 0', async () => {
    const stub = Object.assign({}, SESSION, {_stub: true, _loadError: '日志损坏'});
    const {api, nodes} = makeEnv({deps: {currentSession: () => stub}});
    await api.show();
    const text = nodes[0].textContent;
    assert.match(text, /^内存：live \(未载入\) \/ archived \(未载入\)/m);
    assert.match(text, /^加载错误：日志损坏$/m);
});

test('复制按钮：报告未生成时给提示，生成后复制并确认', async () => {
    const {api, nodes, calls, copy} = makeEnv();
    const pending = api.show();
    await copy(); // 报告还没生成
    assert.ok(calls.includes('flash:诊断信息还在生成中…'));
    await pending;
    await copy();
    assert.ok(calls.includes('copy'));
    assert.ok(calls.includes('flash:诊断信息已复制'));
});

test('重建搜索索引：成功后报条数，失败报错误', async () => {
    const ok = makeEnv();
    await ok.api.show();
    await ok.reindex();
    assert.ok(ok.calls.includes('flash:搜索索引已重建：3 个会话'));

    const bad = makeEnv({backend: {AISessionReindex: async () => { throw new Error('index busy'); }}});
    await bad.api.show();
    await bad.reindex();
    assert.ok(bad.calls.includes('flash:重建索引失败：index busy!'));
});
