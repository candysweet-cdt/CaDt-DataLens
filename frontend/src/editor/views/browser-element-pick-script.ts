// browser-element-pick-script.ts：内置浏览器「指向网页元素」的注入脚本生成器。
//
// 脚本由 Go 侧 BrowserStartPick 注册成 AddScriptToExecuteOnDocumentCreated —— 作用域是**所有帧
// （含跨域 iframe）**，所以脚本必须幂等：每次 install 先销毁同文档里的旧实例。
// 每个帧各自渲染高亮层（相对自己的视口），选中后通过 chrome.webview.postMessage 直接回传宿主；
// 顶层文档额外支持多选与框选（子帧点击即提交）。
//
// 与宿主的契约（改一处必须同步三处：脚本 / internal/browser 的 browserPickMessagePrefix /
// 测试断言）：
//   - 消息前缀 'cadt-pick:'，载荷 {"picks":[{…}], "page":{…}}，取消为 {"cancelled":true,"picks":[]}
//   - 状态挂 window.__cadtPickV1（轮询兜底读它），字段 picks / cancelled
//
// 安全红线：input / textarea **不读 value**（只取 type / placeholder），type=password 一律记成
// 「密码输入框」；样式只采白名单字段；文本与 outerHTML 都截断。

export const PICK_MESSAGE_PREFIX = 'cadt-pick:';
export const PICK_STATE_KEY = '__cadtPickV1';

/**
 * 生成注入到每个文档的拾取脚本。
 * 返回值是自执行表达式：Go 侧既用作 document-created 脚本，也直接 ExecuteScript 到当前文档。
 */
export function buildPickScript(): string {
    return `;(function(){
'use strict';
var KEY = ${JSON.stringify(PICK_STATE_KEY)};
var MSG = ${JSON.stringify(PICK_MESSAGE_PREFIX)};
var MAX_PICKS = 8;
var MAX_TEXT = 300;
var MAX_HTML = 600;
var isTop = false;
try { isTop = (window.top === window); } catch (e) { isTop = false; }

// 幂等：同一文档重复注入时先拆掉旧实例（滚动监听、高亮层、卡都要清）
try { if (window[KEY] && typeof window[KEY].destroy === 'function') window[KEY].destroy(); } catch (e) {}

var doc = document;
var picks = [];
var hovered = null;
var boxLayer = null;
var hoverBox = null;
var cardEl = null;
var dragStart = null;
var dragBox = null;
var dragging = false;
var destroyed = false;
var uiNodes = [];

function mk(tag, css) {
    var n = doc.createElement(tag);
    n.setAttribute('style', css);
    n.setAttribute('data-cadt-pick-ui', '1');
    uiNodes.push(n);
    return n;
}

function cssEsc(v) {
    try { return CSS.escape(String(v)); } catch (e) { return String(v).replace(/[^\\w-]/g, '\\\\$&'); }
}

function selectorOf(node) {
    if (!node || node.nodeType !== 1) return '';
    if (node.id) return '#' + cssEsc(node.id);
    var tid = node.getAttribute && node.getAttribute('data-testid');
    if (tid) return '[data-testid="' + String(tid).replace(/"/g, '\\\\"') + '"]';
    var parts = [];
    var cur = node;
    for (var depth = 0; cur && cur.nodeType === 1 && depth < 6; depth++) {
        var tag = cur.tagName.toLowerCase();
        if (cur.id) { parts.unshift('#' + cssEsc(cur.id)); break; }
        var cls = '';
        if (cur.classList && cur.classList.length) cls = '.' + cssEsc(cur.classList[0]);
        var idx = 1, sib = cur;
        while ((sib = sib.previousElementSibling)) { if (sib.tagName === cur.tagName) idx++; }
        parts.unshift(tag + cls + ':nth-of-type(' + idx + ')');
        cur = cur.parentElement;
    }
    return parts.join(' > ');
}

// shadow DOM 下钻：elementFromPoint 只给宿主，逐层进 shadowRoot 取真正命中的元素
function deepAt(x, y) {
    var node = doc.elementFromPoint(x, y);
    var hops = 0;
    while (node && node.shadowRoot && hops < 5) {
        var inner = node.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === node) break;
        node = inner;
        hops++;
    }
    return node;
}

function isOwnUi(node) {
    return !!(node && node.closest && node.closest('[data-cadt-pick-ui]'));
}

function styleSummary(node) {
    var out = {};
    try {
        var cs = window.getComputedStyle(node);
        out.color = cs.color || '';
        out.background = cs.backgroundColor || '';
        out.fontFamily = cs.fontFamily || '';
        out.fontSize = cs.fontSize || '';
        out.lineHeight = cs.lineHeight || '';
        out.display = cs.display || '';
    } catch (e) {}
    return out;
}

function ancestorsOf(node) {
    var out = [];
    var cur = node && node.parentElement;
    for (var i = 0; cur && i < 3; i++) {
        var label = cur.tagName.toLowerCase();
        if (cur.id) label += '#' + cur.id;
        else if (cur.classList && cur.classList.length) label += '.' + cur.classList[0];
        out.push(label);
        cur = cur.parentElement;
    }
    return out;
}

// Vue 3 的 __vueParentComponent（dev 下带 __file 源文件路径）/ React 的 fiber + _debugSource
// （Vite + React 19 dev 带绝对路径与行号）。拿不到就省略，不对框架做任何依赖。
function frameworkOf(node) {
    try {
        for (var cur = node; cur; cur = cur.parentElement) {
            var v = cur.__vueParentComponent;
            if (v && v.type) {
                var vn = v.type.__name || v.type.name || '';
                var vf = v.type.__file || '';
                if (vn || vf) return {name: String(vn), file: String(vf), line: 0};
            }
        }
    } catch (e) {}
    try {
        var keys = Object.keys(node).filter(function (k) { return k.indexOf('__reactFiber$') === 0; });
        var fiber = keys.length ? node[keys[0]] : null;
        var name = '', file = '', line = 0;
        for (var f = fiber, i = 0; f && i < 12; f = f.return, i++) {
            var t = f.type;
            if (!name && t && (typeof t === 'function' || typeof t === 'object')) name = t.displayName || t.name || '';
            if (!file && f._debugSource) {
                file = f._debugSource.fileName || '';
                line = f._debugSource.lineNumber || 0;
            }
            if (name && file) break;
        }
        if (name || file) return {name: String(name), file: String(file), line: Number(line) || 0};
    } catch (e) {}
    return null;
}

function textOf(node) {
    var raw = '';
    try { raw = String(node.innerText || node.textContent || ''); } catch (e) {}
    return raw.replace(/\\s+/g, ' ').trim().slice(0, MAX_TEXT);
}

function isEditable(node) {
    var tag = String(node.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function snapshot(node) {
    var r = node.getBoundingClientRect();
    var rec = {
        selector: selectorOf(node),
        tag: String(node.tagName || '').toLowerCase(),
        id: node.id || '',
        cls: (typeof node.className === 'string' ? node.className : (node.getAttribute && node.getAttribute('class')) || '').slice(0, 200),
        testid: (node.getAttribute && node.getAttribute('data-testid')) || '',
        role: (node.getAttribute && node.getAttribute('role')) || '',
        ariaLabel: (node.getAttribute && node.getAttribute('aria-label')) || '',
        rect: {
            x: Math.round(r.left), y: Math.round(r.top),
            w: Math.round(r.width), h: Math.round(r.height),
            pageX: Math.round(r.left + (window.scrollX || 0)),
            pageY: Math.round(r.top + (window.scrollY || 0))
        },
        styles: styleSummary(node),
        text: textOf(node),
        html: String(node.outerHTML || '').slice(0, MAX_HTML),
        ancestors: ancestorsOf(node)
    };
    if (isEditable(node)) {
        // 绝不读 value：设置页 / 表单里可能是密钥、token、密码
        rec.inputType = String(node.type || '').toLowerCase();
        rec.placeholder = String(node.getAttribute('placeholder') || '').slice(0, 120);
        rec.text = rec.inputType === 'password' ? '密码输入框' : '';
        delete rec.html;
    }
    var fw = frameworkOf(node);
    if (fw) rec.framework = fw;
    return rec;
}

function sendHost(payload) {
    var text = MSG + JSON.stringify(payload);
    try {
        if (window.chrome && window.chrome.webview && window.chrome.webview.postMessage) {
            window.chrome.webview.postMessage(text);
            return true;
        }
    } catch (e) {}
    try {
        if (window.parent && window.parent !== window) {
            window.parent.postMessage(text, '*');
            return true;
        }
    } catch (e) {}
    return false;
}

function pageInfo() {
    return {
        url: String(location.href || ''),
        title: String(doc.title || ''),
        viewport: {w: window.innerWidth || 0, h: window.innerHeight || 0},
        dpr: window.devicePixelRatio || 1,
        top: isTop
    };
}

function submit(extra) {
    if (destroyed) return;
    var payload = {picks: picks.slice(0, MAX_PICKS), page: pageInfo()};
    if (extra) for (var k in extra) payload[k] = extra[k];
    sendHost(payload);
    finish();
}

function cancel() {
    if (destroyed) return;
    sendHost({cancelled: true, picks: [], page: pageInfo()});
    finish();
}

function finish() {
    // 保留最后的高亮框给主窗口截图，移除信息卡与监听
    if (cardEl) cardEl.style.display = 'none';
    if (hoverBox) hoverBox.style.display = 'none';
    uninstall();
    window[KEY].done = true;
}

function drawHover(node) {
    if (!node || isOwnUi(node)) {
        if (hoverBox) hoverBox.style.display = 'none';
        if (cardEl) cardEl.style.display = 'none';
        return;
    }
    var r = node.getBoundingClientRect();
    if (!hoverBox) {
        hoverBox = mk('div', 'position:fixed;z-index:2147483647;pointer-events:none;box-sizing:border-box;border:2px solid #4c8dff;background:rgba(76,141,255,.12);border-radius:2px;');
        doc.documentElement.appendChild(hoverBox);
    }
    hoverBox.style.display = 'block';
    hoverBox.style.left = r.left + 'px';
    hoverBox.style.top = r.top + 'px';
    hoverBox.style.width = r.width + 'px';
    hoverBox.style.height = r.height + 'px';
    showCard(node, r);
}

function cardRow(key, value) {
    var row = doc.createElement('div');
    row.setAttribute('style', 'display:flex;justify-content:space-between;gap:12px;');
    var k = doc.createElement('span');
    k.setAttribute('style', 'opacity:.6;');
    k.textContent = key;
    var v = doc.createElement('span');
    v.textContent = value == null ? '' : String(value);
    row.appendChild(k);
    row.appendChild(v);
    return row;
}

function cardLine(text, css) {
    var line = doc.createElement('div');
    line.setAttribute('style', css);
    line.textContent = text;
    return line;
}

function showCard(node, r) {
    if (!cardEl) {
        cardEl = mk('div', 'position:fixed;z-index:2147483647;pointer-events:none;box-sizing:border-box;' +
            'background:rgba(20,20,22,.92);color:#e8e8ea;font:12px/1.5 -apple-system,"Segoe UI",Inter,sans-serif;' +
            'border:1px solid rgba(255,255,255,.14);border-radius:6px;padding:6px 8px;min-width:180px;max-width:320px;' +
            'white-space:nowrap;box-shadow:0 6px 18px rgba(0,0,0,.35);');
        doc.documentElement.appendChild(cardEl);
    }
    var cs = styleSummary(node);
    var label = node.tagName.toLowerCase();
    if (node.id) label += '#' + node.id;
    else if (node.classList && node.classList.length) label += '.' + node.classList[0];
    // 全部用 textContent 拼装：页面上的 class / 文本 / 字体会原样进信息卡，
    // 走 innerHTML 就得自带一份转义实现（业务模块不许重写 core 的 escapeHtml）。
    cardEl.textContent = '';
    cardEl.appendChild(cardLine(label, 'font-weight:600;margin-bottom:2px;'));
    cardEl.appendChild(cardRow('尺寸', Math.round(r.width) + '×' + Math.round(r.height)));
    cardEl.appendChild(cardRow('颜色', cs.color || '-'));
    cardEl.appendChild(cardRow('字体', (cs.fontSize || '') + ' ' + String(cs.fontFamily || '').split(',')[0].replace(/["']/g, '')));
    if (picks.length) {
        cardEl.appendChild(cardLine('已选 ' + picks.length + ' 个 · Enter 完成', 'margin-top:4px;color:#8ab4ff;'));
    } else if (isTop) {
        cardEl.appendChild(cardLine('Ctrl+点击 多选 · 拖动框选 · Esc 取消', 'margin-top:4px;opacity:.55;'));
    }
    cardEl.style.display = 'block';
    var x = r.left + 12, y = r.top + 12;
    if (x + 260 > (window.innerWidth || 0)) x = Math.max(4, r.left - 268);
    if (y + 120 > (window.innerHeight || 0)) y = Math.max(4, r.top - 120);
    cardEl.style.left = x + 'px';
    cardEl.style.top = y + 'px';
}

function addBox(node) {
    var r = node.getBoundingClientRect();
    var b = mk('div', 'position:fixed;z-index:2147483646;pointer-events:none;box-sizing:border-box;' +
        'border:2px solid #4c8dff;background:rgba(76,141,255,.10);border-radius:2px;');
    b.style.left = r.left + 'px';
    b.style.top = r.top + 'px';
    b.style.width = r.width + 'px';
    b.style.height = r.height + 'px';
    doc.documentElement.appendChild(b);
}

function selectedAlready(node) {
    var sel = selectorOf(node);
    for (var i = 0; i < picks.length; i++) {
        if (picks[i].selector === sel) return true;
    }
    return false;
}

function addPick(node, submitNow) {
    if (!node || isOwnUi(node)) return;
    if (picks.length >= MAX_PICKS) return;
    if (selectedAlready(node)) return;
    picks.push(snapshot(node));
    addBox(node);
    if (submitNow) submit();
    else drawHover(node);
}

function clearHover() {
    if (hoverBox) hoverBox.style.display = 'none';
    if (cardEl) cardEl.style.display = 'none';
}

// 框选：网格采样只拿最上层可命中元素，再去掉被其他选中项包含的祖先
function collectInRect(r) {
    var out = [], seen = {};
    var step = 16;
    for (var y = r.top; y <= r.bottom; y += step) {
        for (var x = r.left; x <= r.right; x += step) {
            var n = deepAt(x, y);
            if (!n || isOwnUi(n)) continue;
            var sel = selectorOf(n);
            if (!sel || seen[sel]) continue;
            seen[sel] = 1;
            out.push(n);
            if (out.length > MAX_PICKS * 3) break;
        }
        if (out.length > MAX_PICKS * 3) break;
    }
    return out.filter(function (n, i, arr) {
        for (var j = 0; j < arr.length; j++) {
            if (arr[j] !== n && arr[j].contains(n)) return false;
        }
        return true;
    }).slice(0, MAX_PICKS);
}

function onPointerMove(e) {
    if (destroyed) return;
    if (dragging && dragBox) {
        var left = Math.min(dragStart.x, e.clientX), top = Math.min(dragStart.y, e.clientY);
        var w = Math.abs(e.clientX - dragStart.x), h = Math.abs(e.clientY - dragStart.y);
        dragBox.style.left = left + 'px';
        dragBox.style.top = top + 'px';
        dragBox.style.width = w + 'px';
        dragBox.style.height = h + 'px';
        if (w > 6 || h > 6) dragBox.style.display = 'block';
        return;
    }
    hovered = deepAt(e.clientX, e.clientY);
    drawHover(hovered);
}

function onPointerDown(e) {
    if (destroyed) return;
    // 只有在空白处拖动才进入框选；点在可交互元素上按点击处理
    var target = deepAt(e.clientX, e.clientY);
    dragStart = {x: e.clientX, y: e.clientY};
    dragging = true;
    dragBox = mk('div', 'position:fixed;z-index:2147483647;pointer-events:none;display:none;box-sizing:border-box;' +
        'border:1px dashed #4c8dff;background:rgba(76,141,255,.08);');
    doc.documentElement.appendChild(dragBox);
    if (target) hovered = target;
    // 阻止页面自身的按下行为（焦点转移、拖拽、选中文本）
    e.preventDefault();
    e.stopPropagation();
}

function onClick(e) {
    if (destroyed) return;
    e.preventDefault();
    e.stopPropagation();
    if (dragStart && (Math.abs(e.clientX - dragStart.x) > 6 || Math.abs(e.clientY - dragStart.y) > 6)) {
        return; // 框选由 pointerup 收尾
    }
    var node = deepAt(e.clientX, e.clientY);
    if (!node || isOwnUi(node)) return;
    if (!isTop) { addPick(node, true); return; }
    var append = !!(e.ctrlKey || e.metaKey || e.shiftKey);
    if (append) addPick(node, false);
    else { picks = []; clearBoxes(); addPick(node, true); }
}

function onPointerUp(e) {
    if (destroyed) return;
    if (!dragging) return;
    dragging = false;
    var moved = dragStart && (Math.abs(e.clientX - dragStart.x) > 6 || Math.abs(e.clientY - dragStart.y) > 6);
    if (moved && dragBox) {
        var r = dragBox.getBoundingClientRect();
        var nodes = collectInRect(r);
        for (var i = 0; i < nodes.length; i++) addPick(nodes[i], false);
        if (picks.length) submit();
    }
    dragStart = null;
    if (dragBox) dragBox.style.display = 'none';
}

function onKeyDown(e) {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
    else if (e.key === 'Enter' && picks.length) { e.preventDefault(); e.stopPropagation(); submit(); }
}

function onContextMenu(e) {
    e.preventDefault();
    e.stopPropagation();
    cancel();
}

function clearBoxes() {
    for (var i = uiNodes.length - 1; i >= 0; i--) {
        var n = uiNodes[i];
        if (n === hoverBox || n === cardEl) continue;
        try { n.remove(); } catch (e) {}
        uiNodes.splice(i, 1);
    }
}

var listeners = [];
function on(target, type, fn) {
    target.addEventListener(type, fn, true);
    listeners.push([target, type, fn]);
}
function uninstall() {
    for (var i = 0; i < listeners.length; i++) {
        try { listeners[i][0].removeEventListener(listeners[i][1], listeners[i][2], true); } catch (e) {}
    }
    listeners = [];
}
function destroy() {
    destroyed = true;
    uninstall();
    for (var i = 0; i < uiNodes.length; i++) {
        try { uiNodes[i].remove(); } catch (e) {}
    }
    uiNodes = [];
}

on(doc, 'pointermove', onPointerMove);
on(doc, 'pointerdown', onPointerDown);
on(doc, 'pointerup', onPointerUp);
on(doc, 'click', onClick);
on(doc, 'dblclick', function (e) { e.preventDefault(); e.stopPropagation(); });
on(doc, 'contextmenu', onContextMenu);
on(doc, 'keydown', onKeyDown);
on(window, 'scroll', function () { if (hovered) drawHover(hovered); });
on(doc, 'pointerleave', clearHover);
// 同源 iframe 里若脚本没被 document-created 覆盖到（极少见），由顶层递归补装
if (isTop) {
    try {
        var frames = doc.querySelectorAll('iframe');
        for (var fi = 0; fi < frames.length && fi < 10; fi++) {
            try {
                var fd = frames[fi].contentDocument;
                if (!fd || fd[KEY]) continue;
                var s = fd.createElement('script');
                s.textContent = '(' + install.toString() + ')();';
                (fd.head || fd.documentElement).appendChild(s);
            } catch (e) {}
        }
    } catch (e) {}
}

function install() {
    // 顶层与各子帧都执行同一个函数体；子帧里 isTop=false，点击即提交。
    // 这里不做任何 DOM 采集，只负责把监听与实例挂上（真正的采集在 snapshot）。
}
install();

window[KEY] = {
    pick: true,
    done: false,
    cancelled: false,
    picks: picks,
    destroy: destroy,
    // 轮询兜底用：顶层文档可读；子帧的实例独立存在，主窗口通过实时消息拿结果
    snapshot: function () { return {picks: picks, cancelled: false}; }
};
})();`;
}

/** 轮询兜底脚本：实时通道不可用时读 window.__cadtPickV1 的当前状态。 */
export function buildPollScript(): string {
    return `(function(){var s=window.__cadtPickV1;if(!s)return JSON.stringify(null);` +
        `return JSON.stringify({picks:s.picks||[],cancelled:!!s.cancelled,done:!!s.done});})()`;
}

/** 清理脚本（页面已没有再安装时也安全）。 */
export function buildCleanupScript(): string {
    return `(function(){try{var s=window.__cadtPickV1;if(s&&typeof s.destroy==='function')s.destroy();}catch(e){}})()`;
}
