// @ts-check
// ai-read-roots.js：工作区外读取的授权判定（纯函数层）。
// 背景：read_file/list_dir 的路径闸 aiResolveScopePath 把工作区根当硬边界，而应用本身
// 是任意路径查看器，用户点名的工作区外文件是高频正当需求。本模块只做判定，授权链路
// （按档分流：auto/full 直读、read/edit 审批、子代理报回指引）在 ai-panel.js 的
// resolveReadPathWithApproval。三层放行依据：
// ① 用户点名——审批只区分「谁想读」，用户在对话里明确给过的路径不再确认；
//    只认真用户消息：app 卡片（结算通知/跨会话投递/定时注入）、子代理 notice、
//    模型派单 task（from:'agent'）都不算点名——注入能改文件内容与模型输出，改不了真用户消息。
// ② 已批准读根——session.readRoots（审批卡「本会话记住」）/ config.approvedReadRoots
//    （「总是」）/ 项目规则 Read(...)（「本项目」），目录树语义（批准目录即批准其子树）。
// ③ 应用数据目录按档位分流（appDataAccessVerdict，2026-11-29 作者裁定）——含
//    ai-config.json（API 密钥）与会话数据：full 放行（命令通道本就能读，硬拒无实际意义）；
//    read 硬拒（只读档没有命令通道，硬拒是它唯一的安全防线）；edit/auto 弹审批卡交用户审核。
//    产物子树与会话沙盒两个例外始终可读（AI 自己的落盘区，不含密钥与会话正文）。
import {extractDrivePaths} from './ai-scope-redact.ts';

const READ_ROOTS_LIMIT = 200;

// 判定用到的最小消息形状（真实会话消息字段多于此，只声明本层读的字段）。
type ReadRootsMessageLike = {
    role?: string;
    app?: unknown;
    notice?: unknown;
    from?: string;
    content?: unknown;
};
// 判定用到的最小会话形状。
type ReadRootsSessionLike = {
    messages?: ReadRootsMessageLike[];
};

// 单条路径归一：反斜杠→正斜杠、去尾分隔符。与 aiPathKey 的比较口径一致。
// value 是边界数据（session / config 里存的可能是任意 JSON 值），防御式归一。
/** @param {unknown} value @returns {string} */
export function normalizeReadRoot(value: unknown): string {
    return String(value == null ? '' : value).replace(/\\/g, '/').trim().replace(/\/+$/, '');
}

// 读根列表归一：去空、大小写不敏感去重、上限 200（同 session.approvedPaths 的上限惯例）。
/** @param {unknown} list @returns {string[]} */
export function normalizeReadRoots(list: unknown): string[] {
    const out = [];
    const seen = new Set();
    for (const item of Array.isArray(list) ? list : []) {
        const path = normalizeReadRoot(item);
        if (!path) continue;
        const key = path.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(path);
        if (out.length >= READ_ROOTS_LIMIT) break;
    }
    return out;
}

// root 是否覆盖 path（相等或在 root 子树下）。与 ai-panel.js 的 aiPathInside 同式：
// 大小写不敏感、只认完整目录段（root+'/' 前缀），避免 D:/a/b 误伤 D:/a/bc。
/** @param {string} root @param {string} path @returns {boolean} */
export function readRootCovers(root: string, path: string): boolean {
    const r = normalizeReadRoot(root).toLowerCase();
    const p = normalizeReadRoot(path).toLowerCase();
    if (!r || !p) return false;
    return p === r || p.startsWith(r + '/');
}

/** @param {string[] | null | undefined} roots @param {string} path @returns {boolean} */
export function readRootCoversAny(roots: string[] | null | undefined, path: string): boolean {
    return (Array.isArray(roots) ? roots : []).some((root) => readRootCovers(root, path));
}

// 把一个新批准的目录并进读根列表：已被覆盖的不重复加；新根覆盖了旧根（批准更大目录）
// 时替换掉被包含的旧根。返回新数组，不改入参。
/** @param {string[] | null | undefined} list @param {string} rootDir @returns {string[]} */
export function addReadRoot(list: string[] | null | undefined, rootDir: string): string[] {
    const roots = normalizeReadRoots(list);
    const root = normalizeReadRoot(rootDir);
    if (!root || readRootCoversAny(roots, root)) return roots;
    const merged = roots.filter((item) => !readRootCovers(root, item));
    merged.push(root);
    return normalizeReadRoots(merged);
}

// 真用户消息判定：composer 输入的 user 消息。带 app 元数据（应用消息卡片）、
// notice 标记（子代理收件箱消费的注入消息）、from:'agent'（模型派单 task）都不算。
/** @param {ReadRootsMessageLike | null | undefined} message @returns {boolean} */
function isGenuineUserMessage(message: ReadRootsMessageLike | null | undefined): boolean {
    return !!message && message.role === 'user' && !message.app && !message.notice && message.from !== 'agent';
}

// 用户是否在会话里点名过该路径（点名的文件/目录与其子树都算）。
// 扫全量 user 消息：只在「工作区外路径解析失败」这条低频路径上调用，成本可忽略。
/** @param {ReadRootsSessionLike | null | undefined} session @param {string} path @returns {boolean} */
export function userNamedPath(session: ReadRootsSessionLike | null | undefined, path: string): boolean {
    const target = normalizeReadRoot(path);
    if (!target) return false;
    const messages = session && Array.isArray(session.messages) ? session.messages : [];
    for (const message of messages) {
        if (!isGenuineUserMessage(message) || typeof message.content !== 'string') continue;
        for (const mentioned of extractDrivePaths(message.content)) {
            if (readRootCovers(mentioned, target)) return true;
        }
    }
    return false;
}

// 产物子目录：与 Go 侧 internal/aiartifact.DirName 同值。它是应用数据目录下**唯一**
// 对 AI 可读的子树——里面只有工具结果全文与子代理转录，既没有密钥（ai-config.json）
// 也没有会话正文（ai-sessions/）。上下文里「全文在 xxx」的指针指的就是这里。
export const ARTIFACT_DIR_NAME = 'ai-artifacts';

// 会话沙盒子目录：与 Go 侧 internal/aibacking.DirName 同值（`<appData>/ai-workspaces/<sessionId>`）。
// 未绑定工作区的会话（含 harness 窗口里的会话沙盒）以它为作用域根。
export const BACKING_DIR_NAME = 'ai-workspaces';

// 产物根（appDir/ai-artifacts）；appDir 为空时返回空串。
/** @param {string} appDir @returns {string} */
export function artifactRootOf(appDir: string): string {
    const dir = normalizeReadRoot(appDir);
    return dir ? dir + '/' + ARTIFACT_DIR_NAME : '';
}

// 沙盒根（appDir/ai-workspaces）；appDir 为空时返回空串。
/** @param {string} appDir @returns {string} */
export function backingRootOf(appDir: string): string {
    const dir = normalizeReadRoot(appDir);
    return dir ? dir + '/' + BACKING_DIR_NAME : '';
}

// path 是否落在产物子树里。读它就是「读回自己落盘的工具结果」，不走工作区授权链。
/** @param {string} path @param {string} appDir @returns {boolean} */
export function isArtifactPath(path: string, appDir: string): boolean {
    const artifacts = artifactRootOf(appDir);
    return !!artifacts && readRootCovers(artifacts, path);
}

// path 是否落在会话沙盒子树里。它是**会话自己的沙盒目录**（AI 创建、只含 AI 写的文件），
// 与 ai-sessions / ai-config.json 那些真正含密钥的子树平级但互不包含，所以对 AI 开放是安全的。
/** @param {string} path @param {string} appDir @returns {boolean} */
export function isBackingPath(path: string, appDir: string): boolean {
    const backing = backingRootOf(appDir);
    return !!backing && readRootCovers(backing, path);
}

// 应用数据目录硬拒：path 在 appDir 下时返回拒绝文案，否则返回 null。
// 两处例外（都是「AI 自己的落盘区」，不含密钥也不含会话正文）：
//   · 产物子树 ai-artifacts（工具结果全文 / 子代理转录）；
//   · 会话沙盒 ai-workspaces（未绑定工作区会话的作用域根）。
// 缺了后者，harness 下的会话沙盒会被自己这条硬拒规则挡死——AI 连自己沙盒里的文件都读写不了。
/** @param {string} path @param {string} appDir @returns {string | null} */
export function sensitiveReadDenyReason(path: string, appDir: string): string | null {
    const dir = normalizeReadRoot(appDir);
    if (!dir || !readRootCovers(dir, path)) return null;
    if (isArtifactPath(path, appDir)) return null;
    if (isBackingPath(path, appDir)) return null;
    return '拒绝读取：该路径位于应用数据目录（含 API 密钥与会话数据），AI 不读取其中的文件；' +
        '如需查看请用主界面直接打开。';
}

// 扫描类工具（search_text / glob）的起点不能「包含」应用数据目录：目录树语义下会把
// ai-config.json 等密钥文件扫进结果（单文件读取只有目标文件一个入口，不存在这个面）。
// 起点本身位于应用数据目录内的情况由 sensitiveReadDenyReason 负责，这里只挡严格祖先。
/** @param {string} root @param {string} appDir @returns {string | null} */
export function scanRootDenyReason(root: string, appDir: string): string | null {
    const r = normalizeReadRoot(root);
    const dir = normalizeReadRoot(appDir);
    if (!r || !dir) return null;
    if (!readRootCovers(r, dir) || readRootCovers(dir, r)) return null;
    return '拒绝搜索：该目录包含应用数据目录（含 API 密钥与会话数据），AI 不扫描其中内容；' +
        '请把 path 缩小到不含它的子目录。';
}

// 读类工具的应用数据目录敏感性判定（顺序：路径在目录内 → 扫描起点包含目录）。
// 本函数只判「路径是否敏感」，不看档位；档位分流（full 放行 / read 硬拒 / edit·auto
// 弹卡）由 appDataAccessVerdict 负责。必须在作用域解析的最终绝对路径上调用，且先于
// 「在范围内直接放行」——full 档下 appdata 路径 inScope=true，漏了顺序就绕过分流。
// opts.scanRoot 表示 search_text / glob 的目录起点。
/** @param {string} path @param {string} appDir @param {{scanRoot?: boolean} | null | undefined} [opts] @returns {string | null} */
export function hardReadDenyReason(path: string, appDir: string, opts?: { scanRoot?: boolean; } | null | undefined): string | null {
    const deny = sensitiveReadDenyReason(path, appDir);
    if (deny) return deny;
    return opts && opts.scanRoot ? scanRootDenyReason(path, appDir) : null;
}

// 写类工具的应用数据目录敏感性判定（2026-11-28 写工作区外放行时补的对称闸）。判定与
// 例外同 sensitiveReadDenyReason：产物子树是「AI 自己落盘的工具结果」，会话沙盒是未绑定
// 工作区会话的作用域根，两者照常可写；其余子树含 ai-config.json（API 密钥）与会话正文。
// 本函数只判「路径是否敏感」，不看档位；档位分流由 appDataAccessVerdict 负责。
/** @param {string} path @param {string} appDir @returns {string | null} */
export function sensitiveWriteDenyReason(path: string, appDir: string): string | null {
    const dir = normalizeReadRoot(appDir);
    if (!dir || !readRootCovers(dir, path)) return null;
    if (isArtifactPath(path, appDir)) return null;
    if (isBackingPath(path, appDir)) return null;
    return '拒绝写入：该路径位于应用数据目录（含 API 密钥与会话数据），AI 不写入其中的文件；' +
        '如需保存请写到工作区内的路径。';
}

// 兼容别名：保留旧导出名，供尚未迁移的调用方 / 外部测试使用。
export const hardWriteDenyReason = sensitiveWriteDenyReason;

/**
 * 应用数据目录访问的档位裁决（2026-11-29 作者裁定，取代「任何档位硬拒」）。
 * 背景：full 档本就能用 run_command 直读任意文件，硬拒只是纸面约束；read 档没有
 * 命令通道，硬拒是它唯一的安全防线；edit/auto 介于两者之间，交用户审批卡决定。
 *
 * @param {'read'|'edit'|'auto'|'full'} scope 当前权限档
 * @param {string} path 目标绝对路径
 * @param {string} appDir 应用数据根目录
 * @param {'read'|'write'} kind 动作类别
 * @param {{scanRoot?: boolean} | null | undefined} [opts] scanRoot=true 时额外挡「扫描起点包含 appDir」
 * @returns {{verdict: 'pass'|'deny'|'ask', reason: string | null}}
 *   pass=放行；deny=硬拒（不弹卡）；ask=弹审批卡（reason 作为卡片提示文案）
 */
export function appDataAccessVerdict(scope: 'read' | 'edit' | 'auto' | 'full', path: string, appDir: string, kind: 'read' | 'write', opts?: { scanRoot?: boolean; } | null | undefined): { verdict: 'pass' | 'deny' | 'ask'; reason: string | null; } {
    const sensitive = kind === 'write'
        ? sensitiveWriteDenyReason(path, appDir)
        : hardReadDenyReason(path, appDir, opts);
    if (!sensitive) return {verdict: 'pass', reason: null};
    // full：命令通道本就能读，硬拒无实际意义，放行。
    if (scope === 'full') return {verdict: 'pass', reason: null};
    // read：只读档没有命令通道，硬拒是唯一防线，连审批卡都不给。
    if (scope === 'read') return {verdict: 'deny', reason: sensitive};
    // edit / auto：弹审批卡交用户审核。文案直接生成干净的征询语气，不靠替换拒绝文案——
    // scanRoot 场景（起点包含 appDir）与「请用主界面打开」的尾巴在替换后会语义矛盾。
    const isScan = !!(opts && opts.scanRoot);
    const action = kind === 'write' ? '写入' : (isScan ? '扫描' : '读取');
    const ask = '该路径' + (isScan ? '（扫描起点）' : '') + '位于应用数据目录（含 API 密钥与会话数据），' +
        '是否允许 AI ' + action + '？请确认放行范围。';
    return {verdict: 'ask', reason: ask};
}
