// properties-ui.js：从 main.js 拆出的域模块（factory + 显式依赖注入）。
//
// 依赖一律经 deps 延迟求值（调用方传 getter），不在创建期解构：
// 这样既不依赖 main.js 的声明顺序，也不会把 let 状态拍成快照。
import {detectFormat} from '../core/formats.ts';

// 文档的最小面（编辑器文档列表条目）。
type PropsDocLike = {
    path?: string;
    name?: string;
    binary?: boolean;
    image?: boolean;
    large?: boolean;
    hasBom?: boolean;
    enc?: string;
    eol?: string;
    size?: number;
    dirty?: boolean;
    format?: { name?: string; } | null;
};
// GetPathInfo 绑定的本地收窄（PathInfo 待补，取属性展示用到的子集）。
type PropsPathInfo = {
    name?: string;
    isDir?: boolean;
    size?: number;
    modified?: number;
    readOnly?: boolean;
};
type PropertiesUIDeps = {
    settings: Record<string, unknown>;
    workspaceFolder?: string | null;
    docs: PropsDocLike[];
    file?: PropsDocLike | null;
    dirty?: any; // 宿主传 docSvc.dirty；接口原先漏声明（2026-12 补）
    backend: import('../types/backend').Backend;
    elsDialogs: { props: HTMLElement; propsGrid: HTMLElement; };
    openDialogEl: (el: HTMLElement) => void;
    openCreateEntryDialog: (path: string | null | undefined, isDir: boolean, name: string, title: string) => void;
    scratchMenuItems?: (folder: string) => Array<Record<string, unknown>>;
    newFileTypeMenuItems: (pick: (type: { name: string; }) => void) => Array<Record<string, unknown>>;
    newDocumentWith: (name: string, content: string) => void;
    baseNameOf: (path: string) => string;
    fmtSize: (bytes: number) => string;
    structureTextForDoc: (doc: PropsDocLike) => string;
    activateDoc: (doc: PropsDocLike) => Promise<void>;
    reloadActive: (opts: { quiet?: boolean; }) => Promise<boolean>;
    openConfirmDialog: (message: string, onConfirm: () => void, title?: string, confirmLabel?: string, tone?: string) => void;
    flash: (message: string, isError?: boolean) => void;
};

/** @param {PropertiesUIDeps} deps */
/** 文件属性时间文案；独立设置候选（语言环境页）与主窗共用同一实现。 @param {unknown} ms @returns {string} */
export function propsTimeText(ms: unknown): string {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '';
    try {
        return new Date(n).toLocaleString('zh-CN', {hour12: false});
    } catch (e) {
        return '';
    }
}

export function createPropertiesUI(deps: PropertiesUIDeps) {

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



/** @param {string | null | undefined} [targetPath] */
async function showFileProperties(targetPath?: string | null | undefined) {
    if (targetPath) {
        await showPathProperties(targetPath);
        return;
    }
    const doc = deps.file;
    if (!doc || !doc.path) return;
    
    let info: PropsPathInfo | null = null;
    if (deps.backend.GetPathInfo) {
        try {
            // GetPathInfo 绑定返回 unknown（PathInfo 待补），本地收窄
            info =  (await deps.backend.GetPathInfo(doc.path)) as (PropsPathInfo);
        } catch (e) {}
    }
    
    const rows: Array<[ string, string, boolean ]> = [];
    rows.push(['名称', doc.name || deps.baseNameOf(doc.path), false]);
    rows.push(['路径', doc.path, true]);
    const kind = doc.binary ? (doc.image ? '图片（二进制）' : '二进制') : (doc.format ? ( (doc.format.name) as (string)) : '文本');
    rows.push(['类型', kind, false]);
    const size = info && Number.isFinite(info.size) ? info.size : doc.size;
    if (Number.isFinite(size)) {
        // isFinite 已挡非数字（cast 仅过类型）
        rows.push(['大小', deps.fmtSize( (size) as (number)) + '（' + Number(size).toLocaleString('zh-CN') + ' 字节）', false]);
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
async function showPathProperties(path: string) {
    if (!path) return;
    
    let info: PropsPathInfo | null = null;
    if (deps.backend.GetPathInfo) {
        try {
            info =  (await deps.backend.GetPathInfo(path)) as (PropsPathInfo);
        } catch (e) {}
    }
    const name = (info && info.name) || deps.baseNameOf(path);
    
    const rows: Array<[ string, string, boolean ]> = [];
    rows.push(['名称', name, false]);
    rows.push(['路径', path, true]);
    const isDirEntry = !!(info && info.isDir);
    if (isDirEntry) {
        rows.push(['类型', '文件夹', false]);
    } else {
        let kind = '文件';
        try {
            // 按文件名探测（formats.js 未开检查，推断签名要求两参，这里只按名探测）
            const detectByName =  ( (detectFormat) as (unknown)) as ((path: string) => { name?: string; });
            const fmt = detectByName(name);
            if (fmt && fmt.name) kind = '文件（' + fmt.name + '）';
        } catch (e) {}
        rows.push(['类型', kind, false]);
        if (info && Number.isFinite(info.size)) {
            // isFinite 已挡非数字（cast 仅过类型）
            rows.push(['大小', deps.fmtSize( (info.size) as (number)) + '（' + Number(info.size).toLocaleString('zh-CN') + ' 字节）', false]);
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
function setPropsDialogTitle(text: string) {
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
