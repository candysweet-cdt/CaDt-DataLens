// plugin-consumers.ts：插件平台扩展（P2）的宿主消费点接线层。
// 注册表（registries/）只管「登记 + 校验」，宿主侧的消费点（文件树徽标、编辑器装饰、行内建议、
// 任务/进度、后台作业、工作区初始化器、工作流）集中在这里：plugins.js 只把本对象 spread 进
// apiFor（plugins.ts:249 的既有模式），各宿主域经 deps 注入消费，不反向 import plugin 域。
//
// 形状约定（与 §5.2 统一 ctx 一致）：每个消费函数接收「该入口的运行时 ctx 基座」，
// 注册表按记录重建基座回调插件（插件拿到的 ctx.plugin 恒是自己的身份）。
import {PLUGIN_CTX_ORIGINS, pluginCtxBase, withCtx} from '../context/plugin-ctx.ts';
import {
    getFileDecorators, decoratorsFor as decoratorsForPath,
} from '../registries/plugin-file-actions.ts';
import {
    getEditorDecorations, decorationsForFormat as decorationsForFmt,
    getInlineSuggestProviders, suggestProvidersForFormat,
} from '../registries/plugin-editor-extensions.ts';
import {
    getTaskProviders, getProgressReporters, getBackgroundJobs, getWorkspaceInitializers,
} from '../registries/plugin-task-providers.ts';
import {getWorkflows} from '../registries/plugin-workflows.ts';

/** 文件树某行（路径）的装饰求值：decorate(ctx) 抛错 / 非对象跳过，返回 [{pluginId, ...}]。 */
export function fileDecoratorsForPath(path: string, workspace: string): Array<Record<string, any>> {
    const root = String(workspace || '');
    return decoratorsForPath(path, {workspace: root, origin: PLUGIN_CTX_ORIGINS.command});
}

/** 编辑器某文档的装饰求值（provide(ctx) → marker 数组，抛错跳过）。 */
export function editorDecorationsForDoc(
    formatId: string,
    doc: { path?: string; } | null | undefined,
    workspace: string,
    sessionId: string,
): Array<{ pluginId: string; markers: any[]; }> {
    return decorationsForFmt(formatId, doc, {
        workspace: String(workspace || ''),
        sessionId: String(sessionId || ''),
        origin: PLUGIN_CTX_ORIGINS.editor,
    });
}

/** 某格式的行内建议提供者（未接线时调用方自行降级为「无建议」）。 */
export function inlineSuggestProvidersForDoc(
    formatId: string,
    doc: { path?: string; } | null | undefined,
    workspace: string,
    sessionId: string,
): Array<Record<string, any>> {
    const providers = suggestProvidersForFormat(formatId);
    if (!providers.length) return [];
    return providers.map((p) => ({
        ...p,
        ctx: withCtx(pluginCtxBase({
            pluginId: p.pluginId,
            pluginName: p.pluginName,
            workspace: String(workspace || ''),
            sessionId: String(sessionId || ''),
            origin: PLUGIN_CTX_ORIGINS.editor,
        }), {path: String((doc && doc.path) || '')}),
    }));
}

/**
 * 行内建议的宿主消费点：把插件 suggest(ctx) 包成 Ace 异步 completer。
 * Vendored Ace 没有 ghost-text API，采纳/拒绝走宿主补全弹层（插入即采纳），
 * 不另造幽灵文本 DOM。debounce 交给 Ace 的 live 补全节流；单条抛错跳过不影响其他。
 * @param {() => {formatId: string, path?: string, workspace?: string, sessionId?: string}} getCtx
 */
export function createPluginSuggestCompleter(getCtx: () => Record<string, any>): any {
    return {
        id: 'cadtPluginSuggest',
        getCompletions(_editor: any, _session: any, _pos: any, prefix: any, callback: any) {
            let ctx: Record<string, any>;
            try { ctx = getCtx() || {}; } catch (e) { callback(null, []); return; }
            const providers = inlineSuggestProvidersForDoc(
                String(ctx.formatId || ''),
                {path: String(ctx.path || '')},
                String(ctx.workspace || ''),
                String(ctx.sessionId || ''),
            );
            if (!providers.length) { callback(null, []); return; }
            Promise.all(providers.map((p) => Promise.resolve()
                .then(() => p.suggest(p.ctx))
                .then((v: any) => (typeof v === 'string' ? v : ''))
                .catch(() => '')))
                .then((values: string[]) => {
                    const items: Array<Record<string, any>> = [];
                    for (const text of values) {
                        if (!text || !text.trim()) continue;
                        items.push({
                            caption: text.length > 60 ? text.slice(0, 60) + '…' : text.replace(/\n/g, ' '),
                            value: text,
                            meta: '插件建议',
                            score: 100,
                        });
                    }
                    callback(null, matchPrefix(String(prefix || ''), items));
                })
                .catch(() => callback(null, []));
        },
    };
}

/** 补全前缀过滤（与 prefix 开头匹配的排前，其余保留——插件建议数量少，不过度筛掉）。 */
function matchPrefix(prefix: string, items: Array<Record<string, any>>): Array<Record<string, any>> {
    if (!prefix) return items;
    const p = prefix.toLowerCase();
    const hit = items.filter((it) => String(it.value || '').toLowerCase().startsWith(p));
    return hit.length ? hit : items;
}

/** 任务提供者注册表快照（任务面板的展示与启动入口消费）。 */
export function taskProviderRecords(): Array<Record<string, any>> {
    return getTaskProviders();
}

/** 进度报告器注册表快照（工作流步骤胶囊消费）。 */
export function progressReporterRecords(): Array<Record<string, any>> {
    return getProgressReporters();
}

/** 后台作业注册表快照（调度器消费）。 */
export function backgroundJobRecords(): Array<Record<string, any>> {
    return getBackgroundJobs();
}

/** 工作区初始化器注册表快照（打开工作区后消费）。 */
export function workspaceInitializerRecords(): Array<Record<string, any>> {
    return getWorkspaceInitializers();
}

/** 工作流注册表快照（工作流面板消费）。 */
export function workflowRecords(): Array<Record<string, any>> {
    return getWorkflows();
}

export {
    getFileDecorators, getEditorDecorations, getInlineSuggestProviders,
    getTaskProviders, getProgressReporters, getBackgroundJobs,
    getWorkspaceInitializers, getWorkflows,
};
