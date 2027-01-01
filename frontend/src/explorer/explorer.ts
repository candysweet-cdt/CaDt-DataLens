import {dlmapTree} from './dlmap/dlmap-tree.ts';
import {el} from '../core/dom.ts';
import {iconSvg} from '../core/icons.ts';
import {INTERNAL_PATHS_MIME, encodeDropPaths} from '../core/drop-mime.ts';
import {renderEmptyState} from '../core/ui/empty-state.ts';
import {createSegmentedControl, type SegmentedControl} from '../core/ui/segmented-control.ts';

// 局部键 → 注册表键（原散落 SVG 已收编 core/icons.js）；svg 尺寸由 .sb-chev/.sb-icon/.sb-tool 的 CSS 规则统一
const ICONS = {
    chevron: iconSvg('chevron-right'),
    folder: iconSvg('folder'),
    scratch: iconSvg('scratch-files'),
    filter: iconSvg('filter'),
    refresh: iconSvg('refresh'),
    reveal: iconSvg('locate'),
};
function normalizePath(path: any) {
    return legacyPathKey(path || '')
}

function samePath(a: any, b: any) {
    return !!a && !!b && normalizePath(a) === normalizePath(b);
}

function isWithin(root: any, target: any) {
    const r = normalizePath(root);
    const t = normalizePath(target);
    if (!r || !t) return false;
    return t === r || t.startsWith(r + '/');
}

function parentPath(path: any) {
    let s = String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const i = s.lastIndexOf('/');
    if (i < 0) return s;
    let dir = s.slice(0, i);
    if (/^[a-z]:$/i.test(dir)) dir += '/';
    return dir || '/';
}

function baseName(path: any) {
    const s = String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const i = s.lastIndexOf('/');
    return i >= 0 ? s.slice(i + 1) : s;
}

// .cadt 显隐的纯逻辑（供测试与树/列表两视图共用）。
// 只在工作区根这一层判定：用户直接把某个目录设成根时，不误伤同名子目录。
export function isCadDirEntry(entry: any) {
    return !!(entry && entry.isDir && String(entry.name).toLowerCase() === '.cadt');
}

export function visibleTreeEntries(entries: any, root: any, showCadDir: any) {
    if (!root || showCadDir) return entries;
    return entries.filter((entry: any) => !isCadDirEntry(entry));
}

// isMissingDirError：后端 ReadDir 对「目录不存在」的错误文案（跨平台）。
// scratch 目录首次不存在是正常初始状态，不该当读取错误显示（GetFileAttributesEx 截图）。
export function isMissingDirError(message: any) {
    const s = String(message || '').toLowerCase();
    if (!s) return false;
    return s.includes('getfileattributesex') && /find the file|找不到|不存在|not find/.test(s)
        || s.includes('no such file or directory')
        || s.includes('系统找不到指定的文件')
        || /\bgetfileattributesex\b/.test(s) && /find/.test(s);
}

import {createFileIcon} from '../core/fileicons.ts';
import {createExplorerList} from './explorer-list.ts';
import {createWorkspaceMemberTree} from './workspace/workspace-member-tree.ts';
import {legacyPathKey} from '../core/path-key.ts';

function compareEntries(a: any, b: any) {
    if (!!a.isDir !== !!b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN', {numeric: true, sensitivity: 'base'});
}

// 目录子项差量合并：复用已有节点对象，只有「结构」变化才返回 true。
// 纯内容修改（仅 mtime / size 变化）刻意不算变更 —— 文件树不需要为此重建 DOM，
// 否则 AI 连续编辑 / 文件监听事件会让整棵树不停闪烁。
export function mergeChildren(node: any, entries: any, truncated: any, dirMtimeValue: any) {
    const previous = new Map<string, any>((node.children || []).map((child: any) => [normalizePath(child.path), child]));
    let changed = false;
    const next = entries.map((entry: any) => {
        const key = normalizePath(entry.path);
        let child = previous.get(key);
        if (child) {
            previous.delete(key);
            if (child.name !== entry.name) {
                child.name = entry.name;
                changed = true;
            }
            child.mtime = entry.mtime || 0;
            child.size = entry.size || 0;
            if (!!child.isDir !== !!entry.isDir) {
                child.isDir = !!entry.isDir;
                child.expanded = false;
                child.children = [];
                child.loaded = !child.isDir;
                child.loading = false;
                child.error = '';
                child.truncated = false;
                child.loadPromise = null;
                child.refreshing = false;
                child.dirMtime = 0;
                changed = true;
            }
            return child;
        }
        changed = true;
        return {
            name: entry.name,
            path: entry.path,
            isDir: !!entry.isDir,
            root: false,
            expanded: false,
            loaded: !entry.isDir,
            loading: false,
            error: '',
            truncated: false,
            mtime: entry.mtime || 0,
            size: entry.size || 0,
            dirMtime: 0,
            children: [],
            loadPromise: null,
            refreshing: false,
        };
    });
    next.sort(compareEntries);
    if (!changed) {
        if (next.length !== node.children.length) changed = true;
        else if (next.some((child: any, index: any) => child !== node.children[index])) changed = true;
    }
    if (node.truncated !== !!truncated) changed = true;
    if (node.error) changed = true;
    node.children = next;
    node.truncated = !!truncated;
    node.dirMtime = dirMtimeValue || 0;
    node.loaded = true;
    node.error = '';
    if (!next.length && node.expanded) {
        node.expanded = false;
        changed = true;
    }
    return changed;
}

// verticalScrollFor 计算「把行滚进垂直视野」后的 scrollTop（对齐 IDEA：只垂直 reveal，横向滚动条不动）。
// 纯函数、可单测：rowTop/rowBottom 是行相对滚动容器内容区的偏移，viewTop/viewH 是当前可视区。
// 行完全可见返回当前 scrollTop；在上方则贴顶、在下方则贴底，与 scrollIntoView({block:'nearest'}) 等价。
export function verticalScrollFor(rowTop: any, rowBottom: any, viewTop: any, viewH: any) {
    if (viewH <= 0) return viewTop;
    if (rowTop < viewTop) return rowTop;
    if (rowBottom > viewTop + viewH) return rowBottom - viewH;
    return viewTop;
}

// walkForFilter：文件名过滤的全局扫描计划（纯异步逻辑，抽出供测试）。
// 背景：过滤原本只看已加载节点——树是懒加载的，从未展开过的目录永远搜不到。
// 过滤激活时按 BFS 把未加载目录逐层读进缓存，treeFilterHit 随缓存补全自然命中全局；
// 命中目录「按展开渲染」沿用 appendTreeRows 既有链路。读进来的缓存与手动展开共用同一套节点，
// 关掉过滤后展开这些目录零成本，不白读。
// load(node)：读一个目录并写回缓存，返回该目录的子节点数组（已加载 / 加载中的目录实现方
// 直接回缓存，不重复读盘）；skipDir(name)：返回 true 不深入（复用列表扫描与文件通知共用
// 的 LIST_SKIP_DIRS，.git / node_modules 等不进扫描预算）；isCancelled() 为真立即中止，
// 返回值按「未截断」作废。dirCap / depthCap / entryCap 任一触顶都置 truncated——
// 截断是「结果可能不完整」的信号，宿主负责提示，不静默丢弃。
export async function walkForFilter({roots, load, skipDir, dirCap, depthCap, entryCap, isCancelled}: any) {
    let visited = 0;
    let entries = 0;
    let truncated = false;
    const queue = (roots || []).filter(Boolean).map((node: any) => ({node, depth: 0}));
    while (queue.length) {
        if (isCancelled()) return {visited, truncated: false};
        if (visited >= dirCap || entries >= entryCap) {
            truncated = true;
            break;
        }
        const {node, depth} = queue.shift();
        visited++;
        const children = (await load(node)) || [];
        if (isCancelled()) return {visited, truncated: false};
        entries += children.length;
        // 深度到顶但该目录下还有可深入的子目录：如实标记结果不完整，而不是静默丢层
        let deeper = false;
        for (const child of children) {
            if (!child.isDir || skipDir(child.name)) continue;
            deeper = true;
            if (depth + 1 < depthCap) queue.push({node: child, depth: depth + 1});
        }
        if (deeper && depth + 1 >= depthCap) truncated = true;
    }
    return {visited, truncated};
}

// revealRowVertically 只调整容器的垂直滚动，保留 scrollLeft（打开文件不该挪动横向滚动条）。
function revealRowVertically(container: any, row: any) {
    if (!container || !row) return;
    const rowTop = row.offsetTop;
    const rowBottom = rowTop + row.offsetHeight;
    const next = verticalScrollFor(rowTop, rowBottom, container.scrollTop, container.clientHeight);
    if (next !== container.scrollTop) container.scrollTop = next;
}

export function createExplorer(options: any) {
    const {
        body, titleEl, refreshBtn, revealBtn, listBtn, treeBtn, filterBtn, onToggleFilter,
        readDir, dirMtime, openPath, openFolder, openFileDialog, isSupported,
        onModeChange, onContextMenu, onMove, canDrag,
        scratchRoot, workspaceMembers,
        // 插件文件树装饰（registerFileDecorator）：按路径求值 decorate(ctx) → {badge?, icon?}，
        // 宿主只把非空的徽标渲染进行尾徽标区，不改文件本体
        decoratorsFor: decoratorsForPath = () => [],
        readLimit = 1000, listReadLimit = 5000,
    } = options;
    // 列表扫描上限三常量随列表引擎迁入 explorer-list.js；忽略表与文件系统通知共用，留宿主
    // .cadt 是否跳过由 showCadDir 开关决定（默认显示），不写死在这张表——见 syncCadDirSkip。
    const LIST_SKIP_DIRS = new Set(['.git', 'node_modules', '.svn', '.hg', '__pycache__', '.idea', '.vs']);
    let showCadDir = true;
    let mode = 'tree';
    let modeControl: SegmentedControl | null = null;
    let visible = false;
    let explicitRoot: any = null;
    let activePath: any = null;
    let selection: any[] = [];
    let anchorPath: any = null;
    let cutPaths: any[] = [];
    let focused = false;
    let tree: any = null;
    let treeSeq = 0;
    let revealSeq = 0;
    let autoRefreshSeconds = -1;
    let autoRefreshTimer: ReturnType<typeof setTimeout> | 0 = 0;
    let autoRefreshBusy = false;
    // 监听刷新的调度状态（口径见 scheduleExternalRefresh 上方说明）
    const EXTERNAL_REFRESH_MS = 120;
    const EXTERNAL_REFRESH_MAX_MS = 1000;
    let externalTimer: ReturnType<typeof setTimeout> | 0 = 0;
    let externalOverflow = false;
    let externalFlushing = false;
    let externalDelay: number = EXTERNAL_REFRESH_MS;
    const externalDirs = new Set();
    let dragState: any = null;
    // 「临时草稿」固定节点（JetBrains 的 Scratches and Consoles 同款）：不在 tree.children 里，
    // 由 renderTree 单独追加在根节点之后；路径是真实的 <ws>/.cadt/scratch，loadNode 照常读盘。
    let scratchNode: any = null;
    const maps = dlmapTree(options);

    // ── 每根展开态快照（切换工作区时「跟离开时一样」）────────────────────────────
    // 树本身是懒加载（只有展开的层级才 readDir），所以切根的 IPC 成本只有根目录一层；
    // 真正丢的是**展开态与滚动位置**——切走再切回来，用户得重新一层层点开。
    // 这里按根记住展开过的目录路径，切回来时逐层恢复（每层仍是 readDir，不缓存目录内容：
    // 缓存条目要靠 mtime 校验，校验本身又是一次 IPC，省不下来；不校验则可能显示陈旧数据）。
    // 上限 16 个根（LRU）：够覆盖「常在几个工作区之间跳」，也不至于吃内存。
    const ROOT_SNAPSHOT_LIMIT = 16;
    const rootSnapshots = new Map(); // key(小写正斜杠) → {expanded: Set<string>, scrollTop: number}

    function rootKeyOf(path: any) {
        return legacyPathKey(path || '')
    }

    // 收集当前树里所有已展开目录的路径（含根）。scratch 固定节点不记：
    // 它是常驻节点，展开与否由草稿区自身逻辑决定。
    // 注意命名：本文件后面已有 `collectExpanded(node, out)`（按节点收集到数组，
    // refreshTreeSilently 用）。同作用域内同名 function 声明会**后者覆盖前者**，
    // 这次就踩了：saveRootSnapshot 调到的是那个两参版本 → 传 undefined → 返回 undefined
    // → `expanded.size` 抛 TypeError。所以这里叫 *Paths 以示区别。
    function collectExpandedPaths() {
        const out = new Set();
        if (!tree) return out;
        const walk = (node: any) => {
            if (!node || !node.isDir) return;
            if (node.expanded) out.add(node.path);
            for (const child of node.children || []) {
                if (child.isDir && child.expanded) walk(child);
            }
        };
        walk(tree);
        return out;
    }

    // 存下当前根的展开态 + 滚动位置。切根 / 刷新 / 关闭文件夹前调用。
    function saveRootSnapshot() {
        if (!tree || !tree.path) return;
        const key = rootKeyOf(tree.path);
        if (!key) return;
        const expanded = collectExpandedPaths();
        // 只有根展开、没有子目录：没什么可记的，删掉旧条目即可（避免积累无意义快照）
        const onlyRoot = expanded.size <= 1;
        if (onlyRoot) {
            rootSnapshots.delete(key);
            return;
        }
        rootSnapshots.delete(key); // 重新插入以刷新 LRU 顺序
        rootSnapshots.set(key, {
            expanded,
            scrollTop: body ? body.scrollTop : 0,
        });
        while (rootSnapshots.size > ROOT_SNAPSHOT_LIMIT) {
            const oldest = rootSnapshots.keys().next().value;
            rootSnapshots.delete(oldest);
        }
    }

    // 逐层恢复展开态：只走「快照里出现过的目录」这一条链，不为每个子目录都 readDir。
    // seq 与树代数绑定，中途换根就整体作废（同 revealActive 的守卫）。
    async function restoreRootSnapshot(paths: any, seq: any) {
        if (!tree || !paths || !paths.size) return;
        const rootKey = rootKeyOf(tree.path);
        // 把「待展开路径」按层剥：先展开根，再逐层向下；每层只展开本层命中前缀的节点。
        let frontier = [tree];
        let guard = 0;
        while (frontier.length && guard++ < 64) {
            const next: any[] = [];
            for (const node of frontier) {
                if (!node || !node.isDir) continue;
                await loadNode(node, seq);
                if (seq !== treeSeq) return; // 换根了：丢掉这次恢复
                node.expanded = true;
                for (const child of node.children || []) {
                    if (!child.isDir) continue;
                    const childKey = rootKeyOf(child.path);
                    // 有任一待展开路径以它为前缀（含自身）就继续往下
                    for (const p of paths) {
                        const pk = rootKeyOf(p);
                        if (pk === childKey || pk.startsWith(childKey + '/')) {
                            next.push(child);
                            break;
                        }
                    }
                }
            }
            frontier = next;
            if (frontier.length) renderTree();
        }
        if (seq !== treeSeq) return;
        renderTree();
        const snap = rootSnapshots.get(rootKey);
        if (snap && body && Number.isFinite(snap.scrollTop)) body.scrollTop = snap.scrollTop;
    }

    const secondary = workspaceMembers ? createWorkspaceMemberTree(workspaceMembers) : null;
    if (secondary) workspaceMembers.observe(() => renderTree());

    const canList = (name: any) => (typeof isSupported === 'function' ? isSupported(name) : true);

    // 扁平列表视图引擎（phase3 X1 拆出的同域兄弟模块）：树/列表共享的选择状态、渲染辅助与
    // options 经 deps 注入，let 状态一律 getter/setter 活引用（禁止值快照）。
    const listMod = createExplorerList({
        readDir, dirMtime, openPath, openFileDialog, onContextMenu, readLimit, listReadLimit, body,
        samePath, compareEntries, el, canList, skipDirs: LIST_SKIP_DIRS, listRootPath,
        parentDirOf: parentPath,
        getSelectionPaths: () => selection.filter((item: any) => item && item.path).map((item: any) => item.path),
        canDrag: () => (typeof canDrag === 'function' ? canDrag() : true),
        emptyState, statusRow, updateTitle, updateSelectionBoundaries, scrollToActive,
        selectionHas, selectRangeTo, toggleSelection, selectOnly, selectForContext,
        getMode: () => mode,
        getVisible: () => visible,
        getActivePath: () => activePath,
        getFocused: () => focused,
        getFilterText: () => filterText,
        getCutPaths: () => cutPaths,
        getSelection: () => selection,
        setSelection: (next) => { selection = next; },
        getAnchorPath: () => anchorPath,
        setAnchorPath: (next) => { anchorPath = next; },
    });
    const loadList: typeof listMod.loadList = (...args) => listMod.loadList(...args);
    const renderList: typeof listMod.renderList = (...args) => listMod.renderList(...args);
    const refreshListSilently: typeof listMod.refreshListSilently = (...args) => listMod.refreshListSilently(...args);
    const requestListReveal = () => listMod.requestListReveal();
    const getListState = () => listMod.getListState();
    const invalidateList = () => listMod.invalidateList();

    function treeRootPath() {
        if (explicitRoot) return explicitRoot;
        if (!activePath) return null;
        if (tree && isWithin(tree.path, activePath)) return tree.path;
        return parentPath(activePath);
    }

    function listRootPath() {
        // 打开了工作区就扫工作区下所有文件（含嵌套）；只开了单个文件则扫其所在目录及子文件夹
        if (explicitRoot) return explicitRoot;
        return activePath ? parentPath(activePath) : null;
    }

    // 树里是否显示应用自己的状态目录 .cadt（AI 记忆 / 日志 / 补丁 / 草稿都在里面）。
    // 默认显示（showCadDir=true）；关掉时只在工作区根这一层隐藏，草稿仍由下面的
    // 「临时草稿」固定节点单独承载。纯过滤逻辑抽到 visibleTreeEntries，供测试覆盖。
    function filterTreeEntries(node: any, entries: any) {
        return visibleTreeEntries(entries, !!(node && node.root), showCadDir);
    }

    // 草稿固定节点的路径：没打开工作区 / 调用方没提供时返回空串（节点不出现）
    function scratchRootPath() {
        return typeof scratchRoot === 'function' ? String(scratchRoot() || '') : '';
    }

    // ensureScratchNode：路径变了就重建（切工作区），否则复用同一个对象保住展开态
    function ensureScratchNode() {
        const dir = scratchRootPath();
        if (!dir) {
            scratchNode = null;
            return null;
        }
        if (scratchNode && samePath(scratchNode.path, dir)) return scratchNode;
        scratchNode = {
            name: '临时文件',
            path: dir,
            isDir: true,
            // root 语义 = 固定节点：不可拖拽、名字加粗（与工作区根同款）
            root: true,
            scratch: true,
            expanded: false,
            loaded: false,
            loading: false,
            error: '',
            truncated: false,
            dirMtime: 0,
            children: [],
            loadPromise: null,
            refreshing: false,
        };
        return scratchNode;
    }

    function currentRoot() {
        return mode === 'list' ? listRootPath() : treeRootPath();
    }

    function updateTitle() {
        const root = currentRoot();
        if (titleEl) {
            titleEl.textContent = root ? '项目' : '资源';
        }
        if (refreshBtn) refreshBtn.disabled = !root;
    }

    function updateModeButtons() {
        modeControl?.setValue(mode);
    }

    function emptyState(text: any, buttonText: any, action: any) {
        // 空态收编 core/empty-state.js：保留签名、内部委托，调用点零改动
        return renderEmptyState({
            icon: 'tray',
            title: text,
            action: buttonText && action ? {label: buttonText, onClick: action} : undefined,
        });
    }

    function statusRow(text: any, isError?: any) {
        const row = el('div', 'sb-row sb-tree-row sb-status' + (isError ? ' error' : ''));
        row.appendChild(el('span', 'sb-chev'));
        row.appendChild(el('span', 'sb-icon'));
        row.appendChild(el('span', 'sb-name', text));
        return row;
    }

    function clearDropHighlight() {
        for (const row of body.querySelectorAll('.sb-row.drop-target')) row.classList.remove('drop-target');
    }

    function clearDragState() {
        clearDropHighlight();
        for (const row of body.querySelectorAll('.sb-row.dragging')) row.classList.remove('dragging');
        dragState = null;
    }

    function dropAllowed(node: any) {
        if (!dragState || !dragState.items.length || !node || !node.isDir) return false;
        const dest = node.path;
        const items = dragState.items;
        if (items.some((item: any) => samePath(item.path, dest))) return false;
        if (items.some((item: any) => item.isDir && isWithin(item.path, dest))) return false;
        // 全部都已经在该目录里，没必要高亮
        if (items.every((item: any) => samePath(parentPath(item.path), dest))) return false;
        return true;
    }

    // ---- 文件名即时过滤：只过滤已加载节点，命中目录自动按展开渲染 ----
    let filterText = '';

    function treeFilterHit(node: any) {
        if (!filterText) return true;
        const name = String(node.name || '').toLowerCase();
        if (name.includes(filterText)) return true;
        if (node.isDir && Array.isArray(node.children)) {
            return node.children.some((child: any) => treeFilterHit(child));
        }
        return false;
    }

    function setFilter(text: any) {
        const next = String(text || '').trim().toLowerCase();
        if (next === filterText) return;
        filterText = next;
        if (mode === 'tree') {
            renderTree();
            // 清空过滤时这里不会启动（!filterText 早退），在途扫描经 isCancelled 自行中止；
            // 输入新词则后台补读未加载目录，让过滤命中全局而不是只搜已展开的层级
            kickFilterScan();
        } else {
            renderList();
        }
    }

    // ---- 过滤的全局扫描：计划逻辑见导出的 walkForFilter ----
    const FILTER_DIR_CAP = 400;    // 最多遍历的目录数（与列表扫描 LIST_DIR_LIMIT 同量级）
    const FILTER_DEPTH_CAP = 12;   // 嵌套深度上限（与列表扫描一致）
    const FILTER_ENTRY_CAP = 8000; // 扫描期间读入的条目总数上限（防超大仓库吃内存）
    let filterScanRunning = false;
    let filterScanTruncated = false;

    async function filterLoadNode(node: any) {
        if (!node.isDir) return [];
        if (node.loadPromise) {
            await node.loadPromise.catch(() => {}); // 尽力而为：读盘错误已由 loadNode 记到节点上（渲染为「无法读取」行）
        } else if (!node.loaded) {
            // seq=null：loadNode 完成后照常重渲染，扫描命中随读随出
            await loadNode(node, null);
        }
        return node.children || [];
    }

    // kickFilterScan：过滤激活时后台补读未加载目录。已在跑就不重复起（在途扫描不感知
    // 关键词变化也无妨——它按缓存推进，新词的命中由每次重渲染判定）；换根 / 清空过滤 /
    // 切列表模式经 isCancelled 中止。
    function kickFilterScan() {
        if (filterScanRunning || !tree || !filterText || mode !== 'tree') return;
        filterScanRunning = true;
        filterScanTruncated = false;
        const seq = treeSeq;
        const cancelled = () => seq !== treeSeq || !filterText || mode !== 'tree' || !tree;
        walkForFilter({
            roots: [tree, ensureScratchNode()],
            load: filterLoadNode,
            skipDir: (name: any) => LIST_SKIP_DIRS.has(String(name || '').toLowerCase()),
            dirCap: FILTER_DIR_CAP,
            depthCap: FILTER_DEPTH_CAP,
            entryCap: FILTER_ENTRY_CAP,
            isCancelled: cancelled,
        }).then((result: any) => {
            if (!cancelled()) filterScanTruncated = !!(result && result.truncated);
        }).catch(() => {
            // 尽力而为路径：读盘错误已由 loadNode 记到对应节点上，扫描本身没有可恢复的错误
        }).finally(() => {
            filterScanRunning = false;
            if (seq === treeSeq && filterText && mode === 'tree') renderTree();
        });
    }

    function isEmptyDirNode(node: any) {
        return !!(node && node.isDir && node.loaded && !node.loading && !node.error &&
            !node.truncated && Array.isArray(node.children) && node.children.length === 0);
    }

    function treeRow(node: any) {
        const row = el('div', 'sb-row sb-tree-row' + (node.root ? ' sb-root' : '') +
            (node.isDir ? ' sb-dir' : '') + (samePath(node.path, activePath) ? ' current' : '') +
            (selectionHas(node.path) ? ' selected' : '') +
            (samePath(node.path, anchorPath) ? ' anchor' : '') +
            (cutPaths.some((path: any) => samePath(node.path, path)) ? ' cut' : ''));
        row.dataset.path = node.path;
        row.dataset.dir = node.isDir ? '1' : '0';
        // 外部拖放落点（shell/file-drop-router.js）：整块文件面板是 files 落点，
        // 行级再给「复制到哪」——目录行就是自己，文件行落到它的父目录（按用户裁定）。
        row.dataset.fileDropTarget = 'files';
        row.dataset.dropDir = node.isDir ? node.path : parentPath(node.path);
        row.tabIndex = -1;
        const emptyDir = isEmptyDirNode(node);
        const chev = emptyDir
            ? el('span', 'sb-chev-spacer')
            : el('span', 'sb-chev' + (node.isDir && node.expanded ? ' open' : ''));
        if (node.isDir && !emptyDir) {
            chev.innerHTML = ICONS.chevron;
            // 不给 tooltip：箭头方向已经把「展开 / 收起」说完了，鼠标在树里移动时冒泡只会烦人
        }
        let icon;
        if (node.isDir) {
            icon = el('span', 'sb-icon sb-dir-icon');
            // 临时文件固定节点用 JetBrains 同款 scratch 图标（横线 + 蓝色时钟徽标），不与普通目录混
            icon.innerHTML = node.scratch ? ICONS.scratch : ICONS.folder;
        } else {
            icon = createFileIcon(node.name, 'sb-icon');
        }
        const name = el('span', 'sb-name', node.name);
        row.append(chev, icon, name);
        // 插件文件树装饰（registerFileDecorator）：徽标按路径求值，抛错 / 非对象跳过；
        // decorate 返回 {badge?, icon?}——徽标渲染成行尾小徽标，icon 覆盖文件图标
        try {
            const hits = decoratorsForPath(node.path, {workspace: String(treeRootPath() || ''), origin: 'command'});
            for (const hit of hits) {
                if (hit && hit.badge != null && String(hit.badge)) {
                    row.appendChild(el('span', 'sb-deco-badge', String(hit.badge)));
                }
            }
            // 装饰求值失败（插件 decorate 抛错）已在消费层跳过，这里兜宿主侧意外；装饰是纯视觉增强
        } catch (e) {}
        row.addEventListener('click', (e: any) => {
            row.focus({preventScroll: true});
            const onChevron = node.isDir && e.target && e.target.closest ? e.target.closest('.sb-chev') : null;
            if (onChevron) {
                // 连点箭头每次都即时 toggle：不再用 e.detail>1 吞掉双击窗口内的点击
                // （浏览器双击间隔 ~500ms，会让快速连续展开/收起明显不跟手）。
                if (!selectionHas(node.path)) selectOnly(node);
                toggleNode(node);
                return;
            }
            if (e.shiftKey) {
                selectRangeTo(node, e.ctrlKey || e.metaKey);
                return;
            }
            if (e.ctrlKey || e.metaKey) toggleSelection(node);
            else selectOnly(node);
        });
        row.addEventListener('dblclick', (e: any) => {
            e.preventDefault();
            e.stopPropagation();
            if (e.target && e.target.closest && e.target.closest('.sb-chev')) return;
            if (e.ctrlKey || e.metaKey || e.shiftKey) return;
            if (node.isDir) toggleNode(node);
            else if (typeof openPath === 'function') openPath(node.path);
        });
        row.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            selectForContext(node);
            if (typeof onContextMenu === 'function') {
                onContextMenu({kind: 'tree', name: node.name, path: node.path, isDir: node.isDir, isRoot: !!node.root, scratch: !!node.scratch}, e.clientX, e.clientY, node);
            }
        });
        row.draggable = !node.root;
        row.addEventListener('dragstart', (e: any) => {
            if (node.root || (typeof canDrag === 'function' && !canDrag())) {
                e.preventDefault();
                return;
            }
            if (!selectionHas(node.path)) selectOnly(node);
            const items = selection.filter((item: any) => item && item.path).map((item: any) => ({...item}));
            if (!items.length) {
                e.preventDefault();
                return;
            }
            dragState = {items};
            row.classList.add('dragging');
            try {
                e.dataTransfer.effectAllowed = 'copyMove';
                // text/plain 留给文件树内部移动；自定义 MIME 是「本应用文件树拖出的文件」的精确标记，
                // 落点（编辑区 / AI 面板 / 数据库面板）据此显示遮罩并走 dropRouter，不会误伤编辑器选中文本拖拽。
                e.dataTransfer.setData('text/plain', items.map((item: any) => item.path).join('\n'));
                e.dataTransfer.setData(INTERNAL_PATHS_MIME, encodeDropPaths(items.map((item: any) => item.path)));
            } catch (err) {}
        });
        row.addEventListener('dragend', clearDragState);
        row.addEventListener('dragover', (e: any) => {
            // 外部文件拖入由 Wails runtime + data-file-drop-target 处理（高亮由 CSS 类
            // file-drop-target-active 给出），这里只接内部拖拽的移动语义。
            if (e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files')) return;
            if (!dropAllowed(node)) return;
            e.preventDefault();
            e.stopPropagation();
            try { e.dataTransfer.dropEffect = 'move'; } catch (err) {}
            clearDropHighlight();
            row.classList.add('drop-target');
        });
        row.addEventListener('dragleave', (e: any) => {
            if (!row.contains(e.relatedTarget)) row.classList.remove('drop-target');
        });
        row.addEventListener('drop', (e) => {
            // 外部文件拖入不走这里：Wails runtime 已 preventDefault 并交给 Go 解析路径，
            // 落点路由在 shell/file-drop-router.js（行上的 data-drop-dir 由 treeRow 标注）。
            if (e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files')) return;
            if (!dropAllowed(node)) return;
            e.preventDefault();
            e.stopPropagation();
            const items = dragState.items.map((item: any) => ({...item}));
            const destDir = node.path;
            clearDragState();
            if (typeof onMove === 'function') onMove(items, destDir);
        });
        return row;
    }

    function appendTreeRows(node: any, parent: any) {
        parent.appendChild(treeRow(node));
        if (!node.isDir || isEmptyDirNode(node)) return;
        // 过滤时：命中后代的目录按展开渲染（不改节点自身的折叠状态）
        const expandForFilter = !!filterText && (node.children || []).some((child: any) => treeFilterHit(child));
        if (!node.expanded && !expandForFilter) return;
        const box = el('div', 'sb-children');
        if (node.loading) {
            // 首次加载（还没有任何子行）不渲染「加载中…」占位行：本地目录毫秒级完成，
            // 而读出来是空目录时占位行「出现又消失」会让高度闪一下。
            // 重载已有目录时子行还在原位，占位行照旧显示进度。
            if (node.children.length) box.appendChild(statusRow('加载中…'));
        } else if (node.error) {
            box.appendChild(statusRow('无法读取：' + node.error, true));
        } else {
            const children = filterText
                ? (node.children || []).filter((child: any) => treeFilterHit(child))
                : (node.children || []);
            for (const child of children) appendTreeRows(child, box);
            if (!children.length && filterText) box.appendChild(statusRow('无匹配文件'));
            if (node.truncated) box.appendChild(statusRow('仅显示前 ' + readLimit + ' 项'));
        }
        parent.appendChild(box);
    }

    function scrollToActive() {
        requestAnimationFrame(() => {
            const row = body.querySelector('.sb-row.current');
            if (row) revealRowVertically(body, row);
        });
    }

    function renderTree(scroll?: any) {
        if (!visible || mode !== 'tree') return;
        const prevTop = body.scrollTop;
        body.textContent = '';
        if (!tree) {
            secondary?.setProfile();
            body.appendChild(emptyState('未打开工作区', '打开文件夹…', () => {
                if (typeof openFolder === 'function') openFolder();
            }));
            updateTitle();
            return;
        }
        const frag = document.createDocumentFragment();
        appendTreeRows(tree, frag);
        if (secondary) {
            secondary.setProfile(filterText || !explicitRoot ? undefined : workspaceMembers.profileFor(explicitRoot));
            if (secondary.element.childElementCount) frag.appendChild(secondary.element);
        }
        // 草稿固定节点跟在工作区根之后（JetBrains 把 Scratches 放在项目节点下方同一层）
        const sn = ensureScratchNode();
        if (sn) appendTreeRows(sn, frag);
        if(explicitRoot && options.backend) frag.append(maps(explicitRoot,filterText,activePath));
        // 全局扫描的状态行放最后（不打断树结构）：进行中提示还在推进；截断提示结果可能不完整
        if (filterText && (filterScanRunning || filterScanTruncated)) {
            frag.appendChild(statusRow(filterScanRunning ? '正在扫描全部目录…' : '已达扫描上限，结果可能不完整'));
        }
        body.appendChild(frag);
        body.scrollTop = prevTop;
        updateTitle();
        updateSelectionBoundaries();
        if (focused) {
            const row = body.querySelector('.sb-row.anchor') || body.querySelector('.sb-row.selected');
            if (row) row.focus({preventScroll: true});
        }
        if (scroll) scrollToActive();
    }

    async function loadNode(node: any, seq: any) {
        if (!node || !node.isDir || node.loaded) return true;
        if (node.loadPromise) return node.loadPromise;
        node.loading = true;
        if (mode === 'tree') renderTree();
        node.loadPromise = (async () => {
            try {
                if (typeof readDir !== 'function') throw new Error('后端不支持目录读取');
                const result = await readDir(node.path, readLimit);
                if (seq != null && seq !== treeSeq) return false;
                const entries = (result && result.entries) || [];
                node.children = filterTreeEntries(node, entries).map((entry: any) => ({
                    name: entry.name,
                    path: entry.path,
                    isDir: !!entry.isDir,
                    root: false,
                    expanded: false,
                    loaded: !entry.isDir,
                    loading: false,
                    error: '',
                    truncated: false,
                    mtime: entry.mtime || 0,
                    size: entry.size || 0,
                    children: [],
                    loadPromise: null,
                    refreshing: false,
                })).sort(compareEntries);
                node.truncated = !!(result && result.truncated);
                node.dirMtime = (result && result.mtime) || 0;
                node.loaded = true;
                node.error = '';
                if (!node.children.length) node.expanded = false;
            } catch (e) {
                const message = String(((e as Error)?.message) || e);
                // scratch 目录首次不存在是正常初始状态：当作空目录，不显示 GetFileAttributesEx 错误。
                // 新建草稿后 refreshScratch 会重读出真实文件。
                if (node.scratch && isMissingDirError(message)) {
                    node.children = [];
                    node.error = '';
                    node.loaded = true;
                    node.expanded = false;
                } else {
                    node.error = message;
                    node.loaded = true;
                }
            } finally {
                node.loading = false;
                node.loadPromise = null;
                if (seq == null || seq === treeSeq) renderTree();
            }
            return true;
        })();
        return node.loadPromise;
    }

    function resetTree() {
        treeSeq++;
        revealSeq++;
        const root = treeRootPath();
        if (selection.length) {
            selection = selection.filter((item: any) => !!root && isWithin(root, item.path));
            if (!selection.some((item: any) => samePath(item.path, anchorPath))) {
                anchorPath = selection.length ? selection[selection.length - 1].path : null;
            }
        }
        if (!root) {
            tree = null;
            return;
        }
        tree = {
            name: baseName(root) || root,
            path: root,
            isDir: true,
            root: true,
            expanded: true,
            loaded: false,
            loading: false,
            error: '',
            truncated: false,
            dirMtime: 0,
            children: [],
            loadPromise: null,
            refreshing: false,
        };
        loadNode(tree, treeSeq);
    }

    function ensureTree() {
        const root = treeRootPath();
        if (!root) {
            if (tree) {
                tree = null;
                treeSeq++;
                revealSeq++;
            }
            return;
        }
        if (!tree || !samePath(tree.path, root)) resetTree();
    }

    function updateActiveHighlight() {
        for (const row of body.querySelectorAll('.sb-row[data-path]')) {
            row.classList.toggle('current', samePath(row.dataset.path, activePath));
        }
    }

    function normalizeSelectionItem(item: any) {
        if (!item || !item.path) return null;
        return {path: item.path, name: item.name || baseName(item.path), isDir: !!item.isDir};
    }

    function selectionHas(path: any) {
        return selection.some((item: any) => samePath(item.path, path));
    }

    function setSelection(items: any, anchor: any) {
        const next: any[] = [];
        for (const item of items || []) {
            const entry = normalizeSelectionItem(item);
            if (!entry || next.some((existing: any) => samePath(existing.path, entry.path))) continue;
            next.push(entry);
        }
        selection = next;
        const anchorHit = anchor && next.some((item: any) => samePath(item.path, anchor));
        anchorPath = anchorHit ? anchor : (next.length ? next[next.length - 1].path : null);
        updateSelectionHighlight();
    }

    function selectOnly(node: any) {
        focused = true;
        if (!node || !node.path) {
            setSelection([], null);
            return;
        }
        setSelection([node], node.path);
    }

    function toggleSelection(node: any) {
        focused = true;
        if (!node || !node.path) return;
        const index = selection.findIndex((item: any) => samePath(item.path, node.path));
        if (index >= 0) {
            selection.splice(index, 1);
            anchorPath = selection.length ? selection[selection.length - 1].path : null;
        } else {
            selection.push(normalizeSelectionItem(node));
            anchorPath = node.path;
        }
        updateSelectionHighlight();
    }

    function selectForContext(node: any) {
        focused = true;
        if (!node || !node.path) return;
        if (!selectionHas(node.path)) {
            setSelection([node], node.path);
            return;
        }
        anchorPath = node.path;
        updateSelectionHighlight();
    }

    function selectRangeTo(node: any, additive: any) {
        focused = true;
        if (!node || !node.path) return;
        const rows = [...body.querySelectorAll('.sb-row[data-path]')];
        const targetIndex = rows.findIndex((row: any) => samePath(row.dataset.path, node.path));
        const anchorIndex = anchorPath ? rows.findIndex((row: any) => samePath(row.dataset.path, anchorPath)) : -1;
        if (targetIndex < 0 || anchorIndex < 0) {
            selectOnly(node);
            return;
        }
        const start = Math.min(anchorIndex, targetIndex);
        const end = Math.max(anchorIndex, targetIndex);
        const range = rows.slice(start, end + 1).map((row: any) => ({
            path: row.dataset.path,
            name: row.querySelector('.sb-name') ? row.querySelector('.sb-name').textContent : baseName(row.dataset.path),
            isDir: row.dataset.dir === '1',
        }));
        setSelection(additive ? [...selection, ...range] : range, anchorPath);
    }

    function updateSelectionBoundaries() {
        const rows = [...body.querySelectorAll('.sb-row')];
        for (const row of rows) row.classList.remove('sel-first', 'sel-last');
        let index = 0;
        while (index < rows.length) {
            if (!rows[index].classList.contains('selected')) {
                index++;
                continue;
            }
            const start = index;
            while (index + 1 < rows.length && rows[index + 1].classList.contains('selected')) index++;
            rows[start].classList.add('sel-first');
            rows[index].classList.add('sel-last');
            index++;
        }
    }

    function updateSelectionHighlight() {
        for (const row of body.querySelectorAll('.sb-row[data-path]')) {
            row.classList.toggle('selected', selectionHas(row.dataset.path));
            row.classList.toggle('anchor', samePath(row.dataset.path, anchorPath));
        }
        updateSelectionBoundaries();
    }

    function updateCutHighlight() {
        for (const row of body.querySelectorAll('.sb-row[data-path]')) {
            row.classList.toggle('cut', cutPaths.some((path: any) => samePath(row.dataset.path, path)));
        }
    }

    function setCutPaths(paths: any) {
        cutPaths = (paths || []).filter(Boolean);
        updateCutHighlight();
    }

    function setCutPath(path: any) {
        setCutPaths(path ? [path] : []);
    }

    function selectPath(path: any, isDir: any) {
        if (!path) {
            setSelection([], null);
            return;
        }
        setSelection([{path, name: baseName(path), isDir: !!isDir}], path);
        const row = body.querySelector('.sb-row.selected');
        if (row) revealRowVertically(body, row);
    }

    function selectPaths(items: any) {
        setSelection(items, items && items.length ? items[items.length - 1].path : null);
        const row = body.querySelector('.sb-row.anchor') || body.querySelector('.sb-row.selected');
        if (row) revealRowVertically(body, row);
    }

    async function revealActive() {
        if (!tree || !activePath) return;
        const seq = ++revealSeq;
        // 草稿落在 .cadt/scratch（树里已隐藏 .cadt）：展开固定节点即可，不必走子树逐层展开
        const sn = ensureScratchNode();
        if (sn && isWithin(sn.path, activePath)) {
            sn.expanded = true;
            await loadNode(sn, treeSeq);
            if (seq !== revealSeq) return;
            renderTree(true);
            return;
        }
        if (!isWithin(tree.path, activePath)) return;
        let node = tree;
        node.expanded = true;
        while (node && node.isDir) {
            await loadNode(node, treeSeq);
            if (seq !== revealSeq) return;
            if (samePath(node.path, parentPath(activePath))) break;
            const next = node.children.find((child: any) => child.isDir && isWithin(child.path, activePath));
            if (!next) break;
            next.expanded = true;
            node = next;
        }
        if (seq !== revealSeq) return;
        renderTree(true);
    }

    // 展开到指定路径并选中（app_control reveal_in_explorer）：与跟随活动文件同一条展开链，
    // 目标可以是文件或目录；不在根内返回 false（调用方给错误）。
    // 沿途逐层**强制重读**（而不是整树重建）：新建的文件/目录也要能被找到，
    // 同时其它已展开目录与滚动位置保持不变。
    async function revealPath(targetPath: any) {
        const target = String(targetPath || '');
        if (!target) return false;
        ensureTree();
        // 草稿路径：.cadt 已从树里隐藏，改由「临时草稿」固定节点承载
        const sn = ensureScratchNode();
        if (sn && isWithin(sn.path, target)) {
            const seq = ++revealSeq;
            sn.expanded = true;
            if (!sn.loaded) await loadNode(sn, treeSeq);
            else await refreshNodeChildren(sn, true);
            if (seq !== revealSeq) return false;
            renderTree(true);
            selectPath(target, false);
            return true;
        }
        if (!tree || !isWithin(tree.path, target)) return false;
        const seq = ++revealSeq;
        let node = tree;
        node.expanded = true;
        while (node && node.isDir) {
            if (!node.loaded) await loadNode(node, treeSeq);
            else if (node.loadPromise) await node.loadPromise;
            else await refreshNodeChildren(node, true);
            if (seq !== revealSeq) return false;
            if (samePath(node.path, target) || samePath(node.path, parentPath(target))) break;
            const next = node.children.find((child: any) => child.isDir && isWithin(child.path, target));
            if (!next) break;
            next.expanded = true;
            node = next;
        }
        if (seq !== revealSeq) return false;
        renderTree(true);
        selectPath(target, false);
        return true;
    }

    function setMode(next: any, notify: any = true) {
        if (next !== 'tree' && next !== 'list') return;
        const changed = mode !== next;
        if (changed) {
            selection = [];
            anchorPath = null;
        }
        mode = next;
        secondary?.setWatching(visible && mode === 'tree');
        updateModeButtons();
        if (changed && notify && typeof onModeChange === 'function') onModeChange(mode);
        if (!visible) return;
        if (mode === 'list') {
            requestListReveal();
            loadList(false);
        } else {
            ensureTree();
            renderTree();
            revealActive();
            // 列表模式期间在途扫描已被中止：切回树模式且过滤还开着就重新补扫
            if (filterText) kickFilterScan();
        }
    }

    function setVisible(next: any) {
        const want = !!next;
        if (visible === want) return;
        visible = want;
        secondary?.setWatching(visible && mode === 'tree');
        if (!visible) {
            focused = false;
            clearTimeout(autoRefreshTimer);
            autoRefreshTimer = 0;
            return;
        }
        if (mode === 'list') {
            requestListReveal();
            loadList(false);
        } else {
            ensureTree();
            renderTree();
            revealActive();
        }
        scheduleAutoRefresh(0);
    }

    function setRoot(path: any) {
        // 同根短路：树已经是这个根就直接返回。以前无条件 tree = null 会把整棵树丢掉重建
        // （展开态、滚动位置全没），切会话时同一仓库反复 setRoot 就是白扔一次。
        const nextRoot = path || null;
        if (tree && tree.path && nextRoot && samePath(tree.path, nextRoot)) {
            explicitRoot = nextRoot;
            if (visible && mode === 'tree') { ensureTree(); renderTree(); revealActive(); }
            else updateTitle();
            return;
        }
        // 切走前存下旧根的展开态（切回来时还原）
        saveRootSnapshot();
        secondary?.setProfile();
        explicitRoot = nextRoot;
        if(options.backend)maps(nextRoot||'','','');
        tree = null;
        selection = [];
        anchorPath = null;
        filterText = '';
        treeSeq++;
        revealSeq++;
        if (visible && mode === 'tree') {
            ensureTree();
            renderTree();
            revealActive();
            // 切到曾经展开过的根：逐层还原它的展开态（不阻塞调用方，失败就当没快照）
            const snap = nextRoot ? rootSnapshots.get(rootKeyOf(nextRoot)) : null;
            if (snap && snap.expanded.size > 1) {
                const seq = treeSeq;
                Promise.resolve(restoreRootSnapshot(snap.expanded, seq)).catch(() => {});
            }
        } else {
            updateTitle();
        }
    }

    function setActive(path: any, opts: any = {}) {
        activePath = path || null;
        if (!visible) return;
        // reveal 默认 true：显式要求「把当前文件摆到眼前」的调用（显示侧栏 / 切工作区）才滚动；
        // 切换标签页传 false —— 对齐 JetBrains，切标签不动文件树的展开态与滚动位置。
        const reveal = opts.reveal !== false;
        if (mode === 'list') {
            if (reveal) requestListReveal();
            const root = listRootPath();
            if (selection.length) {
                selection = selection.filter((item: any) => root && samePath(parentPath(item.path), root));
                if (!selection.some((item: any) => samePath(item.path, anchorPath))) {
                    anchorPath = selection.length ? selection[selection.length - 1].path : null;
                }
            }
            loadList(false);
        } else {
            const prevRoot = tree ? tree.path : null;
            ensureTree();
            if (!tree) {
                renderTree();
            } else if (!prevRoot || !samePath(prevRoot, tree.path)) {
                renderTree();
                if (reveal) revealActive();
            } else {
                updateActiveHighlight();
                if (reveal) revealActive();
            }
            updateTitle();
        }
    }

    // 宿主入口（侧栏「定位当前文件」按钮 / AI reveal_in_explorer）：展开到活动文件并滚进视野
    function revealActiveFile() {
        if (!activePath) return false;
        if (mode === 'list') {
            requestListReveal();
            loadList(false);
            return true;
        }
        ensureTree();
        if (!tree) return false;
        revealActive();
        return true;
    }

    function refresh() {
        if (!visible) return;
        if (mode === 'list') {
            loadList(true);
        } else {
            // 用户显式刷新：记住展开态再重建，刷完还原（否则点一下刷新，展开的目录全收起来）
            saveRootSnapshot();
            const keepRoot = tree && tree.path ? tree.path : '';
            tree = null;
            treeSeq++;
            revealSeq++;
            ensureTree();
            renderTree();
            // 显式刷新把树清空重建（全部回到未加载态）：过滤还开着就重新补扫，否则过滤结果只剩根
            if (filterText) kickFilterScan();
            // 用户显式刷新：草稿固定节点也重读一遍（它不在 tree 子树里，不会随之重建）
            maps.refresh();
            if (scratchNode) {
                if (scratchNode.expanded) refreshScratch({expand: true});
                else scratchNode.loaded = false;
            }
            revealActive();
            const snap = keepRoot ? rootSnapshots.get(rootKeyOf(keepRoot)) : null;
            if (snap && snap.expanded.size > 1) {
                const seq = treeSeq;
                Promise.resolve(restoreRootSnapshot(snap.expanded, seq)).catch(() => {});
            }
        }
        scheduleAutoRefresh();
    }

    function isNodeAttached(node: any) {
        if (!tree || !node) return false;
        // 草稿固定节点不在 tree 子树里，但它自身就是当前挂载的那个对象
        if (scratchNode && node === scratchNode) return true;
        if (samePath(tree.path, node.path)) return tree === node;
        return findLoadedNode(tree, node.path) === node;
    }

    function collectExpanded(node: any, out: any) {
        if (!node || !node.isDir) return;
        if (node.expanded && node.loaded) out.push(node);
        for (const child of node.children || []) collectExpanded(child, out);
    }

    async function refreshNodeChildren(node: any, force?: any) {
        if (!node || !node.isDir || node.loading || node.loadPromise || node.refreshing) return false;
        node.refreshing = true;
        const path = node.path;
        try {
            if (typeof readDir !== 'function') return false;
            if (!force && node.dirMtime && typeof dirMtime === 'function') {
                try {
                    const current = await dirMtime(path);
                    if (current && Number(current) === node.dirMtime) return false;
                } catch (e) {}
                if (!isNodeAttached(node) || node.loading || node.loadPromise || !samePath(node.path, path)) return false;
            }
            const result = await readDir(path, readLimit);
            if (!isNodeAttached(node) || node.loading || node.loadPromise || !samePath(node.path, path)) return false;
            return mergeChildren(node, filterTreeEntries(node, (result && result.entries) || []), !!(result && result.truncated), result && result.mtime);
        } catch (e) {
            if (!isNodeAttached(node) || (node.children && node.children.length && !node.root)) return false;
            const message = String(((e as Error)?.message) || e);
            if (node.error !== message) {
                node.error = message;
                return true;
            }
            return false;
        } finally {
            node.refreshing = false;
        }
    }

    async function refreshTreeSilently() {
        if (!tree) return;
        const targets: any[] = [];
        collectExpanded(tree, targets);
        // 草稿固定节点不在 tree 子树里，展开时也要跟着定时刷新（草稿可能被 AI / 外部编辑器改）
        if (scratchNode && scratchNode.expanded) targets.push(scratchNode);
        const visiblePaths = new Set();
        for (const row of body.querySelectorAll('.sb-row[data-path][data-dir="1"]')) {
            visiblePaths.add(normalizePath(row.dataset.path));
        }
        let changed = false;
        for (const node of targets) {
            if (!isNodeAttached(node) || !node.expanded) continue;
            // 视野外的展开目录无需每轮校验：用户的注意力与可见性一致，IDE 通行做法
            if (visiblePaths.size && !visiblePaths.has(normalizePath(node.path))) continue;
            if (await refreshNodeChildren(node)) changed = true;
        }
        if (changed && visible && mode === 'tree') renderTree();
    }

    function scheduleAutoRefresh(delay?: any) {
        clearTimeout(autoRefreshTimer);
        autoRefreshTimer = 0;
        if (!(autoRefreshSeconds > 0) || !visible) return;
        const wait = typeof delay === 'number' ? delay : autoRefreshSeconds * 1000;
        autoRefreshTimer = setTimeout(runAutoRefresh, Math.max(0, wait));
    }

    // ---- 文件系统通知：按变化目录局部刷新，溢出时全量就地刷新 ----
    //
    // 刷新风暴的三条纪律（内置终端 git clone 把文件树卡死的实录）：
    // ① 单飞：同一时刻只有一轮刷新在飞；飞行期间再来的事件不并发、也不丢，收尾后补跑一轮。
    // ② 跟不上就退避：一轮收尾时还压着没处理的事件，下一轮的防抖翻倍（封顶 1s），且不低于
    //    「这一轮耗时 × 2」——整树重绘一次 300ms 的大树不该 120ms 就重绘一回（界面线程
    //    被占满，连终端都卡）；收尾时没有积压就回到基础间隔，零星改动不受影响。
    // ③ 溢出不清空：内核丢事件后改成就地重读已展开目录（refreshExpandedInPlace），
    //    不再 tree = null 整树重建——重建会先把树清成空根，连续溢出时上一轮还没读完
    //    就被下一轮作废（treeSeq++），树就一直是空的。

    function scheduleExternalRefresh() {
        if (externalTimer) return;
        externalTimer = setTimeout(flushExternalChanges, externalDelay);
    }

    async function flushExternalChanges() {
        externalTimer = 0;
        if (externalFlushing) return;
        externalFlushing = true;
        const started = Date.now();
        try {
            await applyExternalChanges();
        } finally {
            externalFlushing = false;
            if (externalDirs.size || externalOverflow) {
                externalDelay = Math.min(EXTERNAL_REFRESH_MAX_MS,
                    Math.max(EXTERNAL_REFRESH_MS, externalDelay * 2, (Date.now() - started) * 2));
                // 飞行期间攒下的标脏目录 / 溢出标记 / 没刷成的目录：接着排下一轮
                scheduleExternalRefresh();
            } else {
                externalDelay = EXTERNAL_REFRESH_MS;
            }
        }
    }

    // 一轮刷新的本体：标脏目录逐个重读，溢出则全量就地刷新。早退由外层统一收尾。
    async function applyExternalChanges() {
        const dirs = new Set(externalDirs);
        externalDirs.clear();
        const overflow = externalOverflow;
        externalOverflow = false;
        if (!tree) {
            const hasChanges = dirs.size || overflow;
            // 差量刷新：内容没变就不重渲染，避免列表闪烁与滚动位置丢失
            if (hasChanges && mode === 'list' && visible && getListState().root) await refreshListSilently();
            return;
        }
        if (overflow) {
            await refreshExpandedInPlace();
            if (mode === 'list' && visible && getListState().root) await refreshListSilently();
            return;
        }
        // 这一轮重读还没回来的目录：这一笔记着下轮再刷，直接跳过就等于把这次变化丢了
        // （树会停在旧内容，直到下一次事件或手动刷新）
        const retry: any[] = [];
        const nodes: any[] = [];
        for (const dir of dirs) {
            const node = findLoadedNode(tree, dir);
            if (node && node.isDir) nodes.push(node);
            else if (scratchNode && samePath(scratchNode.path, dir)) nodes.push(scratchNode);
        }
        const listRoot = mode === 'list' ? listRootPath() : null;
        // 只关心扫描范围内（含嵌套）的变化；父目录的事件不再触发整个列表重载
        const listHit = !!listRoot && [...dirs].some((dir: any) => isWithin(listRoot, dir));
        let changed = false;
        await Promise.all(nodes.map(async (node: any) => {
            if (!isNodeAttached(node)) return;
            if (node.expanded || node.root) {
                if (node.loading || node.loadPromise || node.refreshing) {
                    retry.push(node.path);
                    return;
                }
                if (await refreshNodeChildren(node, true)) changed = true;
            } else {
                // 收起状态下不读盘，等下次展开时重新加载
                node.loaded = false;
                node.children = [];
                node.dirMtime = 0;
            }
        }));
        for (const path of retry) externalDirs.add(path);
        if (listHit && visible && mode === 'list') {
            await refreshListSilently();
        }
        if (changed && visible && mode === 'tree') renderTree();
    }

    // 溢出后的全量就地刷新：内核丢了事件，不知道哪些目录变了——把画面上每个已展开的
    // 目录（含根）重读一遍做差量合并，收起但已缓存的目录作废（下次展开重读，与局部
    // 刷新同一口径）。节点对象、展开态、滚动位置都不动；结构没变就不重绘。
    async function refreshExpandedInPlace() {
        const seq = treeSeq;
        const targets: any[] = [tree];
        if (scratchNode && scratchNode.expanded) targets.push(scratchNode);
        // shown = 这一层是否在画面上：父目录收起后子树不渲染，不读盘、只作废
        const collect = (node: any, shown: any) => {
            for (const child of node.children || []) {
                if (!child.isDir) continue;
                if (shown && child.expanded) {
                    targets.push(child);
                    collect(child, true);
                } else if (child.loaded && !child.loading && !child.loadPromise && !child.refreshing) {
                    child.loaded = false;
                    child.children = [];
                    child.dirMtime = 0;
                }
            }
        };
        collect(tree, true);
        const retry: any[] = [];
        let changed = false;
        await Promise.all(targets.map(async (node: any) => {
            if (node.loading || node.loadPromise || node.refreshing) {
                retry.push(node.path);
                return;
            }
            if (await refreshNodeChildren(node, true)) changed = true;
        }));
        // 读取期间整棵树已换代（切根 / 手动刷新）：这轮结果作废，新树有自己的刷新
        if (seq !== treeSeq) return;
        for (const path of retry) externalDirs.add(path);
        if (changed && visible && mode === 'tree') renderTree();
    }

    function handleExternalChanges(payload: any) {
        if (!payload) return;
        const current = tree ? tree.path : listRootPath();
        if (!current) return;
        const root = legacyPathKey(payload.root || '')
        const currentRoot = legacyPathKey(current)
        if (!root) return;
        if (currentRoot !== root && !currentRoot.startsWith(root + '/')) return;
        if (payload.overflow) {
            externalOverflow = true;
            scheduleExternalRefresh();
            return;
        }
        const base = String(payload.root || '').replace(/\\/g, '/').replace(/\/+$/, '');
        for (const rel of payload.paths || []) {
            const full = base + '/' + String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
            // 跳过扫描黑名单目录（.git / node_modules 等）里的事件，避免无关写入引发整表刷新
            if (String(full).toLowerCase().split('/').some((seg) => LIST_SKIP_DIRS.has(seg))) continue;
            externalDirs.add(parentPath(full));
        }
        if (externalDirs.size) scheduleExternalRefresh();
    }

    // 应用自身写盘（AI write_file / edit_file、补丁应用）后的轻量通知。
    // 与后端文件监听共用 externalDirs 与 120ms 防抖：只把该文件所在目录标脏，
    // 由 flushExternalChanges 做局部差量刷新。纯内容修改经 mergeChildren 判定为
    // 「结构未变」→ 完全不 renderTree；新建/删除才重绘一次，且保留展开态与滚动位置。
    // 切记不要在这里调全量刷新：那是「点击刷新按钮」的重建（整树清空 → 加载中
    // → 逐级重载 → 抢滚动），连续编辑时看起来就是整棵文件树一直在闪。
    function notifyFileChange(path: any) {
        const full = String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
        if (!full) return;
        externalDirs.add(parentPath(full));
        scheduleExternalRefresh();
    }

    // 同上，但直接标脏目录本身（复制 / 移动等「作用在某个目录里」的写盘操作用它，
    // 免得去构造一个假的子路径）
    function notifyDirChange(dir: any) {
        const full = String(dir || '').replace(/\\/g, '/').replace(/\/+$/, '');
        if (!full) return;
        externalDirs.add(full);
        scheduleExternalRefresh();
    }

    async function runAutoRefresh() {
        autoRefreshTimer = 0;
        if (!(autoRefreshSeconds > 0) || !visible) return;
        if (autoRefreshBusy || document.hidden || !document.hasFocus()) {
            scheduleAutoRefresh();
            return;
        }
        if (document.querySelector('.ctx-menu:not(.hidden)')) {
            scheduleAutoRefresh();
            return;
        }
        autoRefreshBusy = true;
        try {
            if (mode === 'list') await refreshListSilently();
            else await refreshTreeSilently();
        } catch (e) {
        } finally {
            autoRefreshBusy = false;
            scheduleAutoRefresh();
        }
    }

    function setAutoRefresh(seconds: any) {
        const next = Number(seconds);
        const value = Number.isFinite(next) ? Math.max(0, next) : 0;
        if (value === autoRefreshSeconds) return;
        autoRefreshSeconds = value;
        if (value > 0) {
            scheduleAutoRefresh(0);
        } else {
            clearTimeout(autoRefreshTimer);
            autoRefreshTimer = 0;
        }
    }

    // 切换 .cadt 显隐：列表跳过表同步（文件系统通知也读这张表）。
    // 重读由调用方（settings-ui）统一触发，这里只切状态，避免一次开关两次重绘。
    function setShowCadDir(next: any) {
        const value = next !== false;
        if (value === showCadDir) return;
        showCadDir = value;
        if (showCadDir) LIST_SKIP_DIRS.delete('.cadt');
        else LIST_SKIP_DIRS.add('.cadt');
    }

    function toggleNode(node: any) {
        if (!node || !node.isDir || isEmptyDirNode(node)) return;
        node.expanded = !node.expanded;
        if (!node.expanded) {
            renderTree();
            return;
        }
        if (!node.loaded) {
            loadNode(node, treeSeq);
            return;
        }
        // 已缓存目录展开只做渲染；新鲜度交给 mtime 比对/文件通知，避免与定时器重复扫描
        renderTree();
    }

    function findLoadedNode(node: any, path: any): any {
        if (!node) return null;
        if (samePath(node.path, path)) return node;
        if (!node.isDir || !node.children) return null;
        for (const child of node.children) {
            const found: any = findLoadedNode(child, path);
            if (found) return found;
        }
        return null;
    }

    function remapPath(path: any, oldPath: any, newPath: any) {
        if (!path) return path;
        const target = String(path).replace(/\\/g, '/');
        const oldNorm = String(oldPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
        if (!oldNorm) return path;
        const lowerTarget = target.toLowerCase();
        const lowerOld = oldNorm.toLowerCase();
        if (lowerTarget === lowerOld) return newPath;
        if (!lowerTarget.startsWith(lowerOld + '/')) return path;
        const rest = target.slice(oldNorm.length);
        return String(newPath).replace(/\\/g, '/').replace(/\/+$/, '') + rest;
    }

    function rewriteSubtree(node: any, oldPath: any, newPath: any) {
        if (!node) return;
        if (isWithin(oldPath, node.path)) {
            node.path = remapPath(node.path, oldPath, newPath);
            node.name = baseName(node.path);
        }
        for (const child of node.children || []) {
            rewriteSubtree(child, oldPath, newPath);
        }
    }

    async function refreshDir(path: any) {
        if (!visible || mode !== 'tree' || !tree) return false;
        const node = findLoadedNode(tree, path);
        if (!node || !node.isDir) return false;
        node.expanded = true;
        node.loaded = false;
        await loadNode(node, treeSeq);
        return true;
    }

    // primeCreatedDir：新建目录后立刻真实读一次，让它以「已加载的空目录」落树——
    // 空目录按设计不渲染展开箭头（treeRow 用 spacer 占位）。不 prime 的话新节点以
    // 未加载态入树，必然先渲染一个假箭头；用户点开才读到空，高度闪一下、箭头又消失。
    // 走 loadNode 真读而不是合成空节点：极端并发下（外部进程抢先往新目录写文件）以磁盘为准。
    // 此后是否仍空交给文件监听与 mtime 比对，与其它已加载目录同一套新鲜度管线。
    async function primeCreatedDir(path: any) {
        if (!visible || mode !== 'tree' || !tree) return false;
        const parentNode = findLoadedNode(tree, parentPath(path));
        if (!parentNode) return false;
        const node = (parentNode.children || []).find((child: any) => samePath(child.path, path));
        if (!node || !node.isDir || node.loaded) return false;
        node.expanded = false;
        await loadNode(node, treeSeq);
        return true;
    }

    function detachNode(parent: any, path: any) {
        if (!parent || !parent.children) return false;
        const index = parent.children.findIndex((child: any) => samePath(child.path, path));
        if (index >= 0) {
            parent.children.splice(index, 1);
            return true;
        }
        for (const child of parent.children) {
            if (detachNode(child, path)) return true;
        }
        return false;
    }

    function dropPathFromSelection(path: any) {
        if (!path) return;
        selection = selection.filter((item: any) => !isWithin(path, item.path));
        if (!selection.some((item: any) => samePath(item.path, anchorPath))) {
            anchorPath = selection.length ? selection[selection.length - 1].path : null;
        }
        cutPaths = cutPaths.filter((cut: any) => !isWithin(path, cut));
    }

    function removePath(path: any) {
        if (!path) return false;
        dropPathFromSelection(path);
        if (!tree) return false;
        if (samePath(tree.path, path)) {
            tree = null;
            treeSeq++;
            revealSeq++;
            if (visible) renderTree();
            return true;
        }
        const removed = detachNode(tree, path);
        if (removed && visible) renderTree();
        return removed;
    }

    function pathRenamed(oldPath: any, newPath: any) {
        if (!oldPath || !newPath) return;
        for (const item of selection) {
            item.path = remapPath(item.path, oldPath, newPath);
            item.name = baseName(item.path);
        }
        if (anchorPath) anchorPath = remapPath(anchorPath, oldPath, newPath);
        cutPaths = cutPaths.map((path: any) => remapPath(path, oldPath, newPath));
        if (mode === 'list') {
            invalidateList();
            return;
        }
        if (!tree) return;
        rewriteSubtree(tree, oldPath, newPath);
        if (activePath) activePath = remapPath(activePath, oldPath, newPath);
        if (explicitRoot) explicitRoot = remapPath(explicitRoot, oldPath, newPath);
        if (visible) {
            renderTree();
            updateTitle();
        }
    }

    if (refreshBtn) {
        refreshBtn.innerHTML = ICONS.refresh;
        if (filterBtn) {
            filterBtn.innerHTML = ICONS.filter;
            filterBtn.addEventListener('click', () => {
                if (typeof onToggleFilter === 'function') onToggleFilter();
            });
        }
        refreshBtn.addEventListener('click', refresh);
        if (secondary) refreshBtn.addEventListener('click', () => secondary.reset());
    }
    if (revealBtn) {
        revealBtn.innerHTML = ICONS.reveal;
        revealBtn.dataset.tip = '定位当前文件';
        revealBtn.setAttribute('aria-label', '定位当前文件');
        revealBtn.addEventListener('click', () => revealActiveFile());
    }
    if (listBtn || treeBtn) {
        const host = listBtn?.parentElement || treeBtn?.parentElement;
        const anchor = listBtn || treeBtn;
        modeControl = createSegmentedControl([
            {value: 'list', label: '文件列表', icon: 'list', title: '文件列表'},
            {value: 'tree', label: '文件树', icon: 'tree', title: '文件树'},
        ], {
            value: mode,
            ariaLabel: '资源管理器视图',
            semantics: 'radio',
            size: 'sm',
            iconOnly: true,
            className: 'sb-mode-seg',
            onChange: (value) => setMode(value),
        });
        if (host && anchor) {
            host.insertBefore(modeControl.element, anchor);
            listBtn?.remove();
            treeBtn?.remove();
        }
    }
    updateModeButtons();

    document.addEventListener('pointerdown', (e) => {
        focused = !!(e.target && body.contains(e.target));
    }, true);
    document.addEventListener('focusin', (e) => {
        focused = !!(e.target && body.contains(e.target));
    }, true);
    window.addEventListener('focus', () => {
        if (autoRefreshSeconds > 0) scheduleAutoRefresh(0);
    });
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && autoRefreshSeconds > 0) scheduleAutoRefresh(0);
    });

    // 草稿文件树节点变更后调用（新建草稿 / 空白草稿被自动删掉）：展开时重读目录，收起时只重绘。
    // .cadt 不在文件系统通知范围内（忽略表里就有它），所以这条刷新由调用方显式触发。
    // opts.expand = 新建后展开该节点（否则新文件只在收起态里，用户看不到任何变化）。
    async function refreshScratch(opts: any = {}) {
        const sn = ensureScratchNode();
        if (!sn) {
            if (visible) renderTree();
            return false;
        }
        if (opts.expand) sn.expanded = true;
        // 新建草稿后必须重读：清掉可能残留的加载态 / 错误（目录此前不存在时 loadNode 失败留下的），
        // 否则 refreshNodeChildren 的 guard 会被 node.loading / node.loadPromise 挡住，新文件不显示。
        sn.loaded = false;
        sn.error = '';
        sn.loading = false;
        sn.loadPromise = null;
        sn.refreshing = false;
        if (sn.expanded) await loadNode(sn, treeSeq);
        else sn.loaded = false;
        if (visible && mode === 'tree') renderTree();
        return true;
    }

    return {
        setVisible,
        setMode,
        getMode: () => mode,
        setFilter,
        setRoot,
        getRoot: currentRoot,
        setActive,
        revealActiveFile,
        refresh,
        toggleNode,
        refreshDir,
        primeCreatedDir,
        refreshScratch,
        pathRenamed,
        handleExternalChanges,
        handleMemberChange: (payload: unknown) => secondary?.handleMemberChange(payload),
        notifyFileChange,
        notifyDirChange,
        removePath,
        getSelection: () => selection.map((item: any) => ({...item})),
        getAnchor: () => {
            const item = selection.find((entry: any) => samePath(entry.path, anchorPath));
            return item ? {...item} : (selection.length ? {...selection[selection.length - 1]} : null);
        },
        selectPath,
        selectPaths,
        revealPath,
        hasFocus: () => focused,
        setCutPaths,
        setCutPath,
        setAutoRefresh,
        setShowCadDir,
    };
}
