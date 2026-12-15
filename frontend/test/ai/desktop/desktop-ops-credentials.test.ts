// desktop-ops-credentials.test.ts：「桌面控制」标签页里的安全提供凭据入口（P24）。
// 入口只在 Go 执行器的控制模式下出现；保管后工具栏列出引用；退出控制后清单消失。
// 明文只经过 keepSecret 一条路：通知与工具栏里都只有引用与用途。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIDesktopOpsView} from '../../../src/ai/desktop/ai-desktop-ops-view.ts';

// 轻量 DOM 桩：视图与 form-controls 只用到 createElement 与节点的基本读写。
function installDom(created) {
    const globals = globalThis as any;
    const saved = {document: globals.document, window: globals.window};
    globals.document = {createElement: (tag) => {
        const node: any = {
            tag, className: '', textContent: '', value: '', dataset: {}, attrs: {}, children: [], isConnected: true,
            setAttribute(key, value) { this.attrs[key] = String(value); },
            append(...items) { this.children.push(...items); },
            appendChild(item) { this.children.push(item); return item; },
            replaceChildren(...items) { this.children = items; },
            addEventListener(_event, handler) { (this.handlers = this.handlers || []).push(handler); },
            click() { for (const handler of this.handlers || []) handler({preventDefault() {}, stopPropagation() {}}); },
            querySelectorAll() { return []; },
            closest() { return null; },
            focus() {},
        };
        created.push(node);
        return node;
    }};
    globals.window = {setInterval: () => 1, clearInterval() {}};
    return () => { globals.document = saved.document; globals.window = saved.window; };
}

const textOf = (node: any): string => String((node && node.textContent) || '') + ((node && node.children) || []).map(textOf).join('');
const findAll = (node: any, pred: (n: any) => boolean): any[] =>
    [...(pred(node) ? [node] : []), ...((node.children || []) as any[]).flatMap((child) => findAll(child, pred))];
const buttonNamed = (root: any, label: string) => findAll(root, (n) => n.tag === 'button' && n.textContent === label).at(-1);

function makeView(options, created) {
    const calls: any = {set: [], notices: [], flashes: []};
    const state = {active: true, opened: null as any};
    const session = {id: 's1', title: '登录', messages: [], desktopEnabled: true, scope: options.scope || 'edit'};
    const view = createAIDesktopOpsView({
        sessionById: () => session, currentSession: () => session,
        desktop: {
            enabledOn: () => true, activeOn: () => state.active, release: () => ({wasActive: true}),
            credentials: {
                ownerFor: () => (options.noOwner ? undefined : 'go:1'),
                keepSecret: async (...args: any[]) => { calls.set.push(args); return args[1] === 'clear' ? [] : ['cred_1(登录密码)']; },
                notify: (target: any, notice: any) => calls.notices.push({target, notice}),
                dialog: {
                    node: (tag: string, cls: string, text: string) => {
                        const element: any = {tag, className: cls, textContent: text, children: [],
                            append(...items: any[]) { this.children.push(...items); }};
                        created.push(element);
                        return element;
                    },
                    button: (label: string, _cls: string, onClick: any): any => ({textContent: label, onClick}),
                    open: (title: string, rows: any[], buttons: any[]) => { state.opened = {title, rows, buttons}; },
                    close() {},
                },
            },
        },
        applyEnabled: () => true, flash: (text: string) => calls.flashes.push(text), copyText() {}, openTab() {}, refreshChips() {},
    });
    const root: any = {isConnected: true, children: [], replaceChildren(...items: any[]) { this.children = items; }, append(...items: any[]) { this.children.push(...items); }};
    view.mount(root, {sessionId: 's1'});
    return {view, root, calls, state, session};
}

test('控制中显示入口；保管后工具栏列出引用，通知只含引用与用途；退出控制后清单消失', async () => {
    const created: any[] = [];
    const restore = installDom(created);
    try {
        const {view, root, calls, state, session} = makeView({}, created);
        assert.ok(buttonNamed(root, '安全提供凭据'), '控制模式下的工具栏要有入口');
        assert.doesNotMatch(textOf(root), /凭据 cred_1/, '还没保管过时不显示清单');

        buttonNamed(root, '安全提供凭据').click();
        assert.equal(state.opened.title, '安全提供凭据');
        const inputs = created.filter((node) => node.tag === 'input');
        assert.equal(inputs[1].type, 'password');
        inputs[0].value = '登录密码';
        inputs[1].value = 'p@ss';
        state.opened.buttons.find((button: any) => button.textContent === '保管').onClick();
        await new Promise((resolve) => setTimeout(resolve, 0));

        assert.deepEqual(calls.set, [['go:1', 'set', '', '登录密码', 'p@ss']], '明文只走宿主保管这一条路');
        assert.equal(calls.notices.length, 1);
        assert.equal(calls.notices[0].target, session, '通知投回发起的会话');
        assert.equal(calls.notices[0].notice.kind, 'desktop-credential');
        assert.match(calls.notices[0].notice.content, /cred_1\(登录密码\)/);
        assert.doesNotMatch(calls.notices[0].notice.content, /p@ss/, '通知里不能出现明文');
        assert.equal(inputs[1].value, '', '提交后密码框清空');

        view.syncAll();
        assert.match(textOf(root), /凭据 cred_1\(登录密码\)/, '保管后工具栏列出引用');

        state.active = false;
        view.syncAll();
        assert.doesNotMatch(textOf(root), /cred_1|安全提供凭据/, '退出控制后宿主已清除，清单与入口一起消失');
    } finally {
        restore();
    }
});

test('auto / full 档不显示凭据入口，切回 edit 档后出现', () => {
    const created: any[] = [];
    const restore = installDom(created);
    try {
        for (const scope of ['auto', 'full']) {
            const {view, root, session} = makeView({scope}, created);
            assert.equal(buttonNamed(root, '安全提供凭据'), undefined, scope + ' 档不该有凭据入口');
            assert.ok(buttonNamed(root, '退出控制模式'), scope + ' 档其余工具栏不受影响');
            session.scope = 'edit';
            view.syncAll();
            assert.ok(buttonNamed(root, '安全提供凭据'), '切回 edit 档后入口出现');
        }
    } finally {
        restore();
    }
});

test('拿不到本轮控制标识（自备的桌面服务）时没有凭据入口', () => {
    const created: any[] = [];
    const restore = installDom(created);
    try {
        const {root} = makeView({noOwner: true}, created);
        assert.equal(buttonNamed(root, '安全提供凭据'), undefined);
        assert.ok(buttonNamed(root, '退出控制模式'), '其余工具栏不受影响');
    } finally {
        restore();
    }
});

test('没有注入凭据端口时与原先完全一样', () => {
    const created: any[] = [];
    const restore = installDom(created);
    try {
        const view = createAIDesktopOpsView({
            sessionById: () => ({id: 's1', messages: [], desktopEnabled: true}), currentSession: () => null,
            desktop: {enabledOn: () => true, activeOn: () => true, release: () => ({wasActive: true})},
            applyEnabled: () => true, flash() {}, copyText() {}, openTab() {}, refreshChips() {},
        });
        const root: any = {isConnected: true, children: [], replaceChildren(...items: any[]) { this.children = items; }, append(...items: any[]) { this.children.push(...items); }};
        view.mount(root, {sessionId: 's1'});
        assert.equal(buttonNamed(root, '安全提供凭据'), undefined);
        assert.ok(buttonNamed(root, '退出控制模式'));
    } finally {
        restore();
    }
});
