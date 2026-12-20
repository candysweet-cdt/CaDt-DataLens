// Turn review refs are application metadata; credentials and file bodies never enter chat.
export type ReviewPolicy = {capture: boolean; history: boolean; maxTurns: number; days: number};
export type ReviewRecord = {
    opId: string; relPath: string; kind: string; reason?: string; evidence?: string;
    before?: string; after?: string; beforeVersion?: string; afterVersion?: string;
    beforeExists: boolean; afterExists: boolean;
};
export type TurnReviewResult = {
    status: string; turn: string; pinned?: boolean; history?: boolean; generation?: number; sealedAt?: number; records?: ReviewRecord[];
};
export type CheckedSave = {ok?: boolean; conflict?: boolean; deleted?: boolean; mtime?: string; version?: string};
export type TurnReviewBridge = {
    AITurnReviewBegin?(session: string, turn: string, workspace: string): Promise<string>;
    AITurnReviewSave?(session: string, turn: string, token: string, opId: string, relPath: string, content: string,
        eol: string, hasBom: boolean, encoding: string, expectedVersion: string, expectAbsent: boolean): Promise<unknown>;
    AITurnReviewSeal?(session: string, turn: string, token: string, partial: boolean, history: boolean, maxTurns: number, days: number): Promise<unknown>;
    AITurnReviewRead?(session: string, turn: string, workspace: string): Promise<unknown>;
    AITurnReviewPolicy?(session: string, workspace: string, history: boolean, maxTurns: number, days: number): Promise<void>;
    AITurnReviewPin?(session: string, turn: string, workspace: string, pin: boolean): Promise<void>;
    AITurnReviewClear?(session: string, workspace: string): Promise<void>;
};
type ReviewRun = {sessionId: string; stopped?: boolean; assistant?: {status?: string}};
type ReviewWrite = {
    tool: string; relPath: string; content: string; eol?: string; hasBom?: boolean; enc?: string;
    expectedVersion?: string; newFile?: boolean; outOfWorkspace?: boolean; appDataSensitive?: boolean; appInitiated?: boolean;
};
type Run = {sessionId: string; turn: string; workspace: string; token?: Promise<string>; closed: boolean; partial: boolean; policy?: ReviewPolicy};
const supportedWrites = new Set(['write_file', 'edit_file']);
const unknownWrites = /^(?:mcp__|plugin__|terminal_|desktop_|run_command$|exec_command$|apply_patch$|propose_patch$|delete_path$|app_control$|spawn_agent$|shell$|worktree_manage$)/;
export const TURN_REVIEW_KIND = 'turn-review-summary';

export function isChangeSummaryKind(kind: string | null | undefined): boolean {
    return kind === 'changes-summary' || kind === TURN_REVIEW_KIND;
}

export function normalizeTurnReviewRef(value: unknown): string {
    return typeof value === 'string' && /^tr-[a-z0-9-]{16,80}$/.test(value) ? value : '';
}

export function normalizeTurnReviewPolicy(raw: unknown): ReviewPolicy {
    const rec = raw && typeof raw === 'object' ? raw as Partial<ReviewPolicy> : {};
    const history = rec.history === true;
    const quota = (v: unknown, lo: number, hi: number, fallback: number) =>
        typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.floor(v))) : fallback;
    // Native capture is opt-in until the long-run performance rollout gate passes.
    return {capture: rec.capture === true, history, maxTurns: quota(rec.maxTurns, 1, 500, 100), days: quota(rec.days, 1, 365, history ? 30 : 7)};
}

function recordOf(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function stringOf(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined;
}

export function parseTurnReviewResult(value: unknown): TurnReviewResult | null {
    const payload = recordOf(value);
    if (!payload || typeof payload.status !== 'string' || typeof payload.turn !== 'string') return null;
    const records: ReviewRecord[] = [];
    for (const node of Array.isArray(payload.records) ? payload.records : []) {
        const r = recordOf(node);
        if (!r || typeof r.relPath !== 'string' || !relativeWorkspacePath(r.relPath) ||
            typeof r.beforeExists !== 'boolean' || typeof r.afterExists !== 'boolean') continue;
        const evidence = stringOf(r.evidence);
        records.push({relPath:r.relPath, opId:stringOf(r.opId) || '', kind:stringOf(r.kind) || '',
            beforeExists:r.beforeExists, afterExists:r.afterExists, beforeVersion:stringOf(r.beforeVersion),
            afterVersion:stringOf(r.afterVersion), before:stringOf(r.before), after:stringOf(r.after),
            evidence, reason:stringOf(r.reason)});
    }
    return {status: payload.status, turn:payload.turn, pinned:payload.pinned === true, history:payload.history === true, records};
}

function relativeWorkspacePath(path: string): boolean {
    return !!path && !path.includes('\\') && !path.includes(':') &&
        path.split('/').every(piece => piece && piece !== '.' && piece !== '..');
}

export function createTurnReview(backend: TurnReviewBridge, settings: () => unknown, makeId: () => string = () => crypto.randomUUID()) {
    const active = new WeakMap<object, Run>();
    const bound = new WeakMap<object, {run: Run; opId: string}>();
    function bind(run: ReviewRun | undefined, toolMessage: object | undefined, sessionId: string, workspace: string, tool: string) {
        if (!run || !toolMessage || run.sessionId !== sessionId || !workspace ||
            !(supportedWrites.has(tool) || unknownWrites.test(tool))) return;
        let state = active.get(run);
        if (!state) {
            state = {sessionId, workspace, turn: 'tr-' + makeId(), closed: false, partial: false};
            active.set(run, state);
        }
        // Bind once, before any approval awaits. Never consult the selected session later on.
        if (state.closed || state.workspace !== workspace) {
            state.partial = true;
            return;
        }
        if (!supportedWrites.has(tool)) state.partial = true;
        if (!bound.has(toolMessage)) bound.set(toolMessage, {run: state, opId: makeId()});
    }

    async function save(toolMessage: object, info: ReviewWrite, canWrite: () => boolean): Promise<CheckedSave | undefined> {
        const holder = bound.get(toolMessage);
        if (!holder || !supportedWrites.has(info.tool)) return;
        const state = holder.run;
        if (state.closed || !canWrite()) throw new Error('原轮次已结束，未执行等待中的写入。');
        if (!normalizeTurnReviewPolicy(settings()).capture || !backend.AITurnReviewBegin || !backend.AITurnReviewSave || !backend.AITurnReviewSeal ||
            info.outOfWorkspace || info.appInitiated || info.appDataSensitive ||
            (!info.newFile && !info.expectedVersion) || !relativeWorkspacePath(info.relPath)) {
            state.partial = true;
            return;
        }
        if (!state.token) {
            state.policy = normalizeTurnReviewPolicy(settings());
            if (!state.policy.capture) { state.partial = true; return; }
            // Begin does not write the workspace. This is the only binding where rejection
            // can follow the pre-existing untracked write path after rechecking the run.
            state.token = backend.AITurnReviewBegin(state.sessionId, state.turn, state.workspace).catch(() => '');
        }
        const token = await state.token;
        if (state.closed || !canWrite()) throw new Error('原轮次已结束，未执行等待中的写入。');
        if (!token || !normalizeTurnReviewPolicy(settings()).capture) { state.partial = true; return; }
        // Never retry with the old Save* route on a thrown or ambiguous save response.
        const result = recordOf(await backend.AITurnReviewSave(state.sessionId, state.turn, token, holder.opId,
            info.relPath, info.content, info.eol || '', !!info.hasBom, info.enc || 'utf-8', info.expectedVersion || '', !!info.newFile));
        if (result?.attempted === false) {
            state.partial = true;
            if (state.closed || !canWrite()) throw new Error('原轮次已结束，未执行等待中的写入。');
            return;
        }
        const saved = recordOf(result?.saved);
        if (!saved || !(saved.ok === true || saved.conflict === true || saved.deleted === true)) {
            state.partial = true;
            throw new Error('写入状态无法确认，未自动重试。');
        }
        if (result?.reason) state.partial = true;
        return {ok:saved.ok === true, conflict:saved.conflict === true, deleted:saved.deleted === true,
            mtime:stringOf(saved.mtime), version:stringOf(saved.version)};
    }

    function seal(run: ReviewRun): string {
        const state = active.get(run);
        if (!state || state.closed) return '';
        state.closed = true;
        const command = backend.AITurnReviewSeal;
        if (!state.token || !command || !state.policy) return '';
        const policy = normalizeTurnReviewPolicy(settings());
        void state.token.then(async token => {
            if (!token) return;
            await command(state.sessionId, state.turn, token,
                state.partial || run.stopped === true || run.assistant?.status === 'error',
                policy.history, policy.maxTurns, policy.days);
        }).catch(() => {
            // The card resolves the durable status on click; never claim a failed seal as complete.
            state.partial = true;
        });
        return state.turn;
    }
    return {bind, save, seal};
}
