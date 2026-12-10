// 状态栏底部弹出层：编码/BOM/换行符/视图切换/图片与表格缩放/md 与 AI 宽度。
// 从 writing-ui.js 拆出（放 editor/）。视图模型（deps.viewOptionsFor/deps.viewLabel/deps.viewDisabled/deps.EOLS 等）由宿主经 deps 注入。
import {iconSvg} from '../../core/icons.ts';
import {MD_PREVIEW_WIDTH_OPTIONS, mdPreviewWidthLabel} from '../../core/md-preview-width.ts';
import {overlayStack} from '../../core/ui/overlay-stack.ts';

// 宿主注入的 deps：只列工厂体实际读取的键（注入点在 main.js，键类型保持宽松）。
interface FootMenusDeps {
    CONVERT_ENCODINGS: any;
    EOLS: any;
    applyCsvTableZoom: any;
    applyImageZoom: any;
    applySettings: any;
    backend: any;
    currentMode: any;
    els: any;
    file: any;
    flash: any;
    getFormatSettings: any;
    openSettings: any;
    reloadActive: any;
    requestReload: any;
    setDirty: any;
    settings: any;
    switchMode: any;
    updateStatus: any;
    viewDisabled: any;
    viewDisabledTitle: any;
    viewLabel: any;
    viewOptionsFor: any;
}

export function createFootMenus(deps: FootMenusDeps) {

const footPopover = document.getElementById('enc-popover')!;
const FOOT_WIDGETS = {encoding: deps.els.stEnc, view: deps.els.stMode, eol: deps.els.stEol, zoom: deps.els.stZoom, mdWidth: deps.els.stMdWidth, aiWidth: deps.els.stAiWidth};
let footPopoverKind: any = null;
// 浮层的弹层栈条目（openFootPopover/closeFootPopover 收口；Esc 由栈按层序退）
let footStackHandle: any = null;
// 编码/换行/缩进弹出面板的行图标用 icons.js 渲染（不再使用 MDL2 字符）
function closeFootPopover() {
    if (footStackHandle) {
        footStackHandle.dispose();
        footStackHandle = null;
    }
    footPopover.classList.add('hidden');
    Object.values(FOOT_WIDGETS).forEach((el: any) => el && el.classList.remove('active'));
    footPopoverKind = null;
}

function popTitle(text: any) {
    const t = document.createElement('div');
    t.className = 'enc-title';
    t.textContent = text;
    return t;
}

function popSep() {
    const s = document.createElement('div');
    s.className = 'enc-sep';
    return s;
}

// 说明性小字：选项之间的语义差别（如「重新读取」会丢未保存修改）必须写在选项旁边，
// 不能只靠 flash 事后告知——用户点下去就已经发生了。
function popNote(text: any) {
    const n = document.createElement('div');
    n.className = 'enc-note';
    n.textContent = text;
    return n;
}

function popFoot(prefix: any, value: any) {
    const foot = document.createElement('div');
    foot.className = 'enc-foot';
    foot.textContent = prefix + ': ';
    const b = document.createElement('b');
    b.textContent = value;
    foot.appendChild(b);
    return foot;
}

function popItem(label: any, opts: any = {}) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'enc-item' + (opts.current ? ' current' : '');
    const ic = document.createElement('span');
    ic.className = 'enc-ic' + (opts.current ? ' cur' : (opts.iconClass ? ' ' + opts.iconClass : ''));
    if (opts.current) ic.innerHTML = iconSvg('check', 12);
    const text = document.createElement('span');
    text.textContent = label;
    row.append(ic, text);
    if (opts.disabled) {
        row.disabled = true;
        row.style.opacity = '0.4';
        row.dataset.tip = opts.disabledTitle || '';
    } else if (opts.onClick) {
        row.addEventListener('click', opts.onClick);
    }
    return row;
}

function toggleBom() {
    if (!deps.file) return;
    deps.file.hasBom = !deps.file.hasBom;
    deps.setDirty(true);
    deps.updateStatus();
    if (footPopoverKind === 'encoding') {
        footPopover.textContent = '';
        renderEncodingMenu();
    }
}

// 「换编码」有两种完全不同的语义，点了就发生、事后不可撤回，所以先让用户选清楚：
//   - 重新读取：按新编码把磁盘内容重新解码一遍，屏幕文本会变，未保存修改丢弃；
//   - 仅改保存编码：屏幕文本一个字都不动，只是下次写盘时按新编码编码（乱码场景下通常是错的选择）。
function convertEncoding(enc: any) {
    if (!deps.file) return;
    if ((deps.file.enc || 'utf-8') === enc) {
        closeFootPopover();
        return;
    }
    renderEncodingSwitch(enc);
}

function renderEncodingSwitch(enc: any) {
    const current = (deps.file.enc || 'utf-8');
    footPopover.textContent = '';
    footPopover.appendChild(popTitle('切换编码 → ' + enc.toUpperCase()));
    footPopover.appendChild(popItem('重新读取文件（按 ' + enc.toUpperCase() + ' 解码）', {
        onClick: () => reloadWithEncoding(enc),
    }));
    footPopover.appendChild(popNote(deps.file.dirty
        ? '屏幕内容会按新编码重新解码；当前有未保存修改，操作前会再确认一次。'
        : '屏幕内容会按新编码重新解码，磁盘文件不变。'));
    footPopover.appendChild(popSep());
    footPopover.appendChild(popItem('仅改保存编码（保留当前文本）', {
        onClick: () => convertEncodingOnly(enc),
    }));
    footPopover.appendChild(popNote('屏幕文本不变，只影响下次保存写出的字节；文本已经是乱码时选它只会把乱码存回去。'));
    footPopover.appendChild(popFoot('当前编码', current.toUpperCase() + (deps.file.hasBom && current === 'utf-8' ? ' BOM' : '')));
}

function convertEncodingOnly(enc: any) {
    if (!deps.file) return;
    deps.file.enc = enc;
    if (enc !== 'utf-8') deps.file.hasBom = false;
    deps.setDirty(true);
    deps.updateStatus();
    deps.flash('保存编码已改为 ' + enc.toUpperCase() + '（未重读文件）');
    closeFootPopover();
}

async function reloadWithEncoding(enc: any) {
    if (!deps.file) return;
    if (!deps.file.path) {
        deps.flash('未命名文档没有磁盘文件可重读，请改用「仅改保存编码」', true);
        return;
    }
    closeFootPopover();
    if (typeof deps.requestReload !== 'function') {
        deps.flash('当前版本不支持按编码重新读取', true);
        return;
    }
    // requestReload 自带「有未保存修改先确认」；编码作为一次性参数传下去，不改格式偏好
    await deps.requestReload({encoding: enc});
}

async function renderEncodingMenu() {
    const current = deps.file.enc || 'utf-8';
    footPopover.appendChild(popTitle('文件编码'));
    footPopover.appendChild(popItem(
        current === 'utf-8' ? (deps.file.hasBom ? '移除 BOM' : '添加 BOM') : '添加 BOM（仅 UTF-8）',
        {disabled: current !== 'utf-8', disabledTitle: '仅 UTF-8 支持 BOM', onClick: toggleBom}
    ));
    footPopover.appendChild(popSep());
    const rows: any[] = [];
    for (const [enc, label] of deps.CONVERT_ENCODINGS) {
        const row = popItem(label, {current: enc === current, onClick: () => convertEncoding(enc)});
        footPopover.appendChild(row);
        if (enc !== current) rows.push({enc, ic: row.querySelector('.enc-ic')});
    }
    footPopover.appendChild(popFoot('文件编码', current.toUpperCase() + (deps.file.hasBom && current === 'utf-8' ? ' BOM' : '')));
    for (const {enc, ic} of rows) {
        try {
            const ok = await deps.backend.CheckEncoding(deps.file.content || '', enc);
            ic.innerHTML = iconSvg(ok ? 'check' : 'warn', 12);
            ic.className = 'enc-ic ' + (ok ? 'ok' : 'warn');
        } catch (e) {}
    }
}

function renderViewMenu() {
    footPopover.appendChild(popTitle('视图'));
    const splitActive = !!(deps.file && deps.file.splitActive);
    for (const [mode, label] of deps.viewOptionsFor(deps.file && deps.file.format, deps.file)) {
        const disabled = deps.viewDisabled(mode);
        footPopover.appendChild(popItem(label, {
            current: mode === 'split' ? splitActive
                : (mode === 'sql' ? !!(deps.file && deps.file.sqlActive) : (!splitActive && deps.currentMode === mode)),
            disabled,
            disabledTitle: deps.viewDisabledTitle(mode),
            onClick: () => { deps.switchMode(mode); closeFootPopover(); },
        }));
    }
    footPopover.appendChild(popFoot('当前', splitActive ? deps.viewLabel('split') : deps.viewLabel(deps.currentMode)));
}

function renderImageZoomMenu() {
    if (!deps.file || !deps.file.image) return;
    const doc = deps.file;
    footPopover.appendChild(popTitle('图片缩放'));
    footPopover.appendChild(popItem('自动（适配显示区）', {
        current: doc.imageZoom == null,
        onClick: () => {
            doc.imageZoom = null;
            deps.applyImageZoom(doc);
            closeFootPopover();
        },
    }));
    footPopover.appendChild(popSep());
    for (const percent of [25, 50, 75, 100, 150, 200, 400, 800]) {
        footPopover.appendChild(popItem(percent + '%', {
            current: doc.imageZoom != null && Math.round(doc.imageZoom * 100) === percent,
            onClick: () => {
                doc.imageZoom = percent / 100;
                deps.applyImageZoom(doc);
                closeFootPopover();
            },
        }));
    }
    const current = doc.imageScale ? Math.round(doc.imageScale * 100) + '%' : '—';
    footPopover.appendChild(popFoot('当前', current));
}

function renderTableZoomMenu() {
    if (!deps.file || !deps.file.format || !deps.file.format.table) return;
    const doc = deps.file;
    footPopover.appendChild(popTitle('表格缩放'));
    for (const percent of [25, 50, 75, 100, 150, 200, 400, 800]) {
        footPopover.appendChild(popItem(percent + '%', {
            current: Math.round((doc.tableZoom || 1) * 100) === percent,
            onClick: () => {
                doc.tableZoom = percent / 100;
                deps.applyCsvTableZoom(doc);
                deps.updateStatus();
                closeFootPopover();
            },
        }));
    }
    footPopover.appendChild(popFoot('当前', Math.round((doc.tableZoom || 1) * 100) + '%'));
}

function aiFullscreenWidthLabel(value: any) {
    const current = String(value || 'auto');
    if (current === 'auto') return '自动';
    return current === '0' ? '跟随' : current + 'px';
}

function updateAiWidthWidget() {
    if (!deps.els.stAiWidth) return;
    const show = !!deps.settings.aiPanelOpen;
    deps.els.stAiWidth.style.display = show ? '' : 'none';
    if (!show) {
        deps.els.stAiWidth.textContent = '';
        return;
    }
    const value = String(deps.settings.aiFullscreenWidth || 'auto');
    deps.els.stAiWidth.textContent = 'AI 宽度 · ' + aiFullscreenWidthLabel(value);
}

function renderAiWidthMenu() {
    footPopover.appendChild(popTitle('AI 内容宽度（停靠 / 全屏）'));
    const options = [['auto', '自动（默认）'], ['720', '720px'], ['860', '860px'], ['920', '920px'], ['1100', '1100px'], ['1300', '1300px'], ['0', '跟随']];
    for (const [value, label] of options) {
        footPopover.appendChild(popItem(label, {
            current: String(deps.settings.aiFullscreenWidth) === value,
            onClick: () => {
                deps.settings.aiFullscreenWidth = value;
                deps.applySettings();
                closeFootPopover();
            },
        }));
    }
    footPopover.appendChild(popSep());
    footPopover.appendChild(popFoot('当前', aiFullscreenWidthLabel(deps.settings.aiFullscreenWidth)));
}

function renderMdWidthMenu() {
    footPopover.appendChild(popTitle('Markdown 预览宽度'));
    for (const [value, label] of MD_PREVIEW_WIDTH_OPTIONS) {
        footPopover.appendChild(popItem(label, {
            current: String(deps.settings.mdPreviewWidth || 'auto') === value,
            onClick: () => {
                deps.settings.mdPreviewWidth = value;
                deps.applySettings();
                deps.updateStatus();
                closeFootPopover();
            },
        }));
    }
    footPopover.appendChild(popSep());
    footPopover.appendChild(popItem('更多设置…', {
        onClick: () => {
            closeFootPopover();
            deps.openSettings('general');
        },
    }));
    footPopover.appendChild(popFoot('当前', mdPreviewWidthLabel(deps.settings.mdPreviewWidth)));
}

function chooseEol(value: any) {
    if (!deps.file) return;
    const fs = deps.getFormatSettings(deps.file.format.id);
    if (fs.eol === value) {
        closeFootPopover();
        return;
    }
    const before = fs.eol === 'follow' ? deps.file.eol : fs.eol;
    fs.eol = value;
    deps.applySettings();
    const after = value === 'follow' ? deps.file.eol : value;
    if (after !== before) deps.setDirty(true);
    deps.updateStatus();
    deps.flash('保存换行: ' + (value === 'follow' ? '跟随原文件' : value.toUpperCase()));
    closeFootPopover();
}

// 整篇文本替换：Ace 走 session.replace（一次 replace = 一个 undo 单元，可 Ctrl+Z 撤回），
// 其余视图退回 jsoneditor 的 setText（其撤销历史会被清掉，与写作模式排版同口径）。
function setDocText(doc: any, next: any) {
    if (!doc || !doc.editor) return false;
    const loading = doc.loading;
    doc.loading = true;
    try {
        const ace = doc.editor.aceEditor;
        if (ace && ace.session && typeof ace.session.replace === 'function') {
            const Range = ace.Range || (window as any).ace?.require?.('ace/range')?.Range;
            if (!Range) { doc.editor.setText(next); }
            else {
                const lastRow = ace.session.getLength() - 1;
                const lastCol = ace.session.getLine(lastRow).length;
                // Ace 内部按 \n 存行、setValue 也会吃掉 \r；这里统一喂 \n，物理换行由保存时按 doc.eol 写出
                ace.session.replace(new Range(0, 0, lastRow, lastCol), String(next).replace(/\r\n|\r/g, '\n'));
            }
        } else {
            doc.editor.setText(next);
        }
        doc.text = doc.editor.getText();
        return true;
    } catch (e) {
        return false;
    } finally {
        doc.loading = loading;
    }
}

// 「立即转换」改的是当前文档实际的行尾（保存后磁盘即为此格式），
// 与上面三个「保存偏好」选项是两件事：偏好只影响以后，不碰当前正文。
function convertDocEol(target: any) {
    const doc = deps.file;
    if (!doc) return;
    const from = doc.eol || 'lf';
    if (from === target) {
        deps.flash('本文档已是 ' + target.toUpperCase() + ' 换行');
        closeFootPopover();
        return;
    }
    doc.eol = target;
    // Ace 一律以 \n 存行，缓冲区不需要改；文本视图的 textarea 里可能真的带着 \r\n，
    // 归一掉才能让「复制出去的行尾」与状态栏显示一致。
    const text = doc.editor && typeof doc.editor.getText === 'function' ? String(doc.editor.getText()) : '';
    if (text.indexOf('\r') >= 0) {
        if (!setDocText(doc, text.replace(/\r\n|\r/g, '\n'))) {
            deps.flash('转换换行失败：无法重写正文', true);
            return;
        }
    }
    deps.setDirty(true);
    deps.updateStatus();
    deps.flash('已转为 ' + target.toUpperCase() + ' 换行，保存后生效');
    closeFootPopover();
}

function renderEolMenu() {
    const fs = deps.getFormatSettings(deps.file.format.id);
    const eff = fs.eol === 'follow' ? deps.file.eol : fs.eol;
    footPopover.appendChild(popTitle('换行符'));
    for (const [value, label] of deps.EOLS) {
        footPopover.appendChild(popItem(label, {
            current: fs.eol === value,
            onClick: () => chooseEol(value),
        }));
    }
    footPopover.appendChild(popSep());
    const docEol = deps.file.eol || 'lf';
    footPopover.appendChild(popItem('立即转换本文档为 LF', {
        current: docEol === 'lf',
        onClick: () => convertDocEol('lf'),
    }));
    footPopover.appendChild(popItem('立即转换本文档为 CRLF', {
        current: docEol === 'crlf',
        onClick: () => convertDocEol('crlf'),
    }));
    footPopover.appendChild(popNote('上面三项是「保存偏好」，只影响以后；「立即转换」改的是本文档当前行尾，保存后磁盘即为该格式。'));
    footPopover.appendChild(popFoot('当前文档', docEol.toUpperCase() + (eff !== docEol ? '（保存为 ' + eff.toUpperCase() + '）' : '')));
}

function openFootPopover(kind: any) {
    if (!deps.file && kind !== 'aiWidth') return;
    const anchor = (FOOT_WIDGETS as Record<string, any>)[kind];
    if (!anchor) return;
    footPopover.textContent = '';
    footPopover.classList.remove('hidden');
    if (kind === 'encoding') renderEncodingMenu();
    else if (kind === 'view') renderViewMenu();
    else if (kind === 'zoom') {
        if (deps.currentMode === 'table' && deps.file.format && deps.file.format.table) renderTableZoomMenu();
        else renderImageZoomMenu();
    }
    else if (kind === 'mdWidth') renderMdWidthMenu();
    else if (kind === 'aiWidth') renderAiWidthMenu();
    else renderEolMenu();
    const r = anchor.getBoundingClientRect();
    const pr = footPopover.getBoundingClientRect();
    // 向上弹出，空间不足时限制高度内部滚动，避免被窗口顶部截断
    const available = r.top - 14;
    if (pr.height > available && available > 120) {
        footPopover.style.maxHeight = available + 'px';
        footPopover.style.overflowY = 'auto';
        const pr2 = footPopover.getBoundingClientRect();
        footPopover.style.left = Math.max(8, Math.round(r.right - pr2.width)) + 'px';
        footPopover.style.top = Math.round(r.top - pr2.height - 6) + 'px';
    } else {
        footPopover.style.maxHeight = '';
        footPopover.style.overflowY = '';
        footPopover.style.left = Math.max(8, Math.round(r.right - pr.width)) + 'px';
        footPopover.style.top = Math.round(r.top - pr.height - 6) + 'px';
    }
    Object.values(FOOT_WIDGETS).forEach((el: any) => el && el.classList.remove('active'));
    anchor.classList.add('active');
    footPopoverKind = kind;
    if (footStackHandle) footStackHandle.dispose();
    footStackHandle = overlayStack.open({
        id: 'foot-popover', kind: 'popover', el: footPopover,
        onClose: () => { closeFootPopover(); return true; },
    });
}

function toggleFootPopover(kind: any) {
    if (footPopoverKind === kind && !footPopover.classList.contains('hidden')) closeFootPopover();
    else openFootPopover(kind);
}

Object.entries(FOOT_WIDGETS).forEach(([kind, el]) => {
    if (!el) return;
    el.addEventListener('click', (e: any) => {
        e.stopPropagation();
        toggleFootPopover(kind);
    });
});
footPopover.addEventListener('click', (e: any) => e.stopPropagation());
document.addEventListener('click', (e: any) => {
    const t = e.target;
    if (t && t.closest && (t.closest('#enc-popover') || t.closest('#statusbar'))) return;
    closeFootPopover();
}, true);
window.addEventListener('blur', () => closeFootPopover());


return {closeFootPopover, mdPreviewWidthLabel, openFootPopover, toggleFootPopover, updateAiWidthWidget};
}
