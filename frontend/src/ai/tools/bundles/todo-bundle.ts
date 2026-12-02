// todo-bundle.ts：todo_write 的执行体（T1 自 ai-panel.js 的 executeToolInner switch 抽出）。
//
// 为什么单独一支：它只改本会话的 todos 字段 + 让面板重画，既不碰预载也不碰流式，
// 依赖面只有 5 个宿主符号。放回 ai-todos.ts 反而不合适——那是渲染侧的折叠/计时状态模块。
//
// 语义原样保留（两处都是踩过坑的）：
//   · 内容做空白归一后截 200 字；状态只认 pending / in_progress / completed；
//   · 只重置「全部完成 3 秒折叠」的计时（todosMod.resetDoneTimer），**保留用户手动收起的
//     collapsed 偏好**——早先版本会顺手把折叠态也复位，导致每次 todo_write 都把面板重新展开；
//   · 写入反馈带三分计数：模型每次写完都知道清单全貌，才能及时纠偏；
//   · done 必须在本地算出来再拼文案（8f4bbd7 曾漏掉这行，直接引用未定义的 done，
//     结果每次 todo_write 都抛 ReferenceError，表现成「工具总是失败」）。

import {aiTextOf, AI_TODO_LIMIT} from '../../core/ai-constants.ts';

export type TodoBundleDeps = {
    /** 待办模块实例（resetDoneTimer）。 */
    todos: any;
    /** 会话：落盘与当前查看的会话。 */
    session: {
        /** 落盘（会话内容变了）。 */
        persist: () => void;
        /** 当前查看的会话（只用于判断「要不要立刻重画」）。 */
        current: () => any;
    };
    /** 面板视图。 */
    view: {
        /** 面板是否打开。 */
        isOpen: () => boolean;
        /** 重画待办面板。 */
        render: () => void;
    };
};

export function createTodoToolHandlers(deps: TodoBundleDeps) {
    return {
        todo_write: async (input: any, ctx: any) => {
            if (!ctx || !ctx.session) throw new Error('todo_write 缺少会话上下文');
            if (!Array.isArray(input.todos)) throw new Error('todos 必须是数组');
            if (input.todos.length > AI_TODO_LIMIT) throw new Error('任务过多（上限 ' + AI_TODO_LIMIT + ' 项）');
            const list: any[] = [];
            for (const item of input.todos) {
                const content = aiTextOf(item && item.content).replace(/\s+/g, ' ').trim();
                if (!content) throw new Error('任务内容不能为空');
                const status = item && item.status;
                if (!['pending', 'in_progress', 'completed'].includes(status)) {
                    throw new Error('任务状态无效：' + aiTextOf(status));
                }
                list.push({content: content.slice(0, 200), status});
            }
            const session = ctx.session;
            session.todos = list;
            // 只重置「全部完成 3 秒折叠」的计时，保留用户手动收起的 collapsed 偏好
            // （口径在模块内，见 ai-todos.ts 的 resetDoneTimer）。
            deps.todos.resetDoneTimer(session.id);
            deps.session.persist();
            if (deps.view.isOpen() && deps.session.current() === session) deps.view.render();
            // 写入反馈带三分计数（dsh 同款）：模型每次写完都知道清单全貌，及时纠偏；
            // 多个 in_progress 时温和提醒（并行子代理场景合法，不做硬拒）
            const doing = list.filter((todo) => todo.status === 'in_progress').length;
            // done 必须在这里算出来：8f4bbd7 引入三分计数时漏了这行，
            // 直接引用未定义的 done → 每次 todo_write 都抛 ReferenceError，
            // 表现就是模型那边「工具总是失败」，清单永远不更新。
            const done = list.filter((todo) => todo.status === 'completed').length;
            const pending = list.length - done - doing;
            let note = '任务清单已更新：' + pending + ' 项待处理、' + doing + ' 项进行中、' + done + ' 项已完成。';
            if (doing > 1) note += '注意：多个任务同时 in_progress——串行工作应只保留一个，其余先标 pending 或 completed。';
            if (done === list.length) note += '清单已全部完成。';
            return note;
        },
    };
}
