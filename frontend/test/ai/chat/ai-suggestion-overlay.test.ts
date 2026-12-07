// ai-suggestion-overlay.test.ts：预测下一句覆盖层的纯 DOM 视图（假节点，不碰真实 DOM）。
//
// 钉三件事：① 只写文字节点，别把「Tab」胶囊抹掉；② 显示 / 隐藏与
// `.ai-input-wrap.suggestion-shown`（placeholder 屏蔽）同步；③ 节点缺失时静默不抛。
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
        },
        querySelector: (sel: string) => (sel === '.ai-suggestion-text' ? text : null),
        childNodes: [text],
        get textContent() { return this.childNodes.map((node: any) => node.textContent).join(''); },
    };
    const wrapClasses = new Set<string>(['ai-input-wrap']);
    const wrap: any = {
        classList: {
            add: (name: string) => wrapClasses.add(name),
            remove: (name: string) => wrapClasses.delete(name),
            contains: (name: string) => wrapClasses.has(name),
        },
    };
    box.parentElement = wrap;
    return {box, wrap, text, classes, wrapClasses};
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

test('没有文字节点时退回整块写入；节点缺失时静默', () => {
    const box: any = {
        classList: {add() {}, remove() {}},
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
