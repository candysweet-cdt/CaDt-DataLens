// ai-tool-contract.ts：执行前的参数契约（纯函数，不碰审批链、DOM 或守卫状态）。
// 原始参数保留给会话记录与审批；semanticArgs 只供指纹等内部判定使用，不替换写入内容。
import {
    inspectReadWindow,
    type NormalizedReadWindow,
} from './ai-file-tools.ts';
import {missingRequiredParams} from './ai-tool-args.ts';

// 首期沿用原来的三项写入/派单白名单；read_file 另校验 path，其余工具保持原容忍度。
export const REQUIRED_PARAM_CHECK_TOOLS = Object.freeze(new Set([
    'write_file', 'edit_file', 'spawn_agent',
]));

const READ_WINDOW_KEYS = Object.freeze(new Set([
    'offset', 'limit', 'startLine', 'endLine',
]));

export type ToolArgumentIssueCode =
    | 'READ_RANGE_REVERSED'
    | 'READ_WINDOW_CONFLICT'
    | 'READ_LIMIT_INVALID'
    | 'MISSING_REQUIRED'
    | 'BROWSER_TARGET_CONFLICT'
    | 'BROWSER_TARGET_MISSING';

// 集中登记「执行前参数校验类」错误码：守卫按 code 判可自纠正，诊断页按同一份清单标色。
export const ARGUMENT_ERROR_CODES = Object.freeze<ToolArgumentIssueCode[]>([
    'READ_RANGE_REVERSED',
    'READ_WINDOW_CONFLICT',
    'READ_LIMIT_INVALID',
    'MISSING_REQUIRED',
    'BROWSER_TARGET_CONFLICT',
    'BROWSER_TARGET_MISSING',
]);

export interface ToolArgumentIssue {
    code: ToolArgumentIssueCode;
    category: 'invalid_arguments';
    /** 改对参数即可通过（区别于环境/权限类不可重试错误）。 */
    retryable: boolean;
    fields: string[];
    rule: string;
    message: string;
    /** 安全字段建议（不含路径原文与写入正文），模型可直接照抄。 */
    suggestedArguments?: Record<string, unknown>;
    removeFields?: string[];
    keepFields?: string[];
    examples?: Array<Record<string, unknown>>;
}

export type PreparedToolCall =
    | {
        ok: true;
        semanticArgs: Record<string, unknown>;
        readWindow?: NormalizedReadWindow;
        warnings: string[];
    }
    | {ok: false; issue: ToolArgumentIssue};

function inputObject(args: unknown): Record<string, unknown> {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
    return {...(args as Record<string, unknown>)};
}

function missingRequiredIssue(tool: string, missing: string[]): ToolArgumentIssue {
    const safeMissing = missing.map(String);
    const message = tool === 'read_file'
        ? '缺少必填参数：path（文件路径，必须是字符串）。工具未执行。'
        : '缺少必填参数：' + safeMissing.join('、')
            + '（参数名区分大小写，按 camelCase 传，例如 newString）。工具未执行。';
    return {
        code: 'MISSING_REQUIRED',
        category: 'invalid_arguments',
        retryable: true,
        fields: [...safeMissing].sort(),
        rule: 'required_missing',
        message,
    };
}

// browser_click 的目标二选一（与 browser-bundle 的执行体判定同口径：先 trim，空串不算给）。
function browserClickIssue(input: Record<string, unknown>): ToolArgumentIssue | null {
    const selector = String(input.selector == null ? '' : input.selector).trim();
    const text = String(input.text == null ? '' : input.text).trim();
    if (selector && text) {
        return {
            code: 'BROWSER_TARGET_CONFLICT',
            category: 'invalid_arguments',
            retryable: true,
            fields: ['selector', 'text'],
            rule: 'browser_target_conflict',
            keepFields: ['selector'],
            removeFields: ['text'],
            message: 'selector 与 text 只能给一个：保留 selector 或 text 之一，删除另一个字段（browser_click）。',
            examples: [{selector: '#submit'}, {text: '提交'}],
        };
    }
    if (!selector && !text) {
        return {
            code: 'BROWSER_TARGET_MISSING',
            category: 'invalid_arguments',
            retryable: true,
            fields: ['selector', 'text'],
            rule: 'browser_target_missing',
            message: 'selector 与 text 至少给一个：按 CSS 选择器点传 selector，按可见文本点传 text（browser_click）。',
            examples: [{selector: '#submit'}, {text: '提交'}],
        };
    }
    return null;
}

function readSemanticArgs(input: Record<string, unknown>, window: NormalizedReadWindow): Record<string, unknown> {
    const semantic: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) {
        if (!READ_WINDOW_KEYS.has(key)) semantic[key] = value;
    }
    if (window.mode === 'lines') {
        semantic.startLine = window.startLine;
        semantic.endLine = window.endLine;
    } else {
        semantic.offset = window.offset;
        semantic.limit = window.limit;
    }
    return semantic;
}

/**
 * 检查一次工具调用。只读窗口与缺参校验在这里统一产出结构化原因；
 * 未登记的工具原样通过，不猜语义、不改参数。
 */
export function prepareToolCall(name: unknown, args: unknown, def?: unknown): PreparedToolCall {
    const tool = String(name == null ? '' : name);
    const input = inputObject(args);
    const checkedRequired = REQUIRED_PARAM_CHECK_TOOLS.has(tool) || tool === 'read_file';
    if (checkedRequired) {
        const fallback = tool === 'read_file' ? {parameters: {required: ['path']}} : null;
        const missing = missingRequiredParams(def || fallback, input);
        if (missing.length) return {ok: false, issue: missingRequiredIssue(tool, missing)};
        if (tool === 'read_file' && (typeof input.path !== 'string' || !input.path.trim())) {
            return {ok: false, issue: missingRequiredIssue(tool, ['path'])};
        }
    }
    if (tool === 'read_file') {
        const checked = inspectReadWindow(input);
        if (!checked.ok) {
            return {
                ok: false,
                issue: {
                    code: checked.issue.code,
                    category: 'invalid_arguments',
                    retryable: true,
                    fields: [...checked.issue.fields].sort(),
                    rule: checked.issue.rule,
                    message: checked.issue.message,
                    ...(checked.issue.examples ? {examples: checked.issue.examples} : {}),
                    ...(checked.issue.suggestedArguments ? {suggestedArguments: checked.issue.suggestedArguments} : {}),
                    ...(checked.issue.removeFields ? {removeFields: checked.issue.removeFields} : {}),
                    ...(checked.issue.keepFields ? {keepFields: checked.issue.keepFields} : {}),
                },
            };
        }
        return {
            ok: true,
            semanticArgs: readSemanticArgs(input, checked.window),
            readWindow: checked.window,
            warnings: checked.window.warning ? [checked.window.warning] : [],
        };
    }
    if (tool === 'browser_click') {
        const clickIssue = browserClickIssue(input);
        if (clickIssue) return {ok: false, issue: clickIssue};
    }
    return {ok: true, semanticArgs: input, warnings: []};
}

/** 给模型看的错误正文：只含字段名、规则与占位示例，不含被传入的路径或写入正文。 */
export function formatToolArgumentMessage(issue: ToolArgumentIssue, previousFailures = 0): string {
    const fields = [...new Set(issue.fields)].sort().join(',');
    const lines = [
        issue.message,
        'code=' + issue.code + ' rule=' + issue.rule + ' fields=' + fields,
    ];
    const hints: string[] = [];
    if (issue.removeFields && issue.removeFields.length) {
        hints.push('删除字段：' + [...new Set(issue.removeFields)].sort().join(', '));
    }
    if (issue.suggestedArguments && Object.keys(issue.suggestedArguments).length) {
        hints.push('建议参数（不含路径）：' + JSON.stringify(issue.suggestedArguments));
    }
    if (issue.keepFields && issue.keepFields.length) {
        hints.push('保留字段：' + [...new Set(issue.keepFields)].sort().join(', '));
    }
    if (hints.length) lines.push(hints.join('；'));
    if (previousFailures > 1) {
        lines.push('这是连续第 ' + previousFailures + ' 次同类参数错误：请按上面的规则修正，'
            + '不要只改数值或重复同一字段组合。');
    }
    return lines.join('\n');
}

/** 稳定的错误类型标签，用于熔断状态与提示；不包含用户输入的具体值。 */
export function toolArgumentSignature(issue: ToolArgumentIssue): string {
    const fields = [...new Set(issue.fields)].sort().join(',');
    return 'code ' + String(issue.code).toLowerCase() + ' fields=' + fields;
}
