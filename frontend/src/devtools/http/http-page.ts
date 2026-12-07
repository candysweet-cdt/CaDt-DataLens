// http-page.js：应用页面「接口调试」——发请求、看响应、响应当数据打开（docs/unfinished-plans/http-debug-client.md）。
//
// 形态：工具条（方法 + URL + 发送）｜上半区两栏（历史 | 请求区 Query/Headers/Body/Auth/设置，限高可整体折叠）｜下半区响应整宽。
// 请求发送在 Go 侧（internal/httpclient，无 CORS）；响应 JSON 一键开成内容区虚拟标签页，
// 走通用编辑器的 JSONPath / 树 / 表格 / Schema 全链——这是相对 Postman 的差异化点。
//
// 纪律：配置归一化在 http-request.js、历史脱敏在 http-history.js；本文件只做 DOM 与编排。
// 敏感头真值只在当前页面内存里，落盘前必经 maskEntry（http-history.js）。

import '../devtools.css';
import hljs from 'highlight.js/lib/common';
import {el} from '../../core/dom.ts';
import {iconSvg} from '../../core/icons.ts';
import {createInput, createTextarea, createNumber, createSwitch, createPathInput} from '../../core/ui/form-controls.ts';
import {createComboSelect} from '../../core/ui/combo-select.ts';
import {createBadge} from '../../core/ui/badge.ts';
import {renderEmptyState} from '../../core/ui/empty-state.ts';
import {copyTextToClipboard} from '../../core/clipboard.ts';
import {formatBytes, relativeTime} from '../../core/humanize.ts';
import {parseJson} from '../../core/json/json-safe.ts';
import {base64DecodeUtf8} from '../../core/codec.ts';
import {overlayStack} from '../../core/ui/overlay-stack.ts';
import {unifiedDiff, semanticDiff, semanticEntryText} from '../../core/diff.ts';
import {HTTP_METHODS, normalizeRequestConfig, splitUrlQuery, joinUrlQuery, responseMediaType, applyEnvironmentToConfig, isSensitiveHeader} from './http-request.ts';
import {loadHistory, saveHistory, appendHistory, togglePinned, removeEntry, clearHistory, isMaskedValue} from './http-history.ts';
import {parseCurl} from './curl-import.ts';
import {loadCollections, saveStoreItem, deleteStoreItem} from './http-store.ts';

const BODY_KINDS = [
    {value: 'none', label: '无'},
    {value: 'raw', label: '原文'},
    {value: 'urlencoded', label: 'x-www-form-urlencoded'},
    {value: 'formdata', label: 'form-data'},
    {value: 'binary', label: '二进制文件'},
];

const AUTH_KINDS = [
    {value: 'none', label: '无'},
    {value: 'bearer', label: 'Bearer Token'},
    {value: 'basic', label: 'Basic 认证'},
    {value: 'apikey', label: 'API Key'},
];

// ===== 页面装配与工具栏/历史入口 =====
/**
 * 接口调试页面工厂。deps 由 main.js 注入（getter 活引用，不拍快照）：
 *   backend        Go 绑定代理（SendHttpRequest / AbortHttpRequest / ShowOpenFileDialog）
 *   flash          用户可见错误提示
 *   openVirtualDoc (name, content, opts) 开内容区虚拟标签页
 *   openPath       (path) 按工作区路由打开文件标签页
 * @param {object} deps
 */
export function createHttpPage(deps: Record<string, any>) {
    const state: Record<string, any> = {
        history: [],
        activeHistoryId: null,
        sendingId: null,
        response: null,
        prevResponse: null,
        pretty: true,
        syncing: false,
        clearArmed: false,
        clearTimer: 0,
        queryRows: [],
        headerRows: [],
        bodyRows: [],
        bodyKind: 'none',
        authKind: 'none',
        authFields: {},
        binaryPath: '',
        collections: [],
        environments: [],
        activeEnvId: '',
        activeReqTab: 'query', // 请求区当前标签（query/headers/body/auth/settings）
        respTab: 'pretty',     // 响应区当前标签（pretty/raw/headers）
        dialogClose: null, // 当前对话框的统一关闭函数（关标签页时走同一收口，防孤儿弹窗）
    };
    const els: Record<string, any> = {};
    /** 所有 combo 实例：面板挂 body，关标签页时统一 close 防孤儿。 */
    const combos: any[] = [];
    /** 建 combo 并登记，统一收口。 */
    function trackCombo(combo: any) { combos.push(combo); return combo; }

    // ── 挂载 ──────────────────────────────────────────────────────────────
    function mount(root: any) {
        root.classList.add('devtools-http-root');
        const page = el('div', 'devtools-http');
        root.append(page);
        els.page = page;

        buildToolbar(page);
        buildErrorBar(page);
        // 上半区：历史 + 请求两栏（限高、可整体折叠）
        const compose = el('div', 'devtools-http-compose');
        els.compose = compose;
        page.append(compose);
        buildHistory(compose);
        buildRequest(compose);
        // 下半区：响应整宽，占满剩余高度
        buildResponse(page);

        state.history = loadHistory();
        // 窄窗口默认收起历史（≤920px 上半区改单列堆叠；用户仍可用「历史」按钮展开）
        if (window.matchMedia('(max-width: 920px)').matches) {
            els.page.classList.add('history-collapsed');
        }
        renderHistoryList();
        refreshCollections();
        return () => {
            // 关标签页：在途请求立即取消（结果无处渲染）；打开中的对话框一并 dispose
            // （mask 挂在 document.body 上，栈的 DOM 探活认不出这种「失去归属」的孤儿）
            if (state.sendingId) abortRequest();
            if (state.clearTimer) window.clearTimeout(state.clearTimer);
            if (state.dialogClose) state.dialogClose();
            for (const combo of combos) combo.close();
            // Body / Auth 区当前存活的 combo（每次重绘重建，不入 combos 常驻表）也要收口
            if (els.bodyKindCombo) els.bodyKindCombo.close();
            if (els.authCombos) for (const c of els.authCombos) c.close();
        };
    }

    /** 拉取收藏集与环境（Go 侧 DPAPI 存储）；失败只提示，不阻塞页面其余功能。 */
    async function refreshCollections() {
        const result = await loadCollections(deps.backend);
        if ('error' in result) {
            if (result.error) deps.flash(result.error);
            return;
        }
        state.collections = result.collections;
        state.environments = result.environments;
        // 当前激活环境若已被删，回落到无环境
        if (state.activeEnvId && !state.environments.some((e: any) => e.id === state.activeEnvId)) {
            state.activeEnvId = '';
        }
        renderEnvSelect();
        renderHistoryList();
    }

    // ── 工具条 ────────────────────────────────────────────────────────────
    function buildToolbar(page: any) {
        const bar = el('div', 'devtools-http-toolbar');
        const method = trackCombo(createComboSelect({
            items: HTTP_METHODS.map((m: any) => ({value: m, label: m})),
            value: 'GET',
            className: 'devtools-http-method-combo',
        }));
        els.method = method;
        method.element.dataset.m = 'GET';
        // 方法变更同步语义色（data-m 供 CSS 着色）
        method.control.addEventListener('change', () => { method.element.dataset.m = method.value; });
        els.url = createInput({
            attrs: {placeholder: 'https://api.example.com/path?key=value', spellcheck: 'false'},
        }).control;
        els.url.addEventListener('input', onUrlInput);
        els.send = el('button', 'devtools-http-send', '发送');
        els.send.type = 'button';
        els.send.addEventListener('click', () => (state.sendingId ? abortRequest() : sendRequest()));
        els.toggleHistory = el('button', 'devtools-http-mini-btn', '历史');
        els.toggleHistory.type = 'button';
        els.toggleHistory.addEventListener('click', () => els.page.classList.toggle('history-collapsed'));
        // 上半区（历史 + 请求）整体折叠：收起后响应区独占整屏
        els.toggleCompose = el('button', 'devtools-http-mini-btn devtools-http-compose-toggle');
        els.toggleCompose.type = 'button';
        els.toggleCompose.innerHTML = iconSvg('chevron-down', 12) + '';
        els.toggleCompose.append(el('span', '', '收起'));
        els.toggleCompose.title = '折叠 / 展开上半区（历史与请求参数）';
        els.toggleCompose.addEventListener('click', () => {
            const collapsed = els.page.classList.toggle('compose-collapsed');
            els.toggleCompose.querySelector('span').textContent = collapsed ? '展开' : '收起';
        });
        // 环境选择（v2）：{{var}} 替换的激活环境；管理入口在旁边
        els.envSelect = trackCombo(createComboSelect({items: [{value: '', label: '无环境'}], value: ''}));
        els.envSelect.control.addEventListener('change', () => {
            state.activeEnvId = els.envSelect.value;
        });
        els.envWrap = el('span', 'devtools-http-envwrap');
        const curlBtn = el('button', 'devtools-http-mini-btn', 'cURL');
        (curlBtn as HTMLButtonElement).type = 'button';
        curlBtn.title = '粘贴 cURL 导入';
        curlBtn.addEventListener('click', openCurlDialog);
        const saveColBtn = el('button', 'devtools-http-mini-btn', '存为收藏');
        (saveColBtn as HTMLButtonElement).type = 'button';
        saveColBtn.title = '把当前请求保存进收藏集（秘密值 DPAPI 加密）';
        saveColBtn.addEventListener('click', openSaveCollectionDialog);
        const envBtn = el('button', 'devtools-http-mini-btn', '环境…');
        (envBtn as HTMLButtonElement).type = 'button';
        envBtn.title = '管理环境变量（{{var}} 占位）';
        envBtn.addEventListener('click', openEnvDialog);
        els.envWrap.append(els.envSelect.element);
        bar.append(method.element, els.url, els.send, els.toggleHistory, els.toggleCompose, els.envWrap, curlBtn, saveColBtn, envBtn);
        page.append(bar);
        renderEnvSelect();
    }

    // ── 页面内错误横幅 ────────────────────────────────────────────────────
    // 发送失败（URL 校验 / 网络异常 / 信封解析）不能只走状态栏 flash：那条 5s 自动清、
    // 位置在右下角，一闪而过没人看得见。横幅常驻在工具条正下方，直到下次发送或手动关闭。
    function buildErrorBar(page: any) {
        const bar = el('div', 'devtools-http-error-bar');
        bar.hidden = true;
        bar.setAttribute('role', 'alert');
        const icon = el('span', 'devtools-http-error-icon');
        icon.innerHTML = iconSvg('info', 14);
        const text = el('span', 'devtools-http-error-text');
        const close = el('button', 'devtools-http-error-close');
        (close as HTMLButtonElement).type = 'button';
        close.title = '关闭提示';
        close.innerHTML = iconSvg('close', 12);
        close.addEventListener('click', clearError);
        bar.append(icon, text, close);
        page.append(bar);
        els.errorBar = bar;
        els.errorText = text;
    }

    function showError(message: any) {
        if (!els.errorBar) return;
        els.errorText.textContent = String(message || '');
        els.errorBar.hidden = false;
        // 尽力而为：某些 WebView 对 scrollIntoView 的 options 不支持，滚动失败不影响提示显示
        try { els.errorBar.scrollIntoView({block: 'nearest'}); } catch (e) {}
    }

    function clearError() {
        if (!els.errorBar) return;
        els.errorBar.hidden = true;
        els.errorText.textContent = '';
    }

    function renderEnvSelect() {
        if (!els.envSelect) return;
        const items = [{value: '', label: '无环境'},
            ...state.environments.map((e: any) => ({value: e.id, label: e.name}))];
        els.envSelect.setItems(items);
        els.envSelect.setValue(state.activeEnvId);
    }

    // ── 历史侧栏 ─────────────────────────────────────────────────────────
    function buildHistory(host: any) {
        const aside = el('aside', 'devtools-http-history');
        els.historyAside = aside;
        const head = el('div', 'devtools-http-history-head');
        els.historySearch = createInput({attrs: {placeholder: '搜索历史…'}}).control;
        els.historySearch.addEventListener('input', renderHistoryList);
        head.append(els.historySearch);
        aside.append(head);
        els.historyList = el('div', 'devtools-http-history-list');
        aside.append(els.historyList);
        const footer = el('div', 'devtools-http-history-footer');
        els.clearBtn = el('button', 'devtools-http-clear', '清空历史');
        els.clearBtn.type = 'button';
        els.clearBtn.addEventListener('click', onClearHistory);
        footer.append(els.clearBtn);
        aside.append(footer);
        host.append(aside);
    }

    function onClearHistory() {
        if (!state.clearArmed) {
            // 两步确认（免模态）：第一次点亮「确认清空?」，3 秒不点自动回退
            state.clearArmed = true;
            els.clearBtn.textContent = '确认清空?';
            els.clearBtn.classList.add('is-confirm');
            state.clearTimer = window.setTimeout(disarmClear, 3000);
            return;
        }
        disarmClear();
        state.history = clearHistory();
        state.activeHistoryId = null;
        renderHistoryList();
    }

    function disarmClear() {
        state.clearArmed = false;
        els.clearBtn.textContent = '清空历史';
        els.clearBtn.classList.remove('is-confirm');
        if (state.clearTimer) {
            window.clearTimeout(state.clearTimer);
            state.clearTimer = 0;
        }
    }

    function renderHistoryList() {
        const list = els.historyList;
        list.textContent = '';
        const needle = els.historySearch.value.trim().toLowerCase();
        renderCollectionSections(list, needle);
        const entries = state.history.filter((e: any) => !needle
            || e.url.toLowerCase().includes(needle)
            || String(e.method).toLowerCase().includes(needle));
        const hasCollections = state.collections.length > 0;
        if (!entries.length && !hasCollections) {
            list.append(renderEmptyState({icon: 'history', title: '暂无历史', hint: '发送第一个请求后会出现在这里'}));
            return;
        }
        const pinned = entries.filter((e: any) => e.pinned);
        const rest = entries.filter((e: any) => !e.pinned);
        if (pinned.length) {
            list.append(el('div', 'devtools-http-hist-group', '收藏（本机）'));
            pinned.forEach((entry: any) => list.append(historyRow(entry)));
        }
        if (rest.length) {
            list.append(el('div', 'devtools-http-hist-group', pinned.length || hasCollections ? '历史' : ''));
            rest.forEach((entry: any) => list.append(historyRow(entry)));
        }
    }

// ===== 集合与历史列表渲染 =====
    /** 收藏集分组区（Go 存储，跨进程 / 秘密值加密）；按 group 归组，未分组归「收藏集」。 */
    function renderCollectionSections(list: any, needle: any) {
        if (!state.collections.length) return;
        const matched = state.collections.filter((c: any) => !needle
            || c.url.toLowerCase().includes(needle)
            || c.name.toLowerCase().includes(needle)
            || String(c.method).toLowerCase().includes(needle));
        if (!matched.length) return;
        const groups = new Map();
        for (const item of matched) {
            const key = item.group || '收藏集';
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(item);
        }
        for (const [group, items] of groups) {
            list.append(el('div', 'devtools-http-hist-group', `收藏集 · ${group}`));
            items.forEach((item: any) => list.append(collectionRow(item)));
        }
    }

    function collectionRow(item: any) {
        const row = el('div', 'devtools-http-hist-row');
        const chip = el('span', 'devtools-http-hist-method', item.method);
        chip.dataset.m = item.method;
        row.append(chip);
        row.append(el('span', 'devtools-http-hist-url', item.name));
        const del = el('button', 'devtools-http-hist-pin');
        (del as HTMLButtonElement).type = 'button';
        del.innerHTML = iconSvg('close', 12);
        del.title = '删除收藏';
        del.addEventListener('click', async (e: any) => {
            e.stopPropagation();
            if (await deleteStoreItem(deps.backend, item.id)) {
                state.collections = state.collections.filter((c: any) => c.id !== item.id);
                renderHistoryList();
            }
        });
        row.append(del);
        row.title = `${item.method} ${item.url}`;
        row.addEventListener('click', () => loadCollectionEntry(item));
        return row;
    }

    /** 收藏集条目载入表单：与历史不同——还原完整设置（超时 / 开关），秘密值由 Go 解密回填。 */
    function loadCollectionEntry(item: any) {
        state.activeHistoryId = null;
        setMethod(item.method);
        els.url.value = item.url;
        onUrlInput();
        rebuildHeaderRows(item.headers || []);
        const body = item.body || {kind: 'none'};
        state.bodyKind = body.kind || 'none';
        state.binaryPath = body.filePath || '';
        renderBodyArea();
        if (state.bodyKind === 'raw') els.bodyText.value = body.text || '';
        if (body.parts) rebuildBodyRows(body.parts);
        resetAuth();
        if (item.timeoutMs) els.timeout.value = String(item.timeoutMs);
        if (item.followRedirects != null) els.redirect.checked = !!item.followRedirects;
        if (item.verifyTls != null) els.tls.checked = !!item.verifyTls;
        renderHistoryList();
    }

    function historyRow(entry: any) {
        const row = el('div', 'devtools-http-hist-row'
            + (entry.id === state.activeHistoryId ? ' is-active' : '')
            + (entry.pinned ? ' is-pinned' : ''));
        const chip = el('span', 'devtools-http-hist-method', entry.method);
        chip.dataset.m = entry.method; // 方法语义色（devtools.css 按 data-m 着色）
        row.append(chip);
        row.append(el('span', 'devtools-http-hist-url', entry.url));
        const pin = el('button', 'devtools-http-hist-pin');
        (pin as HTMLInputElement).type = 'button';
        pin.innerHTML = iconSvg('star', 12);
        pin.addEventListener('click', (e: any) => {
            e.stopPropagation();
            state.history = togglePinned(state.history, entry.id);
            saveHistory(state.history);
            renderHistoryList();
        });
        row.append(pin);
        const del = el('button', 'devtools-http-hist-pin');
        (del as HTMLButtonElement).type = 'button';
        del.innerHTML = iconSvg('close', 12);
        del.addEventListener('click', (e: any) => {
            e.stopPropagation();
            state.history = removeEntry(state.history, entry.id);
            saveHistory(state.history);
            renderHistoryList();
        });
        row.append(del);
        row.title = `${entry.method} ${entry.url} · ${relativeTime(entry.ts)}`;
        row.addEventListener('click', () => loadEntry(entry));
        return row;
    }

    function loadEntry(entry: any) {
        state.activeHistoryId = entry.id;
        setMethod(entry.method);
        els.url.value = entry.url;
        onUrlInput();
        rebuildHeaderRows(entry.headers || []);
        state.bodyKind = entry.body?.kind || 'none';
        state.binaryPath = entry.body?.filePath || '';
        renderBodyArea();
        if (entry.body?.kind === 'raw') els.bodyText.value = entry.body?.text || '';
        if (entry.body?.parts) rebuildBodyRows(entry.body.parts);
        resetAuth();
        // 脱敏占位符提示：历史里的敏感值不可恢复，需要用户重填
        const masked = (entry.headers || []).filter((h: any) => isMaskedValue(h.value));
        if (masked.length || entry.hasSecret) {
            deps.flash('历史条目里的敏感值已脱敏，发送前请重填认证信息');
        }
        renderHistoryList();
    }

// ===== 请求构造与 URL/Header 编辑 =====
    // ── 请求区 ───────────────────────────────────────────────────────────
    function buildRequest(host: any) {
        const pane = el('section', 'devtools-http-pane');
        const tabsRow = el('div', 'devtools-http-tabs devtools-http-req-tabs');
        const bodyWrap = el('div', 'devtools-http-req-body');
        els.reqTabs = [];
        els.reqPanels = [];
        // 建一个标签 + 对应面板，登记到统一切换集合（一次只显示一个面板）
        const addTab = (key: any, label: any, iconName: any, withCount: any) => {
            const tab = el('button', 'devtools-http-tab'
                + (state.activeReqTab === key ? ' is-active' : ''));
            (tab as HTMLButtonElement).type = 'button';
            tab.innerHTML = iconSvg(iconName, 14);
            tab.append(el('span', '', label));
            const count = el('span', 'devtools-http-tab-cnt');
            count.hidden = true;
            if (withCount) tab.append(count);
            const panel = el('div', 'devtools-http-req-panel'
                + (state.activeReqTab === key ? ' is-active' : ''));
            tab.addEventListener('click', () => {
                state.activeReqTab = key;
                for (const t of els.reqTabs) t.classList.toggle('is-active', t === tab);
                for (const p of els.reqPanels) p.classList.toggle('is-active', p === panel);
            });
            els.reqTabs.push(tab);
            els.reqPanels.push(panel);
            tabsRow.append(tab);
            bodyWrap.append(panel);
            return {panel, count};
        };

        // Query：行与 URL 双向实时同步（syncing 防回环），没有独立的请求字段
        const query = addTab('query', 'Query', 'list', true);
        els.queryList = el('div', 'devtools-http-section-body');
        query.panel.append(els.queryList, kvAddButton('添加参数', () => addQueryRow({name: '', value: ''})));
        const headers = addTab('headers', 'Headers', 'filter', true);
        els.headerList = el('div', 'devtools-http-section-body');
        headers.panel.append(els.headerList, kvAddButton('添加 Header', () => addHeaderRow({name: '', value: ''})));
        const bodySec = addTab('body', 'Body', 'code', false);
        els.bodyArea = el('div', 'devtools-http-section-body');
        bodySec.panel.append(els.bodyArea);
        const auth = addTab('auth', 'Auth', 'lock', false);
        els.authArea = el('div', 'devtools-http-section-body');
        auth.panel.append(els.authArea);
        const settings = addTab('settings', '设置', 'gear', false);
        buildSettings(settings.panel);
        els.queryCount = query.count;
        els.headerCount = headers.count;

        pane.append(tabsRow, bodyWrap);
        host.append(pane);
        renderBodyArea();
        renderAuthArea();
        addHeaderRow({name: '', value: ''});
        refreshReqCounts();
    }

    /** 刷新 Query / Headers 标签上的有效行数徽标（空占位行不计，0 行时隐藏）。 */
    function refreshReqCounts() {
        if (!els.queryCount) return;
        const count = (rows: any) => rows.filter((r: any) => r.name.value.trim() || r.value.value.trim()).length;
        const set = (node: any, rows: any) => {
            const n = count(rows);
            node.textContent = String(n);
            node.hidden = n === 0;
        };
        set(els.queryCount, state.queryRows);
        set(els.headerCount, state.headerRows);
    }

    function kvAddButton(label: any, onClick: any) {
        const btn = el('button', 'devtools-http-kv-add', label);
        (btn as HTMLButtonElement).type = 'button';
        btn.addEventListener('click', onClick);
        return btn;
    }

    function kvDelButton(row: any) {
        const del = el('button', 'devtools-http-kv-del');
        (del as HTMLButtonElement).type = 'button';
        del.innerHTML = iconSvg('close', 12);
        del.addEventListener('click', () => {
            row.root.remove();
            state.queryRows = state.queryRows.filter((r: any) => r !== row);
            state.headerRows = state.headerRows.filter((r: any) => r !== row);
            state.bodyRows = state.bodyRows.filter((r: any) => r !== row);
            refreshReqCounts();
        });
        return del;
    }

    function miniNameValueInputs(row: any) {
        row.name = createInput({attrs: {placeholder: '名称', spellcheck: 'false'}}).control;
        row.name.classList.add('kv-name');
        row.value = createInput({attrs: {placeholder: '值', spellcheck: 'false'}}).control;
        row.value.classList.add('kv-value');
    }

    // Query 行与 URL 双向同步：改行写回 URL，改 URL 重建行（syncing 防回环）
    function addQueryRow(init: any) {
        const row = {root: el('div', 'devtools-http-kv-row'), ...init};
        miniNameValueInputs(row);
        for (const ctl of [row.name, row.value]) ctl.addEventListener('input', syncUrlFromQuery);
        row.root.append(row.name, row.value, kvDelButton(row));
        els.queryList.append(row.root);
        state.queryRows.push(row);
        return row;
    }

    function rebuildQueryRows(params: any) {
        els.queryList.textContent = '';
        state.queryRows = [];
        for (const p of params) addQueryRow({name: p.name, value: p.value});
        if (!params.length) addQueryRow({name: '', value: ''});
        refreshReqCounts();
    }

    function onUrlInput() {
        if (state.syncing) return;
        state.syncing = true;
        try {
            const {params} = splitUrlQuery(els.url.value);
            rebuildQueryRows(params);
        } finally {
            state.syncing = false;
        }
    }

    function syncUrlFromQuery() {
        refreshReqCounts();
        if (state.syncing) return;
        state.syncing = true;
        try {
            const {base} = splitUrlQuery(els.url.value);
            els.url.value = joinUrlQuery(base, state.queryRows.map((r: any) => ({name: r.name.value.trim(), value: r.value.value})));
        } finally {
            state.syncing = false;
        }
    }

    function addHeaderRow(init: any) {
        const row = {root: el('div', 'devtools-http-kv-row'), ...init};
        miniNameValueInputs(row);
        for (const ctl of [row.name, row.value]) ctl.addEventListener('input', refreshReqCounts);
        row.root.append(row.name, row.value, kvDelButton(row));
        els.headerList.append(row.root);
        state.headerRows.push(row);
        return row;
    }

    function rebuildHeaderRows(headers: any) {
        els.headerList.textContent = '';
        state.headerRows = [];
        for (const h of headers) {
            const row = addHeaderRow({name: h.name, value: ''});
            if (isMaskedValue(h.value)) {
                row.value.placeholder = '原值已脱敏，请重填';
            } else {
                row.value.value = h.value ?? '';
            }
        }
        if (!headers.length) addHeaderRow({name: '', value: ''});
        refreshReqCounts();
    }

    function collectHeaders() {
        return state.headerRows
            .map((r: any) => ({name: r.name.value.trim(), value: r.value.value}))
            .filter((h: any) => h.name && !(isSensitiveHeader(h.name) && !h.value)); // 空值敏感头（脱敏行未重填）不发送
    }

// ===== 请求体编辑与收集 =====
    // ── Body 区 ──────────────────────────────────────────────────────────
    function renderBodyArea() {
        els.bodyArea.textContent = '';
        state.bodyRows = [];
        // 重建前先收掉上一轮的 combo 面板（body 区每次切换类型都会重建）
        if (els.bodyKindCombo) els.bodyKindCombo.close();
        const kind = createComboSelect({items: BODY_KINDS, value: state.bodyKind});
        els.bodyKindCombo = kind;
        kind.control.addEventListener('change', () => {
            state.bodyKind = kind.value;
            renderBodyArea();
        });
        const row = el('div', 'devtools-http-kv-row');
        row.append(kind.element);
        els.bodyArea.append(row);
        if (state.bodyKind === 'raw') buildRawBody();
        if (state.bodyKind === 'urlencoded' || state.bodyKind === 'formdata') buildPartsBody();
        if (state.bodyKind === 'binary') buildBinaryBody();
    }

    function buildRawBody() {
        els.bodyText = createTextarea({attrs: {spellcheck: 'false'}, rows: 8}).control;
        els.bodyText.classList.add('body-text');
        els.bodyText.value = '';
        const wrap = el('div', 'devtools-http-body-text');
        wrap.append(els.bodyText);
        const actions = el('div', 'devtools-http-body-actions');
        const formatBtn = el('button', 'devtools-http-mini-btn', '格式化 JSON');
        (formatBtn as HTMLButtonElement).type = 'button';
        formatBtn.addEventListener('click', () => {
            const parsed = parseJson(els.bodyText.value, undefined);
            if (parsed === undefined) {
                deps.flash('不是合法 JSON，无法格式化');
                return;
            }
            els.bodyText.value = JSON.stringify(parsed, null, 2);
        });
        actions.append(formatBtn, el('span', 'devtools-http-hint', '发送时未设置 Content-Type 则默认 text/plain; charset=utf-8'));
        wrap.append(actions);
        els.bodyArea.append(wrap);
    }

    function buildPartsBody() {
        els.bodyPartsList = el('div', 'devtools-http-section-body');
        els.bodyArea.append(els.bodyPartsList);
        els.bodyArea.append(kvAddButton(state.bodyKind === 'formdata' ? '添加字段 / 文件' : '添加字段',
            () => addBodyPartRow({name: '', value: '', filePath: ''})));
        addBodyPartRow({name: '', value: '', filePath: ''});
    }

    function addBodyPartRow(init: any) {
        const row = {root: el('div', 'devtools-http-kv-row'), ...init};
        miniNameValueInputs(row);
        const fileBtn = el('button', 'devtools-http-mini-btn');
        (fileBtn as HTMLButtonElement).type = 'button';
        fileBtn.innerHTML = iconSvg('folder', 12);
        fileBtn.addEventListener('click', async () => {
            const picked = await deps.backend.ShowOpenFileDialog('选择文件字段', '');
            if (picked) {
                row.filePath = String(picked);
                row.value.value = `⇐ ${picked.split(/[\\/]/).pop()}`;
                row.value.disabled = true;
            }
        });
        row.root.append(row.name, row.value, fileBtn, kvDelButton(row));
        els.bodyPartsList.append(row.root);
        state.bodyRows.push(row);
        return row;
    }

    function rebuildBodyRows(parts: any) {
        if (!els.bodyPartsList) return;
        els.bodyPartsList.textContent = '';
        state.bodyRows = [];
        for (const p of parts) {
            const row = addBodyPartRow({name: p.name, value: p.value ?? '', filePath: p.filePath || ''});
            if (row.filePath) {
                // 载入历史 / 收藏的文件字段：补上与选中文件一致的「⇐ 文件名」指示
                row.value.value = `⇐ ${row.filePath.split(/[\/]/).pop()}`;
                row.value.disabled = true;
            }
        }
    }

    function buildBinaryBody() {
        const path = createPathInput({
            value: state.binaryPath,
            placeholder: '选择本地文件…',
            onBrowse: async (ctl: any) => {
                const picked = await deps.backend.ShowOpenFileDialog('选择二进制请求体', '');
                if (picked) {
                    state.binaryPath = String(picked);
                    ctl.value = state.binaryPath;
                }
            },
        });
        path.control.addEventListener('input', () => {
            state.binaryPath = path.control.value.trim();
        });
        const row = el('div', 'devtools-http-kv-row');
        row.append(path.element);
        els.bodyArea.append(row);
    }

    function collectBody() {
        if (state.bodyKind === 'raw') return {kind: 'raw', text: els.bodyText.value};
        if (state.bodyKind === 'urlencoded' || state.bodyKind === 'formdata') {
            return {
                kind: state.bodyKind,
                parts: state.bodyRows
                    .map((r: any) => ({
                        name: r.name.value.trim(),
                        value: r.filePath ? undefined : r.value.value,
                        filePath: r.filePath || undefined,
                    }))
                    .filter((p: any) => p.name),
            };
        }
        if (state.bodyKind === 'binary') return {kind: 'binary', filePath: state.binaryPath};
        return {kind: 'none'};
    }

// ===== 鉴权与请求设置 =====
    // ── Auth 区 ──────────────────────────────────────────────────────────
    function renderAuthArea() {
        els.authArea.textContent = '';
        state.authFields = {};
        // 重建前收掉上一轮的 combo 面板（Auth 类型 / position 都会随重绘重建）
        if (els.authCombos) for (const c of els.authCombos) c.close();
        els.authCombos = [];
        const kind = createComboSelect({items: AUTH_KINDS, value: state.authKind});
        els.authCombos.push(kind);
        kind.control.addEventListener('change', () => {
            state.authKind = kind.value;
            renderAuthArea();
        });
        const row = el('div', 'devtools-http-auth-row');
        row.append(kind.element);
        els.authArea.append(row);
        const field = (key: any, placeholder: any, isSecret?: any) => {
            const ctl = createInput({attrs: {placeholder, spellcheck: 'false', type: isSecret ? 'password' : 'text'}}).control;
            state.authFields[key] = ctl;
            return ctl;
        };
        if (state.authKind === 'bearer') row.append(field('token', 'Bearer Token'));
        if (state.authKind === 'basic') {
            row.append(field('username', '用户名'));
            row.append(field('password', '密码', true));
        }
        if (state.authKind === 'apikey') {
            row.append(field('key', 'Header / 参数名'));
            row.append(field('value', 'API Key', true));
            const position = createComboSelect({
                items: [{value: 'header', label: '放在 Header'}, {value: 'query', label: '放在 Query'}],
                value: state.authPosition || 'header',
            });
            els.authCombos.push(position);
            position.control.addEventListener('change', () => { state.authPosition = position.value; });
            state.authFields.position = position;
            row.append(position.element);
        }
    }

    function resetAuth() {
        state.authKind = 'none';
        renderAuthArea();
    }

    function collectAuth() {
        const f = state.authFields;
        return {
            kind: state.authKind,
            token: f.token?.value.trim() || '',
            username: f.username?.value || '',
            password: f.password?.value || '',
            key: f.key?.value.trim() || '',
            value: f.value?.value || '',
            position: f.position?.value || 'header',
        };
    }

    // ── 设置行 ───────────────────────────────────────────────────────────
    function buildSettings(body: any) {
        const wrap = el('div', 'devtools-http-settings');
        const timeout = createNumber({value: 30000, min: 1000, max: 300000, step: 1000});
        els.timeout = timeout.control;
        wrap.append(wrapLabel('超时(ms)', timeout.element, 'span'));
        const redirect = createSwitch({checked: true});
        els.redirect = redirect.control;
        wrap.append(wrapLabel('跟随重定向', redirect.element));
        const tls = createSwitch({checked: true});
        els.tls = tls.control;
        wrap.append(wrapLabel('TLS 校验', tls.element));
        body.append(wrap);
    }

    // tag 默认 label（开关靠外层 label 实现「点文字切换」）；复合控件传 'span'。
    // createNumber 的 DOM 是 [button(-), input, button(+)]，若被 <label> 包住，浏览器
    // 会隐式关联第一个 labelable 元素（减号按钮），hover 整行时减号就误入 :hover 高亮。
    function wrapLabel(text: any, element: any, tag: any = 'label') {
        const wrap = el(tag);
        wrap.append(element, el('span', '', text));
        return wrap;
    }

    // ── 发送与响应 ───────────────────────────────────────────────────────
    function collectConfig() {
        return {
            method: els.method.value,
            url: els.url.value.trim(),
            headers: collectHeaders(),
            auth: collectAuth(),
            body: collectBody(),
            timeoutMs: Number(els.timeout.value) || 30000,
            followRedirects: els.redirect.checked,
            verifyTls: els.tls.checked,
        };
    }

// ===== 发送与中止 =====
    function setMethod(method: any) {
        const upper = String(method || 'GET').toUpperCase();
        // 自定义方法（RFC 7230 token）：不在预置清单里就补进候选，再回填
        const items = HTTP_METHODS.map((m: any) => ({value: m, label: m}));
        if (!items.some((it: any) => it.value === upper)) items.push({value: upper, label: upper});
        els.method.setItems(items);
        els.method.setValue(upper);
        els.method.element.dataset.m = upper;
    }

    async function sendRequest() {
        clearError(); // 每次发送清掉上次的错误横幅（成功或新错误会重新决定显示）
        // 环境变量替换（v2）：归一化之前统一替换；缺失变量保留字面量并发提示
        let rawConfig: any = collectConfig();
        const env = state.environments.find((e: any) => e.id === state.activeEnvId);
        if (env) {
            const sub = applyEnvironmentToConfig(rawConfig, env.vars);
            rawConfig = sub.config;
            if (sub.missing.length) deps.flash(`未解析的环境变量：${sub.missing.join('、')}（按字面量发送）`);
        }
        const norm = normalizeRequestConfig(rawConfig);
        if (!norm.ok) {
            showError(norm.error);
            deps.flash(norm.error); // 同时落调试日志
            return;
        }
        state.sendingId = norm.config.id;
        setSending(true);
        let rawResp: any = null;
        try {
            rawResp = await deps.backend.SendHttpRequest(JSON.stringify(norm.config));
        } catch (err) {
            const msg = `发送失败：${(err as Error)?.message || err}`;
            showError(msg);
            deps.flash(msg);
            return;
        } finally {
            setSending(false);
            state.sendingId = null;
        }
        const resp = parseJson(rawResp ?? '', null);
        if (!resp) {
            showError('响应信封解析失败（看调试日志）');
            deps.flash('响应信封解析失败（看调试日志）');
            return;
        }
        state.prevResponse = state.response; // 响应对比（v2）：保留上一次
        state.response = resp;
        // 新响应到达：回到美化标签（与旧行为一致——每次发送默认展示格式化正文）
        state.pretty = true;
        state.respTab = 'pretty';
        for (const [k, tab] of Object.entries(els.respTabs || {})) {
            (tab as HTMLElement).classList.toggle('is-active', k === 'pretty');
        }
        applyRespTabVisibility();
        renderResponse(resp);
        if (resp.ok && !resp.err) {
            state.history = appendHistory(state.history, norm.config);
            saveHistory(state.history);
            renderHistoryList();
        }
    }

    function abortRequest() {
        if (!state.sendingId) return;
        // 尽力而为的取消：绑定调用失败不影响页面状态（sendRequest 的 finally 会复位）
        Promise.resolve(deps.backend.AbortHttpRequest(state.sendingId)).catch(() => {}); // 取消失败无需提示（请求可能刚结束）
    }

    function setSending(sending: any) {
        els.send.textContent = sending ? '停止' : '发送';
        els.send.classList.toggle('is-stop', sending);
        els.method.control.disabled = sending;
        els.url.disabled = sending;
    }

// ===== 响应渲染与格式化 =====
    function statusTone(status: any) {
        if (status >= 200 && status < 300) return 'success';
        if (status >= 300 && status < 400) return 'warn';
        return 'danger';
    }

    function renderResponse(resp: any) {
        els.statusRow.textContent = '';
        if (resp.err) {
            els.statusRow.append(createBadge({text: '失败', tone: 'danger'}), el('span', 'devtools-http-meta', resp.err));
        } else {
            els.statusRow.append(
                createBadge({text: String(resp.status), tone: statusTone(resp.status)}),
                el('span', 'devtools-http-meta', resp.statusText || ''),
                el('span', 'devtools-http-meta', resp.proto || ''),
                el('span', 'devtools-http-meta', `${resp.timeMs} ms · ${formatBytes(resp.body?.size || 0)}`),
            );
        }
        renderRespActions();
        renderHeaders(resp);
        renderBodyBox(resp);
    }

    function renderRespActions() {
        els.respActions.textContent = '';
        const copy = el('button', 'devtools-http-mini-btn', '复制响应体');
        (copy as HTMLButtonElement).type = 'button';
        (copy as HTMLButtonElement).disabled = !decodedBodyText(state.response);
        copy.addEventListener('click', () => {
            copyTextToClipboard(decodedBodyText(state.response) || '')
                .catch(() => deps.flash('复制失败')); // 剪贴板 API 可能被拒（非焦点），提示兜底
        });
        const openTab = el('button', 'devtools-http-mini-btn', '在新标签页打开');
        (openTab as HTMLButtonElement).type = 'button';
        (openTab as HTMLButtonElement).disabled = !decodedBodyText(state.response);
        openTab.addEventListener('click', () => {
            const resp = state.response;
            if (!resp) return;
            deps.openVirtualDoc(`响应 · ${els.method.value} ${shortUrl()}`.trim(), decodedBodyText(resp) || '', {viewKind: 'document'});
        });
        const compareBtn = el('button', 'devtools-http-mini-btn', '与上次对比');
        (compareBtn as HTMLInputElement).type = 'button';
        (compareBtn as HTMLInputElement).disabled = !state.prevResponse || !state.response
            || !decodedBodyText(state.prevResponse) || !decodedBodyText(state.response);
        compareBtn.title = '本次与上一次响应的差异（JSON 走语义 diff，其他走行 diff）';
        compareBtn.addEventListener('click', compareWithPrevious);
        els.respActions.append(copy, openTab, compareBtn);
    }

    /** 响应对比（v2）：JSON 走 semanticDiff（路径级变更清单），其余走 unifiedDiff 行差异。 */
    function compareWithPrevious() {
        const prev = decodedBodyText(state.prevResponse);
        const cur = decodedBodyText(state.response);
        if (prev == null || cur == null) return;
        const prevJson = parseJson(prev, undefined);
        const curJson = parseJson(cur, undefined);
        let text;
        let name;
        if (prevJson !== undefined && curJson !== undefined) {
            const entries = semanticDiff(prevJson, curJson);
            text = entries.length
                ? entries.map((entry: any) => `[${entry.kind}] ${entry.path} : ${semanticEntryText(entry)}`).join('\n')
                : '（语义上完全一致）';
            name = `响应对比 · ${shortUrl()}（语义）`;
        } else {
            text = unifiedDiff(prev, cur) || '（无差异）';
            name = `响应对比 · ${shortUrl()}（行差异）`;
        }
        deps.openVirtualDoc(name, text, {viewKind: 'document', readOnly: true});
    }

    function shortUrl() {
        try {
            return new URL(els.url.value.trim()).pathname || '/';
        } catch {
            return els.url.value.trim();
        }
    }

    /** 响应体解码成文本（base64 按 UTF-8 试解；文件 / 图片返回 null）。 */
    function decodedBodyText(resp: any) {
        if (!resp || resp.err) return null;
        const body = resp.body || {};
        if (body.kind === 'text') return body.text ?? '';
        if (body.kind === 'base64') {
            if (responseMediaType(resp).startsWith('image/')) return null;
            return base64DecodeUtf8(body.base64 ?? '');
        }
        return null;
    }

    function renderHeaders(resp: any) {
        els.respHeaders.textContent = '';
        for (const h of resp.headers || []) {
            const row = el('div', 'devtools-http-header-row');
            row.append(el('span', 'h-name', h.name), el('span', 'h-value', h.value));
            row.title = `${h.name}: ${h.value}`;
            els.respHeaders.append(row);
        }
    }

    function renderBodyBox(resp: any) {
        els.respBody.textContent = '';
        if (!resp) {
            els.respBody.append(renderEmptyState({icon: 'tray', title: '尚未发送', hint: '构建请求后点「发送」，响应会显示在这里'}));
            return;
        }
        if (resp.err) return;
        if (!resp.body?.size) {
            els.respBody.textContent = '（空响应体）'; // 204 / HEAD 等合法空体，不是「尚未发送」
            return;
        }
        const body = resp.body || {};
        if (body.kind === 'file') {
            const tip = el('div', 'devtools-http-file-tip');
            tip.append(el('span', '', `响应体 ${formatBytes(body.size)} 超过内嵌预览上限，已落盘：`));
            const openBtn = el('button', 'devtools-http-mini-btn', '打开为文件标签页');
            (openBtn as HTMLInputElement).type = 'button';
            openBtn.addEventListener('click', () => deps.openPath(body.filePath));
            tip.append(openBtn);
            tip.append(el('span', 'devtools-http-hint', body.filePath || ''));
            els.respBody.append(tip);
            return;
        }
        if (body.kind === 'base64' && responseMediaType(resp).startsWith('image/')) {
            const img = el('img');
            (img as HTMLInputElement).src = `data:${responseMediaType(resp)};base64,${body.base64}`;
            els.respBody.append(img);
            return;
        }
        const text = decodedBodyText(resp) ?? '';
        if (state.pretty) {
            const code = el('code');
            code.innerHTML = highlightText(prettyText(text, responseMediaType(resp)), prettyLanguage(text, responseMediaType(resp)));
            els.respBody.append(code);
        } else {
            els.respBody.textContent = text;
        }
    }

    function prettyText(text: any, mediaType: any) {
        if (mediaType.includes('json') || /^[\s]*[[{]/.test(text)) {
            const parsed = parseJson(text, undefined);
            if (parsed !== undefined) return JSON.stringify(parsed, null, 2);
        }
        return text;
    }

    function prettyLanguage(text: any, mediaType: any) {
        if (mediaType.includes('json') || /^[\s]*[[{]/.test(text)) return 'json';
        if (mediaType.includes('xml') || mediaType.includes('html') || /^\s*</.test(text)) return 'xml';
        return 'plaintext';
    }

    function highlightText(text: any, language: any) {
        try {
            return hljs.highlight(text, {language, ignoreIllegals: true}).value;
        } catch {
            // hljs 不认识的语言 / 非法输入：纯文本兜底（textContent 语义由调用方保证）
            return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        }
    }

    // ── 响应区静态骨架 ───────────────────────────────────────────────────
    function buildResponse(host: any) {
        const pane = el('section', 'devtools-http-pane devtools-http-response');
        els.statusRow = el('div', 'devtools-http-status-row');
        pane.append(els.statusRow);
        const tabsRow = el('div', 'devtools-http-status-row');
        const tabs = el('div', 'devtools-http-tabs');
        els.respTabs = {};
        for (const [key, label] of [['pretty', '美化'], ['raw', '原文'], ['headers', 'Headers']]) {
            const tab = el('button', 'devtools-http-tab'
                + (state.respTab === key ? ' is-active' : ''), label);
            (tab as HTMLButtonElement).type = 'button';
            tab.addEventListener('click', () => switchRespTab(key));
            els.respTabs[key] = tab;
            tabs.append(tab);
        }
        tabsRow.append(tabs);
        els.respActions = el('div', 'devtools-http-resp-actions');
        tabsRow.append(els.respActions);
        pane.append(tabsRow);
        els.respBody = el('div', 'devtools-http-body-box');
        els.respHeaders = el('div', 'devtools-http-headers-list');
        pane.append(els.respBody, els.respHeaders);
        host.append(pane);
        applyRespTabVisibility();
        renderBodyBox(null);
    }

    /** 切换响应区标签：pretty/raw 走正文框（pretty 控制格式化），headers 走响应头列表。 */
    function switchRespTab(key: any) {
        state.respTab = key;
        if (key === 'pretty' || key === 'raw') state.pretty = (key === 'pretty');
        for (const [k, tab] of Object.entries(els.respTabs)) {
            (tab as HTMLElement).classList.toggle('is-active', k === key);
        }
        applyRespTabVisibility();
        if (key === 'pretty' || key === 'raw') renderBodyBox(state.response);
    }

    function applyRespTabVisibility() {
        if (!els.respBody) return;
        const showHeaders = state.respTab === 'headers';
        els.respBody.hidden = showHeaders;
        els.respHeaders.hidden = !showHeaders;
    }

// ===== 对话框（保存集合 / cURL 导入 / 环境变量） =====
    // ── 对话框骨架（v2）：遮罩 + 卡片进 overlay-stack（modal 档），所有关闭路径收口 closeDialog ──
    // 关键（用户实测踩坑）：overlayStack 的 dispose() 只出栈 + 清 z-index，**不删 DOM、不调 onClose**——
    // 关闭路径只调 dispose 会留下「已出栈但还悬浮的遮罩」（取消按钮点不动就是这个，Esc 反而能关）。
    // 正确姿势：先 mask.remove() 自拆 DOM，再 handle.dispose() 出栈；Esc 路径 safeClose → onClose →
    // closeDialog，closed 标志保证幂等。
    function openPageDialog({id, title, body, onOk, okLabel = '确定'}: any) {
        const mask = el('div', 'devtools-dialog-mask');
        const card = el('div', 'devtools-dialog');
        const head = el('div', 'devtools-dialog-head');
        head.append(el('span', 'devtools-dialog-title', title));
        const bodyWrap = el('div', 'devtools-dialog-body');
        bodyWrap.append(body);
        const foot = el('div', 'devtools-dialog-foot');
        const cancelBtn = el('button', 'devtools-http-mini-btn', '取消');
        (cancelBtn as HTMLInputElement).type = 'button';
        const okBtn = el('button', 'devtools-http-mini-btn devtools-dialog-ok', okLabel);
        (okBtn as HTMLInputElement).type = 'button';
        foot.append(cancelBtn, okBtn);
        card.append(head, bodyWrap, foot);
        mask.append(card);
        document.body.append(mask);
        let closed = false;
        let handle: any = null;
        const closeDialog = () => {
            if (closed) return;
            closed = true;
            mask.remove();
            if (state.dialogClose === closeDialog) state.dialogClose = null;
            if (handle) handle.dispose();
        };
        handle = overlayStack.open({
            id, kind: 'modal', el: mask,
            onClose: () => {
                closeDialog();
                return true;
            },
        });
        // 记录关闭函数：关标签页时 unmount 走同一收口（mask 挂在 body 上，栈的 DOM 探活认不出孤儿）
        state.dialogClose = closeDialog;
        cancelBtn.addEventListener('click', closeDialog);
        okBtn.addEventListener('click', () => {
            // onOk 可能返回 Promise（异步保存）：等结果再关窗——直接拿返回值判真值会
            // 「先关弹窗再谈成败」，Promise 恒 !== false，用户填的内容随 DOM 销毁丢失（审查 P1）
            const result = onOk();
            if (result && typeof result.then === 'function') {
                (okBtn as HTMLInputElement).disabled = true;
                result.then((ok: any) => {
                    if (ok !== false) closeDialog();
                }).catch((err: any) => {
                    deps.flash(`操作失败：${err instanceof Error ? err.message : String(err)}`);
                }).finally(() => {
                    (okBtn as HTMLInputElement).disabled = false;
                });
            } else if (result !== false) {
                closeDialog();
            }
        });
    }

    function dialogField(labelText: any, control: any) {
        const row = el('div', 'devtools-http-auth-row');
        row.append(el('span', 'devtools-dialog-label', labelText), control);
        return row;
    }

    /** 存为收藏（v2 ①）：保存的是**未做环境替换**的原始配置——收藏保持环境无关，发送时才替换。
     * URL 带 {{var}} 占位（如 {{baseUrl}}/path）是环境变量的主用例，归一化时跳过协议前缀校验。 */
    function openSaveCollectionDialog() {
        const norm = normalizeRequestConfig(collectConfig(), {allowTemplateUrl: true});
        if (!norm.ok) {
            deps.flash(norm.error);
            return;
        }
        const body = el('div', 'devtools-dialog-form');
        const name = createInput({attrs: {placeholder: '收藏名称', spellcheck: 'false'}});
        const group = createInput({attrs: {placeholder: '分组（可选，如「认证」）', spellcheck: 'false'}});
        body.append(dialogField('名称', name.control), dialogField('分组', group.control));
        openPageDialog({
            id: 'http-save-collection', title: '存为收藏', body,
            okLabel: '保存',
            onOk: () => {
                const trimmedName = name.control.value.trim();
                if (!trimmedName) {
                    deps.flash('收藏名称不能为空');
                    return false;
                }
                // 异常路径由 openPageDialog 的 .catch 统一 flash（不再吞掉）
                return Promise.resolve(saveStoreItem(deps.backend, 'collection', {
                    ...norm.config,
                    name: trimmedName,
                    group: group.control.value.trim(),
                    ts: Date.now(),
                })).then((result: any) => {
                    if (!result.ok) {
                        deps.flash(result.error);
                        return false;
                    }
                    deps.flash('已保存进收藏集');
                    refreshCollections();
                    return true;
                });
            },
        });
        setTimeout(() => name.control.focus(), 50);
    }

    /** cURL 导入（v2 ③）：解析 → 填入表单（不直接发送）。 */
    function openCurlDialog() {
        const body = el('div', 'devtools-dialog-form');
        const text = createTextarea({attrs: {placeholder: '粘贴 cURL 命令…', spellcheck: 'false'}, rows: 8});
        body.append(el('div', 'devtools-toolbox-hint', '支持 -X/-H/-d/-F/-u/-b/-A/-k/-L/-G/--json 等；未映射的输出类开关会被忽略'), text.element);
        openPageDialog({
            id: 'http-curl-import', title: '导入 cURL', body,
            okLabel: '解析并填入',
            onOk: () => {
                const result = parseCurl(text.control.value);
                if (!result.ok) {
                    deps.flash(result.error);
                    return false;
                }
                applyParsedConfig(result.config);
                deps.flash('cURL 已导入表单');
                return true;
            },
        });
        setTimeout(() => text.control.focus(), 50);
    }

    /** 把解析出的配置填进表单（cURL 导入与收藏载入共用形态）。 */
    function applyParsedConfig(cfg: any) {
        setMethod(cfg.method);
        els.url.value = cfg.url || '';
        onUrlInput();
        rebuildHeaderRows(cfg.headers || []);
        const body = cfg.body || {kind: 'none'};
        state.bodyKind = body.kind || 'none';
        state.binaryPath = body.filePath || '';
        renderBodyArea();
        if (state.bodyKind === 'raw') els.bodyText.value = body.text || '';
        if (body.parts) rebuildBodyRows(body.parts);
        resetAuth();
        if (cfg.verifyTls != null) els.tls.checked = !!cfg.verifyTls;
        if (cfg.followRedirects != null) els.redirect.checked = !!cfg.followRedirects;
        renderHistoryList();
    }

    /** 环境管理（v2 ②）：每个环境一块（名称 + 变量行）；「完成」批量保存，删除即时生效。 */
    function openEnvDialog() {
        const wrap = el('div', 'devtools-env-list');
        
        const blocks: any[] = [];
        const listWrap = el('div', 'devtools-env-blocks');
        wrap.append(listWrap);
        const addBtn = el('button', 'devtools-http-kv-add', '添加环境');
        (addBtn as HTMLButtonElement).type = 'button';
        wrap.append(addBtn);

        function addBlock(env: any) {
            const block: { id: string; nameCtl: HTMLInputElement | null; rows: any[]; root: HTMLElement } = {
                id: env?.id || '', nameCtl: null, rows: [], root: el('div', 'devtools-env-block'),
            };
            const head = el('div', 'devtools-http-auth-row');
            block.nameCtl = createInput({attrs: {placeholder: '环境名称', spellcheck: 'false'}}).control;
            block.nameCtl.value = env?.name || '';
            const delEnv = el('button', 'devtools-http-mini-btn', '删除环境');
            (delEnv as HTMLButtonElement).type = 'button';
            delEnv.addEventListener('click', async () => {
                if (block.id && !(await deleteStoreItem(deps.backend, block.id))) {
                    deps.flash('删除环境失败');
                    return;
                }
                block.root.remove();
                blocks.splice(blocks.indexOf(block), 1);
                refreshCollections();
            });
            head.append(block.nameCtl!, delEnv);
            const rowsWrap = el('div', 'devtools-http-section-body');
            function addVarRow(init: any) {
                const row = {root: el('div', 'devtools-http-kv-row'), ...init};
                row.key = createInput({attrs: {placeholder: '变量名（如 baseUrl）', spellcheck: 'false'}}).control;
                row.key.classList.add('kv-name');
                row.value = createInput({attrs: {placeholder: '值', spellcheck: 'false'}}).control;
                row.value.classList.add('kv-value');
                const del = el('button', 'devtools-http-kv-del');
                (del as HTMLButtonElement).type = 'button';
                del.innerHTML = iconSvg('close', 12);
                del.addEventListener('click', () => {
                    row.root.remove();
                    block.rows = block.rows.filter((r: any) => r !== row);
                });
                row.root.append(row.key, row.value, del);
                rowsWrap.append(row.root);
                block.rows.push(row);
            }
            (env?.vars || []).forEach((v: any) => addVarRow({key: v.key, value: v.value}));
            addBtn.style.display = '';
            block.root.append(head, rowsWrap, (() => {
                const addVar = el('button', 'devtools-http-kv-add', '添加变量');
                (addVar as HTMLButtonElement).type = 'button';
                addVar.addEventListener('click', () => addVarRow({key: '', value: ''}));
                return addVar;
            })());
            listWrap.append(block.root);
            blocks.push(block);
        }
        state.environments.forEach((env: any) => addBlock(env));
        addBtn.addEventListener('click', () => addBlock(null));

        openPageDialog({
            id: 'http-env-editor', title: '环境变量', body: wrap,
            okLabel: '完成',
            onOk: async () => {
                for (const block of blocks) {
                    const name = block.nameCtl.value.trim();
                    if (!name) {
                        deps.flash('环境名称不能为空');
                        return false;
                    }
                    const vars = block.rows
                        .map((r: any) => ({key: r.key.value.trim(), value: r.value.value}))
                        .filter((v: any) => v.key);
                    const result = await saveStoreItem(deps.backend, 'environment', {id: block.id, name, vars});
                    if (!result.ok) {
                        deps.flash(result.error);
                        return false;
                    }
                }
                refreshCollections();
                return true;
            },
        });
    }

    return {mount};
}
