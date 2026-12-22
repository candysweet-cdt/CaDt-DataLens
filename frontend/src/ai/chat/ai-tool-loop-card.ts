// ai-tool-loop-card.ts：工具循环「被拦之后」的收尾（节流 → 二级封顶 → 接管卡）。
//
// 为什么单独一个模块：ai-panel.ts 是存量超线文件（只减不增），而这段是**新交互面**
// （接管卡的阶梯、按会话唯一、超时/失败的结算口径）。宿主只把能力作为 deps 交进来，
// 这个模块不碰 DOM、不改会话对象——所有副作用都经注入的函数出口。
//
// 阶梯（被拦次数 = `hit.blockedCount`，探测不计）：
//   1  → 投一次 urgent 应用消息（完整指引），失败态另发一条桌面通知
//   2  → 不再投（只更新 tool 文本里的次数）——治「每圈一条通知」把上下文推向溢出
//   3+ → 弹接管卡（停止本轮 / 继续观察），并 await 它
//
// 三条结局口径不同（作者定）：
//   · 用户点「停止本轮」  → 停轮，**不**标失败
//   · 超时（没人答）      → 停轮 + 桌面通知 + 会话列表红点（force 写口）
//   · 「继续观察」        → 关卡 + 被拦计数归零，**没有定时器**，再攒 3 次才重弹
//
// 卡的时序跟 `config.askTimeout` 走：>0 显示「N s后自动停止本轮」并起 timer；
// =0 时既不传 meta 也不传 timeoutSec（无底注、无 timer）——工具调用本身就是阻塞点，
// 「一直等」在这里成立（本轮真的停在这张卡上）。
import {
    toolFailureGiveupText,
    toolFailureScope,
    toolFailureToastText,
    toolFailureToolResultText,
    toolRepeatResultNotice,
    toolRepeatResultText,
} from './ai-tool-failure-guard.ts';

type Dict = Record<string, any>;
type TakeoverOutcome = {value?: unknown; source?: string; reason?: string};

export type ToolLoopCardDeps = {
    /** 系统接管宿主（core/ai-system-takeover.ts）：request() 返回 {key, done}。 */
    takeover: {request: (spec: Dict) => {done: Promise<TakeoverOutcome>}};
    /** 超时秒数（实时读设置里的「提问超时」；0 = 不限时）。 */
    askTimeout: () => number;
    notifyDesktop: (options: {kind: string; title: string; body: string; sessionId?: string}) => void;
    /** 用户是否正看着这个会话（决定要不要补桌面通知）。 */
    isViewing: (session: any) => boolean;
    note: (sessionId: string, text: string, isError?: boolean) => void;
    /** 失败标记：session.unread='error'（force 写口，绕过「正在看就不标」的抑制）。 */
    markFailed: (session: any) => void;
    /** 停止该会话的流（内部会顺带 cancelBySession 收掉这张卡）。 */
    stopStream: (sessionId: string) => void;
    /** 工具熔断 guard 的「继续观察」归零入口。 */
    resetBlocked: (sessionId: string) => void;
    /** 应用消息投递（子代理隔离在 handleBlocked 里先判掉；缺省则只回 tool 文本）。 */
    deliverNotice: (session: any, notice: Dict) => void;
};

export type ToolLoopCardHost = {
    /** 拦截命中后的收尾：按 blockedCount 分级；第 3 次起 await 卡。 */
    handleBlocked: (name: any, args: any, sessionId: any, ctx: any, hit: Dict) => Promise<void>;
    /** 拦下时回给模型的极简 tool 文本（第 3 次起补一句「请结束本轮」）。 */
    blockText: (hit: Dict) => string;
};

export function createToolLoopCardHost(deps: ToolLoopCardDeps): ToolLoopCardHost {
    // 一个会话同一时刻只允许一张卡：工具批次走 Promise.all 并发，两个只读工具可能同时
    // 命中第 3 次被拦。key 按会话唯一，第二次命中直接等第一张的结果——否则 pick 只显示
    // 优先级最高的那张，隐藏那张的 timer 照走，会在用户答第一张时超时把本轮停掉。
    const cards = new Map<string, Promise<TakeoverOutcome | null>>();

    function cardDetail(name: any, args: any, hit: Dict): string {
        const scope = toolFailureScope(name, args);
        if (hit.kind === 'failure') {
            if (String(name) === 'run_command') {
                return scope + ' · 同一条命令已连续 ' + hit.count + ' 次同一类失败（' + (hit.lastSig || '未知错误')
                    + '）。只拦这一条命令，换别的命令不受影响；先看报错原文再决定下一步。';
            }
            return scope + ' · 已连续 ' + hit.count + ' 次同一类失败（' + (hit.lastSig || '未知错误')
                + '）。换参数、换路径通常也绕不过去，先确认目标是否存在、是否在工作区范围内。';
        }
        return scope + ' · 同一参数已调用 ' + hit.count + ' 次，结果没有任何变化。继续调用不会得到新信息。';
    }

    function requestCard(session: any, name: any, args: any, hit: Dict): Promise<TakeoverOutcome | null> {
        const key = 'toolloop:' + String(session && session.id);
        const live = cards.get(key);
        if (live) return live;
        const timeoutSec = Math.max(0, Number(deps.askTimeout()) || 0);
        let done: Promise<TakeoverOutcome>;
        try {
            done = deps.takeover.request({
                key,
                kind: 'tool-loop',
                sessionId: session && session.id,
                priority: 100,   // 与思考循环同级；两者互斥（一个流内、一个轮间）
                title: hit.kind === 'failure' ? '检测到重复失败' : '检测到重复工具调用',
                detail: cardDetail(name, args, hit),
                // 有超时才显示底注；0 时不传（卡上不显示底注，本轮一直等用户选）
                meta: timeoutSec > 0 ? timeoutSec + ' s后自动停止本轮' : undefined,
                actions: [
                    {value: 'stop', label: '停止本轮', default: true, tone: 'danger'},
                    {value: 'continue', label: '继续观察', tone: 'primary'},
                ],
                timeoutSec: timeoutSec || undefined,
                timeoutValue: 'stop',
            }).done;
        } catch (e) {
            // key 冲突 / 宿主异常：退化成「只回极简文本」，绝不让拦截本身把工具轮搞崩
            return Promise.resolve(null);
        }
        cards.set(key, done);
        const clear = () => { if (cards.get(key) === done) cards.delete(key); };
        done.then(clear, clear);
        // 不在前台时补一条桌面通知：卡在输入区，用户不看这个会话就不知道自己在等确认
        try {
            if (!deps.isViewing(session)) {
                deps.notifyDesktop({
                    kind: 'error',
                    title: '工具循环 · 等待确认',
                    body: (session && session.title || '会话') + ' · 重复调用已暂停，等待你选择「停止本轮 / 继续观察」',
                    sessionId: session && session.id,
                });
            }
        } catch {
            // 桌面通知是尽力而为：发不出去也不影响卡本身（输入区照常接管）
        }
        return done;
    }

    async function awaitCard(session: any, name: any, args: any, hit: Dict): Promise<void> {
        const outcome = await requestCard(session, name, args, hit);
        if (!outcome) return;
        // 并批里两个工具复用同一张卡时，结算副作用只能做一次：否则 note 会写两条、
        // AIStop / cancelPendingAsks 会被多跑一遍。结算对象是同一个，用它自带标记即可。
        if ((outcome as Dict).__toolLoopSettled) return;
        (outcome as Dict).__toolLoopSettled = true;
        const sessionId = String(session && session.id);
        if (outcome.source === 'cancelled') {
            // 轮已被停止 / 切换：不做任何结算（别把 stopStream 打到已结束的轮上）
            return;
        }
        if (outcome.value === 'continue') {
            deps.resetBlocked(sessionId);
            deps.note(sessionId, '工具循环：已继续观察（再连续被拦 3 次才会再次提示）');
            return;
        }
        if (outcome.source === 'timeout') {
            // 超时 = 没人处理，算失败：列表红点 + 桌面通知（用户主动停的不标失败）
            try {
                deps.markFailed(session);
            } catch {
                // 失败标记写不进去也不能拦住停轮：红点是"回头还能看见"，停轮是当务之急
            }
            deps.note(sessionId, '工具循环：等待超时，已停止本轮', true);
            try {
                deps.notifyDesktop({
                    kind: 'error',
                    title: '工具循环：超时已停止本轮',
                    body: (session && session.title || '会话') + ' · 长时间未确认，已自动停止本轮',
                    sessionId,
                });
            } catch {
                // 超时通知是尽力而为：发不出去仍要停轮
            }
            deps.stopStream(sessionId);
            return;
        }
        // 用户点「停止本轮」：只是停轮，不算失败（所以 note 不用红字）
        deps.note(sessionId, '工具循环：已停止本轮', false);
        deps.stopStream(sessionId);
    }

    async function handleBlocked(name: any, args: any, sessionId: any, ctx: any, hit: Dict): Promise<void> {
        // 子代理不投主会话信箱、也不弹卡（没人会答，超时等于白等），只回极简 tool 结果。
        const stream = ctx && ctx.stream;
        // 轮已停 / 已收尾（并批里另一个工具刚把轮停掉，或用户按了停止）：不再挂卡——
        // 挂上去也会超时，而超时分支的 stopStream 会打到已结束的轮上（重复 AIStop / 取消提问）。
        if (stream && (stream.stopped || stream.finished)) return;
        if (!sessionId || Number(ctx && ctx.agentDepth) > 0) return;
        const session = ctx && ctx.session;
        if (hit.blockedCount <= 1) {
            if (hit.kind === 'failure') {
                deps.deliverNotice(session, {
                    kind: 'tool-failure',
                    label: '工具熔断 · ' + name,
                    content: toolFailureGiveupText(name, args, {count: hit.count, sig: hit.lastSig || ''} as any),
                    urgent: true,
                });
                try {
                    deps.notifyDesktop({
                        kind: 'error',
                        title: '工具熔断 · ' + name,
                        body: toolFailureToastText(name, args, {count: hit.count} as any),
                        sessionId,
                    });
                } catch {
                    // 熔断 toast 是尽力而为：投递失败不影响拦截本身
                }
            } else {
                deps.deliverNotice(session, toolRepeatResultNotice(name, hit.count, hit.failed));
            }
        }
        if (hit.blockedCount >= 3) await awaitCard(session, name, args, hit);
    }

    function blockText(hit: Dict): string {
        const base = hit.kind === 'failure'
            ? toolFailureToolResultText()
            : toolRepeatResultText(hit.kind, hit.count);
        if (hit.blockedCount >= 3) {
            return base + '（这是第 ' + hit.blockedCount + ' 次被拦截：本轮已无法通过该调用取得新信息，请结束本轮并向用户说明卡点。）';
        }
        if (hit.blockedCount === 2) {
            // 第 2 次被拦没有再投应用消息，必须在这里补一句，否则模型只看到「结果相同」的次数，
            // 不知道已经逼近弹卡（§2.12 阶梯：1 通知 / 2 静默 / 3 弹卡）。
            return base + '（第 2 次被拦截：再用相同参数调用 1 次将弹出确认卡。）';
        }
        return base;
    }

    return {handleBlocked, blockText};
}
