// L3 隐私源头门禁：高敏凭据文件读前拦截（工具根本不执行，返回普通字符串供配对/落盘/卡片展示）。
// 包装 executeTool 句柄一处即可同时覆盖主循环与子代理（ctx.executeTool）。

import {matchPermissionRule} from './ai-permissions.ts';
import {toolErrorText} from '../chat/ai-tool-failure-guard.ts';
import {resolveEffectivePrivacy, readPrivacyOwner} from '../../core/ai-settings/privacy-policy.ts';

export const SENSITIVE_FILE_GLOBS: readonly string[] = [
    '.env', '.env.*', '*.pem', '*.key', '*.p12', '*.pfx',
    'id_rsa', 'id_ed25519', 'id_ecdsa', '*.keystore',
];

const ENV_TEMPLATE_SUFFIXES = ['.env.example', '.env.sample', '.env.template'];

const CREDENTIAL_PATH_SUFFIXES: readonly string[] = [
    '/.aws/credentials', '/.kube/config', '/.docker/config.json', '/.cadt/config.json',
];
const CREDENTIAL_BASENAMES = new Set(['ai-config.json', 'cookies', 'login data']);

const L3_READ_TOOLS = new Set(['read_file', 'read_image', 'read_video']);

/** 返回命中的高敏规则标签；未命中返回 null。模板文件（.env.example 等）显式放行。 */
export function matchL3SensitiveFile(rawPath: unknown): string | null {
    const path = String(rawPath == null ? '' : rawPath).trim().replace(/\\/g, '/');
    if (!path) return null;
    const lower = path.toLowerCase();
    const base = lower.slice(lower.lastIndexOf('/') + 1);

    if (base.startsWith('.env') || base === '.env') {
        if (ENV_TEMPLATE_SUFFIXES.some(suf => base.endsWith(suf))) return null;
        if (base === '.env' || base.startsWith('.env.')) return '.env*';
    }

    for (const glob of SENSITIVE_FILE_GLOBS) {
        if (matchPermissionRule('read', path, glob) || matchPermissionRule('read', base, glob)) return glob;
    }
    for (const suffix of CREDENTIAL_PATH_SUFFIXES) {
        if (lower.endsWith(suffix)) return suffix;
    }
    if (CREDENTIAL_BASENAMES.has(base)) return base;
    return null;
}

/** 纯函数判定一次工具调用是否被 L3 拦截；拦截时返回给模型看的引导文案，否则返回 null。 */
export function guardPrivacyToolCall(name: string, args: any, policy: {active?: boolean; level?: string} | null | undefined): string | null {
    if (!policy || !policy.active || policy.level !== 'l3') return null;
    // 对象编号不含可事先核查的路径，L3 不解析正文，即使用户已在另一档位批准过。
    if (name === 'read_reference' && args?.view === 'content') {
        return toolErrorText('DENY', '已按 L3 隐私模式拦截引用正文，只能查询类别和状态。');
    }
    if (!L3_READ_TOOLS.has(String(name || ''))) return null;
    const candidates: string[] = [];
    if (typeof args?.path === 'string') candidates.push(args.path);
    if (typeof args?.file_path === 'string') candidates.push(args.file_path);
    if (Array.isArray(args?.paths)) for (const p of args.paths) if (typeof p === 'string') candidates.push(p);

    for (const path of candidates) {
        const hit = matchL3SensitiveFile(path);
        if (hit) {
            return `已按 L3 隐私模式拦截：目标路径属于高敏凭据文件（匹配规则 ${hit}），未读取内容。请勿向用户索要或要求粘贴明文密钥；如需使用其中的配置，请改用环境变量工具（env_list 查看已有变量名 / env_create 由用户在审批卡中填写值，模型无需看到密钥值）处理。`;
        }
    }
    return null;
}

const WRAPPED_MARK = Symbol('ai-privacy-tool-guard');

export function defaultPrivacyToolPolicy(ctx: any): {active: boolean; level: string} {
    const session = ctx?.session || null;
    const decision = resolveEffectivePrivacy({
        sessionMode: session?.privacyMode,
        sessionLevel: session?.privacyLevel,
        accountPrivacy: readPrivacyOwner(ctx?.stream?.profileCfg),
    });
    return {active: decision.active, level: decision.level};
}

/** 包装 executeTool：拦截时不抛异常、不执行真实工具，返回普通字符串结果保证 tool 配对不断。 */
export function withPrivacyToolGuard(executeTool: (...args: any[]) => any, resolvePolicy?: (ctx: any) => {active: boolean; level: string}) {
    if (executeTool && (executeTool as any)[WRAPPED_MARK]) return executeTool;
    const wrapped = async (name: string, args: any, ctx: any) => {
        const policy = resolvePolicy ? resolvePolicy(ctx) : defaultPrivacyToolPolicy(ctx);
        const blocked = guardPrivacyToolCall(name, args, policy);
        if (blocked !== null) return blocked;
        return executeTool(name, args, ctx);
    };
    Object.defineProperty(wrapped, WRAPPED_MARK, {value: true, enumerable: false});
    return wrapped;
}
