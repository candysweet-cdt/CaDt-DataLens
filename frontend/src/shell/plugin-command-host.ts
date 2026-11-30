// plugin-command-host.js：插件命令 ctx 构造 + 执行/写回的统一宿主接线。
// 把 createPluginCommandEnv 与 createPluginCommandRunner 合到一个入口，main.js 只留一次注入。
import {createPluginCommandEnv} from './plugin-command-env.ts';
import {createPluginCommandRunner} from './plugin-command-runner.ts';

type PluginCommandEnvDeps = Parameters<typeof createPluginCommandEnv>[0];
type PluginCommandRunnerDeps = Parameters<typeof createPluginCommandRunner>[0];
// host 的 editor/file 同时喂给 env 与 runner，取两者形状的交叉（字段均可选，无运行时冲突）。
type HostEditor = NonNullable<ReturnType<PluginCommandEnvDeps['editor']>> & NonNullable<ReturnType<PluginCommandRunnerDeps['editor']>>;
type HostFile = NonNullable<ReturnType<PluginCommandEnvDeps['file']>> & NonNullable<ReturnType<PluginCommandRunnerDeps['file']>>;
type PluginCommandHostDeps = Omit<PluginCommandEnvDeps, 'editor' | 'file'> & {
    editor: () => HostEditor | null;
    file: () => HostFile | null;
    flash: PluginCommandRunnerDeps['flash'];
    openVirtualDoc: PluginCommandRunnerDeps['openVirtualDoc'];
    markDocDirty: PluginCommandRunnerDeps['markDocDirty'];
    updateStatus: PluginCommandRunnerDeps['updateStatus'];
};

export function createPluginCommandHost(deps: PluginCommandHostDeps): {
    pluginCommandEnv: ReturnType<typeof createPluginCommandEnv>;
    runPluginCommand: ReturnType<typeof createPluginCommandRunner>;
} {
    const pluginCommandEnv = createPluginCommandEnv({
        currentMode: deps.currentMode, editor: deps.editor, textArea: deps.textArea,
        file: deps.file, settings: deps.settings, workspace: deps.workspace,
        isDocReadOnly: deps.isDocReadOnly,
    });
    const runPluginCommand = createPluginCommandRunner({
        buildEnv: (cmd) => pluginCommandEnv(cmd),
        flash: deps.flash,
        openVirtualDoc: deps.openVirtualDoc,
        editor: deps.editor,
        mode: deps.currentMode,
        file: deps.file,
        settings: deps.settings,
        isDocReadOnly: deps.isDocReadOnly,
        markDocDirty: deps.markDocDirty,
        updateStatus: deps.updateStatus,
    });
    return {pluginCommandEnv, runPluginCommand};
}
