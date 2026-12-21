// ai/git/git-repo-candidates.ts：快捷 Git 的仓库候选模型与选择规则（纯函数，无 DOM、无后端）。
//
// 职责：把「主目录 + 附加目录」的只读探测结果收敛成候选行——按真实工作树顶层去重、
// 判定可选择性、解析推送目标（远端名 + 目标分支）、给出默认勾选。
// 边界：不联网、不写盘、不执行任何 Git 写操作；远端只以**远端名**出现，绝不携带地址凭据。

import {IS_WINDOWS} from '../../core/platform/platform.ts';

export type GitShortcutAction = 'commit' | 'push' | 'commit-push' | 'pull';

export type GitRepoRootRef = {
    id: string;
    alias: string;
    path: string;
    major: boolean;
};

export type GitRepoProbe = {
    available: boolean;
    root?: string;
    branch?: string;
    head?: string;
    upstream?: string;
    ahead?: number | null;
    detached?: boolean;
    reason?: string;
    remotes?: string[];
};

export type GitRepoTargetState = 'ready' | 'needs-target' | 'not-available' | 'detached' | 'no-commit';

export type GitRepoTarget = {
    state: GitRepoTargetState;
    branch: string;
    remote: string;
    remoteBranch: string;
    /** 待推提交数；null = 不可核实（不得当作 0）。 */
    pending: number | null;
    reason: string;
};

export type GitRepoCandidate = {
    id: string;
    name: string;
    aliases: string[];
    root: string;
    major: boolean;
    /** 是否可选（非仓库 / 不可用目录 / 目标不明时不可选）。 */
    available: boolean;
    target: GitRepoTarget;
    note: string;
};

/** 路径比较键：分隔符统一为 /（会话根是 /、后端档案是 \ 的真实差异），Windows 下折叠大小写，去尾部斜杠。 */
export function gitRepoPathKey(path: string): string {
    let text = String(path || '').trim();
    if (!text) return '';
    text = text.replaceAll('\\', '/').replace(/\/+$/, '');
    return IS_WINDOWS ? text.toLowerCase() : text;
}

/** 稳定候选 ID：同一工作树路径恒得同一 ID（按路径匹配，不按显示名匹配）。 */
export function gitRepoCandidateId(root: string): string {
    const key = gitRepoPathKey(root);
    let hash = 0x811c9dc5;
    for (let i = 0; i < key.length; i++) {
        hash ^= key.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return 'repo-' + hash.toString(16).padStart(8, '0');
}

/** 推送类动作需要明确目标；仅提交不要求远端。 */
export function gitActionNeedsTarget(action: GitShortcutAction): boolean {
    return action === 'push' || action === 'commit-push' || action === 'pull';
}

/** 凭据脱敏：远端地址里的用户名 / 密码 / token 一律替换掉。 */
export function redactGitCredentials(text: string): string {
    return String(text || '')
        .replace(/(\b(?:https?|ssh|git):\/\/)([^\s/@]+)@/gi, '$1***@')
        .replace(/(^|[\s?&'"(])(access_token|token|password|passwd|pwd)=([^&\s'")]+)/gi, '$1$2=***');
}

/** 由只读探测结果解析推送目标（只认远端名 + 目标分支，不碰远端地址）。 */
export function gitRepoTargetOf(probe: GitRepoProbe, action: GitShortcutAction): GitRepoTarget {
    const branch = String(probe.branch || '').trim();
    const pending = typeof probe.ahead === 'number' && Number.isFinite(probe.ahead) ? probe.ahead : null;
    if (!probe.available) {
        return {state: 'not-available', branch, remote: '', remoteBranch: '', pending: null,
            reason: String(probe.reason || '').trim() || '未使用 Git'};
    }
    if (probe.detached || branch === 'HEAD') {
        return {state: 'detached', branch, remote: '', remoteBranch: '', pending: null,
            reason: '分离 HEAD，需先明确推送目标'};
    }
    if (!branch) {
        return {state: 'no-commit', branch, remote: '', remoteBranch: '', pending: null,
            reason: '尚无提交，需先创建提交'};
    }
    const upstream = String(probe.upstream || '').trim();
    if (upstream) {
        const slash = upstream.indexOf('/');
        const remote = slash > 0 ? upstream.slice(0, slash) : '';
        const remoteBranch = slash > 0 ? upstream.slice(slash + 1) : upstream;
        return {state: 'ready', branch, remote, remoteBranch, pending, reason: ''};
    }
    if (!gitActionNeedsTarget(action)) {
        return {state: 'ready', branch, remote: '', remoteBranch: '', pending, reason: '仅提交，无需推送目标'};
    }
    const remotes = (probe.remotes || []).map((item) => String(item || '').trim()).filter(Boolean);
    const reason = remotes.length > 1 ? '存在多个候选远端，需先明确推送目标' : '无上游，需先明确推送目标';
    return {state: 'needs-target', branch, remote: '', remoteBranch: '', pending: null, reason};
}

export type GitRepoProbeFn = (root: GitRepoRootRef) => GitRepoProbe | null | undefined;

/**
 * 候选构建：按真实工作树顶层去重，同一工作树的多个登记目录合并为一行。
 * 非仓库 / 不可用目录各占一行（不可选），用于在选择界面里说明「未使用 Git」。
 */
export function buildGitRepoCandidates(roots: GitRepoRootRef[], probeOf: GitRepoProbeFn, action: GitShortcutAction): GitRepoCandidate[] {
    const groups = new Map<string, {refs: GitRepoRootRef[]; probe: GitRepoProbe}>();
    const order: string[] = [];
    for (const ref of roots || []) {
        if (!ref) continue;
        const probe = probeOf(ref) || {available: false, reason: '目录不可用，未核验'};
        const key = probe.available && probe.root
            ? gitRepoPathKey(probe.root)
            : 'raw:' + gitRepoPathKey(ref.path) + '#' + String(ref.id || ref.alias);
        const existing = groups.get(key);
        if (existing) {
            existing.refs.push(ref);
            continue;
        }
        groups.set(key, {refs: [ref], probe});
        order.push(key);
    }
    const out: GitRepoCandidate[] = [];
    for (const key of order) {
        const group = groups.get(key);
        if (!group) continue;
        const probe = group.probe;
        const majorRef = group.refs.find((ref) => ref.major);
        const aliases = group.refs.map((ref) => String(ref.alias || '').trim()).filter(Boolean);
        const root = probe.available && probe.root
            ? probe.root
            : String((majorRef || group.refs[0]).path || '');
        const name = String((majorRef ? majorRef.alias : aliases[0]) || '').trim() || '仓库';
        const target = gitRepoTargetOf(probe, action);
        // 当前动作不可执行的候选一律禁选：非仓库 / 不可用目录；推送类动作下分离 HEAD 与
        // 尚无提交同样不可执行（要先明确远端与分支）。仅提交时它们仍可选。
        const blocked = target.state === 'not-available' ||
            (gitActionNeedsTarget(action) && (target.state === 'detached' || target.state === 'no-commit'));
        const available = probe.available && !blocked;
        const notes: string[] = [];
        if (majorRef) notes.push('主要');
        if (group.refs.length > 1) notes.push('同一工作树的 ' + group.refs.length + ' 个登记目录');
        if (!probe.available) notes.push(target.reason);
        out.push({
            id: gitRepoCandidateId(root || name),
            name,
            aliases,
            root,
            major: !!majorRef,
            available,
            target,
            note: notes.join(' · '),
        });
    }
    return out;
}

/** 默认勾选：只勾主仓库（主仓库不可用时保持空选，必须显式选择）。 */
export function defaultGitRepoSelection(candidates: GitRepoCandidate[]): string[] {
    const major = (candidates || []).find((item) => item.major && item.available);
    return major ? [major.id] : [];
}
