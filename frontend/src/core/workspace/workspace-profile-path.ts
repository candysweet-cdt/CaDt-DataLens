// Keep lexical planning separate from host-side authorization and disk checks.
import {legacyPathKey} from '../path-key.ts';
export type WorkspaceMember = {id: string; alias: string; path: string};
export type WorkspaceDataLocation = 'project' | 'app';
export type WorkspaceProfile = {
    workspaceDataLocation?: WorkspaceDataLocation;
    id: string; revision: number; name: string; icon: string; color: string; major: string;
    roots: WorkspaceMember[]; retiredAliases: string[];
};
export type WorkspaceProfileDraft = {
    workspaceDataLocation?: WorkspaceDataLocation;
    id: string; expectedRevision: number; name: string; icon: string; color: string;
    majorIndex: number; roots: WorkspaceMember[];
};
export type WorkspaceReference = {workspaceId: string; rootId: string; relativePath: string};
export type WorkspaceCandidate = WorkspaceReference & {
    revision: number; projectRoot: string; actualRoot: string; displayPath: string; isMajor: boolean;
};
export type WorkspacePathPurpose = 'file' | 'directory';
type Code = 'LEGACY' | 'INVALID_MEMBER_PATH' | 'PATH_ESCAPE' | 'ROOT_PROTECTED'
    | 'SOURCE_UNAVAILABLE' | 'STALE_REFERENCE' | 'UNSUPPORTED_MEMBER_PATH';
type Result = {code: 'OK'; target: WorkspaceCandidate} | {code: Code};

const allowedAliasRune = /^[\p{L}\p{N}._-]$/u;
const uriPrefix = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const reserved = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/i;
// Go strings.TrimSpace and simple rune-based lowercasing, not locale-specific case operations.
const trimAlias = (s: string) => s.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
const aliasText = (s: string) => trimAlias(s).normalize('NFC');
const simpleLower = (s: string) => Array.from(s, rune => rune === '\u0130' ? 'i' : rune.toLowerCase()).join('');
const aliasKey = (s: string) => simpleLower(aliasText(s));

export function validWorkspaceAlias(alias: string): boolean {
    const text = aliasText(alias);
    return text !== '' && text !== '.' && text !== '..' && Array.from(text).every(rune => allowedAliasRune.test(rune));
}

export function suggestWorkspaceAlias(name: string, occupied: readonly string[]): string {
    let generated = '';
    let replaced = false;
    let hasAllowed = false;
    for (const rune of aliasText(name)) {
        if (allowedAliasRune.test(rune)) {
            generated += rune;
            replaced = false;
            hasAllowed = true;
        } else if (!replaced) {
            generated += '-';
            replaced = true;
        }
    }
    const base = hasAllowed && validWorkspaceAlias(generated) ? generated : 'root';
    const keys = new Set(occupied.map(aliasKey));
    const key = aliasKey(base);
    if (!keys.has(key)) return base;
    let i = 2;
    while (keys.has(key + '-' + i)) i++;
    return base + '-' + i;
}

function foldRelative(raw: string, purpose: WorkspacePathPurpose): {code: 'OK'; path: string} | {code: Code} {
    const normalized = raw.replace(/\\/g, '/');
    if ((purpose !== 'directory' && purpose !== 'file') || normalized.startsWith('/') ||
        /[:<>"|?*\p{Cc}]/u.test(normalized)) return {code: 'INVALID_MEMBER_PATH'};
    const parts: string[] = [];
    for (const piece of normalized.split('/')) {
        if (!piece || piece === '.') continue;
        if (piece === '..') {
            if (parts.length === 0) return {code: 'PATH_ESCAPE'};
            parts.pop();
        } else {
            const stem = piece.split('.')[0].replace(/ +$/, '');
            if (/[. ]$/.test(piece) || reserved.test(stem)) return {code: 'INVALID_MEMBER_PATH'};
            parts.push(piece);
        }
    }
    if (!parts.length && purpose !== 'directory') return {code: 'ROOT_PROTECTED'};
    return {code: 'OK', path: parts.join('/')};
}

// Declared path fields may use this before any legacy normalization. Do not
// scan free text, URLs, patterns, shell commands or patch contents.
export function isWorkspaceQualifiedPath(raw: string): boolean {
    const text = raw.trim().replace(/^["']|["']$/g, '');
    const sep = text.indexOf('::');
    return sep >= 0 && !uriPrefix.test(text) && !/[/\\]/.test(text.slice(0, sep));
}

export function parseWorkspacePath(profile: WorkspaceProfile, raw: string, purpose: WorkspacePathPurpose, supported: boolean): Result {
    const sep = raw.indexOf('::');
    if (sep < 0 || uriPrefix.test(raw)) return {code: 'LEGACY'};
    const alias = raw.slice(0, sep);
    if (/[/\\]/.test(alias)) return {code: 'LEGACY'};
    if (!supported) return {code: 'UNSUPPORTED_MEMBER_PATH'};
    if (alias !== trimAlias(alias) || !validWorkspaceAlias(alias)) return {code: 'INVALID_MEMBER_PATH'};
    const rel = foldRelative(raw.slice(sep + 2), purpose);
    if (rel.code !== 'OK') return rel;
    const root = profile.roots.find(member => aliasKey(member.alias) === aliasKey(alias));
    if (!root) return {code: 'SOURCE_UNAVAILABLE'};
    return resolveWorkspaceReference(profile, {workspaceId: profile.id, rootId: root.id, relativePath: rel.path}, purpose);
}

export function resolveWorkspaceReference(profile: WorkspaceProfile, ref: WorkspaceReference, purpose: WorkspacePathPurpose): Result {
    if (!ref.workspaceId || ref.workspaceId !== profile.id || !ref.rootId) return {code: 'STALE_REFERENCE'};
    const rel = foldRelative(ref.relativePath, purpose);
    if (rel.code !== 'OK') return rel;
    const root = profile.roots.find(member => member.id === ref.rootId);
    const major = profile.roots.find(member => member.id === profile.major);
    if (!root || !major) return {code: 'STALE_REFERENCE'};
    return {code: 'OK', target: {
        ...ref, relativePath: rel.path, revision: profile.revision, projectRoot: major.path, actualRoot: root.path,
        displayPath: root.alias + '::' + rel.path, isMajor: root.id === major.id,
    }};
}

// Only for callers allowed to see the complete profile, including retired names.
export function missingWorkspaceAliasCode(profile: WorkspaceProfile, alias: string): 'RETIRED_ALIAS' | 'UNKNOWN_ALIAS' {
    return profile.retiredAliases.some(name => aliasKey(name) === aliasKey(alias)) ? 'RETIRED_ALIAS' : 'UNKNOWN_ALIAS';
}

// 成员引用 → 真实绝对路径。工作区配置由宿主发布，是可信来源；相对路径按成员根归一化。
// 找不到成员或路径越界时返回空串（调用方据此拒绝，不做任何猜测）。
export function workspaceReferenceAbsolutePath(profile: WorkspaceProfile, ref: WorkspaceReference, purpose: WorkspacePathPurpose = 'file'): string {
    const result = resolveWorkspaceReference(profile, ref, purpose);
    if (result.code !== 'OK') return '';
    const base = result.target.actualRoot.replace(/[\\/]+$/, '');
    return result.target.relativePath ? base + '/' + result.target.relativePath : base;
}

// Caller must furnish an already-verified target and canonical members from one disk snapshot.
export function workspaceCandidateFromCanonicalPath(profile: WorkspaceProfile, absolute: string, purpose: WorkspacePathPurpose): Result {
    const pieces = absolute.replace(/\\/g, '/').split('/');
    let ref: WorkspaceReference | undefined;
    for (const root of profile.roots) {
        const base = root.path.replace(/\\/g, '/').replace(/\/+$/, '');
        const win = /^[a-zA-Z]:/.test(base);
        if (!base || (!win && (!base.startsWith('/') || base.startsWith('//')))) continue;
        const dirs = base.split('/');
        if (pieces.length < dirs.length || !dirs.every((item, i) => win ? simpleLower(item) === simpleLower(pieces[i]) : item === pieces[i])) continue;
        if (ref) return {code: 'SOURCE_UNAVAILABLE'};
        ref = {workspaceId: profile.id, rootId: root.id, relativePath: pieces.slice(dirs.length).join('/')};
    }
    return ref ? resolveWorkspaceReference(profile, ref, purpose) : {code: 'SOURCE_UNAVAILABLE'};
}

// Host-resolved data location cache. The host remains authoritative for every
// actual read/write; this only lets local UI build paths for the same workspace.
export type WorkspaceDataRoots = {
    projectRoot: string;
    workspaceDataRoot: string;
    memberRoot: string;
    workspaceId: string;
    revision: number;
    location: WorkspaceDataLocation;
    detached: boolean;
};

type DataRootsPort = {
    WorkspaceDataRoots?: (workspace: string) => Promise<unknown>;
};

const dataRootsCache = new Map<string, {roots: WorkspaceDataRoots; at: number}>();
const DATA_ROOTS_TTL_MS = 30_000;
// Bumped whenever the configuration changes. A lookup that started before the
// bump must not publish its answer into the new cache: it may describe the
// location the user just moved away from.
let dataRootsGeneration = 0;

/** Storage location confirmed by the host. 'unresolved' is a third state and
 * is never the same as 'project'. */
export type WorkspaceDataRootState = 'project' | 'app' | 'unresolved';

/** How a workspace-relative path addresses the workspace data directory. */
export type WorkspaceDataPathKind = 'none' | 'root' | 'sub' | 'invalid';
export type WorkspaceDataPathInfo = {kind: WorkspaceDataPathKind; sub: string};

// The data directory is addressed by the relative form ".cadt/...". The real
// landing site is the confirmed data root: project mode keeps <project>/.cadt,
// external mode moves it to <appdata>/workspaces/<id>/.cadt. Mapping the
// relative form here is what keeps a project directory free of a stray .cadt
// when the workspace stores its data elsewhere.
export function classifyWorkspaceDataPath(rel: string): WorkspaceDataPathInfo {
    const key = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (key === '.cadt' || key === '.cadt/') return {kind: 'root', sub: ''};
    if (!key.startsWith('.cadt/')) return {kind: 'none', sub: ''};
    const sub = key.slice(6).replace(/\/+$/, '');
    if (!sub) return {kind: 'root', sub: ''};
    // 越界片段一律拒绝：.cadt/../x 不能逃出数据目录（否则数据根外的路径会被拼出来）。
    if (sub.split('/').some(part => !part || part === '.' || part === '..')) return {kind: 'invalid', sub: ''};
    return {kind: 'sub', sub};
}

/**
 * 工作区数据目录里由**专用通道**维护、普通写工具不得改写的区域：
 *   · permissions.json / .permissions.lock —— 权限规则（AIProjectRulesWrite 通道）；
 *   · cognition / cognition/… / cognition.lock —— 认知卷（认知工具通道）。
 * 返回拒绝原因；空串表示允许按普通数据路径处理。
 */
export function protectedWorkspaceDataPath(rel: string): string {
    const classified = classifyWorkspaceDataPath(rel);
    if (classified.kind === 'none' || classified.kind === 'invalid') return '';
    if (classified.kind === 'root') return '工作区数据目录根本身不能作为普通写入目标';
    const sub = classified.sub.toLowerCase();
    if (sub === 'maps' || sub.startsWith('maps/')) return '项目逻辑图请通过候选审阅保存';
    if (sub === 'permissions.json' || sub === '.permissions.lock') {
        return '权限规则文件由专用权限通道维护，普通写工具不得修改：' + rel;
    }
    if (sub === 'cognition' || sub.startsWith('cognition/') || sub === 'cognition.lock') {
        return '认知卷由专用认知工具维护，普通写工具不得修改：' + rel;
    }
    return '';
}

/** Absolute path of a ".cadt/..." path inside the confirmed data root.
 * An empty result means "not a data path" or "data root unknown". */
export function workspaceDataAbsolutePath(rel: string, dataRoot: string): string {
    const info = classifyWorkspaceDataPath(rel);
    if (info.kind === 'none') return '';
    const base = String(dataRoot || '').replace(/[\\/]+$/, '');
    if (!base) return '';
    return info.sub ? base + '/' + info.sub : base;
}

/** Reverse mapping: an absolute path inside the data root becomes ".cadt/<sub>".
 * Used for risk classification and permission-rule subjects so both storage
 * modes address the same rule text. */
export function workspaceDataRelativePath(abs: string, dataRoot: string): string {
    const base = String(dataRoot || '').replace(/[\\/]+$/, '').replace(/\\/g, '/');
    if (!base) return '';
    const key = String(abs || '').replace(/\\/g, '/');
    if (key.length < base.length) return '';
    if (key.slice(0, base.length).toLowerCase() !== base.toLowerCase()) return '';
    if (key.length === base.length) return '.cadt';
    if (key[base.length] !== '/') return '';
    return '.cadt/' + key.slice(base.length + 1);
}

/** Raised when the configuration changed while a lookup was in flight. */
export class WorkspaceDataRootsStaleError extends Error {
    constructor() {
        super('工作区数据目录在解析期间已变更，请重试');
        this.name = 'WorkspaceDataRootsStaleError';
    }
}

function isWorkspaceDataRoots(input: unknown): input is WorkspaceDataRoots {
    if (!input || typeof input !== 'object') return false;
    const roots = input as Partial<WorkspaceDataRoots>;
    return typeof roots.projectRoot === 'string' && typeof roots.workspaceDataRoot === 'string' &&
        typeof roots.memberRoot === 'string' && typeof roots.workspaceId === 'string' &&
        typeof roots.revision === 'number' && Number.isFinite(roots.revision) &&
        (roots.location === 'project' || roots.location === 'app') && typeof roots.detached === 'boolean';
}

function rootsKey(workspace: string): string {
    return legacyPathKey(workspace.replace(/\\/g, '/'));
}

/** Clear cached roots after profile edits/removals or workspace switches. */
export function invalidateWorkspaceDataRoots(): void {
    dataRootsCache.clear();
    dataRootsGeneration += 1;
}

/** Confirmed storage location of a workspace. 'unresolved' means the host
 * has not answered yet; a caller must not read that as 'project'. */
export function workspaceDataRootState(workspace: string): WorkspaceDataRootState {
    const clean = String(workspace || '').replace(/[\\/]+$/, '');
    if (!clean) return 'unresolved';
    const hit = dataRootsCache.get(rootsKey(clean));
    if (!hit) return 'unresolved';
    return hit.roots.location === 'app' ? 'app' : 'project';
}

/** Best-effort synchronous view for display/path hints before an async lookup.
 * An empty string means "not confirmed yet" — never the project directory. */
export function workspaceDataRootSync(workspace: string): string {
    const clean = String(workspace || '').replace(/[\\/]+$/, '');
    if (!clean) return '';
    const hit = dataRootsCache.get(rootsKey(clean));
    return hit ? hit.roots.workspaceDataRoot : '';
}

/** 工作区数据容器（追加 .cadt 即工作区数据根）。
 * 仅外置模式返回容器路径；项目内模式返回空串——项目内数据根就是项目下的 .cadt，
 * 不需要（也不应该）把应用数据目录暴露给执行侧。 */
export function workspaceDataContainer(workspace: string): string {
    const clean = String(workspace || '').replace(/[\\/]+$/, '');
    if (!clean) return '';
    const cached = dataRootsCache.get(rootsKey(clean));
    if (!cached || cached.roots.location !== 'app') return '';
    return cached.roots.workspaceDataRoot.replace(/[\\/]+$/, '').replace(/[\\/]\.cadt$/, '');
}

export function workspaceDataRootCached(workspace: string): WorkspaceDataRoots | undefined {
    return dataRootsCache.get(rootsKey(workspace))?.roots;
}

/** Resolve the workspace data root (the ".cadt" directory itself). Host errors
 * are propagated: an unreadable profile must not silently fall back to project. */
export async function workspaceDataRoot(backend: DataRootsPort, workspace: string, opts?: {fresh?: boolean}): Promise<string> {
    const clean = String(workspace || '').replace(/[\\/]+$/, '');
    if (!clean) return '';
    const key = rootsKey(clean);
    const generation = dataRootsGeneration;
    const cached = dataRootsCache.get(key);
    if (!opts?.fresh && cached && Date.now() - cached.at < DATA_ROOTS_TTL_MS) return cached.roots.workspaceDataRoot;
    if (typeof backend?.WorkspaceDataRoots !== 'function') {
        // A host without this binding cannot hold external workspace data at
        // all, so the project directory is the only possible location.
        // Cache it: callers that classify ".cadt/..." paths need a confirmed
        // root, and re-deriving it on every call would leave the cache cold.
        const fallback = clean + '/.cadt';
        dataRootsCache.set(key, {roots: {projectRoot: clean, workspaceDataRoot: fallback,
            memberRoot: clean, workspaceId: '', revision: 0, location: 'project', detached: false},
            at: Date.now()});
        return fallback;
    }
    const raw: unknown = await backend.WorkspaceDataRoots(clean);
    if (!isWorkspaceDataRoots(raw)) throw new Error('收到无法识别的工作区数据目录回执');
    if (generation !== dataRootsGeneration) {
        // The configuration changed while this lookup was in flight. The
        // answer describes the previous location; publishing it would send
        // writes to a directory the user just moved away from.
        throw new WorkspaceDataRootsStaleError();
    }
    dataRootsCache.set(key, {roots: raw, at: Date.now()});
    return raw.workspaceDataRoot;
}

/** Data root for a write. The host must confirm the location: an unreadable,
 * damaged or half-migrated configuration is reported instead of quietly
 * writing into the project directory. */
export async function workspaceDataRootForWrite(backend: DataRootsPort, workspace: string, attempts = 3): Promise<string> {
    let lastError: unknown = null;
    for (let i = 0; i < attempts; i += 1) {
        try {
            const root = await workspaceDataRoot(backend, workspace, {fresh: true});
            if (!root) throw new Error('无法确认工作区数据目录');
            return root;
        } catch (e) {
            lastError = e;
            if (!(e instanceof WorkspaceDataRootsStaleError)) throw e;
        }
    }
    throw lastError instanceof Error ? lastError : new Error('无法确认工作区数据目录');
}

/** Join a workspace-relative data sub path ("memory", "plan", ...) below the data root. */
export async function workspaceDataSubPath(backend: DataRootsPort, workspace: string, rel: string): Promise<string> {
    const root = await workspaceDataRoot(backend, workspace);
    if (!root) return '';
    return root.replace(/[\\/]+$/, '') + '/' + String(rel || '').replace(/^[\\/]+/, '');
}
