// lifecycle-hooks.ts：生命周期钩子控制器——10 个事件自动执行 + AI 四动作（审批 / 写入）。
// 全局级：app-start（软件启动，不绑定工作区，ws 恒为空串）；工作区级：workspace-open / workspace-close；
// AI 级：session-start（原 ai-session-start）/ user-prompt-submit / pre-tool-use /
// post-tool-use / post-tool-use-failure / permission-request / stop。
// 工具级事件按 matchTools 过滤工具名；阻塞型（session-start / user-prompt-submit /
// pre-tool-use / permission-request）await 跑完才继续，其余 fire-and-forget。
// 纯函数在 core/lifecycle-hooks.js；存储在 settings.lifecycleHooks（localStorage，AI 没有任何
// 写通道，审批不可绕过）；执行走 AIRunShellCommand 绑定（envvars 合并 / GBK / 超时钳制）。
// 方案见 docs/finished-plans/workspace-lifecycle-hooks.md。
//
// 审批语义（本功能的核心）：四个 app_control 动作里的三个写动作**无条件**弹动作审批卡，
// 与权限档无关（完全权限也不例外）——刻意不做 pluginInstallRoute 那种档位路由；
// 刻意不提供 run 动作：AI 要验证命令直接走 run_command（full 档直通更快、工具卡更详
// 细），按条目执行没有独立价值；设置页列表行的「运行」按钮是用户手动验证入口（无审批）。
//
// 动作名由 get_pre_commands / add_pre_command / update_pre_command /
// remove_pre_command 改为 *_lifecycle_hook（旧名保留为静默别名：技能表不再下发，
// 但老会话/记忆里的调用仍能命中同一分支）。
import {
    LIFECYCLE_HOOK_EVENT,
    LIFECYCLE_HOOK_MAX_TOTAL,
    LIFECYCLE_HOOK_MAX_PER_WS,
    normalizeLifecycleHook,
    entriesForWorkspace,
    allEntriesForWorkspace,
    isToolEvent,
    isGlobalEvent,
    toolMatches,
    countForWorkspace,
    buildLifecycleHookApprovalSpec,
    summarizeLifecycleHookRuns,
    eventLabel,
    wsDisplayName,
} from '../core/lifecycle-hooks.ts';

// 条目运行态形状：core 的 normalizeLifecycleHook 构造字段 + 执行回写的 lastRunAt/lastCode。
type HookEntry = {
    id: string; ws: string; event: string; command: string; timeoutMs: number;
    enabled: boolean; matchTools: string[]; origin: string; createdAt: number;
    lastRunAt?: number; lastCode?: number | null;
};
type HookResult = { code: number; stdout?: string; stderr?: string; timedOut?: boolean } | null;
type LifecycleHooksDeps = {
    settings: { lifecycleHooks?: HookEntry[]; lifecycleHooksEnabled?: boolean; [key: string]: unknown };
    applySettings: () => void;
    backend: { AIRunShellCommand: (command: string, ws: string, timeoutMs: number, id: string, extra: string) => Promise<HookResult> };
    sessionPathKey: (ws: string) => string;
    getWorkspace: () => string;
    addMessage: (msg: { kind: string; title: string; body: string }, opts?: { toast?: boolean }) => void;
    activityLog: { log: (kind: string, key: string, detail: Record<string, unknown>, opts?: { noRel?: boolean }) => void };
};

export function createLifecycleHooks(deps: LifecycleHooksDeps) {
    // deps：settings / applySettings / backend / sessionPathKey / getWorkspace /
    //       addMessage / activityLog（getter 延迟求值，组合根接线）
    const runningByWs = new Set<string>(); // 重入护栏：同工作区执行中时跳过新触发

    function entriesOf(): HookEntry[] {
        return Array.isArray(deps.settings.lifecycleHooks) ? deps.settings.lifecycleHooks : [];
    }

    // core 的归一化返回推断类型（entry 的执行回写字段靠断言附加），这里一次性收窄为 HookEntry。
    function normalized(raw: unknown, prev?: HookEntry): { ok: true; entry: HookEntry } | { ok: false; error: string } {
        return normalizeLifecycleHook(raw, prev) as { ok: true; entry: HookEntry } | { ok: false; error: string };
    }

    function requireWorkspace() {
        const ws = String(deps.getWorkspace() || '');
        if (!ws) throw new Error('当前窗口没有打开工作区：命令绑定工作区，请先打开文件夹');
        return {ws, key: deps.sessionPathKey(ws), name: wsDisplayName(ws)};
    }

    async function requireApproval(requestActionApproval: unknown, spec: unknown): Promise<{ approved: boolean } | undefined> {
        if (typeof requestActionApproval !== 'function') {
            throw new Error('写入需要用户在界面审批；当前调用没有审批通道，拒绝执行');
        }
        return await (requestActionApproval as (s: unknown) => Promise<{ approved: boolean } | undefined>)(spec);
    }

    // ---- AI 动作（app_control）----

    function listForAI() {
        const ws = String(deps.getWorkspace() || '');
        const key = ws ? deps.sessionPathKey(ws) : '';
        const all = entriesOf();
        // 可见范围：全局条目（ws === ''，app-start）任何时候都可见；工作区条目仅当前工作区。
        const visible = all.filter((e: any) => {
            const entryWs = String((e && e.ws) || '');
            return (!entryWs) || (!!key && entryWs === key);
        });
        return {
            workspace: ws,
            // 全部事件条目（含停用）：AI 要能看到全部事件的条目才能 update/remove（审查 P1-3）
            entries: visible
                .map((e: any) => ({
                    id: e.id,
                    event: e.event,
                    command: e.command,
                    timeoutMs: e.timeoutMs,
                    enabled: e.enabled !== false,
                    matchTools: Array.isArray(e.matchTools) ? e.matchTools : [],
                    origin: e.origin === 'ai' ? 'ai' : 'user',
                    createdAt: e.createdAt || 0,
                    lastRunAt: e.lastRunAt || 0,
                    lastCode: e.lastCode == null ? null : e.lastCode,
                })),
            totalAll: all.length,
            note: '写动作（add / update / remove）一律要用户在界面审批（完全权限也不例外）；'
                + 'event 共 10 个：app-start 软件启动（全局，不绑定工作区）/ workspace-open 打开工作区 / workspace-close 关闭工作区 / session-start 会话开始 / '
                + 'user-prompt-submit 提交输入 / stop 停止 / pre-tool-use 工具前 / post-tool-use 工具后 / '
                + 'post-tool-use-failure 工具失败 / permission-request 权限请求。'
                + '工具级事件用 matchTools（工具名数组，空=全部，mcp__* 通配）。'
                + '没有「立即执行」动作——要跑命令用 run_command。',
        };
    }

    async function addLifecycleHook(params: any, requestActionApproval: any) {
        const all = entriesOf();
        if (all.length >= LIFECYCLE_HOOK_MAX_TOTAL) {
            throw new Error('已达全局上限 ' + LIFECYCLE_HOOK_MAX_TOTAL + ' 条，请先删除不用的条目');
        }
        // app-start 是全局事件：不绑定工作区，无工作区也能配置；其余事件按当前工作区绑定。
        const rawEvent = String((params && params.event) != null ? params.event : (LIFECYCLE_HOOK_EVENT || '')).trim();
        const global = isGlobalEvent(rawEvent === 'ai-session-start' ? 'session-start' : rawEvent);
        let key = '';
        let name = '全局';
        if (global) {
            if (countForWorkspace(all, '') >= LIFECYCLE_HOOK_MAX_PER_WS) {
                throw new Error('全局（「软件启动」）已达上限 ' + LIFECYCLE_HOOK_MAX_PER_WS + ' 条');
            }
        } else {
            const scope = requireWorkspace();
            key = scope.key;
            name = scope.name;
            if (countForWorkspace(all, key) >= LIFECYCLE_HOOK_MAX_PER_WS) {
                throw new Error('工作区「' + name + '」已达上限 ' + LIFECYCLE_HOOK_MAX_PER_WS + ' 条');
            }
        }
        // id 一律新生成：AI 传 id 可与既有条目撞车（update/remove 只动第一个命中，审查 P2）
        const norm = normalized({...params, id: '', ws: global ? '' : key, origin: 'ai'}, undefined);
        if (!norm.ok) throw new Error(norm.error);
        const answer = await requireApproval(requestActionApproval,
            buildLifecycleHookApprovalSpec('add', norm.entry, name, undefined));
        if (!answer || !answer.approved) {
            return {added: false, denied: true, note: '用户拒绝了本次新增'};
        }
        deps.settings.lifecycleHooks = all.concat([norm.entry]);
        deps.applySettings();
        deps.activityLog.log('lifecycle.config', norm.entry.id, {op: 'add', origin: 'ai', ws: name}, {noRel: true});
        return {
            added: true,
            id: norm.entry.id,
            command: norm.entry.command,
            timeoutMs: norm.entry.timeoutMs,
            event: norm.entry.event,
            origin: 'ai',
            note: '将在「' + eventLabel(norm.entry.event) + '」时自动执行。',
        };
    }

    async function updateLifecycleHook(params: any, requestActionApproval: any) {
        const ws = String(deps.getWorkspace() || '');
        const key = ws ? deps.sessionPathKey(ws) : '';
        const id = String(params.id == null ? '' : params.id).trim();
        const all = entriesOf();
        const idx = all.findIndex((e) => e && e.id === id);
        if (idx < 0) {
            throw new Error('找不到条目：' + id + '（用 get_lifecycle_hooks 查看当前工作区的条目）');
        }
        const prev = all[idx];
        const prevGlobal = isGlobalEvent(prev.event) || !String(prev.ws || '');
        // 工作区条目只能由该工作区改；全局条目（ws 为空串）任何窗口都能改（仍必过审批）
        if (!prevGlobal && (!key || String(prev.ws || '') !== key)) {
            throw new Error('该条目属于其他工作区：AI 只能修改当前工作区的条目');
        }
        const norm = normalized({...params, ws: prevGlobal ? '' : key}, prev);
        if (!norm.ok) throw new Error(norm.error);
        // AI 不能改绑到别的工作区：全局事件 ws 恒空；工作区事件一律落到当前工作区
        //（把全局条目改成工作区事件时也绑到当前工作区，避免 ws 落在空串上永不触发）。
        if (isGlobalEvent(norm.entry.event)) {
            norm.entry.ws = '';
        } else {
            if (!key) throw new Error('当前窗口没有打开工作区：工作区事件钩子需要绑定工作区');
            norm.entry.ws = key;
        }
        // AI 写入 = 最后写入方，origin 归 'ai'（用户在设置页保存会改回 'user'）
        norm.entry.origin = 'ai';
        const global = isGlobalEvent(norm.entry.event);
        const name = global ? '全局' : wsDisplayName(ws);
        const answer = await requireApproval(requestActionApproval,
            buildLifecycleHookApprovalSpec('update', norm.entry, name, prev));
        if (!answer || !answer.approved) {
            return {updated: false, denied: true, note: '用户拒绝了本次修改'};
        }
        deps.settings.lifecycleHooks = all.map((e, i) => (i === idx ? norm.entry : e));
        deps.applySettings();
        deps.activityLog.log('lifecycle.config', norm.entry.id, {op: 'update', origin: 'ai', ws: name}, {noRel: true});
        return {updated: true, id: norm.entry.id, command: norm.entry.command, enabled: norm.entry.enabled !== false};
    }

    async function removeLifecycleHook(params: any, requestActionApproval: any) {
        const ws = String(deps.getWorkspace() || '');
        const key = ws ? deps.sessionPathKey(ws) : '';
        const id = String(params.id == null ? '' : params.id).trim();
        const all = entriesOf();
        const prev = all.find((e) => e && e.id === id);
        if (!prev) {
            throw new Error('找不到条目：' + id + '（用 get_lifecycle_hooks 查看当前工作区的条目）');
        }
        const prevGlobal = isGlobalEvent(prev.event) || !String(prev.ws || '');
        if (!prevGlobal && (!key || String(prev.ws || '') !== key)) {
            throw new Error('该条目属于其他工作区：AI 只能删除当前工作区的条目');
        }
        const name = prevGlobal ? '全局' : wsDisplayName(ws);
        const answer = await requireApproval(requestActionApproval,
            buildLifecycleHookApprovalSpec('remove', prev, name, undefined));
        if (!answer || !answer.approved) {
            return {removed: false, denied: true, note: '用户拒绝了本次删除'};
        }
        deps.settings.lifecycleHooks = all.filter((e) => e.id !== id);
        deps.applySettings();
        deps.activityLog.log('lifecycle.config', id, {op: 'remove', origin: 'ai', ws: name}, {noRel: true});
        return {removed: true, id};
    }

    // 单条执行（设置页「运行」按钮的通路）：结果落 lastRunAt/lastCode +
    // 消息中心 + 留痕；重入键带 once 前缀，与事件批量执行互不阻塞。
    // 全局事件（app-start）cwd 传空串：不绑定工作区，命令要自带绝对路径 / cd。
    async function executeOne(ws: any, name: any, prev: any, guardTag: any) {
        const global = isGlobalEvent(prev.event) || !String(prev.ws || '');
        const cwd = global ? '' : String(ws || '');
        const key = global ? '' : deps.sessionPathKey(cwd);
        const runningKey = (guardTag || 'run-once') + '\u0000' + key + '\u0000' + prev.id;
        if (runningByWs.has(runningKey)) {
            return {ran: false, skipped: 'running', note: '该条目正在执行，稍后再试'};
        }
        runningByWs.add(runningKey);
        try {
            let result: any = null;
            let error = '';
            try {
                result = await deps.backend.AIRunShellCommand(
                    prev.command, cwd, prev.timeoutMs, 'lifecycle-' + prev.id, '');
            } catch (e) {
                error = String(((e as Error)?.message) || e) || '执行失败';
            }
            prev.lastRunAt = Date.now();
            prev.lastCode = result ? result.code : null;
            deps.applySettings();
            const failed = error || !result || result.timedOut || result.code !== 0;
            deps.activityLog.log('lifecycle.run', cwd,
                {event: prev.event, tool: '', total: 1, failed: failed ? 1 : 0,
                 aiCount: prev.origin === 'ai' ? 1 : 0, runOnce: true},
                {noRel: true});
            deps.addMessage({
                kind: failed ? 'error' : 'success',
                title: '生命周期执行完成（' + eventLabel(prev.event) + ' · ' + (global ? '全局' : name) + '）',
                body: summarizeLifecycleHookRuns([{entry: prev, result, error}]),
            }, {toast: !!failed});
            return {ran: true, code: result ? result.code : null, failed};
        } finally {
            runningByWs.delete(runningKey);
        }
    }

    // 用户入口：设置页列表行「运行」按钮——按条目 id 单条执行一次（无审批，纯用户操作；
    // 仅用户入口）。全局条目（ws 为空串）无工作区也能单独跑。
    function runOnceForEntry(entryId: any, workspace: any) {
        const id = String(entryId || '');
        const all = Array.isArray(deps.settings.lifecycleHooks) ? deps.settings.lifecycleHooks : [];
        const entry = all.find((e) => e && e.id === id);
        if (!entry) return Promise.resolve({ran: 0, skipped: 'not-found'});
        if (isGlobalEvent(entry.event) || !String(entry.ws || '')) {
            return executeOne('', '全局', entry, 'run-once');
        }
        const ws = String(workspace || '');
        if (!ws) return Promise.resolve({ran: 0, skipped: 'no-workspace'});
        const key = deps.sessionPathKey(ws);
        if (String(entry.ws || '') !== key) return Promise.resolve({ran: 0, skipped: 'not-found'});
        return executeOne(ws, wsDisplayName(ws), entry, 'run-once');
    }

    // 动作分发：新名与旧名（pre-command 时代）走同一分支——旧名只做兼容，不再写进技能表
    async function handleAppAction(action: any, params: any, requestActionApproval: any) {
        const p = (params && typeof params === 'object' && !Array.isArray(params)) ? params : {};
        switch (action) {
            case 'get_lifecycle_hooks':
            case 'get_pre_commands':
                return listForAI();
            case 'add_lifecycle_hook':
            case 'add_pre_command':
                return await addLifecycleHook(p, requestActionApproval);
            case 'update_lifecycle_hook':
            case 'update_pre_command':
                return await updateLifecycleHook(p, requestActionApproval);
            case 'remove_lifecycle_hook':
            case 'remove_pre_command':
                return await removeLifecycleHook(p, requestActionApproval);
            default:
                throw new Error('未知动作：' + action);
        }
    }

    // ---- 生命周期执行 ----

    /**
     * 通用执行入口：跑某工作区某事件的启用条目（顺序执行，列表序即依赖序）。
     * 重入护栏按「事件 + 工作区」分键：同工作区打开与关闭互不阻塞。
     * 单条失败（异常 / 超时 / 非零退出）不阻断后续；汇总进消息中心 + 留痕。
     * onWillRun(list)：可选同步挂点，仅在「确有可执行条目、且没被重入护栏跳过」时回调一次
     * （起轮阻塞期的状态栏提示挂在这里——无条目 / 总开关关闭 / 已跳过时一律不回调，
     * 否则空配置也会闪「正在执行钩子」的假反馈）。
     */
    async function runEntries(root: any, event: any, toolName?: any, onWillRun?: any) {
        const dir = String(root || '');
        // 全局事件（app-start）不绑定工作区：root 可以为空，条目按 ws === '' 的全局桶匹配。
        const global = isGlobalEvent(event);
        if (!global && !dir) return {ran: 0};
        if (deps.settings.lifecycleHooksEnabled === false) return {ran: 0, skipped: 'disabled'};
        const key = global ? '' : deps.sessionPathKey(dir);
        // 事件兼容：老数据的 ai-session-start 等同 session-start
        const matchesEvent = (e: any) => e === event || (event === 'session-start' && e === 'ai-session-start');
        let list = (Array.isArray(deps.settings.lifecycleHooks) ? deps.settings.lifecycleHooks : [])
            .filter((e) => e && e.enabled !== false && String(e.ws || '') === key && matchesEvent(e.event));
        // 工具级事件：按工具名匹配器过滤（空匹配器 = 匹配全部工具）
        if (isToolEvent(event)) {
            list = list.filter((e) => toolMatches(e, toolName));
        }
        if (!list.length) return {ran: 0};
        // 重入护栏按「事件 + 工作区」分键；工具级事件把工具名也带上，
        // 避免同工作区不同工具的钩子互相阻塞
        const guard = event + '\u0000' + key + (isToolEvent(event) ? '\u0000' + String(toolName || '') : '');
        if (runningByWs.has(guard)) {
            deps.activityLog.log('lifecycle.run', dir, {skipped: 'already-running', event, tool: toolName || ''}, {noRel: true});
            return {ran: 0, skipped: 'running'};
        }
        runningByWs.add(guard);
        if (typeof onWillRun === 'function') {
            // 即将真实执行：先给宿主同步挂点（提示失败不影响钩子执行）
            try { onWillRun(list); } catch (e) { /* 尽力而为路径：提示失败不影响执行 */ }
        }
        try {
            // 顺序执行：列表序即依赖序；单条失败不阻断后续与宿主流程
            const results: any[] = [];
            for (const entry of list) {
                let result: any = null;
                let error = '';
                try {
                    result = await deps.backend.AIRunShellCommand(
                        entry.command, dir, entry.timeoutMs, 'lifecycle-' + entry.id, '');
                } catch (e) {
                    error = String(((e as Error)?.message) || e) || '执行失败';
                }
                entry.lastRunAt = Date.now();
                entry.lastCode = result ? result.code : null;
                results.push({entry, result, error});
            }
            deps.applySettings(); // 回填 lastRunAt / lastCode（随设置落 localStorage）
            const failed = results.filter((r: any) => r.error || !r.result || r.result.timedOut || r.result.code !== 0).length;
            deps.activityLog.log('lifecycle.run', dir,
                {event, tool: toolName || '', total: results.length, failed,
                 aiCount: results.filter((r: any) => r.entry.origin === 'ai').length},
                {noRel: true});
            deps.addMessage({
                kind: failed ? 'error' : 'success',
                title: global
                    ? '生命周期执行完成（' + eventLabel(event) + '）'
                    : '生命周期执行完成（' + (event === LIFECYCLE_HOOK_EVENT ? '' : eventLabel(event) + ' · ') + wsDisplayName(dir) + '）',
                body: summarizeLifecycleHookRuns(results),
            }, {toast: failed > 0});
            return {ran: results.length, failed};
        } finally {
            runningByWs.delete(guard);
        }
    }

    // 通用入口：main.js 把全部事件都经此挂到 ai-panel / 工作区生命周期
    function runForEvent(root: any, event: any, toolName: any) {
        return runEntries(root, event, toolName);
    }

    // 打开工作区（openFolderWorkspace 挂点：对话框 / 启动恢复 / AI open_folder 全走这里）
    function runForWorkspace(dir: any) {
        return runEntries(dir, LIFECYCLE_HOOK_EVENT);
    }

    // 软件启动（全局，不绑定工作区）：主窗口首次启动时由宿主调一次。
    // 进程级去重由 Go 绑定 AppStartMarked 兜底（多窗口只跑一次）：缺绑定时退回本窗口直接跑。
    function runForAppStart() {
        return runEntries('', 'app-start');
    }
    async function runForAppStartOnce() {
        const mark = (deps.backend as any) && (deps.backend as any).AppStartMarked;
        if (typeof mark === 'function') {
            try {
                if (!(await mark())) return {ran: 0, skipped: 'already-started'};
            } catch (e) {
                // 忽略原因：去重账本读不到时按首次处理——宁可多跑一次也不漏跑
            }
        }
        return runForAppStart();
    }

    // 关闭工作区（closeFolder 显式关闭 + openFolderWorkspace 切走旧目录）。fire-and-forget：
    // 宿主流程不等它；应用整体退出没有可靠的等待窗口，close 条目可能被杀（方案 §6 已注明）。
    function runForWorkspaceClose(dir: any) {
        return runEntries(dir, 'workspace-close');
    }

    // AI 会话开始（ai-panel 空会话首轮流注入点）：起轮前 await，跑完才发首轮请求——
    // 「开始前」语义要求阻塞；每条自带超时上限，失败不阻塞起轮。控制器内部已兜错，
    // 调用方（ai-panel）另有 try/catch 双保险。onWillRun 仅在确实有 session-start 条目要跑时
    // 回调（ai-panel 用它闪「正在执行钩子」提示，见 runEntries 注释）。
    function runForAISessionStart(ws: any, onWillRun: any) {
        return runEntries(ws, 'session-start', '', onWillRun);
    }

    return {runForEvent, runForWorkspace, runForWorkspaceClose, runForAISessionStart, runOnceForEntry,
        runForAppStart, runForAppStartOnce, handleAppAction};
}
