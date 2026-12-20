import type {WindowEvents} from './windows/window-lifetime.ts';
// shell/terminal-events.ts：终端相关的窗口 / App 事件订阅。
//
// 从 main.ts 的 `if (rt) {…}` 大块里拆出的内聚一组：term-out / term-exit /
// term-popout-closed 都只碰 terminal 域与 AI 面板的通知入口，与浏览器、拖放、
// 工作区事件无关。拆出的目的是让「终端事件怎么路由」有一个可读、可测的位置。
//
// 约定：deps 全部延迟求值（terminalUI / aiPanel 在组合根里可能晚于本模块创建）。
export interface TerminalEventsDeps {
    appEvents: any;
    getTerminalMod: () => any;
    getTerminalUI: () => any;
    getAiPanel: () => any;
    logFrontend: (level: string, msg: string) => void;
    getWindowName: () => string;
    toggleTerminalPanel: (open?: boolean) => void;
}

export function subscribeTerminalEvents(deps: TerminalEventsDeps): void {
    deps.appEvents.onWindowOrBroadcast('term-out', (data: any) => {
        // 走 terminal 域的统一入口：session 未注册时先缓冲（Go 在 TermCreate 返回前就开始推输出），
        // attachTermSession 注册后按序回放，首屏 banner 不再被丢
        deps.getTerminalMod().writeTermOut(data);
    });

    deps.appEvents.onWindowOrBroadcast('term-exit', (data: any) => {
        const terminalUI = deps.getTerminalUI();
        const s = terminalUI.sessions.get(data.id);
        deps.getTerminalMod().noteTermExit(data.id, Number(data.code), Number(data.end), data.tailIncomplete === true);
        // AI 创建的终端 shell 退出：经会话信箱唤醒发起会话（用户自己开的终端不投递）。
        // aiPanel 在此处尚未赋值也没关系——事件只会触发在应用起来之后。
        const aiPanel = deps.getAiPanel();
        if (s && s.aiSessionId && aiPanel && typeof aiPanel.notifyAITerminalExit === 'function') {
            try { aiPanel.notifyAITerminalExit(s.aiSessionId, data.id, Number(data.code)); }
            catch (e) {} // 尽力而为路径：唤醒失败不影响终端 UI 的退出标记
        }
    });

    // 终端独立窗口关闭：Go 指定了交还目标窗口，只有目标窗口接（避免多个主窗口抢）。
    // 已退出/明确关闭的会话只释放收据，不接回页签。
    deps.appEvents.onApp('term-popout-closed', async (data: any) => {
        const d = data || {};
        const self = deps.getWindowName();
        deps.logFrontend('info', '[term-popout] 收到交还事件 id=' + (d.id || '') + ' target=' + (d.target || '') + ' self=' + self);
        if (!d.id || d.target !== self) return;
        if (d.status === 'ended') { deps.getTerminalMod().forgetClosedPopout(d.id); return; }
        try {
            if (deps.getTerminalUI().sessions.has(d.id)) {
                if (await deps.getTerminalMod().redockEarly(d.id, d.shell || '')) deps.toggleTerminalPanel(true);
                return;
            }
            await deps.getTerminalMod().attachResumedTermSession(d.id, d.shell || '');
            deps.toggleTerminalPanel(true);
            deps.logFrontend('info', '[term-popout] 会话已接回：' + d.id);
        } catch (e) {
            deps.logFrontend('error', '[term-popout] 接回失败：' + ((((e as any) && ((e as any).stack || (e as any).message))) || e));
        }
    });
}

/** 命令表在 terminalUI 创建完成后才可读，不能在窗口订阅时提前取值。 */
export function subscribeCommandEvents(appEvents: WindowEvents, handlers: {
    readonly output: ReadonlyMap<string, (stream: string, data: string) => void>;
    readonly exit: Map<string, (code: number) => void>;
}) {
    appEvents.onWindowOrBroadcast('cmd-out', payload => {
        handlers.output.get(payload.id)?.(payload.stream, payload.data);
    });
    appEvents.onWindowOrBroadcast('cmd-exit', payload => {
        const finish = handlers.exit.get(payload.id);
        if (!finish) return;
        handlers.exit.delete(payload.id);
        finish(Number(payload.code));
    });
}
