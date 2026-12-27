// ai-interrupt-banner.ts：中断回合横幅（AP-4 自 ai-panel.js 拆出）——
// 重建脚本 / 任务管理器强杀进程时，在飞的回合没有收尾路径：会话 meta 的 turnInFlight 残留，
// JSONL 停在「工具已执行完 / 用户消息已落盘」。横幅把这件事告诉用户并给一键续跑，
// 不再是「莫名停止」。横幅本身不落盘（JSONL 历史保持追加式真源），显隐走会话内存态
// `_interruptNotice`；检测到残留标记即清持久标记（本次启动只提示一次）。
// 边界：「继续回合」的收口（忙判定 / 重绘 / 失败提示的 flash）留宿主 resumeInterruptedTurn，
// 由部署方经 deps 注入回调——那里是用户可见失败的唯一出口，审计测试按 ai-panel.js 源码锚定。
import {appendCompactPause} from './ai-compact-pause.ts';
import {iconSvg} from '../../core/icons.ts';

type InterruptSession = {
    _stub?: boolean;
    turnInFlight?: boolean;
    _interruptNotice?: boolean;
};
type AIInterruptBannerDeps = {
    compact?: Parameters<typeof appendCompactPause>[2];
    persistSessions: () => void;
    resumeInterruptedTurn: (session: InterruptSession) => void | Promise<void>;
};

// 续跑发给模型的话：不重复已完成的工作，从中断处接着做。
export const AI_INTERRUPT_RESUME_PROMPT = '（上一回合因应用被强制退出而中断，工具结果已保留在历史里。）' +
    '请从中断处继续，不要重复已完成的工作；如任务实际上已经完成，简要汇报结果即可。';

/**
 * deps
 */
export function createAIInterruptBanner(deps: AIInterruptBannerDeps) {
    /**
     * 消息区宿主
     * 目标会话
     */
    function appendInterruptedTurnNotice(host: HTMLElement | null, session: InterruptSession | null): void {
        if (!session || session._stub) return;
        if (host && deps.compact && !session.turnInFlight) appendCompactPause(host, session, deps.compact);
        if (!session.turnInFlight) {
            renderInterruptedTurnNotice(host, session);
            return;
        }
        // 检测到即清持久标记（本次启动只提示一次；再次强杀会有新一轮的标记）。
        // 横幅的继续显隐走 _interruptNotice 内存态：续跑 / 忽略 / 新起轮都会收掉它。
        session.turnInFlight = false;
        session._interruptNotice = true;
        deps.persistSessions();
        renderInterruptedTurnNotice(host, session);
    }

    /**
     * 消息区宿主
     * 目标会话
     */
    function renderInterruptedTurnNotice(host: HTMLElement | null, session: InterruptSession | null): void {
        if (!host || !session || !session._interruptNotice) return;
        const bar = document.createElement('div');
        bar.className = 'ai-interrupt-bar';
        const icon = document.createElement('span');
        icon.className = 'ai-interrupt-icon';
        icon.innerHTML = iconSvg('warn', 14);
        const text = document.createElement('span');
        text.className = 'ai-interrupt-text';
        text.textContent = '上次应用被强制关闭，这个会话的回合中断在这里。';
        const resume = document.createElement('button');
        resume.type = 'button';
        resume.className = 'ai-interrupt-resume';
        resume.textContent = '继续回合';
        resume.dataset.tip = '按历史里的工具结果接着做，不重复已完成的工作';
        resume.addEventListener('click', () => { void deps.resumeInterruptedTurn(session); });
        const dismiss = document.createElement('button');
        dismiss.type = 'button';
        dismiss.className = 'ai-interrupt-dismiss';
        dismiss.setAttribute('aria-label', '忽略');
        dismiss.innerHTML = iconSvg('close', 12);
        dismiss.addEventListener('click', () => {
            session._interruptNotice = false;
            bar.remove();
        });
        bar.append(icon, text, resume, dismiss);
        host.appendChild(bar);
    }

    return {appendInterruptedTurnNotice, renderInterruptedTurnNotice};
}
