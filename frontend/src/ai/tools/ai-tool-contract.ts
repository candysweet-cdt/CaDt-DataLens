// ai-tool-contract.ts：执行前的参数契约（纯函数，不碰审批链、DOM 或守卫状态）。
// 原始参数保留给会话记录与审批；semanticArgs 只供指纹等内部判定使用，不替换写入内容。
import {
    inspectReadWindow,
    type NormalizedReadWindow,
} from './ai-file-tools.ts';
import {missingRequiredParams} from './ai-tool-args.ts';
import {READ_REFERENCE_DEFAULTS, READ_REFERENCE_MAX, READ_REFERENCE_PATTERN} from './ai-reference-policy.ts';

// 首期沿用原来的三项写入/派单白名单；read_file 另校验 path，其余工具保持原容忍度。
export const REQUIRED_PARAM_CHECK_TOOLS = Object.freeze(new Set([
    'write_file', 'edit_file', 'spawn_agent',
]));

const READ_WINDOW_KEYS = Object.freeze(new Set([
    'offset', 'limit', 'startLine', 'endLine',
]));

export type ToolArgumentIssueCode =
    | 'INVALID_ISOLATION'
    | 'INVALID_OPTION'
    | 'READ_RANGE_REVERSED'
    | 'READ_WINDOW_CONFLICT'
    | 'READ_LIMIT_INVALID'
    | 'MISSING_REQUIRED'
    | 'BROWSER_TARGET_CONFLICT'
    | 'BROWSER_TARGET_MISSING';

// 集中登记「执行前参数校验类」错误码：守卫按 code 判可自纠正，诊断页按同一份清单标色。
export const ARGUMENT_ERROR_CODES = Object.freeze<ToolArgumentIssueCode[]>([
    'INVALID_ISOLATION', 'INVALID_OPTION',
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

// 仅校验会改变隔离或写入语义的选项。不要把空字符串、0、false 全局当成缺省。
const guardedFlags: Record<string, string[]> = {
    delete_path: ['permanent'], edit_file: ['replaceAll'], propose_patch: ['apply', 'dry_run'],
    worktree_manage: ['carry'], schedule_toggle: ['enabled'], search_text: ['includeIgnored'],
};

function optionIssue(tool: string, input: Record<string, unknown>): ToolArgumentIssue | null {
    const flags = Object.hasOwn(guardedFlags, tool) ? guardedFlags[tool] : [];
    for (const field of flags) {
        if (input[field] != null && typeof input[field] !== 'boolean') {
            return {code: 'INVALID_OPTION', category: 'invalid_arguments', retryable: true,
                fields: [field], rule: 'boolean_required',
                message: field + ' 必须是布尔值 true 或 false，不接受字符串或数字。未指定时请省略，工具未执行。'};
        }
    }
    const spawn = tool === 'spawn_agent';
    if (!spawn && !(tool === 'worktree_manage' && String(input.action).trim() === 'create')) return null;
    const invalid = (fields: string[], message: string): ToolArgumentIssue => ({
        code: 'INVALID_ISOLATION', category: 'invalid_arguments', retryable: true,
        fields, rule: 'isolation_options', message: message + ' 未创建任何任务或隔离区。',
    });
    const provider = input.provider ?? 'auto';
    if (provider !== 'auto' && provider !== 'snapshot') {
        return invalid(['provider'], 'provider 只支持 auto（自动选择）或 snapshot（目录快照）。');
    }
    if (!spawn) {
        return provider === 'snapshot' && input.carry === true
            ? invalid(['provider', 'carry'], 'carry=true 仅适用于 Git 工作树，不能和强制目录快照组合。') : null;
    }
    const isolation = input.isolation ?? 'none';
    if (isolation !== 'none' && isolation !== 'worktree') {
        return invalid(['isolation'], 'isolation 只支持 none 或 worktree。需要隔离时必须使用 worktree。');
    }
    if (provider === 'snapshot' && isolation !== 'worktree') {
        return invalid(['isolation', 'provider'], 'snapshot 必须配合 isolation=worktree。无需隔离时使用 none 和 auto。');
    }
    return null;
}

// 引用不是路径或会话号；不修补、不强制转换，不将任何模型自填的身份/许可字段交给对象访问层。
function inspectReferenceCall(input: Record<string, unknown>): PreparedToolCall {
    const invalid = (field: string, message: string): PreparedToolCall => ({ok: false, issue: {
        code: 'INVALID_OPTION', category: 'invalid_arguments', retryable: true,
        fields: field ? [field] : [], rule: 'reference_' + (field || 'fields'), message,
    }});
    if (Object.keys(input).some(key => !['ref', 'view', 'offset', 'limit'].includes(key))) {
        return invalid('', 'read_reference 只接受 ref、view、offset、limit。');
    }
    const {ref, view = READ_REFERENCE_DEFAULTS.view, offset = READ_REFERENCE_DEFAULTS.offset, limit = READ_REFERENCE_DEFAULTS.limit} = input;
    if (typeof ref !== 'string' || !READ_REFERENCE_PATTERN.test(ref)) {
        return invalid('ref', '仅使用本次请求中 object 的 ref（R 后跟 16 位小写十六进制字符），不可猜测。');
    }
    if (view !== 'summary' && view !== 'content') return invalid('view', 'view 仅支持 summary 或 content。');
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > READ_REFERENCE_MAX.offset) {
        return invalid('offset', 'offset 必须是 0–65535 的整数，按字符计。');
    }
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > READ_REFERENCE_MAX.limit) {
        return invalid('limit', 'limit 必须是 1–4096 的整数，按字符计。');
    }
    return {ok: true, semanticArgs: {ref, view, offset, limit}, warnings: []};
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
    if (tool === 'read_reference') return inspectReferenceCall(input);
    const checkedRequired = REQUIRED_PARAM_CHECK_TOOLS.has(tool) || tool === 'read_file';
    if (checkedRequired) {
        const fallback = tool === 'read_file' ? {parameters: {required: ['path']}} : null;
        const missing = missingRequiredParams(def || fallback, input);
        if (missing.length) return {ok: false, issue: missingRequiredIssue(tool, missing)};
        if (tool === 'read_file' && (typeof input.path !== 'string' || !input.path.trim())) {
            return {ok: false, issue: missingRequiredIssue(tool, ['path'])};
        }
    }
    const issue = optionIssue(tool, input);
    if (issue) return {ok: false, issue};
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
        'stage=validation code=' + issue.code + ' rule=' + issue.rule + ' fields=' + fields,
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
