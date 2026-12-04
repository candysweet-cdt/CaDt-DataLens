// plugin-command-host.ts：插件命令 ctx 构造 + 执行/写回的统一宿主接线，以及编辑器右键菜单的插件命令项。
// 把 createPluginCommandEnv / createPluginCommandRunner / pluginEditorMenuItems 合到一个入口，组合根只留一次注入。
import {commandAppliesTo, evalCommandWhen} from './plugin-commands-model.ts';
import {createPluginCommandEnv} from './plugin-command-env.ts';
import {createPluginCommandRunner} from './plugin-command-runner.ts';
import {getPluginCommands} from '../plugins.ts';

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
    /** 编辑器右键菜单里的插件命令项（contexts 含 editorContext）；分隔线只在确有命令时插入。 */
    pluginEditorMenuItems: () => any[];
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
    // 编辑器右键菜单里的插件命令：条目在这里组装后交给编辑器域展开，编辑器域不碰插件逻辑。
    const pluginEditorMenuItems = (): any[] => {
        const list = getPluginCommands().filter((cmd: any) => commandAppliesTo(cmd, 'editorContext'));
        if (!list.length) return [];
        const items: any[] = [];
        for (const cmd of list) {
            // env 按命令现算：when() 要能读到 env.plugin（身份），共用一份快照就拿不到。
            if (!evalCommandWhen(cmd, pluginCommandEnv(cmd))) continue;
            items.push({
                label: cmd.label,
                description: cmd.description || undefined,
                icon: cmd.icon || undefined,
                // run 时重算一次：菜单开着的时候选区 / 焦点可能已经变了；写回走统一包装
                action: () => runPluginCommand(cmd),
            });
        }
        return items.length ? [{sep: true}, ...items] : [];
    };
    return {pluginCommandEnv, runPluginCommand, pluginEditorMenuItems};
}
