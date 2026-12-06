// plugin-host-wiring.js：插件平台扩展在宿主侧的统一接线（供 main.js 一次调用）。
// 目的：把 8 个新接口的「import + deps 注入 + 事件转发」集中到 shell 域，
// 让组合根 main.js 只留一行 init，守住「只减不增」的行数基线。
import {PLUGIN_CTX_ORIGINS, pluginCtxBase, withCtx} from './context/plugin-ctx.ts';
import {registerContextProvider as regCtxProvider, clearContextProviders, removeContextProvidersByOwner} from './context/plugin-context-provider.ts';
import {registerPluginSkill, clearPluginSkills, removePluginSkillsByOwner} from './registries/plugin-skills.ts';
import {registerPluginPage, clearPluginPages, pluginPagesAsAppPages, pluginPageMounters, getPluginPages, removePluginPagesByOwner} from './registries/plugin-pages.ts';
import {registerFileDecorator as regFileDecorator, registerFileAction as regFileAction,
    clearFileDecorators, clearFileActions, actionsFor, removeFileExtensionsByOwner} from './registries/plugin-file-actions.ts';
import {registerEditorDecoration as regEditorDecoration, registerInlineSuggestProvider as regInlineSuggest,
    clearEditorDecorations, clearInlineSuggestProviders, removeEditorExtensionsByOwner} from './registries/plugin-editor-extensions.ts';
import {registerTaskProvider as regTaskProvider, registerProgressReporter as regProgressReporter,
    registerBackgroundJob as regBackgroundJob, registerWorkspaceInitializer as regWorkspaceInitializer,
    clearTaskProviders, clearProgressReporters, clearBackgroundJobs, clearWorkspaceInitializers,
    removeTaskExtensionsByOwner} from './registries/plugin-task-providers.ts';
import {registerWorkflow, clearWorkflows, removeWorkflowsByOwner} from './registries/plugin-workflows.ts';
import {emitWorkspaceEvent as emitEvent} from './context/plugin-workspace-events.ts';

/**
 * 把平台扩展 API 挂到插件 apiFor 对象上（plugins.js 在 apiFor 里 spread 本对象）。
 * 各方法用 plugin.id/name 闭包，与 plugins.js 的 pluginError 包错约定一致（这里不包，由调用方包）。
 */
export function platformApiFor(plugin: any, wrapError: any) {
    const id = plugin.id;
    const name = plugin.name;
    const wrap = typeof wrapError === 'function' ? wrapError : (fn: any) => fn();
    return {
        registerContextProvider: (spec: any) => wrap(() => regCtxProvider(id, name, spec)),
        registerPage: (spec: any) => wrap(() => registerPluginPage(id, name, spec)),
        registerFileDecorator: (spec: any) => wrap(() => regFileDecorator(id, name, spec)),
        registerFileAction: (spec: any) => wrap(() => regFileAction(id, name, spec)),
        registerEditorDecoration: (spec: any) => wrap(() => regEditorDecoration(id, name, spec)),
        registerInlineSuggestProvider: (spec: any) => wrap(() => regInlineSuggest(id, name, spec)),
        registerTaskProvider: (spec: any) => wrap(() => regTaskProvider(id, name, spec)),
        registerProgressReporter: (spec: any) => wrap(() => regProgressReporter(id, name, spec)),
        registerBackgroundJob: (spec: any) => wrap(() => regBackgroundJob(id, name, spec)),
        registerWorkspaceInitializer: (spec: any) => wrap(() => regWorkspaceInitializer(id, name, spec)),
        registerWorkflow: (spec: any) => wrap(() => registerWorkflow(id, name, spec)),
    };
}

/** 插件重载时清空所有平台扩展注册表。 */
export function clearAllPlatformExtensions() {
    clearContextProviders();
    clearPluginPages();
    clearFileDecorators();
    clearFileActions();
    clearEditorDecorations();
    clearInlineSuggestProviders();
    clearTaskProviders();
    clearProgressReporters();
    clearBackgroundJobs();
    clearWorkspaceInitializers();
    clearWorkflows();
}

/** 文件树动作 + 各自的 ctx 基座（供 explorer 消费，explorer 域不 import shell）。 */
export function actionsWithCtx(path: any, workspace: any) {
    return actionsFor(path).map((a: any) => ({
        ...a,
        ctx: withCtx(pluginCtxBase({
            pluginId: a.pluginId, pluginName: a.pluginName,
            workspace, origin: PLUGIN_CTX_ORIGINS.command,
        }), {path: String(path || ''), name: String(path || '').split(/[\\/]/).pop() || '', isDir: false}),
    }));
}

/**
 * 半插件失败时按 owner 撤销平台扩展（ContextProvider 会进系统提示词、Page 会进导航，
 * 残留到下次全局 clear 的危害大于命令）。各模块的 clear 是全清，这里按 pluginId 精确删。
 */
export function revokePlatformOwner(pluginId: any) {
    const id = String(pluginId || '');
    if (!id) return;
    removePluginSkillsByOwner(id);
    removeContextProvidersByOwner(id);
    removePluginPagesByOwner(id);
    removeFileExtensionsByOwner(id);
    removeEditorExtensionsByOwner(id);
    removeTaskExtensionsByOwner(id);
    removeWorkflowsByOwner(id);
}

export {pluginPageMounters, actionsFor, emitEvent};
export {initPluginPages} from './registries/plugin-pages.ts';
/** 插件页 id → mount 函数（loadPlugins 之后才注册，动态查）。 */
export function pluginPageMountOf(id: any) {
    const p = getPluginPages().find((item: any) => item.id === id);
    return p ? p.mount : null;
}
export * as pluginSkillsMod from './registries/plugin-skills.ts';
export * as pluginContextMod from './context/plugin-context.ts';
export * as pluginContextProviderMod from './context/plugin-context-provider.ts';
