// ai-attach-batch.js：外部文件「一次进多个附件」的纯逻辑（去重 / 汇总 / 剪贴板列表归一）。
//
// 附件的构造与准入在 ai-composer.js（图片降采样 / 视频校验 / 张数与预算），这里只做几件
// 可离线推演的事：① 批内按路径去重（含「输入区已有同路径附件」）；② 结束时给用户的
// 一句话汇总；③ 系统剪贴板文件列表 → 可附加路径（目录 / 已不存在的条目剔除）。
// 分开是为了让这些规则能在 node 里直接测，不必搭 DOM。

// attachPathKey 路径比较键：Windows 下大小写不敏感，反斜杠统一成正斜杠。
function attachPathKey(path: unknown) {
    return String(path == null ? '' : path).trim().replace(/\\/g, '/').toLowerCase();
}

/**
 * dedupeAttachPaths 批内 + 与已有附件去重，保留拖入顺序。
 * paths 本次拖入的路径
 * [existing] 已经在输入区里的附件路径（只有带 path 的附件才算）
 * skipped = 被判定为重复而跳过的条数
 */
export function dedupeAttachPaths(paths: string[], existing?: string[]): { paths: string[]; skipped: number; } {
    const seen = new Set();
    for (const path of existing || []) {
        const key = attachPathKey(path);
        if (key) seen.add(key);
    }
    const out = [];
    let skipped = 0;
    for (const raw of paths || []) {
        const path = String(raw == null ? '' : raw).trim();
        if (!path) {
            skipped++;
            continue;
        }
        const key = attachPathKey(path);
        if (seen.has(key)) {
            skipped++;
            continue;
        }
        seen.add(key);
        out.push(path);
    }
    return {paths: out, skipped};
}

/**
 * clipboardAttachPaths 把 `ReadClipboardFiles` 的结果转成可附加的路径列表。
 * files 后端 ClipboardFiles：`{entries: [{path, name, isDir}], cut, missing}`（缺字段按空处理）
 * 返回 paths 可附加的文件路径；dirs 被剔掉的目录条数；missing 剪贴板里列出但已不存在的条数
 * 目录不能当附件（附件要么读正文、要么读图片），剔掉后由调用方按 dirs / missing 提示。
 */
export function clipboardAttachPaths(files: unknown): { paths: string[]; dirs: number; missing: number } {
    const raw = (files && typeof files === 'object') ? (files as any) : {};
    const entries = Array.isArray(raw.entries) ? raw.entries : [];
    const paths: string[] = [];
    let dirs = 0;
    for (const entry of entries) {
        const path = String((entry && entry.path) || '').trim();
        if (!path) continue;
        if (entry && entry.isDir) {
            dirs++;
            continue;
        }
        paths.push(path);
    }
    return {paths, dirs, missing: Math.max(0, Number(raw.missing) || 0)};
}

/**
 * attachSummary 附加结果汇总文案（空串 = 不必提示）。
 * 单条成功不打扰（用户看得见 chip），多条或确实有跳过时给一句。
 * attached 成功附加条数
 * skipped 跳过条数（重复 / 触上限 / 处理失败）
 */
export function attachSummary(attached: number, skipped: number): string {
    const ok = Math.max(0, Number(attached) || 0);
    const skip = Math.max(0, Number(skipped) || 0);
    if (skip > 0) return '已附加 ' + ok + ' 个文件，跳过 ' + skip + ' 个';
    if (ok > 1) return '已附加 ' + ok + ' 个文件';
    return '';
}
