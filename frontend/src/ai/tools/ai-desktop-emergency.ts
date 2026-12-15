// ai-desktop-emergency.ts：桌面执行器被急停/异常停止时的会话收尾与通知。
//
// 触发源：Go 侧 windows MCP server 快照变成 failed + reason=desktop-worker-stopped
// （用户按 Ctrl+Alt+F10 急停由宿主急停钩子写入 lastError；Worker 自身急停/异常退出写入通用文案）。
// 处理内容：
//   ① 立即退出本窗口仍在控制模式的会话（不等 10 秒心跳周期）；
//   ② 给该会话投递应用消息通知（deliverAgentNotice：忙则排队、闲则唤醒，消息折叠进对话）；
//   ③ 状态栏 flash + 消息中心 / 桌面通知（notifyDesktop，带 sessionId 可点击回到会话）。
//
// 同一份停止态快照会被 mcp-status-changed 与 mcp-tools-changed 各推一次、后续工具变更也可能再推，
// 因此按「进入 stopped 态」去重，恢复（standby/connected 等）后再清标记。

export type DesktopEmergencyNotice = {
    kind: string;
    label: string;
    content: string;
    urgent: boolean;
};

export type AIDesktopEmergencyDeps = {
    /** 本窗口仍在控制模式里的会话 id（desktopMod.snapshot().sessions）。 */
    liveSessionIds: () => string[];
    sessionById: (id: string) => any;
    /** 退出控制模式并通知后端释放（releaseDesktopControl）。 */
    release: (session: any) => any;
    /** 给会话投递应用消息 / 通知（deliverAgentNotice）。 */
    notifySession: (session: any, notice: DesktopEmergencyNotice) => any;
    notifyDesktop: (options: any) => void;
    flash: (text: string, isError?: boolean) => void;
};

export function desktopEmergencyNotice(byHotkey: boolean): DesktopEmergencyNotice {
    const trigger = byHotkey ? '用户按 Ctrl+Alt+F10 急停' : '执行器已停止';
    return {
        kind: 'desktop-emergency',
        label: '桌面控制 · ' + trigger,
        content: '［桌面控制 · ' + trigger + '］' +
            '桌面控制已被中止：已退出控制模式、撤下桌面工具，桌面执行器处于停止状态（需显式重启才能恢复）。' +
            '立即停止一切桌面操作，不要重试或重放桌面工具；先用一句话向用户说明当前进度与哪些操作结果未知，' +
            '等待用户确认后，再决定是否调用 app_control 的 desktop_worker {action:"restart"} 并重新进入控制模式。',
        urgent: true,
    };
}

export function desktopEmergencySummary(byHotkey: boolean) {
    if (byHotkey) {
        return {
            title: '桌面控制已急停（Ctrl+Alt+F10）',
            body: '已退出控制模式并撤下桌面工具；使用中的会话已收到停止通知。恢复需重启执行器并重新进入控制模式。',
            flashText: '已按 Ctrl+Alt+F10 紧急停止桌面控制：已退出控制模式并通知会话',
        };
    }
    return {
        title: '桌面控制已中断',
        body: '桌面执行器已停止：已退出控制模式并撤下桌面工具；使用中的会话已收到停止通知。恢复需重启执行器并重新进入控制模式。',
        flashText: '桌面执行器已停止：已退出控制模式并通知会话',
    };
}

export function createDesktopEmergencyNotifier(deps: AIDesktopEmergencyDeps) {
    let handled = false;

    function handleSnapshot(snapshot: any): boolean {
        const servers = snapshot && Array.isArray(snapshot.servers) ? snapshot.servers : [];
        const server = servers.find((s: any) => s && s.name === 'windows') || null;
        if (!server || server.reason !== 'desktop-worker-stopped') {
            handled = false;
            return false;
        }
        if (handled) return false;
        handled = true;
        const byHotkey = /Ctrl\+Alt\+F10/.test(String(server.lastError || ''));
        const ids = deps.liveSessionIds();
        if (!ids.length) return false; // 不是本窗口在控制：由持有控制会话的窗口收尾，不重复通知
        for (const id of ids) {
            const session = deps.sessionById(id);
            deps.release(session || {id});
            if (!session) continue;
            try {
                deps.notifySession(session, desktopEmergencyNotice(byHotkey));
            } catch (e) {
                console.warn('桌面急停通知投递失败', e);
            }
        }
        const summary = desktopEmergencySummary(byHotkey);
        deps.flash(summary.flashText, false);
        deps.notifyDesktop({kind: 'info', title: summary.title, body: summary.body, sessionId: ids[0] || ''});
        return true;
    }

    return {handleSnapshot};
}
