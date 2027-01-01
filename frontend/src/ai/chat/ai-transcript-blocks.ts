// ai-transcript-blocks.ts：一轮对话的块级渲染（轮次外壳 + 压缩摘要卡）。
//
// 架构评估提交 6（原 ai-panel.js:3522-3640 + 4172-4211 + 4391-4564，约 333 行）。
//
// 「块」指的是比单条消息大的单位：**一轮**（user + 过程折叠 + 最终回答 + 改动汇总卡）
// 与**压缩摘要卡**（常驻消息流顶部）。单条消息的渲染仍在 ai-message-render.ts。
//
// 边界（为什么 renderProcessThinking 没搬）：它依赖 renderThinkBody → enhanceAICodeBlocks / resolveAIImages 整链
// （图片解析、代码高亮、文件引用增强），那是「消息内容增强」域，不是「块」域。搬块的时候把整条链一起拖进来只会让模块失焦，
// 所以它留在宿主、经 deps 注入。
//
// 四条语义（改动按行为变化评审）：
//   ① 折叠头**一轮只出一个**（落在第一个真正渲染出来的 items 段上），续段只出无头 body；段号不进 key——否则一轮会被切成好几个开关；
//   ② 轮次结束后丢弃「处理中点过折叠条」的记忆，回到完成后的默认值；
//   ③ 折叠开合要**锚定**：量锚点在视口的位置，开合后把滚动位置补偿回去（否则正在看的那行被顶走）；量不到布局（后台宿主 display:none）就跳过，不许乱跳；
//   ④ 已答的提问卡**不切段**（切段会把一条折叠流劈成「body｜卡｜body」，展开时过程被打断，作者裁定）；只有插话（steer）与
//      留痕分隔线（模型切换 / 应急收缩）切段——它们是给用户看的轮间标志，被过程折叠藏起来就表现为「提示消失」
//      （实测：切换模型后留痕落在上一轮的折叠体里，「已停止」横幅一收，提示就看不见了）。
import {MEMORY_ARCHIVE_BASE, SIDECAR_ARCHIVE_BASE} from '../session/ai-history-locator.ts';
import {isShortcutMessage} from '../session/session-outline.ts';
import {isChatSession} from '../session/ai-session-scope.ts';
import {aiFormatDuration} from '../core/ai-constants.ts';
import {iconSvg} from '../../core/icons.ts';
import {createButton} from '../../core/ui/public.ts';
import {turnDurationMs} from '../panel/pure-imports.ts';
import {groupTurns, turnStartMs} from '../panel/pure-metrics.ts';
import {quoteStepSummary} from './ai-step-trace.ts';
import {isAgentPost,projectAgentDialogues} from './ai-agent-dialogue.ts';
import {anchorScrollDelta} from './ai-scroll-follow.ts';
import {shouldEnsureBody, turnProcessDefaultExpanded} from './ai-always-collapse.ts';
import {aiTextOf} from '../core/ai-constants.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';

type SessionLike = any;
type GroupLike = any;
type ItemLike = {message: any; index: number};

export type AITranscriptBlocksDeps = {
    /** 宿主界面重绘出口（D 类共享端口）：本模块用 renderMessages / renderMarkdown。 */
    ui: AIUiPort;
    /**
     * 块级渲染成品（**一端口三项**，不是三个平铺回调）：它们都是「把某个块画出来」的
     * 现成实现，本模块只决定「画哪些、画在哪、开合怎么记」。
     */
    blocks: {
        /** 渲染单条消息到指定容器（ai-message-render.ts 的成品）。 */
        message: (message: unknown, index: number, session: SessionLike, parent: Element, options?: unknown) => void;
        /** 过程折叠里的思考链块（依赖消息内容增强链，留在宿主）。 */
        thinking: (message: unknown, index: number, session?: SessionLike) => Node;
        /** 改动汇总卡（ai-changes-ui.ts 的成品）。 */
        changesSummary: (message: unknown, session: SessionLike) => Node;
    };
    /** 消息区宿主（多宿主：主面板 / 支线标签页）。 */
    msgHost: () => Element | null;
    /** 会话当前在跑的流（没有则 null；本模块只读「有没有」与 assistant/startedAt 两个标记）。 */
    streamOf: (sessionId: string) => {assistant?: unknown; startedAt?: number} | null;
    /** 面板当前查看的会话（思考体的 key 用它的 id）。 */
    currentSession: () => SessionLike | null;
    /** 实时设置（折叠偏好 + 过程步骤样式；别的键本模块不读）。 */
    settings: {aiShowThinking?: boolean; aiAlwaysCollapse?: boolean; aiToolChainStyle?: string};
    /** 思考体折叠记忆（宿主持有：别处也读）。 */
    thinkFoldState: Map<string, unknown>;
    /**
     * 程序化滚动后同步「上一次滚动位置」基准 + 清手势/连缩判定。
     * 收成一个方法而不是把 scrollLastTop / scrollGesture / shrinkBurst 传进来：
     * 那三个属于滚动跟随域，本模块只是「通知它我刚动过」。
     */
    noteProgrammaticScroll: (host: Element, scrollTop: number) => void;
    /** 侧车归档分页态（宿主域：读回逻辑不在这里）。 */
    sidecarStateOf: (sessionId: string) => {
        /** 已读回的侧车消息（按页追加）。 */
        messages: unknown[];
        /** 侧车里的总条数（分页入口据此显示「另有 N 条」并算剩余）。 */
        total: number;
        loading?: boolean;
        /** 读回失败的文案（渲染成红字说明）。 */
        error?: string;
    } | null;
    /**
     * 打开当前会话的压缩摘要（只读标签页；宿主注入）。
     * DSH 口径：摘要不在消息流里铺开，点压缩标记行按需查看。
     */
    openCompactSummary: (session: SessionLike) => void;
    /**
     * 把侧车归档**整段**读回（逐页读到读完，宿主域）。
     * 压缩前的原文要像普通消息一样重放出来，不能停在「点展开、再点更多」的占位态。
     */
    fillArchivedSidecar: (session: SessionLike, retry?: boolean) => void;
};

// 工具摘要来自 quoteStepSummary。保留按钮的完整纯文本名称，只突出失败次数。
function renderStepSummary(node: HTMLElement, text: string) {
    const failure = /\d+ 次失败/.exec(text);
    if (!failure) {
        node.textContent = text;
        return;
    }
    const count = document.createElement('span');
    count.className = 'ai-step-failure';
    count.textContent = failure[0];
    node.append(text.slice(0, failure.index), count, text.slice(failure.index + failure[0].length));
}

/**
 * 过程体里的一项属于哪一类（决定它进不进步骤链）：
 *  'step'  工具行 / 没正文的助手项（思考、流式占位、空回合）——过程里的「一步」，进链；
 *  'prose' 有正文的中间回复 / 提问卡——叙述与交互卡，留在链外**并切断链条**。
 *
 * 引用块之间是**独立**的（作者 2026-12-19）：中间回复是叙述，必须留在链外把引用块切开，
 * 每个连续步骤组各自成为一个可折叠的引用块；不能把叙述裹进竖线里。
 * 助手项的思考行不跟正文走：有正文的助手项其思考仍作为「一步」留在它所属的引用块里
 * （ensureBody 里拆出来渲染），正文单独渲染在链外。
 * 为什么空回合也算 step：不思考的模型每个工具轮多一条空 assistant，不算步骤会把链条切碎。
 */
export function processItemKind(message: any): 'step' | 'prose' {
    if (!message) return 'prose';
    // 隐藏的机械注入（.msg-silent → display:none：待办检查 / 轮次提醒等 silent、systemNote）
    // 不是可见的叙述，不能把步骤竖线切成几截——留在链内当隐藏节点，竖线保持连续。
    // 与 ai-message-render 的 .msg-silent 口径一致：model-switch / slim-note 走留痕分隔线，不在此列。
    if (message.silent || (message.systemNote && message.kind !== 'model-switch' && message.kind !== 'slim-note')) return 'step';
    if (message.role === 'tool') return message.ask ? 'prose' : 'step';
    // 应用消息分两种，判定不能只看 message.app：
    //   ① 用户自己发起的快捷操作（Git 快捷操作 / 维护大纲等，isShortcutMessage 与滑轨同源）——
    //      是用户轮次，照旧切段、不进步骤链（作者 2026-12-19：这类不能收）；
    //   ② 其余自动注入的应用消息（后台命令结束 / 会话投递 / 定时任务 / 截图等）——过程里的一步，
    //      连带上截图 / 视频的一起收进竖线（媒体块仍留在行内，不压成单行文字）。
    if (message.role === 'user' && message.app) {
        // 代理之间的指令和回报独立成段，避免被工具步骤的单行摘要吞掉。
        if (isAgentPost(message.app) || isShortcutMessage(message)) return 'prose';
        return 'step';
    }
    if (message.role !== 'assistant') return 'prose';
    // 有正文 = 中间回复（给人读的叙述，留在引用块外）；空白正文仍算步骤。
    return aiTextOf(message.content).trim() ? 'prose' : 'step';
}

/** 引用块内部滚动的淡出遮罩状态：按当前滚动位置决定上/下边缘是否淡出。 */
export function resolveStepBlockScrollMask(clientHeight: number, scrollHeight: number, scrollTop: number): 'none' | 'top' | 'bottom' | 'both' {
    const maxScrollTop = Math.max(0, Number(scrollHeight) - Number(clientHeight));
    if (maxScrollTop <= 1) return 'none';
    const showTop = Number(scrollTop) > 1;
    const showBottom = Number(scrollTop) < maxScrollTop - 1;
    if (showTop && showBottom) return 'both';
    if (showTop) return 'top';
    if (showBottom) return 'bottom';
    return 'none';
}

export function createAITranscriptBlocks(deps: AITranscriptBlocksDeps) {
    // ---- 模块自持状态（宿主不再持有）----
    function remember<T>(map: Map<string,T>, key: string, value: T) {
        map.delete(key);
        map.set(key, value);
        if (map.size > 4096) map.delete(map.keys().next().value!);
    }
    const processFoldState = new Map<string, boolean>();   // 轮次折叠开合记忆（中途手动折叠保留到结束后）
    // 引用块内部滚动的跨重绘记忆：流式期间每来一批消息整轮都会重建，新块体的 scrollTop 归零、
    // 「是否贴底跟随」也回默认值——用户上翻读历史时，每出现一个新元素就被拽走。
    // 块键 = 轮键 + 首个步骤的消息下标（追加只往后走、键不漂移），按它记位置与跟随态。
    const stepBlockScroll = new Map<string, {top: number; follow: boolean}>();

    // 工具消息是否仍在等用户 / 外部事件（审批、回答、后台作业）：
    // 只有这类「组尾是 tool」才真是未完成。工具已执行完的轮次（典型：start_timer
    // 设好后等计时器到点）不该被 processFoldLabel 误标成「未完成」。
    function toolMessageWaiting(message: any) {
        if (!message || message.role !== 'tool') return false;
        if (message.status === 'pending' || message.status === 'running') return true;
        if (message.approval && message.approval.state === 'pending') return true;
        if (message.agent && message.agent.state === 'running') return true;
        if (message.bg && message.bg.state === 'running') return true;
        return false;
    }

    function turnFinalItem(group: GroupLike, turnRunning: boolean) {
        // 组尾是 tool 且仍在流式 / 等审批 / 等回答：本轮确实未完成，最后一条 assistant
        // 的正文与思考必须留在过程时间线里按顺序展示，不能抽出来当「最终回答」排到工具卡后。
        // 工具已执行完则回退找最后的 assistant 作为终项（状态 / 用时），让折叠条显示真实结果。
        const last = group.items[group.items.length - 1];
        if (last && last.message.role === 'tool' && (turnRunning || toolMessageWaiting(last.message))) return null;
        // 回退找最后的 assistant；带工具调用但正文为空的 assistant（工具回合）也算有效终结。
        for (let i = group.items.length - 1; i >= 0; i--) {
            const item = group.items[i];
            if (item.message.kind === 'changes-summary' || item.message.kind === 'turn-review-summary') continue;
            if (item.message.role !== 'assistant') continue;
            const message = item.message;
            // 正文同样按 trim 判空：纯空白正文不是「有内容」，不能靠它把思考轮提拔成最终回答。
            const valid = message.status === 'streaming' || aiTextOf(message.content).trim() || message.status === 'error' ||
                message.status === 'stopped' || message.reasoning || (Array.isArray(message.toolCalls) && message.toolCalls.length);
            return valid ? item : null;
        }
        return null;
    }

    function processFoldLabel(group: GroupLike, finalItem: ItemLike | null, turnRunning: boolean, live: any) {
        const ms = turnRunning && live
            ? Math.max(0, Date.now() - (Number(live.startedAt) || turnStartMs(group)))
            : turnDurationMs(group, finalItem, null);
        const duration = ms ? '，用时 ' + aiFormatDuration(ms) : '';
        if (turnRunning) return '处理中' + duration;
        if (!finalItem) return '未完成' + duration;
        if (finalItem.message.status === 'error') return '已失败' + duration;
        if (finalItem.message.status === 'stopped') return '已停止' + duration;
        return '已完成' + duration;
    }

    /** 一轮对话：轮首 user 消息 + 过程折叠（可被插话切段）+ 最终回答 + 改动汇总卡。 */
    function renderTurn(group: GroupLike, session: SessionLike, isLastGroup: boolean, parent: Element | null, extraOptions?: any) {
        const host = parent || deps.msgHost();
        if (!host) return;
        // 一个渲染轮次只配对一次。保留消息原序、下标和归档边界，成功配对的工具回执随提问显示。
        const {notices, paired} = projectAgentDialogues(group);
        const turnOptions = notices.size ? {...extraOptions, agentNotices: notices} : (extraOptions || {});
        // 插入目标与交互宿主分离（M1）：整轮可以先画进 DocumentFragment，折叠头的续段查找
        // 必须指向最终宿主，滚动补偿必须用实际滚动容器——否则 fragment 被插空后点折叠头
        // 找不到任何 .ai-process，连本段都不会切换（加载更早路径的既有缺陷）。
        const foldScope: Element = turnOptions.foldScope || host;
        const scrollHost: Element = turnOptions.scrollHost || (turnOptions.archived ? deps.msgHost() : host) || host;
        const live = deps.streamOf(session.id);
        const turnRunning = !!(live && isLastGroup);
        const finalItem = turnFinalItem(group, turnRunning);
        // 本轮文件改动汇总卡固定在轮次末尾（final answer 之后），不进过程折叠区。
        // 取组内最后一张汇总卡，而不是只认「组内最后一项」——重放的历史数据里
        // 卡片后面可能还跟着收尾消息，硬绑最后一项会让卡片在重开对话后消失。
        let summaryItem: ItemLike | null = null;
        for (let i = group.items.length - 1; i >= 0; i--) {
            if (group.items[i].message.kind === 'changes-summary' || group.items[i].message.kind === 'turn-review-summary') {
                summaryItem = group.items[i];
                break;
            }
        }
        const processAll = (finalItem ? group.items.filter((item: ItemLike) => item !== finalItem) : group.items.slice())
            .filter((item: ItemLike) => !paired.has(item.index) &&
                item.message.kind !== 'changes-summary' && item.message.kind !== 'turn-review-summary');
        const streamingFinal = turnRunning && finalItem && live.assistant === finalItem.message;
        // 最终回答是否有正文可展示（流式/出错/停止都算；纯工具调用的 done 不算）。
        // 正文按 trim 判空：只有 "\n\n" 的思考轮不算「有正文」，否则会抽成一条空白最终回答。
        // 轮次已结束但没有正文（例如停在工具步骤）也要留一条外部节点承载操作栏。
        // 工具请求的 done 不代表整轮结束，仅使用 finishStream 写入的 finishedAt。
        const finalHasBody = !!(finalItem && (aiTextOf(finalItem.message.content).trim() ||
            finalItem.message.status !== 'done' || (!turnRunning && Number(finalItem.message.finishedAt) > 0)));
        // 最终回答的思考链平时挂在「最后一个 items 段」的折叠体里；轮次进行中若最终回答本身
        // 不渲染（纯工具调用、等待终端执行/审批），也必须挂过去，否则思考链会在工具执行期间消失。
        const finalReasoning = !!(finalItem && finalItem.message.reasoning && deps.settings.aiShowThinking !== false &&
            (!turnRunning || !finalHasBody));
        // 仅精简已正常收尾的纯文字聊天。执行过程、等待审批、异常和无正文轮次沿用原展示。
        const simpleChat = isChatSession(session) && !turnRunning && finalHasBody &&
            finalItem?.message.status === 'done' && !finalItem.message.toolCalls?.length &&
            !processAll.length && !summaryItem;
        const duration = turnRunning && live
            ? Math.max(0, Date.now() - (Number(live.startedAt) || turnStartMs(group)))
            : turnDurationMs(group, finalItem, false);
        // 已答（含超时/跳过/取消）提问卡不再切段，直接留在过程流里按时间序渲染：切段会把一条折叠流劈成「body｜卡｜body」，
        // 展开时过程被打断（作者裁定）。卡片随过程一起开合、默认收起——宁可点开看问答，也不要长轮次一直铺开。
        // 只剩插话（steer）与留痕分隔线（model-switch / slim-note）切段：都是用户要看的内容，
        // 整条渲染在折叠区外，不能被过程折叠藏起来。
        // **折叠状态与折叠头仍是轮级唯一的**，续段只出无头 body 容器。
        const segments: Array<{items?: ItemLike[]; steer?: ItemLike; note?: ItemLike}> = [];
        // 轮末留痕（模型切换在下一条用户消息起轮时才落盘，落在上一轮 items 的末尾）：
        // 最终回答被抽到折叠区外单独渲染，若留痕排在它之后，就不能跟其他留痕一起提前画，
        // 否则会插在「本轮用户消息」与「用旧模型生成的回答」之间（实测位置错乱）。
        const trailingNotes: ItemLike[] = [];
        {
            let cur: ItemLike[] = [];
            const flushCur = () => {
                if (cur.length) {
                    segments.push({items: cur});
                    cur = [];
                }
            };
            for (const item of processAll) {
                if (item.message.steer) {
                    flushCur();
                    segments.push({steer: item});
                } else if (item.message.kind === 'model-switch' || item.message.kind === 'slim-note') {
                    flushCur();
                    if (finalItem && item.index > finalItem.index) trailingNotes.push(item);
                    else segments.push({note: item});
                } else {
                    cur.push(item);
                }
            }
            flushCur();
        }
        if (!segments.length) segments.push({items: []});
        // 注入卡（计时器到点 / 定时任务 / 会话投递）本身就是本轮轮首 user 消息，直接渲染全宽卡。
        // 不要再做「整轮外壳 + 过程开关」：外壳会把用户自己的消息一起折叠，且与内部过程条
        // 形成两级折叠（实测后回滚，方案见 docs/finished-plans/turn-fold-redesign.md）。
        if (group.user) deps.blocks.message(group.user, group.startIndex, session, host, turnOptions);
        // 完成后默认收起；但最终回答没有正文时（如工具轮收尾、以工具调用结束），
        // 过程行是唯一信息载体，默认展开以免「全部折叠」看起来没有任何输出。
        // 最终回答的思考链跟随「最后一个 items 段」的折叠体（与完成后收起的设计一致）。
        const lastItemsIndex = segments.reduce((acc: number, seg, idx) => (seg.steer || seg.note ? acc : idx), -1);
        // 折叠状态的 key 只到轮：段号不进 key，否则每段一个开关、一轮被切成好几条。
        const turnFoldKey = session.id + ':' + (group.user ? 'u' + group.user.ts : 'g' + group.startIndex);
        // 段是否有可展示内容（仅末段可能只挂最终回答的思考链）；插话 / 留痕段不进折叠体。
        const segHasBody = (seg: any, segIndex: number) => !seg.steer && !seg.note && (seg.items.length > 0 ||
            (segIndex === lastItemsIndex && !!finalReasoning));
        // 只有「收尾但无正文、也无可展开内容」的那一条退化过程条才允许空 body。
        const segRenderable = (seg: any, segIndex: number) => !seg.steer && !seg.note && (segHasBody(seg, segIndex) ||
            (!simpleChat && segments.length === 1 && !!finalItem && !!duration));
        // 折叠头只出一次：落在第一个真正渲染出来的 items 段上（前面的空段会被跳过）。
        const foldHeadIndex = segments.findIndex((seg, idx) => !seg.steer && !seg.note && segRenderable(seg, idx));
        // 展开/收起时要把同一轮所有段的 body 建起来（每段的 ensureBody 是各自闭包）。
        const segEnsureBody: Array<() => any> = [];
        segments.forEach((seg, segIndex) => {
            if (seg.steer) {
                // 插话始终整条渲染：用户需要确认自己说的话模型看到了。
                deps.blocks.message(seg.steer.message, seg.steer.index, session, host, turnOptions);
                return;
            }
            if (seg.note) {
                // 留痕分隔线（模型切换 / 应急收缩）始终整条渲染：它的价值就是「轮次之间看得见」，
                // 藏进过程折叠体等于没有（实测：切换模型后提示消失）。
                deps.blocks.message(seg.note.message, seg.note.index, session, host, turnOptions);
                return;
            }
            const processItems = seg.items || [];
            const segReasoning = segIndex === lastItemsIndex && !!finalReasoning;
            const hasBody = segHasBody(seg, segIndex);
            if (!segRenderable(seg, segIndex)) return;
            const key = turnFoldKey;
            const isFoldHead = segIndex === foldHeadIndex;
            const fold = document.createElement('div');
            // 只有首个段带折叠头；其余段只是「无头的 body 容器」，与首段共享同一个开合状态，
            // 视觉上仍是一条折叠流被插话隔开（不再逐段吐一条「已完成 · 用时」）。
            fold.className = 'ai-process' + (turnRunning ? ' streaming' : '') + (isFoldHead ? '' : ' cont');
            (fold as HTMLElement).dataset.processKey = key;
            if (turnRunning) (fold as HTMLElement).dataset.processStart = String(Number(live.startedAt) || turnStartMs(group));
            // 中途手动折叠过的状态保留到结束后（作者 2026-12-19：中途能折、折了就一直是折的）：
            // 不再在轮次结束时丢弃「处理中手动碰过」的记忆，否则收尾瞬间会按默认值跳回展开。
            const stored = processFoldState.has(key) ? processFoldState.get(key) : undefined;
            const quoteStyle = deps.settings.aiToolChainStyle === 'quote';
            const expanded = stored !== undefined
                ? stored
                : !simpleChat && turnProcessDefaultExpanded(turnRunning, finalHasBody, deps.settings.aiAlwaysCollapse === true, quoteStyle);
            fold.classList.toggle('collapsed', !expanded);
            let body: HTMLElement | null = null;
            const ensureBody = () => {
                if (body) return body;
                const processBody: HTMLElement = document.createElement('div');
                processBody.className = 'ai-process-body';
                body = processBody;
                // 连续的「步骤」各收进一个独立引用块（.ai-step-block + .ai-chain）：引用块样式
                // 每个块有各自的折叠头（步骤摘要），块与块之间被中间回复隔开、各自独立开合
                // （作者 2026-12-19：「引用块之间是独立的」）；胶囊样式靠 CSS display:contents
                // 保持原有行距，折叠头隐藏——两种样式共用同一份 DOM。
                type RunEntry = {message: any; index: number; thinkOnly?: boolean};
                let pendingRun: RunEntry[] = [];
                // 用 ref 容器而不是裸 let：赋值发生在 renderStepBlock 闭包里，TS 控制流分析
                // 看不到闭包内的写入，会把后面读取的 lastBlock 收窄成 never。
                const lastBlockRef: {current: {block: HTMLElement; chain: HTMLElement; head: HTMLElement; blockBody: HTMLElement; scrollToBottom: () => void; followScroll: () => void; entries: RunEntry[]} | null} = {current: null};
                const renderStepBlock = (run: RunEntry[]) => {
                    if (!run.length) return;
                    const block = document.createElement('div');
                    block.className = 'ai-step-block';
                    // 块键用首个条目的消息下标：同一轮内新块只往后追加，已有块的键不漂移。
                    const blockKey = key + '|s' + String(run[0].index);
                    block.dataset.stepBlockKey = blockKey;
                    // 重建（整轮替换 DOM）后按块键恢复上次的滚动状态：上翻阅读中保持原位、
                    // 贴底跟随中继续跟；没有记录的新块仍默认贴底。
                    const savedScroll = stepBlockScroll.get(blockKey);
                    const tools = quoteStepSummary(run);
                    const asks = notices.size && run.reduce((total, e) =>
                        total + (notices.get(e.index)?.dialogues.length || 0), 0);
                    const summary = asks ? [tools, asks + ' 次子代理提问'].filter(Boolean).join('，') : tools;
                    const labelText = summary || (run.some((e) => e.message.role === 'assistant') ? '思考过程' : '过程步骤');
                    const head = createButton({label: labelText, appearance: 'plain', className: 'ai-step-block-head'});
                    head.textContent = '';
                    const chev = document.createElement('span');
                    chev.className = 'ai-step-block-chev';
                    chev.innerHTML = iconSvg('chevron-down');
                    const label = document.createElement('span');
                    label.className = 'ai-step-block-label';
                    renderStepSummary(label, labelText);
                    head.append(chev, label);
                    // 每个引用块各自独立折叠：完成后默认收起（与 ZCode 连续摘要组一致），
                    // 正在追加元素的活跃块由下方 loop 结束后统一切成默认展开（作者 2026-12-19）。
                    // 手动点过摘要头的以手动状态为准（processFoldState）。
                    const storedBlock = processFoldState.get(blockKey);
                    const blockExpanded = storedBlock !== undefined ? storedBlock : false;
                    block.classList.toggle('collapsed', !blockExpanded);
                    head.setAttribute('aria-expanded', String(blockExpanded));
                    head.addEventListener('click', (e: any) => {
                        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
                        const nextExpanded = block.classList.contains('collapsed');
                        remember(processFoldState, blockKey, nextExpanded);
                        block.classList.toggle('collapsed', !nextExpanded);
                        head.setAttribute('aria-expanded', String(nextExpanded));
                        // 展开后布局才可量：贴底跟随中则直接滚到底，否则还原上翻位置并重算遮罩
                        if (nextExpanded) {
                            if (followBottom) scrollToBottom();
                            else { restorePendingScroll(); syncMask(); }
                        }
                    });
                    const blockBody = document.createElement('div');
                    blockBody.className = 'ai-step-block-body';
                    blockBody.dataset.scrollMask = 'none';
                    const chain = document.createElement('div');
                    chain.className = 'ai-chain';
                    blockBody.appendChild(chain);
                    block.append(head, blockBody);
                    processBody.appendChild(block);
                    const syncMask = () => {
                        const state = resolveStepBlockScrollMask(blockBody.clientHeight, blockBody.scrollHeight, blockBody.scrollTop);
                        if (blockBody.dataset.scrollMask !== state) blockBody.dataset.scrollMask = state;
                    };
                    // 内部滚动默认贴底跟随：新步骤追加时滚到底部，用户上翻后停跟，
                    // 滚回底部再恢复（与 ZCode useBottomFollowingScroll 同口径）。
                    let followBottom = savedScroll ? savedScroll.follow : true;
                    // 上翻态的还原点：重建出来的块体未连接时没有布局，写 scrollTop 不生效，
                    // 等连接后的首次 ResizeObserver 回调（或已有布局的宿主）再写。
                    let restoreTop: number | null = savedScroll && !savedScroll.follow
                        ? Math.max(0, Number(savedScroll.top) || 0) : null;
                    const rememberScroll = () => {
                        remember(stepBlockScroll, blockKey, {top: Number(blockBody.scrollTop) || 0, follow: followBottom});
                    };
                    const scrollToBottom = () => {
                        const max = Math.max(0, blockBody.scrollHeight - blockBody.clientHeight);
                        if (blockBody.scrollTop !== max) blockBody.scrollTop = max;
                        syncMask();
                        rememberScroll();
                    };
                    const restorePendingScroll = () => {
                        if (restoreTop === null) return;
                        if (blockBody.isConnected === false) return;
                        const top = restoreTop;
                        restoreTop = null;
                        if (blockBody.scrollTop !== top) blockBody.scrollTop = top;
                        syncMask();
                    };
                    // 追加新步骤 / 卡片长高时：贴底态继续贴底，上翻态原地不动。
                    const followScroll = () => {
                        if (followBottom) scrollToBottom();
                        else { restorePendingScroll(); syncMask(); }
                    };
                    blockBody.addEventListener('scroll', () => {
                        const max = Math.max(0, blockBody.scrollHeight - blockBody.clientHeight);
                        followBottom = max - blockBody.scrollTop <= 2;
                        syncMask();
                        rememberScroll();
                    }, {passive: true});
                    blockBody.addEventListener('ai-step-block-grow', () => {
                        if (followBottom) scrollToBottom();
                        else syncMask();
                    });
                    // 内容高度变化（增量追加工具卡 / 卡片展开）后贴底跟随或重算遮罩；折叠隐藏时不改。
                    if (typeof ResizeObserver !== 'undefined') {
                        const observer = new ResizeObserver(() => {
                            if (!blockBody.isConnected) { observer.disconnect(); return; }
                            if (restoreTop !== null) { restorePendingScroll(); return; }
                            if (followBottom) scrollToBottom();
                            else syncMask();
                        });
                        observer.observe(blockBody);
                        observer.observe(chain);
                    }
                    for (const entry of run) {
                        // 过程折叠展开时，中间轮次的思考链**不再**跟着强制展开（2026-12-19 作者口径：
                        // 思考结束就默认收起，点开各自那行才看正文——历史里一屏摊开上万字思考太占空间）。
                        if (entry.thinkOnly) chain.appendChild(deps.blocks.thinking(entry.message, entry.index, session));
                        else deps.blocks.message(entry.message, entry.index, session, chain, turnOptions);
                    }
                    if (!block.classList.contains('collapsed')) followScroll();
                    else syncMask();
                    lastBlockRef.current = {block, chain, head, blockBody, scrollToBottom, followScroll, entries: run};
                };
                const flushRun = () => {
                    if (!pendingRun.length) return;
                    renderStepBlock(pendingRun);
                    pendingRun = [];
                };
                for (const item of processItems) {
                    const message = item.message;
                    const kind = processItemKind(message);
                    if (kind === 'prose') {
                        // 中间回复（带正文的助手项）：它的思考仍是过程里的一步，留在刚结束的引用块里；
                        // 正文单独渲染在链外并在消息渲染时跳过思考（避免同一行思考出现两次）。
                        const splitThink = !!(message && message.role === 'assistant' &&
                            aiTextOf(message.reasoning) && deps.settings.aiShowThinking !== false);
                        if (splitThink) pendingRun.push({message, index: item.index, thinkOnly: true});
                        flushRun();
                        deps.blocks.message(message, item.index, session, processBody,
                            splitThink ? Object.assign({}, turnOptions, {hideThinking: true}) : turnOptions);
                        lastBlockRef.current = null;
                    } else {
                        pendingRun.push({message, index: item.index});
                    }
                }
                flushRun();
                // 智能默认开合：轮次仍在跑 → 正在追加元素的最新引用块默认展开，其余已完成块收起；
                // 整轮结束后全部按默认收起（除非用户手动点过）。手动状态优先，不被此默认覆盖。
                if (turnRunning && lastBlockRef.current) {
                    const tail = lastBlockRef.current;
                    const tailKey = String(tail.block.dataset.stepBlockKey || '');
                    if (tailKey && !processFoldState.has(tailKey)) {
                        tail.block.classList.remove('collapsed');
                        tail.head.setAttribute('aria-expanded', 'true');
                        tail.followScroll();
                    }
                }
                if (segReasoning) {
                    // 最终回答的思考也是过程里的「一步」：挂进链里，别在竖线旁边留一张孤卡。
                    // 前面紧跟步骤块就并入最后一个块；否则直接挂一条链（不单造折叠头，避免只剩
                    // 一行思考却藏进「思考过程」折叠里）。
                    if (lastBlockRef.current) {
                        lastBlockRef.current.chain.appendChild(deps.blocks.thinking(finalItem.message, finalItem.index, session));
                    } else {
                        const bare = document.createElement('div');
                        bare.className = 'ai-chain';
                        bare.appendChild(deps.blocks.thinking(finalItem.message, finalItem.index, session));
                        processBody.appendChild(bare);
                    }
                }
                fold.appendChild(body);
                return body;
            };
            segEnsureBody.push(ensureBody);
            if (isFoldHead) {
                const head = document.createElement('button');
                head.type = 'button';
                head.className = 'ai-process-head';
                // 处理中（即使还没进任何步骤）也允许折叠：像 DSH 的「已工作…」那样，
                // 中途点击收起进度，之后到达的工具/思考都落进收起的 body 里（作者 2026-12-19）。
                const canToggle = hasBody || turnRunning;
                head.disabled = !canToggle;
                const chev = document.createElement('span');
                chev.className = 'ai-process-chev';
                const status = finalItem?.message.status;
                chev.innerHTML = iconSvg(canToggle ? 'chevron-down' :
                    status === 'stopped' ? 'square' : status === 'error' ? 'circle-x' : 'check');
                const label = document.createElement('span');
                label.className = 'ai-process-label';
                // 流式时计时器在底部状态条（.ai-streaming-bar），fold 头只显示状态文本
                label.textContent = turnRunning ? '处理中' : processFoldLabel(group, finalItem, turnRunning, live);
                if (simpleChat) {
                    head.title = label.textContent;
                    label.textContent = '思考过程';
                }
                head.append(chev, label);
                if (canToggle) head.setAttribute('aria-expanded', String(expanded));
                // 引用块样式下折叠头不印统计摘要（作者 2026-12-19：`| 文件操作 3 次 · 命令 2 次`
                // 这类 `|` 后面的根本不要显示）；胶囊卡片样式本就隐藏，这里直接不建节点。
                const summary = !turnRunning && hasBody && !quoteStyle ? quoteStepSummary(processAll) : '';
                if (summary) {
                    const detail = document.createElement('span');
                    detail.className = 'ai-quote-summary';
                    renderStepSummary(detail, summary);
                    head.appendChild(detail);
                }
                head.addEventListener('click', () => {
                    if (!canToggle) return;
                    // 以用户点的折叠头为锚：开合会改变消息区高度（同一轮被提问卡隔开的续段
                    // 也跟着一起开合），不补偿就把正在看的这行顶走。先量锚点在视口里的位置。
                    const anchorBefore = head.getBoundingClientRect().top;
                    const scrollBefore = scrollHost.scrollTop;
                    const next = fold.classList.contains('collapsed');
                    remember(processFoldState, key, next);
                    head.setAttribute('aria-expanded', String(next));
                    // 同一轮被提问卡隔开的所有段落一起开合：只有一条折叠条，不能各段不同步。
                    // next = true 表示即将展开——先把各段懒建的 body 补齐，再统一撤掉 collapsed。
                    // 流式中点收起也先把空 body 建好：之后到达的工具卡要挂进这个折叠体里（否则落回顶层）。
                    if (next || turnRunning) segEnsureBody.forEach((fn) => fn());
                    for (const node of foldScope.querySelectorAll('.ai-process')) {
                        if ((node as HTMLElement).dataset.processKey === key) node.classList.toggle('collapsed', !next);
                    }
                    // 开合后把锚点拉回原来的视口位置。用 scrollTop 的差值而非直接写回
                    // scrollBefore：若用户此刻贴底（在底部点开最后一条），补偿后仍应贴底，
                    // 不该被拽回原位。量不到布局（后台宿主 display:none）就跳过。
                    if (scrollHost.clientHeight > 0) {
                        const delta = anchorScrollDelta(anchorBefore, head.getBoundingClientRect().top);
                        if (delta) scrollHost.scrollTop = scrollBefore + delta;
                        // 同步滚动监听的基准，避免这次程序位移被当成用户上滚而解除贴底。
                        deps.noteProgrammaticScroll(scrollHost, scrollHost.scrollTop);
                    }
                });
                fold.appendChild(head);
            }
            // 始终折叠 + 流式：即使默认收起也预建 body，增量更新才找得到节点，
            // 用户中途点开折叠头看到的是当前内容而非空白/旧签名（R1 护栏）。
            if (hasBody && shouldEnsureBody(expanded, turnRunning, deps.settings.aiAlwaysCollapse === true, quoteStyle)) ensureBody();
            host.appendChild(fold);
        });
        if (finalItem) {
            const showFinal = finalHasBody;
            if (showFinal) deps.blocks.message(finalItem.message, finalItem.index, session, host,
                Object.assign({}, turnOptions, {hideThinking: !streamingFinal}));
        }
        if (summaryItem && (!turnRunning || !live || live.assistant !== summaryItem.message)) {
            host.appendChild(deps.blocks.changesSummary(summaryItem.message, turnOptions.reviewOwner ?? session));
        }
        // 轮末留痕是「上一轮结束、下一轮还没开始」的界标：排在最终回答（及汇总卡）之后画，
        // 才是它落盘时与消息的真实相对位置。
        for (const note of trailingNotes) {
            deps.blocks.message(note.message, note.index, session, host, turnOptions);
        }
    }

    /** 侧车 / 内存归档：与正文同一套消息渲染，索引接在 live 之后（归档即正文，滑轨可定位）。 */
    function renderArchivedSection(session: SessionLike, host: Element, messages: unknown[],
            pseudoId: string, aiIndexBase: number) {
        if (!Array.isArray(messages) || !messages.length) return;
        // 伪 session id：让折叠记忆（processFoldState 以 session.id 为键）不与当前消息串味。
        const archivedSession = Object.assign({}, session, {id: session.id + pseudoId, messages});
        const groups = groupTurns(archivedSession, 0);
        groups.forEach((group: any) => renderTurn(group, archivedSession, false, host,
            {archived: true, aiIndexBase, reviewOwner: session}));
    }

    /**
     * 压缩标记行（对齐 DSH）：一条居中分隔线（左右横线 + [图标] 上下文已压缩，与模型切换留痕同款）。
     * 只有文字与图标区域可点（打开只读摘要标签页）；横线只是版式，不可点。
     */
    function renderCompactMarker(session: SessionLike, host: Element,
            info: {summary: string; tip: string; openable: boolean}) {
        const row = document.createElement('div');
        row.className = 'ai-compact-row';
        const openable = info.openable && typeof deps.openCompactSummary === 'function';
        // 可点：走 core/ui 工厂建按钮（分层红线禁裸建 button）；不可点：纯版式节点。
        const label: HTMLElement = openable
            ? createButton({label: '上下文已压缩', appearance: 'plain', className: 'ai-compact-label',
                onClick: () => deps.openCompactSummary(session)})
            : document.createElement('span');
        if (openable) {
            label.textContent = '';
            label.dataset.tipAction = '点击查看摘要';
        } else {
            label.className = 'ai-compact-label';
        }
        const icon = document.createElement('span');
        icon.className = 'ai-compact-icon';
        icon.innerHTML = iconSvg('archive', 14);
        const title = document.createElement('span');
        title.className = 'ai-compact-title';
        title.textContent = '上下文已压缩';
        label.append(icon, title);
        if (info.summary) {
            const sep = document.createElement('span');
            sep.className = 'ai-compact-sep';
            sep.setAttribute('aria-hidden', 'true');
            const summary = document.createElement('span');
            summary.className = 'ai-compact-summary';
            summary.textContent = info.summary;
            label.append(sep, summary);
        }
        if (info.tip) row.dataset.tip = info.tip;
        row.appendChild(label);
        host.appendChild(row);
    }

    /**
     * 压缩边界（对齐 DSH）：compact 前的原文当正文重放，末尾跟一行标记界标。
     * DSH 的契约是「被压缩的对话仍留在 transcript 上方，标记只报告模型从哪一刻起看不到它」；
     * 摘要不在消息流里铺开，点标记按需打开只读标签页。
     *
     * 它会**递归调用 renderTurn** 渲染归档原文（伪 session id 防折叠记忆串味），
     * 并在末尾自行 append 到消息区宿主——这两点是对外契约，别改成「返回节点由调用方挂」。
     */
    function renderArchivedSummaryCard(session: SessionLike) {
        const archived = Array.isArray(session.archived) ? session.archived : [];
        const sidecarTotal = Math.max(0, Number(session._archiveSidecarTotal) || 0);
        const summaryText = aiTextOf(session && session.summary && session.summary.text).trim();
        if (!archived.length && !sidecarTotal && !summaryText) return;
        const host = deps.msgHost();
        if (!host) return;
        const sidecar = deps.sidecarStateOf(session.id);
        const sidecarMessages = sidecar && Array.isArray(sidecar.messages) ? sidecar.messages : [];
        // 打开会话即整段读回侧车（消息流反复重绘时 fillAll 自带防抖）。
        if (sidecarTotal && sidecarMessages.length < sidecarTotal) deps.fillArchivedSidecar(session);
        // 归档使用各段自己的定位区间，不与活动消息共用可写下标。
        // 显示顺序：侧车（更早）→ 内存归档 → 标记 → 当前消息。
        // 归档序号只供滑轨定位，绝不会随 live 增长向后重编号。
        renderArchivedSection(session, host, sidecarMessages, '#archived-sidecar', SIDECAR_ARCHIVE_BASE);
        renderArchivedSection(session, host, archived, '#archived', MEMORY_ARCHIVE_BASE);
        if (sidecar && sidecar.error) {
            const err = document.createElement('div');
            err.className = 'ai-compact-note';
            err.textContent = '压缩前原文读取失败：' + sidecar.error;
            {
                err.appendChild(createButton({label: '重试读取历史', className: 'ai-load-earlier-btn',
                    onClick: () => deps.fillArchivedSidecar(session, true)}));
            }
            host.appendChild(err);
        }
        // 标记行只留界标本身：条数 / tokens / 耗时等具体统计不展示（明细在会话日志与摘要里）。
        // turnOrigin（切点落在一轮中途）仍随摘要落盘，但不再在界标上拼提示文案、也不再放「查看原问题」按钮。
        const storageArchive = session.storageArchive;
        const summary = storageArchive && storageArchive.moved
            // 存储降级归档：与上下文压缩无关，单独标注，避免再被误认为「凭空压缩」。
            ? '本地存储告急 · 降级归档 ' + storageArchive.moved + ' 条（与上下文压缩无关）'
            : '';
        renderCompactMarker(session, host, {summary, tip: '', openable: !!summaryText});
    }

    return {renderTurn, renderArchivedSummaryCard};
}
