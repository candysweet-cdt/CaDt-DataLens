// ai-session-memory-dir.ts：会话的记忆目录解析（纯逻辑，宿主能力经 deps 注入）。
//
// 口径（2026-12-27）：
//   · 聊天会话（mode=chat）不绑定工作区，记忆一律用应用级 ai-memory——否则 memoryMode=workspace 时
//     它没有目录，memory_* 与 <memory> 注入全部落空，而聊天提示词又让模型「该记就记」。
//     所有聊天会话因此共用这一份应用级记忆（与「应用数据记忆」模式同一目录）。
//   · 其余会话沿用原规则：workspace 模式按项目根取工作区数据目录下的 memory，无根 = none
//     （刻意不回落到应用级——回落会让「本会话」与别的会话共写同一份 MEMORY.md）；
//     app 模式用应用数据下的 ai-memory。
//
// 原先在 ai-panel.ts 的闭包里，只读三个宿主能力，不写任何状态，故下沉为可单测的纯函数。

import {isChatSession} from './ai-session-scope.ts';

export type SessionMemoryDirDeps = {
    /** 记忆模式：'workspace'（跟项目走）或其它值（应用数据记忆）。活引用，读 config。 */
    memoryModeOf: () => any;
    /** 会话的项目根；无工作区 / 未绑定工作区的会话返回空值。 */
    projectRootOf: (session: any) => any;
    /** 工作区数据目录下的 memory 子目录（外置 / 项目内两种存放位置由宿主决定）。 */
    workspaceMemoryDir: (project: string) => Promise<string>;
    /** 应用数据目录；取不到时返回空值。 */
    appDir: () => Promise<string>;
    joinPath: (...parts: string[]) => string;
    normalizePath: (path: any) => string;
};

export type SessionMemoryDir = {dir: string; mode: 'workspace' | 'app' | 'none'; project: string};

export async function resolveSessionMemoryDir(deps: SessionMemoryDirDeps, session: any): Promise<SessionMemoryDir> {
    const project = deps.projectRootOf(session) || '';
    if (deps.memoryModeOf() === 'workspace' && !isChatSession(session)) {
        if (!project) return {dir: '', mode: 'none', project: ''};
        return {dir: deps.normalizePath(await deps.workspaceMemoryDir(project)), mode: 'workspace', project};
    }
    const app = deps.normalizePath(await deps.appDir());
    if (!app) throw new Error('无法定位应用数据目录');
    return {dir: deps.normalizePath(deps.joinPath(app, 'ai-memory')), mode: 'app', project};
}
