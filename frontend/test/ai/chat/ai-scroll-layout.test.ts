// ai-scroll-layout.test.ts —— 滚动与布局几何的行为（B48）。
//
// 六个函数搬进 chat/ai-scroll-layout.ts 后，四条此前只能靠源码切片断言的规则可以真跑：
// 槽宽只在实际变化时写 CSS 变量、贴底态在留白变化后就地补回、浮层基准取「最靠上的可见
// 覆盖物」、留白二次校准只排一帧。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIScrollLayout} from '../../../src/ai/chat/ai-scroll-layout.ts';
import {conversationScrollState} from '../../../src/core/conversation/conversation-scroll-state.ts';
import {inBrowser} from '../../_helpers/ui-browser.ts';
import {readFileSync} from 'node:fs';

// node 没有 rAF：接住回调，测试里手动放帧
const rafQueue = [];
globalThis.requestAnimationFrame = (fn) => { rafQueue.push(fn); return rafQueue.length; };
function flushFrame() {
    const fns = rafQueue.splice(0);
    for (const fn of fns) fn();
}

// 几何桩：只补被测逻辑读到的几个边，缺省 0
function makeRect(top, bottom, height, left = 0, width = 0) {
    return {top, bottom, height, left, width, right: (left || 0) + (width || 0)};
}

// 手写节点桩：只实现 style/classList/尺寸/几何这一个小集合，与完整 HTMLElement 形状
// 刻意不同（panel/messages 等也不需要真的进 DOM），故返回 any。
function makeNode(tag, rect = null): any {
    const node = {
        tag,
        style: {paddingBottom: '', setPropertyProps: {}, setProperty(name, value) { node.style.setPropertyProps[name] = value; }},
        classList: {
            _set: new Set(),
            contains: (c) => node.classList._set.has(c),
            toggle: (c, force) => {
                const next = force === undefined ? !node.classList._set.has(c) : !!force;
                if (next) node.classList._set.add(c); else node.classList._set.delete(c);
                return next;
            },
        },
        offsetWidth: 100,
        clientWidth: 84,
        scrollHeight: 500,
        scrollTop: 0,
        clientHeight: 300,
        getBoundingClientRect: () => rect || makeRect(0, 0, 0, 0, 0),
    };
    return node;
}

function makeEnv(overrides: any = {}) {
    const calls = {statsPop: []};
    const st = {
        head: makeNode('head', makeRect(0, 40, 40)),
        bottomStack: makeNode('stack', makeRect(600, 760, 160)),
        messages: makeNode('messages'),
        composer: makeNode('composer', makeRect(560, 760, 200, 20, 400)),
        ctxBanner: overrides.ctxBanner || null,
        todos: overrides.todos || null,
        slash: makeNode('slash'),
        scrollBtn: makeNode('scrollBtn'),
        panel: makeNode('panel', makeRect(0, 760, 760, 0, 440)),
        ...overrides,
    };
    const layout = createAIScrollLayout({
        // el 桩只含本组用例读到的节点，不是完整面板节点表 → 断言成 any
        nodes: () => ({el: st as any, panel: st.panel}),
        overlay: {
            statsPopKind: () => overrides.statsKind || '',
            positionStatsPop: (kind) => calls.statsPop.push(kind),
        },
    });
    return {layout, st, calls};
}

test('停靠与全屏：滚动条出现和消失时，文件卡片两侧与任务栏、输入框对齐', t =>
    inBrowser(t, ['./src/ai/chat/ai-scroll-layout.ts'], async (api, check) => {
        const panel=document.getElementById('ai-panel')!;
        const messages=panel.querySelector<HTMLElement>('.ai-messages')!;
        const card=messages.firstElementChild as HTMLElement;
        const layout=api.createAIScrollLayout({nodes:()=>({panel,el:{messages}})});
        for (const mode of ['ai-dock','ai-fullscreen']) {
            panel.className=mode;
            for (const width of ['1200px','560px']) {
                panel.style.width=width;
                for (const height of ['40px','800px','40px']) {
                    card.style.height=height;
                    layout.syncScrollbarGutter();
                    const rect=card.getBoundingClientRect();
                    for (const target of panel.querySelectorAll('.ai-composer,.ai-todos')) {
                        const box=target.getBoundingClientRect();
                        check(rect.left===box.left && rect.right===box.right, [mode,width,height,target.className,rect.right,box.right].join(' '));
                    }
                }
            }
        }
    }, readFileSync(new URL('../../../src/styles/ai.css',import.meta.url),'utf8') +
        '*{box-sizing:border-box} #ai-panel{display:block!important;--ai-fullscreen-width:920px} .ai-messages{height:200px} .ai-changes-card{flex:none}',
        '<div id="ai-panel"><div class="ai-messages"><div class="ai-changes-card"></div></div><div class="ai-bottom-stack"><div id="ai-todos" class="ai-todos"></div><div class="ai-composer"></div></div></div>'));

test('syncScrollbarGutter：实测槽宽写给面板，值没变就不重写', () => {
    const {layout, st} = makeEnv();
    layout.syncScrollbarGutter();
    assert.equal(st.panel.style.setPropertyProps['--ai-sbw'], '16px', 'offsetWidth 100 − clientWidth 84');
    st.panel.style.setPropertyProps = {};
    layout.syncScrollbarGutter();
    assert.equal(Object.keys(st.panel.style.setPropertyProps).length, 0, '值没变不重写');
});

test('syncScrollbarGutter：Fluent 浮层滚动条实测为 0 时按 12px 让位', () => {
    const {layout, st} = makeEnv();
    st.messages.offsetWidth = 84; // 实测 0
    layout.syncScrollbarGutter();
    assert.equal(st.panel.style.setPropertyProps['--ai-sbw'], '12px');
    assert.equal(st.panel.style.setPropertyProps['--ai-scrollbar-occupied'], '0px');
    st.messages.offsetWidth = 94;
    layout.syncScrollbarGutter();
    assert.equal(st.panel.style.setPropertyProps['--ai-scrollbar-occupied'], '10px');
});

test('messagesBottomGap：距底距离共用一个口径，overscroll 归零', () => {
    const {layout, st} = makeEnv();
    assert.equal(layout.messagesBottomGap(), 200, '500 − 0 − 300');
    st.messages.scrollTop = 900;
    assert.equal(layout.messagesBottomGap(), 0, 'overscroll 不出负数');
});

test('updateScrollButton：距底 ≤200 才亮起「回到底部」', () => {
    const {layout, st} = makeEnv();
    layout.updateScrollButton();
    assert.equal(st.scrollBtn.classList.contains('hidden'), true, '距底恰 200 不亮（阈值内）');
    st.messages.scrollHeight = 800; // 最大距底 500，超出阈值
    layout.updateScrollButton();
    assert.equal(st.scrollBtn.classList.contains('hidden'), false, '距底 500 亮起');
});

test('syncMessagesUnderflow：写头部高度与留白；贴底态就地补回底部', () => {
    const {layout, st} = makeEnv();
    assert.equal(conversationScrollState(st.messages).stickBottomOn(), true);
    layout.syncMessagesUnderflow();
    assert.equal(st.panel.style.setPropertyProps['--ai-head-h'], '40px');
    assert.equal(st.messages.style.paddingBottom, '172px', '堆叠区 160 + 12');
    assert.equal(st.messages.scrollTop, 200, '留白让 scrollHeight 变大后要就地贴回底部');
    assert.equal(rafQueue.length, 1, '留白变化要排一帧二次校准');

    flushFrame();
    assert.equal(rafQueue.length, 0, '校准后没变化就不再排帧');
});

test('syncMessagesUnderflow：未贴底且距底远时不抢滚动位置', () => {
    const {layout, st} = makeEnv();
    conversationScrollState(st.messages).setStickBottom(false);
    st.messages.scrollTop = 50; // 距底 150，用户在读中间
    layout.syncMessagesUnderflow();
    assert.equal(st.messages.style.paddingBottom, '172px');
    assert.equal(st.messages.scrollTop, 50, '不贴底就不动 scrollTop');
});

test('positionOverlays：浮层基准取最靠上的可见覆盖物，按钮/菜单位置随之走', () => {
    const {layout, st} = makeEnv({
        ctxBanner: makeNode('banner', makeRect(520, 560, 40, 0, 440)),
    });
    st.ctxBanner.classList._set.clear(); // 可见
    layout.positionOverlays();
    // 基准 = banner.top：bottom = panelRect.bottom(760) − refRect.top(520) + 8
    assert.equal(st.slash.style.bottom, '248px');
    assert.equal(st.slash.style.left, '20px');
    assert.equal(st.slash.style.right, '20px');
    assert.equal(st.scrollBtn.style.bottom, '248px');
    assert.equal(st.scrollBtn.style.left, '220px', '挂在 composer 中心');
    assert.equal(st.scrollBtn.style.right, 'auto');
});

test('positionOverlays：全部覆盖物隐藏时回落 composer；统计弹层跟着定位', () => {
    const {layout, st, calls} = makeEnv({statsKind: 'session'});
    st.composer.classList._set.clear();
    layout.positionOverlays();
    assert.equal(st.slash.style.bottom, '208px', '760 − 560 + 8');
    assert.deepEqual(calls.statsPop, ['session'], '弹层开着时要跟着重定位');
});

test('positionOverlays：composer 量到 0 宽（挤压段近 0）时不写水平脏几何', () => {
    const {layout, st} = makeEnv({
        composer: makeNode('composer', makeRect(560, 760, 200, 20, 0)),
    });
    st.composer.classList._set.clear();
    st.scrollBtn.style.left = '220px'; // 上一帧正常量到的中心
    layout.positionOverlays();
    assert.equal(st.scrollBtn.style.bottom, '208px', '垂直定位不受 0 宽影响（760 − 560 + 8）');
    assert.equal(st.scrollBtn.style.left, '220px', '0 宽量测不覆盖已有中心（挤压段脏几何）');
});

test('贴底后同步当前视图基准，用户稍微上翻即可返回', () => {
    const {layout,st} = makeEnv();
    layout.scrollToBottom(false);
    const state=conversationScrollState(st.messages);
    assert.equal(state.lastTop,200);
    state.setStickBottom(false);
    st.messages.scrollTop-=20;
    layout.updateScrollButton();
    assert.equal(st.scrollBtn.classList.contains('hidden'),false);
});
