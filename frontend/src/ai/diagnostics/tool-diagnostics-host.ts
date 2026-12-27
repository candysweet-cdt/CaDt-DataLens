// tool-diagnostics-host.ts：工具诊断的宿主装配（store 实例 + 守卫只读快照 + 诊断页挂载）。
// 只做转发与组合，不持有判定逻辑；ai-panel 仅在执行前校验失败/执行结果两处追加记录。
import {snapshotFailureCode} from '../tools/isolation-failure.ts';
import {createToolDiagnosticsStore, type ToolContractTrace} from './tool-diagnostics-store.ts';
import {mountToolDiagnosticsPane, type DiagnosticsPaneDeps} from './tool-diagnostics-pane.ts';
import {toolResultFailure} from '../chat/ai-tool-failure-guard.ts';

export type ToolDiagnosticsHostDeps = {
    guard?: {snapshot?: (sessionId?: unknown) => unknown};
    cap?: number;
    now?: () => number;
    flash?: (message: string, isError?: boolean) => void;
};

export function createToolDiagnosticsHost(deps: ToolDiagnosticsHostDeps = {}) {
    const store = createToolDiagnosticsStore({cap: deps.cap, now: deps.now});

    function guardSnapshot(): any {
        return deps.guard && typeof deps.guard.snapshot === 'function' ? deps.guard.snapshot() : null;
    }

    function snapshot() {
        return {records: store.snapshot(), guard: guardSnapshot()};
    }

    // 生产诊断仅保留字段类型。额外参数不回显键名，避免误把动态键中的用户数据记入诊断。
    function shape(args: unknown, contract?: ToolContractTrace) {
        if (!args || typeof args !== 'object') return {};
        const known = Array.isArray(contract?.fields) ? contract.fields : null;
        return Object.fromEntries(Object.entries(args).map(([key, value], index) => {
            const declared = /^[a-zA-Z_][\w.-]{0,79}$/.test(key) && (!known || known.includes(key));
            return [declared ? key : '#' + index, value == null ? 'null' : Array.isArray(value) ? 'array' : typeof value];
        }));
    }

    function recordRejected(entry: Parameters<typeof store.recordRejected>[0]) {
        return store.recordRejected({...entry, args: shape(entry.args, entry.contract), contract: entry.contract});
    }

    function recordResult(entry: {
        contract?: ToolContractTrace;
        blocked?: boolean;
        sessionId?: unknown;
        tool?: unknown;
        args?: unknown;
        semanticArgs?: unknown;
        result?: unknown;
        error?: unknown;
        durationMs?: number;
        warnings?: string[];
    }) {
        const failed = entry.error != null;
        const failureCode = entry.blocked ? 'BLOCKED' : failed
            ? snapshotFailureCode(entry.error) || 'THROWN' : (toolResultFailure(entry.tool, entry.result) || '');
        return store.recordDone({
            sessionId: entry.sessionId,
            tool: entry.tool,
            contract: entry.contract, blocked: entry.blocked,
            args: shape(entry.args, entry.contract),
            semanticArgs: shape(entry.semanticArgs ?? entry.args, entry.contract),
            ok: !failed && !failureCode,
            failureCode: failureCode || undefined,
            durationMs: entry.durationMs,
            warnings: entry.warnings,
        });
    }

    const paneDeps: DiagnosticsPaneDeps = {
        snapshot,
        subscribe: (listener) => store.subscribe(listener),
        clear: store.clear,
        flash: deps.flash,
    };

    function bridgeMountToolDiagnostics(root: any) {
        return mountToolDiagnosticsPane(root, paneDeps);
    }

    return {
        recordRejected,
        recordResult,
        clear: store.clear,
        snapshot,
        subscribe: store.subscribe,
        bridgeMountToolDiagnostics,
    };
}
