// 文档视图接线护栏：docx / xlsx / pptx / 压缩包进「文档视图」（只读），
// 文本走 ExtractDocumentText；少接一处就会出现「Office 文件打开是十六进制」。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {formats, isSupportedFile, documentExtensions} from '../../src/core/formats.ts';
import {fileIconSpec} from '../../src/core/fileicons.ts';
import {parseSheetSections} from '../../src/core/render/doc-sheets.ts';
import {readAllStyles} from '../_helpers/css.ts';

const src = (rel) => readFileSync(fileURLToPath(new URL('../../src/' + rel, import.meta.url)), 'utf8');

test('formats：文档有独立驱动与扩展名表', () => {
    assert.equal(formats.document.id, 'document');
    assert.equal(formats.document.document, true);
    assert.equal(formats.document.rawOnly, true);
    for (const ext of ['docx', 'xlsx', 'xlsm', 'pptx', 'zip', 'tar', 'gz', 'tgz', 'bz2']) {
        assert.ok(documentExtensions.includes(ext), ext + ' 应在 documentExtensions 里');
    }
    assert.equal(isSupportedFile('a.docx'), true);
    assert.equal(isSupportedFile('a.xlsx'), true);
    assert.equal(isSupportedFile('a.pptx'), true);
    assert.equal(isSupportedFile('a.zip'), true);
});

test('视图选项：文档视图三档与禁用判定齐全', () => {
    // 视图表（*_VIEWS / baseViewOptionsFor）已下沉 core/view-options.ts；文案与禁用判定仍在 writing-ui.ts。
    const w = src('editor/writing/writing-ui.ts') + src('core/view-options.ts');
    assert.match(w, /const DOCUMENT_VIEWS(?::\s*\w+\[\])? = \[\['document', '文档视图'\]/);
    assert.match(w, /if \(fmt && fmt\.document\) return DOCUMENT_VIEWS;/);
    assert.match(w, /if \(mode === 'document'\) return !deps\.file\.document;/);
});

test('文档层：document 标记落到 createDoc 与首屏视图', () => {
    const g = src('editor/editor-groups.ts') + src('editor/engine/editor-util.ts');
    assert.match(g, /format: data\.pdf \? formats\.pdf : \(data\.model \? formats\.model : \(data\.document \? formats\.document :/);
    assert.match(g, /document: data\.document \|\| ''/);
    assert.match(g, /mode: defaultMediaMode\(data\) \|\| 'binary'/, '首屏视图走媒体默认单一来源');
    assert.match(g, /const documentRequested = !!fmt\.document && doc\.mode === 'document';/);
    assert.match(g, /if \(fmt\.document\) createDocumentView\(doc\);/);
    assert.match(g, /if \(documentRequested\) showDocumentView\(doc\);/);
});

test('生命周期：关标签释放文档视图，模式切换走覆盖层', () => {
    assert.match(src('editor/editor-groups.ts'), /releaseDocument\(doc\);/);
    const ms = src('shell/mode-switch.ts');
    assert.match(ms, /if \(mode === 'document'\) \{[\s\S]*?deps\.enterDocumentView\(doc\)/);
    assert.match(ms, /deps\.currentMode === 'document' && doc\) deps\.hideDocumentView\(doc\)/);
    assert.match(ms, /deps\.currentMode === 'document'[\s\S]{0,160}isPluginViewMode/, '从文档视图切文本要走 enterTextView');
});

test('失败回退：提取不了切二进制视图', () => {
    const v = src('editor/views/editor-document-view.ts');
    assert.match(v, /ExtractDocumentText/);
    assert.match(v, /deps\.switchMode\('binary'\)/);
    assert.match(v, /doc\._docViewSeq/, '迟到回包要按序号丢弃');
});

test('xlsx 段解析：工作表名与值行', () => {
    const sheets = parseSheetSections('Excel 工作簿（2 个工作表）\n\n## 数据（2 行 × 2 列）\n姓名\t年龄\n张三\t30\n\n## 空表（0 行 × 0 列）\n\n（日期 / 时间单元格按原始序列号显示）');
    assert.equal(sheets.length, 2);
    assert.equal(sheets[0].name, '数据');
    assert.deepEqual(sheets[0].rows, [['姓名', '年龄'], ['张三', '30']]);
    assert.equal(sheets[1].name, '空表');
    assert.equal(sheets[1].rows.length, 0);
    // 截断提示行不进入数据
    const cut = parseSheetSections('## S（1 行 × 1 列）\na\n…（该表超过 2000 行 / 100 列，已截断）\nb');
    assert.deepEqual(cut[0].rows, [['a']]);
    // 单列表里首格以「…（」开头是合法数据：结束标记按已知形状匹配，不按前缀
    const tricky = parseSheetSections('## S（2 行 × 1 列）\n…（共 3 项）\nb');
    assert.deepEqual(tricky[0].rows, [['…（共 3 项）'], ['b']]);
    // 多列数据行即使首格像标记也不终止（行内含制表符）
    const tabular = parseSheetSections('## S（1 行 × 2 列）\n…（共 3 个工作表，只显示前 2 个）\tb');
    assert.deepEqual(tabular[0].rows, [['…（共 3 个工作表，只显示前 2 个）', 'b']]);
});

test('空文档是空状态，不是提取失败', () => {
    const v = src('editor/views/editor-document-view.ts');
    assert.match(v, /renderEmptyState\(/);
    assert.match(v, /if \(!res\) throw/);
    assert.doesNotMatch(v, /if \(!res \|\| !res\.text\) throw/);
});

test('视图工厂的 deps 是显式字面量（deps 契约守卫只认字面量实参）', () => {
    const g = src('editor/editor-groups.ts');
    assert.match(g, /createEditorDocumentView\(\{/);
});

test('样式与图标：document-active 盖住 Ace，Office 有专用图标', () => {
    const css = readAllStyles();
    assert.match(css, /\.jsoneditor-pane\.document-active > \.jsoneditor \{ display: none !important; \}/);
    assert.match(css, /\.jsoneditor-pane\.document-active \.doc-view \{ display: flex;/);
    assert.equal(fileIconSpec('a.docx').id, 'docx');
    assert.equal(fileIconSpec('a.xlsx').id, 'xlsx');
    assert.equal(fileIconSpec('a.pptx').id, 'pptx');
});
