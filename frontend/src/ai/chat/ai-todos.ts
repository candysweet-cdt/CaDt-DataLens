// ai-todos.js：AI 面板 Todolist UI（折叠头 + 任务行 + 全部完成 3 秒自动收起）。
// 从 ai-panel.js 拆出（docs/unfinished-plans/structure-cleanup.md 阶段 3），函数体逐字搬移。
// 收起态 Map 本模块自持（S0-1 从宿主闭包迁入）；DOM 表/回调经 ctx 注入。
import {aiTextOf} from '../core/ai-constants.ts';
import {isChatSession} from '../session/ai-session-scope.ts';
import {iconSvg} from '../../core/icons.ts';
import {kvGet, kvSet} from '../../core/kv-store.ts';
import {AI_TODOS_BADGE_KEY} from '../../core/storage-keys.ts';
import type {AIDomRefs} from '../panel/ai-dom-refs.ts';
import type {SessionLike} from '../core/ai-contract-types.ts';

// 新建会话状态时的默认收起态：默认收起（只看一行进度摘要），
// 设置页「任务清单默认展开」打开后为展开。纯函数便于单测。
export function todosDefaultCollapsed(settings: any) {
    return !(settings && settings.aiTodosDefaultExpanded === true);
}

// 轮末清单提醒（<task_todos_check>）：口径取自 deepseek-harness 的 todo reminder
// （packages/todo/tool-todo/src/reminder.ts · docs/subsystems/todo.zh.md）——
// 计时数的是「自上次 todo_write 或上次已投递提醒以来的 assistant 消息数」，投递提醒即重置计数，
// 所以清单长期不更新时会按间隔反复提醒。
// 教训：旧实现用「文案与上一条完全相同就不催」节流——模型不动清单 → 计数不变 → 文案相同 →
// 永不再催，恰好锁死最该提醒的场景。节流只能按步数，不能按文本是否变化。
export const TODOS_REMINDER_INTERVAL = 64;
export const TODOS_REMINDER_MAX_CHARS = 16 * 1024;

// 文案与 dsh REMINDER_GUIDANCE 同义：点明清单长期未更新、要求先对账再继续、
// 给出整表替换 / 重建 / 清空（todos: []）三条出路、并要求不要向用户提及本提示。
const TODOS_REMINDER_GUIDANCE = '有一份未完成的任务清单在工作继续期间一直没有更新。如果清单仍然有用，请先对照实际进度校准它再继续：'
    + '调用 `todo_write`，把 `todos` 设为完整的替换数组——已完成的工作立即移到 `completed`，当前正在做的标为 `in_progress`，'
    + '之后的保持 `pending`；条目与当前任务不再匹配时重建整个数组；如果跟踪已经没有价值，用 `todos: []` 清空记录的清单。'
    + '不要把这条维护提示写进给用户的回复里。';
const TODOS_REMINDER_PREFIX = ['<task_todos_check>', TODOS_REMINDER_GUIDANCE, '', '当前任务清单：'].join('\n');
const TODOS_REMINDER_SUFFIX = '</task_todos_check>';
const TODOS_REMINDER_TRUNCATION_NOTICE = '[todo items outside this excerpt omitted; rebuild or clear the list instead of guessing their contents]';

// 单条清单行：编号沿用原列表（不重排），状态放方括号、内容用 JSON 引号（dsh renderReminder 同形）。
export function todoReminderLine(todo: any, index: number): string {
    return (index + 1) + '. [' + aiTextOf(todo && todo.status) + '] ' + JSON.stringify(aiTextOf(todo && todo.content));
}

// 提醒正文：带完整清单（含已完成项），超长时围绕「最后一个已完成项 / 首个未完成项」的交界截取
// 连续片段并显式声明其余已省略——模型不能靠猜被省掉的条目，只能重建或清空（同 dsh）。
export function todosReminderText(todos: any, maxChars: number = TODOS_REMINDER_MAX_CHARS): string {
    const list = Array.isArray(todos) ? todos : [];
    const lines = list.map((todo: any, index: number) => todoReminderLine(todo, index));
    const complete = [TODOS_REMINDER_PREFIX, ...lines, TODOS_REMINDER_SUFFIX].join('\n');
    if (complete.length <= maxChars) return complete;
    const minChars = [TODOS_REMINDER_PREFIX, TODOS_REMINDER_TRUNCATION_NOTICE, TODOS_REMINDER_SUFFIX].join('\n').length;
    const cap = Math.max(maxChars, minChars);
    const firstUnfinished = list.findIndex((todo: any) => !todo || todo.status !== 'completed');
    const anchorIndex = firstUnfinished >= 0 ? firstUnfinished : 0;
    const kept: string[] = [];
    let chars = minChars;
    const take = (line: string, prepend = false): boolean => {
        const lineChars = ('\n' + line).length;
        if (chars + lineChars > cap) return false;
        if (prepend) kept.unshift(line);
        else kept.push(line);
        chars += lineChars;
        return true;
    };
    const before = lines.slice(0, anchorIndex);
    const [anchor, ...after] = lines.slice(anchorIndex);
    if (anchor !== undefined && take(anchor)) {
        const adjacent = before.at(-1);
        if (adjacent !== undefined) {
            if (take(adjacent, true)) before.pop();
            else before.length = 0;
        }
        for (const line of after) {
            if (!take(line)) break;
        }
        for (const line of before.slice().reverse()) {
            if (!take(line, true)) break;
        }
    }
    return [TODOS_REMINDER_PREFIX, ...kept, TODOS_REMINDER_TRUNCATION_NOTICE, TODOS_REMINDER_SUFFIX].join('\n');
}

// 清单里是否还有未完成项：全部 completed 或空清单 → 不提醒（dsh 的 unfinishedTodos 为 null）。
export function hasUnfinishedTodos(todos: any): boolean {
    return Array.isArray(todos) && todos.some((todo: any) => !todo || todo.status !== 'completed');
}

// 提醒消息识别（计时锚点）：新消息带 dedupeKey；旧会话落盘的是裸块或 <system-reminder> 包裹块，
// 两种形态都要认——认不出会把旧提醒当普通用户消息，计数偏小、晚催一次。
export function isTodoReminderMessage(message: any): boolean {
    if (!message) return false;
    if (message.dedupeKey === 'task_todos_check') return true;
    const text = aiTextOf(message.content).trim();
    return /^<task_todos_check>/.test(text) || /^<system-reminder>\s*<task_todos_check>/.test(text);
}

export function hasTodoWriteCall(message: any): boolean {
    return !!(message && message.role === 'assistant' && Array.isArray(message.toolCalls)
        && message.toolCalls.some((call: any) => call && call.name === 'todo_write'));
}

// 不是模型步骤的 assistant 消息（改动汇总卡 / 模型切换 / 瘦身留痕）：不参与步数计数。
const NON_STEP_ASSISTANT_KINDS = new Set(['changes-summary', 'turn-review-summary', 'model-switch', 'slim-note']);

// 自「最近一次 todo_write 调用或最近一次已投递提醒」之后经过的 assistant 消息数（dsh 的
// assistantMessagesSinceAnchor）。锚点比旧 assistant 更新时重置是扫描本身的结果——
// 不另存计数状态，冷恢复 / 压缩后同样成立。
export function assistantMessagesSinceTodoAnchor(messages: any): number {
    const list = Array.isArray(messages) ? messages : [];
    let count = 0;
    for (let i = list.length - 1; i >= 0; i--) {
        const message = list[i];
        if (!message) continue;
        if (isTodoReminderMessage(message)) break;
        if (message.role !== 'assistant') continue;
        if (hasTodoWriteCall(message)) break; // 写清单的那一步不算「距上次写入 1 步」
        if (NON_STEP_ASSISTANT_KINDS.has(message.kind)) continue;
        if (message.status === 'error' || message.status === 'streaming') continue;
        count++;
    }
    return count;
}

// 到期判定（dsh 同款）：还有未完成项 + 自锚点以来的 assistant 消息数达到间隔。
// 间隔非法（非数 / <1）按不到期处理（fail-closed，dsh loader 同样拒绝）。
export function todosReminderDue({todos, assistantMessages, intervalSteps = TODOS_REMINDER_INTERVAL}: any = {}): boolean {
    if (!hasUnfinishedTodos(todos)) return false;
    const interval = Number(intervalSteps);
    if (!Number.isFinite(interval) || interval < 1) return false;
    return Number(assistantMessages) >= interval;
}

// compact 后的任务清单回注块（对齐 crush 的压缩保护 + 本仓 planReferenceBlock 先例）：
// 压缩把前段消息移进 session.archived，todo_write 调用参数、<task_todos> 与提醒都可能落进归档段。
// session.todos 本身不随压缩变动（meta 照存，applyCompactToSession 不碰它），直接由它生成清单
// 正文、随摘要之后作为 system 块注入——压缩后的下一轮（以及轮内溢出压缩的重试）仍能看到每条
// 任务与状态；每次请求实时生成，模型改完清单后回注内容跟着更新，不依赖摘要写得全不全。
// 只在有 summary 且还有未完成项时注入：未压缩时历史里看得到；全部完成时无需重复。
export function todosReferenceBlock(session: any): string {
    if (!session || !session.summary) return '';
    if (!aiTextOf(session.summary.text).trim()) return '';
    const todos = Array.isArray(session.todos) ? session.todos : [];
    if (!hasUnfinishedTodos(todos)) return '';
    return [
        '<task_todos_reference>',
        '本会话发生过上下文压缩，此前历史已归档为摘要；下面的任务清单可能已不在可见消息里（这是当前记录的最新清单）。',
        '继续工作时对照实际进度校准它：调用 `todo_write` 提交完整的替换数组——已完成 → completed，正在做 → in_progress，后续 → pending；'
        + '不再匹配时重建整个数组，不再需要跟踪时用 todos: [] 清空。',
        '',
        ...todos.map((todo: any, index: number) => todoReminderLine(todo, index)),
        '</task_todos_reference>',
    ].join('\n');
}

// 压缩摘要请求附带的清单注记（crush 的 buildSummaryPrompt 同款）：摘要器不只看从转录里
// 偶然扫到的任务，而是被明确要求把当前任务清单写进摘要；转录被截断时清单也照常在场。
export function todoSummaryNoteOf(session: any): string {
    const todos = Array.isArray(session && session.todos) ? session.todos : [];
    if (!hasUnfinishedTodos(todos)) return '';
    return [
        '【当前任务清单（来自会话状态，必须逐条写进摘要的「未完成事项与下一步」并保留每条状态）】',
        ...todos.map((todo: any, index: number) => todoReminderLine(todo, index)),
        '摘要中提醒续跑的助手继续用 todo_write 跟踪这些任务。',
    ].join('\n');
}

// 工作会话的输入区与聊天摘要共用同一套状态标识、顺序和正文。
export function appendAITodoRows(body: HTMLElement, list: readonly {status: string; content: string}[]) {
    for (const item of list) {
        const row = document.createElement('div');
        row.className = 'ai-todo-item ' + item.status;
        const dot = document.createElement('span');
        dot.className = 'ai-todo-dot';
        const text = document.createElement('span');
        text.className = 'ai-todo-text';
        text.textContent = item.content;
        row.append(dot, text);
        body.appendChild(row);
    }
}

/**
 * createAITodos 的依赖。
 *
 * 值类型按**本模块内实际的 `ctx.xxx` 用法**写（deps 契约类型化 S5 收窄）。
 */
export type AITodosDeps = {
    /** 面板当前会话（任务清单按会话从消息里现算）。 */
    currentSession: () => SessionLike | null;
    el: Pick<AIDomRefs, 'todos'>;
    /** 浮层重定位（清单展开 / 收起改变底部堆叠区高度）。 */
    positionOverlays: () => void;
    /** 面板设置（只读 `aiTodosDefaultExpanded` 一项）。 */
    settings: {aiTodosDefaultExpanded?: boolean};
};

export function createAITodos(ctx: AITodosDeps) {
    // 会话 id -> {collapsed, doneCollapsed, timer}。**本模块是唯一所有者**（S0-1 迁入）：
    // 原来它声明在 ai-panel 闭包里、以 ctx 传进来，宿主只有一处「重置自动折叠计时」的外部
    // 写入者——那条路径已收成下面的 resetDoneTimer，模块外不再有任何直接读写。
    const todoStates = new Map();
    const el = ctx.el;
    const currentSession = ctx.currentSession;
    const positionOverlays = ctx.positionOverlays;
    // settings 对象引用（不进解构）：切设置开关后新会话状态立即按新默认生成
    const settings = ctx.settings || {};

    // 收起态「进行中任务」小字开关：存 localStorage（默认开），不进设置页。
    const TODO_CURRENT_BADGE_KEY = AI_TODOS_BADGE_KEY;

    function currentBadgeEnabled() {
        // 未存过（null）或存储不可用时按默认「开」——原实现 catch 里也是 true
        return kvGet(TODO_CURRENT_BADGE_KEY) !== '0';
    }

    function setCurrentBadgeEnabled(on: any) {
        kvSet(TODO_CURRENT_BADGE_KEY, on ? '1' : '0');
    }

    function todoStateOf(session: any) {
        let state = todoStates.get(session.id);
        if (!state) {
            state = {collapsed: todosDefaultCollapsed(settings), doneCollapsed: false, timer: 0};
            todoStates.set(session.id, state);
        }
        return state;
    }

    // 模型写入清单后重置「全部完成 3 秒折叠」的计时：只清计时与自动收起标记，
    // 保留用户手动收起的 collapsed 偏好，否则每次 todo_write 更新进度都会把面板重新展开（扰民）。
    // 状态尚未建过时什么都不做——原实现同样只在 state 已存在时才动它。
    function resetDoneTimer(sessionId: any) {
        const state = todoStates.get(sessionId);
        if (!state) return;
        clearTimeout(state.timer);
        state.timer = 0;
        state.doneCollapsed = false;
    }

    // 设置页切换「任务清单默认展开」后立即生效：既有会话的收起态一起按新默认重置，
    // 否则要等下次新建会话才看到变化（用户会以为开关没反应）。
    function applyDefaultCollapse() {
        const collapsed = todosDefaultCollapsed(settings);
        for (const state of todoStates.values()) {
            if (state.timer) {
                clearTimeout(state.timer);
                state.timer = 0;
            }
            state.collapsed = collapsed;
            state.doneCollapsed = false;
        }
        renderTodos();
    }

    let summaryListener: (() => void) | undefined;
    let lastChatId = '';
    let lastList: unknown;
    function setSummaryListener(listener: () => void) {
        summaryListener = listener;
    }

    function renderTodos() {
        const session = currentSession();
        const chat = isChatSession(session);
        // todo_write 和起轮清空均整表替换，流式重绘时不重复刷新摘要。
        const chatId = session?.id || '';
        const chatList = session?.todos;
        if (lastChatId !== chatId || lastList !== chatList) {
            lastChatId = chatId;
            lastList = chatList;
            summaryListener?.();
        }
        if (!el.todos) return;
        const list = session && Array.isArray(session.todos) ? session.todos : [];
        if (chat || !session || !list.length) {
            el.todos.classList.add('hidden');
            el.todos.innerHTML = '';
            positionOverlays();
            return;
        }
        el.todos.classList.remove('hidden');
        const state = todoStateOf(session);
        const done = list.filter((todo: any) => todo.status === 'completed').length;
        const doing = list.filter((todo: any) => todo.status === 'in_progress').length;
        const todo = list.length - done - doing;
        const allDone = done === list.length;
        if (!allDone) state.doneCollapsed = false;
        el.todos.innerHTML = '';
        el.todos.classList.toggle('collapsed', state.collapsed);
        el.todos.classList.toggle('alldone', allDone);
        const head = document.createElement('button');
        head.type = 'button';
        head.className = 'ai-todos-head';
        const ico = document.createElement('span');
        ico.className = 'ai-todos-ico';
        ico.innerHTML = iconSvg('checklist');
        const label = document.createElement('span');
        label.className = 'ai-todos-label';
        label.textContent = '任务';
        const sum = document.createElement('span');
        sum.className = 'ai-todos-sum';
        sum.textContent = allDone
            ? '已全部完成 · ' + done + ' 项'
            : [
                done ? done + ' 已完成' : '',
                doing ? doing + ' 进行中' : '',
                todo ? todo + ' 待处理' : '',
            ].filter(Boolean).join(' · ') || (list.length + ' 项');
        const chev = document.createElement('span');
        chev.className = 'ai-todos-chev';
        chev.innerHTML = iconSvg('chevron-down');
        head.append(ico, label, sum);
        // 收起态：在展开 icon 左侧用小字显示进行中的任务标题（过长由 CSS 截断）。
        // 头部本身是 button，开关只能用 span role=button 承载，避免 button 嵌套。
        const badgeOn = currentBadgeEnabled();
        const currentTodo = list.find((todo: any) => todo.status === 'in_progress');
        if (state.collapsed && currentTodo && badgeOn) {
            const cur = document.createElement('span');
            cur.className = 'ai-todos-current';
            cur.textContent = currentTodo.content;
            head.appendChild(cur);
        }
        const curToggle = document.createElement('span');
        curToggle.className = 'ai-todos-cur-toggle' + (badgeOn ? '' : ' off');
        curToggle.setAttribute('role', 'button');
        curToggle.setAttribute('aria-label', '收起时显示进行中的任务');
        curToggle.innerHTML = iconSvg('eye');
        curToggle.addEventListener('click', (e) => {
            // 不触发头部的折叠/展开
            e.stopPropagation();
            setCurrentBadgeEnabled(!currentBadgeEnabled());
            renderTodos();
        });
        // 头部整行不给 tooltip：这是要读的一行标题，鼠标路过就冒「收起任务清单」纯属打扰；
        // 折叠语义由右侧箭头自明，展开态交给 aria-expanded。
        head.setAttribute('aria-expanded', String(!state.collapsed));
        head.appendChild(curToggle);
        head.appendChild(chev);
        head.addEventListener('click', () => {
            state.collapsed = !state.collapsed;
            if (state.collapsed && state.timer) {
                clearTimeout(state.timer);
                state.timer = 0;
            }
            renderTodos();
        });
        el.todos.appendChild(head);
        if (!state.collapsed) {
            const body = document.createElement('div');
            body.className = 'ai-todos-body';
            appendAITodoRows(body, list);
            el.todos.appendChild(body);
        }
        if (allDone && !state.collapsed && !state.timer && !state.doneCollapsed) {
            state.timer = setTimeout(() => {
                state.timer = 0;
                const live = currentSession();
                if (live && live.id === session.id) {
                    state.collapsed = true;
                    state.doneCollapsed = true;
                    renderTodos();
                }
            }, 3000);
        }
        // 渲染完成后刷新悬浮层位置：回到底部按钮等以 todos 当前高度为基准。
        positionOverlays();
    }
    function refresh(){
        const session=currentSession();
        if(lastChatId===session?.id && lastList===session?.todos) return;
        resetDoneTimer(session?.id);
        renderTodos();
    }
    function dispose(){
        for(const state of todoStates.values()) clearTimeout(state.timer);
        todoStates.clear();
    }
    return {refresh,dispose,todoStateOf, renderTodos, applyDefaultCollapse, resetDoneTimer, setSummaryListener};
}
