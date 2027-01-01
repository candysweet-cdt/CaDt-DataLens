// 转录区增量执行器的行为契约（B2）。
//
// 用最小 fake DOM 覆盖：保留 / 重建 / 追加的节点身份、外壳与窗口签名失效、
// 操作栏局部重刷、工具卡落点接管、以及「执行器是同步布尔接口」这条硬约束（M2）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createTranscriptIncremental, shouldRebuildBeforeToolCard} from '../../src/ai/chat/ai-transcript-incremental.ts';

class FakeNode {
    nodeType = 1;
    className: string;
    dataset: Record<string, string> = {};
    childNodes: any[] = [];
    parentNode: any = null;

    constructor(className = '') {
        this.className = className;
    }

    get nextSibling(): any {
        if (!this.parentNode) return null;
        const siblings = this.parentNode.childNodes;
        const at = siblings.indexOf(this);
        return at >= 0 && at + 1 < siblings.length ? siblings[at + 1] : null;
    }

    appendChild(child: any): any {
        return this.insertBefore(child, null);
    }

    insertBefore(child: any, ref: any): any {
        if (child && child.isFragment) {
            const kids = child.childNodes.slice();
            child.childNodes.length = 0;
            for (const kid of kids) this.insertBefore(kid, ref);
            return child;
        }
        if (child.parentNode) child.parentNode.removeChild(child);
        const at = ref ? this.childNodes.indexOf(ref) : this.childNodes.length;
        this.childNodes.splice(at < 0 ? this.childNodes.length : at, 0, child);
        child.parentNode = this;
        return child;
    }

    removeChild(child: any): any {
        const at = this.childNodes.indexOf(child);
        if (at >= 0) this.childNodes.splice(at, 1);
        child.parentNode = null;
        return child;
    }

    querySelectorAll(selector: string): any[] {
        const cls = selector.replace(/^\./, '');
        const out: any[] = [];
        const walk = (node: any) => {
            for (const child of node.childNodes) {
                if (!child || child.nodeType !== 1) continue;
                if ((' ' + child.className + ' ').includes(' ' + cls + ' ')) out.push(child);
                walk(child);
            }
        };
        walk(this);
        return out;
    }

    querySelector(selector: string): any {
        const all = this.querySelectorAll(selector);
        return all.length ? all[0] : null;
    }
}

class FakeFragment {
    isFragment = true;
    childNodes: any[] = [];
    appendChild(child: any): any {
        child.parentNode = this;
        this.childNodes.push(child);
        return child;
    }
    removeChild(child: any): any {
        const at = this.childNodes.indexOf(child);
        if (at >= 0) this.childNodes.splice(at, 1);
        child.parentNode = null;
        return child;
    }
}

type FakeMessage = {role: string; ts: number; content: string; status?: string; steer?: boolean};

function user(ts: number, content = '问题'): FakeMessage {
    return {role: 'user', ts, content};
}

function assistant(ts: number, content = ''): FakeMessage {
    return {role: 'assistant', ts, content, status: 'done'};
}

function makeGroup(userMsg: any, items: any[]) {
    return {user: userMsg, startIndex: 0, items: items.map((message, i) => ({message, index: i}))};
}

/** 假渲染画出来的「内容指纹」：等价性用例靠它比较增量与全量结果。 */
function drawnLabel(group: any): string {
    const items = Array.isArray(group && group.items) ? group.items : [];
    const lens = items.map((it: any) => String((it && it.message && it.message.content) || '').length).join('.');
    const userLen = group && group.user ? String(group.user.content || '').length : 'g';
    return userLen + '|' + lens;
}

function createHarness() {
    const host = new FakeNode('ai-messages');
    const bar = new FakeNode('ai-streaming-bar');
    const rendered: any[] = [];
    const state = {live: null as any, lastAssistant: 0, refreshCalls: 0, failRender: false};

    const engine = createTranscriptIncremental({
        renderTurn: (group: any, session: any, isLast: boolean, parent: any) => {
            if (state.failRender) throw new Error('render boom');
            const turn = new FakeNode('ai-turn');
            turn.dataset.key = String(group.user ? group.user.ts : 'g');
            turn.dataset.drawn = drawnLabel(group);
            turn.appendChild(new FakeNode('ai-msg user'));
            if (group.user) turn.appendChild(new FakeNode('ai-process-body'));
            parent.appendChild(turn);
            rendered.push({group, isLast});
        },
        streamOf: () => state.live,
        settings: () => ({}),
        sidecarStateOf: () => null,
        lastAssistantIndex: () => state.lastAssistant,
        refreshActions: () => {
            state.refreshCalls++;
        },
        createFragment: () => new FakeFragment(),
        createChain: () => new FakeNode('ai-chain'),
    });

    function fullRender(session: any, groups: any[]) {
        const nodesByIndex: any[][] = [];
        groups.forEach((group, index) => {
            const fragment = new FakeFragment();
            engineRenderTurn(engine as any, group, session, index === groups.length - 1, fragment);
            const nodes = fragment.childNodes.slice();
            host.appendChild(fragment);
            assert.equal(fragment.childNodes.length, 0, 'fragment 应被 append 掏空');
            nodesByIndex.push(nodes);
        });
        // 全量渲染的落点顺序：轮次在前，流式状态条在后（执行器按后缀找插入点）。
        host.appendChild(bar);
        return nodesByIndex;
    }

    // 复用执行器内部的 renderTurn 桩：注册阶段等价于视图把每轮画进 fragment 再挂载。
    function engineRenderTurn(_engine: any, group: any, session: any, isLast: boolean, parent: any) {
        const turn = new FakeNode('ai-turn');
        turn.dataset.key = String(group.user ? group.user.ts : 'g');
        turn.dataset.drawn = drawnLabel(group);
        turn.appendChild(new FakeNode('ai-msg user'));
        if (group.user) turn.appendChild(new FakeNode('ai-process-body'));
        parent.appendChild(turn);
        rendered.push({group, isLast});
    }

    function register(session: any, groups: any[]) {
        const nodesByIndex = fullRender(session, groups);
        engine.register(host, session, groups, {start: 0}, nodesByIndex);
        return nodesByIndex;
    }

    return {host, bar, engine, state, rendered, register};
}

function sessionOf(id = 's1'): any {
    return {id, messages: [] as any[]};
}

test('回收线向上下各留两屏，锚点仍取屏内首轮，跨边界轮次完整保留', () => {
    const h = createHarness();
    const session = sessionOf();
    const groups = Array.from({length:9}, (_, i) => makeGroup(user(i), [assistant(i)]));
    const nodes = h.register(session, groups);
    const host = Object.assign(h.host, {clientHeight:100, getBoundingClientRect:() => ({top:0,bottom:100})});
    nodes.forEach(([node], i) => {
        const top = (i-4)*100 - 10;
        node.getBoundingClientRect = () => ({top,bottom:top+100,height:100});
    });
    const visible = h.engine.visibleTurns(host as any);
    const keep = h.engine.visibleTurns(host as any, 2);
    assert.deepEqual([visible.start,visible.end], [8,12]);
    assert.deepEqual([keep.start,keep.end], [4,16]);
    assert.equal(keep.anchor, nodes[4][0]);
    assert.equal(keep.top, -10);
    for (const i of [4,5]) nodes[i][0].getBoundingClientRect = () => ({top:0,bottom:0,height:0});
    assert.equal(h.engine.visibleTurns(host as any, 2), null, '没有可见锚点时不应以屏外节点补偿');
});

test('未变化：全部保留，不重画任何轮（节点身份不变）', () => {
    const h = createHarness();
    const session = sessionOf();
    const u1 = user(1);
    const a1 = assistant(2, '答');
    const u2 = user(3);
    const groups = [makeGroup(u1, [a1]), makeGroup(u2, [])];
    session.messages = [u1, a1, u2];
    const nodes = h.register(session, groups);
    const turn0 = nodes[0][0];
    const turn1 = nodes[1][0];
    const before = h.rendered.length;

    const ok = h.engine.tryApply(h.host, session, groups, {
        start: 0,
    });

    assert.equal(ok, true);
    assert.equal(typeof ok, 'boolean', '执行器必须是同步布尔接口（M2）');
    assert.equal(h.rendered.length, before, '未变化不应触发任何渲染');
    assert.equal(h.host.childNodes[0], turn0, '保留轮的节点身份必须稳定');
    assert.equal(h.host.childNodes[1], turn1);
});

test('轮内字段变化：只重建该轮，其余轮节点身份保留', () => {
    const h = createHarness();
    const session = sessionOf();
    const u1 = user(1);
    const a1 = assistant(2, '答');
    const u2 = user(3);
    const a2 = assistant(4, '答二');
    const groups = [makeGroup(u1, [a1]), makeGroup(u2, [a2])];
    session.messages = [u1, a1, u2, a2];
    const nodes = h.register(session, groups);
    const oldTurn0 = nodes[0][0];
    const keepTurn1 = nodes[1][0];

    // 同一个对象被原地修改（流式正文增长）。
    a1.content = '答，且更长';
    const ok = h.engine.tryApply(h.host, session, groups, {
        start: 0,
    });

    assert.equal(ok, true);
    assert.equal(oldTurn0.parentNode, null, '被重建轮的旧节点必须移除');
    assert.notEqual(h.host.childNodes[0], oldTurn0, '重建轮应换成新节点');
    assert.equal(h.host.childNodes[1], keepTurn1, '未变化轮必须复用原节点');
    assert.equal(h.host.childNodes[2], h.bar, '后缀状态条位置不变');
});

test('尾部追加新轮：插在状态条之前，顺序正确', () => {
    const h = createHarness();
    const session = sessionOf();
    const u1 = user(1);
    const a1 = assistant(2, '答');
    const groups = [makeGroup(u1, [a1])];
    session.messages = [u1, a1];
    const nodes = h.register(session, groups);
    const turn0 = nodes[0][0];

    const u2 = user(3);
    const a2 = assistant(4, '答二');
    const nextGroups = [makeGroup(u1, [a1]), makeGroup(u2, [a2])];
    session.messages = [u1, a1, u2, a2];
    const ok = h.engine.tryApply(h.host, session, nextGroups, {
        start: 0,
    });

    assert.equal(ok, true);
    assert.equal(h.host.childNodes[0], turn0);
    assert.equal(h.host.childNodes.length, 3, '两轮 + 状态条');
    assert.equal(h.host.childNodes[2], h.bar, '新轮必须落在状态条之前');
});

test('外壳变化不再作废轮次登记：归档卡 / 状态条由视图单独增删（B5）', () => {
    const h = createHarness();
    const session = sessionOf();
    const u1 = user(1);
    const groups = [makeGroup(u1, [])];
    h.register(session, groups);

    // 归档条数 / 展开态变化只影响外壳签名；执行器只看会话与窗口起点。
    session.archived = [assistant(1, '旧')];
    assert.notEqual(h.engine.archiveSignature(session), h.engine.archiveSignature(sessionOf()));
    assert.equal(h.engine.shellSignature(session, 0), h.engine.shellSignature(sessionOf(), 0));
    const sig = h.engine.archiveSignature(session);
    for (let n = 0; n < 10; n++) session.messages.push({role: 'assistant', content: 'new'});
    assert.equal(h.engine.archiveSignature(session), sig, '不变的归档在追加十条新消息后仍同一代');
    assert.equal(h.engine.tryApply(h.host, session, groups, {start: 0}), true, '外壳变化不应让轮次回退全量');
});

import {storeCompactPause, clearCompactPause} from '../../src/ai/chat/ai-compact-pause.ts';

test('租约释放后挂起恢复凭据，增量重绘必须刷新横幅', () => {
    const {engine} = createHarness();
    const session = sessionOf();
    const before = engine.shellSignature(session, 0);
    storeCompactPause(session);
    assert.notEqual(engine.shellSignature(session, 0), before);
    clearCompactPause(session);
    assert.equal(engine.shellSignature(session, 0), before);
});

test('整轮前移只移除过期节点，保留重叠区身份、后缀和后续追加能力', () => {
    const h = createHarness();
    const session = sessionOf();
    const groups = [1, 3, 5, 7].map(i => makeGroup(user(i), [assistant(i + 1)]));
    session.messages = groups.flatMap(g => [g.user, g.items[0].message]);
    const nodes = h.register(session, groups.slice(0, 3));
    const before = h.rendered.length;
    assert.equal(h.engine.tryApply(h.host, session, groups.slice(2), {start:4}), true);
    assert.equal(h.rendered.length, before + 1);
    assert.equal(nodes[0][0].parentNode, null);
    assert.equal(nodes[1][0].parentNode, null);
    assert.equal(h.engine.firstNode(h.host), nodes[2][0]);
    const newest = h.engine.lastNode(h.host);
    assert.equal(newest.nextSibling, h.bar);
    assert.equal(h.engine.tryApply(h.host, session, groups.slice(3), {start:6}), true);
    assert.equal(h.engine.firstNode(h.host), newest);
    assert.equal(h.host.childNodes.length, 2);
    assert.equal(h.rendered.length, before + 1);
});

test('双向换页只替换两端，历史末轮不接管真实流式工具卡，返回尾页恢复最后一轮', () => {
    const h = createHarness();
    const session = sessionOf();
    const groups = [1,2,3,4,5].map(i => makeGroup(user(i), []));
    session.messages = groups.map(item => item.user);
    h.state.live = {startedAt: 123};
    const nodes = h.register(session, groups.slice(2));
    h.engine.register(h.host, session, groups.slice(2), {start:2}, nodes);
    assert.ok(h.engine.tryApply(h.host, session, groups.slice(0,3), {start:0, end:3}));
    assert.deepEqual(h.host.childNodes.map(n => n.dataset.key), ['1','2','3',undefined]);
    assert.equal(h.host.childNodes[2], nodes[0][0]);
    assert.equal(nodes[2][0].parentNode, null);
    assert.ok(h.rendered.slice(3).every(row => !row.isLast));
    const tool = new FakeNode('ai-msg tool');
    assert.ok(h.engine.placeToolCard(h.host, session, tool, 4));
    assert.equal(tool.parentNode, null);
    assert.ok(h.engine.tryApply(h.host, session, groups.slice(2), {start:2}));
    assert.deepEqual(h.host.childNodes.map(n => n.dataset.key), ['3','4','5',undefined]);
    assert.equal(h.host.childNodes[0], nodes[0][0]);
    assert.equal(h.rendered.at(-1).isLast, true);
    assert.ok(h.engine.placeToolCard(h.host, session, tool, 4));
    assert.ok(tool.parentNode);
});

test('窗口起点落在轮中、保留轮身份错位或旧节点失联时不做部分删除', () => {
    for (const mode of ['partial','mismatch','detached']) {
        const h = createHarness();
        const session = sessionOf();
        const groups = [makeGroup(user(1), [assistant(2)]), makeGroup(user(3), [])];
        const nodes = h.register(session, groups);
        if (mode === 'detached') h.host.removeChild(nodes[1][0]);
        const next = mode === 'mismatch' ? [makeGroup(user(4), [])] : groups.slice(1);
        assert.equal(h.engine.tryApply(h.host, session, next, {start:mode === 'partial' ? 1 : 2}), false);
        assert.equal(nodes[0][0].parentNode, h.host);
        assert.equal(h.engine.firstNode(h.host), null);
    }
});

test('会话切换与窗口起点越界：拒绝增量', () => {
    const h = createHarness();
    const session = sessionOf('s1');
    const u1 = user(1);
    const groups = [makeGroup(u1, [])];
    h.register(session, groups);

    const other = sessionOf('s2');
    assert.equal(h.engine.tryApply(h.host, other, groups, {start: 0}), false);

    h.register(session, groups);
    assert.equal(h.engine.tryApply(h.host, session, groups, {start: 3}), false);
});

test('结构回退（中间插入 / 删除）：返回 false 交全量', () => {
    const h = createHarness();
    const session = sessionOf();
    const u1 = user(1);
    const a1 = assistant(2, '答');
    const a2 = assistant(3, '答二');
    const groups = [makeGroup(u1, [a1, a2])];
    session.messages = [u1, a1, a2];
    h.register(session, groups);

    const steer = {...user(4, '补充'), steer: true};
    const inserted = [makeGroup(u1, [a1, steer, a2])];
    assert.equal(h.engine.tryApply(h.host, session, inserted, {
        start: 0,
    }), false);
});

test('操作栏敏感状态变化：只重刷操作行，不重建轮次', () => {
    const h = createHarness();
    const session = sessionOf();
    const u1 = user(1);
    const a1 = assistant(2, '答');
    const groups = [makeGroup(u1, [a1])];
    session.messages = [u1, a1];
    const nodes = h.register(session, groups);
    const turn0 = nodes[0][0];

    h.state.lastAssistant = 1;
    const ok = h.engine.tryApply(h.host, session, groups, {
        start: 0,
    });

    assert.equal(ok, true);
    assert.equal(h.host.childNodes[0], turn0, '正文节点不应因操作栏状态变化被重建');
    assert.equal(h.state.refreshCalls, 1, '操作栏应重刷一次');
});

test('上滑加载更早：前插的历史轮并进登记，下一次重绘全部保留', () => {
    const h = createHarness();
    const session = sessionOf();
    const u2 = user(5);
    const a2 = assistant(6, '二');
    const u3 = user(7);
    const groups = [makeGroup(u2, [a2]), makeGroup(u3, [])];
    session.messages = [u2, a2, u3];
    const nodes = h.register(session, groups);
    const keep2 = nodes[0][0];
    const keep3 = nodes[1][0];
    // 起点先抬到 5（模拟已加载一部分历史）。
    h.engine.register(h.host, session, groups, {start: 5}, nodes);

    const u1 = user(1);
    const a1 = assistant(2, '一');
    const earlier = [makeGroup(u1, [a1])];
    const prependFragment = new FakeFragment();
    prependFragment.appendChild(new FakeNode('ai-turn'));
    const prependNodes = [prependFragment.childNodes.slice()];
    h.host.insertBefore(prependFragment, h.host.childNodes[0]);
    assert.equal(h.engine.prepend(h.host, session, earlier, prependNodes, 0), true);

    const nextGroups = [makeGroup(u1, [a1]), makeGroup(u2, [a2]), makeGroup(u3, [])];
    session.messages = [u1, a1, u2, a2, u3];
    const before = h.rendered.length;
    const ok = h.engine.tryApply(h.host, session, nextGroups, {
        start: 0,
    });

    assert.equal(ok, true, '前插后下一次重绘应能继续增量');
    assert.equal(h.rendered.length, before, '全部保留时不应重画');
    assert.equal(h.host.childNodes[1], keep2);
    assert.equal(h.host.childNodes[2], keep3);
});

test('工具卡落点：有登记时挂进活跃轮的过程折叠体，无登记不接管', () => {
    const h = createHarness();
    const session = sessionOf();
    const u1 = user(1);
    const a1 = assistant(2, '答');
    const groups = [makeGroup(u1, [a1])];
    session.messages = [u1, a1];
    const nodes = h.register(session, groups);
    const turnNode = nodes[0][0];
    const body = turnNode.querySelectorAll('.ai-process-body')[0];

    // 工具消息是刚推入的最新一条：索引必须等于 messages.length - 1 才接管。
    session.messages.push({role: 'tool', ts: 3, content: 'result'});
    const wrap = new FakeNode('ai-msg tool');
    assert.equal(h.engine.placeToolCard(h.host, session, wrap, session.messages.length - 2), false, '非最新消息不接管');
    assert.equal(h.engine.placeToolCard(h.host, session, wrap, session.messages.length - 1), true);
    // 工具卡进的是「步骤链」容器（.ai-chain），链挂在折叠体里——引用块样式的竖线画在链上，
    // 所以卡必须落在链内，散在 body 上就成了「链外孤卡」。
    assert.equal(wrap.parentNode && wrap.parentNode.className, 'ai-chain', '工具卡应挂进步骤链');
    assert.equal(wrap.parentNode.parentNode, body, '步骤链应挂进本轮折叠体（S1）');

    // 重建该轮后，旧折叠体连同其中的工具卡一起被换掉，宿主树里不会留下重复卡。
    a1.content = '答（更新）';
    const nextGroups = [makeGroup(u1, [a1])];
    assert.equal(h.engine.tryApply(h.host, session, nextGroups, {
        start: 0,
    }), true);
    const newTurn = h.host.childNodes[0];
    assert.notEqual(newTurn, turnNode, '旧轮节点应被替换');
    assert.equal(h.host.querySelectorAll('.ai-msg.tool').length, 0, '宿主树里不应残留旧工具卡');

    // 无登记宿主（支线 / 开关关闭）：不接管，由调用方走原落点。
    const otherHost = new FakeNode('ai-messages');
    otherHost.appendChild(new FakeNode('ai-streaming-bar'));
    assert.equal(h.engine.placeToolCard(otherHost, session, new FakeNode('ai-msg tool'), session.messages.length - 1), false);
});

test('工具卡落点：折叠体末尾是中间回复时另起一条步骤链（与整轮渲染分组口径一致）', () => {
    const h = createHarness();
    const session = sessionOf();
    const u1 = user(1);
    const a1 = assistant(2, '答');
    session.messages = [u1, a1];
    const nodes = h.register(session, [makeGroup(u1, [a1])]);
    const body = nodes[0][0].querySelectorAll('.ai-process-body')[0];
    // 过程体末尾先放一条中间回复：新工具卡不能直接挂在 body 上（否则重绘后被收进链里会跳位）。
    const text = new FakeNode('ai-msg assistant');
    body.appendChild(text);

    session.messages.push({role: 'tool', ts: 3, content: 'result'});
    const wrap = new FakeNode('ai-msg tool');
    assert.equal(h.engine.placeToolCard(h.host, session, wrap, session.messages.length - 1), true);
    assert.equal(wrap.parentNode && wrap.parentNode.className, 'ai-chain', '新工具卡要进步骤链');
    assert.equal(wrap.parentNode.parentNode, body, '新链挂在过程体里');
    assert.equal(body.childNodes[body.childNodes.length - 1], wrap.parentNode, '新链追加在末尾');
    assert.equal(text.parentNode, body, '中间回复留在链外');
});

test('工具卡落点：折叠体没预建时落回顶层并清登记，下一次重绘走全量', () => {
    const h = createHarness();
    const session = sessionOf();
    // 无轮首残段的轮没有过程折叠体（fake renderTurn 只在有 user 时建 body）
    const orphan = {user: null, startIndex: 0, items: [{message: assistant(1, '残段'), index: 0}]};
    const groups = [orphan];
    session.messages = [assistant(1, '残段')];
    h.register(session, groups);

    session.messages.push({role: 'tool', ts: 2, content: 'result'});
    const wrap = new FakeNode('ai-msg tool');
    assert.equal(h.engine.placeToolCard(h.host, session, wrap, session.messages.length - 1), true);
    assert.equal(wrap.parentNode, h.host, '折叠体缺失时落回顶层');
    // 登记已清：下一次重绘拒绝增量，由全量重建把卡放进正确归属。
    assert.equal(h.engine.tryApply(h.host, session, groups, {
        start: 0,
    }), false);
});

test('登记失效自检：节点被外部移除 / 断开时拒绝增量', () => {
    const h = createHarness();
    const session = sessionOf();
    const u1 = user(1);
    const groups = [makeGroup(u1, [])];
    const nodes = h.register(session, groups);
    nodes[0][0].parentNode.removeChild(nodes[0][0]);

    assert.equal(h.engine.tryApply(h.host, session, groups, {
        start: 0,
    }), false, '宿主管辖被外部改动时必须回退全量');
});

test('重建抛错：清登记并返回 false，异常不吞（E7）', () => {
    const h = createHarness();
    const session = sessionOf();
    const u1 = user(1);
    const a1 = assistant(2, '答');
    const groups = [makeGroup(u1, [a1])];
    session.messages = [u1, a1];
    h.register(session, groups);

    a1.content = '答（更新）';
    h.state.failRender = true;
    const origWarn = console.warn;
    const warned: any[] = [];
    console.warn = (...args: any[]) => warned.push(args);
    try {
        assert.equal(h.engine.tryApply(h.host, session, groups, {start: 0}), false);
    } finally {
        console.warn = origWarn;
        h.state.failRender = false;
    }
    assert.equal(warned.length, 1, '异常必须通过 console.warn 可见（测试路径走 stderr）');
    // 登记已清：即使恢复渲染，也必须回退全量。
    assert.equal(h.engine.tryApply(h.host, session, groups, {
        start: 0,
    }), false);
});

test('首 / 末轮节点：外壳增量据此摆放前后缀（B5）', () => {
    const h = createHarness();
    const session = sessionOf();
    const u1 = user(1);
    const u2 = user(3);
    const groups = [makeGroup(u1, []), makeGroup(u2, [])];
    session.messages = [u1, u2];
    const nodes = h.register(session, groups);

    assert.equal(h.engine.firstNode(h.host), nodes[0][0]);
    assert.equal(h.engine.lastNode(h.host), nodes[1][0]);
    assert.equal(h.engine.firstNode(new FakeNode('empty')), null);
});

test('等价性（D7）：增量结果与同数据全量重建的结构一致', () => {
    const h = createHarness();
    const session = sessionOf();
    const u1 = user(1);
    const a1 = assistant(2, '答');
    session.messages = [u1, a1];
    h.register(session, [makeGroup(u1, [a1])]);

    // 变化：同一轮的正文增长 + 尾部追加新轮
    a1.content = '答，而且变长了';
    const u2 = user(3);
    const a2 = assistant(4, '答二');
    session.messages = [u1, a1, u2, a2];
    const nextGroups = [makeGroup(u1, [a1]), makeGroup(u2, [a2])];
    assert.equal(h.engine.tryApply(h.host, session, nextGroups, {start: 0}), true);

    const fresh = createHarness();
    fresh.register(session, nextGroups);

    const labels = (host: any) => host.childNodes
        .filter((node: any) => node.className === 'ai-turn')
        .map((node: any) => node.dataset.drawn);
    assert.deepEqual(labels(h.host), labels(fresh.host), '增量与全量的轮次内容指纹必须一致');
    assert.equal(h.host.childNodes.length, fresh.host.childNodes.length, '节点总数一致（无重复 / 遗漏）');
});

test('工具续轮判据：上一句 assistant 还停在折叠体外的「最终回答」形态时要整轮重绘', () => {
    const assistantMsg = {role: 'assistant', content: '', reasoning: '想', status: 'done'};
    const hostOf = (inside: boolean) => {
        const wrap: any = new FakeNode('ai-msg assistant');
        // 真实 DOM 的 closest 返回最近祖先（不在折叠体里 = null，在链里 = 折叠体节点）。
        wrap.closest = (selector: string) => (inside && selector === '.ai-process' ? new FakeNode('ai-process') : null);
        return {querySelector: (selector: string) => selector === '.ai-msg.assistant[data-ai-idx="1"]' ? wrap : null};
    };
    // 流式期间它被画在折叠体外（最终回答形态）→ 新工具卡直接挂链尾会排到思考前面，必须重绘。
    assert.equal(shouldRebuildBeforeToolCard(hostOf(false), 1, assistantMsg), true);
    // 已经归回过程项（卡片在 .ai-process 里）→ 正常走增量挂卡。
    assert.equal(shouldRebuildBeforeToolCard(hostOf(true), 1, assistantMsg), false);
    // 上一句不是 assistant、索引无效、卡片还没画出来 → 不重绘，按原路径走。
    assert.equal(shouldRebuildBeforeToolCard(hostOf(false), 1, {role: 'tool'}), false);
    assert.equal(shouldRebuildBeforeToolCard(hostOf(false), -1, assistantMsg), false);
    assert.equal(shouldRebuildBeforeToolCard({querySelector: () => null}, 1, assistantMsg), false);
});

test('多宿主（B3）：同一会话两份登记互不影响', () => {
    const h = createHarness();
    const session = sessionOf();
    const u1 = user(1);
    const a1 = assistant(2, '答');
    const groups = [makeGroup(u1, [a1])];
    session.messages = [u1, a1];
    h.register(session, groups);

    // 第二个宿主（支线标签页）用同一执行器单独登记。
    const sideHost = new FakeNode('ai-messages');
    const sideTurn = new FakeNode('ai-turn');
    sideTurn.dataset.key = '1';
    sideHost.appendChild(sideTurn);
    sideHost.appendChild(new FakeNode('ai-streaming-bar'));
    h.engine.register(sideHost, session, groups, {start: 0}, [[sideTurn]]);

    a1.content = '答（更新）';
    assert.equal(h.engine.tryApply(h.host, session, groups, {start: 0}), true);
    // 面板宿主重建自己的轮次，支线宿主的登记与节点不受影响。
    assert.equal(h.engine.firstNode(sideHost), sideTurn);
    assert.equal(sideTurn.parentNode, sideHost);
    // 支线自己的下一轮更新只动它自己的节点。
    assert.equal(h.engine.tryApply(sideHost, session, groups, {start: 0}), true);
    assert.notEqual(h.engine.firstNode(sideHost), sideTurn, '支线宿主重建后换成自己的新节点');
});
