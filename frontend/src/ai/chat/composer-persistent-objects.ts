// composer-persistent-objects.ts：工作区补丁、分支和会话计划、子代理的只读引用。
// 定位点不是路径、命令或权限。只取宿主确认的根和对象表；不走可补写文件的普通打开入口。
import {bindObjectSource, type ObjectContext, type ObjectProvider, type ObjectResult, type ObjectTarget} from '../../core/ai-settings/composer-objects.ts';
import {sha256Hex} from '../../core/ai-settings/model-catalog-v2-digest.ts';
import {parseJson} from '../../core/json/json-safe.ts';
import {fsPathEquals, stripTrailingSlashes} from '../../core/path-key.ts';
import {shouldBlockPlanOpen} from '../../core/settings/plan-cleanup.ts';
import type {WorkspaceDataRoots} from '../../core/workspace/workspace-profile-path.ts';
import type {Backend} from '../../types/backend.d.ts';
import {aiIsAbsolutePath, aiJoinPath} from '../core/ai-path.ts';
import {PLAN_MAX_CHARS} from '../core/ai-plan-file.ts';

type Plan = {ts?: number; title?: string; markdown?: string};
type Owner = {id: string; workspace?: string; noWorkspace?: boolean; activePlan?: Plan | null};
type AgentRow = {
    subId?: string; parentSessionId?: string; rootSessionId?: string; name?: string; state?: string;
    startedAt?: number; rounds?: number; depth?: number; advisor?: unknown; main?: boolean;
    sideInherited?: boolean; historical?: boolean;
};
type ReadPorts = Pick<Backend, 'AISessionPlanClearedAt' | 'GitGraphRefs' | 'GitGraphCommits' |
    'PatchStoreDir' | 'WriteBoundaryCheck' | 'PatchReadText' | 'WorkspaceDataRoots'>;
export type PersistentObjectDeps = {
    backend: ReadPorts;
    sessionById: (id: string) => Owner | null | undefined;
    listAgentsForHud: (ownerId: string, recentOnly:boolean) => AgentRow[];
};

const SEARCH_LIMIT = 12;
const validId = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && s.length <= 512 &&
    s !== '.' && s !== '..' && !/[\x00-\x1f\x7f\u2028\u2029]/.test(s);
const absolute = (s: unknown): s is string => typeof s === 'string' && aiIsAbsolutePath(s) && s.trim() === s &&
    !/[\x00-\x1f\x7f]/.test(s) && !/(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(s);
function sameRoot(a: string | undefined, b: string) {
    if (!absolute(a) || !absolute(b)) return false;
    // POSIX 上大小写不同的目录不能互认。Windows 盘符和 UNC 沿用宿主的路径键。
    return /^([a-z]:|[\\/]{2})/i.test(a) ? fsPathEquals(a, b) : stripTrailingSlashes(a) === stripTrailingSlashes(b);
}
function title(text: unknown, fallback: string) {
    return typeof text === 'string' && text.trim() ? text.slice(0, 120).replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim() || fallback : fallback;
}
function matches(t: ObjectTarget, query: string) {
    return !query || [t.label, t.id].some(s => s?.toLowerCase().includes(query));
}
function ownerOf(deps: PersistentObjectDeps, ctx: ObjectContext) {
    const owner = deps.sessionById(ctx.sessionId);
    return owner && owner.id === ctx.sessionId && !owner.noWorkspace && sameRoot(owner.workspace, ctx.root) ? owner : null;
}

// 计划真源只有 activePlan；批准时保存的文件路径、申报命令和本地清理前的旧副本都不读。
function planTargets(owner: Owner, plan: Plan): ObjectTarget[] {
    if (!validId(owner.id) || !absolute(owner.workspace) || owner.noWorkspace || !Number.isSafeInteger(plan.ts) ||
        !plan.ts || plan.ts < 0 || typeof plan.markdown !== 'string' || !plan.markdown.trim() || plan.markdown.length > PLAN_MAX_CHARS) return [];
    const label = title(plan.title, '计划');
    const target: ObjectTarget = {kind: 'plan', id: owner.id, sessionId: owner.id, root: owner.workspace, label};
    const version = plan.ts + '-' + sha256Hex(JSON.stringify([label, plan.markdown]));
    return [target, {...target, version, label: label + '（固定版本）'}];
}

export function bindPlanObjectSource(el: HTMLElement, owner: Owner | null | undefined) {
    if (!owner?.activePlan || !owner.workspace) return;
    const {id, workspace, activePlan} = owner;
    bindObjectSource(el, () => owner.id === id && owner.workspace === workspace && owner.activePlan === activePlan
        ? planTargets(owner, activePlan) : []);
}

async function readPlan(deps: PersistentObjectDeps, ctx: ObjectContext) {
    const owner = ownerOf(deps, ctx);
    if (!owner) return {state: 'denied'} as const;
    if (!owner.activePlan) return {state: 'expired'} as const;
    const at = await deps.backend.AISessionPlanClearedAt(ctx.sessionId);
    // 普通预览链对墓碑读失败容错；引用链不能把「无法查证」当成未清理。
    const live = ownerOf(deps, ctx);
    if (!Number.isSafeInteger(at) || at < 0 || !live) return {state: 'denied'} as const;
    const plan = live.activePlan;
    if (!plan || shouldBlockPlanOpen(at, plan.ts || 0)) return {state: 'expired'} as const;
    const [current, fixed] = planTargets(live, plan);
    if (!fixed) return {state: 'expired'} as const;
    return {state: 'ok', current, fixed, text: plan.markdown} as const;
}

const agentStates = new Map([['running', '运行中'], ['done', '已完成'], ['stopped', '已停止'], ['error', '失败'], ['interrupted', '已中断']]);
function agentTarget(owner: Owner, row: AgentRow): ObjectTarget | undefined {
    if (!validId(owner.id) || owner.noWorkspace || !absolute(owner.workspace) || !validId(row.subId) || row.subId === owner.id ||
        row.advisor || row.main || row.sideInherited || (row.rootSessionId || row.parentSessionId) !== owner.id || !agentStates.has(row.state || '')) return;
    return {kind: 'agent', root: owner.workspace, sessionId: owner.id, id: row.subId, label: title(row.name, '子代理')};
}
export function bindAgentObjectSource(el: HTMLElement, owner: Owner | null | undefined, row: AgentRow) {
    const target = owner && agentTarget(owner, row);
    if (target) bindObjectSource(el, () => [target]);
}
function agents(deps: PersistentObjectDeps, ctx: ObjectContext, recentOnly=false) {
    const result = new Map<string, {target: ObjectTarget; row: AgentRow}>();
    const owner = ownerOf(deps, ctx);
    if (!owner || !ctx.windowId) return result;
    const duplicates = new Set<string>();
    for (const row of deps.listAgentsForHud(ctx.sessionId,recentOnly)) {
        const target = row && agentTarget(owner, row);
        if (!target) continue;
        if (result.has(target.id)) duplicates.add(target.id);
        result.set(target.id, {target, row});
    }
    for (const id of duplicates) result.delete(id);
    return result;
}
function readAgent(deps: PersistentObjectDeps, ctx: ObjectContext, t: ObjectTarget): ObjectResult {
    if (!ctx.windowId || !ownerOf(deps, ctx)) return {state: 'denied'};
    const item = agents(deps, ctx).get(t.id);
    if (!item) return {state: 'expired'};
    const {row, target} = item;
    // 不投影任务、总结、转录、会话标题、模型、工作树、工具参数或续跑快照。
    const parts = [target.label, agentStates.get(row.state!)];
    if (Number.isSafeInteger(row.depth) && row.depth! > 0) parts.push('第 ' + row.depth + ' 层');
    if (Number.isSafeInteger(row.rounds) && row.rounds! >= 0) parts.push(row.rounds + ' 轮');
    const text = parts.join(' · ');
    const revision = sha256Hex(JSON.stringify([row.startedAt, text]));
    if (t.version !== undefined && t.version !== revision) return {state: 'expired'};
    const state = row.historical ? 'history' : row.state === 'running' ? 'running' : 'done';
    return {state, label: target.label, text, revision};
}

// 本地/远程同名也不能互换。分支名只作表内精确匹配，绝不交给 Git 当修订表达式。
type Branch = {name: string; sha: string; current?: boolean};
type Refs = {available: boolean; root: string; local?: Branch[]; remote?: Branch[]};
type CommitPage = {available: boolean; root: string; commits?: {sha: string; subject?: string}[]};
const fullSHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
async function branches(backend: ReadPorts, root: string) {
    const refs = await backend.GitGraphRefs(root) as Refs | null;
    if (!refs?.available) return [];
    if (!sameRoot(refs.root, root)) return null;
    const rows: {target: ObjectTarget; sha: string}[] = [];
    for (const group of ['local', 'remote'] as const) {
        const prefix = group === 'local' ? 'refs/heads/' : 'refs/remotes/';
        const items = refs[group];
        if (!Array.isArray(items)) continue;
        for (const ref of items) {
            if (!validId(ref?.name) || !validId(prefix + ref.name) || typeof ref.sha !== 'string' ||
                !(fullSHA.test(ref.sha) || /^[a-f0-9]{7,39}$/.test(ref.sha))) continue;
            const target: ObjectTarget = {kind: 'git', id: prefix + ref.name, label: ref.name, root};
            if (group === 'local' && ref.current) rows.unshift({target, sha: ref.sha});
            else rows.push({target, sha: ref.sha});
        }
    }
    return rows;
}
async function readBranch(backend: ReadPorts, ctx: ObjectContext, t: ObjectTarget): Promise<ObjectResult> {
    const rows = await branches(backend, ctx.root);
    if (!rows) return {state: 'denied'};
    const entry = rows.find(row => row.target.id === t.id);
    if (!entry) return {state: 'expired'};
    const sha = t.version ?? entry.sha;
    const moved = sha !== entry.sha;
    const lines = [(t.id.startsWith('refs/heads/') ? '本地分支：' : '远程分支：') + entry.target.label,
        (t.version ? '固定提交：' : '当前提交：') + sha];
    // 固定定位点遇到分支前移：只查完整对象号，并复核仓库和提交。查不到绝不回退到分支新尖端。
    if (moved) {
        if (!fullSHA.test(sha)) return {state: 'expired'};
        const page = await backend.GitGraphCommits(ctx.root, sha, 1, 0) as CommitPage | null;
        if (!page?.available || page.commits?.[0]?.sha !== sha) return {state: 'expired'};
        if (!sameRoot(page.root, ctx.root)) return {state: 'denied'};
        const subject = title(page.commits[0].subject, '');
        if (subject) lines.push(subject);
    }
    return {state: moved ? 'history' : 'ok', label: entry.target.label, text: lines.join('\n'), revision: sha};
}

// PatchList 会修复中断记录并追加 WAL。这里仅读后端确认的补丁库 index.jsonl（同一 ID 的
// 后续行可能只有状态，如 reverted）。不使用定位点或索引提供的路径打开文件。
type PatchRow = {id: string; name: string; label: string; status: string};
const patchStates = new Map([['proposed', '未应用'], ['applying', '应用中'], ['applied', '已应用'],
    ['partial', '部分应用'], ['failed', '应用中断'], ['reverted', '已撤销']]);
function patchRows(raw: string, root: string, store: string) {
    const rows = new Map<string, PatchRow>();
    const rejected = new Set<string>();
    for (const line of raw.split('\n')) {
        const e = parseJson(line);
        if (!validId(e?.id)) continue;
        const old = rows.get(e.id);
        const name = e.fileName || old?.name;
        const path = e.patchPath || (old && aiJoinPath(store, old.name));
        // 只允许库中直接子文件。排除 ADS、设备名、路径分隔符和不同记录指向不同文件的歧义。
        if (e.v !== 1 || !sameRoot(e.root, root) || !patchStates.has(e.status) || typeof name !== 'string' ||
            !/^[^\\/:*?"<>|\x00-\x1f\x7f]{1,240}\.patch$/.test(name) || /^(?:\.| |(?:con|prn|aux|nul|com\d|lpt\d) *\.)/i.test(name) ||
            (old && name !== old.name) || !sameRoot(path, aiJoinPath(store, name)) || /[\\/]$/.test(path)) {
            rejected.add(e.id);
            continue;
        }
        rows.set(e.id, {id: e.id, name, label: old?.label || title(e.summary, '补丁'), status: e.status});
    }
    for (const id of rejected) rows.delete(id);
    return rows;
}
async function checkedRead(backend: ReadPorts, store: string, name: string) {
    // WriteBoundaryCheck 仅做逐节 Lstat / junction 和归一化边界检查，不写文件、不授予权限。
    const path = aiJoinPath(store, name);
    const checked = await backend.WriteBoundaryCheck(JSON.stringify([store]), path);
    if (!sameRoot(checked, path)) throw new Error('补丁路径校验失败');
    const text = await backend.PatchReadText(checked);
    if (typeof text !== 'string' || text.length > 2 * 1024 * 1024) throw new Error('补丁数据异常');
    return text;
}
async function patchIndex(backend: ReadPorts, root: string) {
    const store = await backend.PatchStoreDir(root);
    if (!absolute(store)) return null;
    // 两个只读接口交叉核验；外置模式只接受宿主为此项目确认的工作区数据根。
    const data = await backend.WorkspaceDataRoots(root) as WorkspaceDataRoots | null;
    if (!data || !sameRoot(data.projectRoot, root) || !absolute(data.workspaceDataRoot) ||
        !sameRoot(store, aiJoinPath(data.workspaceDataRoot, 'patches'))) return null;
    if (data.location === 'project') {
        if (!sameRoot(data.workspaceDataRoot, aiJoinPath(root, '.cadt'))) return null;
    } else if (data.location !== 'app' || !data.workspaceId) return null;
    const raw = await checkedRead(backend, store, 'index.jsonl');
    return {store, rows: patchRows(raw, root, store)};
}
async function readPatch(backend: ReadPorts, ctx: ObjectContext, t: ObjectTarget): Promise<ObjectResult> {
    const index = await patchIndex(backend, ctx.root);
    if (!index) return {state: 'denied'};
    const row = index.rows.get(t.id);
    if (!row) return {state: 'expired'};
    const body = await checkedRead(backend, index.store, row.name);
    if (!body.trim()) return {state: 'expired'};
    // 删除先摘索引再回收文件；等待正文期间已删除或切换了存储根，不能再展示旧副本。
    const latest = await patchIndex(backend, ctx.root);
    const now = latest?.rows.get(t.id);
    if (!latest || !now || latest.store !== index.store || now.name !== row.name) return {state: 'expired'};
    const revision = sha256Hex(JSON.stringify([now.label, now.status, body]));
    if (t.version !== undefined && t.version !== revision) return {state: 'expired'};
    const slice = body.length > 65536 ? body.slice(0, 65536) + '\n…（仅显示前 65536 字符）' : body;
    return {state: now.status === 'applying' ? 'running' : 'ok', label: now.label, revision,
        text: now.label + ' · ' + patchStates.get(now.status) + '\n\n' + slice};
}

export function persistentObjects(deps: PersistentObjectDeps): ObjectProvider[] {
    // 即使由其它宿主直接调用，也不依赖外层 URI 校验作为唯一的归属守卫。
    function provider(kind: ObjectProvider['kind'], search: ObjectProvider['search'], resolve: ObjectProvider['resolve']): ObjectProvider {
        const scoped = kind === 'plan' || kind === 'agent';
        return {
            kind,
            async search(ctx, query) {
                if (!absolute(ctx.root) || !validId(ctx.sessionId) || query.length > 512) return [];
                try { return await search(ctx, query.trim().toLowerCase()); }
                catch { return []; }
            },
            async resolve(ctx, t) {
                if (t.kind !== kind || !validId(t.id) || !validId(ctx.sessionId) || !sameRoot(t.root, ctx.root) ||
                    ((scoped || t.sessionId !== undefined) && t.sessionId !== ctx.sessionId) ||
                    (t.version !== undefined && !validId(t.version))) return {state: 'denied'};
                try { return await resolve(ctx, t); }
                catch { return {state: 'expired'}; }
            },
        };
    }
    return [
        provider('patch', async (ctx, query) => {
            const index = await patchIndex(deps.backend, ctx.root);
            const out: ObjectTarget[] = [];
            for (const row of Array.from(index?.rows.values() || []).reverse()) {
                const t: ObjectTarget = {kind: 'patch', id: row.id, root: ctx.root, label: row.label};
                if (matches(t, query)) out.push(t);
                if (out.length >= SEARCH_LIMIT) break;
            }
            return out;
        }, (ctx, t) => readPatch(deps.backend, ctx, t)),
        provider('plan', async (ctx, query) => {
            const plan = await readPlan(deps, ctx);
            return plan.state === 'ok' && matches(plan.current, query) ? [plan.current, plan.fixed] : [];
        }, async (ctx, t) => {
            if (t.id !== ctx.sessionId) return {state: 'denied'};
            const plan = await readPlan(deps, ctx);
            if (plan.state !== 'ok') return plan;
            if (t.version !== undefined && t.version !== plan.fixed.version) return {state: 'expired'};
            return {state: 'ok', text: plan.text, label: plan.current.label, revision: plan.fixed.version};
        }),
        provider('git', async (ctx, query) => {
            const out: ObjectTarget[] = [];
            for (const {target, sha} of await branches(deps.backend, ctx.root) || []) {
                if (!matches(target, query) && !sha.startsWith(query)) continue;
                out.push(target, {...target, version: sha, label: target.label + '（固定 ' + sha.slice(0, 8) + '）'});
                if (out.length >= SEARCH_LIMIT) break;
            }
            return out;
        }, (ctx, t) => readBranch(deps.backend, ctx, t)),
        provider('agent', async (ctx, query) => {
            const out: ObjectTarget[] = [];
            for (const {target} of agents(deps, ctx,true).values()) {
                if (matches(target, query)) out.push(target);
                if (out.length >= SEARCH_LIMIT) break;
            }
            return out;
        }, async (ctx, t) => readAgent(deps, ctx, t)),
    ];
}
