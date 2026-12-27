// tool-diagnostics-pane.ts：应用页面「工具诊断」——最近工具调用的参数归一、校验错误码、
// 重试/熔断计数与守卫快照。只读内存记录（tool-diagnostics-store），不落盘、不采集外网请求。
import {
    createBadge,
    createButton,
    createCheckbox,
    createSelect,
    renderEmptyState,
} from '../../core/ui/public.ts';
import {copyTextToClipboard} from '../../core/clipboard.ts';
import {formatFullTime} from '../../core/humanize.ts';
import {
    diagnosticFacets,
    filterDiagnosticRecords,
    type DiagnosticFilter,
    type ToolDiagnosticRecord,
} from './tool-diagnostics-store.ts';

export interface DiagnosticsPaneDeps {
    snapshot: () => {records: ToolDiagnosticRecord[]; guard: any};
    subscribe: (listener: (records: ToolDiagnosticRecord[]) => void) => () => void;
    clear?: () => void;
    flash?: (message: string, isError?: boolean) => void;
}

export interface DiagnosticDetailLine {
    label: string;
    value: string;
}

export interface DiagnosticRecordView {
    seq: number;
    tone: 'warn' | 'success' | 'danger';
    badge: string;
    title: string;
    subtitle: string;
    details: DiagnosticDetailLine[];
}

function pretty(value: unknown): string {
    if (value === undefined) return '-';
    try {
        return JSON.stringify(value, null, 2);
    } catch (e) {
        return String(value);
    }
}

function shortSession(sessionId: string): string {
    const id = String(sessionId || '');
    return id.length > 14 ? '…' + id.slice(-12) : id;
}

/** 把一条诊断记录整理成与 DOM 无关的视图模型（列表行 + 展开详情）。 */
export function buildDiagnosticRecordView(record: ToolDiagnosticRecord): DiagnosticRecordView {
    const rejected = record.phase === 'rejected';
    const tone: DiagnosticRecordView['tone'] = rejected ? 'warn' : (record.ok === false ? 'danger' : 'success');
    const badge = rejected ? '参数被拒' : record.blocked ? '已拦截' : (record.ok === false ? '失败' : '成功');
    const code = rejected ? (record.issue && record.issue.code ? record.issue.code : '') : (record.failureCode || '');
    const title = String(record.tool || '') + (code ? ' · ' + code : '');
    const subtitle = formatFullTime(record.ts) + (record.sessionId ? ' · ' + shortSession(record.sessionId) : '');
    const details: DiagnosticDetailLine[] = [];
    if (rejected && record.issue) {
        details.push({
            label: '规则',
            value: record.issue.code + ' / ' + record.issue.rule + ' / 字段 ' + (record.issue.fields.join(', ') || '-'),
        });
        if (record.issue.removeFields && record.issue.removeFields.length) {
            details.push({label: '删除字段', value: record.issue.removeFields.join(', ')});
        }
        if (record.issue.keepFields && record.issue.keepFields.length) {
            details.push({label: '保留字段', value: record.issue.keepFields.join(', ')});
        }
        if (record.issue.suggestedArguments) {
            details.push({label: '建议参数', value: JSON.stringify(record.issue.suggestedArguments)});
        }
        details.push({
            label: '同类计数',
            value: String(record.count || 0) + ' 次' + (record.blocked ? '（已达阈值，已拦截）' : ''),
        });
    } else {
        if (record.durationMs != null) details.push({label: '耗时', value: record.durationMs + ' ms'});
        if (record.failureCode) details.push({label: '失败码', value: record.failureCode});
        if (record.warnings && record.warnings.length) details.push({label: '提示', value: record.warnings.join('；')});
    }
    details.push({label: '原始参数', value: pretty(record.argsSummary)});
    if (!rejected && record.semanticArgsSummary !== undefined) {
        details.push({label: '归一后参数', value: pretty(record.semanticArgsSummary)});
    }
    if (record.contract) {
        const c = record.contract;
        details.push({label: '实际请求', value: [c.protocol, c.model, 'strict=' + c.strict].filter(Boolean).join(' · ')},
            {label: '声明字段', value: c.fields.join(', ') || '无'},
            {label: '必填字段', value: c.required.join(', ') || '无'},
            {label: '返回字段', value: (c.received.join(', ') || '无') + (c.full ? '（可选字段全填）' : '')});
        if (c.missing.length) details.push({label: '缺失必填', value: c.missing.join(', ')});
        if (c.extraCount) details.push({label: '未声明字段', value: c.extraCount + ' 个'});
    }
    return {seq: record.seq, tone, badge, title, subtitle, details};
}

/** 守卫快照整理成文本行（只读、已脱敏；不展示原始路径/命令）。 */
export function buildGuardLines(guard: any): string[] {
    if (!guard || typeof guard !== 'object') return [];
    const lines: string[] = [];
    for (const item of Array.isArray(guard.argumentErrors) ? guard.argumentErrors : []) {
        lines.push('参数计数 · ' + item.tool + ' · ' + item.code + ' · ' + item.rule
            + ' · 字段 ' + ((item.fields || []).join(', ') || '-')
            + ' · ' + item.count + ' 次' + (item.blocked ? ' · 已拦 ' + item.blocked + ' 次' : ''));
    }
    for (const item of Array.isArray(guard.failureStates) ? guard.failureStates : []) {
        lines.push('失败熔断 · ' + item.tool + ' · ' + item.sig + ' · ' + item.count + ' 次'
            + (item.blocked ? ' · 已拦 ' + item.blocked + ' 次' : ''));
    }
    for (const item of Array.isArray(guard.envStates) ? guard.envStates : []) {
        lines.push('环境错误 · ' + item.tool + ' · ' + item.code + ' · ' + item.count + ' 次'
            + (item.blocked ? ' · 已拦 ' + item.blocked + ' 次' : ''));
    }
    return lines;
}

// 只以确实存在可选字段的请求为分母。旧宿主缺少出站信息时不猜测声明。
export function toolDiagnosticTotals(rows: ToolDiagnosticRecord[]): string {
    const comparable = rows.filter(({contract: c}) => c && c.fields.some(k => !c.required.includes(k)));
    const filled = comparable.filter(r => r.contract?.full).length;
    const blocked = rows.filter(r => r.blocked).length;
    const failed = rows.filter(r => r.ok === false && !r.blocked).length;
    return '当前筛选 ' + rows.length + ' 次 · 失败 ' + failed + ' · 拦截 ' + blocked
        + (comparable.length ? ' · 可选字段全填 ' + filled + '/' + comparable.length : '');
}

export function mountToolDiagnosticsPane(root: any, deps: DiagnosticsPaneDeps): () => void {
    const filter: DiagnosticFilter = {tool: '', sessionId: '', onlyFailed: false};
    const expanded = new Set<number>();
    let disposed = false;

    root.innerHTML = '';

    const clearBtn = createButton({
        label: '清空记录',
        size: 'sm',
        onClick: () => {
            if (typeof deps.clear === 'function') deps.clear();
            expanded.clear();
            paint();
        },
    });
    const header = document.createElement('div');
    header.className = 'td-head';
    const headTitle = document.createElement('div');
    headTitle.className = 'ap-head-title';
    headTitle.textContent = '工具诊断';
    header.append(headTitle, clearBtn);

    const toolbar = document.createElement('div');
    toolbar.className = 'td-toolbar';
    const onlyFailedCtl = createCheckbox({
        label: '仅失败',
        onChange: (event: any) => {
            filter.onlyFailed = !!(event && event.target && event.target.checked);
            paint();
        },
    });
    const toolSelect = createSelect({
        options: [{value: '', label: '全部工具'}],
        title: '按工具筛选',
        onChange: () => {
            filter.tool = String(toolSelect.control.value || '');
            paint();
        },
    });
    const sessionSelect = createSelect({
        options: [{value: '', label: '全部会话'}],
        title: '按会话筛选',
        onChange: () => {
            filter.sessionId = String(sessionSelect.control.value || '');
            paint();
        },
    });
    const modelSelect = createSelect({
        options: [{value: '', label: '全部模型'}],
        title: '按请求模型筛选',
        onChange: () => {
            filter.model = String(modelSelect.control.value || '');
            paint();
        },
    });
    const totals = document.createElement('div');
    totals.className = 'td-guard-row';
    toolbar.append(onlyFailedCtl.element, modelSelect.element, toolSelect.element, sessionSelect.element, totals);

    const guardBox = document.createElement('div');
    guardBox.className = 'td-guard';
    const listBox = document.createElement('div');
    listBox.className = 'td-list';

    root.append(header, toolbar, guardBox, listBox);

    function paintGuard(guard: any): void {
        guardBox.textContent = '';
        const lines = buildGuardLines(guard);
        if (!lines.length) return;
        const title = document.createElement('div');
        title.className = 'td-guard-title';
        title.textContent = '熔断状态';
        guardBox.appendChild(title);
        for (const line of lines) {
            const row = document.createElement('div');
            row.className = 'td-guard-row';
            row.textContent = line;
            guardBox.appendChild(row);
        }
    }

    function paintRow(record: ToolDiagnosticRecord): HTMLElement {
        const view = buildDiagnosticRecordView(record);
        const row = document.createElement('div');
        row.className = 'td-row';
        const head = document.createElement('div');
        head.className = 'td-row-head';
        const badge = createBadge({text: view.badge, tone: view.tone});
        const title = document.createElement('span');
        title.className = 'td-row-title';
        title.textContent = view.title;
        const subtitle = document.createElement('span');
        subtitle.className = 'td-row-sub';
        subtitle.textContent = view.subtitle;
        const isOpen = expanded.has(record.seq);
        const toggle = createButton({
            label: isOpen ? '收起' : '详情',
            size: 'sm',
            appearance: 'plain',
            className: 'td-toggle',
            onClick: () => {
                if (expanded.has(record.seq)) expanded.delete(record.seq);
                else expanded.add(record.seq);
                paint();
            },
        });
        const copy = createButton({
            label: '复制', size: 'sm', appearance: 'plain', className: 'td-copy',
            tip: '复制这条记录（已脱敏的 JSON）',
            onClick: () => {
                void copyTextToClipboard(JSON.stringify(record, null, 2)).then((ok) => {
                    if (typeof deps.flash === 'function') deps.flash(ok ? '已复制' : '复制失败', !ok);
                });
            },
        });
        head.append(badge, title, subtitle, toggle, copy);
        row.appendChild(head);
        if (isOpen) {
            const body = document.createElement('div');
            body.className = 'td-detail';
            for (const line of view.details) {
                const item = document.createElement('div');
                item.className = 'td-detail-line';
                const label = document.createElement('span');
                label.className = 'td-detail-label';
                label.textContent = line.label;
                const value = document.createElement('pre');
                value.className = 'td-detail-value';
                value.textContent = line.value;
                item.append(label, value);
                body.appendChild(item);
            }
            row.appendChild(body);
        }
        return row;
    }

    function paint(): void {
        if (disposed) return;
        const data = deps.snapshot() || ({} as any);
        const records: ToolDiagnosticRecord[] = Array.isArray(data.records) ? data.records : [];
        const facets = diagnosticFacets(records);
        const models = [...new Set(records.map(r => r.contract?.model || '').filter(Boolean))];
        if (filter.model && !models.includes(filter.model)) filter.model = '';
        modelSelect.setOptions([{value: '', label: '全部模型'}, ...models.map(m => ({value: m, label: m}))], filter.model || '');
        toolSelect.setOptions(
            [{value: '', label: '全部工具'}, ...facets.tools.map((tool) => ({value: tool, label: tool}))],
            filter.tool || '',
        );
        sessionSelect.setOptions(
            [{value: '', label: '全部会话'}, ...facets.sessions.map((id) => ({value: id, label: shortSession(id)}))],
            filter.sessionId || '',
        );
        paintGuard(data.guard);
        listBox.textContent = '';
        const shown = filterDiagnosticRecords(records, filter);
        totals.textContent = toolDiagnosticTotals(shown);
        if (!shown.length) {
            listBox.appendChild(renderEmptyState({
                icon: 'diagnose',
                title: records.length ? '没有符合筛选条件的记录' : '暂无工具调用记录',
            }));
            return;
        }
        for (const record of shown) listBox.appendChild(paintRow(record));
    }

    const unsubscribe = typeof deps.subscribe === 'function'
        ? deps.subscribe(() => paint())
        : () => {};
    paint();

    return () => {
        if (disposed) return;
        disposed = true;
        try {
            unsubscribe();
        } catch (e) {
            // 卸载退订失败不影响关闭标签页
        }
        root.innerHTML = '';
    };
}
