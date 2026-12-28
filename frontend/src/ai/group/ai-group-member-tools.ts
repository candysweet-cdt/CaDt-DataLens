// ai-group-member-tools.ts：群聊成员的**只读**工具执行体。
//
// 架构评估第二阶段切口（原 ai-panel.js:14627-14756，130 行）。
//
// 为什么先做它：成员工具是「另一个执行上下文」——群聊成员不是主代理，没有审批链、
// 没有写工具，只有四个只读工具，且**一律限制在群工作区内**。这套规则原来埋在面板里，
// 与主代理的工具执行体（executeToolInner）混在同一个文件，改成员工具时很容易误碰主链。
//
// 安全边界（改动按安全评审）：
//   ① **白名单只有四个只读工具**（read_file / list_dir / search_text / glob），
//      其余一律拒绝且明确告知「不要重试」；
//   ② **路径一律限制在群工作区内**（resolveWithinRoot），越界直接返回错误文案；
//   ③ **应用数据目录额外拦截**（memberAppDataDeny）：扫描类工具多一层「起点包含 appDir」判定；
//   ④ 任何异常都转成文案返回（成员工具失败不能让整轮讨论崩掉）。

import type {GroupWorkspaceBinding} from '../tools/ai-file-tools.ts';
import {inspectReadWindow} from '../tools/ai-file-tools.ts';
import {formatToolArgumentMessage} from '../tools/ai-tool-contract.ts';
import {workspaceProfileForPath} from '../../core/workspace/workspace-profile-registry.ts';
import {workspaceScanPrefix} from '../core/ai-workspace-paths.ts';

type BackendLike = any;

/**
 * 群聊自己的限定路径绑定：只按群 meta 绑定的工作区路径去找已发布配置，
 * 不读取前台窗口 / 当前面板根（避免群成员借用前台权限）。
 * 没有多源配置快照 → null（限定路径明确拒绝，普通相对路径保持旧行为）。
 */
function groupWorkspaceBinding(root: string): GroupWorkspaceBinding | null {
    const profile = workspaceProfileForPath(root);
    if (!profile || profile.roots.length < 2) return null;
    return {
        profile,
        allowedAliases: profile.roots.map((item) => String(item.alias || '').trim()).filter(Boolean),
    };
}

export type AIGroupMemberToolsDeps = {
    /** 后端（惰性取：面板构造期可能还没注入）。 */
    backend: () => BackendLike;
    /** 把相对路径解析进群工作区；越界返回 {ok:false, error}。 */
    resolveWithinRoot: (root: string, rel: string, binding?: GroupWorkspaceBinding | null) => {ok: boolean; path?: string; error?: string};
    /**
     * 应用数据目录的准入判定（返回 {verdict}）。群成员一律按只读档且**没有审批通道**，
     * 敏感路径确定性拒绝——否则群工作区若是用户主目录，成员模型能绕过主会话的档位闸
     * 直接读到 ai-config.json（审查发现）。
     */
    appDataAccessVerdict: (kind: string, path: string, appDir: string, scope: string, opts: any) => {verdict: string};
    /** 应用数据目录（惰性）。 */
    appDataDir: () => Promise<string>;
    readTextFile: (path: string, encoding: any) => Promise<{text: string; data?: any}>;
    /** 文件不存在时的可行动提示（同名文件在哪），返回空串表示没有更好的提示。 */
    missingFileHint: (err: any, inputPath: string, absPath: string, opts: any) => Promise<string>;
    /** 按窗口切出要显示的片段。 */
    readWindowOf: (text: string, win: any) => any;
    normalizeReadWindow: (input: any) => any;
    dirTreeLines: (children: any) => string[];
    humanSizeBytes: (size: any) => string;
    normalizeSearchOptions: (input: any) => any;
    filterSearchResult: (result: any, pattern: string, rootNorm: string, globMatch: any) => any;
    globMatchPath: any;
    formatSearchAnswer: (result: any, opts: any, ctx: any) => string;
    normalizePath: (path: any) => string;
};

// 成员 search_text 的请求标识（与主会话 newSearchRequestId 同形态；不新增 deps 键，
// 保持 deps 形状棘轮不变）。
function memberSearchRequestId(): string {
    try {
        const c = (globalThis as any).crypto;
        if (c && typeof c.randomUUID === 'function') return 's-' + c.randomUUID();
    } catch (e) {
        // 忽略原因：非安全上下文没有 crypto.randomUUID，退回时间戳随机串
        console.warn('crypto.randomUUID unavailable', e);
    }
    return 's-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
}

/** 成员可用工具的白名单（顺序即拒绝文案里列出的顺序）。 */
export const GROUP_MEMBER_TOOLS = ['read_file', 'list_dir', 'search_text', 'glob'];

export function createAIGroupMemberTools(deps: AIGroupMemberToolsDeps) {
    /** 应用数据目录一律拒绝（成员没有审批通道，敏感路径不能靠「问一下」过关）。 */
    async function memberAppDataDeny(path: string, opts?: {scanRoot?: boolean}): Promise<string | null> {
        const verdict = deps.appDataAccessVerdict('read', path, await deps.appDataDir(), 'read', opts);
        if (verdict.verdict === 'pass') return null;
        return '路径位于应用数据目录（含 API 密钥与会话数据），群成员工具不允许访问；' +
            '请把 path 缩小到不含它的子目录。';
    }

    // owner：调用方持有的生命周期对象（群成员流）。搜索的 requestId 挂在其
    // currentSearchRequestId 上，停止成员 / 停止整场时由 group runtime 取消 Go 侧扫描。
    async function execMemberTool(name: string, argsJson: unknown, workspace: string, owner?: {currentSearchRequestId?: string}) {
        let input: any = {};
        try {
            input = JSON.parse(String(argsJson || '{}')) || {};
        } catch (e) {
            return '工具参数不是合法 JSON：' + String(argsJson || '').slice(0, 200);
        }
        const aiText = (v: any) => String(v == null ? '' : v);
        const backend = deps.backend() || {};
        const binding = groupWorkspaceBinding(workspace);
        try {
            if (name === 'read_file') {
                const resolved = deps.resolveWithinRoot(workspace, aiText(input.path), binding);
                if (!resolved.ok) return resolved.error;
                const appDeny = await memberAppDataDeny(resolved.path as string);
                if (appDeny) return appDeny;
                const checked = inspectReadWindow(input);
                if (!checked.ok) {
                    return formatToolArgumentMessage({...checked.issue, category: 'invalid_arguments', retryable: true});
                }
                let read: any;
                try {
                    read = await deps.readTextFile(resolved.path as string, null);
                } catch (err: any) {
                    // 不存在 → 给可行动提示（同名文件在哪），省一轮 glob
                    const hint = await deps.missingFileHint(err, input.path, resolved.path as string, {
                        findFiles: backend.FindFiles ? (root: string, pattern: string, max: number) => backend.FindFiles(root, pattern, max) : null,
                        resolveRoot: async () => ({ok: true, path: workspace}),
                        currentWorkspace: workspace,
                    });
                    return hint || ('文件读取失败：' + ((err && err.message) || err));
                }
                const view = deps.readWindowOf(read.text, checked.window);
                let head = '文件：' + input.path + '（' + (read.data && read.data.size) + ' 字节';
                if (view.startLine != null) head += '，行 ' + view.startLine + '-' + view.endLine + '，共 ' + view.totalLines + ' 行';
                head += '）\n\n';
                return head + view.text + (view.hint ? '\n' + view.hint : '');
            }
            if (name === 'list_dir') {
                const rel = aiText(input.path).trim() || '.';
                const depth = Math.max(1, Math.min(8, Math.round(Number(input.depth) || 1)));
                const resolved = deps.resolveWithinRoot(workspace, rel, binding);
                if (!resolved.ok) return resolved.error;
                const appDeny = await memberAppDataDeny(resolved.path as string, depth > 1 ? {scanRoot: true} : undefined);
                if (appDeny) return appDeny;
                if (depth > 1) {
                    const tree = await backend.ReadDirTree(resolved.path, depth);
                    const lines = ['目录：' + rel + '（递归 ' + (tree ? tree.depth : depth) + ' 层）'];
                    const treeLines = deps.dirTreeLines(tree && tree.root ? tree.root.children : null);
                    if (treeLines.length) lines.push(...treeLines);
                    else lines.push('（空目录）');
                    if (tree && tree.truncated) lines.push('…（条目超预算已截断；可收窄 path）');
                    return lines.join('\n');
                }
                const listing = await backend.ReadDir(resolved.path, 200);
                const entries = (listing && listing.entries) || [];
                const lines = ['目录：' + rel];
                for (const entry of entries) {
                    const sizeText = entry.isDir ? '' : deps.humanSizeBytes(entry.size);
                    lines.push((entry.isDir ? '[D] ' : '[F] ') + entry.name + (sizeText ? '（' + sizeText + '）' : ''));
                }
                if (!entries.length) lines.push('（空目录）');
                if (listing && listing.truncated) {
                    lines.push('…（条目过多已截断：只列前 ' + entries.length + ' 项）');
                }
                return lines.join('\n');
            }
            if (name === 'search_text') {
                const query = aiText(input.query).trim();
                if (!query) return '搜索内容为空';
                const start = aiText(input.path).trim();
                const resolved = deps.resolveWithinRoot(workspace, start || '.', binding);
                if (!resolved.ok) return resolved.error;
                const appDeny = await memberAppDataDeny(resolved.path as string, {scanRoot: true});
                if (appDeny) return appDeny;
                const root = resolved.path as string;
                const opts = deps.normalizeSearchOptions(input);
                const hasAdvanced = typeof backend.SearchWorkspaceAdvanced === 'function';
                let result: any;
                if (hasAdvanced) {
                    // requestId 由所有者（群成员流）持有，停止时经 backend.CancelSearch 取消；
                    // 不放在局部变量里自生自灭，也不依赖调用方传字符串身份。
                    const requestId = memberSearchRequestId();
                    if (owner) owner.currentSearchRequestId = requestId;
                    try {
                        result = await backend.SearchWorkspaceAdvanced(root, query, {
                            caseSensitive: !!input.caseSensitive,
                            regex: opts.regex,
                            wholeWord: opts.wholeWord,
                            pattern: opts.pattern,
                            excludePattern: opts.excludePattern,
                            outputMode: opts.outputMode,
                            context: opts.context,
                            offset: opts.offset,
                            limit: opts.limit,
                            includeIgnored: !!input.includeIgnored,
                            requestId,
                        });
                    } finally {
                        if (owner && owner.currentSearchRequestId === requestId) owner.currentSearchRequestId = '';
                    }
                } else {
                    // 旧后端不支持分页：放大扫描窗口到 offset+limit，由 formatSearchAnswer 本地切片兜底。
                    const legacyCap = Math.min(1000, opts.offset + opts.limit);
                    result = (opts.pattern && backend.SearchWorkspaceFiltered)
                        ? await backend.SearchWorkspaceFiltered(root, query, !!input.caseSensitive, 1000, opts.pattern)
                        : await backend.SearchWorkspace(root, query, !!input.caseSensitive, opts.pattern ? 1000 : legacyCap);
                }
                const rootNorm = deps.normalizePath(root).replace(/\/+$/, '');
                const filtered = deps.filterSearchResult(result, opts.pattern, rootNorm, deps.globMatchPath);
                if (!opts.pattern) filtered.note = '';
                // 多源工作区：结果路径拼回限定名（api::src/x.json），成员模型才能直接回填其它工具。
                const pathPrefix = binding ? workspaceScanPrefix(workspace, root) : '';
                return deps.formatSearchAnswer(filtered.result, opts, {
                    rootNorm,
                    start,
                    query,
                    pathPrefix,
                    filterNote: filtered.note,
                    scopeNote: start ? '搜索起点：' + start + '（路径相对该起点）' : '',
                });
            }
            if (name === 'glob') {
                const pattern = aiText(input.pattern).trim();
                if (!pattern) return 'pattern 不能为空（如 *.md、正文/第00*.md）';
                if (!backend.FindFiles) return '当前版本不支持文件发现（请重新构建或更新应用）';
                const start = aiText(input.path).trim();
                const resolved = deps.resolveWithinRoot(workspace, start || '.', binding);
                if (!resolved.ok) return resolved.error;
                const appDeny = await memberAppDataDeny(resolved.path as string, {scanRoot: true});
                if (appDeny) return appDeny;
                const maxResults = Math.max(1, Math.min(1000, Math.round(Number(input.maxResults) || 300)));
                const result = await backend.FindFiles(resolved.path, pattern, maxResults);
                const files = (result && result.files) || [];
                if (!files.length) {
                    return '没有匹配的文件：' + pattern + '；可放宽 pattern，或先用 list_dir 确认目录。';
                }
                const pathPrefix = binding ? workspaceScanPrefix(workspace, resolved.path as string) : '';
                const head = '匹配 ' + files.length + ' 个文件（pattern: ' + pattern +
                    (start ? '，起点：' + start : '') +
                    (pathPrefix ? '；以下为可回填的限定路径（可直接交给其它工具）' : '；以下路径相对该起点') + '：';
                const lines = files.map((file: any) => pathPrefix + file.path + (file.size ? '  ' + deps.humanSizeBytes(file.size) : ''));
                if (result && result.truncated) lines.push('…（结果已截断：缩小 pattern 或用 path 限定目录）');
                return head + '\n' + lines.join('\n');
            }
            return '工具 ' + name + ' 不在群成员只读工具清单内（' + GROUP_MEMBER_TOOLS.join(' / ') + '）；不要重试。';
        } catch (e: any) {
            return '工具执行失败：' + ((e && e.message) || e);
        }
    }

    return {execMemberTool};
}
