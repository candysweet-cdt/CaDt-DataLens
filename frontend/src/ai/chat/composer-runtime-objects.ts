// composer-runtime-objects.ts：本窗口终端、会话任务和 AI 自建浏览器的只读投影。
// 执行、跳转和接管能力不进入端口；可复用的短编号本身既不是归属证明，也不是实例代际。
import {bindObjectSource, type ObjectContext, type ObjectProvider, type ObjectResult, type ObjectTarget} from '../../core/ai-settings/composer-objects.ts';
import {formatFullTime} from '../../core/humanize.ts';
import {fsPathEquals, stripTrailingSlashes} from '../../core/path-key.ts';
import {bgJobInstanceOwner, validBgJobInstance} from '../agent/ai-bg-jobs.ts';
import {contextDigest} from '../core/ai-context-dedup.ts';
import {aiIsAbsolutePath} from '../core/ai-path.ts';
import {isArchived, isDiscussionSideChat} from '../session/ai-session-scope.ts';

type JobMessage = {
    role?: string; name?: string; ts?: number; bgLog?: string;
    bg?: {jobId?: string; instance?: string; state?: string; code?: number | null};
};
type Owner = {
    id?: string; workspace?: string; noWorkspace?: boolean; sideOf?: string; sideChatMode?: string;
    browserTabId?: string; browserTabAdopted?: boolean; messages?: readonly (JobMessage | null)[];
};
type Job = {
    rootSessionId?: string; session?: Owner & {parentSessionId?: string; rootSessionId?: string}; message?: JobMessage;
};
type BrowserState = {id?: unknown; pageEpoch?: unknown; url?: unknown; loading?: unknown; place?: unknown};
type Terminal = {target: ObjectTarget; exited: boolean; exitCode?: number};
export type RuntimeObjectDeps = {
    windowId: () => string;
    sessionById: (id: string) => Owner | null | undefined;
    terminals: () => readonly Terminal[];
    jobs: () => readonly Job[];
    ownsBrowser: (id: string, sessionId: string) => boolean;
    browserState: (id: string) => Promise<BrowserState | null | undefined>;
};
type View = {target: ObjectTarget; state: 'running' | 'done' | 'history' | 'ok'; text: string};
const valid = (s: unknown): s is string => typeof s === 'string' && !!s.trim() && s.length <= 512 &&
    s !== '.' && s !== '..' && !/[\x00-\x1f\x7f\u2028\u2029]/.test(s);
function absolute(path: unknown): path is string {
    return typeof path === 'string' && !!path.trim() && path.trim() === path && aiIsAbsolutePath(path) &&
        !/[\x00-\x1f\x7f]/.test(path) && !/(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(path);
}
function sameRoot(root: string | undefined, expected: string) {
    if (!absolute(root) || !absolute(expected)) return false;
    return /^(?:[a-z]:|[\\/]{2})/i.test(root) ? fsPathEquals(root, expected) : stripTrailingSlashes(root) === stripTrailingSlashes(expected);
}
function ownerOf(deps: RuntimeObjectDeps, ctx: ObjectContext) {
    if (!valid(ctx.sessionId) || !valid(ctx.windowId) || deps.windowId() !== ctx.windowId) return;
    const owner = deps.sessionById(ctx.sessionId);
    if (owner?.id !== ctx.sessionId || owner.noWorkspace || isArchived(owner) || isDiscussionSideChat(owner) ||
        !sameRoot(owner.workspace, ctx.root)) return;
    return owner;
}
function exitText(code: unknown) {
    return Number.isSafeInteger(code) ? ` · 退出码 ${code}` : '';
}

// 终端归属由创建时的窗口和工作区决定，AI 终端还要匹配创建会话。只读本窗口登记，
// 不能按后端全局 TermList 或 TermRead 的结果补回已经弹出、关闭或同号重建的页签。
function termViews(deps: RuntimeObjectDeps, ctx: ObjectContext): View[] {
    const views: View[] = [];
    for (const {target, exited, exitCode} of deps.terminals()) {
        if (target?.kind !== 'term' || !valid(target.id) || !valid(target.version) || !sameRoot(target.root, ctx.root) ||
            (target.sessionId !== undefined && target.sessionId !== ctx.sessionId) || typeof exited !== 'boolean') continue;
        const label = target.label || `终端 ${target.id}`;
        views.push({target, state: exited ? 'done' : 'running', text: label + (exited ? ' · 已退出' + exitText(exitCode) : ' · 运行中')});
    }
    return views;
}

function jobView(owner: Owner, msg: JobMessage | null | undefined, history: boolean): View | undefined {
    const {id: sessionId, workspace: root} = owner;
    const bg = msg?.bg;
    if (!valid(sessionId) || !absolute(root) || msg?.role !== 'tool' || msg.name !== 'background_command' ||
        !bg || !valid(bg.jobId) || !validBgJobInstance(bg.instance) ||
        !bg.instance.startsWith(bgJobInstanceOwner(root, sessionId, bg.jobId) + '.')) return;
    const status = bg.state === 'running' ? '运行中' : bg.state === 'exited' ? '已结束' : bg.state === 'stopped' ? '已停止' : '';
    if (!status) return;
    const at = msg.ts && Number.isSafeInteger(msg.ts) && msg.ts > 0 ? ` · ${formatFullTime(msg.ts)}` : '';
    const label = `${history ? '历史记录 · ' : ''}后台任务 ${bg.jobId}${at}`;
    const target: ObjectTarget = {kind: 'job', id: bg.jobId, sessionId, root, version: bg.instance, label};
    // 只说明有无输出；命令、参数、cwd、日志和模型读取游标都不投影。旧消息绝不推断当前进程存活。
    const summary = history && bg.state === 'running' ? '最后记录为运行中' : status;
    const text = `${label} · ${summary}` + (bg.state === 'running' ? '' : exitText(bg.code)) + (msg.bgLog ? ' · 有保存的输出' : '');
    return {target, state: history ? 'history' : bg.state === 'running' ? 'running' : 'done', text};
}
function liveJob(owner: Owner, entry: Job) {
    const session = entry.session;
    if (!session?.id || !owner.id || entry.rootSessionId !== owner.id || !sameRoot(session.workspace, owner.workspace || '')) return;
    // 侧聊即使继承消息也不是母会话的子代理。只有实际挂在此任务树的子代理作业可随根会话引用。
    const origin = session.parentSessionId ? session.rootSessionId || session.parentSessionId : session.id;
    if (origin !== owner.id) return;
    return jobView(owner, entry.message, false);
}
function jobViews(deps: RuntimeObjectDeps, owner: Owner, target?: ObjectTarget): View[] {
    const rows: View[] = [];
    const live = new Set<string>();
    // 补全只取当前会话最近 256 条作业和消息；解析特定实例时才允许回溯更早的记录。
    const jobs = deps.jobs();
    let remaining = 256;
    for (let i = jobs.length - 1; i >= 0; i--) {
        const entry = jobs[i];
        if (entry.rootSessionId !== owner.id || (target && entry.message?.bg?.jobId !== target.id)) continue;
        if (!target && remaining-- <= 0) break;
        const row = liveJob(owner, entry);
        if (!row) continue;
        rows.push(row);
        live.add(row.target.version!);
    }
    if (target && live.has(target.version!)) return rows;
    // 旧版本缺代际、换根、继承来的消息均不凭同号补配。
    const messages = owner.messages || [];
    const start = target ? 0 : Math.max(0, messages.length - 256);
    for (let i = messages.length - 1; i >= start; i--) {
        const msg = messages[i];
        if (!msg?.bg?.instance || live.has(msg.bg.instance) || (target && msg.bg.instance !== target.version)) continue;
        const row = jobView(owner, msg, true);
        if (row) rows.push(row);
    }
    return rows;
}
export function bindJobObjectSource(el: HTMLElement, owner: Owner | null | undefined, entry: Job) {
    const row = owner && liveJob(owner, entry);
    if (row) bindObjectSource(el, () => [row.target]);
}

function siteOf(url: unknown) {
    if (typeof url !== 'string') return '';
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.origin : '';
    } catch { return ''; }
}
function browserView(owner: Owner, st: BrowserState | null | undefined): View | undefined {
    const {id: sessionId, workspace: root, browserTabId: id} = owner;
    if (!valid(sessionId) || !absolute(root) || !valid(id) || owner.browserTabAdopted ||
        !st || st.id !== id || !valid(st.pageEpoch)) return;
    // pageEpoch 是 Go 签发的「原生实例随机串.页面代次」。导航、标签重建都必须使旧定位点失效。
    const site = siteOf(st.url);
    const label = site ? `AI 浏览器 · ${site}` : 'AI 浏览器';
    const target: ObjectTarget = {kind: 'browser', id, sessionId, root, version: st.pageEpoch, label};
    const place = st.place === 'attached' ? '前台' : st.place === 'stowed' ? '后台' : '隐藏';
    return {target, state: st.loading ? 'running' : 'ok', text: `${label} · ${place}` + (st.loading ? ' · 加载中' : '')};
}
export function bindBrowserObjectSource(el: HTMLElement, owner: Owner | null | undefined, st: BrowserState) {
    const row = owner && browserView(owner, st);
    if (row) bindObjectSource(el, () => [row.target]);
}
async function browserViews(deps: RuntimeObjectDeps, ctx: ObjectContext, owner: Owner, target?: ObjectTarget): Promise<View[]> {
    const id = owner.browserTabId;
    if (!valid(id) || (target && target.id !== id) || owner.browserTabAdopted || !deps.ownsBrowser(id, ctx.sessionId)) return [];
    // 只查现存标签状态，不读 DOM，不创建/激活标签，不用 URL 找回页面。异步返回后再验窗口、会话和绑定。
    const state = await deps.browserState(id);
    if (ownerOf(deps, ctx) !== owner || owner.browserTabId !== id || !deps.ownsBrowser(id, ctx.sessionId)) return [];
    const row = browserView(owner, state);
    return row ? [row] : [];
}

export function runtimeObjects(deps: RuntimeObjectDeps): ObjectProvider[] {
    function provider(kind: 'term' | 'job' | 'browser'): ObjectProvider {
        function views(ctx: ObjectContext, owner: Owner, target?: ObjectTarget) {
            if (kind === 'term') return termViews(deps, ctx);
            if (kind === 'job') return jobViews(deps, owner, target);
            return browserViews(deps, ctx, owner, target);
        }
        return {
            kind,
            async search(ctx, query) {
                const owner = ownerOf(deps, ctx);
                if (!owner || query.length > 512) return [];
                const q = query.trim().toLowerCase();
                try {
                    const rows = await views(ctx, owner);
                    return rows.map(row => row.target).filter(t => [t.id, t.label].some(v => v?.toLowerCase().includes(q))).slice(0, 12);
                } catch { return []; }
            },
            async resolve(ctx, target): Promise<ObjectResult> {
                const owner = ownerOf(deps, ctx);
                if (!owner || target.kind !== kind || !sameRoot(target.root, ctx.root) || !valid(target.id) || !valid(target.version) ||
                    ((kind !== 'term' || target.sessionId !== undefined) && target.sessionId !== ctx.sessionId)) return {state: 'denied'};
                try {
                    const rows = await views(ctx, owner, target);
                    const hits = rows.filter(({target: item}) => item.id === target.id && item.version === target.version);
                    if (hits.length !== 1) return {state: 'expired'};
                    const row = hits[0];
                    if (row.target.sessionId !== target.sessionId) return {state: 'denied'};
                    return {state: row.state, label: row.target.label, text: row.text, revision: contextDigest(row.text)};
                } catch { return {state: 'expired'}; }
            },
        };
    }
    return [provider('term'), provider('job'), provider('browser')];
}
