import {attachDismissibleLayer, createButton, createIconButton, createTextarea, placePopover} from '../../core/ui/public.ts';
import type {ContinuousGoal} from '../core/ai-continuous-goal.ts';

export type ContinuousGoalSnapshot = {goal: ContinuousGoal | null; dueAt?: number; waiting?: string};
type Action = () => void | Promise<void>;
export type ContinuousGoalViewDeps<S extends {id: string}> = {
    button?: HTMLElement;
    getCurrent(): S | null | undefined;
    available(session: S): boolean;
    snapshot(session: S): ContinuousGoalSnapshot;
    start(title: string, criteria: string[]): void | Promise<void>;
    resume: Action;
    pause: Action;
    cancel: Action;
    flash(message: string): void;
};

const labels = {active: '进行中', paused: '已暂停', blocked: '受阻', completed: '已完成', cancelled: '已取消'};
function line(text: string, className = '') {
    const el = document.createElement('div');
    el.className = className;
    el.textContent = text;
    return el;
}

function editor(root: HTMLElement, goal: ContinuousGoal | null, flash: (msg: string) => void) {
    function field(label: string, value: string, rows: number, placeholder: string) {
        const el = document.createElement('label');
        el.textContent = label;
        const {control} = createTextarea({rows, value, placeholder});
        el.append(control);
        root.append(el);
        return control;
    }
    const title = field('本会话目标', goal?.title ?? '', 3, '描述要完成的任务');
    const criteria = field('验收标准 · 每条一行', goal?.criteria.join('\n') ?? '', 5, '例如：所有单元测试通过\n更新使用文档');
    root.append(line('应用运行期间，AI 会持续推进，直到完成、受阻或你暂停。重启后需点「继续」。', 'goal-note'));
    title.focus();
    return () => {
        const name = title.value.trim();
        const items = [...new Set(criteria.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
        if (!name || name.length > 2000) {
            title.focus();
            flash('请填写目标（最多 2000 字）。');
        } else if (!items.length || items.length > 12 || items.some(s => s.length > 300)) {
            criteria.focus();
            flash('请填写 1–12 条验收标准，每行一条，每条最多 300 字。');
        } else return {name, items};
    };
}

function details(root: HTMLElement, goal: ContinuousGoal, {waiting, dueAt}: ContinuousGoalSnapshot) {
    root.append(line(goal.title, 'goal-title'));
    if (goal.reason) root.append(line(goal.reason, 'goal-note'));
    if (goal.status === 'active') {
        if (waiting) root.append(line(waiting, 'goal-note'));
        if (dueAt) root.append(line(`下次尝试：${new Date(dueAt).toLocaleString()}`, 'goal-note'));
    }
    if (goal.summary) root.append(line('完成摘要', 'goal-note'), line(goal.summary));
    root.append(line(goal.verification ? '逐项验收' : '验收标准', 'goal-note'));
    const list = document.createElement('ol');
    for (const criterion of goal.criteria) {
        const li = document.createElement('li');
        li.textContent = criterion;
        const record = goal.verification?.find(v => v.criterion === criterion);
        if (record) li.append(line(record.evidence, 'goal-note'));
        list.append(li);
    }
    root.append(list);
}

export function createContinuousGoalView<S extends {id: string}>(deps: ContinuousGoalViewDeps<S>) {
    const seedButton = deps.button;
    const ownedButton = !seedButton;
    let button: HTMLElement;
    if (seedButton) button = seedButton;
    else {
        const host = document.querySelector<HTMLElement>('.ai-head-actions');
        if (!host) return {refresh() {}, close() {}, dispose() {}};
        const created = createIconButton({icon: 'infinity', accessibleName: '持续模式', tip: '持续模式', appearance: 'plain', className: 'ai-icon-btn hidden'});
        created.id = 'ai-continuous-goal';
        created.setAttribute('aria-haspopup', 'dialog');
        created.setAttribute('aria-expanded', 'false');
        host.prepend(created);
        button = created;
    }
    let layer: {el: HTMLElement; sessionId: string; ac: AbortController; rendered?: string} | undefined;
    // 启动可能要等待整个首轮；一旦宿主已发布 active，暂停和取消应立即可用。
    const pending = new Set<string>();
    let disposed = false;

    function close() {
        if (!layer) return;
        const {el, ac} = layer;
        layer = undefined;
        ac.abort();
        el.remove();
        button.setAttribute('aria-expanded', 'false');
    }
    function position() {
        if (layer) placePopover(layer.el, button, {align: 'right'});
    }
    function current() {
        const session = deps.getCurrent();
        return session && deps.available(session) ? session : null;
    }
    function refresh() {
        if (disposed) return;
        const session = current();
        button.classList.toggle('hidden', !session);
        if (layer && layer.sessionId !== session?.id) close();
        if (!session) return;
        const snap = deps.snapshot(session);
        const {goal} = snap;
        const heading = goal ? `持续模式 · ${labels[goal.status]}` : '持续模式';
        button.dataset.tip = heading;
        button.setAttribute('aria-label', heading);
        button.classList.toggle('goal-active', goal?.status === 'active');
        if (!layer) return;
        const key = JSON.stringify([session.id, goal?.id, goal?.status]);
        const busy = pending.has(key);
        const {el} = layer;
        // 不相关的宿主通知不能重建编辑器、丢失未提交的输入。
        const signature = JSON.stringify(snap);
        if (layer.rendered !== signature) {
            layer.rendered = signature;
            render(el, snap, heading, key, !goal);
        }
        for (const control of el.querySelectorAll<HTMLButtonElement | HTMLTextAreaElement>('.goal-action, textarea')) control.disabled = busy;
        position();
    }
    async function run(key: string, action: Action) {
        if (pending.has(key)) return;
        pending.add(key);
        try {
            refresh();
            await action();
        } catch (error) {
            if (!disposed) deps.flash(error instanceof Error ? error.message : String(error));
        } finally {
            pending.delete(key);
            refresh();
        }
    }
    function render(el: HTMLElement, snap: ContinuousGoalSnapshot, heading: string, key: string, editing: boolean) {
        const {goal} = snap;
        const head = line('', 'goal-head');
        const dismiss = createIconButton({icon: 'close', accessibleName: '关闭', onClick: close});
        head.append(line(heading), dismiss);
        el.replaceChildren(head);
        const actions = line('', 'goal-actions');
        function add(label: string, fn: () => void, variant: 'primary' | 'default' = 'default') {
            actions.append(createButton({label, variant, size: 'sm', className: 'goal-action', onClick: () => {
                const session = current();
                if (!session || layer?.el !== el || layer.sessionId !== session.id || !el.contains(actions) ||
                    layer.rendered !== JSON.stringify(deps.snapshot(session))) return refresh();
                if (!pending.has(key)) fn();
            }}));
        }
        const replace = goal?.status === 'paused' || goal?.status === 'blocked';
        if (editing) {
            const read = editor(el, replace ? goal : null, deps.flash);
            if (goal) add('返回', () => render(el, snap, heading, key, false));
            add(replace ? '替换并开始' : '开始', () => {
                const input = read();
                if (input) void run(key, () => deps.start(input.name, input.items));
            }, 'primary');
        } else if (goal) {
            details(el, goal, snap);
            if (replace || goal.status === 'active') add('取消目标', () => void run(key, deps.cancel));
            if (goal.status === 'active') add('暂停', () => void run(key, deps.pause), 'primary');
            else {
                add(replace ? '替换目标' : '新建目标', () => render(el, snap, heading, key, true));
                if (replace) add('继续', () => void run(key, deps.resume), 'primary');
            }
        }
        el.append(actions);
        if (!editing) dismiss.focus();
        position();
    }
    function toggle() {
        if (layer) return close();
        const session = current();
        if (!session) return refresh();
        const el = line('', 'ai-goal-popover');
        el.setAttribute('aria-label', '持续模式');
        const ac = new AbortController();
        layer = {el, sessionId: session.id, ac};
        document.body.append(el);
        button.setAttribute('aria-expanded', 'true');
        attachDismissibleLayer({id: 'ai-continuous-goal-popover', kind: 'popover', element: el, anchor: button, outside: true, close}, ac.signal);
        window.addEventListener('resize', position, {signal: ac.signal});
        refresh();
    }
    button.addEventListener('click', toggle);
    refresh();
    return {refresh, close, dispose() {
        disposed = true;
        close();
        button.removeEventListener('click', toggle);
        if (ownedButton) button.remove(); else button.classList.add('hidden');
    }};
}
