// ai-session-export.test.ts —— 手动导出会话（Markdown）的行为测试。
//
// 从 ai-panel.ts:11222-11343 整体迁出（118 行，此前零测试）。
// 这一批兼作「搬走后真实接线成本」的标尺，所以覆盖的是用户真正会踩的路径：
// ① 取消保存对话框 → 一次侧车读回都不许发生（几十万行分页读回排在取消之后是事故级慢）；
// ② 懒加载会话先补水，补水失败不许导出空文档；
// ③ 侧车读回失败退化为内存归档（导出不许整体失败），omitted 写进文档；
// ④ 分页读回按 500 条/页、末页不足即停，总数与实际重放条数的差记为 omitted；
// ⑤ 文档口径：silent 注入块与轮末提醒前缀不进导出、归档行缺 role 跳过。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAISessionExport} from '../../../src/ai/session/ai-session-export.ts';

/** 模块用 `.then` 串而不是 async，等一轮宏任务让整条链跑完。 */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function makeSession(extra = {}) {
    return Object.assign({
        id: 's1',
        title: '会话标题',
        messages: [],
        archived: [],
        changes: [],
    }, extra);
}

function makeEnv(options: any = {}) {
    const calls = [];
    const flashes = [];
    const has = (key) => Object.prototype.hasOwnProperty.call(options, key);
    const env: any = {
        calls,
        flashes,
        session: options.session || null,
        mod: null,
    };
    const dialogsEnabled = options.dialogsEnabled !== false;
    env.deps = {
        backend: {
            SaveFileDialog: dialogsEnabled ? async (name) => {
                calls.push({op: 'dialog', name});
                return has('savePath') ? options.savePath : 'D:/out/会话.md';
            } : undefined,
            SaveFile: dialogsEnabled ? async (path, content, eol, bom, encoding) => {
                calls.push({op: 'save', path, content, eol, bom, encoding});
                if (options.saveFails) throw new Error('磁盘已满');
            } : undefined,
            AISessionReadArchive: options.archive ? async (id, offset, limit) => {
                calls.push({op: 'archive', id, offset, limit});
                return options.archive(offset, limit);
            } : undefined,
        },
        currentSession: () => env.session,
        ensureSessionLoaded: async (session) => {
            calls.push({op: 'load', id: session && session.id});
            const ok = options.loadOk !== false;
            // 真实宿主的补水成功会把 `_stub` 清掉（ai-panel 的 ensureSessionLoaded）；
            // 假实现不模拟这一点就会让 exportSession 的补水分支无限递归（本文件第一版就踩了，
            // 表现为整个测试进程挂住而不是断言失败）。
            if (ok && session) session._stub = false;
            return ok;
        },
        flash: (message, error) => flashes.push({message, error: !!error}),
        // 与自动日志共用同一份 host 实现的口子：这里用标记行证明它被调过。
        appendAskMarkdown: (lines, ask) => {
            calls.push({op: 'ask', ask});
            lines.push('ASKMARK');
        },
    };
    env.mod = createAISessionExport(env.deps);
    return env;
}

test('没有目标会话也没有当前会话时静默返回', async () => {
    const env = makeEnv();
    env.mod.exportSession();
    await tick();
    assert.deepEqual(env.calls, []);
    assert.deepEqual(env.flashes, []);
});

test('后端没有保存能力时提示不支持，不弹对话框', async () => {
    const env = makeEnv({session: makeSession(), dialogsEnabled: false});
    env.mod.exportSession();
    await tick();
    assert.deepEqual(env.flashes, [{message: '当前版本不支持导出会话', error: true}]);
    assert.deepEqual(env.calls, []);
});

test('取消保存对话框后不读侧车归档', async () => {
    const env = makeEnv({session: makeSession(), savePath: '', archive: () => ({total: 4000, events: []})});
    env.mod.exportSession();
    await tick();
    assert.deepEqual(env.calls.map((c) => c.op), ['dialog']);
    assert.deepEqual(env.flashes, [{message: '已取消导出', error: false}]);
});

test('懒加载会话先补水，补水成功后继续导出', async () => {
    const session = makeSession({_stub: true});
    const env = makeEnv({session});
    env.mod.exportSession();
    await tick();
    assert.deepEqual(env.calls.map((c) => c.op), ['load', 'dialog', 'save']);
    assert.equal(env.calls[2].path, 'D:/out/会话.md');
    assert.equal(env.flashes[0].message, '已导出会话：D:/out/会话.md');
});

test('补水失败时报正文读取失败，且不弹对话框', async () => {
    const session = makeSession({_stub: true, _loadError: '日志损坏'});
    const env = makeEnv({session, loadOk: false});
    env.mod.exportSession();
    await tick();
    assert.deepEqual(env.calls.map((c) => c.op), ['load']);
    assert.deepEqual(env.flashes, [{message: '会话正文读取失败，无法导出：日志损坏', error: true}]);
});

test('导出写入路径、换行与编码沿用原契约', async () => {
    const session = makeSession({
        messages: [{role: 'user', content: '你好'}],
    });
    const env = makeEnv({session});
    env.mod.exportSession({id: 'explicit', title: '显式目标', messages: []});
    await tick();
    const save = env.calls.find((c) => c.op === 'save');
    assert.ok(save, '应该写入文件');
    assert.equal(save.eol, 'lf');
    assert.equal(save.bom, false);
    assert.equal(save.encoding, 'utf-8');
    assert.ok(save.content.startsWith('# 显式目标'), save.content.slice(0, 40));
    assert.equal(env.calls[0].op, 'dialog');
    assert.equal(env.calls[0].name, '显式目标.md');
});

test('侧车归档按 500 条/页读回，总数与实际重放的差记为 omitted', async () => {
    const session = makeSession();
    const env = makeEnv({
        session,
        archive: (offset, limit) => ({
            total: 1200,
            events: limit === 0 ? [] : new Array(Math.min(limit, 1200 - offset)).fill('{}'),
        }),
    });
    const merged = await env.mod.loadAllArchivedForExport(session);
    assert.deepEqual(
        env.calls.map((c) => [c.offset, c.limit]),
        [[0, 0], [0, 500], [500, 500], [1000, 200]],
    );
    assert.deepEqual(merged, {archived: [], omitted: 1200});
});

test('末页不足一页即停止翻页', async () => {
    const session = makeSession();
    const env = makeEnv({
        session,
        archive: (offset, limit) => ({
            total: 300,
            events: limit === 0 ? [] : new Array(Math.min(limit, 300 - offset)).fill('{}'),
        }),
    });
    const merged = await env.mod.loadAllArchivedForExport(session);
    assert.deepEqual(env.calls.map((c) => [c.offset, c.limit]), [[0, 0], [0, 300]]);
    assert.equal(merged.omitted, 300);
});

test('侧车读回失败退化为内存归档，导出仍然完成', async () => {
    const session = makeSession({archived: [{role: 'user', content: '内存归档'}]});
    const env = makeEnv({
        session,
        archive: () => {
            throw new Error('sidecar 损坏');
        },
    });
    env.mod.exportSession();
    await tick();
    const save = env.calls.find((c) => c.op === 'save');
    assert.ok(save, '侧车失败不许让整次导出失败');
    assert.ok(save.content.includes('内存归档'));
    assert.ok(!save.content.includes('条归档行读取失败'));
});

test('没有侧车读接口时只用内存归档', async () => {
    const session = makeSession({archived: [{role: 'ai', content: '旧回答'}]});
    const env = makeEnv({session});
    const merged = await env.mod.loadAllArchivedForExport(session);
    assert.deepEqual(merged, {archived: session.archived, omitted: 0});
});

test('文档口径：注入块与缺 role 的归档行不进导出', () => {
    const env = makeEnv();
    const session = makeSession({
        title: 'T',
        summary: {text: '这是摘要'},
        messages: [
            {role: 'user', content: '注入内容', silent: true},
            {role: 'user', content: '真实提问', images: [{data: 'AAAA', mime: 'image/png'}],
                videos: [{logFile: 'v.mp4'}]},
            {role: 'tool', name: 'run', arguments: '{"a":1}', content: '输出', ask: {questions: []}},
            {role: 'assistant', model: 'm1', content: '回答', reasoning: '想\n再想',
                status: 'error', error: 'boom'},
        ],
        changes: [{path: 'a.js', added: 3, removed: 1, time: 0}],
    });
    const markdown = env.mod.buildSessionMarkdown(session, [{role: 'user', content: '旧消息'}, {content: '无角色'}], 3);
    assert.ok(!markdown.includes('注入内容'), 'silent 消息不进导出');
    assert.ok(markdown.includes('## 会话摘要'));
    assert.ok(markdown.includes('![图片](<data:image/png;base64,AAAA>)'));
    assert.ok(markdown.includes('（视频已归档：`v.mp4`）'));
    assert.ok(markdown.includes('## 工具调用：run'));
    assert.ok(markdown.includes('参数：`{"a":1}`'));
    assert.ok(markdown.includes('ASKMARK'), 'ask 渲染走注入的共用实现');
    assert.ok(markdown.includes('## AI（m1）'));
    assert.ok(markdown.includes('> 思考过程：'));
    assert.ok(markdown.includes('> 再想'));
    assert.ok(markdown.includes('> 错误：boom'));
    assert.ok(markdown.includes('- `a.js` +3 −1'));
    assert.ok(markdown.includes('## 已归档消息（压缩前，不发送）'));
    assert.ok(markdown.includes('### 用户'));
    assert.ok(markdown.includes('旧消息'));
    assert.ok(!markdown.includes('无角色'), '缺 role 的归档行必须跳过');
    assert.ok(markdown.includes('> 另有 3 条归档行读取失败'));
});

test('保存失败时提示错误，不吞异常', async () => {
    const env = makeEnv({session: makeSession(), saveFails: true});
    env.mod.exportSession();
    await tick();
    assert.equal(env.flashes.length, 1);
    assert.equal(env.flashes[0].error, true);
    assert.ok(env.flashes[0].message.startsWith('导出会话失败：'));
});

test('导出遇到字节上限提前结束的页时，按下一条事件游标继续，不丢全文', async () => {
    const session = makeSession();
    const full = Array.from({length: 3}, (_, i) => JSON.stringify({
        v: 1, t: 'msg', mid: 'event-' + i, a: 1, m: {role: 'user', content: '完整正文 ' + i, ts: i + 1},
    }));
    const {mod, calls} = makeEnv({
        session,
        archive: (offset, limit) => ({
            total: full.length, generation: 'archive-epoch',
            events: limit ? full.slice(offset, offset + 1) : [],
            nextOffset: limit ? offset + 1 : offset, complete: limit > 0 && offset === 2,
        }),
    });
    const result = await mod.loadAllArchivedForExport(session);
    assert.deepEqual(result.archived.map(item => item.content), ['完整正文 0', '完整正文 1', '完整正文 2']);
    assert.deepEqual(calls.map(c => c.offset), [0, 0, 1, 2]);
    assert.equal(result.omitted, 0);
});

test('等待保存对话框时会话被回收，导出仍含原正文和归档', async () => {
    const env = makeEnv({session:makeSession({messages:[{role:'user',content:'最近问题'}],
        archived:[{role:'assistant',content:'历史回答'}]})});
    env.mod.exportSession();
    Object.assign(env.session,{messages:[],archived:[],_stub:true});
    await tick();
    const content = env.calls.find(call => call.op === 'save').content;
    assert.match(content, /最近问题/);
    assert.match(content, /历史回答/);
});
