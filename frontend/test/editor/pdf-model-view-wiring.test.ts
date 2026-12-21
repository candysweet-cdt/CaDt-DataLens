// PDF 与 3D 视图接线护栏：pdf.js / three.js 走 vendor 懒加载，字节走 ReadPreviewFileBase64；
// 解析器是纯函数（STL / OBJ），围栏 ```model 复用同一条静态渲染管线。
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {formats, isSupportedFile, defaultMediaMode} from '../../src/core/formats.ts';
import {fileIconSpec} from '../../src/core/fileicons.ts';
import {readAllStyles} from '../_helpers/css.ts';
import {clampPdfPage, pdfFitScale} from '../../src/editor/views/editor-pdf-view.ts';
import {parseObj, parseStl, parseAsciiStl, parseModelText} from '../../src/core/render/model-parse.ts';
import {WIDGET_LANGS} from '../../src/core/render/visual-spec.ts';
import {TAB_KINDS} from '../../src/core/tab-kinds.ts';
import {ICONS} from '../../src/core/icons.ts';

const src = (rel) => readFileSync(fileURLToPath(new URL('../../src/' + rel, import.meta.url)), 'utf8');

test('formats：PDF 与 3D 有独立驱动、扩展名与首屏视图', () => {
    assert.equal(formats.pdf.id, 'pdf');
    assert.equal(formats.pdf.pdf, true);
    assert.equal(formats.pdf.rawOnly, true);
    assert.equal(formats.model.id, 'model');
    assert.equal(formats.model.model, true);
    assert.equal(defaultMediaMode({pdf: true}), 'pdf');
    assert.equal(defaultMediaMode({model: true}), 'model');
    assert.equal(isSupportedFile('a.pdf'), true);
    assert.equal(isSupportedFile('a.stl'), true);
    assert.equal(isSupportedFile('a.obj'), true);
});

test('文档层：pdf/model 标记落到 createDoc 与视图分派', () => {
    const g = src('editor/editor-groups.ts') + src('editor/engine/editor-util.ts');
    assert.match(g, /format: data\.pdf \? formats\.pdf : \(data\.model \? formats\.model :/);
    assert.match(g, /pdf: !!data\.pdf/);
    assert.match(g, /model: !!data\.model/);
    assert.match(g, /const pdfRequested = !!fmt\.pdf && doc\.mode === 'pdf';/);
    assert.match(g, /const modelRequested = !!fmt\.model && doc\.mode === 'model';/);
    assert.match(g, /if \(fmt\.pdf\) createPdfView\(doc\);/);
    assert.match(g, /if \(fmt\.model\) createModelView\(doc\);/);
    assert.match(g, /releasePdf\(doc\);/);
    assert.match(g, /releaseModel\(doc\);/);
});

test('模式切换与视图选项：pdf/model 走覆盖层并给三档视图', () => {
    const ms = src('shell/mode-switch.ts');
    assert.match(ms, /if \(mode === 'pdf'\) \{[\s\S]*?deps\.enterPdfView\(doc\)/);
    assert.match(ms, /if \(mode === 'model'\) \{[\s\S]*?deps\.enterModelView\(doc\)/);
    assert.match(ms, /deps\.currentMode === 'pdf' && doc\) deps\.hidePdfView\(doc\)/);
    assert.match(ms, /deps\.currentMode === 'model' && doc\) deps\.hideModelView\(doc\)/);
    // 视图表（*_VIEWS / baseViewOptionsFor）已下沉 core/view-options.ts；文案与禁用判定仍在 writing-ui.ts。
    const w = src('editor/writing/writing-ui.ts') + src('core/view-options.ts');
    assert.match(w, /const PDF_VIEWS(?::\s*\w+\[\])? = \[\['pdf', 'PDF 视图'\]/);
    assert.match(w, /const MODEL_VIEWS(?::\s*\w+\[\])? = \[\['model', '3D 视图'\]/);
    assert.match(w, /if \(mode === 'pdf'\) return !deps\.file\.pdf;/);
    assert.match(w, /if \(mode === 'model'\) return !deps\.file\.model;/);
});

test('vendor 资源与许可：pdf.js / three 文件在 public/vendor 且有许可登记', () => {
    const vendor = (rel) => fileURLToPath(new URL('../../public/vendor/' + rel, import.meta.url));
    assert.ok(existsSync(vendor('pdfjs/pdf.min.mjs')), 'pdf.min.mjs 缺失');
    assert.ok(existsSync(vendor('pdfjs/pdf.worker.min.mjs')), 'pdf.worker.min.mjs 缺失');
    assert.ok(existsSync(vendor('three/three.module.min.js')), 'three.module.min.js 缺失');
    assert.ok(existsSync(vendor('licenses/pdfjs.LICENSE')), 'pdfjs 许可缺失');
    assert.ok(existsSync(vendor('licenses/three.LICENSE')), 'three 许可缺失');
    const pdfView = src('editor/views/editor-pdf-view.ts');
    assert.match(pdfView, /isEvalSupported: false/);
    assert.match(pdfView, /isScriptingEnabled: false/);
});

test('PDF 纯函数：页码钳制与适配宽度缩放', () => {
    assert.equal(clampPdfPage(0, 5), 1);
    assert.equal(clampPdfPage(9, 5), 5);
    assert.equal(clampPdfPage('3', 5), 3);
    assert.equal(clampPdfPage('x', 5), 1);
    assert.equal(pdfFitScale(600, 300), 0.5);
    assert.equal(pdfFitScale(600, 3000), 4, '缩放钳到 400%');
    assert.equal(pdfFitScale(0, 300), 1, '未知宽度回落到 1');
});

test('STL / OBJ 解析：ASCII、二进制与三角化', () => {
    const ascii = parseAsciiStl('solid s\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid s');
    assert.equal(ascii.length, 9);
    const obj = parseObj('v 0 0 0\nv 1 0 0\nv 0 1 0\nv 1 1 0\nf 1 2 3 4');
    assert.equal(obj.length, 18, '四边形按扇形三角化成 2 个三角面');
    assert.equal(parseModelText('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3').length, 9);
    assert.throws(() => parseObj('v 1 1 1\nf 1 2 3'), /越界/);
    // 二进制 STL：84 字节头 + 1 个三角面
    const buffer = new ArrayBuffer(84 + 50);
    const view = new DataView(buffer);
    view.setUint32(80, 1, true);
    let offset = 84 + 12;
    for (const value of [0, 0, 0, 1, 0, 0, 0, 1, 0]) {
        view.setFloat32(offset, value, true);
        offset += 4;
    }
    const binary = parseStl(buffer);
    assert.equal(binary.length, 9);
    // 尾部多几字节填充仍按二进制读（旧实现等长判定会误判成 ASCII 后报错）
    const padded = new ArrayBuffer(84 + 50 + 8);
    new Uint8Array(padded).set(new Uint8Array(buffer));
    assert.equal(parseStl(padded).length, 9, '尾部填充不应把二进制 STL 判成 ASCII');
    // 科学计数法负指数（旧正则整点漏掉）
    assert.equal(parseAsciiStl('solid s\nfacet normal 0 0 1\nouter loop\nvertex 1.5e-3 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet').length, 9);
    // 围栏嗅探：OBJ 优先（OBJ 注释里出现 solid / facet 很常见）
    assert.equal(parseModelText('# solid facet model\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3').length, 9);
});

test('PDF 兼容层：旧 WebView2 缺的新 API 在 pdf.js 与 worker 之前补齐', async () => {
    const vendorUrl = (rel) => new URL('../../public/vendor/pdfjs/' + rel, import.meta.url);
    assert.ok(existsSync(fileURLToPath(vendorUrl('pdf-compat.mjs'))), 'pdf-compat.mjs 缺失');
    assert.ok(existsSync(fileURLToPath(vendorUrl('pdf.worker.entry.mjs'))), 'pdf.worker.entry.mjs 缺失');
    const pdf = src('editor/views/editor-pdf-view.ts');
    assert.match(pdf, /const PDFJS_COMPAT_URL = '\/vendor\/pdfjs\/pdf-compat\.mjs';/);
    assert.match(pdf, /import\(\/\* @vite-ignore \*\/ PDFJS_COMPAT_URL\)\s*\.then\(\(\) => import\(\/\* @vite-ignore \*\/ PDFJS_URL\)\)/,
        '兼容层必须先于 pdf.js 求值');
    assert.match(pdf, /const PDFJS_WORKER_URL = '\/vendor\/pdfjs\/pdf\.worker\.entry\.mjs';/);
    const entry = readFileSync(fileURLToPath(vendorUrl('pdf.worker.entry.mjs')), 'utf8');
    const compatAt = entry.indexOf("'./pdf-compat.mjs'");
    const workerAt = entry.indexOf("'./pdf.worker.min.mjs'");
    assert.ok(compatAt >= 0 && workerAt > compatAt, 'worker 入口必须先求值兼容层再加载 worker 主模块');
    // 兼容层本身可执行且语义正确（node 里导入即给 Map/WeakMap 补齐；已有实现不会被覆盖）
    await import(vendorUrl('pdf-compat.mjs').href);
    const mapProto: any = Map.prototype;
    const weakProto: any = WeakMap.prototype;
    assert.equal(typeof mapProto.getOrInsertComputed, 'function');
    assert.equal(typeof weakProto.getOrInsertComputed, 'function');
    const m: any = new Map();
    let calls = 0;
    assert.equal(m.getOrInsertComputed('k', (key) => { calls += 1; return key + '!'; }), 'k!');
    assert.equal(m.getOrInsertComputed('k', () => { calls += 1; return 'x'; }), 'k!', '已存在的键不再回调');
    assert.equal(calls, 1);
    assert.equal(m.getOrInsert('k', 'y'), 'k!');
    assert.equal(m.getOrInsert('n', 'v'), 'v');
});

test('3D 取景：几何平移到包围球中心、3/4 视角、双面渲染', () => {
    const model = src('core/render/model-scene.ts');
    assert.match(model, /geometry\.translate\(-sphereCenter\.x, -sphereCenter\.y, -sphereCenter\.z\)/,
        '偏移模型要先平移到包围球中心，否则被推出画面');
    assert.match(model, /side: THREE\.DoubleSide/, '一致缠绕不可靠，单面剔除会让整面消失');
    assert.match(model, /camera\.position\.set\(1, \.6, 1\)\.normalize\(\)/);
    assert.match(model, /1\.15 \* radius \/ Math\.sin\(Math\.min\(vertical, horizontal\)\) \* zoom/);
    assert.match(src('editor/views/editor-model-view.ts'), /createModelScene\(THREE, positions/);
    assert.match(src('core/render/model-render.ts'), /createModelScene\(THREE, positions/);
});

test('PDF 页码框与 3D 资源：页码走 setRange/setValue，隐藏即释放 WebGL 上下文', () => {
    const pdf = src('editor/views/editor-pdf-view.ts');
    assert.match(pdf, /setRange\(\{min: 1, max: pdfDoc\.numPages\}\)/);
    assert.match(pdf, /doc\.pdfPageInput\.setValue\(pageNo\)/);
    assert.doesNotMatch(pdf, /pdfPageInput\.control\.max/, '只改 DOM 属性管不住闭包上下限');
    assert.match(pdf, /observePdfResize\(doc\)/, '适配宽度要跟着容器宽度重算');
    assert.match(pdf, /doc\.pdfResizeObserver\.disconnect\(\)/);
    const model = src('editor/views/editor-model-view.ts');
    assert.match(model, /function pauseModelInDoc/);
    assert.match(model, /function resumeModelInDoc/);
    assert.match(src('core/render/model-scene.ts'), /forceContextLoss/);
    assert.match(src('core/render/model-scene.ts'), /webglcontextlost/);
    assert.match(model, /suspendModel\(doc\)/);
    assert.match(model, /ResizeObserver/);
    assert.match(model, /doc\.modelPositions/, '隐藏期间靠顶点缓存重建');
    const g = src('editor/editor-groups.ts');
    assert.match(g, /pauseModelInDoc\(deps\.file\)/);
    assert.match(g, /resumeModelInDoc\(doc\)/);
    assert.match(g, /createEditorPdfView\(\{/);
    assert.match(g, /createEditorModelView\(\{/);
});

test('视图按钮图标：pdf / model 用注册表里的专用图标', () => {
    const util = src('editor/engine/editor-util.ts');
    assert.match(util, /pdf: 'view-pdf',/, '生效的 VIEW_ICONS 在 editor-util.ts');
    assert.match(util, /model: 'view-3d',/);
    assert.ok(ICONS['view-pdf'], 'view-pdf 未注册');
    assert.ok(ICONS['view-3d'], 'view-3d 未注册');
    const legacy = src('editor/editor-groups.ts');
    assert.match(legacy, /pdf: 'view-pdf',/);
    assert.match(legacy, /model: 'view-3d',/);
});

test('3D 围栏「预览」：卡片按钮 + 只读标签页 + 围栏文本渲染链', () => {
    const kind = TAB_KINDS.find((k) => k.kind === 'modelPreview');
    assert.ok(kind, 'TAB_KINDS 缺 modelPreview');
    assert.equal(kind.marker, 'modelPreview');
    assert.equal(kind.icon, 'view-3d');
    assert.ok(ICONS[kind.icon], 'TAB_KINDS 图标未注册');
    const g = src('editor/editor-groups.ts');
    assert.match(g, /modelPreview: \(doc: any\) => modelView\.createModelPreviewDoc\(doc, deps\.els\.tabsHost\)/);
    const mv = src('editor/views/editor-model-view.ts');
    assert.match(mv, /function createModelPreviewDoc/);
    assert.match(mv, /doc\.tabUnmount = \(\) => releaseModel\(doc\)/);
    assert.match(mv, /parseModelText\(String\(doc\.modelText\)\)/, '围栏文本走 parseModelText，不读磁盘');
    const bridge = src('bridge/views/bridge-model-preview-view.ts');
    assert.match(bridge, /marker: 'modelPreview'/);
    assert.match(bridge, /extra: \{modelText: text\}/);
    const widget = src('core/render/widget.ts');
    assert.match(widget, /lang === 'model' && typeof opts\.openModelPreview === 'function'/);
    assert.match(widget, /icon: 'eye',\s*\n\s*tip: '在标签页中打开可旋转缩放的三维预览',/,
        '3D 预览钮走通用工具条图标钮（eye 图标）');
    assert.match(src('ai/tools/ai-tool-cards.ts'), /openModelPreview,/);
});

test('围栏：model 语言已注册，渲染走静态图并释放上下文', () => {
    assert.ok(WIDGET_LANGS.has('model'), 'WIDGET_LANGS 要收 model');
    assert.match(src('core/render/widget.ts'), /model: \(\) => import\('\.\/model-render\.ts'\)/);
    assert.match(src('core/render/widget.ts'), /model: '3D'/);
    const mr = src('core/render/model-render.ts');
    assert.match(mr, /scene\.capture/);
    assert.match(src('core/render/model-scene.ts'), /toDataURL\('image\/png'\)/);
    assert.match(mr, /lease\.release\(\)/);
    assert.match(src('core/render/visual-spec.ts'), /## 14\. 3D 模型/);
    const css = readAllStyles();
    assert.match(css, /\.jsoneditor-pane\.pdf-active > \.jsoneditor, \.jsoneditor-pane\.model-active > \.jsoneditor \{ display: none !important; \}/);
    assert.match(css, /\.jsoneditor-pane\.model-active \.model-view \{ display: flex;/);
    assert.equal(fileIconSpec('a.pdf').id, 'pdf');
    assert.equal(fileIconSpec('a.stl').id, 'model');
});
