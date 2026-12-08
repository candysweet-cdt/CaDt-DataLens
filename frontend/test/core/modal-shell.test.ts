// modal-shell.test.ts —— core/ui/modal-shell 的行为测试（node:test + 手写 DOM 桩）。
// 覆盖方案 §五 的十条：四种形态、close 幂等、onClose 返回值语义（D7）、
// mask:none 抛错、footer 不建空节点（D6）、复用清空/不重建 head、
// 重复 open 不重复绑监听、D9 拖动回归、initialFocus、aria。
// 真实浏览器行为（居中 / 拖动 / 层叠）由 A 组验收的人工实拖覆盖，这里只钉逻辑。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createModal, openModal} from '../../src/core/ui/modal-shell.ts';
import {overlayStack} from '../../src/core/ui/overlay-stack.ts';

const g: any = globalThis;

// ---------- 手写 DOM 桩：只实现外壳用到的面 ----------
function makeNode(tag: string): any {
    const classes = new Set<string>();
    const node: any = {
        tagName: String(tag).toUpperCase(),
        attributes: new Map<string, string>(),
        listeners: new Map<string, Function[]>(),
        children: [] as any[],
        parentNode: null as any,
        isConnected: false,
        type: '',
        innerHTML: '',
        _text: '',
        focused: false,
        // overlay-stack 的档位分配会写内联 z-index：桩要提供 setProperty/getPropertyValue/removeProperty
        style: {
            left: '', top: '', transform: '',
            _props: new Map<string, string>(),
            setProperty(k: string, v: string) { this._props.set(k, String(v)); },
            getPropertyValue(k: string) { return this._props.get(k) || ''; },
            removeProperty(k: string) { this._props.delete(k); },
        },
        classList: {
            add: (...names: string[]) => { names.forEach((n) => { if (n) classes.add(n); }); },
            remove: (...names: string[]) => { names.forEach((n) => classes.delete(n)); },
            contains: (n: string) => classes.has(n),
            toggle: (n: string, force?: boolean) => {
                const on = force === undefined ? !classes.has(n) : !!force;
                if (on) classes.add(n); else classes.delete(n);
                return on;
            },
        },
        setAttribute: (k: string, v: string) => { node.attributes.set(k, String(v)); },
        getAttribute: (k: string) => (node.attributes.has(k) ? node.attributes.get(k) : null),
        appendChild: (child: any) => {
            node.children.push(child);
            child.parentNode = node;
            child.isConnected = true;
            return child;
        },
        append: (...items: any[]) => { items.forEach((i) => node.appendChild(i)); },
        replaceChildren: (...items: any[]) => {
            node.children.forEach((c: any) => { c.parentNode = null; c.isConnected = false; });
            node.children = [];
            items.forEach((i) => node.appendChild(i));
        },
        remove: () => {
            const parent = node.parentNode;
            if (!parent) return;
            parent.children = anyEl(parent.children).filter((c: any) => c !== node);
            node.parentNode = null;
            node.isConnected = false;
        },
        contains: (target: any): boolean => {
            if (target === node) return true;
            return node.children.some((c: any) => c.contains(target));
        },
        querySelector: (selector: string): any => {
            const want = selector.startsWith('.') ? selector.slice(1) : null;
            const walk = (n: any): any => {
                for (const c of n.children) {
                    if (want && c.classList.contains(want)) return c;
                    const hit = walk(c);
                    if (hit) return hit;
                }
                return null;
            };
            return walk(node);
        },
        addEventListener: (type: string, fn: Function) => {
            const list = node.listeners.get(type) || [];
            list.push(fn);
            node.listeners.set(type, list);
        },
        dispatch: (type: string, target?: any) => {
            (node.listeners.get(type) || []).forEach((fn) => fn({type, target: target || node}));
        },
        focus: () => { node.focused = true; },
    };
    Object.defineProperty(node, 'className', {
        get: () => [...classes].join(' '),
        set: (v: string) => {
            classes.clear();
            String(v || '').split(/\s+/).forEach((c) => { if (c) classes.add(c); });
        },
    });
    Object.defineProperty(node, 'textContent', {
        get: () => node._text,
        set: (v: string) => { node._text = v == null ? '' : String(v); },
    });
    return node;
}

const mounts = new Map<string, any>();
const body = makeNode('body');
body.isConnected = true;
g.document = {
    body,
    createElement: (tag: string) => makeNode(tag),
    querySelector: (selector: string) => mounts.get(selector) || null,
};

function fakeKey(over: any = {}): any {
    return {
        key: 'Escape',
        shiftKey: false,
        isComposing: false,
        defaultPrevented: false,
        target: null,
        preventDefault() {},
        stopImmediatePropagation() {},
        ...over,
    };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
// 桩是鸭子类型：children 是数组、dispatch 是自定义派发，lib.dom 的类型不认识，统一过 any
const anyEl = (node: any): any => node;

// ---------- ① 动态 + 容器即遮罩 ----------
test('动态 + mask:auto：root 是 .modal-mask 且 card 在其内、挂到 body、带 drag 命中的 head', () => {
    const m = openModal(
        {id: 't-dynamic', mask: 'auto', cardClass: ['gg-modal']},
        {title: '创建分支', icon: 'git-commit', body: []},
    );
    const root = m.el.root!;
    const card = m.el.card;
    assert.equal(root.classList.contains('modal-mask'), true);
    assert.equal(card.parentNode, root);
    assert.equal(root.parentNode, body);
    // 拖动委托靠 .dialog-head；关闭按钮必须是 .dialog-close（dialog-drag 的 exclude）
    const head = m.el.head!;
    assert.equal(head.classList.contains('dialog-head'), true);
    assert.equal(head.parentNode, card);
    assert.equal(m.el.body.classList.contains('dialog-body'), true);
    const close = anyEl(head.children).find((c: any) => c.classList.contains('dialog-close'));
    assert.ok(close, '默认应建 .dialog-close');
    // aria（D12）
    assert.equal(card.getAttribute('role'), 'dialog');
    assert.equal(card.getAttribute('aria-modal'), 'true');
    assert.equal(card.getAttribute('aria-label'), '创建分支');
    m.close();
    assert.equal(root.parentNode, null, '动态外壳关闭后整棵摘掉');
});

// ---------- 点遮罩 / 不点卡片 ----------
test('点遮罩关闭，点卡片不关（pointerdown，且只看遮罩子树）', () => {
    let closes = 0;
    const m = openModal(
        {id: 't-mask', mask: 'auto', closeOnMaskClick: true, onClose: () => { closes++; return true; }},
        {title: 'x', body: []},
    );
    // 真实浏览器里 listener 挂在遮罩上、事件从卡片冒泡上来：target 在卡片子树内 → 不关。
    // 桩不冒泡，所以直接以「遮罩上的 pointerdown + target 指向卡片子节点」模拟冒泡结果。
    const inner = m.el.body;
    anyEl(m.el.root).dispatch('pointerdown', inner);
    assert.equal(closes, 0, '点在卡片子树内不应关闭');
    assert.equal(m.el.root!.parentNode, body);
    anyEl(m.el.root).dispatch('pointerdown', m.el.root);
    assert.equal(closes, 1);
    assert.equal(m.el.root!.parentNode, null);
});

// ---------- D9 回归：拖动到遮罩上松手 ----------
test('D9 回归：card 上 pointerdown + mask 上 pointerup 不关（click 语义会误关）', () => {
    let closes = 0;
    const m = openModal(
        {id: 't-drag', mask: 'auto', closeOnMaskClick: true, onClose: () => { closes++; return true; }},
        {title: 'x', body: []},
    );
    anyEl(m.el.card).dispatch('pointerdown', m.el.head);
    anyEl(m.el.root).dispatch('pointerup', m.el.root);
    anyEl(m.el.root).dispatch('click', m.el.root);
    assert.equal(closes, 0, '外壳只认 pointerdown，抬起/click 一律不算点遮罩');
    assert.equal(m.el.root!.parentNode, body);
    m.close();
});

// ---------- 无遮罩 + footer ----------
test('mask:none：不建遮罩；footer 不传不建节点、传了才建 .dialog-footer', () => {
    const m = createModal({id: 't-none', mask: 'none'});
    m.open({title: '批量转换', body: []});
    assert.equal(m.el.root, m.el.card, '无遮罩时 root 即 card');
    assert.equal(m.el.foot, undefined, 'footer 不传 = 不建节点（D6）');
    assert.equal(anyEl(m.el.card.children).filter((c: any) => c.classList.contains('dialog-footer')).length, 0);

    m.open({title: '批量转换', body: [], footer: [makeNode('button')]});
    assert.ok(m.el.foot, '传了 footer 才建');
    assert.equal(m.el.foot!.classList.contains('dialog-footer'), true);
    assert.equal(anyEl(m.el.card.children).filter((c: any) => c.classList.contains('dialog-footer')).length, 1);

    // 再开一次不给 footer：foot 整块摘掉，不留空行
    m.open({title: '批量转换', body: []});
    assert.equal(m.el.foot, undefined);
    assert.equal(anyEl(m.el.card.children).filter((c: any) => c.classList.contains('dialog-footer')).length, 0);
    m.close();
});

// ---------- fail-fast ----------
test('mask:none + closeOnMaskClick 抛错；两个关闭开关同传也抛错；mask 必填', () => {
    assert.throws(() => createModal({id: 'a', mask: 'none', closeOnMaskClick: true}), /closeOnMaskClick/);
    assert.throws(() => createModal({id: 'b', mask: 'auto', closeOnMaskClick: true, closeOnOutsideClick: true}), /互斥/);
    assert.throws(() => createModal({id: 'c'} as any), /mask/);
});

// ---------- 兄弟遮罩（reuseEl.maskEl） ----------
test('兄弟遮罩：open 摘 hidden、close 加回；点遮罩走 onClose，点卡片不关', () => {
    const card = makeNode('div');
    card.className = 'dialog ai-model-editor hidden';
    const head = makeNode('div');
    head.className = 'dialog-head';
    card.appendChild(head);
    const title = makeNode('span');
    title.className = 'dialog-title';
    card.appendChild(title);
    const bodyEl = makeNode('div');
    bodyEl.className = 'dialog-body';
    card.appendChild(bodyEl);
    const mask = makeNode('div');
    mask.className = 'ai-model-editor-mask hidden';
    body.appendChild(mask);

    let closes = 0;
    const shell = createModal({
        id: 't-sibling', mask: 'auto', closeOnMaskClick: true,
        reuseEl: {card, maskEl: mask, head, title, body: bodyEl},
        onClose: () => { closes++; return true; },
    });
    shell.open({title: '模型账号', body: []});
    assert.equal(card.classList.contains('hidden'), false);
    assert.equal(mask.classList.contains('hidden'), false);

    anyEl(mask).dispatch('pointerdown', mask);
    assert.equal(closes, 1);
    assert.equal(mask.classList.contains('hidden'), true, '关闭后遮罩要收回');
    assert.equal(card.classList.contains('hidden'), true);

    // 复用外壳没给 foot 却传 footer：fail-fast，不静默丢按钮
    shell.open({title: '模型账号', body: []});
    assert.throws(() => shell.open({title: '模型账号', body: [], footer: [makeNode('button')]}), /foot/);
    shell.close();
});

// ---------- 复用：清内容但不动 head ----------
test('复用 open 清空 title/body、head 骨架与既有子节点原样保留', () => {
    const card = makeNode('div');
    const head = makeNode('div');
    head.className = 'dialog-head';
    const stockClose = makeNode('button');
    stockClose.className = 'dialog-close';
    head.appendChild(stockClose);
    card.appendChild(head);
    const title = makeNode('span');
    title.className = 'dialog-title';
    title.classList.add('hidden');
    const bodyEl = makeNode('div');
    card.appendChild(bodyEl);

    const shell = createModal({id: 't-reuse', mask: 'none', reuseEl: {card, head, title, body: bodyEl}});
    const first = makeNode('p');
    shell.open({title: '第一轮', body: [first]});
    assert.equal(title.textContent, '第一轮');
    assert.equal(title.classList.contains('hidden'), false);

    const second = makeNode('p');
    shell.open({title: '第二轮', body: [second]});
    assert.equal(title.textContent, '第二轮');
    assert.equal(bodyEl.children.length, 1, 'body 应被清空后重建');
    assert.equal(bodyEl.children[0], second);
    assert.equal(head.children.length, 1, 'head 不重建：既有关闭按钮仍只有一个');
    assert.equal(head.children[0], stockClose);
    shell.close();
});

// ---------- 重复 open 不重复绑监听 ----------
test('重复 open 不重复绑点遮罩监听（点一次只关一次）', () => {
    const card = makeNode('div');
    const bodyEl = makeNode('div');
    card.appendChild(bodyEl);
    const mask = makeNode('div');
    body.appendChild(mask);
    let closes = 0;
    const shell = createModal({
        id: 't-double', mask: 'auto', closeOnMaskClick: true,
        reuseEl: {card, maskEl: mask, body: bodyEl},
        onClose: () => { closes++; return true; },
    });
    shell.open({body: []});
    shell.open({body: []});
    shell.open({body: []});
    anyEl(mask).dispatch('pointerdown', mask);
    assert.equal(closes, 1, '监听在装配时绑一次，不能随 open 叠加');
    shell.close();
});

// ---------- onClose 返回值语义（D7） ----------
test('onClose 返回 false：Esc 让路（不关、透传下层），X 按钮不关，点遮罩照关', () => {
    // Esc：overlay-stack 收到 false 会把这一层当「让路」
    let blocks = 0;
    const escModal = createModal({
        id: 't-esc', mask: 'auto', closeOnMaskClick: true,
        onClose: () => { blocks++; return false; },
    });
    escModal.open({title: '运行中', body: []});
    const before = overlayStack.size();
    assert.ok(before >= 1);
    overlayStack.dispatchEscape(fakeKey());
    assert.equal(blocks, 1, 'Esc 应先问 onClose');
    assert.equal(escModal.el.root!.parentNode, body, '返回 false 时不关（让路下层）');
    escModal.close();

    // X 按钮：false = 不关（batch-convert 运行期）
    const btnModal = createModal({
        id: 't-btn', mask: 'auto', closeOnMaskClick: true,
        onClose: () => false,
    });
    btnModal.open({title: '运行中', body: []});
    const closeBtn = anyEl(btnModal.el.head.children).find((c: any) => c.classList.contains('dialog-close'));
    anyEl(closeBtn).dispatch('click', closeBtn);
    assert.equal(btnModal.el.root!.parentNode, body, 'X 按钮被 onClose 拦住');

    // 点遮罩：false 也照关（与外点语义一致，D7 —— 让路会让人以为点击失灵）
    anyEl(btnModal.el.root).dispatch('pointerdown', btnModal.el.root);
    assert.equal(btnModal.el.root!.parentNode, null, '点遮罩不看返回值');
});

// ---------- initialFocus ----------
test('initialFocus：open 后聚焦（元素或 card 内选择器）', async () => {
    const input = makeNode('input');
    const m = createModal({id: 't-focus', mask: 'none', initialFocus: input});
    m.open({title: 'x', body: [input]});
    await tick();
    assert.equal(input.focused, true);

    const inner = makeNode('input');
    inner.className = 'name-input';
    const m2 = createModal({id: 't-focus-2', mask: 'none', initialFocus: '.name-input'});
    m2.open({title: 'x', body: [inner]});
    await tick();
    assert.equal(inner.focused, true);
    m.close();
    m2.close();
});

// ---------- close 幂等 ----------
test('close() 幂等：重复调用不重复摘 DOM、不重复动栈', () => {
    const m = openModal({id: 't-idem', mask: 'auto'}, {title: 'x', body: []});
    const root = m.el.root!;
    let removed = 0;
    const realRemove = root.remove;
    root.remove = () => { removed++; realRemove(); };
    const sizeAfterOpen = overlayStack.size();
    m.close();
    m.close();
    m.close();
    assert.equal(removed, 1);
    assert.equal(overlayStack.size(), sizeAfterOpen - 1);
    assert.equal(overlayStack.has('t-idem'), false);
});

// ---------- 动态外壳关闭后重开：必须重新挂载 ----------
test('动态外壳关闭后再 open 要重新挂回 body（mounted 复位回归）', () => {
    const m = createModal({id: 't-reopen', mask: 'auto'});
    m.open({title: '第一轮', body: []});
    const root = m.el.root!;
    assert.equal(root.parentNode, body);
    m.close();
    assert.equal(root.parentNode, null, '关闭后整棵摘掉');
    m.open({title: '第二轮', body: []});
    assert.equal(root.parentNode, body, '重开必须重新挂载，否则是「栈里有层、文档里没节点」的幽灵弹窗');
    assert.equal(m.el.title!.textContent, '第二轮');
    assert.equal(overlayStack.has('t-reopen'), true);
    m.close();
    assert.equal(overlayStack.has('t-reopen'), false);
});

// ---------- 复用 + root 即遮罩（#ai-dialog 形态） ----------
test('复用 + root 即遮罩：点 root 空白处关闭，点卡片不关，关闭时 root 与 card 一起 hidden', () => {
    const root = makeNode('div');
    root.className = 'ai-dialog hidden';
    const card = makeNode('div');
    card.className = 'ai-dialog-card';
    const bodyEl = makeNode('div');
    card.appendChild(bodyEl);
    root.appendChild(card);
    body.appendChild(root);

    let closes = 0;
    const shell = createModal({
        id: 't-nested', mask: 'auto', closeOnMaskClick: true,
        reuseEl: {root, card, body: bodyEl},
        onClose: () => { closes++; return true; },
    });
    shell.open({body: []});
    assert.equal(root.classList.contains('hidden'), false);
    root.dispatch('pointerdown', card);
    assert.equal(closes, 0, '点到卡片子树不算点遮罩');
    root.dispatch('pointerdown', root);
    assert.equal(closes, 1, '点遮罩空白处关闭');
    assert.equal(root.classList.contains('hidden'), true);
    assert.equal(card.classList.contains('hidden'), true);
    // 复用不搬 DOM：root 仍在原来的父节点（body）上
    assert.equal(root.parentNode, body);
    shell.close();
});

// ---------- 复用打开时清拖拽残留 ----------
test('复用 open 清掉上次拖拽留下的内联 left/top/transform', () => {
    const card = makeNode('div');
    card.className = 'dialog';
    card.style.left = '120px';
    card.style.top = '40px';
    card.style.transform = 'none';
    const bodyEl = makeNode('div');
    card.appendChild(bodyEl);
    const shell = createModal({id: 't-residue', mask: 'none', keepContent: true, reuseEl: {card, body: bodyEl}});
    shell.open({body: []});
    assert.equal(card.style.left, '');
    assert.equal(card.style.top, '');
    assert.equal(card.style.transform, '');
    shell.close();
});

// ---------- showClose: false（调用方自带关闭按钮） ----------
test('showClose:false 不建 .dialog-close（orchestration 自带 .orch-icon-btn）', () => {
    const m = openModal({id: 't-noclose', mask: 'auto'}, {title: 'x', showClose: false, body: []});
    const hasClose = anyEl(m.el.head!.children).some((c: any) => c.classList.contains('dialog-close'));
    assert.equal(hasClose, false);
    m.close();
    const m2 = openModal({id: 't-close', mask: 'auto'}, {title: 'x', body: []});
    const hasClose2 = anyEl(m2.el.head!.children).some((c: any) => c.classList.contains('dialog-close'));
    assert.equal(hasClose2, true, '默认仍建关闭按钮');
    m2.close();
});
