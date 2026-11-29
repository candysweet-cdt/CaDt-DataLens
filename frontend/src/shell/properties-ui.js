// @ts-check
// properties-ui.js：从 main.js 拆出的域模块（factory + 显式依赖注入）。
//
// 依赖一律经 deps 延迟求值（调用方传 getter），不在创建期解构：
// 这样既不依赖 main.js 的声明顺序，也不会把 let 状态拍成快照。
import {detectFormat} from '../core/formats.js';

/**
 * 文档的最小面（编辑器文档列表条目）。
 * @typedef {Object} PropsDocLike
 * @property {string} [path]
 * @property {string} [name]
 * @property {boolean} [binary]
 * @property {boolean} [image]
 * @property {boolean} [large]
 * @property {boolean} [hasBom]
 * @property {string} [enc]
 * @property {string} [eol]
 * @property {number} [size]
 * @property {boolean} [dirty]
 * @property {{name?: string} | null} [format]
 */
/**
 * GetPathInfo 绑定的本地收窄（PathInfo 待补，取属性展示用到的子集）。
 * @typedef {Object} PropsPathInfo
 * @property {string} [name]
 * @property {boolean} [isDir]
 * @property {number} [size]
 * @property {number} [modified]
 * @property {boolean} [readOnly]
 */
/**
 * @typedef {Object} PropertiesUIDeps
 * @property {Record<string, unknown>} settings 全量设置（本模块只读 readOnlyMode）
 * @property {string | null} [workspaceFolder] 当前工作区根
 * @property {PropsDocLike[]} docs 编辑器文档列表（活引用）
 * @property {PropsDocLike | null} [file] 当前活动文档
 * @property {import('../types/backend').Backend} backend
 * @property {{props: HTMLElement, propsGrid: HTMLElement}} elsDialogs 属性对话框元素
 * @property {(el: HTMLElement) => void} openDialogEl
 * @property {(path: string | null | undefined, isDir: boolean, name: string, title: string) => void} openCreateEntryDialog 菜单项 disabled 由 workspaceFolder 守卫，动作闭包里再判由对话框兜底
 * @property {(folder: string) => Array<Record<string, unknown>>} [scratchMenuItems] 临时文件子菜单（explorer-ops 提供）
 * @property {(pick: (type: {name: string}) => void) => Array<Record<string, unknown>>} newFileTypeMenuItems 新建文件类型菜单（explorer-ops 提供）
 * @property {(name: string, content: string) => void} newDocumentWith
 * @property {(path: string) => string} baseNameOf
 * @property {(bytes: number) => string} fmtSize
 * @property {(doc: PropsDocLike) => string} structureTextForDoc 文本抽取（行数统计用）
 * @property {(doc: PropsDocLike) => Promise<void>} activateDoc
 * @property {(opts: {quiet?: boolean}) => Promise<boolean>} reloadActive
 * @property {(message: string, onConfirm: () => void, title?: string, confirmLabel?: string, tone?: string) => void} openConfirmDialog
 * @property {(message: string, isError?: boolean) => void} flash
 */

/** @param {PropertiesUIDeps} deps */
export function createPropertiesUI(deps) {

function newDocumentMenuItems() {
    const readOnly = !!(deps.settings && deps.settings.readOnlyMode);
    return [
        {
            label: '文件…',
            icon: 'file',
            disabled: !deps.workspaceFolder,
            action: () => deps.openCreateEntryDialog(deps.workspaceFolder, false, '', '新建文件'),
        },
        // 临时草稿：与资源管理器「新建 → 临时文件」同一编排（explorer-ops.createScratchFile），
        // 这里只多一个入口，不复制实现。
        {
            label: '临时文件',
            icon: 'doc',
            disabled: !deps.workspaceFolder || readOnly,
            submenu: deps.workspaceFolder && deps.scratchMenuItems
                ? deps.scratchMenuItems(deps.workspaceFolder)
                : undefined,
        },
        {
            label: '目录…',
            icon: 'folder',
            disabled: !deps.workspaceFolder,
            action: () => deps.openCreateEntryDialog(deps.workspaceFolder, true, '新建文件夹', '新建文件夹'),
        },
        {sep: true},
        ...deps.newFileTypeMenuItems((type) => {
            const dot = type.name.lastIndexOf('.');
            const ext = dot >= 0 ? type.name.slice(dot) : '';
            deps.newDocumentWith('未命名' + ext, ext.toLowerCase() === '.json' ? '{}' : '');
        }),
    ];
}

/** @param {unknown} ms @returns {string} */
function propsTimeText(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '';
    try {
        return new Date(n).toLocaleString('zh-CN', {hour12: false});
    } catch (e) {
        return '';
    }
}

/** @param {string | null | undefined} [targetPath] */
async function showFileProperties(targetPath) {
    if (targetPath) {
        await showPathProperties(targetPath);
        return;
    }
    const doc = deps.file;
    if (!doc || !doc.path) return;
    /** @type {PropsPathInfo | null} */
    let info = null;
    if (deps.backend.GetPathInfo) {
        try {
            // GetPathInfo 绑定返回 unknown（PathInfo 待补），本地收窄
            info = /** @type {PropsPathInfo} */ (await deps.backend.GetPathInfo(doc.path));
        } catch (e) {}
    }
    /** @type {Array<[string, string, boolean]>} */
    const rows = [];
    rows.push(['名称', doc.name || deps.baseNameOf(doc.path), false]);
    rows.push(['路径', doc.path, true]);
    const kind = doc.binary ? (doc.image ? '图片（二进制）' : '二进制') : (doc.format ? (/** @type {string} */ (doc.format.name)) : '文本');
    rows.push(['类型', kind, false]);
    const size = info && Number.isFinite(info.size) ? info.size : doc.size;
    if (Number.isFinite(size)) {
        // isFinite 已挡非数字（cast 仅过类型）
        rows.push(['大小', deps.fmtSize(/** @type {number} */ (size)) + '（' + Number(size).toLocaleString('zh-CN') + ' 字节）', false]);
    }
    const modified = info ? propsTimeText(info.modified) : '';
    if (modified) rows.push(['修改时间', modified, false]);
    if (info) rows.push(['只读', info.readOnly ? '是' : '否', false]);
    if (!doc.binary) {
        rows.push(['编码', String(doc.enc || 'utf-8').toUpperCase(), false]);
        rows.push(['换行符', doc.eol === 'crlf' ? 'CRLF' : 'LF', false]);
        rows.push(['BOM', doc.hasBom ? '有' : '无', false]);
        if (!doc.large) {
            const text = deps.structureTextForDoc(doc) || '';
            rows.push(['行数', text ? String(text.split('\n').length) : '0', false]);
        }
    }
    deps.elsDialogs.propsGrid.textContent = '';
    for (const [key, value, mono] of rows) {
        const k = document.createElement('div');
        k.className = 'props-key';
        k.textContent = key;
        const v = document.createElement('div');
        v.className = 'props-val' + (mono ? ' mono' : '');
        v.textContent = value;
        deps.elsDialogs.propsGrid.append(k, v);
    }
    setPropsDialogTitle('文件属性');
    deps.openDialogEl(deps.elsDialogs.props);
}

// showPathProperties 文件树右键的属性：目标可以是未打开的文件或文件夹，仅展示路径元信息。
/** @param {string} path */
async function showPathProperties(path) {
    if (!path) return;
    /** @type {PropsPathInfo | null} */
    let info = null;
    if (deps.backend.GetPathInfo) {
        try {
            info = /** @type {PropsPathInfo} */ (await deps.backend.GetPathInfo(path));
        } catch (e) {}
    }
    const name = (info && info.name) || deps.baseNameOf(path);
    /** @type {Array<[string, string, boolean]>} */
    const rows = [];
    rows.push(['名称', name, false]);
    rows.push(['路径', path, true]);
    const isDirEntry = !!(info && info.isDir);
    if (isDirEntry) {
        rows.push(['类型', '文件夹', false]);
    } else {
        let kind = '文件';
        try {
            // 按文件名探测（formats.js 未开检查，推断签名要求两参，这里只按名探测）
            const detectByName = /** @type {(path: string) => {name?: string}} */ (/** @type {unknown} */ (detectFormat));
            const fmt = detectByName(name);
            if (fmt && fmt.name) kind = '文件（' + fmt.name + '）';
        } catch (e) {}
        rows.push(['类型', kind, false]);
        if (info && Number.isFinite(info.size)) {
            // isFinite 已挡非数字（cast 仅过类型）
            rows.push(['大小', deps.fmtSize(/** @type {number} */ (info.size)) + '（' + Number(info.size).toLocaleString('zh-CN') + ' 字节）', false]);
        }
    }
    const modified = info ? propsTimeText(info.modified) : '';
    if (modified) rows.push(['修改时间', modified, false]);
    if (info) rows.push(['只读', info.readOnly ? '是' : '否', false]);
    deps.elsDialogs.propsGrid.textContent = '';
    for (const [key, value, mono] of rows) {
        const k = document.createElement('div');
        k.className = 'props-key';
        k.textContent = key;
        const v = document.createElement('div');
        v.className = 'props-val' + (mono ? ' mono' : '');
        v.textContent = value;
        deps.elsDialogs.propsGrid.append(k, v);
    }
    setPropsDialogTitle(isDirEntry ? '文件夹属性' : '文件属性');
    deps.openDialogEl(deps.elsDialogs.props);
}

/** @param {string} text */
function setPropsDialogTitle(text) {
    const title = deps.elsDialogs.props && deps.elsDialogs.props.querySelector('.dialog-title');
    if (title) title.textContent = text;
}

async function reloadAllFromDisk() {
    const targets = deps.docs.filter((d) => d.path).slice();
    if (!targets.length) return;
    const run = async () => {
        const original = deps.file;
        let ok = 0;
        let failed = 0;
        for (const doc of targets) {
            if (!deps.docs.includes(doc)) continue;
            await deps.activateDoc(doc);
            if (await deps.reloadActive({quiet: true})) ok++;
            else failed++;
        }
        if (original && deps.docs.includes(original) && deps.file !== original) await deps.activateDoc(original);
        deps.flash('已从磁盘重新加载 ' + ok + ' 个文件' + (failed ? '，' + failed + ' 个失败' : ''), failed > 0);
    };
    if (targets.some((d) => d.dirty)) {
        deps.openConfirmDialog('全部重新加载将丢弃所有未保存的修改。', run, '全部重新加载', '重新加载', 'danger');
    } else {
        await run();
    }
}


    return {newDocumentMenuItems, propsTimeText, reloadAllFromDisk, showFileProperties};
}
