// 设置搜索：左栏顶部搜索框，跨面板检索设置项并跳转。
// 从 settings-ui.js 拆出；设置项跳转经 selectSettingsPane，应用页面跳转经 openAppPageTab。

import {afterSettingsOwnerOpen} from '../../settings/runtime/settings-owner-destination.ts';
import {isComposingKey} from '../../core/keymap.ts';

// 搜索索引条目（pane 定位 + 标题文案 + 可选的行内元素 / 应用页面跳转）。
// text 只放标题（设置项标题 / 分组标题 / 子标题），描述不进索引（见 buildSettingsSearchIndex）；
// group 是条目所属分组/子标题名，参与检索并在结果行内显示为「分组 · 标题」。
type SettingsSearchEntry = {
    pane: string;
    text: string;
    el: Element | null;
    group?: string;
    appPage?: string;
    nav?: string;
};
// createSettingsSearch 依赖（settings-ui 以 Object.create 委托原 deps，再补 4 键）。
// elsSettings 完整形状见 settings-ui.js 的 SettingsUiEls，此处只约束本工厂读到的两个键
// （结构化兼容：传完整表可过）。settings 真实对象混存各域键，故为宽 Record。
type SettingsSearchDeps = {
    elsSettings: { settingsSearch: HTMLInputElement; settingsSearchResults: HTMLElement; };
    selectSettingsPane: (pane: string) => void;
    closeSettings?: () => void;
    openAppPageTab?: (pageId: string) => unknown;
    settings?: Record<string, unknown>;
    allFormatDefs: () => Array<{ id: string; name: string; }>;
    LANG_DEFS: ReadonlyArray<{ id: string; name: string; tools?: Array<{ name: string; }>; }>;
    APP_PAGES: ReadonlyArray<{id: string, label?: string, desc?: string, group?: string, visibleWhen?: string}>;
};

/** @param {SettingsSearchDeps} deps */
export function createSettingsSearch(deps: SettingsSearchDeps) {

// ---- 设置搜索：左栏顶部搜索框，跨面板检索设置项并跳转 ----

function buildSettingsSearchIndex() {
    
    const entries: SettingsSearchEntry[] = [];
    
    const navLabels: Record<string, string> = {};
    const navParents: Record<string, string> = {};
    const navSections: Record<string, string> = {};
    let currentSection = '';
    // 侧栏是 section 标题 + 按钮交替的平铺结构，顺序走过即可给每个 pane 记所属 section，
    // 让搜索结果显示「环境变量 · 集成与自动化」而不是两个都叫「环境变量」的裸 pane 名。
    const navRoot = document.querySelector('.settings-nav');
    if (navRoot) {
        ( (navRoot.querySelectorAll('.snav-section, .snav-item[data-pane]')) as (NodeListOf<HTMLElement>)).forEach((el) => {
            if (el.classList.contains('snav-section')) {
                currentSection = (el.textContent || '').trim();
                return;
            }
            if (el.dataset.anchor) return;
            const paneId = el.dataset.pane as string;
            navLabels[paneId] = (el.textContent || '').trim();
            navSections[paneId] = currentSection;
            if (el.classList.contains('snav-child')) {
                const parentBtn = el.closest('.snav-group')?.querySelector('.snav-parent');
                const parentText = (parentBtn?.textContent || '').replace(/\s+/g, ' ').trim();
                if (parentText) navParents[paneId] = parentText;
            }
        });
    }
    // 只收标题不收描述：设置项标题 / 分组标题 / 子标题可搜可显示；描述（.set-desc、ⓘ 气泡
    // data-tip、控件区文本）不进索引，否则搜一个词会炸出整段说明的噪声（收口）。
    // 标题只认 .set-title / .popover-label：纯说明脚注行与纯按钮行没有标题就不入索引，
    // 不再退回整行 textContent（否则会把「恢复默认」「新建命令…本工作区预跑一次」当成设置名搜出来）。
    const rowTitle = (row: Element): string => {
        const t = row.querySelector('.set-title, .popover-label');
        if (!t) return '';
        // 标题右侧的徽标（如「实验性」）是元信息，不并进搜索词（不然显示成「随对话更新标题实验性」）。
        let holder: Element | null = t;
        if (t.querySelector('.mi-badge, .ap-badge')) {
            holder = t.cloneNode(true) as Element;
            holder.querySelectorAll('.mi-badge, .ap-badge').forEach((n) => n.remove());
        }
        const s = (holder.textContent || '').replace(/\s+/g, ' ').trim();
        return s.length > 64 ? s.slice(0, 64) + '…' : s;
    };
    for (const paneEl of ( (document.querySelectorAll('.settings-pane')) as (NodeListOf<HTMLElement>))) {
        // .settings-pane 均带 data-pane（nav 跳转目标），按 string 取值
        const pane =  (paneEl.dataset.pane) as (string);
        // 动态面板（数据格式 / 编程语言子页）打开前没有内容，跳过，用下面的静态条目兜底
        if (paneEl.classList.contains('hidden') && (pane.startsWith('fmt-') || pane.startsWith('lang-'))) continue;
        // 分组/子标题：顺序走过 paneEl 的标题类元素，给后续条目记所属分组（搜分组名时组内条目一并命中）
        let group = '';
        const els = ( (paneEl.querySelectorAll('.set-group-title, .settings-section-title, .fmt-pane-title, .set-row, .set-row-top, .popover-row')) as (NodeListOf<HTMLElement>));
        for (const row of els) {
            if (row.classList.contains('hidden') || row.hasAttribute('hidden')) continue;
            if (row.classList.contains('set-group-title') || row.classList.contains('settings-section-title') || row.classList.contains('fmt-pane-title')) {
                const title = (row.textContent || '').replace(/\s+/g, ' ').trim();
                if (!title) continue;
                group = title;
                entries.push({pane, text: title, el: row});
                continue;
            }
            const text = rowTitle(row);
            if (text) entries.push({pane, text, el: row, group: group || undefined});
        }
    }
    for (const f of deps.allFormatDefs()) {
        entries.push({pane: 'fmt-' + f.id, text: f.name + ' 文件', el: null});
        // 子标题（编码 / 缩进 / 保存换行 / 默认视图）单独成条：搜「缩进」直达对应格式页
        for (const sub of ['编码', '缩进', '保存换行', '默认视图']) {
            entries.push({pane: 'fmt-' + f.id, text: sub, el: null, group: f.name + ' 文件'});
        }
    }
    for (const l of deps.LANG_DEFS) {
        entries.push({pane: 'lang-' + l.id, text: l.name, el: null});
        for (const t of l.tools || []) {
            entries.push({pane: 'lang-' + l.id, text: t.name, el: null, group: l.name});
        }
    }
    // 应用页面不在任何 .settings-pane 里，单独纳入索引；点击走 openAppPageTab 而非切 pane。
    // visibleWhen 的条件页（认知索引）按当前设置过滤，与四个入口口径一致。
    for (const page of deps.APP_PAGES || []) {
        if (page.visibleWhen && !(deps.settings && deps.settings[page.visibleWhen] === true)) continue;
        entries.push({
            pane: 'app-pages',
            text: page.label || '',
            el: null,
            appPage: page.id,
            nav: '应用页面 · ' + (page.group || ''),
        });
    }
    return {entries, navLabels, navSections, navParents};
}

/** @param {string | null} [query] */
function renderSettingsSearch(query?: string | null) {
    const box = deps.elsSettings.settingsSearchResults;
    if (!box) return;
    const q = String(query || '').trim().toLowerCase();
    if (!q) {
        box.classList.add('hidden');
        box.textContent = '';
        return;
    }
    const {entries, navLabels, navSections, navParents} = buildSettingsSearchIndex();
    
    const hits: SettingsSearchEntry[] = [];
    for (const e of entries) {
        // 命中面：导航名（含子页所属父组名）+ 分组/子标题 + 条目标题（描述不参与，见 buildSettingsSearchIndex）
        const hay = (navLabels[e.pane] || '') + ' ' + (navParents[e.pane] || '') + ' ' + (e.group || '') + ' ' + e.text;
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
            // 带 section 路径消歧：导航标签显示「<pane 名> · <所属 section>」（如「上下文注入 · AI」）。
            nav.textContent = hit.nav || (navParents[hit.pane]
                ? navParents[hit.pane] + ' · ' + (navLabels[hit.pane] || hit.pane)
                : (navLabels[hit.pane] || hit.pane) + (navSections[hit.pane] ? ' · ' + navSections[hit.pane] : ''));
            const text = document.createElement('span');
            text.className = 'settings-search-text';
            // 只显示标题路径（分组 · 标题），描述不回显——结果区保持一行一条、不被长文撑爆
            text.textContent = hit.group ? hit.group + ' · ' + hit.text : hit.text;
            row.append(nav, text);
            row.addEventListener('click', () => {
                box.classList.add('hidden');
                if (hit.appPage) {
                    // 应用页面：开内容区标签页并收掉设置弹层（与目录页一致）
                    if (deps.openAppPageTab) afterSettingsOwnerOpen(deps.openAppPageTab(hit.appPage), () => deps.closeSettings?.());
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
        if (isComposingKey(e)) return;
        if (e.key === 'Escape') {
            e.stopPropagation();
            e.preventDefault();
            resetSettingsSearch();
            deps.elsSettings.settingsSearch.blur();
        } else if (e.key === 'Enter') {
            e.preventDefault();
            const first =  (deps.elsSettings.settingsSearchResults.querySelector('.settings-search-item')) as (HTMLElement | null);
            if (first) first.click();
        }
    });
}



return {buildSettingsSearchIndex, renderSettingsSearch, resetSettingsSearch};
}
