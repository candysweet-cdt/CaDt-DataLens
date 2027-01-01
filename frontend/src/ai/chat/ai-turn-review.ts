// 轮次审阅只提供可选的采集参数、接收回执并异步封存，不再发起工作区写入。
// 写权、操作标识和审阅凭证只存在运行时，不进入聊天记录。
import {createLogger} from '../../core/logger.ts';
import {normalizeTurnReviewPolicy} from '../../core/ai-settings/permissions.ts';
export {normalizeTurnReviewPolicy} from '../../core/ai-settings/permissions.ts';

export type ReviewPolicy = {capture: boolean; history: boolean; maxTurns: number; days: number};
export type ReviewRecord = {
    opId: string; relPath: string; kind: string; reason?: string; evidence?: string;
    before?: string; after?: string; beforeVersion?: string; afterVersion?: string;
    beforeExists: boolean; afterExists: boolean;
};
export type TurnReviewResult = {
    status: string; turn: string; pinned?: boolean; history?: boolean; generation?: number; sealedAt?: number; records?: ReviewRecord[];
};
export type TurnReviewBridge = {
    AITurnReviewSeal?(session: string, turn: string, token: string, partial: boolean, history: boolean, maxTurns: number, days: number): Promise<unknown>;
    AITurnReviewRead?(session: string, turn: string, workspace: string): Promise<unknown>;
    AISideReviewRead?(session: string, turn: string, workspace: string): Promise<unknown>;
    AITurnReviewPolicy?(session: string, workspace: string, history: boolean, maxTurns: number, days: number): Promise<void>;
    AITurnReviewPin?(session: string, turn: string, workspace: string, pin: boolean): Promise<void>;
    AITurnReviewClear?(session: string, workspace: string): Promise<void>;
};
type ReviewRun = {sessionId: string; leaseHeld?: boolean; writeStamp?: string; stopped?: boolean; assistant?: {status?: string}};
type ReviewWrite = {
    tool: string; relPath: string; expectedVersion?: string; newFile?: boolean;
    outOfWorkspace?: boolean; appDataSensitive?: boolean; appInitiated?: boolean;
};
type Run = {sessionId: string; stamp: string; turn: string; workspace: string; token: string; closed: boolean; partial: boolean; captured: boolean};
export type TurnWriteBinding = {
    session: string; stamp: string; opId: string; workspace: string; turn: string; rel: string;
    observe: (token: unknown, captured: boolean) => void;
};
const supportedWrites = new Set(['write_file', 'edit_file']);
const unknownWrites = /^(?:mcp__|plugin__|terminal_|desktop_|run_command$|exec_command$|apply_patch$|propose_patch$|delete_path$|app_control$|spawn_agent$|shell$|worktree_manage$)/;
const log = createLogger('ai.turn-review');
export const TURN_REVIEW_KIND = 'turn-review-summary';

export function isChangeSummaryKind(kind: string | null | undefined): boolean {
    return kind === 'changes-summary' || kind === TURN_REVIEW_KIND;
}

export function normalizeTurnReviewRef(value: unknown): string {
    return typeof value === 'string' && /^tr-[a-z0-9-]{16,80}$/.test(value) ? value : '';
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

// 只有正在封存的卡片等待结果，不阻塞下一轮。重放卡片始终由后端重新鉴权。
const sealing = new Map<string, Promise<string>>();
export function reviewSealState(turn: string) { return sealing.get(turn); }

export function createTurnReview(backend: TurnReviewBridge, settings: () => unknown, makeId: () => string = () => crypto.randomUUID()) {
    const active = new WeakMap<object, Run>();
    const bound = new WeakMap<object, {run: Run; opId: string}>();
    function bind(run: ReviewRun | undefined, toolMessage: object | undefined, sessionId: string, workspace: string, tool: string) {
        if (!run || !toolMessage || run.sessionId !== sessionId || !run.leaseHeld ||
            !(supportedWrites.has(tool) || unknownWrites.test(tool))) return;
        let state = active.get(run);
        if (!state) {
            state = {sessionId, stamp: run.writeStamp || '', workspace, turn: 'tr-' + makeId(), token: '', closed: false, partial: false, captured: false};
            active.set(run, state);
        }
        if (!supportedWrites.has(tool)) { state.partial = true; return; }
        if (!bound.has(toolMessage)) bound.set(toolMessage, {run: state, opId: makeId()});
    }

    function binding(toolMessage: object, info: ReviewWrite): TurnWriteBinding | undefined {
        const holder = bound.get(toolMessage);
        if (!holder || !supportedWrites.has(info.tool)) return;
        const {run: state, opId} = holder;
        if (state.closed) throw new Error('原轮次已结束，未执行等待中的写入。');
        let capture = false;
        try {
            capture = !!state.workspace && !!backend.AITurnReviewSeal && normalizeTurnReviewPolicy(settings()).capture &&
                !info.outOfWorkspace && !info.appInitiated && !info.appDataSensitive &&
                !!(info.newFile || info.expectedVersion) && relativeWorkspacePath(info.relPath);
        } catch { log.warn('审阅设置不可用，本次仅保存文件'); }
        if (!capture) state.partial = true;
        return {
            session: state.sessionId, stamp: state.stamp, opId, workspace: capture ? state.workspace : '',
            turn: capture ? state.turn : '', rel: capture ? info.relPath : '',
            observe(token, captured) {
                if (!capture || state.closed) return;
                if (typeof token === 'string' && token) state.token = token;
                if (captured && state.token) state.captured = true;
                else state.partial = true;
            },
        };
    }

    function seal(run: ReviewRun): string {
        const state = active.get(run);
        if (!state || state.closed) return '';
        state.closed = true;
        if (!state.token) return '';
        const task = Promise.resolve().then(async () => {
            const policy = normalizeTurnReviewPolicy(settings());
            const result = parseTurnReviewResult(await backend.AITurnReviewSeal?.(state.sessionId, state.turn, state.token,
                state.partial || run.stopped === true || run.assistant?.status === 'error', policy.history, policy.maxTurns, policy.days));
            return result?.turn === state.turn ? result.status : 'unavailable';
        }).catch(() => {
            log.warn('差异封存失败，文件写入结果不受影响');
            return 'unavailable';
        }).finally(() => sealing.delete(state.turn));
        sealing.set(state.turn, task);
        return state.captured ? state.turn : '';
    }
    return {bind, binding, seal};
}
