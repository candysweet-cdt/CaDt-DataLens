// ai-todos 默认收起态护栏：任务清单默认折叠（设置 aiTodosDefaultExpanded 可改为默认展开），
// 切换设置后既有会话的收起态立即跟随。渲染部分依赖 DOM，这里只测状态层。
// 另测轮末提醒 <task_todos_check>（dsh 口径：按 assistant 步数计时、投递即重置、带完整清单）：
// todosReminderText / assistantMessagesSinceTodoAnchor / todosReminderDue / isTodoReminderMessage。
import test from 'node:test';
import assert from 'node:assert/strict';
import type {SessionLike} from '../../../src/ai/core/ai-contract-types.ts';
import {
    assistantMessagesSinceTodoAnchor,
    createAITodos,
    hasUnfinishedTodos,
    isTodoReminderMessage,
    TODOS_REMINDER_INTERVAL,
    TODOS_REMINDER_MAX_CHARS,
    todosDefaultCollapsed,
    todosReferenceBlock,
    todosReminderDue,
    todosReminderText,
    todoSummaryNoteOf,
} from '../../../src/ai/chat/ai-todos.ts';

test('聊天任务只通知摘要，工作工具开关不改变位置，整表替换才刷新', () => {
    const session = {id:'chat', mode:'chat', workTools:false, todos:[{status:'pending', content:'整理'}]};
    let updates = 0;
    const todos = {innerHTML:'旧任务', classList:{add(name:string) { assert.equal(name, 'hidden'); }}};
    const mod = createAITodos({el:{todos} as any, currentSession:()=>session as SessionLike, settings:{}, positionOverlays() {}});
    mod.setSummaryListener(() => updates++);
    mod.renderTodos();
    assert.equal(todos.innerHTML, '');
    session.workTools = true;
    mod.renderTodos();
    assert.equal(updates, 1);
    session.todos = [];
    mod.renderTodos();
    assert.equal(updates, 2);
});

function makeMod(settings) {
    return createAITodos({
        // el 不提供 todos：renderTodos 直接返回，状态层测试不需要 DOM
        // el 桩：状态层用例不碰 DOM，只给空对象（真源要求完整 AIDomRefs，这里 as any 放行）
        el: {} as any,
        currentSession: () => null,
        positionOverlays: () => {},
        settings,
    });
}

test('默认收起：未设置时新建会话状态 collapsed 为 true', () => {
    assert.equal(todosDefaultCollapsed({}), true);
    assert.equal(todosDefaultCollapsed(undefined), true);
    const mod = makeMod({});
    assert.equal(mod.todoStateOf({id: 's1'}).collapsed, true);
});

test('设置为默认展开时新建状态 collapsed 为 false', () => {
    assert.equal(todosDefaultCollapsed({aiTodosDefaultExpanded: true}), false);
    const mod = makeMod({aiTodosDefaultExpanded: true});
    assert.equal(mod.todoStateOf({id: 's1'}).collapsed, false);
});

test('切换默认展开后既有会话状态立即跟随并清掉自动收起计时', () => {
    const settings: any = {};
    const mod = makeMod(settings);
    const state = mod.todoStateOf({id: 's1'});
    assert.equal(state.collapsed, true);
    // 模拟「全部完成 3 秒后自动收起」挂着的计时器
    state.timer = setTimeout(() => {}, 60_000);
    state.doneCollapsed = true;

    settings.aiTodosDefaultExpanded = true;
    mod.applyDefaultCollapse();
    assert.equal(state.collapsed, false);
    assert.equal(state.timer, 0);
    assert.equal(state.doneCollapsed, false);

    settings.aiTodosDefaultExpanded = false;
    mod.applyDefaultCollapse();
    assert.equal(state.collapsed, true);
});

test('todo_write 后只重置自动折叠计时，保留用户手动收起的偏好', () => {
    // S0-1：收起态 Map 归 createAITodos 自持，宿主改走 resetDoneTimer。
    // 这条钉住「只清 timer 与 doneCollapsed、不动 collapsed」——若连 collapsed 一起重置，
    // 模型每次更新进度都会把用户手动收起的面板重新展开（旧实现刻意避免的扰民行为）。
    const mod = makeMod({});
    const state = mod.todoStateOf({id: 's1'});
    state.collapsed = true; // 用户手动收起
    state.timer = setTimeout(() => {}, 60_000);
    state.doneCollapsed = true;

    mod.resetDoneTimer('s1');
    assert.equal(state.timer, 0);
    assert.equal(state.doneCollapsed, false);
    assert.equal(state.collapsed, true, '不能把用户手动收起的面板重新展开');
    // 没有状态的会话不报错、也不凭空建状态（旧实现同样只在 state 已存在时才动它）
    assert.equal(mod.resetDoneTimer('missing'), undefined);
});

test('轮末提醒文案：带完整清单条目与 todo_write 校准指引（dsh 口径）', () => {
    const todos = [
        {content: 'a', status: 'completed'},
        {content: 'b', status: 'completed'},
        {content: 'c', status: 'in_progress'},
        {content: 'd', status: 'pending'},
        {content: 'e', status: 'pending'},
    ];
    const text = todosReminderText(todos);
    assert.ok(text.startsWith('<task_todos_check>') && text.endsWith('</task_todos_check>'));
    // 完整清单：每条都带原始编号与状态，内容用 JSON 引号（dsh renderReminder 同形）
    assert.ok(text.includes('1. [completed] "a"'));
    assert.ok(text.includes('3. [in_progress] "c"'));
    assert.ok(text.includes('5. [pending] "e"'));
    // 给出三条出路：整表替换、不匹配时重建、没价值时清空
    assert.ok(text.includes('todo_write') && text.includes('todos: []'));
    assert.ok(text.includes('不要把这条维护提示写进给用户的回复里'));
    // 旧文案里教模型「无需处理」的口子不能再回来
    assert.equal(text.includes('没有就无需处理本块'), false);
    assert.equal(text.includes('不必核对计数'), false);
});

test('提醒文案超长时围绕首个未完成项截取并声明省略（dsh 同款）', () => {
    const todos = Array.from({length: 20}, (_, i) => ({
        content: 'item-' + (i + 1) + '-' + 'x'.repeat(60),
        status: i < 8 ? 'completed' : (i === 8 ? 'in_progress' : 'pending'),
    }));
    const cap = 700;
    const text = todosReminderText(todos, cap);
    assert.ok(TODOS_REMINDER_MAX_CHARS === 16 * 1024);
    assert.ok(text.length <= cap, '截断后不得超出字符上限：' + text.length);
    assert.ok(text.includes('[todo items outside this excerpt omitted; rebuild or clear the list instead of guessing their contents]'));
    // 首位未完成项是锚点，必须在；远端条目被省略
    assert.ok(text.includes('9. [in_progress] "item-9-'), '锚点条目必须保留');
    assert.equal(text.includes('item-20-'), false, '远端条目应被省略');
    // 上限小于固定指引 + 省略标记时退到最小可读文本，不崩也不越界语义
    const tiny = todosReminderText(todos, 1);
    assert.ok(tiny.startsWith('<task_todos_check>') && tiny.endsWith('</task_todos_check>'));
    assert.ok(tiny.includes('[todo items outside this excerpt omitted'));
});

test('计时锚点：自上次 todo_write 或上次提醒以来的 assistant 消息数', () => {
    const a = (extra: any = {}) => ({role: 'assistant', content: '继续', ...extra});
    const user = {role: 'user', content: '做吧'};
    // 无锚点：全部计入
    assert.equal(assistantMessagesSinceTodoAnchor([user, a(), a(), a()]), 3);
    // 最近一次 todo_write 之后的才计入（含 todo_write 的那一步本身不计）
    const wrote = a({toolCalls: [{id: 'c1', name: 'todo_write', arguments: '{}'}]});
    assert.equal(assistantMessagesSinceTodoAnchor([a(), wrote, a(), a()]), 2);
    // 提醒投递之后重置：提醒比之前的 assistant 更新
    const reminder = {
        role: 'user', systemNote: true, silent: true, dedupeKey: 'task_todos_check',
        content: '<system-reminder>\n<task_todos_check>旧提醒</task_todos_check>\n</system-reminder>',
    };
    assert.equal(assistantMessagesSinceTodoAnchor([a(), reminder, a()]), 1);
    // 旧会话落盘的旧提醒形态（没有 dedupeKey，裸块 / 包裹块）也要认作锚点
    assert.equal(isTodoReminderMessage({role: 'user', content: '<task_todos_check>旧块</task_todos_check>'}), true);
    assert.equal(isTodoReminderMessage({role: 'user', content: '  <system-reminder>\n<task_todos_check>x</task_todos_check>\n</system-reminder>'}), true);
    assert.equal(isTodoReminderMessage({role: 'user', content: '<system-reminder>\n<workspace_context>x</workspace_context>\n</system-reminder>'}), false);
    assert.equal(assistantMessagesSinceTodoAnchor([a(), {role: 'user', content: '<task_todos_check>旧块</task_todos_check>'}, a()]), 1);
    // 工具结果 / 系统注记不是 assistant 消息，不计数
    assert.equal(assistantMessagesSinceTodoAnchor([a(), {role: 'tool', name: 'read_file', content: 'ok'}, a()]), 2);
    // 非模型步骤的 assistant（改动汇总卡 / 失败 / 流式占位）不计
    assert.equal(assistantMessagesSinceTodoAnchor([
        a({kind: 'changes-summary'}), a({status: 'error'}), a({status: 'streaming'}), a(),
    ]), 1);
});

test('到期条件：有未完成项 + 达到间隔（间隔可配，非法值 fail-closed）', () => {
    const unfinished = [{content: 'a', status: 'in_progress'}, {content: 'b', status: 'pending'}];
    assert.equal(hasUnfinishedTodos([]), false);
    assert.equal(hasUnfinishedTodos([{content: 'a', status: 'completed'}]), false);
    assert.equal(hasUnfinishedTodos(unfinished), true);
    // 空清单 / 全部完成不催（等下一次写入未完成清单再计时，dsh unfinishedTodos=null）
    assert.equal(todosReminderDue({todos: [], assistantMessages: 1000}), false);
    assert.equal(todosReminderDue({todos: [{content: 'a', status: 'completed'}], assistantMessages: 1000}), false);
    // 差一步不催、满间隔催
    assert.equal(todosReminderDue({todos: unfinished, assistantMessages: TODOS_REMINDER_INTERVAL - 1}), false);
    assert.equal(todosReminderDue({todos: unfinished, assistantMessages: TODOS_REMINDER_INTERVAL}), true);
    // 间隔可配
    assert.equal(todosReminderDue({todos: unfinished, assistantMessages: 10, intervalSteps: 10}), true);
    assert.equal(todosReminderDue({todos: unfinished, assistantMessages: 9, intervalSteps: 10}), false);
    // 非数 / <1 不提醒
    assert.equal(todosReminderDue({todos: unfinished, assistantMessages: 10, intervalSteps: 0}), false);
    assert.equal(todosReminderDue({todos: unfinished, assistantMessages: 10, intervalSteps: 'x'}), false);
});

test('compact 后清单回注：只有压缩过且还有未完成项才注入，实时取自 session.todos', () => {
    const todos = [
        {content: '调研', status: 'completed'},
        {content: '实现', status: 'in_progress'},
        {content: '验证', status: 'pending'},
    ];
    const summary = {text: '摘要正文'};
    // 未压缩（无 summary）：历史里看得到清单，不需要回注
    assert.equal(todosReferenceBlock({todos}), '');
    // 摘要为空：按未压缩处理
    assert.equal(todosReferenceBlock({todos, summary: {text: '  '}}), '');
    // 全部完成 / 空清单：不重复提醒
    assert.equal(todosReferenceBlock({todos: [{content: 'a', status: 'completed'}], summary}), '');
    assert.equal(todosReferenceBlock({todos: [], summary}), '');
    assert.equal(todosReferenceBlock(null), '');
    const block = todosReferenceBlock({todos, summary});
    assert.ok(block.startsWith('<task_todos_reference>') && block.endsWith('</task_todos_reference>'));
    assert.ok(block.includes('2. [in_progress] "实现"') && block.includes('3. [pending] "验证"'));
    assert.ok(block.includes('todo_write'));
    // 实时反映最新清单：模型改完状态后回注内容跟着变
    const updated = todos.map((t) => t.status === 'in_progress' ? {...t, status: 'completed'} : t);
    assert.ok(todosReferenceBlock({todos: updated, summary}).includes('2. [completed] "实现"'));
});

test('压缩摘要注记：带未完成清单，摘要器被明确要求逐条保留', () => {
    assert.equal(todoSummaryNoteOf({todos: []}), '');
    assert.equal(todoSummaryNoteOf({todos: [{content: 'a', status: 'completed'}]}), '');
    const note = todoSummaryNoteOf({todos: [
        {content: '实现', status: 'in_progress'},
        {content: '验证', status: 'pending'},
    ]});
    assert.ok(note.includes('1. [in_progress] "实现"') && note.includes('2. [pending] "验证"'));
    assert.ok(note.includes('todo_write'));
    assert.ok(note.includes('写进摘要'));
});

test('回归：清单没变动时，满一个间隔后仍会重复提醒（不再按文案相同永久沉默）', () => {
    // 旧实现 text === lastText 一票否决：模型不动清单 → 计数不变 → 文案相同 → 永不再催。
    // dsh 口径：按 assistant 消息数计时，投递提醒即重置计数 → 同文案也能反复到期。
    const todos = [
        {content: 'a', status: 'completed'},
        {content: 'b', status: 'in_progress'},
        {content: 'c', status: 'pending'},
    ];
    const step = {role: 'assistant', content: '继续干活'};
    const reminder = {
        role: 'user', systemNote: true, silent: true, dedupeKey: 'task_todos_check',
        content: '<system-reminder>\n' + todosReminderText(todos) + '\n</system-reminder>',
    };
    const full = (n: number) => Array.from({length: n}, () => step);

    const first = full(TODOS_REMINDER_INTERVAL);
    assert.equal(assistantMessagesSinceTodoAnchor(first), TODOS_REMINDER_INTERVAL);
    assert.equal(todosReminderDue({todos, assistantMessages: assistantMessagesSinceTodoAnchor(first)}), true);

    // 投递同文案提醒后计数归零，再满一个间隔又能催
    const afterDelivery = [...first, reminder, ...full(TODOS_REMINDER_INTERVAL - 1)];
    assert.equal(assistantMessagesSinceTodoAnchor(afterDelivery), TODOS_REMINDER_INTERVAL - 1);
    assert.equal(todosReminderDue({todos, assistantMessages: assistantMessagesSinceTodoAnchor(afterDelivery)}), false);
    assert.equal(todosReminderDue({todos, assistantMessages: assistantMessagesSinceTodoAnchor([...afterDelivery, step])}), true,
        '相同清单 / 相同文案的第二次提醒照样到期');

    // 模型真正调了 todo_write → 从写入那一步重新计时
    const wrote = {role: 'assistant', content: '', toolCalls: [{id: 'c1', name: 'todo_write', arguments: '{}'}]};
    assert.equal(assistantMessagesSinceTodoAnchor([...afterDelivery, wrote, step]), 1);
});
