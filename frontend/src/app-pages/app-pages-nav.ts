// @ts-check
// app-pages-nav.js：侧栏「应用页面」面板的渲染 + 关键词搜索。
//
// 从 main.js 拆出（组合根内容行只减不增，基线仅余个位数 headroom）。清单单一来源仍是
// core/app-pages.js；本模块只管「怎么画 + 怎么筛」，不新增页面、不改注册表。
// 搜索框是 index.html 里的静态 .sb-filter-input（与文件树 / AI 会话过滤同款），
// 经 render() 惰性绑定，避免依赖构造顺序。

import {appPageGroups} from '../core/app-pages.ts';
import {el} from '../core/dom.ts';
import {renderEmptyState} from '../core/empty-state.ts';
import {iconSvg} from '../core/icons.ts';

type NavItem = { id?: string; label?: string; icon?: string; desc?: string; group?: string; hint?: string; run?: () => void; };

/**
 * 归一化搜索词：去掉**全部**空白 + 转小写。中文不受影响，英文大小写不敏感；
 * 去内部空白让 `ai工具` / `ai  工具` 都能命中分组名 `AI 工具`（中文常见输入习惯）。
 * 幂等——可重复作用在查询词与字段上。
 * @param {string} q
 * @returns {string}
 */
export function normQuery(q: string): string {
    return String(q == null ? '' : q).replace(/\s+/g, '').toLowerCase();
}

/**
 * 一条入口（页面或一次性动作）是否命中关键词：label / desc / group / hint / id 任一包含即算。
 * @param {{label?: string, desc?: string, group?: string, hint?: string, id?: string}} item
 * @param {string} nq 搜索词（原始或已归一化均可，内部再归一一次，幂等）
 * @returns {boolean}
 */
export function matchesQuery(item: { label?: string; desc?: string; group?: string; hint?: string; id?: string; }, nq: string): boolean {
    const q = normQuery(nq);
    if (!q) return true;
    return [item.label, item.desc, item.group, item.hint, item.id]
        .some((field) => normQuery(String(field == null ? '' : field)).includes(q));
}

/**
 * 按关键词过滤分组：空词原样返回；命中项保留原分组顺序，空组丢弃。
 * @param {{group: string, pages: NavItem[]}[]} groups
 * @param {string} query 原始搜索词（内部归一化）
 * @returns {{group: string, pages: NavItem[]}[]}
 */
export function filterGroups(groups: { group: string; pages: NavItem[]; }[], query: string): { group: string; pages: NavItem[]; }[] {
    const nq = normQuery(query);
    if (!nq) return groups;
    const out = [];
    for (const group of groups) {
        const pages = (group.pages || []).filter((page) => matchesQuery(page, nq));
        if (pages.length) out.push({group: group.group, pages});
    }
    return out;
}

/**
 * 建应用工厂：返回 render()，由宿主在切进面板 / 注册表变动时调用。
 * @param {object} deps
 * @param {() => object} deps.settings 当前设置（函数形状，惰性求值避开 TDZ）
 * @param {() => Array<{id: string, label: string, icon: string, hint?: string, desc?: string, run: () => void}>} deps.actions
 *   一次性动作行（不属 APP_PAGES），run 闭包由宿主注入
 * @param {(id: string) => void} deps.openPage 打开应用页面标签页
 */
export function createAppPagesNav(deps: { settings: () => object; actions: () => Array<{ id: string; label: string; icon: string; hint?: string; desc?: string; run: () => void; }>; openPage: (id: string) => void }) {
    const host = () => document.getElementById('app-pages-nav');
    const filter = () => document.getElementById('app-pages-filter');
    let bound = false;

    /** 建一行入口（页面或动作）：图标 + 文字，点行触发 onClick。
     * @param {NavItem} item
     * @param {(e: Event) => void} onClick
     */
    function makeItem(item: NavItem, onClick: (e: Event) => void) {
        const btn =  (el('button', 'app-pages-nav-item')) as (HTMLButtonElement);
        btn.type = 'button';
        btn.dataset.pageId = item.id || '';
        btn.dataset.tip = item.hint || item.desc || '';
        const ic = el('span', 'ap-ic');
        ic.innerHTML = iconSvg(item.icon || '', 13);
        const label = el('span', 'ap-label', item.label || '');
        btn.append(ic, label);
        btn.addEventListener('click', onClick);
        return btn;
    }

    function render() {
        const root = host();
        if (!root) return;
        // 搜索框惰性绑定：首次 render 时 DOM 必已就绪（render 只在面板可见后被调用）
        const input =  (filter()) as (HTMLInputElement | null);
        if (input && !bound) {
            input.addEventListener('input', () => render());
            bound = true;
        }
        const query = input ? (input.value || '') : '';
        const nq = normQuery(query);
        // 先算好两段的命中结果，再决定要不要画分隔线：只命中动作行时线下方无内容，
        // 留一条悬空线是视觉噪音（M1）。
        const actions = (deps.actions() || []).filter((action) => matchesQuery(action, nq));
        const groups = filterGroups(appPageGroups(deps.settings()), query);
        const scrollTop = root.scrollTop; // 逐字输入会多次重绘，保留滚动位置（M2）
        root.textContent = '';

        if (!groups.length && !actions.length) {
            root.appendChild(renderEmptyState({
                icon: 'search', title: '没有匹配的应用页面', hint: '换个关键词试试',
            }));
            return;
        }
        if (actions.length) {
            for (const action of actions) root.appendChild(makeItem(action, action.run));
            // 只有下面还有分组时才画分隔线，避免悬空尾巴
            if (groups.length) root.appendChild(el('div', 'app-pages-nav-sep'));
        }
        for (const group of groups) {
            root.appendChild(el('div', 'app-pages-nav-group', group.group));
            for (const page of group.pages) {
                root.appendChild(makeItem(page, () => deps.openPage(page.id || '')));
            }
        }
        root.scrollTop = scrollTop;
    }

    return {render};
}
