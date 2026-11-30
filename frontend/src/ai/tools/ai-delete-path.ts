// @ts-check
// ai-delete-path.js：delete_path 的清单解析与审批卡组装（phase5 C2 自 ai-panel.js 拆出）。
// 只搬「解析一条删除项」与「组装删除审批卡」两个纯前置步骤；统一闸门与执行
// （applyDelete）读写审批留痕与权限判定机，留在宿主闭包（注入面 >15 不搬红线）。
// deps：resolveWritePath / aiRelPath / sessionScopeRoot / assertNotCognitionPath /
// backend（getter）/ wipeguardRef / isAutoWriteRisky / isFileDirty / registerPendingApproval。

type AIDeleteSession = {
    id: string;
    title?: string;
};
type AIDeleteEntry = {
    path: string;
    relPath: string;
    impact: { isDir: boolean; entries: number; truncated: boolean; size: number; };
    outOfWorkspace: boolean;
    appDataSensitive: boolean;
    riskyPath: boolean;
    dirty: boolean;
};
type AIDeletePathDeps = {
    resolveWritePath: (raw: string, session: unknown) => Promise<{ path: string; outOfWorkspace: boolean; appDataSensitive?: boolean; }>;
    aiRelPath: (root: string, path: string) => string;
    sessionScopeRoot: (session: unknown) => string;
    assertNotCognitionPath: (relPath: string) => void;
    backend: () => import('../../types/backend').Backend;
    wipeguardRef: () => { backupWrite: (info: { sessionId: string; tool: string; ws: string; relPath: string; absPath: string; content: string; existed: boolean; }) => Promise<void>; } | null;
    isAutoWriteRisky: (path: string, session: unknown) => boolean;
    isFileDirty: (path: string) => boolean;
    registerPendingApproval: (session: AIDeleteSession, toolMessage: Record<string, unknown>, approval: Record<string, unknown>, notifyBody: string) => Promise<{ approved: boolean; cancelled?: boolean; permanent?: boolean; }>;
};
/**
 * @param {AIDeletePathDeps} deps
 */
export function createAIDeletePath(deps: AIDeletePathDeps) {
    // 删除清单的单条解析（case delete_path 用，异常由调用方整单捕获）：路径解析 →
    // 存在性 + 影响面（文件大小 / 目录条目数，照 list_dir 目录树口径）→ 删除前快照
    // （仅文件：Go 侧 Backup 自读 absPath，content 传空即可拿到真实内容——删错的文件
    // 除了回收站还有 wipeguard 一层；目录靠回收站与 L3 兜底）。
    /**
     * @param {string} raw
     * @param {AIDeleteSession} session
     * @returns {Promise<AIDeleteEntry>}
     */
    async function resolveDeleteEntry(raw: string, session: AIDeleteSession): Promise<AIDeleteEntry> {
        const resolved = await deps.resolveWritePath(raw, session);
        const relPath = deps.aiRelPath(deps.sessionScopeRoot(session), resolved.path);
        deps.assertNotCognitionPath(relPath);
        // GetPathInfo / ReadDirTree 在生成的 backend.d.ts 里仍是 unknown 档（结构体未解析），
        // 按本工具实际消费的字段局部收窄；Go 侧结构变化时由运行时字段缺失自然暴露。
        let stat;
        try {
            stat =  (await deps.backend().GetPathInfo(resolved.path)) as ({ isDir?: boolean; size?: number; });
        } catch (e) {
            throw new Error('路径不存在或不可访问，请先用 read_file / glob 确认清单里的每一条路径');
        }
        const impact = {isDir: !!(stat && stat.isDir), entries: 0, truncated: false, size: stat && !stat.isDir ? (stat.size || 0) : 0};
        if (impact.isDir) {
            const tree =  (await deps.backend().ReadDirTree(resolved.path, 8)) as ({ total?: number; truncated?: boolean; } | null);
            impact.entries = (tree && tree.total) || 0;
            impact.truncated = !!(tree && tree.truncated);
        }
        const wipeguard = deps.wipeguardRef();
        if (wipeguard && !impact.isDir) {
            await wipeguard.backupWrite({
                sessionId: session.id,
                tool: 'delete_path',
                ws: deps.sessionScopeRoot(session),
                relPath,
                absPath: resolved.path,
                content: '',
                existed: true,
            });
        }
        return {
            path: resolved.path,
            relPath,
            impact,
            outOfWorkspace: resolved.outOfWorkspace,
            appDataSensitive: !!resolved.appDataSensitive,
            riskyPath: deps.isAutoWriteRisky(resolved.path, session),
            dirty: deps.isFileDirty(resolved.path),
        };
    }

    // 删除审批（delete_path）：无 diff、无「记住」——卡上是逐条清单 + 影响面汇总 +
    // 回收站说明；模型传 permanent 或清单含超大文件时由卡片提示 / 红块（人工拍板不可逆）。
    // relPath 多条时取「共 N 个条目」（卡头 / 收起条 / 审计 subject 消费）。
    /**
     * @param {AIDeleteSession} session
     * @param {Record<string, unknown>} toolMessage
     * @param {{tool?: string, permanent?: boolean, entries?: AIDeleteEntry[], totalEntries?: number, anyTruncated?: boolean, totalSize?: number}} info
     * @returns {Promise<{approved: boolean, cancelled?: boolean, permanent?: boolean}>}
     */
    async function requestDeleteApproval(session: AIDeleteSession, toolMessage: Record<string, unknown>, info: { tool?: string; permanent?: boolean; entries?: AIDeleteEntry[]; totalEntries?: number; anyTruncated?: boolean; totalSize?: number; }): Promise<{ approved: boolean; cancelled?: boolean; permanent?: boolean; }> {
        const entries = info.entries || [];
        const single = entries.length === 1 ? entries[0] : null;
        const approval = {
            state: 'pending',
            kind: 'delete',
            tool: info.tool || 'delete_path',
            path: single ? single.path : '',
            relPath: single ? single.relPath : '共 ' + entries.length + ' 个条目',
            outOfWorkspace: entries.some((e) => e.outOfWorkspace),
            permanent: !!info.permanent,
            impact: {
                totalEntries: info.totalEntries || 0,
                anyTruncated: !!info.anyTruncated,
                entriesCount: entries.length,
                totalSize: info.totalSize || 0,
            },
            entries: entries.map((e) => ({relPath: e.relPath, impact: e.impact})),
            remember: '',
        };
        return deps.registerPendingApproval(session, toolMessage, approval,
            (session.title || '会话') + ' · 删除 ' + approval.relPath + '，需要你确认');
    }

    return {resolveDeleteEntry, requestDeleteApproval};
}
