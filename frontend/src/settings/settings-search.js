// @ts-check
// 设置搜索：左栏顶部搜索框，跨面板检索设置项并跳转。
// 从 settings-ui.js 拆出；设置项跳转经 selectSettingsPane，应用页面跳转经 openAppPageTab。

/**
 * 搜索索引条目（pane 定位 + 命中文案 + 可选的行内元素 / 应用页面跳转）。
 * @typedef {Object} SettingsSearchEntry
 * @property {string} pane
 * @property {string} text
 * @property {Element | null} el
 * @property {string} [appPage]
 * @property {string} [nav]
 */
/**
 * createSettingsSearch 依赖（settings-ui 以 Object.create 委托原 deps，再补 4 键）。
 * elsSettings 完整形状见 settings-ui.js 的 SettingsUiEls，此处只约束本工厂读到的两个键
 * （结构化兼容：传完整表可过）。settings 真实对象混存各域键，故为宽 Record。
 * @typedef {Object} SettingsSearchDeps
 * @property {{settingsSearch: HTMLInputElement, settingsSearchResults: HTMLElement}} elsSettings 搜索框与结果容器
 * @property {(pane: string) => void} selectSettingsPane 切设置 pane（搜索命中跳转）
 * @property {() => void} [closeSettings] 收掉设置弹层（应用页面命中时）
 * @property {(pageId: string) => void} [openAppPageTab] 打开应用页面标签页
 * @property {Record<string, unknown>} [settings] 应用设置（visibleWhen 条件页过滤）
 * @property {() => Array<{id: string, name: string}>} allFormatDefs 数据格式定义表
 * @property {ReadonlyArray<{id: string, name: string, tools?: Array<{name: string}>}>} LANG_DEFS 编程语言定义表
 * @property {ReadonlyArray<import('../core/app-pages.js').AppPage>} APP_PAGES 应用页面清单
 */

/** @param {SettingsSearchDeps} deps */
export function createSettingsSearch(deps) {

// ---- 设置搜索：左栏顶部搜索框，跨面板检索设置项并跳转 ----

function buildSettingsSearchIndex() {
    /** @type {SettingsSearchEntry[]} */
    const entries = [];
    /** @type {Record<string, string>} */
    const navLabels = {};
    /** @type {Record<string, string>} */
    const navSections = {};
    let currentSection = '';
    // 侧栏是 section 标题 + 按钮交替的平铺结构，顺序走过即可给每个 pane 记所属 section，
    // 让搜索结果显示「环境变量 · 集成与自动化」而不是两个都叫「环境变量」的裸 pane 名。
    const navRoot = document.querySelector('.settings-nav');
    if (navRoot) {
        (/** @type {NodeListOf<HTMLElement>} */ (navRoot.querySelectorAll('.snav-section, .snav-item[data-pane]'))).forEach((el) => {
            if (el.classList.contains('snav-section')) {
                currentSection = (el.textContent || '').trim();
                return;
            }
            if (el.dataset.anchor) return;
            // 选择器 .snav-item[data-pane] 保证 data-pane 存在
            navLabels[/** @type {string} */ (el.dataset.pane)] = (el.textContent || '').trim();
            navSections[/** @type {string} */ (el.dataset.pane)] = currentSection;
        });
    }
    for (const paneEl of (/** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.settings-pane')))) {
        // .settings-pane 均带 data-pane（nav 跳转目标），按 string 取值
        const pane = /** @type {string} */ (paneEl.dataset.pane);
        // 动态面板（数据格式 / 编程语言子页）打开前没有内容，跳过，用下面的静态条目兜底
        if (paneEl.classList.contains('hidden') && (pane.startsWith('fmt-') || pane.startsWith('lang-'))) continue;
        for (const row of paneEl.querySelectorAll('.set-row, .popover-row, .fmt-pane-title, .fmt-pane-sub, .settings-section-title')) {
            let text = (row.textContent || '').replace(/\s+/g, ' ').trim();
            // ⓘ 气泡里的长说明也参与检索（data-tip 不在 textContent 里）
            const tip = row.querySelector ? /** @type {HTMLElement | null} */ (row.querySelector('.info-tip[data-tip]')) : null;
            if (tip) text = (text + ' ' + tip.dataset.tip).replace(/\s+/g, ' ').trim();
            if (text) entries.push({pane, text, el: row});
        }
    }
    for (const f of deps.allFormatDefs()) {
        entries.push({pane: 'fmt-' + f.id, text: f.name + '：编码 / 缩进 / 保存换行 / 默认视图', el: null});
    }
    for (const l of deps.LANG_DEFS) {
        entries.push({pane: 'lang-' + l.id, text: l.name + '：环境检测（路径 / 版本）', el: null});
        for (const t of l.tools || []) {
            entries.push({pane: 'lang-' + l.id, text: l.name + ' · ' + t.name, el: null});
        }
    }
    // 应用页面不在任何 .settings-pane 里，单独纳入索引；点击走 openAppPageTab 而非切 pane。
    // visibleWhen 的条件页（认知索引）按当前设置过滤，与四个入口口径一致。
    for (const page of deps.APP_PAGES || []) {
        if (page.visibleWhen && !(deps.settings && deps.settings[page.visibleWhen] === true)) continue;
        entries.push({
            pane: 'app-pages',
            text: page.label + '：' + page.desc,
            el: null,
            appPage: page.id,
            nav: '应用页面 · ' + (page.group || ''),
        });
    }
    return {entries, navLabels, navSections};
}

/** @param {string | null} [query] */
function renderSettingsSearch(query) {
    const box = deps.elsSettings.settingsSearchResults;
    if (!box) return;
    const q = String(query || '').trim().toLowerCase();
    if (!q) {
        box.classList.add('hidden');
        box.textContent = '';
        return;
    }
    const {entries, navLabels, navSections} = buildSettingsSearchIndex();
    /** @type {SettingsSearchEntry[]} */
    const hits = [];
    for (const e of entries) {
        const hay = (navLabels[e.pane] || '') + ' ' + e.text;
        if (hay.toLowerCase().includes(q)) hits.push(e);
        if (hits.length >= 12) break;
    }
    box.textContent = '';
    if (!hits.length) {
        const empty = document.createElement('div');
        empty.className = 'settings-search-empty';
        empty.textContent = '没有匹配的设置';
        box.appendChild(empty);
    } else {
        for (const hit of hits) {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'settings-search-item';
            const nav = document.createElement('span');
            nav.className = 'settings-search-nav';
            // 带 section 路径消歧：导航标签显示「<pane 名> · <所属 section>」（如「上下文注入 · AI」），
            // 同名组（如两处「环境变量」）则靠条目 text 里的组名区分。
            nav.textContent = hit.nav || ((navLabels[hit.pane] || hit.pane) + (navSections[hit.pane] ? ' · ' + navSections[hit.pane] : ''));
            const text = document.createElement('span');
            text.className = 'settings-search-text';
            text.textContent = hit.text.length > 64 ? hit.text.slice(0, 64) + '…' : hit.text;
            row.append(nav, text);
            row.addEventListener('click', () => {
                box.classList.add('hidden');
                if (hit.appPage) {
                    // 应用页面：开内容区标签页并收掉设置弹层（与目录页一致）
                    if (typeof deps.openAppPageTab === 'function') deps.openAppPageTab(hit.appPage);
                    if (typeof deps.closeSettings === 'function') deps.closeSettings();
                    return;
                }
                deps.selectSettingsPane(hit.pane);
                if (hit.el && hit.el.isConnected) {
                    // 闭包内窄化失效，先落地到 const 再用
                    const hitEl = hit.el;
                    hitEl.scrollIntoView({block: 'center'});
                    hitEl.classList.add('settings-hit');
                    setTimeout(() => hitEl.classList.remove('settings-hit'), 1600);
                }
            });
            box.appendChild(row);
        }
    }
    box.classList.remove('hidden');
}

function resetSettingsSearch() {
    if (deps.elsSettings.settingsSearch) deps.elsSettings.settingsSearch.value = '';
    if (deps.elsSettings.settingsSearchResults) {
        deps.elsSettings.settingsSearchResults.classList.add('hidden');
        deps.elsSettings.settingsSearchResults.textContent = '';
    }
}

if (deps.elsSettings.settingsSearch) {
    deps.elsSettings.settingsSearch.addEventListener('input', () => renderSettingsSearch(deps.elsSettings.settingsSearch.value));
    deps.elsSettings.settingsSearch.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            e.stopPropagation();
            e.preventDefault();
            resetSettingsSearch();
            deps.elsSettings.settingsSearch.blur();
        } else if (e.key === 'Enter') {
            const first = /** @type {HTMLElement | null} */ (deps.elsSettings.settingsSearchResults.querySelector('.settings-search-item'));
            if (first) first.click();
        }
    });
}



return {buildSettingsSearchIndex, renderSettingsSearch, resetSettingsSearch};
}
