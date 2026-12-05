// todo-bundle：todo_write（T1 抽出）。三分计数与「保留手动收起」两条都是踩过坑的。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createTodoToolHandlers} from '../../../src/ai/tools/bundles/todo-bundle.ts';

function make(opts) {
    const o = opts || {};
    const log = {reset: [], persisted: 0, rendered: 0};
    // 依赖倒置后 deps 是嵌套端口（todos / session / view）。
    const handlers = createTodoToolHandlers({
        todos: {resetDoneTimer: (id) => log.reset.push(id)},
        session: {
            persist: () => { log.persisted += 1; },
            current: () => o.current || null,
        },
        view: {
            isOpen: () => o.open !== false,
            render: () => { log.rendered += 1; },
        },
    });
    return {handlers, log};
}

test('入参校验：非数组 / 超上限 / 状态非法 / 空内容都拒绝', async () => {
    const {handlers} = make({});
    const ctx = {session: {id: 's1'}};
    await assert.rejects(() => handlers.todo_write({todos: 'x'}, ctx), /todos 必须是数组/);
    await assert.rejects(() => handlers.todo_write({todos: new Array(51).fill({content: 'a', status: 'pending'})}, ctx), /任务过多/);
    await assert.rejects(() => handlers.todo_write({todos: [{content: 'a', status: 'done'}]}, ctx), /任务状态无效/);
    await assert.rejects(() => handlers.todo_write({todos: [{content: '   ', status: 'pending'}]}, ctx), /任务内容不能为空/);
    await assert.rejects(() => handlers.todo_write({todos: []}, {}), /缺少会话上下文/);
});

test('写入：内容做空白归一并截 200 字，落盘 + 只重置完成折叠计时', async () => {
    // 会话桩只给 id，写入后实现会补 todos → 放宽
    const session: any = {id: 's9'};
    const {handlers, log} = make({current: session});
    const long = 'x'.repeat(300);
    const out = await handlers.todo_write({todos: [{content: '  a\n b  ', status: 'pending'}, {content: long, status: 'in_progress'}]}, {session});
    assert.equal(session.todos[0].content, 'a b', '连续空白归一成一个空格');
    assert.equal(session.todos[1].content.length, 200, '超长内容截断');
    assert.deepEqual(log.reset, ['s9'], '只重置计时，不动 collapsed（口径在 resetDoneTimer 内）');
    assert.equal(log.persisted, 1);
    assert.equal(log.rendered, 1, '正在看这个会话才重画');
    assert.match(out, /1 项待处理、1 项进行中、0 项已完成/);
});

test('反馈：多个 in_progress 温和提醒；全完成额外一句', async () => {
    const session = {id: 's2'};
    const {handlers} = make({current: session, open: false});
    const multi = await handlers.todo_write({todos: [{content: 'a', status: 'in_progress'}, {content: 'b', status: 'in_progress'}]}, {session});
    assert.match(multi, /多个任务同时 in_progress/);
    const allDone = await handlers.todo_write({todos: [{content: 'a', status: 'completed'}]}, {session});
    assert.match(allDone, /清单已全部完成/);
    assert.equal(/多个任务同时/.test(allDone), false);
});

test('面板没开时不重画（避免无意义渲染）', async () => {
    const session = {id: 's3'};
    const {handlers, log} = make({current: session, open: false});
    await handlers.todo_write({todos: [{content: 'a', status: 'pending'}]}, {session});
    assert.equal(log.rendered, 0);
});
