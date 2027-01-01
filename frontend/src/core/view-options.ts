// core/view-options.ts：文件「默认视图」下拉的唯一来源（P5 设置独立候选从 writing-ui 下沉）。
// 纯函数 + 纯表：core 不 import 任何域分区；插件提供的额外视图经 extraViews 注入
// （writing-ui 传 pluginViewOptions，独立设置候选不挂插件运行时则不传）。
import {suppressesViewOptions} from './tab-kinds.ts';

type ViewPair = [string, string];
type DocLike = Record<string, any> | null;

const VIEWS: ViewPair[] = [['tree', '树视图'], ['code', '代码视图'], ['text', '文本视图']];
const PATCH_VIEWS: ViewPair[] = [['patch', '补丁视图'], ['code', '代码视图'], ['text', '文本视图']];
const CSV_VIEWS: ViewPair[] = [['table', '表格视图'], ['sql', 'SQL 查询'], ['tree', '树视图'], ['text', '文本视图']];
const JSONL_VIEWS: ViewPair[] = [['tree', '树视图'], ['code', '代码视图'], ['text', '文本视图'], ['sql', 'SQL 查询']];
const MARKDOWN_VIEWS: ViewPair[] = [['md-live', '即时编辑'], ['split', '分屏'], ['preview', '预览'], ['code', '代码视图'], ['text', '文本视图']];
const HTML_VIEWS: ViewPair[] = [['split', '分屏'], ['preview', '预览'], ['code', '代码视图'], ['text', '文本视图']];
const IMAGE_VIEWS: ViewPair[] = [['image', '图片视图'], ['binary', '二进制视图'], ['text', '文本视图']];
const VIDEO_VIEWS: ViewPair[] = [['video', '视频视图'], ['binary', '二进制视图'], ['text', '文本视图']];
const AUDIO_VIEWS: ViewPair[] = [['audio', '音频视图'], ['binary', '二进制视图'], ['text', '文本视图']];
const DOCUMENT_VIEWS: ViewPair[] = [['document', '文档视图'], ['binary', '二进制视图'], ['text', '文本视图']];
const PDF_VIEWS: ViewPair[] = [['pdf', 'PDF 视图'], ['binary', '二进制视图'], ['text', '文本视图']];
const MODEL_VIEWS: ViewPair[] = [['model', '3D 视图'], ['binary', '二进制视图'], ['text', '文本视图']];
const BINARY_VIEWS: ViewPair[] = [['binary', '二进制视图'], ['text', '文本视图']];
const SVG_VIEWS: ViewPair[] = [['split', '分屏'], ['render', '渲染视图'], ['tree', '树视图'], ['code', '代码视图'], ['text', '文本视图']];

// 工具栏（标签条右侧图标）只显示的视图；分屏 / 文本仍留在底部工具栏的完整视图菜单里
const SVG_TOOLBAR_MODES = ['render', 'tree', 'code'];
const MARKDOWN_TOOLBAR_MODES = ['md-live', 'preview', 'code'];

export function isSvgDoc(doc: DocLike) {
    return !!(doc && /\.(svg)$/i.test(doc.name || ''));
}

export function isHtmlDoc(doc: DocLike) {
    return !!(doc && /\.(html?|xhtml)$/i.test(doc.name || ''));
}

export function baseViewOptionsFor(fmt: any, doc: DocLike): ViewPair[] {
    if (fmt && fmt.image) return IMAGE_VIEWS;
    if (fmt && fmt.video) return VIDEO_VIEWS;
    if (fmt && fmt.audio) return AUDIO_VIEWS;
    if (fmt && fmt.document) return DOCUMENT_VIEWS;
    if (fmt && fmt.pdf) return PDF_VIEWS;
    if (fmt && fmt.model) return MODEL_VIEWS;
    if (fmt && fmt.id === 'bytes') return BINARY_VIEWS;
    if (isHtmlDoc(doc)) return HTML_VIEWS;
    if (fmt && fmt.id === 'markdown') return MARKDOWN_VIEWS;
    if (isSvgDoc(doc)) return SVG_VIEWS;
    if (fmt && fmt.id === 'jsonl') return JSONL_VIEWS;
    if (fmt && fmt.patch) return PATCH_VIEWS;
    return fmt && (fmt.table || fmt.id === 'csv') ? CSV_VIEWS : VIEWS;
}

export function viewOptionsFor(fmt: any, doc: DocLike, opts?: {
    toolbar?: boolean;
    /** 插件注册的文件视图（core 不反向 import 插件域，由宿主注入）。 */
    extraViews?: (fmt: any, doc: DocLike) => ViewPair[];
}): ViewPair[] {
    // 视图型虚拟文档（浏览器 / 终端 / 便签 …）没有文件视图：连插件视图也不给。
    // 文本型虚拟文档（计划 / 差异 / 只读文档）**不**屏蔽——.md 计划文档该有预览选项。
    if (fmt?.id === 'dlmap' || suppressesViewOptions(doc)) return [];
    let base = baseViewOptionsFor(fmt, doc);
    if (opts && opts.toolbar) {
        if (isSvgDoc(doc)) base = base.filter(([m]) => SVG_TOOLBAR_MODES.indexOf(m) !== -1);
        else if (fmt && fmt.id === 'markdown') base = base.filter(([m]) => MARKDOWN_TOOLBAR_MODES.indexOf(m) !== -1);
    }
    const extra = opts && opts.extraViews ? opts.extraViews(fmt, doc) : [];
    return extra.length ? base.concat(extra) : base;
}
