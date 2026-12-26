// tool-diagnostics-host.ts：工具诊断的宿主装配（store 实例 + 守卫只读快照 + 诊断页挂载）。
// 只做转发与组合，不持有判定逻辑；ai-panel 仅在执行前校验失败/执行结果两处追加记录。
import {createToolDiagnosticsStore} from './tool-diagnostics-store.ts';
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

    function recordResult(entry: {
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
        const failureCode = failed ? 'THROWN' : (toolResultFailure(entry.tool, entry.result) || '');
        return store.recordDone({
            sessionId: entry.sessionId,
            tool: entry.tool,
            args: entry.args,
            semanticArgs: entry.semanticArgs,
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
        recordRejected: store.recordRejected,
        recordResult,
        clear: store.clear,
        snapshot,
        subscribe: store.subscribe,
        bridgeMountToolDiagnostics,
    };
}
