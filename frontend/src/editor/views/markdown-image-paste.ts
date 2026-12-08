// Markdown 粘贴图片的落盘规划（纯函数）：按设置决定保存位置与引用路径。
// 位置：文档同目录子目录（assets 等可含多级子目录）或应用数据目录（md-images）。
// 引用：相对路径（相对文档目录，正斜杠）或绝对路径（正斜杠，markdown-it 的
// 本地路径解析 normalizePosix 两种分隔符都认）。
// 文档没有保存路径时退回 AppData（相对路径无从解析）。

export type MarkdownImageLocation = 'doc' | 'appdata';
export type MarkdownImagePathStyle = 'relative' | 'absolute';

export type MarkdownImagePlan = {
    /** 文件系统写入目标（后端 SaveDataURL 用，Windows 下反斜杠） */
    fsPath: string;
    /** 插进 Markdown 的引用路径（正斜杠） */
    mdPath: string;
};

/** mime → 扩展名（jpeg 归一为 jpg、svg+xml 截为 svg；未知 mime 落回 png）。 */
export function markdownImageExtOf(mime: string): string {
    const kind = String(mime || '').toLowerCase();
    if (kind === 'image/jpeg') return 'jpg';
    const ext = kind.startsWith('image/') ? kind.slice(6).split('+')[0] : '';
    return /^[a-z0-9]{1,8}$/.test(ext) ? ext : 'png';
}

/** 落盘文件名：图片-日期-时间-短随机，时间戳让重名几乎不可能。 */
export function markdownImageName(now: Date = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const rand = Math.random().toString(36).slice(2, 6);
    return `图片-${stamp}-${rand}`;
}

/** 子目录名清洗：去首尾分隔符、剥 `..` 与盘符，防越出文档目录；空则回默认 assets。 */
export function sanitizeMarkdownImageDir(dir: string, fallback = 'assets'): string {
    const segments = String(dir || '')
        .replace(/\\/g, '/')
        .split('/')
        .map(seg => seg.trim())
        .filter(seg => seg && seg !== '.' && seg !== '..' && !/^[a-zA-Z]:$/.test(seg));
    return segments.join('/') || fallback;
}

/** 与文档一致的目录分隔符（Windows 文档路径出来的是反斜杠），并按它拼子路径。 */
function fsJoin(base: string, ...names: string[]): string {
    const sep = base.includes('\\') ? '\\' : '/';
    let out = base.replace(/[\\/]+$/, '');
    for (const name of names) out += sep + String(name).replace(/\//g, sep);
    return out;
}

export type MarkdownImagePlanOptions = {
    location: MarkdownImageLocation;
    style: MarkdownImagePathStyle;
    /** 当前文档绝对路径（空 = 未保存，退回 AppData） */
    docPath: string;
    /** 应用数据根目录（后端 GetAppDataDir；空 = 取不到，返回 undefined） */
    appDataDir: string;
    /** 子目录名（原文，内部清洗） */
    subdir: string;
    /** 文件名（markdownImageName 产出，含扩展名） */
    name: string;
};

/**
 * 规划一次图片落盘：返回写入路径与 Markdown 引用路径。
 * 位置 = 文档子目录 且 文档无路径 / AppData 取不到 → 返回 undefined（调用方提示）。
 */
export function planMarkdownImageSave(opts: MarkdownImagePlanOptions): MarkdownImagePlan | undefined {
    const name = String(opts.name || '');
    if (!name) return;
    const useAppData = opts.location === 'appdata' || !String(opts.docPath || '').trim();
    if (useAppData) {
        const root = String(opts.appDataDir || '').trim();
        if (!root) return;
        const base = fsJoin(root, 'md-images');
        return {fsPath: fsJoin(base, name), mdPath: base.replace(/\\/g, '/') + '/' + name};
    }
    const dirName = sanitizeMarkdownImageDir(opts.subdir);
    const docBase = String(opts.docPath).replace(/[\\/][^\\/]*$/, '');
    const base = fsJoin(docBase, dirName);
    const mdPath = opts.style === 'absolute'
        ? base.replace(/\\/g, '/') + '/' + name
        : dirName + '/' + name;
    return {fsPath: fsJoin(base, name), mdPath};
}
