// editor/editor-util.ts：editor-groups 里的独立函数。
//
// 从 editor-groups.ts 搬出（P2）。挑选标准是机器筛出来的两条：
//   1. 不碰任何共享状态（editorGroups / splitRoot / focusedGroupId / dragTab* / dropZone …）
//   2. 不调用工厂内其他函数
// 满足两条的 28 个函数共 409 行，搬走不会带来时序问题（本文件也没有顶层执行）。
//
// 与 settings 域的区别：editor-groups 的分组树状态（editorGroups / splitRoot /
// focusedGroupId 跨 5 个分节）是共享的——按分节拆会把状态机拆成跨模块传参。
// 所以这里只收真正独立的工具函数，主体留在原处。

import {iconSvg} from '../../core/icons.ts';
import {formats, detectFormat, defaultMediaMode, isKnownCodeFileName} from '../../core/formats.ts';
import {createFileIcon, fileIconSpec} from '../../core/fileicons.ts';
import {isDocReadOnly, isTabReadOnlyFixed, isTabReadOnlyLocked} from '../../core/readonly.ts';
import {isPluginViewMode, pluginViewLabel, pluginViewUnavailable, viewerIdFromMode} from '../../plugin/registries/plugin-viewers.ts';

// 本地类型（原在 editor-groups.ts 顶部）
export interface DetectedFormat {
    id?: string; rawOnly?: boolean; preview?: boolean; table?: boolean;
    parse?: (...args: any[]) => any; stringify?: (...args: any[]) => any;
    [key: string]: any;
}

// 视图类型 → 图标（原在 editor-groups.ts 的模块级常量）
const VIEW_ICONS: Record<string, string> = {
    tree: 'view-tree',
    table: 'view-table',
    sql: 'database',
    code: 'code',
    text: 'doc',
    preview: 'image',
    'md-live': 'view-md-live',
    image: 'image',
    binary: 'view-binary',
    video: 'view-video',
    audio: 'view-audio',
    document: 'doc',
    pdf: 'view-pdf',
    model: 'view-3d',
    render: 'view-render',
    patch: 'view-patch',
    split: 'view-split',
};

export type EditorUtilDeps = any;

// ===== 分屏圆角遮罩工具 =====
export function splitMaskBorderRadius(
    mask: {left: number; top: number; width: number; height: number},
    area: {width: number; height: number},
): string {
    const atLeft = Math.round(mask.left) === 0;
    const atRight = Math.round(area.width - mask.left - mask.width) === 0;
    const atTop = Math.round(mask.top) === 0;
    const atBottom = Math.round(area.height - mask.top - mask.height) === 0;
    const innerCorner = 'var(--r-xs)';
    const outerTopCorner = 'var(--layer-drop-top-radius, var(--r-xs))';
    const outerBottomCorner = 'var(--workspace-panel-inner-radius, var(--r-xs))';

    // 只有与编辑区外角重合的角才跟随面板圆角。
    return [
        atTop && atLeft ? outerTopCorner : innerCorner,
        atTop && atRight ? outerTopCorner : innerCorner,
        atBottom && atRight ? outerBottomCorner : innerCorner,
        atBottom && atLeft ? outerBottomCorner : innerCorner,
    ].join(' ');
}

// ===== 工厂与内部工具 =====
export function createEditorUtil(deps: EditorUtilDeps) {
    const notifyFailure = (...args: any[]) => (typeof deps.notifyFailure === 'function' ? deps.notifyFailure(...args) : undefined);

    function groupDocs(g: any) { return (g ? g.docIds.map((id: any) => deps.docs.find((d: any) => d.id === id)).filter(Boolean) : []); }

    function leafDepth(node: any, gid: any, d: any): any {
    if (!node) return -1;
    if (typeof node === 'string') return node === gid ? d : -1;
    const a: any = leafDepth(node.a, gid, d + 1);
    if (a >= 0) return a;
    return leafDepth(node.b, gid, d + 1);
    }

    function splitReplaceLeaf(node: any, gid: any, dir: any, side: any, newGid: any): any {
    const mkSplit = (existing: any) => ({ dir, ratio: 0.5, a: side === 'before' ? newGid : existing, b: side === 'before' ? existing : newGid });
    if (!node) return mkSplit(gid);
    if (typeof node === 'string') return node === gid ? mkSplit(node) : node;
    if (node.a === gid) return { dir: node.dir, ratio: node.ratio, a: mkSplit(gid), b: node.b };
    if (node.b === gid) return { dir: node.dir, ratio: node.ratio, a: node.a, b: mkSplit(gid) };
    return { dir: node.dir, ratio: node.ratio, a: splitReplaceLeaf(node.a, gid, dir, side, newGid), b: splitReplaceLeaf(node.b, gid, dir, side, newGid) };
    }

    function docInfoOf(docId: any) {
    const d = deps.docs.find((item: any) => item && item.id === docId);
    return d ? {id: d.id, name: d.name || '', path: d.path || ''} : null;
    }

// ===== 分屏分隔条与标签占位 =====
    function makeSplitDivider(node: any) {
    const d = document.createElement('div');
    d.className = 'esplit-divider';
    d.addEventListener('mousedown', (e) => {
        const childA = d.previousElementSibling as HTMLElement | null;
        const childB = d.nextElementSibling;
        if (!childA || !childB) return;
        const horiz = node.dir === 'col';
        const start = horiz ? e.clientX : e.clientY;
        const rectA = childA.getBoundingClientRect();
        const total = horiz ? (rectA.width + childB.getBoundingClientRect().width) : (rectA.height + childB.getBoundingClientRect().height);
        const startRatio = node.ratio;
        deps.setDragCursor(horiz ? 'ew' : 'ns');
        document.body.style.userSelect = 'none';
        const move = (ev: any) => {
            const delta = (horiz ? ev.clientX : ev.clientY) - start;
            node.ratio = Math.min(0.8, Math.max(0.2, startRatio + delta / total));
            childA.style.flexBasis = (node.ratio * 100) + '%';
        };
        const up = () => {
            window.removeEventListener('mousemove', move);
            window.removeEventListener('mouseup', up);
            deps.setDragCursor(null);
            document.body.style.userSelect = '';
        };
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
        e.preventDefault();
    });
    return d;
    }

    // 工具区（.tb-tools）是绝对定位覆盖层，盖在 .etabs 右端上：末尾 spacer 的宽度就是它占的
    // 宽度——滚到最右时给激活标签留出这段，别让「视图切换/更多」把标签压住。
    // 宽度只能现场量（offsetWidth），而编辑区收起时 #main-pane 是 display:none，量出来恒为 0：
    // 收起态下打开文件（AI 面板点文件链接）会重建标签条，spacer 被记成 0，展开后末尾标签
    // 被工具区盖住滚不出来。所以测量收敛到这里，展开瞬间由 refreshTabStripSpacers 重量
    // （main.js setEditorCollapsed 的展开分支调用）。
    function syncTabSpacer(wrap: any) {
    const tools = wrap.querySelector('.tb-tools');
    const strip = wrap.querySelector('.etabs');
    if (!tools || !strip) return false;
    let spacer = strip.querySelector(':scope > .tb-spacer');
    if (!spacer) {
        spacer = document.createElement('div');
        spacer.className = 'tb-spacer';
        strip.appendChild(spacer);
    }
    const width = tools.offsetWidth + 'px';
    const viewControl = tools.querySelector('.tb-view-seg') as (HTMLElement & { __segmentedControl?: {refreshThumb: () => void} }) | null;
    viewControl?.__segmentedControl?.refreshThumb();
    if (spacer.style.width === width) return false;
    spacer.style.width = width;
    return true;
    }

// ===== 标签图标与视图可用性判定 =====
    function viewIconFor(mode: any) {
    const key = (VIEW_ICONS as Record<string, string>)[mode];
    if (key) return iconSvg(key, 14);
    // 插件视图没有内置图标表项：给一个「面板」形状的通用图标，别让按钮变成空白方块
    return isPluginViewMode(mode) ? iconSvg('view-panel', 14) : '';
    }

    function viewDisabledFor(doc: any, mode: any) {
    if (!doc) return true;
    // 插件视图：注册表缺失 / 二进制 / 大文件 / 归属不符，判定单一来源在 plugin/plugin-viewers.ts
    if (isPluginViewMode(mode)) return !!pluginViewUnavailable(doc, mode);
    if (mode === 'image') return !doc.image;
    if (mode === 'video') return !doc.video;
    if (mode === 'audio') return !doc.audio;
    if (mode === 'binary') return !doc.binary;
    if (mode === 'tree') return !doc.treeAvailable;
    if (mode === 'md-live') return doc.format?.id !== 'markdown' || !!doc.large || !!doc.binary || !!doc.lineTruncated;
    if (mode === 'preview') {
        const previewable = !!(doc.format && doc.format.preview) || !!(deps.isHtmlDoc && deps.isHtmlDoc(doc));
        return !previewable || !!doc.large || !!doc.lineTruncated;
    }
    if (mode === 'table') return !(doc.format && doc.format.table);
    if (mode === 'render') return !deps.isSvgDoc(doc);
    if (mode === 'patch') return !(doc.format && doc.format.patch);
    return false;
    }

    // 视图型虚拟标签页的图标：图标名来自 core/tab-kinds.js 的注册表（单一来源），
    // 这里只负责把名字变成 span。漏注册的图标名会得到空图标而不报错，
    // 所以 virtual-doc-wiring.test.ts 还额外核对「注册表里的 icon 都在 core/icons.js 注册过」。
    function virtualTabIcon(name: any) {
    const span = document.createElement('span');
    span.className = 'tab-icon';
    span.innerHTML = iconSvg(name, 14);
    return span;
    }

    // 标签 tooltip 里的任务摘要：单行、截断（与 AI 侧 taskSnippet 同口径，这里不引 AI 模块避免反向依赖）
    function taskSnippetForTab(task: any) {
    const line = String(task || '').replace(/\s+/g, ' ').trim();
    if (!line) return '';
    return line.length > 90 ? line.slice(0, 90) + '…' : line;
    }

    function tabLockTitle(doc: any) {
    if (doc && doc.lineTruncated) return '单行过长，已截断显示，不可编辑';
    if (isTabReadOnlyFixed(doc)) return '只读快照，不可解锁';
    return '本标签已只读锁定';
    }

    function ensureSplitMask() {
    let m = document.getElementById('split-mask');
    if (!m) {
        m = document.createElement('div');
        m.id = 'split-mask';
        deps.els.layerHost.appendChild(m);
    }
    return m;
    }

    function hideSplitMask() {
    const m = document.getElementById('split-mask');
    if (m) m.style.display = 'none';
    deps.syncAllBrowserTabs?.();
    }

// ===== 面包屑与结构树历史 =====
    function renderBreadcrumb(path: any) {
    deps.els.breadcrumb.textContent = '';
    if (!path) return;
    const parts = String(path).split(/[\\/]+/).filter(Boolean);
    let display = parts;
    if (parts.length > 6) {
        display = [parts[0], '…', ...parts.slice(-4)];
    }
    display.forEach((seg, i) => {
        if (i > 0) {
            const sep = document.createElement('span');
            sep.className = 'crumb-sep';
            sep.innerHTML = iconSvg('chevron-right', 12);
            deps.els.breadcrumb.appendChild(sep);
        }
        const s = document.createElement('span');
        s.className = 'crumb' + (i === display.length - 1 ? ' crumb-last' : '');
        s.textContent = seg;
        deps.els.breadcrumb.appendChild(s);
    });
    }

    function treeHistory(action: any) {
    if (!deps.editor || !deps.editor.dom) return;
    const active = document.activeElement;
    if (active && deps.els.tabsHost.contains(active) && (active as HTMLElement).blur) (active as HTMLElement).blur();
    const btn = deps.editor.dom[action];
    if (btn && !btn.disabled) (btn as HTMLElement).click();
    }

    function textArea() {
    if (!deps.editor) return null;
    if (deps.editor.textarea) return deps.editor.textarea;
    const pane = deps.file && deps.file.pane ? deps.file.pane : deps.els.tabsHost;
    return pane.querySelector('textarea.jsoneditor-text');
    }

    function toggleFocusedNode(action: any) {
    const active = document.activeElement;
    if (!active || !deps.els.tabsHost.contains(active)) return;
    const tr = active.closest('tr');
    if (!tr) return;
    const btn = tr.querySelector('button.jsoneditor-collapsed, button.jsoneditor-expanded');
    if (!btn) return;
    const collapsed = btn.classList.contains('jsoneditor-collapsed');
    if (action === 'expand' && collapsed) (btn as HTMLElement).click();
    if (action === 'collapse' && !collapsed) (btn as HTMLElement).click();
    }

// ===== 文档快照与补丁标记 =====
    function snapshotActiveDoc() {
    if (!deps.file || !deps.editor) return;
    deps.file.text = deps.editor.getText();
    deps.file.mode = deps.currentMode;
    deps.file.dirty = deps.dirty;
    // 预览滚动位置存进 doc：切标签时 pane 被摘除插回会让 DOM scrollTop 归零，先存下来
    deps.capturePreviewScroll?.(deps.file);
    if (deps.file.splitActive && deps.file.htmlFrame) deps.file.htmlFrame.srcdoc = '';
    }

    function patchRootPath() {
    if (deps.explorer && typeof deps.explorer.getRoot === 'function') return deps.explorer.getRoot() || '';
    return deps.workspaceFolder || '';
    }

    // 补丁在代码视图里除 token 着色外，给整行铺淡底色（Ace marker，fullLine）。
    // 超过 5000 行只保留 token 着色，避免 marker 过多拖慢滚动。
    function refreshPatchMarkers(doc: any) {
    const ace = doc && doc.editor && doc.editor.aceEditor;
    if (!ace || !doc.format || !doc.format.patch) return;
    const session = ace.session;
    if (!session) return;
    for (const id of (doc._patchMarkers || [])) {
        try { session.removeMarker(id); } catch (e) {}
    }
    doc._patchMarkers = [];
    const total = session.getLength();
    if (total > 5000) return;
    const aceLib = window.ace;
    if (!aceLib || typeof aceLib.require !== 'function') return;
    let Range: any = null;
    try { Range = aceLib.require('ace/range').Range; } catch (e) { return; }
    if (!Range) return;
    for (let row = 0; row < total; row += 1) {
        const text = session.getLine(row) || '';
        if (text.startsWith('+++') || text.startsWith('---')) continue;
        let cls = '';
        if (text.startsWith('+')) cls = 'dl-diff-add-line';
        else if (text.startsWith('-')) cls = 'dl-diff-del-line';
        if (!cls) continue;
        try {
            doc._patchMarkers.push(session.addMarker(new Range(row, 0, row, 1), cls, 'fullLine'));
        } catch (e) {
            break;
        }
    }
    }

// ===== 新建文档（文件 / 虚拟标签页） =====
    // 只在同一任务内交接预检结果，后台标签不长期持有解析树。
    const validatedTrees = new WeakMap<object, {source: string; format: DetectedFormat; value: any}>();
    function takeTree(doc: any) {
        const cached = validatedTrees.get(doc);
        validatedTrees.delete(doc);
        if (cached && cached.source === doc.content && cached.format === doc.format) return cached.value;
        return doc.format.parse(doc.content || '');
    }

    function createDoc(data: any) {
    if (data.binary) {        return {
            id: ++deps.docSeq,
            path: data.path,
            name: data.name,
            size: data.size,
            hexShown: data.hexShown || data.size,
            eol: data.eol || 'lf',
            hasBom: false,
            large: false,
            enc: 'binary',
            content: data.content,
            format: data.pdf ? formats.pdf : (data.model ? formats.model : (data.document ? formats.document : (data.image ? formats.image : (data.video ? formats.video : (data.audio ? formats.audio : formats.bytes))))),
            image: !!data.image,
            video: !!data.video,
            audio: !!data.audio,
            document: data.document || '',
            pdf: !!data.pdf,
            model: !!data.model,
            treeAvailable: false,
            parseError: null,
            // 媒体文档首屏就是它自己的视图（规则单一来源见 core/formats.js）
            mode: defaultMediaMode(data) || 'binary',
            text: null,
            rawText: null,
            dirty: false,
            untitled: false,
            binary: true,
            bases: {tree: null, code: null},
            savedText: data.content,
            diskMtime: data.mtime || '',
            readOnlyLocked: !!data.readOnly,
            readOnlyFixed: !!data.readOnlyFixed,
        };
    }
    const preview = detectFormat(String(data.name || ''), '') as DetectedFormat;
    const fsPreview = deps.getFormatSettings(preview.id);
    const format = detectFormat(String(data.name || ''), data.content) as DetectedFormat;
    const fs = deps.getFormatSettings(format.id);
    // 结构树对中间档/大文件一律不建：解析本身就是最重的那一步
    let treeAvailable = !(data.large || data.heavy || format.rawOnly);
    let parsed: any;
    let parseError: any = null;
    if (treeAvailable && !String(data.content || '').trim()) {
        treeAvailable = false;
    } else if (treeAvailable) {
        try {
            parsed = format.parse?.(data.content);
        } catch (e) {
            treeAvailable = false;
            parseError = e;
        }
    }
    const ext = (String(data.name || '').split('.').pop() || '').toLowerCase();
    // CMakeLists.txt / Makefile / .gitignore 等已知文件名按代码视图打开（带语法高亮），不算纯文本
    const plainTextView = format.id === 'text' && deps.plainTextExtensions.has(ext)
        && !isKnownCodeFileName(data.name) && !data.large;
    const preferredMode = plainTextView ? 'text' : format.preview
        ? (['split', 'preview', 'code', 'text'].includes(fs.view) ? fs.view : 'preview')
        : format.table
            ? (['table', 'tree', 'text'].includes(fs.view) ? fs.view : 'table')
            : (fs.view === 'code' || fs.view === 'text' ? fs.view : 'tree');
    const doc = {
        id: ++deps.docSeq,
        path: data.path,
        name: data.name,
        size: data.size,
        eol: data.eol,
        hasBom: data.hasBom,
        large: data.large,
        // 中间档（5–10 MB）：可编辑但降能力（结构树 / 折叠 / 补全 / 整行高亮）
        heavy: !!data.heavy,
        // 单行超长被截断（createDocEditor 里判定并置位）
        lineTruncated: false,
        enc: data.enc,
        content: data.content,
        format,
        treeAvailable,
        parseError,
        mode: format.patch ? 'patch' : (plainTextView ? 'text' : format.preview ? (data.large ? 'code' : preferredMode) : (treeAvailable ? preferredMode : 'code')),
        text: null,
        rawText: treeAvailable ? data.content : null,
        dirty: false,
        untitled: false,
        binary: false,
        bases: {tree: null, code: null, text: null, table: null, preview: null},
        savedText: data.content,
        bookmarks: new Set(),
        diskMtime: data.mtime || '',
        diskVersion: data.version || '',
        // 标签页只读锁：只作用于本 doc；全局锁在 settings.readOnlyMode（判定统一走 core/readonly.js）
        // readOnlyFixed = 固定只读（审阅快照），不可解锁
        readOnlyLocked: !!data.readOnly,
        readOnlyFixed: !!data.readOnlyFixed,
        // 只读审阅文档：虚拟 .diff，走 patch 视图但不做预检、不允许应用
        patchReview: !!data.patchReview,
        reviewNotes: Array.isArray(data.reviewNotes) ? data.reviewNotes : [],
    };
    if (treeAvailable && doc.mode === 'tree' && parsed !== undefined) {
        validatedTrees.set(doc, {source: data.content, format, value: parsed});
        queueMicrotask(() => validatedTrees.delete(doc));
    }
    return doc;
    }

    function setFilename(name: any, path: any) {
    deps.els.filenameText.textContent = name || '';
    deps.els.filename.dataset.tip = path || name || '';
    const icon = deps.els.filenameIcon;
    icon.textContent = '';
    icon.className = 'title-icon';
    delete icon.dataset.fi;
    delete icon.dataset.fiName;
    if (!name || name === '未打开文件') return;
    const spec = fileIconSpec(name);
    icon.innerHTML = spec.svg;
    icon.classList.add(spec.className);
    icon.dataset.fi = spec.id;
    icon.dataset.fiName = name;
    }

// ===== 外部文件变更与路径动作 =====
    async function handleAIWorkspaceFileChanged(path: any) {
    // 文件树不做整树全量刷新：那会清空整棵树、丢掉展开态、逐级重载并抢滚动位置，
    // 连续编辑时看起来就是「一直闪」。改为轻量差量通知（纯内容修改零重绘）。
    const explorer = deps.explorer;
    if (explorer && typeof explorer.notifyFileChange === 'function') explorer.notifyFileChange(path);
    const doc = deps.findDocByPath(path);
    if (!doc) return;
    if (doc.dirty) {
        const detail = 'AI 已修改 ' + doc.name + '，但编辑器中有未保存修改，未自动重载';
        deps.flash(detail, true);
        // B 级：AI 改了磁盘但本地有未保存内容，用户没注意就可能保存覆盖回去。
        notifyFailure('AI 修改的文件未重载', detail, {key: 'stale-ai:' + doc.name, kind: 'error'});
        return;
    }
    if (doc === deps.file) {
        const ok = await deps.reloadActive({quiet: true});
        if (ok) deps.flash('AI 已修改并重载 ' + doc.name);
    } else {
        doc.staleOnDisk = true;
        deps.flash('AI 已修改 ' + doc.name + '，切换到该标签时自动重载');
    }
    }

    // 草稿正文（判空用）：编辑器优先，还没建编辑器时退回 doc.text
    function draftTextOf(doc: any) {
    if (!doc) return '';
    if (doc.editor && typeof doc.editor.getText === 'function') {
        try {
            return doc.editor.getText();
        } catch (e) {}
    }
    return doc.text == null ? '' : String(doc.text);
    }

    function showPathInFolder(path: any) {
    if (!path) return;
    deps.backend.ShowInFolder(path).catch((e: any) => deps.flash('打开文件位置失败：' + e, true));
    }

    // 用系统默认关联程序打开（标签页 / 文件树右键共用）：不经过命令行，空格与中文路径都安全。
    function openWithDefaultApp(path: any) {
    if (!path) return;
    if (!deps.backend.OpenWithDefaultApp) {
        deps.flash('当前版本不支持用默认应用打开', true);
        return;
    }
    Promise.resolve(deps.backend.OpenWithDefaultApp(path))
        .catch((e: any) => deps.flash('用默认应用打开失败：' + e, true));
    }

    async function reopenClosedTab() {
        const entry = deps.closedTabs.pop();
        if (!entry) return null;
        deps.activityLog.log('tab.reopen', entry.name, {});
        await deps.openPath(entry.path);
        return entry.path;
    }

    return {
        groupDocs,
        leafDepth,
        splitReplaceLeaf,
        docInfoOf,
        makeSplitDivider,
        syncTabSpacer,
        viewIconFor,
        viewDisabledFor,
        virtualTabIcon,
        taskSnippetForTab,
        tabLockTitle,
        ensureSplitMask,
        hideSplitMask,
        renderBreadcrumb,
        treeHistory,
        textArea,
        toggleFocusedNode,
        snapshotActiveDoc,
        patchRootPath,
        refreshPatchMarkers,
        createDoc, takeTree,
        setFilename,
        handleAIWorkspaceFileChanged,
        draftTextOf,
        showPathInFolder,
        openWithDefaultApp,
        reopenClosedTab,
    };
}
