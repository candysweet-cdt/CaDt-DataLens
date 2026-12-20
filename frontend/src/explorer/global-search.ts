// global-search.js：从 main.js 拆出的域模块（factory + 显式依赖注入）。
//
// 依赖一律经 deps 延迟求值（调用方传 getter），不在创建期解构：
// 这样既不依赖 main.js 的声明顺序，也不会把 let 状态拍成快照。
import {fileIconSpec} from '../core/fileicons.ts';
import {createSelect, createCheckbox} from '../core/ui/form-controls.ts';
import {overlayStack} from '../core/ui/overlay-stack.ts';
import {renderEmptyState} from '../core/ui/empty-state.ts';
import {legacyPathKey} from '../core/path-key.ts';
import type {WorkspaceProfile} from '../core/workspace/workspace-profile-path.ts';
import {createLatestFileSearchLane} from './workspace/workspace-search-lane.ts';
import {projectWorkspaceLiteralReply, WORKSPACE_LITERAL_LIMIT} from './workspace/workspace-search-result.ts';
import type {WorkspaceLiteralHit, WorkspaceLiteralKind, WorkspaceLiteralNotice, WorkspaceLiteralRequest, WorkspaceLiteralScope} from './workspace/workspace-search-result.ts';

// 搜索命中（文件命中与会话命中的并集；会话命中带 aiSession 标记）。
type GlobalSearchHit = {
    aiSession?: boolean;
    title?: string;
    kind?: string;
    role?: string;
    snippet?: string;
    name?: string;
    dir?: string;
    nameOnly?: boolean;
    line: number;
    column?: number;
    length?: number;
    preview?: string;
    matchStart?: number;
    matchEnd?: number;
    path?: string;
    memberHit?: WorkspaceLiteralHit;
};
// 搜索结果最小形状（真源 Go 侧 SearchResult / ScopedSearchResult；d.ts 按 unknown 占位，
// 见生成器「按真实调用需求补解析」口径，本层在此收窄）。
type GlobalSearchResultLike = {
    hits?: unknown;
    truncated?: boolean;
    error?: unknown;
    memberNotices?: readonly WorkspaceLiteralNotice[];
    memberCapped?: boolean;
    memberError?: string;
};
// 搜索面板的模块内状态。
type GlobalSearchState = {
    open: boolean;
    seq: number;
    timer: number;
    hits: GlobalSearchHit[];
    index: number;
    root: string;
    previousFocus: HTMLElement | null;
    filesEnabled: boolean;
    aiEnabled: boolean;
    aiMode: 'brief' | 'full';
    fuzzyEnabled: boolean;
    aiControlsBound: boolean;
    sourceChoice: string;
    memberKind: WorkspaceLiteralKind;
    profile: WorkspaceProfile | undefined;
    profileStamp: string;
};
type WorkspaceSearchPort = {
    profile: (majorRoot: string) => WorkspaceProfile | undefined;
    observe: (listener: () => void) => () => void;
    search: (request: WorkspaceLiteralRequest) => Promise<unknown>;
    preview: (hit: WorkspaceLiteralHit, isCurrent: () => boolean) => Promise<void>;
};
// 宿主接线（main.js 传 getter / 值；els 元素常驻 DOM）。
type GlobalSearchDeps = {
    els: { gsInput: HTMLInputElement; gsRoot: HTMLElement; gsCount: HTMLElement; gsMask: HTMLElement; gsList: HTMLElement; };
    workspaceFolder: string;
    file: { path?: string; } | null;
    backend: import('../types/backend').Backend;
    focusFindEditor: () => void;
    flash: (msg: string, isErr?: boolean) => void;
    openPaths: (paths: string[]) => unknown;
    openAISessionHit?: ((hit: GlobalSearchHit) => unknown) | undefined;
    memberFiles?: WorkspaceSearchPort;
    findDocByPath: (path: string) => unknown;
    selectLineInDoc: (doc: unknown, line: number, column: number, opts?: { selectLength?: number; }) => unknown;
};

// ===== 全局搜索入口 =====
/** @param {GlobalSearchDeps} deps */
export function createGlobalSearch(deps: GlobalSearchDeps) {

// 全局搜索的弹层栈条目（modal 档，遮罩即容器）；Esc 由栈按层序退

let gsStackHandle: ReturnType<typeof import('../core/ui/overlay-stack.ts').overlayStack.open> | null = null;


const globalSearch: GlobalSearchState = {
    open: false,
    seq: 0,
    timer: 0,
    hits: [],
    index: -1,
    root: '',
    previousFocus: null,
    // 搜索范围分类（各自勾选，跨开关记忆上次选择）：
    // 工作区文件 = SearchWorkspace 文本；AI 会话 = AISessionSearchScoped（简要 / 详细两档）
    filesEnabled: true,
    aiEnabled: false,
    aiMode: 'brief',
    // 模糊：fzf 式子序列匹配，仅作用于工作区文件，默认关闭
    fuzzyEnabled: false,
    aiControlsBound: false,
    sourceChoice: 'major',
    memberKind: 'text',
    profile: undefined,
    profileStamp: '',
};
let controlsRow: HTMLElement | undefined;
let scopeControls: {
    row: HTMLElement; source: ReturnType<typeof createSelect>; kind: ReturnType<typeof createSelect>; hint: HTMLElement;
} | undefined;
let unsubscribeProfiles: (() => void) | undefined;
let sessionRead: {query: string; mode: 'brief' | 'full'; task: Promise<unknown>} | undefined;
let composing = false;
let hostScopeStamp = '';
let hostScopeEpoch = 0;
const fileLane = createLatestFileSearchLane<GlobalSearchResultLike>();

// ===== 搜索控件与范围 =====
// 搜索范围控件行与样式：自带注入（不动 index.html / style.css），
// 复用 gs- 系布局变量，勾选「AI 会话」后才可用模式切换（简要 / 详细）。
function ensureAISearchControls() {
    if (globalSearch.aiControlsBound) return;
    const panel = deps.els.gsInput ? deps.els.gsInput.closest('#gs-panel') : null;
    const searchRow = deps.els.gsInput ? deps.els.gsInput.parentElement : null;
    if (!panel || !searchRow) return;
    if (!document.getElementById('gs-ai-style')) {
        const style = document.createElement('style');
        style.id = 'gs-ai-style';
        style.textContent = [
            '.gs-ai-row { display: flex; align-items: center; gap: 8px; padding: 4px 10px 0; font-size: 11px; opacity: .85; }',
            '.gs-ai-row label { display: flex; align-items: center; gap: 4px; cursor: pointer; }',
            // .gs-ai-mode 在增强后落在 wrap（.set-select）上只承担布局；触发器外观沿用
            // 原生 select 时代的紧凑样式，比设置页默认触发器小一号
            '.gs-ai-mode { margin-left: auto; font-size: 11px; }',
            '.gs-ai-mode .set-select-btn { padding: 1px 4px; border: 1px solid var(--border, rgba(128,128,128,.4)); background: transparent; color: inherit; border-radius: 4px; font: inherit; gap: 5px; }',
            '.gs-group { padding: 6px 10px 2px; font-size: 10px; letter-spacing: .04em; opacity: .55; border-top: 1px solid var(--border, rgba(128,128,128,.25)); margin-top: 4px; }',
            '.gs-badge { flex: none; font-size: 9px; font-weight: 600; padding: 1px 4px; border-radius: 4px; background: var(--accent, #4c8dff); color: #fff; margin-right: 2px; }',
            '.gs-role { flex: none; font-size: 10px; opacity: .6; margin-left: 6px; }',
        ].join('\n');
        document.head.appendChild(style);
    }
    const row = document.createElement('div');
    row.className = 'gs-ai-row';
    // 分类勾选：工作区文件（默认勾选）/ 模糊（默认不勾）/ AI 会话（默认不勾）
    const files = createCheckbox({
        id: 'gs-files-enabled',
        label: '工作区文件',
        checked: globalSearch.filesEnabled,
        onChange: () => {
            globalSearch.filesEnabled = files.control.checked;
            fuzzy.control.disabled = !files.control.checked || globalSearch.sourceChoice !== 'major';
            syncScopeControls();
            scheduleGlobalSearch();
        },
    });
    const fuzzy = createCheckbox({
        id: 'gs-fuzzy-enabled',
        label: '模糊',
        checked: globalSearch.fuzzyEnabled,
        disabled: !globalSearch.filesEnabled,
        title: '模糊匹配：字符按顺序出现即可命中（fzf 式子序列），大工作区搜索更慢',
        onChange: () => {
            globalSearch.fuzzyEnabled = fuzzy.control.checked;
            scheduleGlobalSearch();
        },
    });
    const ai = createCheckbox({
        id: 'gs-ai-enabled',
        label: 'AI 会话',
        checked: globalSearch.aiEnabled,
        onChange: () => {
            globalSearch.aiEnabled = ai.control.checked;
            modeSel.disabled = !ai.control.checked;
            scheduleGlobalSearch();
        },
    });
    const {element: modeDropdown, control: modeSel} = createSelect({id: 'gs-ai-mode', className: 'gs-ai-mode'});
    modeSel.disabled = !globalSearch.aiEnabled;
    for (const [value, text] of [['brief', '简要（用户消息 + 每轮总结）'], ['full', '详细（全部消息）']]) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = text;
        if (value === globalSearch.aiMode) option.selected = true;
        modeSel.appendChild(option);
    }
    modeSel.addEventListener('change', () => {
        globalSearch.aiMode = modeSel.value === 'full' ? 'full' : 'brief';
        scheduleGlobalSearch();
    });
    row.append(files.element, fuzzy.element, ai.element, modeDropdown);
    // searchRow 恒在 DOM 内，parentElement 非空（类型面上 HTMLElement|null，cast 收窄）
    ( (searchRow.parentElement) as (HTMLElement)).insertBefore(row, searchRow.nextSibling);
    controlsRow = row;
    globalSearch.aiControlsBound = true;
}

function currentMemberProfile() {
    const profile = deps.workspaceFolder ? deps.memberFiles?.profile(deps.workspaceFolder) : undefined;
    return profile && profile.roots.length > 1 ? profile : undefined;
}

function updateSearchScopeControls() {
    const profile = globalSearch.profile;
    if (profile && globalSearch.filesEnabled && controlsRow && !scopeControls) {
        const row = document.createElement('div');
        row.className = 'gs-ai-row gs-workspace-scope';
        const source = createSelect({id: 'gs-workspace-source', title: '文件搜索范围', variant: 'compact', popWiden: true});
        const kind = createSelect({id: 'gs-workspace-kind', title: '字面匹配方式', variant: 'compact',
            options: [{value: 'text', label: '文件内容'}, {value: 'name', label: '文件名'}],
        });
        const hint = document.createElement('span');
        hint.className = 'gs-workspace-scope-hint';
        hint.textContent = '字面搜索 · 只读预览';
        source.control.addEventListener('change', () => {
            globalSearch.sourceChoice = source.control.value;
            syncScopeControls();
            scheduleGlobalSearch();
        });
        kind.control.addEventListener('change', () => {
            globalSearch.memberKind = kind.control.value === 'name' ? 'name' : 'text';
            scheduleGlobalSearch();
        });
        row.append(source.element, kind.element, hint);
        controlsRow.parentElement?.insertBefore(row, controlsRow.nextSibling);
        scopeControls = {row,source,kind,hint};
    }
    if (!scopeControls) return;
    scopeControls.row.hidden = !profile || !globalSearch.filesEnabled;
    if (!profile) return;
    const major = profile.roots.find(root => root.id === profile.major);
    const options = [
        {value: 'major', label: '主要 · ' + (major?.alias || '')},
        ...profile.roots.filter(root => root.id !== profile.major).map(root => ({value: 'member:' + root.id, label: root.alias})),
        {value: 'all', label: '所有源文件夹'},
    ];
    scopeControls.source.setOptions(options,globalSearch.sourceChoice);
    const memberMode = globalSearch.sourceChoice !== 'major';
    scopeControls.kind.element.hidden = !memberMode;
    scopeControls.hint.hidden = !memberMode;
    scopeControls.kind.setValue(globalSearch.memberKind);
}

/** Reconcile actual host changes, never infer a profile from a file parent fallback. */
function onSearchWorkspaceChanged() {
    const root = globalSearchRoot();
    const profile = currentMemberProfile();
    const stamp = workspaceSearchStamp(root,profile);
    if (stamp !== hostScopeStamp) {
        hostScopeStamp = stamp;
        hostScopeEpoch++;
    }
    if (!globalSearch.open || stamp === globalSearch.profileStamp) return;
    const changedRoot = legacyPathKey(globalSearch.root) !== legacyPathKey(root) ||
        profile?.id !== globalSearch.profile?.id;
    invalidateSearch();
    sessionRead = undefined;
    globalSearch.root = root;
    globalSearch.profile = profile;
    globalSearch.profileStamp = stamp;
    if (changedRoot || !profile ||
        (globalSearch.sourceChoice.startsWith('member:') &&
          !profile.roots.some(item => 'member:' + item.id === globalSearch.sourceChoice))) {
        globalSearch.sourceChoice = 'major';
    }
    deps.els.gsRoot.textContent = root;
    deps.els.gsCount.textContent = '';
    showGlobalSearchEmpty('文件搜索范围已变化，请重新发起查询');
    syncScopeControls();
}

function workspaceSearchStamp(root: string, profile?: WorkspaceProfile) {
    return JSON.stringify([legacyPathKey(root), profile?.id, profile?.revision]);
}

/** @returns {string} 无工作区且无文档时为空串 */
function globalSearchRoot() {
    if (deps.workspaceFolder) return deps.workspaceFolder;
    if (deps.file && deps.file.path) {
        const s = String(deps.file.path).replace(/\\/g, '/');
        const i = s.lastIndexOf('/');
        if (i > 0) return s.slice(0, i);
    }
    return '';
}

// opts.aiOnly：只勾选「AI 会话」打开（AI 面板头部搜索入口用）；不传 = 保持上次分类选择
/** @param {{aiOnly?: boolean} | null | undefined} [opts] */
function openGlobalSearch(opts?: { aiOnly?: boolean; } | null | undefined) {
    if (globalSearch.open) {
        deps.els.gsInput.focus();
        deps.els.gsInput.select();
        return;
    }
    if (opts && opts.aiOnly) {
        globalSearch.aiEnabled = true;
        globalSearch.filesEnabled = false;
    }
    // 每次打开都重新从宿主解析根目录：workspaceFolder 会随打开/关闭文件夹变化。
    // 这里不能用 globalSearch.root 自赋值——那会让搜索范围恒为空，文件分类一个结果都搜不到。
    const root = globalSearchRoot();
    globalSearch.open = true;
    globalSearch.root = root;
    globalSearch.profile = currentMemberProfile();
    globalSearch.profileStamp = workspaceSearchStamp(root, globalSearch.profile);
    if (hostScopeStamp !== globalSearch.profileStamp) {
        hostScopeStamp = globalSearch.profileStamp;
        hostScopeEpoch++;
    }
    globalSearch.sourceChoice = 'major';
    globalSearch.memberKind = 'text';
    sessionRead = undefined;
    composing = false;
    unsubscribeProfiles = deps.memberFiles?.observe(onSearchWorkspaceChanged);
    // activeElement 按类型面是 Element|null，本层只用可聚焦元素的 focus()，cast 收窄
    globalSearch.previousFocus =  (document.activeElement) as (HTMLElement | null);
    globalSearch.hits = [];
    globalSearch.index = -1;
    deps.els.gsRoot.textContent = root;
    deps.els.gsInput.value = '';
    deps.els.gsCount.textContent = '';
    // 没打开工作区时仍可进面板：勾选「AI 会话」后可检索会话历史
    showGlobalSearchEmpty(globalSearchEmptyHint());
    ensureAISearchControls();
    syncScopeControls();
    deps.els.gsMask.classList.remove('hidden');
    if (gsStackHandle) gsStackHandle.dispose();
    gsStackHandle = overlayStack.open({
        id: 'gs-mask', kind: 'modal', el: deps.els.gsMask,
        onClose: () => { closeGlobalSearch(); return true; },
    });
    deps.els.gsInput.focus();
}

// 空态提示按当前分类组合出文案
function globalSearchEmptyHint() {
    if (!globalSearch.filesEnabled && !globalSearch.aiEnabled) {
        return '未选择搜索范围';
    }
    if (!globalSearch.root && !globalSearch.aiEnabled) {
        return '未打开工作区——可勾选「AI 会话」搜索会话历史';
    }
    if (!globalSearch.filesEnabled) return '在 AI 会话历史中搜索（仅此分类）';
    return '输入内容，在打开的工作区中搜索文本';
}

// 控件行与状态同步（打开 / aiOnly 预设后调用）
function syncScopeControls() {
    const filesBox = document.getElementById('gs-files-enabled');
    const fuzzyBox = document.getElementById('gs-fuzzy-enabled');
    const aiBox = document.getElementById('gs-ai-enabled');
    const modeSel = document.getElementById('gs-ai-mode');
    if (filesBox) ( (filesBox) as (HTMLInputElement)).checked = globalSearch.filesEnabled;
    if (fuzzyBox) {
        const fuzzyInput =  (fuzzyBox) as (HTMLInputElement);
        fuzzyInput.checked = globalSearch.fuzzyEnabled;
        fuzzyInput.disabled = !globalSearch.filesEnabled || globalSearch.sourceChoice !== 'major';
    }
    if (aiBox) ( (aiBox) as (HTMLInputElement)).checked = globalSearch.aiEnabled;
    if (modeSel) ( (modeSel) as (HTMLSelectElement)).disabled = !globalSearch.aiEnabled;
    updateSearchScopeControls();
}

function closeGlobalSearch() {
    if (!globalSearch.open) return;
    globalSearch.open = false;
    if (gsStackHandle) {
        gsStackHandle.dispose();
        gsStackHandle = null;
    }
    invalidateSearch();
    unsubscribeProfiles?.();
    unsubscribeProfiles = undefined;
    sessionRead = undefined;
    composing = false;
    deps.els.gsMask.classList.add('hidden');
    const prev = globalSearch.previousFocus;
    globalSearch.previousFocus = null;
    if (prev && prev.isConnected && typeof prev.focus === 'function') {
        try { prev.focus(); } catch (e) {}
    } else {
        deps.focusFindEditor();
    }
}

/**
 * 全局搜索空态：走 core/empty-state 统一观感（图标圈 + 标题 + 提示）。
 * @param {string} text
 */
function showGlobalSearchEmpty(text: string) {
    deps.els.gsList.textContent = '';
    deps.els.gsList.appendChild(renderEmptyState({
        icon: 'search', title: text, hint: '换个关键词，或检查搜索范围是否包含当前工作区',
    }));
}

// ===== 搜索执行 =====
function invalidateSearch() {
    clearTimeout(globalSearch.timer);
    fileLane.discardWaiting();
    globalSearch.hits = [];
    globalSearch.index = -1;
    deps.els.gsList.textContent = '';
    deps.els.gsCount.textContent = '';
    return ++globalSearch.seq;
}

function scheduleGlobalSearch(event?: Event) {
    if (!globalSearch.open) return;
    const seq = invalidateSearch();
    if (composing || (event && 'isComposing' in event && event.isComposing)) return;
    globalSearch.timer = setTimeout(() => { void runGlobalSearch(seq); }, 180);
}

function currentSearch(seq: number) {
    return globalSearch.open && seq === globalSearch.seq &&
        globalSearch.profileStamp === workspaceSearchStamp(globalSearchRoot(),currentMemberProfile());
}

function chosenMemberScope(profile: WorkspaceProfile | undefined): WorkspaceLiteralScope | undefined {
    if (!profile) return undefined;
    if (globalSearch.sourceChoice === 'all') return {scope: 'all'};
    const root = profile.roots.find(item => item.id !== profile.major && 'member:' + item.id === globalSearch.sourceChoice);
    return root ? {scope: 'member',rootId:root.id} : undefined;
}

function requestSessionSearch(query: string) {
    if (!globalSearch.aiEnabled || !deps.backend.AISessionSearchScoped) return Promise.resolve(null);
    const mode = globalSearch.aiMode;
    if (sessionRead?.query === query && sessionRead.mode === mode) return sessionRead.task;
    const task = deps.backend.AISessionSearchScoped(query, 30, mode !== 'full', '').catch((e) => ({error: e}));
    sessionRead = {query,mode,task};
    return task;
}

function requestWorkspaceFiles(query: string, seq: number) {
    const root = globalSearch.filesEnabled ? globalSearch.root : '';
    if (!root) return Promise.resolve({hits: []} as GlobalSearchResultLike);
    const profile = globalSearch.profile;
    const choice = globalSearch.sourceChoice;
    const scope = chosenMemberScope(profile);
    const fuzzy = globalSearch.fuzzyEnabled;
    const files = deps.memberFiles;
    const kind = globalSearch.memberKind;
    return fileLane.enqueue(async () => {
        if (!currentSearch(seq)) return {hits: []};
        if (choice === 'major') {
            try {
                const raw: unknown = await (fuzzy && typeof deps.backend.SearchWorkspaceFuzzy === 'function'
                    ? deps.backend.SearchWorkspaceFuzzy(root, query, false, 400)
                    : deps.backend.SearchWorkspace(root, query, false, 400));
                return (raw as GlobalSearchResultLike | null) || {hits: []};
            } catch (error) {
                return {error};
            }
        }
        if (!files || !profile || !scope) return {memberError:'搜索来源已变更，请重新选择。'};
        const request: WorkspaceLiteralRequest = {...scope,workspaceId:profile.id,revision:profile.revision,
            kind, query, caseSensitive:false,limit:WORKSPACE_LITERAL_LIMIT};
        try {
            const raw = await files.search(request);
            const reply = projectWorkspaceLiteralReply(raw,profile,request);
            if (!reply) return {memberError:'未收到对应工作区的搜索结果，请重新查询。'};
            return {hits:reply.hits.map(hit=>({
                memberHit:hit, name:hit.ref.relativePath.split('/').pop() || '',
                line:hit.line, nameOnly:hit.line===0,
            })),memberNotices:reply.notices,memberCapped:reply.capped};
        } catch (error) {
            // Do not pass raw backend paths or silently use the main directory.
            const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
            const memberError = message.includes('当前平台暂不支持安全的多根工作区搜索')
                ? '当前平台暂不支持多根文件搜索。'
                : '此来源暂不能搜索，请确认工作区来源仍可用。';
            return {memberError};
        }
    });
}

async function runGlobalSearch(seq: number) {
    if (!currentSearch(seq)) return;
    const query = deps.els.gsInput.value;
    if (!query.trim()) {
        deps.els.gsCount.textContent = '';
        showGlobalSearchEmpty(globalSearchEmptyHint());
        return;
    }
    if (!globalSearch.filesEnabled && !globalSearch.aiEnabled) {
        deps.els.gsCount.textContent = '';
        showGlobalSearchEmpty('未选择搜索范围');
        return;
    }
    deps.els.gsCount.textContent = '搜索中…';
    const [res, sessionResRaw] = await Promise.all([requestWorkspaceFiles(query,seq),requestSessionSearch(query)]);
    if (!currentSearch(seq) || !res) return;
    const sessionRes = sessionResRaw as GlobalSearchResultLike | null;
    if (res && res.error) {
        deps.els.gsCount.textContent = '搜索失败';
        showGlobalSearchEmpty('搜索失败：' + String(res.error));
        return;
    }
    renderGlobalSearchResults(res || {hits: []}, sessionRes);
}

// ===== 结果渲染 =====
/** @param {GlobalSearchHit} hit @param {number} index @returns {HTMLElement} */
function globalSearchRow(hit: GlobalSearchHit, index: number): HTMLElement {
    const row = document.createElement('div');
    row.className = 'gs-row';
    row.dataset.i = String(index);
    row.setAttribute('role', 'option');
    const main = document.createElement('div');
    main.className = 'gs-main';
    if (hit.aiSession) {
        // AI 会话命中：徽标 + 会话标题 + 角色 + 摘要（snippet 的 \x01/\x02 转高亮）
        const icon = document.createElement('span');
        icon.className = 'gs-file-icon';
        icon.innerHTML = '<span class="gs-badge">AI</span>';
        const line1 = document.createElement('div');
        line1.className = 'gs-line1';
        const name = document.createElement('span');
        name.className = 'gs-name';
        name.textContent = hit.title || '（无标题会话）';
        const dir = document.createElement('span');
        dir.className = 'gs-dir';
        dir.textContent = hit.kind === 'title' ? '会话标题' : '';
        const role = document.createElement('span');
        role.className = 'gs-role';
        role.textContent = hit.kind === 'title' ? '' : (hit.role === 'user' ? '用户消息' : (hit.role === 'assistant' ? 'AI 回复' : (hit.role || '')));
        line1.append(name, dir, role);
        const line2 = document.createElement('div');
        line2.className = 'gs-line2';
        const preview = document.createElement('span');
        preview.className = 'gs-preview';
        if (hit.kind === 'title') {
            preview.textContent = '打开该会话';
        } else {
            appendSnippetWithMarks(preview, hit.snippet || '');
        }
        line2.append(preview);
        main.append(line1, line2);
        row.append(icon, main);
        row.addEventListener('click', () => {
            globalSearch.index = index;
            updateGlobalSearchSelection();
            openGlobalSearchHit(hit);
        });
        return row;
    }
    const icon = document.createElement('span');
    icon.className = 'gs-file-icon';
    try {
        const spec = fileIconSpec(hit.name);
        icon.innerHTML = spec.svg;
        icon.classList.add(spec.className);
        icon.dataset.fi = spec.id;
        icon.dataset.fiName = hit.name || '';
    } catch (e) {}
    const line1 = document.createElement('div');
    line1.className = 'gs-line1';
    const name = document.createElement('span');
    name.className = 'gs-name';
    name.textContent = hit.memberHit
        ? hit.memberHit.qualifiedPath + (hit.memberHit.line > 0 ? ':' + hit.memberHit.line : '')
        : hit.name || '';
    if (hit.memberHit) name.title = name.textContent;
    const dir = document.createElement('span');
    dir.className = 'gs-dir';
    dir.textContent = hit.memberHit ? '只读预览' : hit.dir || '';
    line1.append(name, dir);
    const line2 = document.createElement('div');
    line2.className = 'gs-line2';
    const ln = document.createElement('span');
    ln.className = 'gs-ln';
    ln.textContent = hit.nameOnly ? '文件名' : String(hit.line || '');
    const preview = document.createElement('span');
    preview.className = 'gs-preview';
    const text = String(hit.preview == null ? '' : hit.preview);
    const start = Math.max(0, Math.min(Number(hit.matchStart) || 0, text.length));
    const end = Math.max(start, Math.min(Number(hit.matchEnd) || 0, text.length));
    if (start > 0) preview.appendChild(document.createTextNode(text.slice(0, start)));
    if (end > start) {
        const mark = document.createElement('mark');
        mark.textContent = text.slice(start, end);
        preview.appendChild(mark);
    }
    if (end < text.length) preview.appendChild(document.createTextNode(text.slice(end)));
    line2.append(ln, preview);
    if (hit.memberHit) main.append(line1);
    else main.append(line1, line2);
    row.append(icon, main);
    row.addEventListener('click', () => {
        globalSearch.index = index;
        updateGlobalSearchSelection();
        openGlobalSearchHit(hit);
    });
    return row;
}

// makeSearchSnippet 用 \x01 / \x02 包住命中片段，这里转成 <mark>。
/** @param {HTMLElement} preview @param {string} snippet */
function appendSnippetWithMarks(preview: HTMLElement, snippet: string) {
    const parts = String(snippet).split(/[\x01\x02]/);
    for (let i = 0; i < parts.length; i++) {
        if (!parts[i]) continue;
        if (i % 2 === 1) {
            const mark = document.createElement('mark');
            mark.textContent = parts[i];
            preview.appendChild(mark);
        } else {
            preview.appendChild(document.createTextNode(parts[i]));
        }
    }
}

/** @param {GlobalSearchResultLike} res @param {GlobalSearchResultLike | null | undefined} sessionRes */
function renderGlobalSearchResults(res: GlobalSearchResultLike, sessionRes: GlobalSearchResultLike | null | undefined) {
    const hits = Array.isArray(res.hits) ?  (res.hits as (GlobalSearchHit[])).slice() : [];
    const sessionHits = sessionRes && Array.isArray(sessionRes.hits) ?  (sessionRes.hits) as (GlobalSearchHit[]) : [];
    // 会话命中挂在每个 hit 上供打开逻辑分流
    for (const hit of sessionHits) {
        hits.push(Object.assign({aiSession: true}, hit));
    }
    globalSearch.hits = hits;
    globalSearch.index = hits.length ? 0 : -1;
    deps.els.gsList.textContent = '';
    if (!hits.length) {
        deps.els.gsCount.textContent = res.memberError ? '文件搜索不可用' : '0 个结果';
        showGlobalSearchEmpty(res.memberError || '未找到匹配内容');
        appendMemberSearchNotices(deps.els.gsList,res);
        return;
    }
    const fragment = document.createDocumentFragment();
    hits.forEach((hit, i) => {
        // AI 会话组头：紧跟在工作区结果之后
        if (hit.aiSession && (i === 0 || !hits[i - 1].aiSession)) {
            const header = document.createElement('div');
            header.className = 'gs-group';
            header.textContent = 'AI 会话（未归档，简要=用户消息+每轮总结）';
            fragment.appendChild(header);
        }
        fragment.appendChild(globalSearchRow(hit, i));
    });
    deps.els.gsList.appendChild(fragment);
    appendMemberSearchNotices(deps.els.gsList,res);
    const fileCount = hits.length - sessionHits.length;
    const countText = [];
    if (fileCount) countText.push(fileCount + ' 个文件结果');
    if (sessionHits.length) countText.push(sessionHits.length + ' 个会话结果');
    let suffix = '';
    if (res.memberCapped) suffix += '（已达 400 条，可缩小范围）';
    else if (res.truncated) suffix += '（工作区结果已截断）';
    if (sessionRes && sessionRes.truncated) suffix += '（会话结果达预算上限，可能不全）';
    deps.els.gsCount.textContent = countText.join(' · ') + suffix;
    updateGlobalSearchSelection();
}

function appendMemberSearchNotices(container: HTMLElement, res: GlobalSearchResultLike) {
    const notices = res.memberNotices || [];
    if (!res.memberError && !notices.length) return;
    const status = document.createElement('div');
    status.className = 'gs-group gs-workspace-source-note';
    status.setAttribute('role', 'status');
    if (res.memberError) {
        status.appendChild(document.createTextNode(res.memberError));
    }
    for (const notice of notices) {
        const line = document.createElement('div');
        line.textContent = notice.alias + ' · ' + notice.message;
        status.appendChild(line);
    }
    container.appendChild(status);
}

// ===== 选择与定位 =====
function updateGlobalSearchSelection() {
    const rows = deps.els.gsList.querySelectorAll('.gs-row');
    for (let i = 0; i < rows.length; i++) {
        const selected = i === globalSearch.index;
        rows[i].classList.toggle('selected', selected);
        rows[i].setAttribute('aria-selected', selected ? 'true' : 'false');
        if (selected) rows[i].scrollIntoView({block: 'nearest'});
    }
}

/** @param {number} delta */
function moveGlobalSearchSelection(delta: number) {
    const total = globalSearch.hits.length;
    if (!total) return;
    globalSearch.index = ((globalSearch.index + delta) % total + total) % total;
    updateGlobalSearchSelection();
}

/** @param {unknown} doc @param {number} line @param {number} [column=1] @param {number} [length=1] */
async function selectMatchInDoc(doc: unknown, line: number, column: number = 1, length: number = 1) {
    // 近重复实现收敛（docs/unfinished-plans/cursor-nav-history.md §3.2）：原实现与
    // selectLineInDoc 只差「定位后高亮 length」一点，现在转调 + opts.selectLength——
    // 语义不变（列 1 基、end 钳行尾），导航历史埋点也随漏斗自动生效。
    await deps.selectLineInDoc(doc, line, column, {selectLength: length});
}

/** @param {GlobalSearchHit | null | undefined} hit */
async function openGlobalSearchHit(hit: GlobalSearchHit | null | undefined) {
    if (!hit || !currentSearch(globalSearch.seq) || !globalSearch.hits.includes(hit)) return;
    if (hit.memberHit) {
        const member = hit.memberHit;
        const root = globalSearch.root;
        const previewEpoch = hostScopeEpoch;
        const files = deps.memberFiles;
        const isCurrent = () => {
            const profile = currentMemberProfile();
            return previewEpoch === hostScopeEpoch && legacyPathKey(globalSearchRoot()) === legacyPathKey(root) &&
                profile?.id === member.ref.workspaceId && profile.revision === member.revision &&
                profile.roots.some(item => item.id === member.ref.rootId);
        };
        if (!files || !isCurrent()) return;
        closeGlobalSearch();
        try {
            await files.preview(member,isCurrent);
        } catch {
            deps.flash('此文件暂不能预览。',true);
        }
        return;
    }
    // AI 会话命中：交给宿主接线（打开 AI 面板 → 切会话 → 定位到消息）
    if (hit.aiSession) {
        if (typeof deps.openAISessionHit !== 'function') {
            deps.flash('当前版本不支持跳转 AI 会话');
            return;
        }
        closeGlobalSearch();
        try {
            await deps.openAISessionHit(hit);
        } catch (e) {
            // catch 变量按 unknown 收窄为 {}，取 message 需要一次形状 cast（运行时恒等）
            deps.flash('打开会话失败：' + ((e &&  (e as ({ message?: string; })).message) || e), true);
        }
        return;
    }
    if (!hit || !hit.path) return;
    closeGlobalSearch();
    try {
        await deps.openPaths([hit.path]);
        // 文件名兜底命中：打开文件即可，没有可跳的行
        if (hit.nameOnly) return;
        const doc = deps.findDocByPath(hit.path);
        if (doc) await selectMatchInDoc(doc, hit.line, hit.column, hit.length);
    } catch (e) {
        deps.flash('打开失败：' + e, true);
    }
}

// ===== 键盘与绑定 =====
/** @param {KeyboardEvent} e */
function handleGlobalSearchKey(e: KeyboardEvent) {
    // Esc 不在这里处理：全局搜索已进弹层栈，栈按层序关；方向键 / Enter 仍归输入框
    if (composing || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        moveGlobalSearchSelection(e.key === 'ArrowDown' ? 1 : -1);
        return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        if (globalSearch.hits.length) openGlobalSearchHit(globalSearch.hits[globalSearch.index]);
    }
}

function bindGlobalSearch() {
    deps.els.gsInput.addEventListener('input', scheduleGlobalSearch);
    deps.els.gsInput.addEventListener('compositionstart', () => { composing = true; invalidateSearch(); });
    deps.els.gsInput.addEventListener('compositionend', () => { composing = false; scheduleGlobalSearch(); });
    deps.els.gsInput.addEventListener('keydown', handleGlobalSearchKey);
    deps.els.gsMask.addEventListener('mousedown', (e) => {
        if (e.target === deps.els.gsMask) closeGlobalSearch();
    });
}
bindGlobalSearch();


    return {isGlobalSearchOpen: () => globalSearch.open, openGlobalSearch, onSearchWorkspaceChanged};
}
