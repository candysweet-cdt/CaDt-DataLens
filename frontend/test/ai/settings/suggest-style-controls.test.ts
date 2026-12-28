// suggest-style-controls.test.ts：表达习惯学习一组控件的动态挂载守卫。
// index.html 只留宿主槽位（UI 原生控件门禁禁新增裸 input/button），控件由
// core/ai-settings/suggest-style-controls.ts 经公共工厂创建；这里盯住幂等、结构与接线。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {ensureSuggestStyleControls} from '../../../src/core/ai-settings/suggest-style-controls.ts';

type StubNode = any;
function makeNode(tag: string, all: StubNode[]): StubNode {
    const node: StubNode = {
        tagName: tag.toUpperCase(), id: '', className: '', type: '', textContent: '', checked: false,
        disabled: false, dataset: {}, attrs: {}, children: [],
        append(...nodes: StubNode[]) { this.children.push(...nodes); },
        appendChild(node: StubNode) { this.children.push(node); return node; },
        replaceChildren(...nodes: StubNode[]) { this.children = nodes; },
        setAttribute(key: string, value: string) { this.attrs[key] = String(value); },
        addEventListener() {},
    };
    all.push(node);
    return node;
}

const CONTROL_IDS = ['ai-opt-view-style', 'ai-opt-clear-style', 'ai-opt-suggest-style', 'ai-opt-suggest-adaptive',
    'ai-opt-clear-behavior', 'ai-opt-suggest-behavior', 'ai-opt-suggest-behavior-use'];

test('控件挂到宿主槽位：开关走 set-switch 三段结构、按钮保留文案，重复调用幂等', () => {
    const all: StubNode[] = [];
    const hosts: Record<string, StubNode> = {};
    for (const name of CONTROL_IDS) {
        hosts[name] = makeNode('span', all);
        hosts[name].id = name + '-host';
    }
    (globalThis as any).document = {
        createElement: (tag: string) => makeNode(tag, all),
        getElementById: (id: string) => all.find((node) => node.id === id) || null,
    };
    const byId = (id: string) => all.find((node) => node.id === id) || null;
    ensureSuggestStyleControls();
    for (const name of CONTROL_IDS) {
        assert.equal(hosts[name].children.length, 1, name + ' 的宿主槽位应挂上 1 个控件');
    }
    const style = byId('ai-opt-suggest-style');
    assert.equal(style.tagName, 'INPUT');
    assert.equal(style.type, 'checkbox');
    const styleLabel = hosts['ai-opt-suggest-style'].children[0];
    assert.equal(styleLabel.className, 'set-switch');
    assert.deepEqual(styleLabel.children.map((node: StubNode) => node.tagName + ':' + node.className),
        ['INPUT:', 'SPAN:set-switch-track', 'SPAN:set-switch-thumb']);
    assert.equal(style.attrs['aria-label'], '表达习惯学习');
    assert.equal(byId('ai-opt-suggest-adaptive').attrs['aria-label'], '自适应预测频率');
    assert.equal(byId('ai-opt-suggest-behavior').attrs['aria-label'], '用户行为学习');
    assert.equal(byId('ai-opt-suggest-behavior-use').attrs['aria-label'], '预测时参考行为偏好');
    assert.equal(byId('ai-opt-clear-behavior').textContent, '清除行为统计');
    const view = byId('ai-opt-view-style');
    assert.equal(view.tagName, 'BUTTON');
    assert.equal(view.className, 'dlg-btn');
    assert.equal(view.textContent, '查看习惯');
    const clear = byId('ai-opt-clear-style');
    assert.equal(clear.textContent, '清除习惯');
    assert.equal(clear.attrs['aria-label'], undefined, '按钮可访问名称用可见文案，不另写 aria-label');

    const created = all.length;
    ensureSuggestStyleControls();
    assert.equal(all.length, created, '重复调用不得重建控件');
    assert.equal(hosts['ai-opt-suggest-style'].children.length, 1);
    assert.equal(byId('ai-opt-view-style'), view);
});

test('接线：index.html 只留宿主槽位，三处入口都调用装配', () => {
    const html = readFileSync(new URL('../../../index.html', import.meta.url), 'utf8');
    for (const name of CONTROL_IDS) {
        assert.match(html, new RegExp('id="' + name + '-host"'), 'index.html 缺宿主槽位 ' + name);
        assert.ok(!html.includes('id="' + name + '"'), 'index.html 不得再放静态裸控件 ' + name);
    }
    const refs = readFileSync(new URL('../../../src/ai/panel/ai-dom-refs.ts', import.meta.url), 'utf8');
    assert.match(refs, /ensureSuggestStyleControls\(\)/, '主窗口 DOM 引用表要先装配控件');
    const dialog = readFileSync(new URL('../../../src/ai/settings/ai-settings-dialog.ts', import.meta.url), 'utf8');
    assert.match(dialog, /ensureSuggestStyleControls\(\)/, '主窗口设置对话框要兜底装配');
    const pages = readFileSync(new URL('../../../src/settings/runtime/ai-settings-pages.ts', import.meta.url), 'utf8');
    assert.match(pages, /ensureSuggestStyleControls\(\)/, '独立设置页要装配控件');
});
