// ai-interrupt-banner.test.ts：中断回合横幅的行为测试（AP-4a 拆出的 chat/ai-interrupt-banner.ts）。
// 覆盖三件容易悄悄坏掉的事：① 残留标记只消费一次（清了必须落盘，否则下次启动重复弹）；
// ② 横幅显隐态 _interruptNotice 的置位 / 清除；③ 两个按钮真的接到 deps 回调。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAIInterruptBanner, AI_INTERRUPT_RESUME_PROMPT} from '../../../src/ai/chat/ai-interrupt-banner.ts';

/** 极简 DOM 桩：只实现横幅用到的 createElement / append / dataset / classList / 事件。 */
function makeDom() {
    const created = [];
    /** 造一个元素节点，记下监听器供测试触发。 */
    // 桩节点带 parent/click 等探针字段，形状对不上 lib.dom → 按 any 视图使用
    const node: any = (tag: any) => {
        const el: any = {
            tag,
            children: [],
            attrs: {},
            dataset: {},
            listeners: {},
            className: '',
            textContent: '',
            innerHTML: '',
            classList: {add: (name) => { el.className = (el.className + ' ' + name).trim(); }},
            append(...kids) { for (const kid of kids) el.appendChild(kid); },
            appendChild(kid) { kid.parent = el; el.children.push(kid); },
            setAttribute(name, value) { el.attrs[name] = value; },
            addEventListener(type, fn) { (el.listeners[type] = el.listeners[type] || []).push(fn); },
            remove() {
                const at = el.parent ? el.parent.children.indexOf(el) : -1;
                if (at >= 0) el.parent.children.splice(at, 1);
            },
            click() { for (const fn of el.listeners.click || []) fn({target: el}); },
        };
        created.push(el);
        return el;
    };
    // 桩 document 的 createElement 返回假节点，签名对不上 lib.dom 的重载
    globalThis.document = {createElement: node} as any;
    return {created, host: node('div'), find: (cls) => created.find((el) => el.className.split(' ').includes(cls))};
}

/** 造一个已换装的 host/deps 组合。 */
function setup() {
    const dom = makeDom();
    const persisted = [];
    const resumed = [];
    const mod = createAIInterruptBanner({
        persistSessions: () => persisted.push(1),
        resumeInterruptedTurn: (session) => { resumed.push(session); },
    });
    return {dom, persisted, resumed, mod};
}

test('无残留标记也无显隐态：不渲染、不落盘', () => {
    const {dom, persisted, mod} = setup();
    const session: any = {};
    mod.appendInterruptedTurnNotice(dom.host, session);
    assert.equal(dom.host.children.length, 0);
    assert.equal(persisted.length, 0, '没有残留标记时不该 persistSessions');
    assert.equal(session._interruptNotice, undefined);
});

test('进程强杀残留 turnInFlight：消费标记、置显隐态、落盘一次并挂横幅', () => {
    const {dom, persisted, mod} = setup();
    const session: any = {turnInFlight: true};
    mod.appendInterruptedTurnNotice(dom.host, session);
    assert.equal(session.turnInFlight, false, '检测到即清持久标记（本次启动只提示一次）');
    assert.equal(session._interruptNotice, true);
    assert.equal(persisted.length, 1, '清标记必须落盘，否则下次启动还会弹');
    assert.equal(dom.host.children.length, 1);
    assert.match(dom.host.children[0].className, /ai-interrupt-bar/);
});

test('显隐态仍在（无新残留）：只画横幅，不再落盘', () => {
    const {dom, persisted, mod} = setup();
    const session = {turnInFlight: false, _interruptNotice: true};
    mod.appendInterruptedTurnNotice(dom.host, session);
    assert.equal(persisted.length, 0, '每次重绘都落盘会把写队列打满');
    assert.equal(dom.host.children.length, 1);
    assert.match(dom.host.children[0].className, /ai-interrupt-bar/);
});

test('懒加载占位会话（_stub）跳过：正文还没读上来，不能凭空报中断', () => {
    const {dom, persisted, mod} = setup();
    const session = {_stub: true, turnInFlight: true};
    mod.appendInterruptedTurnNotice(dom.host, session);
    assert.equal(dom.host.children.length, 0);
    assert.equal(persisted.length, 0);
    assert.equal(session.turnInFlight, true, '跳过时不许消费标记');
});

test('host / session 缺失时不抛（渲染时机没有宿主）', () => {
    const {mod} = setup();
    assert.doesNotThrow(() => mod.appendInterruptedTurnNotice(null, {turnInFlight: true}));
    assert.doesNotThrow(() => mod.appendInterruptedTurnNotice(makeDom().host, null));
});

test('「继续回合」交给宿主回调（忙判定 / 重绘 / 失败提示都在宿主）', () => {
    const {dom, resumed, mod} = setup();
    const session = {_interruptNotice: true};
    mod.appendInterruptedTurnNotice(dom.host, session);
    const resume = dom.find('ai-interrupt-resume');
    assert.ok(resume, '找不到「继续回合」按钮');
    resume.click();
    assert.deepEqual(resumed, [session]);
    assert.equal(resume.textContent, '继续回合');
});

test('「忽略」只清显隐态并从宿主摘掉横幅', () => {
    const {dom, mod} = setup();
    const session = {_interruptNotice: true};
    mod.appendInterruptedTurnNotice(dom.host, session);
    const dismiss = dom.find('ai-interrupt-dismiss');
    assert.ok(dismiss, '找不到忽略按钮');
    assert.equal(dismiss.attrs['aria-label'], '忽略');
    dismiss.click();
    assert.equal(session._interruptNotice, false);
    assert.equal(dom.host.children.length, 0);
});

test('横幅文案说清「发生了什么」，续跑话术要求不重复已完成的工作', () => {
    // 用户看到的是横幅正文，不是 PROMPT 常量：断言渲染出来的那句话（常量断言等于自证）
    const {dom, mod} = setup();
    mod.appendInterruptedTurnNotice(dom.host, {turnInFlight: true});
    const text = dom.find('ai-interrupt-text') || dom.host.children[0].find((el) =>
        String(el.className).includes('text'));
    assert.ok(text && /强制关闭/.test(text.textContent), '横幅要说明「应用被强制关闭」这个事实');
    assert.ok(text && /中断/.test(text.textContent), '要指明回合中断在这里');
    // 常量的作用是喂给下一次请求：要求模型从中断处继续、别重跑已完成步骤
    assert.match(AI_INTERRUPT_RESUME_PROMPT, /中断/);
    assert.match(AI_INTERRUPT_RESUME_PROMPT, /不要重复已完成的工作/);
});

import {storeCompactPause, readCompactPause} from '../../../src/ai/chat/ai-compact-pause.ts';

test('上下文暂停只在本人确认且归档释放写权后续跑，重复点击不能重发', async () => {
    const dom = makeDom();
    const goal = {role:'user',content:'保留目标'};
    const session: any = {id:'a',round:1,messages:[goal,{role:'tool', status:'done'}]};
    storeCompactPause(session);
    let job: any;
    let calls = 0;
    const banner = createAIInterruptBanner({
        persistSessions() {}, resumeInterruptedTurn() { assert.fail(); },
        compact: {
            active: () => true, model() {}, failure() { assert.fail(); },
            compact(options) { job = options; return true; },
            async start(s, text, opts) {
                calls++;
                assert.equal(s, session);
                assert.equal(text.includes(goal.content), false);
                assert.deepEqual(opts.compactProof.pins,[goal]);
                return {ok:true};
            },
            resumeQueue() {},
        },
    });
    banner.appendInterruptedTurnNotice(dom.host,session);
    dom.created.find(el => el.textContent === '压缩后继续').click();
    assert.equal(calls,0);
    session.messages.shift();
    job.onPublish([goal]);
    assert.equal(calls,0);
    job.onReleased();
    job.onReleased();
    assert.equal(calls,1);
    session.messages.push({role:'user',content:'新消息'});
    assert.equal(readCompactPause(session),null);
});
