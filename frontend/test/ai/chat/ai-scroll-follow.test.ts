// ai-scroll-follow 护栏：只有用户手势引起的上滚才解除贴底。
// 任务清单 / 审批卡出现后消息区靠 padding-bottom 让位（scrollHeight 变大、滚动条 thumb 被顶上
// 去），os 收起时 scrollTop 还会被钳小——这两种都不是用户在滚，旧判定会当成上翻，
// 之后（尤其流已结束、正在等审批时）就再也不跟随触底。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {BOTTOM_SLACK, SHRINK_BURST, STRICT_BOTTOM_PX, USER_SCROLL_GRACE_MS, anchorScrollDelta, createScrollGesture, createShrinkBurst, nextStickState, shouldRefollowGrowth} from '../../../src/ai/chat/ai-scroll-follow.ts';
import {readAllStyles} from '../../_helpers/css.ts';
import {inBrowser} from '../../_helpers/ui-browser.ts';

const css = readAllStyles();

test('子代理详情：隐藏首帧、后台追加、异步增高跟随贴底，上翻及卸载后不再接管', t => {
    inBrowser(t, ['./src/ai/agent/ai-agent-view.ts'], async (api, check) => {
        // 用真实布局，手动投递尺寸变化，避免无头浏览器的虚拟时钟跳过渲染帧。
        const targets = new Set<Element>();
        let resize: () => void;
        window.ResizeObserver = class {
            constructor(cb) { resize = cb; }
            observe(el) { targets.add(el); }
            unobserve(el) { targets.delete(el); }
            disconnect() { targets.clear(); }
        };
        const root = document.createElement('div');
        root.style.display = 'none';
        document.body.append(root);
        const blocks = [{kind: 'assistant', key: 'a', text: '正文'}];
        const agent = api.createAIAgentView({
            el: {}, ui: {renderMarkdown: text => text}, getSessions: () => [], agentRegistry: new Map(),
        }, {
            subAgents: new Map(), subAgentRecords: new Map(), subAgentTranscripts: new Map([['task', blocks]]),
            agentTranscriptBlocks: items => [...items], agentBlockSig: block => block.text,
        });
        const view = agent.mountAgentView(root, {toolCallId: 'task'});
        const body = view.body;
        const atBottom = () => body.scrollTop > 0 && body.scrollTop === body.scrollHeight - body.clientHeight;
        check(targets.has(body) && targets.has(body.firstElementChild), '观察视口和消息块');
        root.style.display = '';
        resize();
        check(atBottom(), '隐藏时首次挂载，显示后贴底');
        root.style.display = 'none';
        blocks.push({kind: 'assistant', key: 'b', text: '新消息'});
        agent.renderAgentView(view);
        resize();
        root.style.display = '';
        resize();
        check(atBottom() && targets.has(body.lastElementChild), '后台追加后恢复');
        const last = body.lastElementChild;
        last.style.height = '600px';
        resize();
        check(atBottom(), '末条消息异步增高');
        body.dispatchEvent(new WheelEvent('wheel'));
        body.scrollTop -= 150;
        body.dispatchEvent(new Event('scroll'));
        const top = body.scrollTop;
        view.scrollGesture.reset();
        last.style.height = '900px';
        resize();
        check(body.scrollTop === top, '上翻阅读不动');
        blocks.pop();
        agent.renderAgentView(view);
        check(!targets.has(last), '删除块退订');
        agent.unmountAgentView(root);
        check(!targets.size, '卸载退订');
    }, '.ai-agent-view-body {height:120px;overflow:auto;overflow-anchor:none} .ai-agv-msg {height:350px}');
});

test('贴底态：底部留白变高 / scrollTop 被钳小仍保持贴底，并要求补底', () => {
    const next = nextStickState({stickBottom: true, lastTop: 900, byUser: false}, {top: 700, distance: 400});
    assert.deepEqual(next, {stickBottom: true, refollow: true});
});

test('上翻态：布局变化不夺权也不补底，用户阅读位置保持', () => {
    const next = nextStickState({stickBottom: false, lastTop: 400, byUser: false}, {top: 300, distance: 800});
    assert.deepEqual(next, {stickBottom: false, refollow: false});
});

test('用户上滚：哪怕只滚 1px 也解除贴底', () => {
    const next = nextStickState({stickBottom: true, lastTop: 500, byUser: true}, {top: 499, distance: 6});
    assert.deepEqual(next, {stickBottom: false, refollow: false});
});

test('用户滚回近底：恢复到 BOTTOM_SLACK 以内就重新贴底，超出仍保持解除', () => {
    const near = nextStickState({stickBottom: false, lastTop: 100, byUser: true}, {top: 400, distance: BOTTOM_SLACK});
    assert.deepEqual(near, {stickBottom: true, refollow: false});
    const far = nextStickState({stickBottom: false, lastTop: 100, byUser: true}, {top: 400, distance: BOTTOM_SLACK + 1});
    assert.deepEqual(far, {stickBottom: false, refollow: false});
});

test('用户向下滚但还没到底：维持解除，不硬拽会底部', () => {
    const next = nextStickState({stickBottom: false, lastTop: 120, byUser: true}, {top: 300, distance: 600});
    assert.deepEqual(next, {stickBottom: false, refollow: false});
});

test('非用户原因落到近底（内容收缩 / 重排带回来）：恢复贴底且无需补底', () => {
    const next = nextStickState({stickBottom: false, lastTop: 300, byUser: false}, {top: 320, distance: 12});
    assert.deepEqual(next, {stickBottom: true, refollow: false});
});

test('distance 为负（顶部 overscroll）或缺失时按近底处理，不误判成上翻', () => {
    assert.equal(nextStickState({stickBottom: false, lastTop: 0, byUser: false}, {top: 0, distance: -3}).stickBottom, true);
    assert.equal(nextStickState({stickBottom: false, lastTop: 0, byUser: false}, {top: 0}).stickBottom, true);
});

test('手势窗口：note 覆盖整个宽限期，过期即失效', () => {
    let t = 1000;
    const g = createScrollGesture(() => t);
    assert.equal(g.active(), false);
    g.note();
    assert.equal(g.active(), true);
    t += USER_SCROLL_GRACE_MS - 1;
    assert.equal(g.active(), true);
    t += 2;
    assert.equal(g.active(), false);
});

test('拖滚动条：begin 后超过宽限期仍算用户手势，end 后留一段惯性宽限期', () => {
    let t = 0;
    const g = createScrollGesture(() => t);
    g.begin();
    t += USER_SCROLL_GRACE_MS * 5;
    assert.equal(g.active(), true);
    g.end();
    assert.equal(g.active(), true);
    t += USER_SCROLL_GRACE_MS + 1;
    assert.equal(g.active(), false);
});

test('未进入拖拽态时的 end 是空操作：点消息正文不会续上「用户在滚」', () => {
    let t = 0;
    const g = createScrollGesture(() => t);
    g.end();
    assert.equal(g.active(), false);
    g.note(100);
    t = 50;
    assert.equal(g.active(), true);
    g.end(); // 未 begin
    t = 150;
    assert.equal(g.active(), false);
});

test('严格贴底阈值远小于宽松阈值：只用于留白变化时的自愈，不参与上翻判定', () => {
    assert.ok(STRICT_BOTTOM_PX < BOTTOM_SLACK);
    assert.ok(STRICT_BOTTOM_PX >= 0);
});

test('内容异步长高：贴底态补底，上翻态 / 用户手势中一律不动', () => {
    assert.equal(shouldRefollowGrowth(true, 400, false), true);
    assert.equal(shouldRefollowGrowth(false, 400, false), false);
    assert.equal(shouldRefollowGrowth(true, 400, true), false);
    assert.equal(shouldRefollowGrowth(true, STRICT_BOTTOM_PX, false), false); // 本来就在底
    assert.equal(shouldRefollowGrowth(true, 0, false), false);
    assert.equal(shouldRefollowGrowth(true, undefined, false), false); // 量不到就别动
});

test('消息滚动区必须关掉原生 scroll anchoring，避免新卡片顶走用户阅读位置', () => {
    // 贴底跟随由 ai-scroll-follow 的 JS 判定全权负责；上翻态刻意不动 scrollTop。
    // 浏览器原生 overflow-anchor:auto 会在视口锚点上方插入/展开卡片时自动改 scrollTop，
    // 绕过这套判定——用户正在读历史时滚动条被顶走。两个消息滚动区都要显式关掉。
    const aiMsgs = css.slice(css.indexOf('.ai-messages {'), css.indexOf('.ai-messages > :first-child'));
    assert.match(aiMsgs, /overflow-anchor:\s*none/, '.ai-messages 必须 overflow-anchor:none');
    const gcScroll = css.slice(css.indexOf('.gc-scroll {'), css.indexOf('.gc-list {'));
    assert.match(gcScroll, /overflow-anchor:\s*none/, '.gc-scroll（群聊消息区）必须 overflow-anchor:none');
    // 子代理详情正文同样按块增量渲染，原生 anchoring 会在新消息块插入时把用户阅读位置顶走
    const agvBody = css.slice(css.indexOf('.ai-agent-view-body {'), css.indexOf('.ai-agv-user {'));
    assert.match(agvBody, /overflow-anchor:\s*none/, '.ai-agent-view-body（子代理详情正文）必须 overflow-anchor:none');
});

test('连续减小兜底：单发布局钳位不算用户拖动', () => {
    let t = 0;
    const burst = createShrinkBurst(() => t);
    assert.equal(burst.push(), false); // 1 次
    t += 1000;
    assert.equal(burst.push(), false); // 间隔过长，重新计数
});

test('连续减小兜底：短窗口内攒到 SHRINK_BURST 次即认定用户在拖', () => {
    let t = 0;
    const burst = createShrinkBurst(() => t);
    for (let i = 0; i < SHRINK_BURST - 1; i += 1) {
        assert.equal(burst.push(), false);
        t += 16; // 逐帧滚动
    }
    assert.equal(burst.push(), true);
    // 判定为用户后计数归零，下一次重新起步
    burst.reset();
    assert.equal(burst.push(), false);
});

test('折叠开合锚定：锚点被推下→正向补偿，被上提→负向补偿，没动→0', () => {
    assert.equal(anchorScrollDelta(100, 140), 40); // 上方内容展开，锚点下移 40px → scrollTop +40
    assert.equal(anchorScrollDelta(100, 60), -40); // 上方内容收起，锚点上移 40px → scrollTop -40
    assert.equal(anchorScrollDelta(100, 100), 0); // 锚点没动，不补偿
});

test('折叠开合锚定：量不到布局（后台宿主 / NaN）一律返回 0，不乱跳', () => {
    assert.equal(anchorScrollDelta(undefined, 100), 0);
    assert.equal(anchorScrollDelta(100, undefined), 0);
    assert.equal(anchorScrollDelta(NaN, 100), 0);
    assert.equal(anchorScrollDelta('auto', 100), 0);
});
