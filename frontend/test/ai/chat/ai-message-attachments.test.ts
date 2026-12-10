// ai-message-attachments.test.ts：用户消息三类附件渲染（AP-17c 拆出的 chat/ai-message-attachments.ts）。
// 这段文案被用户直接看到，且有过「文本 N 字符被当成文件大小」的审查问题（Bug6），
// 所以用纯行为测试钉住：类型/说明的推导规则、可预览判定、视频只出 chip 不出 <video>。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAIMessageAttachments} from '../../../src/ai/chat/ai-message-attachments.ts';

/** 极简 DOM 桩。 */
// 返回值按 any：桩节点没有完整 HTMLElement 形状，而宿主 deps 与 append* 入参都写着 HTMLElement
function makeDom(): any {
    function node(tag) {
        const el = {
            tag, className: '', textContent: '', innerHTML: '', tabIndex: -1,
            children: [], attrs: {}, dataset: {}, listeners: {},
            classList: {add(n) { el.className = (el.className + ' ' + n).trim(); }},
            append(...kids) { this.children.push(...kids); },
            appendChild(kid) { kid.parent = el; el.children.push(kid); },
            setAttribute(k, v) { el.attrs[k] = v; },
            addEventListener(t, fn) { (el.listeners[t] = el.listeners[t] || []).push(fn); },
            fire(t, ev = {}) { for (const fn of el.listeners[t] || []) fn(ev); },
            find(pred) {
                for (const kid of el.children) {
                    if (pred(kid)) return kid;
                    const deep = kid.find ? kid.find(pred) : null;
                    if (deep) return deep;
                }
                return null;
            },
            findAll(pred, acc = []) {
                for (const kid of el.children) {
                    if (pred(kid)) acc.push(kid);
                    if (kid.findAll) kid.findAll(pred, acc);
                }
                return acc;
            },
        };
        return el;
    }
    // 测试环境无真实 DOM：document 只提供 createElement，按 any 覆盖全局的 Document 类型
    (globalThis as any).document = {createElement: node};
    return {make: node, host: node('div')};
}

const byClass = (c) => (el) => String(el.className).split(' ').includes(c);

function setup() {
    const dom = makeDom();
    const opened = [];
    const stripCalls = [];
    const mod = createAIMessageAttachments({
        buildImageStrip: (images, stripClass, imgClass) => {
            if (!images || !images.length) {
                stripCalls.push([0, stripClass, imgClass]);
                return null;
            }
            stripCalls.push([images.length, stripClass, imgClass]);
            const strip = dom.make('div');
            strip.className = stripClass;
            return strip;
        },
        openAttachmentDoc: (item) => { opened.push(item); },
    });
    return {dom, mod, opened, stripCalls};
}

test('图片条：走宿主的 buildImageStrip 并挂到气泡；空图不挂空条', () => {
    const {dom, mod, stripCalls} = setup();
    mod.appendUserImages(dom.host, [{data: 'data:image/png;base64,AA'}]);
    assert.deepEqual(stripCalls[0], [1, 'ai-user-images', 'ai-user-image'], '类名是与用户消息共用的口径');
    assert.ok(dom.host.find(byClass('ai-user-images')), '要挂上缩略图条');

    const empty = setup();
    empty.mod.appendUserImages(empty.dom.host, []);
    assert.equal(empty.dom.host.children.length, 0, '没有图不该留空容器');
    empty.mod.appendUserImages(empty.dom.host, null);
    assert.equal(empty.dom.host.children.length, 0);
});

test('视频 chip：只出「名称 · mime」一行，不建 <video>', () => {
    const {dom, mod} = setup();
    mod.appendUserVideos(dom.host, [{name: '录屏', mime: 'video/mp4'}, {name: '', mime: 'video/webm'}, null]);
    const chips = dom.host.findAll(byClass('ai-user-video'));
    assert.equal(chips.length, 2, 'null 项跳过');
    assert.equal(chips[0].find(byClass('ai-user-video-name')).textContent, '录屏 · video/mp4');
    assert.equal(chips[1].find(byClass('ai-user-video-name')).textContent, '视频 · video/webm', '没名字时兜底「视频」');
    assert.equal(dom.host.find((el) => el.tag === 'video'), null, '不做 video 预览');
});

test('附件卡：类型与说明按 kind 推导，不把文本字符数说成文件大小', () => {
    const {dom, mod} = setup();
    mod.appendUserAttachmentCards(dom.host, {
        attachments: [
            {kind: 'file', label: 'main.ts', path: '/ws/src/main.ts', content: 'abc'},
            {kind: 'reference', label: '引用片段'},
            {kind: 'skill', label: '写周报'},
            {kind: 'selection', path: 'D:/ws/a.md', content: 'x'.repeat(10)},
        ],
    });
    const cards = dom.host.findAll(byClass('ai-user-attach-card'));
    assert.equal(cards.length, 4);
    const sub = (card) => card.find(byClass('ai-user-attach-sub')).textContent;
    assert.equal(sub(cards[0]), 'TS · 文本 3 字符', '有 content 的显示字符数');
    // 无 path 时「类型」取自名字本身（没有点号就整串当扩展名），说明列按 kind 走「引用」
    assert.equal(sub(cards[1]), '引用片段 · 引用');
    assert.equal(sub(cards[2]), '写周报 · 技能');
    assert.equal(sub(cards[3]), 'MD · 文本 10 字符');
    assert.equal(cards[0].find(byClass('ai-user-attach-name')).textContent, 'main.ts');
    assert.equal(cards[0].dataset.tip, 'abc', 'tip 给正文摘要（与输入区 chip 同口径），路径在预览里看');
});

test('附件卡：无 label 无 path 时兜底「附件」；长扩展名不作为类型', () => {
    const {dom, mod} = setup();
    mod.appendUserAttachmentCards(dom.host, {
        attachments: [
            {kind: 'reference'},
            {kind: 'file', path: 'a.verylongext'},
        ],
    });
    const cards = dom.host.findAll(byClass('ai-user-attach-card'));
    assert.equal(cards[0].find(byClass('ai-user-attach-name')).textContent, '附件');
    assert.equal(cards[1].find(byClass('ai-user-attach-sub')).textContent, '文件 · 文件', '超过 6 字符的扩展名不当作类型');
});

test('附件卡：可预览的（file / previewKind=text）可点开，引用与技能不可预览', () => {
    const {dom, mod, opened} = setup();
    mod.appendUserAttachmentCards(dom.host, {
        attachments: [
            {kind: 'file', label: 'notes.md', path: '/ws/notes.md'},
            {kind: 'reference', label: '引用片段', content: '片段'},
            {kind: 'selection', label: '选区', content: '选中文本', previewKind: 'text'},
        ],
    });
    const cards = dom.host.findAll(byClass('ai-user-attach-card'));
    assert.ok(byClass('clickable')({className: cards[0].className}), 'file 可点');
    assert.ok(!byClass('clickable')({className: cards[1].className}), 'reference 不给预览（内容只是说明片段）');
    assert.ok(byClass('clickable')({className: cards[2].className}), 'previewKind=text 可点');

    cards[0].fire('click');
    assert.equal(opened.length, 1);
    assert.equal(opened[0].label, 'notes.md');
    // 键盘可达：Enter / 空格
    cards[0].fire('keydown', {key: 'Enter', preventDefault() {}});
    cards[0].fire('keydown', {key: ' ', preventDefault() {}});
    cards[0].fire('keydown', {key: 'a', preventDefault() {}});
    assert.equal(opened.length, 3, 'Enter 与空格各触发一次，普通按键不触发');
    assert.equal(cards[0].attrs.role, 'button');
});

test('附件卡：空附件（无数组 / 全是脏项）不产生容器', () => {
    const {dom, mod} = setup();
    mod.appendUserAttachmentCards(dom.host, {});
    mod.appendUserAttachmentCards(dom.host, {attachments: [{kind: 'unknown-kind'}]});
    mod.appendUserAttachmentCards(dom.host, null);
    assert.equal(dom.host.children.length, 0);
});
