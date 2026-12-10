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
    const w = src('editor/writing/writing-ui.ts');
    assert.match(w, /const PDF_VIEWS = \[\['pdf', 'PDF 视图'\]/);
    assert.match(w, /const MODEL_VIEWS = \[\['model', '3D 视图'\]/);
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
});

test('围栏：model 语言已注册，渲染走静态图并释放上下文', () => {
    assert.ok(WIDGET_LANGS.has('model'), 'WIDGET_LANGS 要收 model');
    assert.match(src('core/render/widget.ts'), /model: \(\) => import\('\.\/model-render\.ts'\)/);
    assert.match(src('core/render/widget.ts'), /model: '3D'/);
    const mr = src('core/render/model-render.ts');
    assert.match(mr, /toDataURL\('image\/png'\)/);
    assert.match(mr, /forceContextLoss/);
    assert.match(src('core/render/visual-spec.ts'), /## 14\. 3D 模型/);
    const css = readAllStyles();
    assert.match(css, /\.jsoneditor-pane\.pdf-active > \.jsoneditor, \.jsoneditor-pane\.model-active > \.jsoneditor \{ display: none !important; \}/);
    assert.match(css, /\.jsoneditor-pane\.model-active \.model-view \{ display: flex;/);
    assert.equal(fileIconSpec('a.pdf').id, 'pdf');
    assert.equal(fileIconSpec('a.stl').id, 'model');
});
