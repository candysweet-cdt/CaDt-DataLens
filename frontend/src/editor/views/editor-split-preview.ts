// editor-split-preview.js：从 editor-groups.js 拆出的域模块（factory + 显式依赖注入）。
// 分屏与预览视图族：Markdown 预览 + 分屏双向滚动同步、HTML 预览、SVG 渲染、
// 图片/二进制/纯文本视图，及各 enter/show/hide/leave 分发器。
//
// deps 经 Object.create 委托继承 editor-groups 的 getter 集，另接
// applyAceMode / updateStatus / showBanner / syncTabViewTools /
// patchMarkdownPreview / renderMarkdownBlocksHtml 的转发箭头。
import {iconSvg} from '../../core/icons.ts';
import {imagePickPoint, formatColorHex, formatColorRgb} from '../tools/image-pick.ts';
import {formatBytes} from '../../core/humanize.ts';
import {classifyMarkdownLink, neutralizeLocalLinkTargets, resolveMarkdownLocalPath} from '../../core/render/markdown.ts';
import {planWidgetEnvOf} from '../../core/render/plan-widgets.ts';
import {parkWidgetsForRerender, restoreParkedWidgets} from '../../core/render/widget.ts';
import {mountMarkdownLiveView} from './markdown-live-view.ts';
import {markdownImageExtOf, markdownImageName, planMarkdownImageSave} from './markdown-image-paste.ts';

// 宿主注入的 deps：只列工厂体实际读取的键（注入点在 main.js，键类型保持宽松）。
interface SplitPreviewDeps {
    applyAceMode: any;
    applyReadOnlyToDoc: any;
    backend: any;
    copyText: any;
    ctxMenu?: any;
    currentMode: any;
    // AI 面板（经 deps 透传）：计划文档预览调它的 enhancePlanWidgets 挂载可视化卡片
    aiPanel?: any;
    file: any;
    flash: any;
    markdownRenderer: any;
    openBrowserTab: any;
    openPath: any;
    parentFolderOf: any;
    patchMarkdownPreview: any;
    pathWithinValue: any;
    persistSettingsLight: any;
    renderMarkdownBlocksHtml: any;
    renderMermaidBlocks: any;
    resolveMarkdownImages: any;
    rt: any;
    setDragCursor: any;
    settings: any;
    showBanner: any;
    splitKindFor: any;
    switchMode: any;
    syncTabViewTools: any;
    updateSearchState: any;
    updateStatus: any;
    workspaceFolder: any;
}

export function createEditorSplitPreview(deps: SplitPreviewDeps) {

// 计划文档预览的可视化卡片挂载：复用 AI 面板的 enhanceWidgets 链路（deps.aiPanel 已由 main 透传，不新增接线）
function enhancePlanWidgetsOf(root: any, doc: any) {
    const fn = deps.aiPanel && deps.aiPanel.enhancePlanWidgets;
    if (typeof fn === 'function') fn(root, String((doc && doc.id) || 'plan-doc'));
}

function createMarkdownPreview(doc: any) {
    if (doc.previewEl || !doc.pane) return;
    const wrap = document.createElement('div');
    wrap.className = 'md-preview-view';
    const scroll = document.createElement('div');
    scroll.className = 'md-preview-scroll';
    const body = document.createElement('div');
    body.className = 'md-preview';
    scroll.appendChild(body);
    wrap.appendChild(scroll);
    doc.pane.appendChild(wrap);
    doc.previewEl = wrap;
    doc.previewScroll = scroll;
    doc.previewBody = body;
    // 纯预览模式的滚动持久化：无论是否分屏，用户滚动都记进 doc.previewScrollTop，
    // 切标签回来能恢复（分屏时 hookPreviewScrollSync 会接管，这里只处理纯预览）。
    scroll.addEventListener('scroll', () => {
        if (doc.splitActive && doc.splitKind === 'markdown') return;
        doc.previewScrollTop = Math.round(scroll.scrollTop || 0);
    });
    wrap.addEventListener('click', (e: any) => {
        const a = e.target.closest('a');
        if (!a) return;
        // 本地文件链接已被 neutralizeLocalLinkTargets 去掉 href，原值在 data-md-href
        const href = (a.getAttribute('data-md-href') || a.getAttribute('href') || '').trim();
        if (!href) return;
        // 一律 preventDefault：否则 Ctrl/中键点击会让 WebView2 把相对 URL（如 #锚点）
        // 解析成 wails.localhost/#... 交给系统浏览器，报 ERR_CONNECTION_REFUSED。
        e.preventDefault();
        if (href.startsWith('#')) {
            // 文内锚点：在预览滚动容器内自行定位，不走浏览器 hash 导航。
            let id = href.slice(1);
            try { id = decodeURIComponent(id); } catch (_) {}
            let hit: any = null;
            try {
                hit = doc.previewBody.querySelector('[id="' + id.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"]');
            } catch (_) {}
            if (hit && doc.previewScroll) {
                const top = hit.getBoundingClientRect().top
                    - doc.previewScroll.getBoundingClientRect().top
                    + doc.previewScroll.scrollTop;
                doc.previewScroll.scrollTop = top;
                doc.previewScrollTop = Math.round(top);
            }
            return;
        }
        const target = classifyMarkdownLink(href);
        // http(s) 默认用内置浏览器标签页打开；宿主没注入（辅助窗口 / 旧宿主）时退回系统浏览器，
        // 不让链接变成死链。mailto 没有内嵌邮件客户端，只能交给系统默认程序。
        if (target.kind === 'external' && typeof deps.openBrowserTab === 'function') {
            deps.openBrowserTab(target.value, '');
            return;
        }
        if (target.kind === 'external' || target.kind === 'mailto') {
            if (deps.rt && deps.rt.BrowserOpenURL) deps.rt.BrowserOpenURL(target.value);
            else window.open(target.value, '_blank', 'noopener');
            return;
        }
        if (target.kind !== 'local') return;
        // 相对链接（README.en.md / docs/a.md / 图片）：按本文档所在目录解析成本地绝对路径，
        // 再用打开族的同一入口开标签（图片会落到图片视图，目录会落到工作区）。
        const abs = resolveMarkdownLocalPath(doc.path || '', target.value);
        if (!abs) {
            deps.flash('当前文档尚未保存到磁盘，无法解析相对链接', true);
            return;
        }
        if (typeof deps.openPath === 'function') deps.openPath(abs);
    });
    // 本地链接已被剥掉 href，浏览器不会再为它补「回车即点击」；带 role=link/tabindex 进入
    // Tab 序列后由这里补上激活，键盘可达性与普通链接一致。
    wrap.addEventListener('keydown', (e: any) => {
        if (e.key !== 'Enter') return;
        const a = e.target.closest && e.target.closest('a[data-md-href]');
        if (!a) return;
        e.preventDefault();
        a.click();
    });
}

function renderMarkdownPreview(doc: any, opts: any = {}) {
    if (!doc || !doc.editor || !doc.previewBody) return;
    if (doc.markdownLive) {
        doc.markdownLive.refresh();
        return;
    }
    // 计划文档预览开可视化围栏（只认虚拟计划标签，见 core/render/plan-widgets.ts）
    const widgetEnv = planWidgetEnvOf(doc, deps.settings);
    // doc.previewScrollTop 是预览滚动的持久真源（存 doc 上，不依赖 DOM）。
    // 切标签时 pane 被摘除插回会让 DOM scrollTop 归零，所以恢复要用它，不能读当前 DOM。
    const scrollTop = Number.isFinite(doc.previewScrollTop) ? doc.previewScrollTop : 0;
    try {
        const patched = !!(opts.incremental && deps.patchMarkdownPreview(doc));
        // 整页重建会销毁已挂载的可视化卡（HTML 活卡重挂会重跑脚本）：先摘出，写完按同键移植回去。
        const parked = widgetEnv && !patched ? parkWidgetsForRerender(doc.previewBody) : [];
        if (!patched) doc.previewBody.innerHTML = deps.renderMarkdownBlocksHtml(doc.editor.getText(), widgetEnv || undefined);
        if (parked.length) restoreParkedWidgets(parked, doc.previewBody);
        // 本地文件链接去掉 href（否则 WebView2 把相对地址解析成 http://wails.localhost/…，
        // 悬停 / 右键复制 / 中键都当成网页地址）：原值存 data-md-href，点击时按文档目录解析。
        neutralizeLocalLinkTargets(doc.previewBody);
        deps.resolveMarkdownImages(doc);
    } catch (e) {
        doc.previewBody.textContent = 'Markdown 渲染失败：' + (e as Error).message;
    }
    if (doc.previewScroll) doc.previewScroll.scrollTop = scrollTop;
    // 分屏时以 Ace 滚动为真源做对齐；纯预览模式保持上面的持久滚动位置。
    if (doc.splitActive && doc.splitKind === 'markdown') mdSyncScrollFromAce(doc);
    deps.renderMermaidBlocks(doc.previewBody);
    // 计划文档：把 .ai-widget 占位升级成卡片（与 AI 回答同一条 enhanceWidgets）
    if (widgetEnv) enhancePlanWidgetsOf(doc.previewBody, doc);
}

// 切标签回来、DOM 布局稳定后恢复预览滚动：纯预览用持久值，分屏用 Ace 滚动对齐。
// 供 editor-groups 的 activateDoc 在 ace.resize() 之后调用——此时 scrollHeight 已就绪，
// mdSyncScrollFromAce 才能算出正确的 max。
function restorePreviewScroll(doc: any) {
    if (!doc || !doc.previewScroll) return;
    if (doc.splitActive && doc.splitKind === 'markdown') {
        mdSyncScrollFromAce(doc);
        return;
    }
    if (Number.isFinite(doc.previewScrollTop)) {
        try { doc.previewScroll.scrollTop = doc.previewScrollTop; } catch (e) {}
    }
}

// 切走标签前把预览滚动位置存进 doc（DOM 摘除插回会归零，必须先存）。
function capturePreviewScroll(doc: any) {
    if (!doc || !doc.previewScroll) return;
    // 调用方只对活动（可见）doc 调用，DOM scrollTop 有效，可无条件存（含滚回顶部的 0）
    doc.previewScrollTop = Math.round(doc.previewScroll.scrollTop || 0);
}

function showMarkdownPreview(doc: any) {
    if (!doc || !doc.format.preview) return;
    createMarkdownPreview(doc);
    if (doc.pane) doc.pane.classList.add('preview-active');
    if (doc.mode === 'md-live' && !doc.markdownLive) {
        doc.markdownLive = mountMarkdownLiveView({
            body: doc.previewBody,
            ace: doc.editor.aceEditor,
            tableHost: {menu: deps.ctxMenu, copy: deps.copyText, flash: deps.flash},
            renderHtml: deps.renderMarkdownBlocksHtml,
            parse: text => deps.markdownRenderer.parse(text, {allowHtml: true}),
            parseInline: text => deps.markdownRenderer.parseInline(text, {allowHtml: true}),
            saveImage: (dataUrl: string) => saveMarkdownImage(dataUrl),
            afterRender: () => {
                neutralizeLocalLinkTargets(doc.previewBody);
                deps.resolveMarkdownImages(doc);
                deps.renderMermaidBlocks(doc.previewBody);
                if (planWidgetEnvOf(doc, deps.settings)) enhancePlanWidgetsOf(doc.previewBody, doc);
            },
        });
        return;
    }
    renderMarkdownPreview(doc);
}

// —— Markdown 粘贴图片落盘（docs/unfinished-plans/markdown-live-edit-handoff.md）——
// 位置与引用路径按设置（Markdown 预览页）：文档子目录 / AppData + 相对 / 绝对。
// 保存失败（目录不可得 / 后端写盘失败）只提示不插入，编辑内容保持原状。
async function saveMarkdownImage(dataUrl: string): Promise<string | undefined> {
    const mime = /^data:(image\/[a-z0-9+.-]+);/i.exec(dataUrl)?.[1] || 'image/png';
    const name = markdownImageName() + '.' + markdownImageExtOf(mime);
    const settingsValue = deps.settings || {};
    const wantsAppData = settingsValue.mdImageLocation === 'appdata' || !(deps.file && deps.file.path);
    let appDataDir = '';
    if (wantsAppData) {
        try {
            appDataDir = String(await deps.backend.GetAppDataDir() || '');
        } catch (e) {
            appDataDir = '';
        }
        if (!appDataDir) {
            deps.flash('无法获取应用数据目录，图片未保存', true);
            return;
        }
    }
    const plan = planMarkdownImageSave({
        location: wantsAppData ? 'appdata' : 'doc',
        style: settingsValue.mdImagePath === 'absolute' ? 'absolute' : 'relative',
        docPath: (deps.file && deps.file.path) || '',
        appDataDir,
        subdir: String(settingsValue.mdImageDir ?? 'assets'),
        name,
    });
    if (!plan) {
        deps.flash('图片保存位置不可用', true);
        return;
    }
    try {
        await deps.backend.SaveDataURL(plan.fsPath, dataUrl);
    } catch (e) {
        deps.flash('图片保存失败：' + (((e as Error)?.message) || e), true);
        return;
    }
    return plan.mdPath;
}

function hideMarkdownPreview(doc: any) {
    if (!doc || !doc.pane) return;
    doc.markdownLive?.dispose();
    delete doc.markdownLive;
    doc.pane.classList.remove('preview-active');
    if (doc === deps.file && doc.editor && doc.editor.aceEditor) {
        try {
            doc.editor.aceEditor.resize();
        } catch (e) {}
    }
}

function enterMarkdownPreview(doc: any, mode: 'preview' | 'md-live' = 'preview') {
    if (!doc || !doc.format.preview || !doc.editor) return;
    if (doc.large) {
        deps.flash('大文件不支持 Markdown 预览', true);
        return;
    }
    if (mode === 'md-live' && doc.format.id !== 'markdown') return;
    doc.loading = true;
    try {
        // 代码视图和即时编辑共用 Ace 会话。setText 会重置撤销历史，
        // 只有从底层纯文本视图建新 Ace 时需要重新灌入原文。
        const text = doc.editor.getText();
        const hadAce = !!doc.editor.aceEditor;
        doc.editor.setMode('code');
        if (!hadAce) doc.editor.setText(text);
        doc.text = text;
        if (!doc.dirty && doc.bases[mode] == null) doc.bases[mode] = text;
        doc.mode = mode;
        deps.currentMode = mode;
        deps.applyReadOnlyToDoc(doc);
        showMarkdownPreview(doc);
        deps.updateStatus();
        deps.updateSearchState();
        if (mode === 'md-live') doc.previewBody.focus({preventScroll: true});
    } catch (e) {
        deps.flash('切换预览失败：' + (e as Error).message, true);
    } finally {
        doc.loading = false;
    }
}

function leaveMarkdownPreview(doc: any, mode: any) {
    if (!doc || !doc.editor) return;
    hideMarkdownPreview(doc);
    doc.mode = mode;
    deps.currentMode = mode;
    const loading = doc.loading;
    doc.loading = true;
    try {
        doc.editor.setMode(mode);
    } catch (e) {
        deps.flash('切换视图失败：' + (e as Error).message, true);
    } finally {
        doc.loading = loading;
    }
    // 预览底层编辑器本来就是 code 模式，setMode('code') 不会触发 onModeChange，
    // 必须显式应用 Markdown 等语法模式（否则残留 jsoneditor 默认 JSON 模式）
    if (doc === deps.file && mode === 'code') deps.applyAceMode(true);
    if (doc === deps.file && mode === 'code') doc.editor.aceEditor?.focus();
    deps.updateStatus();
    deps.updateSearchState();
}

// ---- 单标签页分屏：左源码 / 右预览 ----

function splitRatioFor(doc: any) {
    const r = Number(doc && doc.splitRatio != null ? doc.splitRatio : deps.settings.splitRatio);
    return Number.isFinite(r) ? Math.min(0.85, Math.max(0.15, r)) : 0.5;
}

function ensureSplitDivider(doc: any) {
    if (doc.splitDivider || !doc.pane) return;
    const bar = document.createElement('div');
    bar.className = 'vp-split-divider';
    doc.pane.appendChild(bar);
    bar.addEventListener('mousedown', (e) => {
        if (e.button !== 0 || !doc.pane) return;
        const rect = doc.pane.getBoundingClientRect();
        if (rect.width < 40) return;
        const startX = e.clientX;
        const startRatio = splitRatioFor(doc);
        deps.setDragCursor('ew');
        document.body.style.userSelect = 'none';
        const move = (ev: any) => {
            const ratio = Math.min(0.85, Math.max(0.15, startRatio + (ev.clientX - startX) / rect.width));
            doc.splitRatio = ratio;
            doc.pane.style.setProperty('--split-ratio', String(ratio));
            if (!doc._splitResizePending) {
                doc._splitResizePending = true;
                requestAnimationFrame(() => {
                    doc._splitResizePending = false;
                    if (doc.editor && doc.editor.aceEditor) {
                        try { doc.editor.aceEditor.resize(); } catch (err) {}
                    }
                });
            }
        };
        const up = () => {
            window.removeEventListener('mousemove', move);
            window.removeEventListener('mouseup', up);
            deps.setDragCursor(null);
            document.body.style.userSelect = '';
            deps.settings.splitRatio = doc.splitRatio;
            // 轻量落盘出口：splitRatio 是每窗独立键，广播到对端会被剥掉，但出口必须统一
            deps.persistSettingsLight();
        };
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
        e.preventDefault();
    });
    doc.splitDivider = bar;
}

// ---- Markdown 分屏滚动同步：左源码滚动 → 右预览按比例跟随（单向，不回环） ----

function mdSyncScrollFromAce(doc: any) {
    if (!doc || !doc.splitActive || doc.splitKind !== 'markdown') return;
    if (deps.settings.mdScrollSync === false) return;
    const scroll = doc.previewScroll;
    const ace = doc.editor && doc.editor.aceEditor;
    if (!scroll || !ace) return;
    let ratio = 0;
    try {
        // 比例统一用屏幕坐标系（像素同源）：文档行经 documentToScreenRow 转换，
        // 否则开启自动换行时与反向（预览→源码按像素驱动）的坐标系不一致
        const firstDoc = ace.getFirstVisibleRow();
        const first = ace.session.documentToScreenRow(firstDoc, 0);
        const last = ace.session.documentToScreenRow(ace.getLastVisibleRow(), 0);
        const visRows = Math.max(1, last - first + 1);
        const denom = ace.session.getScreenLength() - visRows;
        ratio = denom > 0 ? Math.min(1, Math.max(0, first / denom)) : 0;
    } catch (e) {
        return;
    }
    const max = scroll.scrollHeight - scroll.clientHeight;
    if (max <= 0) return;
    doc._previewEcho = Math.round(ratio * max);
    scroll.scrollTop = doc._previewEcho;
    doc.previewScrollTop = doc._previewEcho;
}

// 反方向：预览滚动 → 源码跟随。该内核 session.setScrollTop 收像素
// （scrollToLine 内部就是 getPixelPosition(row).top 直接喂给 setScrollTop）。
function mdSyncScrollFromPreview(doc: any) {
    if (!doc || !doc.splitActive || doc.splitKind !== 'markdown') return;
    if (deps.settings.mdScrollSync === false) return;
    const scroll = doc.previewScroll;
    const ace = doc.editor && doc.editor.aceEditor;
    if (!scroll || !ace) return;
    const denom = scroll.scrollHeight - scroll.clientHeight;
    if (denom <= 0) return;
    const ratio = Math.min(1, Math.max(0, scroll.scrollTop / denom));
    try {
        const lineHeight = ace.renderer.lineHeight || 16;
        const scroller = ace.renderer.scroller || ace.container;
        const maxPx = Math.max(0, ace.session.getScreenLength() * lineHeight - scroller.clientHeight);
        if (maxPx <= 0) return;
        doc._aceEcho = Math.round(ratio * maxPx);
        ace.session.setScrollTop(doc._aceEcho);
    } catch (e) {}
}

// hookPreviewScrollSync 监听预览滚动做反向同步；自激事件（左源码写入引起）值与
// _previewEcho 相同，直接忽略，防止两侧互相追逐。
function hookPreviewScrollSync(doc: any) {
    const scroll = doc && doc.previewScroll;
    if (!scroll || doc._splitPreviewHooked === scroll) return;
    doc._splitPreviewHooked = scroll;
    const onScroll = () => {
        if (!doc.splitActive || doc.splitKind !== 'markdown') return;
        if (deps.settings.mdScrollSync === false) return;
        if (Math.round(scroll.scrollTop) === doc._previewEcho) return;
        mdSyncScrollFromPreview(doc);
    };
    scroll.addEventListener('scroll', onScroll);
    doc._splitPreviewDetach = () => {
        scroll.removeEventListener('scroll', onScroll);
        doc._splitPreviewHooked = null;
        doc._splitPreviewDetach = null;
    };
}

// hookSplitScrollSync 挂 Ace 滚动监听；setMode 可能更换 session，用 changeSession 重新挂。
// changeScrollTop 触发时渲染层还没更新到新位置，延一帧再读，否则比例会慢一拍。
function hookSplitScrollSync(doc: any) {
    const ace = doc && doc.editor && doc.editor.aceEditor;
    if (!ace || doc._splitSyncAce === ace) return;
    unhookSplitScrollSync(doc);
    // changeScrollTop 回调参数就是滚动值（像素）：预览反向驱动写入的值与 _aceEcho 相同，忽略
    const onScroll = (top: any) => {
        if (top != null && Math.round(top) === doc._aceEcho) return;
        if (doc._splitSyncRaf) cancelAnimationFrame(doc._splitSyncRaf);
        doc._splitSyncRaf = requestAnimationFrame(() => {
            doc._splitSyncRaf = 0;
            mdSyncScrollFromAce(doc);
        });
    };
    const attach = (sess: any) => {
        if (!sess || sess === doc._splitSyncSession) return;
        detachSession();
        doc._splitSyncSession = sess;
        sess.on('changeScrollTop', onScroll);
    };
    const detachSession = () => {
        if (doc._splitSyncSession) {
            try { doc._splitSyncSession.off('changeScrollTop', onScroll); } catch (e) {}
            doc._splitSyncSession = null;
        }
    };
    const onSession = (e: any) => attach(e && e.session ? e.session : ace.session);
    doc._splitSyncAce = ace;
    doc._splitSyncDetach = () => {
        detachSession();
        try { ace.off('changeSession', onSession); } catch (e) {}
    };
    attach(ace.session);
    ace.on('changeSession', onSession);
}

function unhookSplitScrollSync(doc: any) {
    if (doc && doc._splitSyncDetach) {
        try { doc._splitSyncDetach(); } catch (e) {}
    }
    if (doc) {
        if (doc._splitSyncRaf) {
            cancelAnimationFrame(doc._splitSyncRaf);
            doc._splitSyncRaf = 0;
        }
        doc._splitSyncAce = null;
        doc._splitSyncDetach = null;
        doc._splitSyncSession = null;
    }
}

function createHtmlPreviewView(doc: any) {
    if (doc.htmlPreviewEl || !doc.pane) return;
    const wrap = document.createElement('div');
    wrap.className = 'html-preview-view';
    const frame = document.createElement('iframe');
    frame.className = 'html-preview-frame';
    frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals allow-popups');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.title = doc.name || 'HTML 预览';
    wrap.appendChild(frame);
    doc.pane.appendChild(wrap);
    doc.htmlPreviewEl = wrap;
    doc.htmlFrame = frame;
}

function relativeDirUrl(root: any, filePath: any) {
    const norm = (p: any) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const r = norm(root);
    const d = norm(deps.parentFolderOf(filePath));
    if (!r || !d) return '';
    if (d.toLowerCase() === r.toLowerCase()) return '';
    if (!d.toLowerCase().startsWith(r.toLowerCase() + '/')) return '';
    return d.slice(r.length + 1).split('/').filter(Boolean).map(encodeURIComponent).join('/') + '/';
}

async function ensureHtmlPreviewRoot(doc: any) {
    if (doc.htmlPreviewRoot || !doc.path || !deps.backend.RegisterPreviewRoot) return;
    let root = '';
    if (deps.workspaceFolder && deps.pathWithinValue(deps.workspaceFolder, doc.path)) root = deps.workspaceFolder;
    else root = deps.parentFolderOf(doc.path);
    if (!root) return;
    try {
        const token = await deps.backend.RegisterPreviewRoot(root);
        if (token) doc.htmlPreviewRoot = {root, token};
    } catch (e) {}
}

function injectHtmlBase(text: any, baseTag: any) {
    const src = String(text || '');
    if (!baseTag) return src;
    const doctype = /^\s*<!doctype[^>]*>/i.exec(src);
    if (doctype) return src.slice(0, doctype[0].length) + baseTag + src.slice(doctype[0].length);
    return baseTag + src;
}

// HTML 预览 iframe 的页内锚点守卫（随 <base> 注入文档头部）：
// <base href="/__local/<token>/" target="_blank"> 会让页内 `#锚点` 被解析成
// http://wails.localhost/__local/<token>/#锚点 并在新窗口打开（系统浏览器报拒绝连接）。
// iframe 是 sandbox 不透明源，宿主碰不到它的 DOM，只能在 srcdoc 里注入脚本：
// 点击 `#` 锚点阻止默认导航，在 iframe 内自行 scrollIntoView（与 Markdown 预览同口径）。
const HTML_PREVIEW_ANCHOR_GUARD = '<script>(function(){'
    + 'function jump(a){var raw=a.getAttribute&&a.getAttribute("href");if(raw==null)return false;'
    + 'raw=String(raw).trim();if(raw.charAt(0)!=="#")return false;'
    + 'var id=raw.slice(1);try{id=decodeURIComponent(id);}catch(e){}'
    + 'var el=id?document.getElementById(id):null;'
    + 'if(!el&&id){var named=document.getElementsByName(id);el=named&&named.length?named[0]:null;}'
    + 'if(el&&el.scrollIntoView)el.scrollIntoView({block:"start"});'
    + 'else if(window.scrollTo)window.scrollTo(0,0);'
    + 'return true;}'
    + 'function linkOf(t){while(t&&t!==document){if(t.tagName==="A"||t.tagName==="AREA")return t;t=t.parentNode;}return null;}'
    + 'document.addEventListener("click",function(e){var a=linkOf(e.target);if(a&&jump(a))e.preventDefault();},true);'
    + 'document.addEventListener("auxclick",function(e){if(e.button!==1)return;var a=linkOf(e.target);if(a&&jump(a))e.preventDefault();},true);'
    + '})();</script>';

function renderHtmlPreview(doc: any) {
    if (!doc || !doc.htmlFrame || !doc.editor) return;
    const apply = () => {
        if (!doc.htmlFrame || !doc.editor) return;
        let base = '<base target="_blank">';
        if (doc.htmlPreviewRoot) {
            const sub = relativeDirUrl(doc.htmlPreviewRoot.root, doc.path);
            base = '<base href="/__local/' + doc.htmlPreviewRoot.token + '/' + sub + '" target="_blank">';
        }
        doc.htmlFrame.srcdoc = injectHtmlBase(doc.editor.getText(), base + HTML_PREVIEW_ANCHOR_GUARD);
    };
    if (doc.htmlPreviewRoot || doc.htmlRootTried || !doc.path) {
        apply();
        return;
    }
    doc.htmlRootTried = true;
    ensureHtmlPreviewRoot(doc).then(apply).catch(() => apply());
}

// ---- HTML 纯预览视图（与 Markdown 的 preview 同一套语义：占满内容区、底层编辑器留 code） ----

function showHtmlPreview(doc: any) {
    if (!doc) return;
    createHtmlPreviewView(doc);
    if (doc.pane) doc.pane.classList.add('html-preview-active');
    renderHtmlPreview(doc);
}

function hideHtmlPreview(doc: any) {
    if (!doc || !doc.pane) return;
    doc.pane.classList.remove('html-preview-active');
    if (doc === deps.file && doc.editor && doc.editor.aceEditor) {
        try {
            doc.editor.aceEditor.resize();
        } catch (e) {}
    }
}

function enterHtmlPreview(doc: any) {
    if (!doc || !doc.editor) return;
    if (doc.large) {
        deps.flash('大文件不支持 HTML 预览', true);
        return;
    }
    const text = doc.editor.getText();
    doc.loading = true;
    try {
        doc.editor.setMode('code');
        doc.editor.setText(text);
        doc.text = text;
        if (!doc.dirty && doc.bases.preview == null) doc.bases.preview = text;
        doc.mode = 'preview';
        deps.currentMode = 'preview';
        showHtmlPreview(doc);
        deps.updateStatus();
        deps.updateSearchState();
    } catch (e) {
        deps.flash('切换预览失败：' + (e as Error).message, true);
    } finally {
        doc.loading = false;
    }
}

function leaveHtmlPreview(doc: any, mode: any) {
    if (!doc || !doc.editor) return;
    hideHtmlPreview(doc);
    doc.mode = mode;
    deps.currentMode = mode;
    const loading = doc.loading;
    doc.loading = true;
    try {
        doc.editor.setMode(mode);
    } catch (e) {
        deps.flash('切换视图失败：' + (e as Error).message, true);
    } finally {
        doc.loading = loading;
    }
    // 预览底层编辑器一直是 code：setMode('code') 不触发 onModeChange，语法模式要显式应用
    if (doc === deps.file && mode === 'code') deps.applyAceMode(true);
    deps.updateStatus();
    deps.updateSearchState();
}

// 关闭标签页时释放 iframe（srcdoc 里的脚本 / 定时器随 iframe 一起退场）
function releaseHtmlPreview(doc: any) {
    if (!doc) return;
    const frame = doc.htmlFrame;
    doc.htmlFrame = null;
    doc.htmlPreviewEl = null;
    doc.htmlPreviewRoot = null;
    doc.htmlRootTried = false;
    if (frame) {
        try {
            frame.srcdoc = '';
            frame.remove();
        } catch (e) {}
    }
}

// SVG 渲染用的源文本：渲染视图下 jsoneditor 可能已把树值序列化成 JSON 填进编辑器，
// 真源保存在 _svgSrcText；其余情况以编辑器文本为准，最后回退打开时的原文。
function svgSourceFor(doc: any) {
    if (!doc) return '';
    if (doc.mode === 'render' && doc._svgSrcText != null && doc._svgSrcText.trim()) return doc._svgSrcText;
    let text = '';
    try { text = doc.editor ? doc.editor.getText() : ''; } catch (e) { text = ''; }
    if (!text.trim() && doc._svgSrcText != null && doc._svgSrcText.trim()) text = doc._svgSrcText;
    if (!text.trim() && doc.rawText != null) text = doc.rawText;
    return text;
}

function looksLikeSvg(text: any) {
    return /<svg[\s>]/i.test(String(text || ''));
}

// 渲染失败时隐藏 <img> 并在画布中央显示原因，避免只剩一片空白（图片 onerror 原本没有处理）
function setSvgRenderError(doc: any, message: any) {
    if (!doc || !doc.svgRenderImg) return;
    const status = doc.svgRenderStatus;
    if (!message) {
        doc.svgRenderError = '';
        doc.svgRenderImg.style.display = '';
        if (status) {
            status.classList.add('hidden');
            status.textContent = '';
        }
        return;
    }
    doc.svgRenderError = message;
    doc.svgRenderImg.style.display = 'none';
    if (status) {
        status.textContent = message;
        status.classList.remove('hidden');
    }
}

function renderSplitSvg(doc: any) {
    if (!doc || !doc.svgRenderImg || !doc.editor) return;
    const text = svgSourceFor(doc);
    if (!text || !text.trim()) {
        setSvgRenderError(doc, '当前没有可渲染的 SVG 源码');
        return;
    }
    if (!looksLikeSvg(text)) {
        setSvgRenderError(doc, '当前源码不是 SVG（缺少 <svg> 根元素），已停止渲染');
        return;
    }
    setSvgRenderError(doc, '');
    doc.svgRenderImg.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(text);
}

function renderSplitPreview(doc: any) {
    if (!doc || !doc.splitActive) return;
    if (doc.splitKind === 'markdown') renderMarkdownPreview(doc, {incremental: true});
    else if (doc.splitKind === 'svg') renderSplitSvg(doc);
    else if (doc.splitKind === 'html') renderHtmlPreview(doc);
}

function scheduleSplitPreview(doc: any) {
    if (!doc || !doc.splitActive) return;
    clearTimeout(doc.splitTimer);
    doc.splitTimer = setTimeout(() => {
        doc.splitTimer = 0;
        renderSplitPreview(doc);
    }, doc.splitKind === 'html' ? 350 : 160);
}

function enterSplitView(doc: any) {
    if (!doc || !doc.editor) return;
    const kind = deps.splitKindFor(doc);
    if (!kind) {
        deps.flash('当前文件不支持分屏预览', true);
        return;
    }
    if (doc.large || doc.binary) {
        deps.flash('大文件不支持分屏预览', true);
        return;
    }
    if (doc.splitActive) {
        if (doc.pane) doc.pane.style.setProperty('--split-ratio', String(splitRatioFor(doc)));
        renderSplitPreview(doc);
        if (kind === 'markdown') {
            hookSplitScrollSync(doc);
            hookPreviewScrollSync(doc);
            mdSyncScrollFromAce(doc);
        }
        setTimeout(() => {
            if (doc.editor && doc.editor.aceEditor) {
                try { doc.editor.aceEditor.resize(); } catch (e) {}
            }
        }, 0);
        return;
    }
    const loading = doc.loading;
    doc.loading = true;
    try {
        let src: any = null;
        if (kind === 'svg' && doc.mode === 'tree') {
            try { src = doc.format.stringify(doc.editor.get()); } catch (e) {}
        }
        // 从渲染视图切分屏时真源是 _svgSrcText：走到这里时编辑器文本可能已经被序列化成 JSON
        if (src == null) src = kind === 'svg' ? svgSourceFor(doc) : doc.editor.getText();
        doc.editor.setMode('code');
        if (kind === 'svg') doc.editor.setText(src);
        doc.text = doc.editor.getText();
        if (!doc.dirty) doc.bases.code = doc.text;
        doc.mode = 'code';
        if (deps.file === doc) deps.currentMode = 'code';
        if (doc.pane) {
            doc.pane.classList.remove('preview-active', 'svg-render-active', 'html-preview-active');
            doc.pane.classList.add('split-active');
            doc.pane.classList.toggle('split-markdown', kind === 'markdown');
            doc.pane.classList.toggle('split-svg', kind === 'svg');
            doc.pane.classList.toggle('split-html', kind === 'html');
            doc.pane.style.setProperty('--split-ratio', String(splitRatioFor(doc)));
        }
        if (kind === 'markdown') createMarkdownPreview(doc);
        else if (kind === 'svg') createSvgRenderView(doc);
        else if (kind === 'html') createHtmlPreviewView(doc);
        ensureSplitDivider(doc);
        doc.splitKind = kind;
        doc.splitActive = true;
        renderSplitPreview(doc);
        if (kind === 'markdown') {
            hookSplitScrollSync(doc);
            hookPreviewScrollSync(doc);
        }
        if (deps.file === doc) {
            deps.applyAceMode(true);
            deps.showBanner(doc, doc.parseError);
            deps.updateStatus();
            deps.updateSearchState();
        }
    } catch (e) {
        deps.flash('打开分屏失败：' + (e as Error).message, true);
    } finally {
        doc.loading = loading;
    }
    setTimeout(() => {
        if (doc.splitActive && doc.editor && doc.editor.aceEditor) {
            try { doc.editor.aceEditor.resize(); } catch (e) {}
        }
    }, 0);
}

function exitSplitView(doc: any) {
    if (!doc || !doc.splitActive) return;
    doc.splitActive = false;
    doc.splitKind = '';
    clearTimeout(doc.splitTimer);
    doc.splitTimer = 0;
    unhookSplitScrollSync(doc);
    if (doc._splitPreviewDetach) {
        try { doc._splitPreviewDetach(); } catch (e) {}
    }
    if (doc.htmlFrame) doc.htmlFrame.srcdoc = '';
    if (doc.splitDivider) {
        doc.splitDivider.remove();
        doc.splitDivider = null;
    }
    if (doc.pane) {
        doc.pane.classList.remove('split-active', 'split-markdown', 'split-svg', 'split-html');
        doc.pane.style.removeProperty('--split-ratio');
    }
    if (doc.editor && doc.editor.aceEditor) {
        try { doc.editor.aceEditor.resize(); } catch (e) {}
    }
    deps.syncTabViewTools();
}

function createImageView(doc: any) {
    if (doc.imageEl || !doc.pane) return;
    const wrap = document.createElement('div');
    wrap.className = 'image-preview-view';
    const scroll = document.createElement('div');
    scroll.className = 'image-preview-scroll';
    const canvas = document.createElement('div');
    canvas.className = 'image-preview-canvas';
    const status = document.createElement('div');
    status.className = 'image-preview-status';
    status.textContent = '正在加载图片…';
    const img = document.createElement('img');
    img.className = 'image-preview-img';
    img.alt = doc.name;
    img.draggable = false;
    img.hidden = true;
    img.addEventListener('load', () => {
        doc.imageWidth = img.naturalWidth;
        doc.imageHeight = img.naturalHeight;
        doc.imageError = null;
        img.hidden = false;
        status.classList.add('hidden');
        applyImageZoom(doc);
        if (doc === deps.file) deps.updateStatus();
    });
    img.addEventListener('error', () => {
        img.hidden = true;
        doc.imageError = '无法解码该图片';
        status.textContent = '无法预览此图片，可切换到二进制视图';
        status.classList.remove('hidden');
        if (doc === deps.file && deps.currentMode === 'image') {
            deps.flash('图片无法预览，已切换到二进制视图', true);
            deps.switchMode('binary');
        }
    });
    canvas.appendChild(img);
    scroll.append(canvas, status);
    // 工具条（image-tools.md §3.3 / 路线图 §4.6）：信息开关 + 取色开关；布局在滚动区上方
    const toolbar = document.createElement('div');
    toolbar.className = 'image-preview-toolbar';
    const infoBtn = document.createElement('button');
    infoBtn.className = 'image-tool-btn';
    infoBtn.type = 'button';
    infoBtn.dataset.tip = '图片信息（格式 / 尺寸 / EXIF / GPS 摘要）';
    infoBtn.innerHTML = iconSvg('info');
    infoBtn.addEventListener('click', () => toggleImageInfo(doc));
    const pickBtn = document.createElement('button');
    pickBtn.className = 'image-tool-btn';
    pickBtn.type = 'button';
    pickBtn.dataset.tip = '取色（点击复制 Hex，Shift+点击复制 RGB，Esc 退出）';
    pickBtn.innerHTML = iconSvg('eyedropper');
    pickBtn.addEventListener('click', () => toggleImagePick(doc));
    toolbar.append(infoBtn, pickBtn);
    doc.imageInfoBtn = infoBtn;
    doc.imagePickBtn = pickBtn;
    wrap.append(toolbar, scroll);
    doc.pane.appendChild(wrap);
    doc.imageEl = wrap;
    doc.imageToolbar = toolbar;
    doc.imageScroll = scroll;
    doc.imageCanvas = canvas;
    doc.imageNode = img;
    doc.imageStatus = status;

    scroll.addEventListener('pointerdown', (e) => {
        if (doc.imagePickMode) return; // 取色模式下平移短路（image-tools.md §3.4），退出恢复
        if (e.button !== 0) return;
        if (scroll.scrollWidth <= scroll.clientWidth + 1 && scroll.scrollHeight <= scroll.clientHeight + 1) return;
        e.preventDefault();
        doc.imagePan = {id: e.pointerId, x: e.clientX, y: e.clientY, left: scroll.scrollLeft, top: scroll.scrollTop};
        scroll.classList.add('panning');
        try {
            scroll.setPointerCapture(e.pointerId);
        } catch (err) {}
    });
    scroll.addEventListener('pointermove', (e) => {
        const pan = doc.imagePan;
        if (!pan || e.pointerId !== pan.id) return;
        scroll.scrollLeft = pan.left - (e.clientX - pan.x);
        scroll.scrollTop = pan.top - (e.clientY - pan.y);
    });
    const endPan = (e: any) => {
        if (!doc.imagePan || (e && e.pointerId !== doc.imagePan.id)) return;
        doc.imagePan = null;
        scroll.classList.remove('panning');
    };
    scroll.addEventListener('pointerup', endPan);
    scroll.addEventListener('pointercancel', endPan);
    scroll.addEventListener('dblclick', () => {
        if (!doc.imageWidth) return;
        doc.imageZoom = null;
        applyImageZoom(doc);
    });
    if (typeof ResizeObserver === 'function') {
        doc.imageResizeObserver = new ResizeObserver(() => {
            if (doc === deps.file && deps.currentMode === 'image') applyImageZoom(doc);
        });
        doc.imageResizeObserver.observe(scroll);
    }
}

function applyImageZoom(doc: any) {
    if (!doc || !doc.imageNode || !doc.imageScroll || !doc.imageWidth || !doc.imageHeight) return;
    const scroll = doc.imageScroll;
    const width = scroll.clientWidth;
    const height = scroll.clientHeight;
    if (width < 20 || height < 20) return;
    const availableWidth = Math.max(1, width - 48);
    const availableHeight = Math.max(1, height - 48);
    const scale = doc.imageZoom == null
        ? Math.min(1, availableWidth / doc.imageWidth, availableHeight / doc.imageHeight)
        : doc.imageZoom;
    const previous = doc.imageScale || 0;
    const centerX = scroll.scrollLeft + width / 2;
    const centerY = scroll.scrollTop + height / 2;
    doc.imageScale = scale;
    doc.imageNode.style.width = Math.max(1, Math.round(doc.imageWidth * scale)) + 'px';
    doc.imageNode.style.height = Math.max(1, Math.round(doc.imageHeight * scale)) + 'px';
    if (previous > 0 && Math.abs(scale - previous) > 0.0001) {
        const ratio = scale / previous;
        requestAnimationFrame(() => {
            if (!doc.imageScroll) return;
            doc.imageScroll.scrollLeft = Math.max(0, centerX * ratio - width / 2);
            doc.imageScroll.scrollTop = Math.max(0, centerY * ratio - height / 2);
        });
    }
    requestAnimationFrame(() => {
        if (!doc.imageScroll) return;
        const canPan = doc.imageScroll.scrollWidth > doc.imageScroll.clientWidth + 1 ||
            doc.imageScroll.scrollHeight > doc.imageScroll.clientHeight + 1;
        doc.imageScroll.classList.toggle('can-pan', canPan);
    });
    if (doc === deps.file) deps.updateStatus();
}

function zoomImageBy(doc: any, deltaY: any) {
    if (!doc || !doc.imageWidth || !deltaY) return;
    const base = doc.imageScale || 1;
    const factor = deltaY < 0 ? 1.1 : 1 / 1.1;
    doc.imageZoom = Math.min(8, Math.max(0.05, Math.round(base * factor * 1000) / 1000));
    applyImageZoom(doc);
}

function loadImagePreview(doc: any) {
    if (!doc || !doc.image) return;
    createImageView(doc);
    if (!doc.imageNode) return;
    if (doc.imageUrl) {
        doc.imageStatus.classList.add('hidden');
        if (doc.imageNode.getAttribute('src') !== doc.imageUrl) doc.imageNode.src = doc.imageUrl;
        applyImageZoom(doc);
        return;
    }
    if (doc.imageLoading) return;
    doc.imageLoading = true;
    doc.imageError = null;
    doc.imageStatus.textContent = '正在加载图片…';
    doc.imageStatus.classList.remove('hidden');
    doc.imageNode.hidden = true;
    const load = deps.backend.ReadImageAsDataURL
        ? deps.backend.ReadImageAsDataURL(doc.path)
        : Promise.reject(new Error('当前后端不支持图片预览'));
    Promise.resolve(load).then((url: any) => {
        doc.imageLoading = false;
        if (!doc.pane) return; // 文档已关闭（审查 P2：迟到回包不写已摘除 DOM）
        if (!url || !doc.imageNode) throw new Error('图片数据为空');
        doc.imageUrl = url;
        doc.imageNode.src = url;
    }).catch((err: any) => {
        doc.imageLoading = false;
        doc.imageError = (err && err.message) || String(err);
        if (!doc.imageStatus) return;
        doc.imageStatus.textContent = '无法预览此图片：' + doc.imageError;
        doc.imageStatus.classList.remove('hidden');
        if (doc === deps.file && deps.currentMode === 'image') {
            deps.flash('图片无法预览，已切换到二进制视图', true);
            deps.switchMode('binary');
        }
    });
}

// —— 图片信息面板（候选功能路线图 §4.6）：可折叠，数据走 backend.ReadImageInfo（每次打开重取，迟到结果不碰 DOM）——
const ORIENTATION_LABELS = {
    1: '正常', 2: '水平翻转', 3: '旋转 180°', 4: '垂直翻转',
    5: '转置', 6: '顺时针 90°', 7: '反转置', 8: '逆时针 90°',
};

function toggleImageInfo(doc: any) {
    if (!doc || !doc.imageEl) return;
    if (doc.imageInfoEl) {
        doc.imageInfoEl.remove();
        doc.imageInfoEl = null;
        if (doc.imageInfoBtn) doc.imageInfoBtn.classList.remove('active');
        return;
    }
    const panel = document.createElement('div');
    panel.className = 'image-info-panel';
    panel.textContent = '读取中…';
    doc.imageToolbar.after(panel);
    doc.imageInfoEl = panel;
    if (doc.imageInfoBtn) doc.imageInfoBtn.classList.add('active');
    const load = deps.backend && deps.backend.ReadImageInfo
        ? Promise.resolve(deps.backend.ReadImageInfo(doc.path))
        : Promise.reject(new Error('当前后端不支持图片信息'));
    load.then((info: any) => {
        if (doc.imageInfoEl !== panel) return; // 面板已被关闭：迟到结果不再碰 DOM
        renderImageInfo(panel, info);
    }).catch((e: any) => {
        if (doc.imageInfoEl !== panel) return;
        panel.textContent = '读取失败：' + ((e && (e as Error).message) || e);
    });
}

function renderImageInfo(panel: any, info: any) {
    if (!info) {
        panel.textContent = '无信息';
        return;
    }
    panel.textContent = '';
    const rows: any[] = [];
    const add = (label: any, value: any) => {
        if (value === undefined || value === null || value === '') return;
        const row = document.createElement('div');
        row.className = 'image-info-row';
        const name = document.createElement('span');
        name.className = 'image-info-name';
        name.textContent = label;
        const val = document.createElement('span');
        val.className = 'image-info-value';
        val.textContent = String(value);
        row.append(name, val);
        rows.push(row);
    };
    add('格式', (info.format || '').toUpperCase());
    if (info.width && info.height) add('尺寸', info.width + ' × ' + info.height + ' px');
    if (Number(info.size) > 0) add('大小', formatBytes(Number(info.size)));
    add('修改时间', info.modTime);
    add('相机', info.camera);
    add('镜头', info.lens);
    add('拍摄时间', info.takenAt);
    if (info.orientation) add('方向', (ORIENTATION_LABELS as Record<number, string>)[info.orientation] || ('方向 ' + info.orientation));
    add('曝光', info.exposure);
    add('光圈', info.fNumber);
    add('ISO', info.iso ? String(info.iso) : '');
    add('焦距', info.focalLength);
    add('GPS', info.hasGps ? '有 · ' + (info.gpsSummary || '') : '无');
    // 无 EXIF 明示（验收口径：显示「无」，不报错）；JPEG / TIFF 才有 EXIF 通道
    if (!(info.format === 'jpeg' || info.format === 'tiff')) add('EXIF', '无');
    if (info.mock) add('来源', 'dev mock');
    if (!rows.length) {
        panel.textContent = '无信息';
        return;
    }
    for (const row of rows) panel.appendChild(row);
}

// —— 取色模式（docs/unfinished-plans/image-tools.md）：离屏采样 + 放大镜 + 点击复制 ——
const PICK_LENS_PX = 7; // 放大镜采样 7×7 源像素

function toggleImagePick(doc: any) {
    if (!doc || !doc.imageNode || !doc.imageScroll || !doc.imageEl) return;
    if (doc.imagePickMode) {
        disableImagePick(doc);
        return;
    }
    if (!doc.imageWidth) {
        // 图还没解码完（naturalWidth=0 → 0×0 canvas → InvalidStateError）：单独提示，别误导成图源问题（审查 P2）
        deps.flash('图片还在加载中，稍后再取色');
        return;
    }
    // 离屏 canvas 只在开启时创建、退出即释放（§3.4：不缓存全图 ImageData，采样按坐标单点取）
    try {
        const canvas = document.createElement('canvas');
        canvas.width = doc.imageNode.naturalWidth;
        canvas.height = doc.imageNode.naturalHeight;
        canvas.getContext('2d')!.drawImage(doc.imageNode, 0, 0);
        doc.imagePickCanvas = canvas;
    } catch (e) {
        // getImageData 跨域污染（插件扩展给外链 URL）会 throw：明示原因不吞
        deps.flash('该图源不支持取色：' + ((e && (e as Error).message) || e), true);
        return;
    }
    doc.imagePickMode = true;
    doc.imageScroll.classList.add('image-picking');
    if (doc.imagePickBtn) doc.imagePickBtn.classList.add('active');
    const lens = document.createElement('div');
    lens.className = 'image-pick-lens';
    lens.tabIndex = -1;
    const lensCanvas = document.createElement('canvas');
    lensCanvas.width = PICK_LENS_PX;
    lensCanvas.height = PICK_LENS_PX;
    lensCanvas.className = 'image-pick-lens-canvas';
    const cursor = document.createElement('span');
    cursor.className = 'image-pick-lens-cursor';
    const chip = document.createElement('span');
    chip.className = 'image-pick-chip';
    lens.append(lensCanvas, cursor, chip);
    lens.hidden = true;
    doc.imageEl.appendChild(lens);
    doc.imagePickLens = lens;
    doc.imagePickLensCanvas = lensCanvas;
    doc.imagePickChip = chip;

    const onMove = (e: any) => updateImagePick(doc, e);
    const onLeave = () => {
        if (doc.imagePickLens) doc.imagePickLens.hidden = true;
    };
    const onClick = (e: any) => {
        const rgb = pickColorAt(doc, e);
        if (!rgb) return;
        const text = e.shiftKey ? formatColorRgb(rgb[0], rgb[1], rgb[2]) : formatColorHex(rgb[0], rgb[1], rgb[2]);
        // copyText 自身有失败 flash；这里的 catch 只兜 copyText 意外 reject 的尽力而为路径
        Promise.resolve(deps.copyText(text, '色值 ' + text)).catch(() => {});
        // 拾色点击会把焦点夺回 body：补聚焦让 Esc 退出始终可达（审查 P1）
        if (doc.imagePickLens) doc.imagePickLens.focus();
    };
    // Esc 元素级监听（image-tools.md §3.3：放大镜可聚焦，不挂 document 级）
    const onKey = (e: any) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            disableImagePick(doc);
        }
    };
    doc.imageScroll.addEventListener('pointermove', onMove);
    doc.imageScroll.addEventListener('pointerleave', onLeave);
    doc.imageScroll.addEventListener('click', onClick);
    lens.addEventListener('keydown', onKey);
    doc.imagePickHandlers = {onMove, onLeave, onClick, onKey};
    // 首次显示放大镜时再聚焦（审查 P1：hidden 元素不可聚焦，mount 时 focus 静默无效）
}

function updateImagePick(doc: any, e: any) {
    const img = doc.imageNode;
    const lens = doc.imagePickLens;
    if (!img || !lens) return;
    const point = imagePickPoint(e.clientX, e.clientY, img.getBoundingClientRect(), doc.imageWidth, doc.imageHeight);
    if (!point.inside) {
        lens.hidden = true;
        return;
    }
    lens.hidden = false;
    // 首次显示时聚焦（审查 P1：hidden 元素 focus 静默无效，Esc 元素级监听靠这个可达）
    if (lens.ownerDocument && lens.ownerDocument.activeElement !== lens) lens.focus();
    // 放大镜跟随鼠标（相对视图容器定位，右下偏移避免遮住采样点）；窄容器钳到 4px（审查 P2）
    const wrapRect = doc.imageEl.getBoundingClientRect();
    lens.style.left = Math.max(4, Math.min(wrapRect.width - 158, e.clientX - wrapRect.left + 14)) + 'px';
    lens.style.top = Math.max(4, Math.min(wrapRect.height - 158, e.clientY - wrapRect.top + 14)) + 'px';
    const rgb = samplePickColor(doc, point.x, point.y);
    if (!rgb) return; // 采样失败路径已 disableImagePick 并移除 lens，别再碰空引用（审查 P2）
    doc.imagePickChip.style.background = formatColorHex(rgb[0], rgb[1], rgb[2]);
    doc.imagePickChip.textContent = formatColorHex(rgb[0], rgb[1], rgb[2]);
    // 7×7 邻域绘制：imageSmoothing 关掉 + CSS pixelated 放大，中心格由 CSS 光标层描边
    const ctx = doc.imagePickLensCanvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, PICK_LENS_PX, PICK_LENS_PX);
    if (doc.imagePickCanvas) {
        ctx.drawImage(doc.imagePickCanvas, point.x - 3, point.y - 3, PICK_LENS_PX, PICK_LENS_PX, 0, 0, PICK_LENS_PX, PICK_LENS_PX);
    }
}

function pickColorAt(doc: any, e: any) {
    const img = doc.imageNode;
    if (!img) return null;
    const point = imagePickPoint(e.clientX, e.clientY, img.getBoundingClientRect(), doc.imageWidth, doc.imageHeight);
    if (!point.inside) return null;
    return samplePickColor(doc, point.x, point.y);
}

function samplePickColor(doc: any, x: any, y: any) {
    try {
        const data = doc.imagePickCanvas.getContext('2d').getImageData(x, y, 1, 1).data;
        return [data[0], data[1], data[2]];
    } catch (e) {
        // 跨域污染兜底（外链 URL 单点读取失败）：按取色不可用处理并退出，明示不吞
        deps.flash('取色失败：' + ((e && (e as Error).message) || e), true);
        disableImagePick(doc);
        return null;
    }
}

function disableImagePick(doc: any) {
    if (!doc || !doc.imagePickMode) return;
    doc.imagePickMode = false;
    const h = doc.imagePickHandlers || {};
    if (doc.imageScroll) {
        doc.imageScroll.classList.remove('image-picking');
        if (h.onMove) doc.imageScroll.removeEventListener('pointermove', h.onMove);
        if (h.onLeave) doc.imageScroll.removeEventListener('pointerleave', h.onLeave);
        if (h.onClick) doc.imageScroll.removeEventListener('click', h.onClick);
    }
    if (doc.imagePickLens) {
        if (h.onKey) doc.imagePickLens.removeEventListener('keydown', h.onKey);
        doc.imagePickLens.remove();
    }
    if (doc.imagePickBtn) doc.imagePickBtn.classList.remove('active');
    doc.imagePickLens = null;
    doc.imagePickLensCanvas = null;
    doc.imagePickChip = null;
    doc.imagePickCanvas = null; // 离屏 canvas 退出即释放（§3.4 内存口径）
    doc.imagePickHandlers = null;
}

function applySvgZoom(doc: any) {
    if (!doc || !doc.svgRenderImg || !doc.svgRenderScroll || !doc.svgRenderW || !doc.svgRenderH) return;
    const scroll = doc.svgRenderScroll;
    const width = scroll.clientWidth;
    const height = scroll.clientHeight;
    if (width < 20 || height < 20) return;
    const availableWidth = Math.max(1, width - 36);
    const availableHeight = Math.max(1, height - 36);
    const scale = doc.svgRenderZoom == null
        ? Math.min(1, availableWidth / doc.svgRenderW, availableHeight / doc.svgRenderH)
        : doc.svgRenderZoom;
    const previous = doc.svgRenderScale || 0;
    const centerX = scroll.scrollLeft + width / 2;
    const centerY = scroll.scrollTop + height / 2;
    doc.svgRenderScale = scale;
    doc.svgRenderImg.style.width = Math.max(1, Math.round(doc.svgRenderW * scale)) + 'px';
    doc.svgRenderImg.style.height = Math.max(1, Math.round(doc.svgRenderH * scale)) + 'px';
    if (previous > 0 && Math.abs(scale - previous) > 0.0001) {
        const ratio = scale / previous;
        requestAnimationFrame(() => {
            if (!doc.svgRenderScroll) return;
            scroll.scrollLeft = Math.max(0, centerX * ratio - width / 2);
            scroll.scrollTop = Math.max(0, centerY * ratio - height / 2);
        });
    }
    if (doc === deps.file) deps.updateStatus();
}

function zoomSvgRenderBy(doc: any, deltaY: any) {
    if (!doc || !doc.svgRenderW || !deltaY) return;
    const base = doc.svgRenderScale || 1;
    const factor = deltaY < 0 ? 1.1 : 1 / 1.1;
    doc.svgRenderZoom = Math.min(8, Math.max(0.05, Math.round(base * factor * 1000) / 1000));
    applySvgZoom(doc);
}

function showSvgRender(doc: any) {
    createSvgRenderView(doc);
    if (doc.pane) doc.pane.classList.add('svg-render-active');
    if (!doc.svgRenderImg || !doc.editor) return;
    // 真源优先用进入渲染视图时保存的 _svgSrcText（树模式下 getText() 是 JSON 序列化）
    const svgText = svgSourceFor(doc);
    if (!svgText || !svgText.trim()) {
        setSvgRenderError(doc, '当前没有可渲染的 SVG 源码');
        return;
    }
    if (!looksLikeSvg(svgText)) {
        setSvgRenderError(doc, '当前内容不是 SVG（缺少 <svg> 根元素），已停止渲染');
        return;
    }
    setSvgRenderError(doc, '');
    doc.svgRenderImg.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgText);
}

function hideSvgRender(doc: any) {
    if (!doc || !doc.pane) return;
    doc.pane.classList.remove('svg-render-active');
}

function enterSvgRender(doc: any) {
    if (!doc || !doc.editor) return;
    doc.loading = true;
    try {
        // 记录退出渲染视图时的 SVG 源文本：
        // 树模式下 getText() 是树值的 JSON 序列化，必须用 format.stringify 还原 XML 源
        let src: any = null;
        if (doc.mode === 'tree') {
            try { src = doc.format.stringify(doc.editor.get()); } catch (e) {}
        }
        if (!src || !src.trim()) src = doc.editor.getText();
        if (!src || !src.trim()) src = doc.rawText != null ? doc.rawText : (doc.content || '');
        doc._svgSrcText = src;
        doc.editor.setMode('code');
        // setMode('code') 会把树值序列化成 JSON 填进编辑器，必须立刻写回 SVG 源文本，
        // 否则随后切分屏/保存拿到的都是 JSON（渲染本身正常，分屏则整片空白）
        doc.editor.setText(src);
        doc.text = src;
        if (!doc.dirty) doc.bases.code = src;
        doc.mode = 'render';
        deps.currentMode = 'render';
        showSvgRender(doc);
        deps.showBanner(doc, doc.parseError);
        deps.updateStatus();
        deps.updateSearchState();
    } finally {
        doc.loading = false;
    }
}

function createSvgRenderView(doc: any) {
    if (doc.svgRenderEl || !doc.pane) return;
    const wrap = document.createElement('div');
    wrap.className = 'svg-render-view';
    const scroll = document.createElement('div');
    scroll.className = 'svg-render-scroll';
    const img = document.createElement('img');
    img.className = 'svg-render-img';
    img.alt = doc.name || 'SVG';
    img.onload = () => {
        doc.svgRenderW = img.naturalWidth || 240;
        doc.svgRenderH = img.naturalHeight || 120;
        setSvgRenderError(doc, '');
        applySvgZoom(doc);
    };
    img.onerror = () => setSvgRenderError(doc, 'SVG 渲染失败：浏览器无法解码该内容（多半是标签未闭合，或用了 &nbsp; 这类 HTML 实体）');
    const status = document.createElement('div');
    status.className = 'svg-render-status hidden';
    scroll.append(img, status);
    doc.svgRenderScroll = scroll;
    doc.svgRenderStatus = status;
    wrap.appendChild(scroll);
    doc.pane.appendChild(wrap);
    doc.svgRenderEl = wrap;
    doc.svgRenderImg = img;
}

function showImageView(doc: any) {
    if (!doc || !doc.image) return;
    createImageView(doc);
    if (doc.pane) doc.pane.classList.add('image-active');
    loadImagePreview(doc);
}

function hideImageView(doc: any) {
    if (!doc || !doc.pane) return;
    doc.pane.classList.remove('image-active');
}

function enterImageView(doc: any) {
    if (!doc || !doc.image || !doc.editor) return;
    doc.loading = true;
    try {
        doc.editor.setMode('code');
        doc.mode = 'image';
        deps.currentMode = 'image';
        showImageView(doc);
        deps.showBanner(doc, doc.parseError);
        deps.updateStatus();
        deps.updateSearchState();
    } finally {
        doc.loading = false;
    }
}

// ---- 视频视图（mp4 / webm 等容器） ----
// 播放源复用预览资源通道 /__local/<token>/…：按目录注册 token，全文件走 http.ServeFile，
// Range 请求（拖动进度条）由 Go 侧处理，不需要把整个文件读成 base64。
// 解码交给 WebView2：H.264/AAC、VP9、AV1 能播；HEVC 依赖系统「HEVC 视频扩展」，
// 解不了时回退二进制视图并说清原因（不静默黑屏）。

function videoErrorMessage(code: any) {
    // MediaError: 1 中止 2 网络 3 解码 4 源不支持
    if (code === 3) return 'WebView2 无法解码该视频（HEVC/H.265 需要系统装「HEVC 视频扩展」）';
    if (code === 4) return '容器或编码不受支持';
    if (code === 2) return '读取文件失败';
    if (code === 1) return '加载被中止';
    return '未知错误';
}

async function videoSrcFor(doc: any) {
    if (doc.videoSrc) return doc.videoSrc;
    if (!doc.path) throw new Error('文件尚未保存到磁盘');
    if (!deps.backend.RegisterPreviewRoot) throw new Error('当前后端不支持视频预览');
    // 工作区内就注册工作区，否则注册文件所在目录：token 只能访问注册过的目录。
    const root = (deps.workspaceFolder && deps.pathWithinValue(deps.workspaceFolder, doc.path))
        ? deps.workspaceFolder
        : deps.parentFolderOf(doc.path);
    if (!root) throw new Error('无法确定视频所在目录');
    const token = await deps.backend.RegisterPreviewRoot(root);
    if (!token) throw new Error('无法注册视频所在目录');
    const full = String(doc.path).replace(/\\/g, '/');
    const base = String(root).replace(/\\/g, '/').replace(/\/+$/, '');
    const rel = full.toLowerCase().startsWith(base.toLowerCase() + '/') ? full.slice(base.length + 1) : doc.name;
    doc.videoSrc = '/__local/' + token + '/' + rel.split('/').filter(Boolean).map(encodeURIComponent).join('/');
    return doc.videoSrc;
}

function createVideoView(doc: any) {
    if (doc.videoEl || !doc.pane) return;
    const wrap = document.createElement('div');
    wrap.className = 'video-preview-view';
    const stage = document.createElement('div');
    stage.className = 'video-preview-stage';
    const video = document.createElement('video');
    video.className = 'video-preview-node';
    video.controls = true;
    video.preload = 'metadata';
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    const status = document.createElement('div');
    status.className = 'video-preview-status';
    status.textContent = '正在加载视频…';
    video.addEventListener('loadedmetadata', () => {
        doc.videoError = null;
        doc.videoWidth = video.videoWidth || 0;
        doc.videoHeight = video.videoHeight || 0;
        doc.videoDuration = Number.isFinite(video.duration) ? video.duration : 0;
        status.classList.add('hidden');
        if (doc === deps.file) deps.updateStatus();
    });
    video.addEventListener('error', () => {
        // releaseVideo 主动断源也会触发 error：那种情况已经关标签，不再提示
        if (doc.videoReleased) return;
        const code = video.error ? video.error.code : 0;
        doc.videoError = videoErrorMessage(code);
        status.textContent = '无法播放此视频：' + doc.videoError;
        status.classList.remove('hidden');
        if (doc === deps.file && deps.currentMode === 'video') {
            deps.flash('视频无法播放，已切换到二进制视图', true);
            deps.switchMode('binary');
        }
    });
    stage.appendChild(video);
    wrap.append(stage, status);
    doc.pane.appendChild(wrap);
    doc.videoEl = wrap;
    doc.videoNode = video;
    doc.videoStatus = status;
}

function loadVideoPreview(doc: any) {
    if (!doc || !doc.video) return;
    createVideoView(doc);
    if (!doc.videoNode) return;
    if (doc.videoSrc) {
        if (doc.videoNode.getAttribute('src') !== doc.videoSrc) doc.videoNode.src = doc.videoSrc;
        doc.videoStatus.classList.add('hidden');
        return;
    }
    if (doc.videoLoading) return;
    doc.videoLoading = true;
    doc.videoError = null;
    doc.videoStatus.textContent = '正在加载视频…';
    doc.videoStatus.classList.remove('hidden');
    videoSrcFor(doc).then((src: any) => {
        doc.videoLoading = false;
        if (!doc.videoNode) return;
        doc.videoNode.src = src;
        doc.videoNode.load();
    }).catch((err: any) => {
        doc.videoLoading = false;
        doc.videoError = (err && err.message) || String(err);
        if (!doc.videoStatus) return;
        doc.videoStatus.textContent = '无法播放此视频：' + doc.videoError;
        doc.videoStatus.classList.remove('hidden');
        if (doc === deps.file && deps.currentMode === 'video') {
            deps.flash('视频无法播放，已切换到二进制视图', true);
            deps.switchMode('binary');
        }
    });
}

// 暂停但保留 src 与播放位置：切回来还能接着看
function pauseVideoInDoc(doc: any) {
    const node = doc && doc.videoNode;
    if (!node || node.paused) return;
    try {
        node.pause();
    } catch (e) {}
}

// 关标签用：断源并释放解码器（不置 videoReleased 的话，清空 src 会触发一次 error 回调）
// releaseImage：关标签时与 releaseVideo/releaseAudio 对称收口（审查 P2）——
// 断开 ResizeObserver、退出取色模式（释放离屏 canvas + 移除 lens/监听）、摘除信息面板。
function releaseImage(doc: any) {
    if (!doc) return;
    if (doc.imagePickMode) disableImagePick(doc);
    if (doc.imageResizeObserver) {
        try {
            doc.imageResizeObserver.disconnect();
        } catch (e) {} // 断开失败无资源后果（observer 随 doc GC），吞掉保关闭路径畅通
        doc.imageResizeObserver = null;
    }
    if (doc.imageInfoEl) {
        doc.imageInfoEl.remove();
        doc.imageInfoEl = null;
    }
    doc.imagePickCanvas = null;
}

function releaseVideo(doc: any) {
    const node = doc && doc.videoNode;
    if (!node) return;
    doc.videoReleased = true;
    try {
        node.pause();
        node.removeAttribute('src');
        node.load();
    } catch (e) {}
    doc.videoNode = null;
    doc.videoEl = null;
    doc.videoStatus = null;
    doc.videoSrc = '';
}

function showVideoView(doc: any) {
    if (!doc || !doc.video) return;
    createVideoView(doc);
    if (doc.pane) doc.pane.classList.add('video-active');
    loadVideoPreview(doc);
}

function hideVideoView(doc: any) {
    if (!doc || !doc.pane) return;
    doc.pane.classList.remove('video-active');
    pauseVideoInDoc(doc);
}

function enterVideoView(doc: any) {
    if (!doc || !doc.video || !doc.editor) return;
    hideImageView(doc);
    hideAudioView(doc);
    doc.loading = true;
    try {
        doc.editor.setMode('code');
        doc.mode = 'video';
        deps.currentMode = 'video';
        showVideoView(doc);
        deps.showBanner(doc, doc.parseError);
        deps.updateStatus();
        deps.updateSearchState();
    } catch (e) {
        deps.flash('切换视频视图失败：' + (e as Error).message, true);
    } finally {
        doc.loading = false;
    }
}

// ---- 音频视图（wav / mp3 / ogg / flac 等） ----
// 播放源与视频同走预览资源通道 /__local/<token>/…，Range 请求由 Go 侧处理；
// 解码交给 WebView2（wav / mp3 / ogg / opus / flac / m4a / aac / weba 都能播），
// 解不了时回退二进制视图并说清原因。条形播放器居中摆放，不占整屏。

function audioErrorMessage(code: any) {
    // MediaError: 1 中止 2 网络 3 解码 4 源不支持
    if (code === 3) return 'WebView2 无法解码该音频';
    if (code === 4) return '容器或编码不受支持';
    if (code === 2) return '读取文件失败';
    if (code === 1) return '加载被中止';
    return '未知错误';
}

async function audioSrcFor(doc: any) {
    if (doc.audioSrc) return doc.audioSrc;
    if (!doc.path) throw new Error('文件尚未保存到磁盘');
    if (!deps.backend.RegisterPreviewRoot) throw new Error('当前后端不支持音频预览');
    // 工作区内就注册工作区，否则注册文件所在目录：token 只能访问注册过的目录。
    const root = (deps.workspaceFolder && deps.pathWithinValue(deps.workspaceFolder, doc.path))
        ? deps.workspaceFolder
        : deps.parentFolderOf(doc.path);
    if (!root) throw new Error('无法确定音频所在目录');
    const token = await deps.backend.RegisterPreviewRoot(root);
    if (!token) throw new Error('无法注册音频所在目录');
    const full = String(doc.path).replace(/\\/g, '/');
    const base = String(root).replace(/\\/g, '/').replace(/\/+$/, '');
    const rel = full.toLowerCase().startsWith(base.toLowerCase() + '/') ? full.slice(base.length + 1) : doc.name;
    doc.audioSrc = '/__local/' + token + '/' + rel.split('/').filter(Boolean).map(encodeURIComponent).join('/');
    return doc.audioSrc;
}

function createAudioView(doc: any) {
    if (doc.audioEl || !doc.pane) return;
    const wrap = document.createElement('div');
    wrap.className = 'audio-preview-view';
    const stage = document.createElement('div');
    stage.className = 'audio-preview-stage';
    const audio = document.createElement('audio');
    audio.className = 'audio-preview-node';
    audio.controls = true;
    audio.preload = 'metadata';
    const status = document.createElement('div');
    status.className = 'audio-preview-status';
    status.textContent = '正在加载音频…';
    audio.addEventListener('loadedmetadata', () => {
        doc.audioError = null;
        doc.audioDuration = Number.isFinite(audio.duration) ? audio.duration : 0;
        status.classList.add('hidden');
        if (doc === deps.file) deps.updateStatus();
    });
    audio.addEventListener('error', () => {
        // releaseAudio 主动断源也会触发 error：那种情况已经关标签，不再提示
        if (doc.audioReleased) return;
        const code = audio.error ? audio.error.code : 0;
        doc.audioError = audioErrorMessage(code);
        status.textContent = '无法播放此音频：' + doc.audioError;
        status.classList.remove('hidden');
        if (doc === deps.file && deps.currentMode === 'audio') {
            deps.flash('音频无法播放，已切换到二进制视图', true);
            deps.switchMode('binary');
        }
    });
    stage.appendChild(audio);
    wrap.append(stage, status);
    doc.pane.appendChild(wrap);
    doc.audioEl = wrap;
    doc.audioNode = audio;
    doc.audioStatus = status;
}

function loadAudioPreview(doc: any) {
    if (!doc || !doc.audio) return;
    createAudioView(doc);
    if (!doc.audioNode) return;
    if (doc.audioSrc) {
        if (doc.audioNode.getAttribute('src') !== doc.audioSrc) doc.audioNode.src = doc.audioSrc;
        doc.audioStatus.classList.add('hidden');
        return;
    }
    if (doc.audioLoading) return;
    doc.audioLoading = true;
    doc.audioError = null;
    doc.audioStatus.textContent = '正在加载音频…';
    doc.audioStatus.classList.remove('hidden');
    audioSrcFor(doc).then((src: any) => {
        doc.audioLoading = false;
        if (!doc.audioNode) return;
        doc.audioNode.src = src;
        doc.audioNode.load();
    }).catch((err: any) => {
        doc.audioLoading = false;
        doc.audioError = (err && err.message) || String(err);
        if (!doc.audioStatus) return;
        doc.audioStatus.textContent = '无法播放此音频：' + doc.audioError;
        doc.audioStatus.classList.remove('hidden');
        if (doc === deps.file && deps.currentMode === 'audio') {
            deps.flash('音频无法播放，已切换到二进制视图', true);
            deps.switchMode('binary');
        }
    });
}

// 暂停但保留 src 与播放位置：切回来还能接着听
function pauseAudioInDoc(doc: any) {
    const node = doc && doc.audioNode;
    if (!node || node.paused) return;
    try {
        node.pause();
    } catch (e) {}
}

// 关标签用：断源并释放解码器（不置 audioReleased 的话，清空 src 会触发一次 error 回调）
function releaseAudio(doc: any) {
    const node = doc && doc.audioNode;
    if (!node) return;
    doc.audioReleased = true;
    try {
        node.pause();
        node.removeAttribute('src');
        node.load();
    } catch (e) {}
    doc.audioNode = null;
    doc.audioEl = null;
    doc.audioStatus = null;
    doc.audioSrc = '';
}

function showAudioView(doc: any) {
    if (!doc || !doc.audio) return;
    createAudioView(doc);
    if (doc.pane) doc.pane.classList.add('audio-active');
    loadAudioPreview(doc);
}

function hideAudioView(doc: any) {
    if (!doc || !doc.pane) return;
    doc.pane.classList.remove('audio-active');
    pauseAudioInDoc(doc);
}

function enterAudioView(doc: any) {
    if (!doc || !doc.audio || !doc.editor) return;
    hideImageView(doc);
    hideVideoView(doc);
    doc.loading = true;
    try {
        doc.editor.setMode('code');
        doc.mode = 'audio';
        deps.currentMode = 'audio';
        showAudioView(doc);
        deps.showBanner(doc, doc.parseError);
        deps.updateStatus();
        deps.updateSearchState();
    } catch (e) {
        deps.flash('切换音频视图失败：' + (e as Error).message, true);
    } finally {
        doc.loading = false;
    }
}

function enterBinaryView(doc: any) {
    if (!doc || !doc.binary || !doc.editor) return;
    hideImageView(doc);
    hideVideoView(doc);
    hideAudioView(doc);
    doc.mode = 'binary';
    deps.currentMode = 'binary';
    const loading = doc.loading;
    doc.loading = true;
    try {
        doc.editor.setMode('code');
    } catch (e) {
        deps.flash('切换二进制视图失败：' + (e as Error).message, true);
    } finally {
        doc.loading = loading;
    }
    if (doc.pane) doc.pane.classList.add('active');
    deps.applyAceMode();
    deps.showBanner(doc, doc.parseError);
    deps.updateStatus();
    deps.updateSearchState();
    try {
        if (doc.editor.aceEditor) doc.editor.aceEditor.resize();
    } catch (e) {}
}

function enterTextView(doc: any) {
    if (!doc || !doc.editor) return;
    hideImageView(doc);
    hideVideoView(doc);
    hideAudioView(doc);
    const loading = doc.loading;
    doc.loading = true;
    try {
        doc.editor.setMode('text');
        doc.mode = 'text';
        deps.currentMode = 'text';
        if (doc.pane) doc.pane.classList.add('active');
        deps.showBanner(doc, doc.parseError);
        deps.updateStatus();
        deps.updateSearchState();
    } catch (e) {
        deps.flash('切换文本视图失败：' + (e as Error).message, true);
    } finally {
        doc.loading = loading;
    }
    deps.applyReadOnlyToDoc(doc);
}

    return {
        createMarkdownPreview,
        renderMarkdownPreview,
        restorePreviewScroll,
        capturePreviewScroll,
        showMarkdownPreview,
        hideMarkdownPreview,
        enterMarkdownPreview,
        leaveMarkdownPreview,
        splitRatioFor,
        ensureSplitDivider,
        mdSyncScrollFromAce,
        mdSyncScrollFromPreview,
        hookPreviewScrollSync,
        hookSplitScrollSync,
        unhookSplitScrollSync,
        createHtmlPreviewView,
        renderHtmlPreview,
        showHtmlPreview,
        hideHtmlPreview,
        enterHtmlPreview,
        leaveHtmlPreview,
        releaseHtmlPreview,
        svgSourceFor,
        looksLikeSvg,
        setSvgRenderError,
        renderSplitSvg,
        renderSplitPreview,
        scheduleSplitPreview,
        enterSplitView,
        exitSplitView,
        createImageView,
        toggleImageInfo,
        applyImageZoom,
        zoomImageBy,
        loadImagePreview,
        applySvgZoom,
        zoomSvgRenderBy,
        showSvgRender,
        hideSvgRender,
        enterSvgRender,
        createSvgRenderView,
        showImageView,
        hideImageView,
        enterImageView,
        createVideoView,
        showVideoView,
        hideVideoView,
        enterVideoView,
        pauseVideoInDoc,
        releaseVideo,
        releaseImage,
        createAudioView,
        showAudioView,
        hideAudioView,
        enterAudioView,
        pauseAudioInDoc,
        releaseAudio,
        enterBinaryView,
        enterTextView,
    };
}
