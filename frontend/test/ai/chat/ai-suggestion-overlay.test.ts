// ai-suggestion-overlay.test.ts：预测下一句覆盖层的纯 DOM 视图（假节点，不碰真实 DOM）。
//
// 钉四件事：① 只写文字节点，别把「Tab」胶囊抹掉；② 显示 / 隐藏与
// `.ai-input-wrap.suggestion-shown`（placeholder 屏蔽）同步；③ 显示期间按建议高度撑高
// 输入区（窄宽度折行不再被截断），清除时还原、有字时不抢高度；④ 超过 8 行上限挂
// `is-overflow` 转滚动。节点缺失时静默不抛。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAISuggestionOverlay} from '../../../src/ai/chat/ai-suggestion-overlay.ts';

function fakeBox() {
    const classes = new Set(['ai-suggestion', 'hidden']);
    const text = {textContent: ''};
    const box: any = {
        classList: {
            add: (name: string) => classes.add(name),
            remove: (name: string) => classes.delete(name),
            contains: (name: string) => classes.has(name),
            toggle: (name: string, force?: boolean) => {
                const next = force === undefined ? !classes.has(name) : !!force;
                if (next) classes.add(name);
                else classes.delete(name);
                return next;
            },
        },
        querySelector: (sel: string) => (sel === '.ai-suggestion-text' ? text : null),
        childNodes: [text],
        scrollHeight: 0,
        scrollTop: 0,
        clientWidth: 200,
        getBoundingClientRect: () => ({left: 0}),
        get textContent() { return this.childNodes.map((node: any) => node.textContent).join(''); },
    };
    const wrapClasses = new Set<string>(['ai-input-wrap']);
    const wrap: any = {
        clientWidth: 216,
        classList: {
            add: (name: string) => wrapClasses.add(name),
            remove: (name: string) => wrapClasses.delete(name),
            contains: (name: string) => wrapClasses.has(name),
        },
    };
    box.parentElement = wrap;
    return {box, wrap, text, classes, wrapClasses};
}

function fakeInput(height = 51) {
    return {
        value: '',
        style: {height: ''},
        focused: 0,
        getBoundingClientRect: () => ({height}),
        focus() { this.focused++; },
    };
}

/** 固定计算样式：行高 20、上下内边距 6+6 → 8 行上限 = 20*8 + 12 = 172px。 */
function withComputedStyle(run: () => void) {
    const prev = (globalThis as any).getComputedStyle;
    (globalThis as any).getComputedStyle = () => ({
        lineHeight: '20px', fontSize: '13px', paddingTop: '6px', paddingBottom: '6px',
    });
    try {
        run();
    } finally {
        if (prev === undefined) delete (globalThis as any).getComputedStyle;
        else (globalThis as any).getComputedStyle = prev;
    }
}

test('显示：写入文字节点、去掉 hidden、给外层挂 suggestion-shown', () => {
    const {box, wrap, text, classes, wrapClasses} = fakeBox();
    const overlay = createAISuggestionOverlay({suggestion: box, input: null});
    overlay.show('补上测试');
    assert.equal(text.textContent, '补上测试');
    assert.equal(classes.has('hidden'), false);
    assert.equal(wrapClasses.has('suggestion-shown'), true, '原生 placeholder 要靠这个类屏蔽');
    assert.equal(box.textContent, '补上测试', '「Tab」胶囊仍在（只是文本节点被改写）');
    assert.equal(wrapClasses.size, 2);
    assert.ok(wrap);
});

test('清除：文字清空、加回 hidden、摘掉 suggestion-shown', () => {
    const {box, text, classes, wrapClasses} = fakeBox();
    const overlay = createAISuggestionOverlay({suggestion: box, input: null});
    overlay.show('补上测试');
    overlay.clear();
    assert.equal(text.textContent, '');
    assert.equal(classes.has('hidden'), true);
    assert.equal(wrapClasses.has('suggestion-shown'), false, 'placeholder 必须恢复原生颜色');
});

test('显示时把输入区撑到建议完整高度（折行不被截断），清除后还原并通知布局', () => {
    withComputedStyle(() => {
        const {box} = fakeBox();
        const input = fakeInput(51);
        let layouts = 0;
        const overlay = createAISuggestionOverlay({
            suggestion: box, input, onLayout: () => { layouts++; },
        });
        // 3 行折行：内容 72px（含上下内边距），高于基线 51、低于 8 行上限 172。
        box.scrollHeight = 72;
        overlay.show('把 .workbuddy 加进 .gitignore 再提交');
        assert.equal(input.style.height, '72px');
        assert.equal(box.classList.contains('is-overflow'), false);
        assert.ok(layouts >= 1, '撑高后必须重排底部堆叠区');
        const beforeClear = layouts;
        overlay.clear();
        assert.equal(input.style.height, '', '输入框空着时清除要还原显示前的内联高度');
        assert.ok(layouts > beforeClear, '收回高度后同样要重排');
    });
});

test('超过 8 行上限：输入区封顶、覆盖层挂 is-overflow 允许滚动', () => {
    withComputedStyle(() => {
        const {box} = fakeBox();
        const input = fakeInput(51);
        const overlay = createAISuggestionOverlay({suggestion: box, input});
        box.scrollHeight = 400;
        overlay.show('很长的一句建议');
        assert.equal(input.style.height, '172px', '封顶 = 8 行（20*8 + 12）');
        assert.equal(box.classList.contains('is-overflow'), true);
        assert.equal(box.scrollTop, 0);
        overlay.clear();
        assert.equal(box.classList.contains('is-overflow'), false, '清除后拆掉滚动形态');
        assert.equal(input.style.height, '', '还原基线高度');
    });
});

test('清除时输入框已有字：不抢 composer.resizeInput 刚算好的高度', () => {
    withComputedStyle(() => {
        const {box} = fakeBox();
        const input = fakeInput(51);
        const overlay = createAISuggestionOverlay({suggestion: box, input});
        box.scrollHeight = 100;
        overlay.show('补上测试');
        assert.equal(input.style.height, '100px');
        // 用户开始打字：onInput 先 resizeInput（写 68px），再 invalidate → clear。
        input.value = '打了一些字';
        input.style.height = '68px';
        overlay.clear();
        assert.equal(input.style.height, '68px', '有字时保留正文高度');
    });
});

test('没有文字节点时退回整块写入；节点缺失时静默', () => {
    const box: any = {
        classList: {add() {}, remove() {}, contains: () => false},
        textContent: '',
        querySelector: () => null,
        parentElement: null,
    };
    const overlay = createAISuggestionOverlay({suggestion: box, input: null});
    overlay.show('跑一遍测试');
    assert.equal(box.textContent, '跑一遍测试');
    overlay.clear();
    assert.equal(box.textContent, '');

    const empty = createAISuggestionOverlay({suggestion: null, input: null});
    assert.doesNotThrow(() => empty.show('x'));
    assert.doesNotThrow(() => empty.clear());
});
