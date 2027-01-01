// tool-diagnostics-store.ts：工具调用诊断记录（纯内存环形缓冲 + 脱敏摘要）。
// 只记摘要（工具名 / 校验码 / 规则 / 字段 / 次数 / 耗时），不落盘，不记文件正文与凭据；
// 诊断页只读这份数据，工具执行链路只追加不读，列表刷新失败不影响工具调用。

export type DiagnosticPhase = 'rejected' | 'done';

export interface DiagnosticIssueSummary {
    code: string;
    rule: string;
    fields: string[];
    removeFields?: string[];
    keepFields?: string[];
    suggestedArguments?: Record<string, unknown>;
    retryable?: boolean;
}

export type ToolContractTrace = {
    protocol: string; model?: string; fields: string[]; required?: string[] | null; strict?: boolean;
};

// 只取最终请求的键和协议，不保存 schema 描述、工具参数值或未知键原文。
function contractSummary(contract: ToolContractTrace | undefined, args: unknown) {
    if (!contract || !Array.isArray(contract.fields)) return undefined;
    const safeKeys = (keys: string[]) => keys.filter(k => /^[a-zA-Z_][\w.-]{0,79}$/.test(k)).slice(0, 128).sort();
    const fields = safeKeys(contract.fields);
    const required = safeKeys(Array.isArray(contract.required) ? contract.required : []);
    const keys = args && typeof args === 'object' ? Object.keys(args) : [];
    const received = fields.filter(key => keys.includes(key));
    return {
        protocol: contract.protocol, model: contract.model || '',
        strict: typeof contract.strict === 'boolean' ? String(contract.strict) : '未指定',
        fields, required, received, extraCount: keys.length - received.length,
        missing: required.filter(k => !received.includes(k)),
        full: fields.some(k => !required.includes(k)) && received.length === fields.length,
    };
}

export interface ToolDiagnosticRecord {
    contract?: ReturnType<typeof contractSummary>;
    seq: number;
    ts: number;
    sessionId: string;
    tool: string;
    phase: DiagnosticPhase;
    ok?: boolean;
    failureCode?: string;
    durationMs?: number;
    warnings?: string[];
    issue?: DiagnosticIssueSummary;
    count?: number;
    blocked?: boolean;
    argsSummary?: unknown;
    semanticArgsSummary?: unknown;
}

export interface DiagnosticFilter {
    model?: string;
    tool?: string;
    sessionId?: string;
    onlyFailed?: boolean;
}

const SENSITIVE_KEY_RE = /(?:token|password|passwd|secret|api[_-]?key|apikey|authorization|cookie|credential|oldstring|newstring|^ref$|^content$|^contents$|^patch$|^text$|^prompt$|^body$|^data$)/i;
const SECRET_PATTERN_RE = /\b(token|password|passwd|secret|api[_-]?key|authorization)\b(\s*[:=]\s*)(?:(Bearer|Basic)\s+)?(\S+)/gi;
const MAX_STRING = 200;
const MAX_ITEMS = 10;
const MAX_DEPTH = 3;

function truncateString(value: string): string {
    if (value.length <= MAX_STRING) return value;
    return value.slice(0, MAX_STRING) + '…（' + value.length + ' 字符）';
}

function redactSecretPatterns(value: string): string {
    return value.replace(SECRET_PATTERN_RE, (_match, name: string, sep: string, scheme?: string) =>
        name + sep + (scheme ? scheme + ' ' : '') + '***');
}

function redactStringValue(value: string): string {
    const out = redactSecretPatterns(value);
    // 绝对路径（盘符 / UNC / 根斜杠）只留 basename，避免带出用户目录或工作区外路径。
    if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(out) || out.startsWith('/')) {
        const parts = out.split(/[\\/]+/).filter(Boolean);
        if (parts.length) return '…/' + parts[parts.length - 1];
    }
    return truncateString(out);
}

function summarizeValue(key: string, value: unknown, depth: number): unknown {
    if (key && SENSITIVE_KEY_RE.test(key)) {
        const size = typeof value === 'string' ? value.length : 0;
        return '<redacted' + (size ? ' len=' + size : '') + '>';
    }
    if (value == null) return value;
    if (typeof value === 'string') return redactStringValue(value);
    if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
    if (typeof value === 'boolean') return value;
    if (Array.isArray(value)) {
        if (depth >= MAX_DEPTH) return '<array len=' + value.length + '>';
        const shown: unknown[] = value.slice(0, MAX_ITEMS).map((item) => summarizeValue('', item, depth + 1));
        if (value.length > MAX_ITEMS) shown.push('…共 ' + value.length + ' 项');
        return shown;
    }
    if (typeof value === 'object') {
        if (depth >= MAX_DEPTH) return '<object>';
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(value as Record<string, unknown>).sort()) {
            out[k] = summarizeValue(k, (value as Record<string, unknown>)[k], depth + 1);
        }
        return out;
    }
    return String(value);
}

/** 脱敏参数摘要：敏感键名整体替换、长串截断、绝对路径只留 basename。 */
export function redactDiagnosticArgs(args: unknown): unknown {
    if (args == null) return args;
    if (typeof args !== 'object' || Array.isArray(args)) return summarizeValue('', args, 0);
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(args as Record<string, unknown>).sort()) {
        out[key] = summarizeValue(key, (args as Record<string, unknown>)[key], 1);
    }
    return out;
}

export function createToolDiagnosticsStore(options?: {cap?: number; now?: () => number}) {
    const requestedCap = Math.round(Number(options && options.cap));
    const cap = Number.isFinite(requestedCap) && requestedCap >= 1 ? Math.min(requestedCap, 2000) : 300;
    const now = options && typeof options.now === 'function' ? options.now : () => Date.now();
    let seq = 0;
    const records: ToolDiagnosticRecord[] = [];
    const listeners = new Set<(records: ToolDiagnosticRecord[]) => void>();

    function snapshot(): ToolDiagnosticRecord[] {
        return records.slice().reverse().map((record) => ({...record}));
    }

    function notify(): void {
        if (!listeners.size) return;
        const view = snapshot();
        for (const listener of [...listeners]) {
            try {
                listener(view);
            } catch (e) {
                // 视图刷新失败不能影响工具执行链路；诊断页下次打开会重新取快照。
            }
        }
    }

    function append(entry: Omit<ToolDiagnosticRecord, 'seq' | 'ts'>): ToolDiagnosticRecord {
        seq += 1;
        const record: ToolDiagnosticRecord = {seq, ts: now(), ...entry};
        records.push(record);
        if (records.length > cap) records.splice(0, records.length - cap);
        notify();
        return record;
    }

    function recordRejected(entry: {
        sessionId?: unknown;
        tool?: unknown;
        args?: unknown;
        contract?: ToolContractTrace;
        issue: {
            code: string;
            rule: string;
            fields: string[];
            retryable?: boolean;
            removeFields?: string[];
            keepFields?: string[];
            suggestedArguments?: Record<string, unknown>;
        };
        count?: number;
        blocked?: boolean;
    }): ToolDiagnosticRecord {
        const issue = entry.issue;
        const summary: DiagnosticIssueSummary = {
            code: String(issue.code),
            rule: String(issue.rule),
            fields: [...new Set(issue.fields || [])].sort(),
            ...(issue.removeFields ? {removeFields: [...issue.removeFields]} : {}),
            ...(issue.keepFields ? {keepFields: [...issue.keepFields]} : {}),
            ...(issue.suggestedArguments
                ? {suggestedArguments: redactDiagnosticArgs(issue.suggestedArguments) as Record<string, unknown>}
                : {}),
            ...(issue.retryable != null ? {retryable: !!issue.retryable} : {}),
        };
        const count = Number(entry.count);
        return append({
            sessionId: String(entry.sessionId == null ? '' : entry.sessionId),
            tool: String(entry.tool == null ? '' : entry.tool),
            contract: contractSummary(entry.contract, entry.args),
            phase: 'rejected',
            ok: false,
            issue: summary,
            count: Number.isFinite(count) ? count : 0,
            blocked: !!entry.blocked,
            argsSummary: redactDiagnosticArgs(entry.args == null ? {} : entry.args),
        });
    }

    function recordDone(entry: {
        sessionId?: unknown;
        tool?: unknown;
        args?: unknown;
        contract?: ToolContractTrace;
        semanticArgs?: unknown;
        ok?: boolean;
        failureCode?: string;
        blocked?: boolean;
        durationMs?: number;
        warnings?: string[];
    }): ToolDiagnosticRecord {
        const record: Omit<ToolDiagnosticRecord, 'seq' | 'ts'> = {
            sessionId: String(entry.sessionId == null ? '' : entry.sessionId),
            tool: String(entry.tool == null ? '' : entry.tool),
            contract: contractSummary(entry.contract, entry.args),
            phase: 'done',
            ok: entry.ok !== false,
            argsSummary: redactDiagnosticArgs(entry.args == null ? {} : entry.args),
            semanticArgsSummary: redactDiagnosticArgs(
                entry.semanticArgs == null ? (entry.args == null ? {} : entry.args) : entry.semanticArgs),
        };
        if (entry.blocked) record.blocked = true;
        if (entry.failureCode) record.failureCode = String(entry.failureCode).slice(0, 120);
        if (entry.durationMs != null && Number.isFinite(Number(entry.durationMs))) {
            record.durationMs = Math.max(0, Math.round(Number(entry.durationMs)));
        }
        if (Array.isArray(entry.warnings) && entry.warnings.length) {
            record.warnings = entry.warnings.slice(0, 4).map((w) => truncateString(String(w)));
        }
        return append(record);
    }

    function subscribe(listener: (records: ToolDiagnosticRecord[]) => void): () => void {
        if (typeof listener !== 'function') return () => {};
        listeners.add(listener);
        return () => { listeners.delete(listener); };
    }

    function clear(): void {
        records.length = 0;
        notify();
    }

    return {cap, recordRejected, recordDone, snapshot, subscribe, clear};
}

/** 筛选诊断记录（新→旧顺序不变）：tool / sessionId 精确匹配，onlyFailed 仅留被拒与失败。 */
export function filterDiagnosticRecords(records: ToolDiagnosticRecord[], filter?: DiagnosticFilter): ToolDiagnosticRecord[] {
    const f = filter || {};
    const tool = String(f.tool == null ? '' : f.tool);
    const sessionId = String(f.sessionId == null ? '' : f.sessionId);
    return (records || []).filter((record) => {
        if (!record) return false;
        if (f.onlyFailed && !(record.phase === 'rejected' || record.ok === false)) return false;
        if (f.model && record.contract?.model !== f.model) return false;
        if (tool && record.tool !== tool) return false;
        if (sessionId && record.sessionId !== sessionId) return false;
        return true;
    });
}

/** 从记录里取去重后的工具名 / 会话 id（筛选下拉选项用，按出现顺序）。 */
export function diagnosticFacets(records: ToolDiagnosticRecord[]): {tools: string[]; sessions: string[]} {
    const tools: string[] = [];
    const sessions: string[] = [];
    for (const record of records || []) {
        if (!record) continue;
        if (record.tool && !tools.includes(record.tool)) tools.push(record.tool);
        if (record.sessionId && !sessions.includes(record.sessionId)) sessions.push(record.sessionId);
    }
    return {tools, sessions};
}
