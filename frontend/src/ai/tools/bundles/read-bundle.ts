// read-bundle.ts：只读工具的执行体（AP-15a 自 ai-panel.js 的 executeToolInner switch 抽出）——
// list_dir / read_file / code_outline / read_image / read_video / search_text / glob 七个只读工具。
// 全部经 resolveReadPathWithApproval 走同一条读授权链（越界弹审批卡、只读档直接放行），
// 输出一律经 redactToolText 脱敏后再交给模型；卡片跳转目标（targetPath/targetLine）写在
// ctx.toolMessage 上，由工具卡渲染。
// 派发口径：本 bundle 并入 tools/ai-tool-registry，executeToolInner 的「计划模式闸 → mcp__ /
// plugin__ 旁路 → deny-only 兜底 → 查表 → 预载 → switch」顺序不变，只读工具在查表处直达，
// 不再落到 switch。deps 全为宿主直传的函数/对象（getter 活引用），模块内不写宿主闭包状态。

import { AI_IMAGE_MAX_BASE64 } from '../../core/ai-constants.ts';
import { AI_WRITE_SCOPES } from '../../core/ai-constants.ts';
import { aiClampInt } from '../../core/ai-constants.ts';
import { aiNormalizeImage } from '../../core/ai-constants.ts';
import { normalizePath as aiNormalizePath } from '../../session/ai-session-scope.ts';
import { aiNormalizeVideo } from '../../core/ai-constants.ts';
import { aiTextOf } from '../../core/ai-constants.ts';
import { aiVideoFromSrc } from '../../core/ai-constants.ts';
import { applySectionEdits } from '../../../core/code-outline.ts';
import { buildDiffPreview } from '../../chat/ai-diff-view.ts';
import { computeLineDiff } from '../../chat/ai-diff-view.ts';
import { detectLanguage } from '../../../core/code-outline.ts';
import { diffStats } from '../../chat/ai-diff-view.ts';
import { filterSearchResult } from '../ai-search-advanced.ts';
import { filterSearchResultToFile } from '../ai-search-advanced.ts';
import {fnv1a} from '../../chat/ai-tool-failure-guard.ts';
import {stageCompactObservation} from '../../chat/ai-compact-evidence.ts';
import { formatSearchAnswer, relativeToRoot } from '../ai-search-advanced.ts';
import { globMatchPath } from '../ai-file-tools.ts';
// 限定路径的显示口径：附加目录成员显示限定名（api::src/x.json），可被模型直接回填。
import { workspaceMemberLabel, workspaceScanPrefix } from '../../core/ai-workspace-paths.ts';
import { humanSizeBytes } from '../ai-file-tools.ts';
import { missingFileHint } from '../ai-path-hints.ts';
import { normalizeAppMessage } from '../../security/ai-app-message.ts';
import { inspectReadWindow } from '../ai-file-tools.ts';
import { formatToolArgumentMessage } from '../ai-tool-contract.ts';
import { newSearchRequestId } from '../ai-search-advanced.ts';
import { normalizeSearchOptions } from '../ai-search-advanced.ts';
import { normalizeWorktreeState } from '../ai-worktree.ts';
import { outlineForLanguage } from '../../../core/code-outline.ts';
import { planSectionComments } from '../../../core/code-outline.ts';
import { prepareImagePayload } from '../ai-image-encode.ts';
import { readWindowOf } from '../ai-file-tools.ts';
import { recordRead } from '../../security/ai-write-guard.ts';
import { toolErrorText } from '../../chat/ai-tool-failure-guard.ts';
import { renderDirTreeText } from '../ai-file-tools.ts';
import type {AIPathFn} from '../../core/ai-contract-types.ts';
// backend.d.ts 是自动生成的绑定面；本模块只读路径，消费的多数方法返回仍是 unknown 档，
// 按本模块实际消费字段覆盖签名（口径同 ai-worktree.ts 的 WorktreeBackend）。
type Backend = import('../../../types/backend').Backend;

// ReadDirTree / ReadDir / FindFiles 的 Go 结构体在 backend.d.ts 未解析（unknown 档），
// 这里按消费字段给出最小形状——不是第二份真相，Go 字段名以绑定 JSON 为准。
type DirTreeListing = {
    depth?: number;
    root?: {children?: unknown} | null;
    truncated?: boolean;
    total?: number;
};
type DirListing = {
    entries: Array<{name: string; isDir: boolean; size?: number}>;
    truncated?: boolean;
    total?: number;
};
type FindFilesResult = {
    files: Array<{path: string; size?: number}>;
    truncated?: boolean;
};
// 二进制文档提取（Go 侧 ExtractDocumentText）：Office 出结构化文本，压缩包出条目清单。
// 旧后端没有该绑定时方法为 undefined，read_file 退回按文本读。
type DocumentExtract = {
    kind?: string;
    title?: string;
    text?: string;
    truncated?: boolean;
    warnings?: string[];
};
const DOC_EXTRACT_EXTS = new Set(['docx', 'xlsx', 'xlsm', 'pptx', 'zip', 'tar', 'gz', 'tgz', 'bz2']);

function docExtractExtOf(path: unknown): string {
    const base = String(path || '').replace(/\\/g, '/').split('/').pop() || '';
    const dot = base.lastIndexOf('.');
    return dot < 0 ? '' : base.slice(dot + 1).toLowerCase();
}

const DOC_KIND_LABELS: Record<string, string> = {
    docx: 'Word 文档', xlsx: 'Excel 工作簿', pptx: 'PowerPoint 演示文稿',
    zip: 'ZIP 压缩包', tar: 'TAR 压缩包', gz: 'GZIP 压缩包', bz2: 'BZIP2 压缩包',
};
type ReadBackend = Omit<Backend,
    'ReadDirTree' | 'ReadDir' | 'FindFiles' |
    'SearchWorkspace' | 'SearchWorkspaceFiltered' | 'SearchWorkspaceAdvanced' |
    'ExtractDocumentText'> & {
    ReadDirTree: (path: string, depth: number) => Promise<DirTreeListing | null>;
    ReadDir: (path: string, limit: number) => Promise<DirListing | null>;
    FindFiles: (root: string, pattern: string, maxResults: number) => Promise<FindFilesResult | null>;
    SearchWorkspace: (root: string, query: string, caseSensitive: boolean, maxResults: number) => Promise<unknown>;
    SearchWorkspaceFiltered: (root: string, query: string, caseSensitive: boolean, maxResults: number, pattern: string) => Promise<unknown>;
    SearchWorkspaceAdvanced: (root: string, query: string, opts: unknown) => Promise<unknown>;
    ExtractDocumentText?: (path: string) => Promise<DocumentExtract | null>;
};

// readTextFile 宿主实现（ai-panel.js）：backend.OpenFile 的 {text, data} 投影；
// data 的 mtime/size/eol/enc/hasBom 是 write-guard 指纹与落盘回灌消费的字段。
type ReadTextResult = {
    text: string;
    data: {mtime?: string; size?: number; eol?: string; enc?: string; hasBom?: boolean};
};

// 读授权链的返回（tools-functions-factory.ts 的 resolveReadPathWithApproval）：
// ok=false 带用户可见的拒绝文案；ok=true 带授权后的绝对路径。
type ReadPathApproval = {ok: false; message: string} | {ok: true; path: string};
// resolveScanRoot 在单文件起点（search_text 专属）额外带 fileOnly/parent 两个口径字段。
type ScanRootApproval = {ok: false; message: string} | {ok: true; path: string; fileOnly?: boolean; parent?: string};

// wipe-guard 实例的最小消费面（preCommand 取基线 / postCommand 对比 / backupWrite 写前备份）。
type WipeGuardLike = {
    preCommand: (root: unknown) => Promise<unknown>;
    postCommand: (snapshot: unknown) => Promise<unknown>;
    backupWrite: (call: {sessionId: string; tool: string; ws: unknown; relPath: string; absPath: string; content: string; existed: boolean}) => Promise<unknown>;
};

type ReadBundleDeps = {
    aiRelPath: AIPathFn<'aiRelPath'>;
    applyWorkspaceWrite: (session: unknown, toolMessage: unknown, info: {
        tool: string; path: string; relPath: string; outOfWorkspace?: boolean; appDataSensitive?: boolean;
        content: string; eol?: string; hasBom?: boolean; enc?: string; expectMtime?: string; newFile: boolean;
        added: number; removed: number; truncated?: boolean; diff?: ReadonlyArray<unknown>;
    }) => Promise<string>;
    assertNotCognitionPath: (relPath: string) => void;
    backend: ReadBackend;
    currentScopeOf: (session: unknown) => string;
    entryOf: (session: unknown) => {modalities?: {image?: boolean}} | null | undefined;
    formatOutlineText: (shown: string, outline: unknown, opts?: {
        sectionsOnly?: boolean; offset?: unknown; limit?: unknown; section?: unknown;
    }) => string;
    gateWebTarget: (target: unknown, ctx: unknown, toolName: string) => Promise<string>;
    imageLimits: () => import('../ai-image-policy.ts').ImageLimits;
    queueSessionImage: (session: unknown, message: unknown) => void;
    readTextFile: (path: string, maxChars: number | null, allowLarge?: boolean) => Promise<ReadTextResult>;
    redactToolText: (text: unknown, session: unknown) => string;
    resolveReadPathWithApproval: (ctx: unknown, toolName: string, inputPath: unknown, opts?: {scanRoot?: boolean}) => Promise<ReadPathApproval>;
    resolveScanRoot: (ctx: unknown, toolName: string, inputPath: unknown, opts?: {allowFile?: boolean}) => Promise<ScanRootApproval>;
    resolveWritePath: (path: unknown, session: unknown) => Promise<{path: string; outOfWorkspace?: boolean; appDataSensitive?: boolean}>;
    sessionScopeRoot: (session: unknown) => string;
    videoCapableOf: (session: unknown) => boolean;
    wipeguardRef: () => WipeGuardLike | null;
};

/**
 * deps：宿主注入的读授权链、后端读写、脱敏与窗口工具
 */
export function createReadToolHandlers(deps: ReadBundleDeps) {
    const {aiRelPath, applyWorkspaceWrite, assertNotCognitionPath, backend, currentScopeOf, entryOf, formatOutlineText, gateWebTarget, imageLimits, queueSessionImage, readTextFile, redactToolText, resolveReadPathWithApproval, resolveScanRoot, resolveWritePath, sessionScopeRoot, videoCapableOf, wipeguardRef} = deps;
    return {
        list_dir: async (input: any, ctx: any) => {
            const rel = aiTextOf(input.path).trim() || '.';
            const depth = Math.max(1, Math.min(8, Math.round(Number(input.depth) || 1)));
            // 递归时整个子树都在授权范围内：授权粒度记目录本身，与 search_text 的起点同语义
            const resolved = await resolveReadPathWithApproval(ctx, 'list_dir', rel, depth > 1 ? {scanRoot: true} : undefined);
            if (!resolved.ok) return toolErrorText('DENY', resolved.message);
            const path = resolved.path;
            // 目录标题：附加目录成员用限定名（api::src），主目录与工作区外保持原输入（逐字不变）
            const dirLabel = workspaceMemberLabel(sessionScopeRoot(ctx.session), path) || rel;
            if (depth > 1) {
                const tree = await backend.ReadDirTree(path, depth);
                const lines = ['目录：' + redactToolText(dirLabel, ctx && ctx.session) + '（递归 ' + (tree ? tree.depth : depth) + ' 层）'];
                const treeLines = renderDirTreeText(tree && tree.root ? tree.root.children : null);
                if (treeLines.length) lines.push(...treeLines);
                else lines.push('（空目录）');
                if (tree && tree.truncated) {
                    lines.push('…（条目超预算已截断：共收录 ' + tree.total + ' 项，树不完整；可收窄 path 或改用 glob）');
                }
                return lines.join('\n');
            }
            const listing = await backend.ReadDir(path, 200);
            const entries = (listing && listing.entries) || [];
            const lines = ['目录：' + redactToolText(dirLabel, ctx && ctx.session)];
            for (const entry of entries) {
                const sizeText = entry.isDir ? '' : humanSizeBytes(entry.size);
                lines.push((entry.isDir ? '[D] ' : '[F] ') + entry.name + (sizeText ? '（' + sizeText + '）' : ''));
            }
            if (lines[0] === '目录：' + dirLabel) {
                const items = entries.map((e:any) => e.name);
                stageCompactObservation(ctx?.toolMessage, {kind:'set',root:dirLabel,items,
                    partial:!!listing?.truncated,total:listing?.total ?? (listing?.truncated ? 0 : items.length),offset:0});
            }
            if (!entries.length) lines.push('（空目录）');
            if (listing && listing.truncated) {
                lines.push('…（条目过多已截断：共 ' + (listing.total != null ? listing.total : entries.length + '+') + ' 项，只列前 ' + entries.length + ' 项）');
            }
            return lines.join('\n');
        },
        read_file: async (input: any, ctx: any) => {
            const checked = inspectReadWindow(input);
            if (!checked.ok) {
                return toolErrorText(checked.issue.code,
                    formatToolArgumentMessage({...checked.issue, category: 'invalid_arguments', retryable: true}), true);
            }
            // 非法窗口在路径授权、磁盘读取与文档提取之前就拒绝；两种读取共用同一个已验证窗口。
            const window = checked.window;
            const resolved = await resolveReadPathWithApproval(ctx, 'read_file', input.path);
            if (!resolved.ok) return toolErrorText('DENY', resolved.message);
            const path = resolved.path;
            // 二进制文档（Office / 压缩包）走提取通道：不经 OpenFile 的 hex 视图
            const extractExt = docExtractExtOf(path);
            if (DOC_EXTRACT_EXTS.has(extractExt) && typeof backend.ExtractDocumentText === 'function') {
                let docExtract;
                try {
                    docExtract = await backend.ExtractDocumentText(path);
                } catch (err: any) {
                    const hint = await missingFileHint(err, input.path, path, ctx);
                    if (hint) return hint;
                    return toolErrorText('ERROR', '文档文本提取失败：' + ((err && err.message) || err));
                }
                if (!docExtract || !docExtract.text) {
                    return toolErrorText('ERROR', '文档里没有可提取的文本：' + (input.path || path));
                }
                if (ctx && ctx.toolMessage) {
                    ctx.toolMessage.targetPath = path;
                    ctx.toolMessage.targetLine = 1;
                }
                const kindLabel = DOC_KIND_LABELS[String(docExtract.kind || extractExt)] || '文档';
                const view = readWindowOf(docExtract.text, window);
                const notes = [];
                if (docExtract.title) notes.push('标题：' + docExtract.title);
                if (docExtract.truncated) notes.push('提取已截断，只含前部分内容');
                if (Array.isArray(docExtract.warnings)) notes.push(...docExtract.warnings.slice(0, 3));
                if (view.startLine != null) notes.push('行 ' + view.startLine + '-' + view.endLine + '，共 ' + view.totalLines + ' 行');
                let head = '文档：' + redactToolText(input.path || path, ctx && ctx.session) +
                    '（' + kindLabel + (notes.length ? '，' + notes.join('；') : '') + '）\n\n';
                head += view.text + (view.hint ? '\n' + view.hint : '');
                return head;
            }
            let read;
            try {
                read = await readTextFile(path, null);
            } catch (err: any) {
                const hint = await missingFileHint(err, input.path, path, ctx);
                if (hint) return hint; // 不存在 → 给模型可行动的替代路径，省一轮 glob
                throw err;
            }
            // 记录读取时磁盘指纹：write_file 陈旧性防护的基线（见 ai-write-guard.js）
            recordRead(ctx && ctx.session, path, read.data && read.data.mtime, read.data && read.data.size);
            const view = readWindowOf(read.text, window);
            // 卡片路径超链接的跳转行：窗口起始行（1-based）挂到工具卡
            if (ctx && ctx.toolMessage) {
                ctx.toolMessage.targetPath = path;
                ctx.toolMessage.targetLine = view.targetLine;
            }
            let head = '文件：' + redactToolText(input.path || path, ctx && ctx.session) + '（' + (read.data && read.data.size) + ' 字节';
            if (view.startLine != null) head += '，行 ' + view.startLine + '-' + view.endLine + '，共 ' + view.totalLines + ' 行';
            head += '）\n\n';
            const version = read.data?.mtime ? fnv1a(String(read.data.mtime)+'/'+read.data.size) : '';
            const target = input.path || path;
            if (view.startLine != null) {
                stageCompactObservation(ctx?.toolMessage,{kind:'lines',target,version,first:view.startLine,
                    last:view.nextStartLine != null ? view.nextStartLine-1 : view.endLine!,total:view.totalLines!});
            } else if (view.nextOffset != null && view.text.length) {
                stageCompactObservation(ctx?.toolMessage,{kind:'chars',target,version,first:view.nextOffset-view.text.length+1,
                    last:view.nextOffset,total:read.text.length});
            }
            return head + view.text + (view.hint ? '\n' + view.hint : '');
        },
        code_outline: async (input: any, ctx: any) => {
            const action = input.action === 'maintain' ? 'maintain' : 'read';
            // 双模式工具：read 走读授权链（工作区外 read/edit 弹卡、auto/full 直读、点名直读）；
            // maintain 是写操作，必须与 edit_file 同源走 aiResolveScopePath（非 full 档拒绝越界），
            // 否则 auto 档会用读授权放行工作区外路径、零审批写入（见 S4）。
            let path;
            let outOfWorkspace = false;
            let appDataSensitive = false;
            if (action === 'maintain') {
                if (!ctx || !ctx.session || !ctx.toolMessage) throw new Error('维护大纲缺少会话上下文');
                // 写闸四件套：计划模式零副作用 / 只读档无写权 / 无隔离区子代理只读 /
                // 路径不越界（越界不再硬拒：resolveWritePath 捕获后走 diff 审批卡）。
                if (ctx.session.planMode === true) throw new Error('计划模式下不能写入文件，请先退出计划模式');
                if (!AI_WRITE_SCOPES.includes(currentScopeOf(ctx.session))) {
                    throw new Error('维护大纲需要写权限：请把底部权限切到「每次询问」或更高');
                }
                if (ctx.session.parentSessionId && !normalizeWorktreeState(ctx.session.worktree)) {
                    throw new Error('子代理没有隔离区，不能写入主工作区文件');
                }
                const resolved = await resolveWritePath(input.path, ctx.session);
                path = resolved.path;
                outOfWorkspace = resolved.outOfWorkspace === true;
                appDataSensitive = resolved.appDataSensitive === true;
            } else {
                const resolved = await resolveReadPathWithApproval(ctx, 'code_outline', input.path);
                if (!resolved.ok) return toolErrorText('DENY', resolved.message);
                path = resolved.path;
            }
            let read;
            try {
                // 大纲只输出分节/函数/行号，不返回正文，故放开 10MB 闸（allowLarge）；
                // 后端 >100MB 硬闸与二进制拒绝仍由 readTextFile / OpenFile 照常拦截。
                read = await readTextFile(path, null, true);
            } catch (err: any) {
                const hint = await missingFileHint(err, input.path, path, ctx);
                if (hint) return hint;
                throw err;
            }
            recordRead(ctx && ctx.session, path, read.data && read.data.mtime, read.data && read.data.size);
            if (ctx && ctx.toolMessage) ctx.toolMessage.targetPath = path;
            const langId = aiTextOf(input.language).trim() || detectLanguage(path, read.text).id;
            const outline = outlineForLanguage(read.text, langId);
            const shown = redactToolText(input.path || path, ctx && ctx.session);

            if (action === 'read') {
                return formatOutlineText(shown, outline, {
                    sectionsOnly: !!input.sectionsOnly,
                    offset: input.offset,
                    limit: input.limit,
                    section: input.section,
                }) + '\n\n（语言：' + outline.language + '。大纲仅供定位；要某段正文请用 read_file 指定 startLine/endLine。）';
            }

            // ---- maintain：把语义分区写成分节注释，走与 edit_file 同源的写守卫 ----
            if (!Array.isArray(input.sections) || !input.sections.length) {
                throw new Error('maintain 需要提供 sections（5~10 个语义分区，每项含语义标题与符号名）');
            }
            if (input.sections.length > 20) throw new Error('sections 过多（上限 20 个分区）');
            const relPath = aiRelPath(sessionScopeRoot(ctx.session), path);
            assertNotCognitionPath(relPath);
            const edits = planSectionComments(read.text, langId, input.sections);
            if (!edits.length) return '没有可写入的分节：符号名未匹配到任何函数/类，或分区为空。先用 read 拿准确符号名再试。';
            const next = applySectionEdits(read.text, edits);
            if (next === read.text) return '文件内容未变化：' + relPath;
            const wipeguard = wipeguardRef();
            if (wipeguard) {
                await wipeguard.backupWrite({
                    sessionId: ctx.session.id, tool: 'code_outline',
                    ws: sessionScopeRoot(ctx.session), relPath, absPath: path, content: read.text,
                    existed: true,
                });
            }
            const ops = computeLineDiff(read.text, next);
            const stats = diffStats(ops);
            const preview = buildDiffPreview(ops);
            const msg = await applyWorkspaceWrite(ctx.session, ctx.toolMessage, {
                tool: 'code_outline', path, relPath, outOfWorkspace, appDataSensitive, content: next,
                eol: read.data.eol, hasBom: !!read.data.hasBom, enc: read.data.enc,
                expectMtime: (read.data && read.data.mtime) || '', newFile: false,
                added: stats.added, removed: stats.removed,
                truncated: preview.truncated, diff: preview.lines,
            });
            return msg + '（语言：' + langId + '，插入 ' + edits.length + ' 处分节注释）';
        },
        read_image: async (input: any, ctx: any) => {
            const target = aiTextOf(input.path).trim();
            // 公网图片直接传 URL：与本地文件共用同一条「图片进对话」注入链，只有取字节的通道不同
            const remote = /^https?:\/\//i.test(target);
            const session = ctx && ctx.session;
            if (!session) throw new Error('当前没有会话，无法把图片附加到对话');
            let path = '';
            let shown = '';
            if (remote) {
                // 联网开关与域名规则与 web_fetch 同源；内网 / 保留地址由 Go 侧 webValidateURL 兜底
                const blocked = await gateWebTarget(target, ctx, 'read_image');
                if (blocked) return blocked;
                shown = target;
            } else {
                // 与 read_file 同一条路径授权链（工作区外 read/edit 档弹卡、auto/full 直读、点名直读）
                const resolved = await resolveReadPathWithApproval(ctx, 'read_image', input.path);
                if (!resolved.ok) return toolErrorText('DENY', resolved.message);
                path = resolved.path;
                shown = redactToolText(input.path || path, session);
            }
            // modalities.image === false 才是「明确不支持」；字段缺省表示不清楚，放行由服务商判定
            const chatEntry = entryOf(session);
            if (chatEntry && chatEntry.modalities && chatEntry.modalities.image === false) {
                return '当前聊天模型未启用图像输入（设置 → AI → 该模型条目的「图像输入」），图片无法交给它看。' +
                    '不要重试：请让用户换用支持图像输入的模型，或改用文字/代码方式说明。';
            }
            let dataURL = '';
            let label = '图片';
            try {
                if (remote) {
                    if (!backend.WebFetchImage) throw new Error('当前版本不支持读取网络图片（请重新构建或更新应用）');
                    const fetched = await backend.WebFetchImage(target, 0);
                    dataURL = aiTextOf(fetched && fetched.dataUrl).trim();
                    if (!dataURL) throw new Error('没有取到图片内容');
                    label = aiTextOf(fetched && fetched.name).trim() || '网络图片';
                } else {
                    if (!backend.ReadImageAsDataURL) throw new Error('当前版本不支持读取图片');
                    dataURL = await backend.ReadImageAsDataURL(path);
                    label = String(input.path || path).split(/[\\/]/).pop() || '图片';
                }
            } catch (e: any) {
                const reason = (e && e.message) || String(e || '');
                if (remote) {
                    throw new Error('抓不了这张网图：' + reason +
                        '。只支持公网可直链访问的 png / jpg / webp / gif / bmp / svg（需要登录或防盗链的地址取不到）；' +
                        '文本页面请用 web_fetch。');
                }
                if (/不支持的图片格式|图片过大/.test(reason)) {
                    throw new Error('读不了这张图：' + reason + '（read_image 支持 png / jpg / webp / gif / bmp / svg）。' +
                        '文本内容请用 read_file。');
                }
                throw e;
            }
            const readLimits = imageLimits();
            const payload = await prepareImagePayload(dataURL, {
                maxDim: readLimits.maxNormalizedDimension,
                maxPixels: readLimits.maxImagePixels,
                maxDimension: readLimits.maxImageDimension,
                maxBase64: AI_IMAGE_MAX_BASE64,
                name: label,
            });
            const normalized = aiNormalizeImage(payload);
            if (!normalized) throw new Error('图片数据无法解析（格式不支持或压缩后仍然过大）');
            queueSessionImage(session, {
                role: 'user',
                content: '[图片：' + shown + '（read_image 自动附加）]',
                images: [normalized],
                app: normalizeAppMessage({kind: 'read-image', label: remote ? '读取网络图片' : '读取图片', icon: 'image'}),
                ts: Date.now(),
            });
            if (ctx && ctx.toolMessage) {
                if (remote) ctx.toolMessage.targetUrl = target;
                else ctx.toolMessage.targetPath = path;
            }
            return '已把图片附加到对话：' + shown + '（' + payload.width + '×' + payload.height + '，' +
                payload.mime + '，' + humanSizeBytes(payload.bytes) + '）。图片作为独立消息挂在工具结果之后，' +
                '直接按画面内容回答即可；不要再用 read_file 读它。';
        },
        read_video: async (input: any, ctx: any) => {
            const target = aiTextOf(input.path).trim();
            if (/^https?:\/\//i.test(target)) {
                // 能力型拒绝：换多少个 URL 都撞同一堵墙，所以走可累计的 NO_BACKEND（不是成功）
                return toolErrorText('NO_BACKEND', 'read_video 不支持公网 URL：只读本地/工作区 mp4 文件（网页视频无法直链转存）。');
            }
            const session = ctx && ctx.session;
            if (!session) throw new Error('当前没有会话，无法把视频附加到对话');
            // 与 read_file 同一条路径授权链（工作区外 read/edit 档弹卡、auto/full 直读、点名直读）
            const resolved = await resolveReadPathWithApproval(ctx, 'read_video', input.path);
            if (!resolved.ok) return toolErrorText('DENY', resolved.message);
            const path = resolved.path;
            const shown = redactToolText(input.path || path, session);
            // 与下发/目录/起轮门禁同一判定（协议 + 模态位），杜绝「下发放行、执行另判」的双口径
            if (!videoCapableOf(session)) {
                return '当前聊天模型或协议不支持视频输入（协议需 OpenAI 兼容，且模型条目勾选了「视频输入」），视频无法交给它看。' +
                    '不要重试：请让用户换用支持视频输入的模型与协议，或改用文字方式描述视频内容。';
            }
            if (!backend.ReadVideoAsDataURL) throw new Error('当前版本不支持读取视频');
            const dataURL = await backend.ReadVideoAsDataURL(path);
            const payload = aiVideoFromSrc(dataURL, String(path).split(/[\\/]/).pop());
            if (!payload) throw new Error('视频数据无法解析（当前仅支持 mp4，且不超过 16 MB）');
            const normalized = aiNormalizeVideo(payload);
            if (!normalized) throw new Error('视频数据无法解析（格式不支持或超过大小上限）');
            queueSessionImage(session, {
                role: 'user',
                content: '[视频：' + shown + '（read_video 自动附加）]',
                videos: [normalized],
                app: normalizeAppMessage({kind: 'read-video', label: '读取视频', icon: 'play'}),
                ts: Date.now(),
            });
            if (ctx && ctx.toolMessage) ctx.toolMessage.targetPath = path;
            return '已把视频附加到对话：' + shown + '（' + payload.mime + '，' +
                humanSizeBytes(payload.bytes) + '）。视频作为独立消息挂在工具结果之后，' +
                '直接按视频内容回答即可；不要再用 read_file 读它。';
        },
        search_text: async (input: any, ctx: any) => {
            const query = aiTextOf(input.query).trim();
            if (!query) throw new Error('搜索内容为空');
            const start = aiTextOf(input.path).trim();
            const resolvedRoot = await resolveScanRoot(ctx, 'search_text', start, {allowFile: true});
            if (!resolvedRoot.ok) return toolErrorText('DENY', resolvedRoot.message);
            const root = resolvedRoot.path;
            const fileOnly = !!resolvedRoot.fileOnly;
            const onlyFile = fileOnly ? root : '';
            const parentRoot = fileOnly ? (resolvedRoot.parent || '') : root;
            const hasAdvancedBackend = typeof backend.SearchWorkspaceAdvanced === 'function';
            // 旧后端不支持 FileOnly：退回父目录 + 文件名 pattern 的老办法
            const searchRoot = hasAdvancedBackend ? root : parentRoot;
            const opts = normalizeSearchOptions(input);
            const implicitPattern = fileOnly && !hasAdvancedBackend ? onlyFile.split(/[\\/]/).pop() : '';
            const pattern = opts.pattern || implicitPattern;
            let result;
            if (hasAdvancedBackend) {
                // 新后端：正则 / 全词 / 排除 / 聚合 / 上下文全部下推到 Go（两条扫描路径同语义）；
                // fileOnly 让 Go 直接以单个文件为根，不再遍历兄弟目录。
                // requestId 挂在 toolMessage 上：停止生成时 stopRunningToolMessages 调 CancelSearch 取消扫描。
                const requestId = newSearchRequestId();
                if (ctx && ctx.toolMessage) ctx.toolMessage.searchRequestId = requestId;
                try {
                    result = await backend.SearchWorkspaceAdvanced(searchRoot, query, {
                        caseSensitive: !!input.caseSensitive,
                        regex: opts.regex,
                        wholeWord: opts.wholeWord,
                        pattern,
                        excludePattern: opts.excludePattern,
                        outputMode: opts.outputMode,
                        context: opts.context,
                        offset: opts.offset,
                        limit: opts.limit,
                        fileOnly,
                        includeIgnored: !!input.includeIgnored,
                        requestId,
                    });
                } finally {
                    if (ctx && ctx.toolMessage) ctx.toolMessage.searchRequestId = '';
                }
            } else {
                const advanced = opts.regex || opts.wholeWord || opts.excludePattern ||
                    opts.outputMode !== 'content' || opts.context > 0 || opts.includeIgnored;
                if (advanced) {
                    // 同上：旧后端能力缺口，模型换参数也绕不过，按 NO_BACKEND 记账
                    return toolErrorText('NO_BACKEND',
                        '当前后端不支持高级搜索参数（regex / wholeWord / excludePattern / outputMode / context / includeIgnored），请更新应用后重试');
                }
                // 旧后端不支持分页：把扫描窗口放大到 offset+limit，前端过滤后再截。
                const legacyCap = Math.min(1000, opts.offset + opts.limit);
                result = (pattern && backend.SearchWorkspaceFiltered)
                    ? await backend.SearchWorkspaceFiltered(searchRoot, query, !!input.caseSensitive, 1000, pattern)
                    : await backend.SearchWorkspace(searchRoot, query, !!input.caseSensitive, pattern ? 1000 : legacyCap);
            }
            const rootNorm = aiNormalizePath(parentRoot).replace(/\/+$/, '');
            const filtered = filterSearchResult(result, pattern, rootNorm, globMatchPath);
            // 隐式文件名过滤不算用户过滤：不给模型看「按 xxx 过滤」的噪音
            if (!opts.pattern) filtered.note = '';
            const narrowed = onlyFile
                ? filterSearchResultToFile(filtered.result, onlyFile, rootNorm)
                : filtered.result;
            // 结果路径相对扫描起点：多源工作区里拼回限定名，模型才能把结果直接回填给其它工具
            const pathPrefix = workspaceScanPrefix(sessionScopeRoot(ctx.session), parentRoot);
            const onlyFileLabel = onlyFile ? (workspaceMemberLabel(sessionScopeRoot(ctx.session), onlyFile) || onlyFile) : '';
            let shown = 0;
            const answer = formatSearchAnswer(narrowed, opts, {
                onShown: (count:number) => { shown = count; },
                rootNorm,
                start,
                query,
                pathPrefix,
                filterNote: filtered.note,
                scopeNote: onlyFile ? '只搜索文件：' + onlyFileLabel + '（路径相对其所在目录）' : '',
            });
            if (shown && !narrowed?.cancelled && !onlyFile) {
                const rows = opts.outputMode === 'files' ? narrowed?.fileList : opts.outputMode === 'count' ? narrowed?.counts : narrowed?.hits;
                const items = (rows || []).slice(0,shown).map((hit:any) => pathPrefix + relativeToRoot(hit.path ?? hit,rootNorm) +
                    (hit.line && !hit.nameOnly ? ':'+hit.line : ''));
                stageCompactObservation(ctx?.toolMessage,{kind:'set',root:pathPrefix ? '.' : start || '.',items,
                    partial:true,refreshed:!!narrowed?.snapshotChanged,total:Number(narrowed?.total)||0,offset:Number(narrowed?.offset ?? opts.offset) || 0});
            }
            return answer;
        },
        glob: async (input: any, ctx: any) => {
            // 文件发现：Go FindFiles 只列名字与大小（不读内容），跳过表与时间预算与 search_text 共用。
            const pattern = aiTextOf(input.pattern).trim();
            if (!pattern) throw new Error('pattern 不能为空（如 *.go、src/**/*.ts）');
            if (!backend.FindFiles) throw new Error('当前版本不支持文件发现（请重新构建或更新应用）');
            const start = aiTextOf(input.path).trim();
            const resolvedRoot = await resolveScanRoot(ctx, 'glob', start);
            if (!resolvedRoot.ok) return toolErrorText('DENY', resolvedRoot.message);
            const root = resolvedRoot.path;
            const maxResults = aiClampInt(input.maxResults, 1, 1000, 300);
            const result = await backend.FindFiles(root, pattern, maxResults);
            const files = (result && result.files) || [];
            if (!files.length) {
                return '没有匹配的文件：' + pattern + (start ? '（起点：' + start + '）' : '') +
                    '；可放宽 pattern，或确认目录存在且已获授权。';
            }
            // Go 侧返回的 path 已相对 root（斜杠分隔）；起点不是范围根时在头部说明口径，避免误当工作区相对路径
            // 结果路径相对扫描起点：多源工作区里拼回限定名（api::src/config.json），
            // 模型把它直接交给 read_file / edit_file 时仍解析到同一个真实目标。
            const prefix = workspaceScanPrefix(sessionScopeRoot(ctx.session), root);
            const head = '匹配 ' + files.length + ' 个文件（pattern: ' + pattern +
                (start ? '，起点：' + start : '') + '）' +
                (prefix ? '；以下为可回填的路径（可直接交给其它工具）'
                    : (start ? '；以下路径相对该起点' : '；以下路径相对工作区根')) + '：';
            const lines = files.map((file) => prefix + file.path + (file.size ? '  ' + humanSizeBytes(file.size) : ''));
            stageCompactObservation(ctx?.toolMessage,{kind:'set',root:prefix ? '.' : start || '.',
                items:files.map((f:any)=>prefix+f.path),partial:!!result?.truncated,total:result?.truncated?0:files.length,offset:0});
            if (result && result.truncated) lines.push('…（结果已截断：缩小 pattern 或用 path 限定目录）');
            return head + '\n' + lines.join('\n');
        },
    };
}
