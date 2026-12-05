// ai-image-preview.test.ts：图片预览对话框 / 复制 / 另存为（AP-17e 拆出的 chat/ai-image-preview.ts）。
// 这里锁的是「用户点下去会发生什么」：对话框里两个按钮的文案与类名、点图进全屏前先收对话框、
// 另存为的取消/失败路径都不许静默。灯箱本体在 core/image-lightbox.ts，有它自己的测试。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAIImagePreview} from '../../../src/ai/chat/ai-image-preview.ts';

function makeDom() {
    const created = [];
    // 桩节点带 fire/click 等探针，形状对不上 lib.dom → 按 any 视图使用
    const node: any = (tag: any) => {
        const el: any = {
            tag, className: '', textContent: '', src: '', alt: '', dataset: {}, listeners: {},
            classList: {
                add(n) { el.className = (el.className + ' ' + n).trim(); },
                contains(n) { return String(el.className).split(' ').includes(n); },
            },
            addEventListener(t, fn) { (el.listeners[t] = el.listeners[t] || []).push(fn); },
            fire(t, ev = {}) { for (const fn of el.listeners[t] || []) fn(ev); },
            appendChild() {},
        };
        created.push(el);
        return el;
    };
    // 桩 document 的 createElement 返回假节点，签名对不上 lib.dom 的重载
    globalThis.document = {createElement: node} as any;
    return {make: node, created};
}

function setup(over: any = {}) {
    const dom = makeDom();
    const calls = {flash: [], dialog: [], closed: 0, buttons: [], save: [], dialogFile: []};
    const mod = createAIImagePreview({
        panel: () => over.panel || dom.make('div'),
        flash: (message, isError) => calls.flash.push([message, isError]),
        backend: () => over.backend || {
            SaveFileDialog: async (name) => { calls.dialogFile.push(name); return '/tmp/out.png'; },
            SaveDataURL: async (dest, src) => calls.save.push([dest, src]),
        },
        openAIDialog: (title, nodes, buttons) => calls.dialog.push([title, nodes.length, buttons.length]),
        closeAIDialog: () => { calls.closed += 1; },
        dialogButton: (label, className, onClick) => {
            calls.buttons.push([label, className, {onClick}]);
            return {label, className, onClick};
        },
    });
    return {dom, calls, mod};
}

const IMAGE = {data: 'data:image/png;base64,AAA', name: '截图.png', mime: 'image/png', width: 800, height: 600};

test('复制：成功与「剪贴板不支持」都要给用户回话', async () => {
    const {calls, mod} = setup();
    const ok = await mod.copyPreviewImage(IMAGE);
    assert.equal(calls.flash.length, 1, '复制必须有反馈，不能静默');
    assert.ok(/已复制图片|剪贴板不支持图片/.test(calls.flash[0][0]));
    // 返回值与提示必须同源：成功才说「已复制」，失败必须带错误标
    assert.equal(ok, calls.flash[0][0] === '已复制图片');
    assert.equal(calls.flash[0][1], !ok, '失败要带 error 标，让宿主按错误样式提示');
});

test('另存为：后端缺方法时明确提示，不静默失败', async () => {
    const {calls, mod} = setup({backend: {}});
    await mod.savePreviewImage(IMAGE);
    assert.deepEqual(calls.flash, [['当前版本不支持保存图片', true]]);
    assert.equal(calls.save.length, 0);
});

test('另存为：取消对话框不保存、不闪提示；正常路径按源文件名另存', async () => {
    const cancelled = setup({backend: {SaveFileDialog: async () => '', SaveDataURL: async () => {}}});
    await cancelled.mod.savePreviewImage(IMAGE);
    assert.equal(cancelled.calls.flash.length, 0, '用户自己取消不该报错');
    assert.equal(cancelled.calls.save.length, 0);

    const {calls, mod} = setup();
    await mod.savePreviewImage(IMAGE);
    // 现状：aiSafeFileStem 只做字符净化、不剥扩展名，图片名带后缀时会叠成 .png.png。
    // 这是迁移前就有的行为（图片多半是由 AI 生成的「生成图」这类无后缀名），本批不顺手改它。
    assert.equal(calls.dialogFile[0], '截图.png.png', '默认文件名沿用图片名（含既有叠后缀行为）');
    assert.equal(calls.save.length, 1);
    assert.match(calls.save[0][1], /^data:image\/png/, '写入的是 dataURL 原文');
    assert.match(calls.flash[0][0], /已保存图片/);
});

test('预览对话框：标题带图片名、两个按钮文案与主次样式', () => {
    const {dom, calls, mod} = setup();
    mod.showImagePreview(IMAGE);
    const img = dom.created[0];
    assert.equal(img.tag, 'img');
    assert.equal(img.className, 'ai-image-preview');
    assert.match(String(img.src), /^data:image\/png/, '缩略图直接用 dataURL');
    assert.equal(img.alt, '截图.png');
    assert.equal(calls.dialog.length, 1);
    assert.equal(calls.dialog[0][0], '图片预览 · 截图.png');
    assert.equal(calls.dialog[0][2], 2, '复制 / 关闭两个按钮');
    assert.deepEqual(calls.buttons.map((b) => b[0]), ['复制', '关闭']);
    assert.equal(calls.buttons[1][1], 'dlg-btn primary', '关闭是主按钮');
});

test('点预览图进全屏：先关对话框（再开灯箱），「关闭」按钮只收对话框', () => {
    const {dom, calls, mod} = setup();
    mod.showImagePreview(IMAGE);
    const img = dom.created[0];
    try {
        img.fire('click'); // 灯箱要建 DOM，桩环境可能抛错，但「先关对话框」这一步必须先发生
    } catch (e) { /* 灯箱本体另有测试 */ }
    assert.equal(calls.closed, 1, '进全屏前必须收掉 modal 对话框，否则盖住灯箱');

    calls.buttons[1][2].onClick(); // 「关闭」
    assert.equal(calls.closed, 2);
    assert.equal(calls.dialog.length, 1, '关闭按钮不该再开对话框');
});

test('非图片对象（无 data）一律不动作', () => {
    const {calls, mod} = setup();
    mod.showImagePreview(null);
    mod.showImagePreview({name: 'x'});
    mod.showImagePreviewMenu(null, 0, 0);
    assert.equal(calls.dialog.length, 0);
});
