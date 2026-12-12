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
import {aiFormatDuration} from '../core/ai-constants.ts';
import {iconSvg} from '../../core/icons.ts';
import {turnDurationMs} from '../panel/pure-imports.ts';
import {groupTurns, turnStartMs} from '../panel/pure-metrics.ts';
import {anchorScrollDelta} from './ai-scroll-follow.ts';
import {shouldEnsureBody, turnProcessDefaultExpanded} from './ai-always-collapse.ts';
import {aiFormatCompactTokens} from '../usage/ai-usage-ui.ts';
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
    /** 实时设置（aiShowThinking / aiAlwaysCollapse）。 */
    /** 实时设置（两项折叠偏好；别的键本模块不读）。 */
    settings: {aiShowThinking?: boolean; aiAlwaysCollapse?: boolean};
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
    /** 按页读回侧车归档（宿主域）。 */
    ensureArchivedSidecar: (session: SessionLike) => void;
};

/**
 * 过程体里的一项属于哪一类（决定它进不进步骤链）：
 *  'step'  工具行 / 没正文的助手项（思考、流式占位、空回合）——过程里的「一步」，进链；
 *  'prose' 有正文的中间回复 / 提问卡——叙述与交互卡，留在链外**并切断链条**。
 *
 * 为什么空回合也算 step：不思考的模型每个工具轮都会多出一条「无正文无思考」的 assistant，
 * 若把它当成链外内容，链条就被切成一节一节——竖线看起来像断掉的，而且每步都多一条。
 * 为什么中间回复不算 step：竖线的语义是「这一串是同一段连续步骤」，把叙述裹进去是错的
 * （作者 2026-12-10 的分组口径，2026-12-12 把思考并进来）。
 */
export function processItemKind(message: any): 'step' | 'prose' {
    if (!message) return 'prose';
    if (message.role === 'tool') return message.ask ? 'prose' : 'step';
    if (message.role !== 'assistant') return 'prose';
    // 有正文 = 中间回复（正文是给人读的叙述，不是步骤行）
    return aiTextOf(message.content) ? 'prose' : 'step';
}

export function createAITranscriptBlocks(deps: AITranscriptBlocksDeps) {
    // ---- 模块自持状态（宿主不再持有）----
    const processFoldState = new Map<string, boolean>();   // 轮次折叠开合记忆
    const processFoldTouched = new Set<string>();          // 流式中用户手动点过
    const archivedFlowOpen = new Map<string, boolean>();   // 压缩摘要卡展开态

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
            if (item.message.kind === 'changes-summary') continue;
            if (item.message.role !== 'assistant') continue;
            const message = item.message;
            const valid = message.status === 'streaming' || message.content || message.status === 'error' ||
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
        const turnOptions = extraOptions || {};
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
            if (group.items[i].message.kind === 'changes-summary') {
                summaryItem = group.items[i];
                break;
            }
        }
        const processAll = (finalItem ? group.items.filter((item: ItemLike) => item !== finalItem) : group.items.slice())
            .filter((item: ItemLike) => item.message.kind !== 'changes-summary');
        const streamingFinal = turnRunning && finalItem && live.assistant === finalItem.message;
        // 最终回答是否有正文可展示（流式/出错/停止都算；纯工具调用的 done 不算）。
        const finalHasBody = !!(finalItem && (finalItem.message.content || finalItem.message.status !== 'done'));
        // 最终回答的思考链平时挂在「最后一个 items 段」的折叠体里；轮次进行中若最终回答本身
        // 不渲染（纯工具调用、等待终端执行/审批），也必须挂过去，否则思考链会在工具执行期间消失。
        const finalReasoning = !!(finalItem && finalItem.message.reasoning && deps.settings.aiShowThinking !== false &&
            (!turnRunning || !finalHasBody));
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
            (segments.length === 1 && !!finalItem && !!duration));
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
            // 轮次已结束：丢掉「处理中点过折叠条」留下的记忆，回到完成后默认值。
            if (!turnRunning && processFoldTouched.has(key)) {
                processFoldTouched.delete(key);
                processFoldState.delete(key);
            }
            const stored = processFoldState.has(key) ? processFoldState.get(key) : undefined;
            const expanded = stored !== undefined
                ? stored
                : turnProcessDefaultExpanded(turnRunning, finalHasBody, deps.settings.aiAlwaysCollapse === true);
            fold.classList.toggle('collapsed', !expanded);
            let body: HTMLElement | null = null;
            const ensureBody = () => {
                if (body) return body;
                const processBody: HTMLElement = document.createElement('div');
                processBody.className = 'ai-process-body';
                body = processBody;
                // 连续的「步骤」收进一个 .ai-chain 容器：引用块样式（aiToolChainStyle='quote'）
                // 把它画成一条竖线、一行一步；胶囊样式靠它维持原有 8px 行距。**两种样式共用同一份
                // DOM**——样式差异全在 CSS，渲染分支不看设置，增量挂卡也就只有一条路径。
                let chain: HTMLElement | null = null;
                const ensureChain = () => {
                    if (chain) return chain;
                    chain = document.createElement('div');
                    chain.className = 'ai-chain';
                    processBody.appendChild(chain);
                    return chain;
                };
                for (const item of processItems) {
                    const kind = processItemKind(item.message);
                    // 叙述与提问卡切断链条（竖线的语义是「这一串是连续步骤」），步骤本身进链。
                    if (kind === 'prose') chain = null;
                    // 过程折叠展开时，中间轮次的思考链也一并展开（与最终回答的思考链保持一致）。
                    deps.blocks.message(item.message, item.index, session, kind === 'step' ? ensureChain() : processBody,
                        Object.assign({}, turnOptions, item.message.role === 'assistant' ? {expandThinking: true} : null));
                }
                if (segReasoning) {
                    // 最终回答的思考也是过程里的「一步」：挂进链里，别在竖线旁边留一张孤卡。
                    ensureChain().appendChild(deps.blocks.thinking(finalItem.message, finalItem.index, session));
                }
                fold.appendChild(body);
                return body;
            };
            segEnsureBody.push(ensureBody);
            if (isFoldHead) {
                const head = document.createElement('button');
                head.type = 'button';
                head.className = 'ai-process-head';
                head.disabled = !hasBody;
                const chev = document.createElement('span');
                chev.className = 'ai-process-chev';
                chev.innerHTML = iconSvg('chevron-down');
                if (!hasBody) chev.style.visibility = 'hidden';
                const label = document.createElement('span');
                label.className = 'ai-process-label';
                // 流式时计时器在底部状态条（.ai-streaming-bar），fold 头只显示状态文本
                label.textContent = turnRunning ? '处理中' : processFoldLabel(group, finalItem, turnRunning, live);
                head.append(chev, label);
                head.addEventListener('click', () => {
                    if (!hasBody) return;
                    // 以用户点的折叠头为锚：开合会改变消息区高度（同一轮被提问卡隔开的续段
                    // 也跟着一起开合），不补偿就把正在看的这行顶走。先量锚点在视口里的位置。
                    const anchorBefore = head.getBoundingClientRect().top;
                    const scrollBefore = scrollHost.scrollTop;
                    const next = fold.classList.contains('collapsed');
                    processFoldState.set(key, next);
                    // 轮次还在跑时记下「用户手动碰过」，等轮次结束后丢弃这条记忆。
                    if (turnRunning) processFoldTouched.add(key);
                    else processFoldTouched.delete(key);
                    // 同一轮被提问卡隔开的所有段落一起开合：只有一条折叠条，不能各段不同步。
                    // next = true 表示即将展开——先把各段懒建的 body 补齐，再统一撤掉 collapsed。
                    if (next) segEnsureBody.forEach((fn) => fn());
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
            if (hasBody && shouldEnsureBody(expanded, turnRunning, deps.settings.aiAlwaysCollapse === true)) ensureBody();
            host.appendChild(fold);
        });
        if (finalItem) {
            const showFinal = finalHasBody;
            if (showFinal) deps.blocks.message(finalItem.message, finalItem.index, session, host,
                Object.assign({}, turnOptions, {hideThinking: !streamingFinal}));
        }
        if (summaryItem && (!turnRunning || !live || live.assistant !== summaryItem.message)) {
            host.appendChild(deps.blocks.changesSummary(summaryItem.message, session));
        }
        // 轮末留痕是「上一轮结束、下一轮还没开始」的界标：排在最终回答（及汇总卡）之后画，
        // 才是它落盘时与消息的真实相对位置。
        for (const note of trailingNotes) {
            deps.blocks.message(note.message, note.index, session, host, turnOptions);
        }
    }

    /** 侧车归档（vacuum 移入的历史）：按页读回渲染，时间序在内存归档之前。 */
    function archivedSidecarSection(session: SessionLike, body: Element, sidecarTotal: number) {
        const sidecarState = deps.sidecarStateOf(session.id);
        if (sidecarTotal && (!sidecarState || !sidecarState.messages.length)) {
            const note = document.createElement('div');
            note.className = 'ai-archived-note';
            note.textContent = sidecarState && sidecarState.loading
                ? '正在读取侧车历史…'
                : '另有 ' + sidecarTotal + ' 条历史在侧车中，点击「展开历史」读取';
            body.appendChild(note);
        }
        if (!sidecarState || !sidecarState.messages.length) return;
        const note = document.createElement('div');
        note.className = 'ai-archived-note';
        const omitted = Math.max(0, sidecarState.total - sidecarState.messages.length);
        note.textContent = '以下为侧车中的压缩前原文（已显示 ' + sidecarState.messages.length +
            (omitted ? ' / ' + sidecarState.total : '') + ' 条），仅供参考，不再发送给模型';
        body.appendChild(note);
        const list = document.createElement('div');
        list.className = 'ai-archived-list';
        // 伪 session id：让折叠记忆（processFoldState 以 session.id 为键）不与当前消息串味。
        const sidecarSession = Object.assign({}, session,
            {id: session.id + '#archived-sidecar', messages: sidecarState.messages});
        const groups = groupTurns(sidecarSession, 0);
        groups.forEach((group: any) => renderTurn(group, sidecarSession, false, list, {archived: true}));
        if (sidecarState.messages.length < sidecarState.total) {
            const more = document.createElement('button');
            more.type = 'button';
            more.className = 'ai-archived-btn';
            more.textContent = sidecarState.loading ? '正在读取…' : '读取更多历史（剩 ' +
                (sidecarState.total - sidecarState.messages.length) + ' 条）';
            more.addEventListener('click', () => {
                deps.ensureArchivedSidecar(session);
            });
            body.appendChild(more);
        }
        if (sidecarState.error) {
            const err = document.createElement('div');
            err.className = 'ai-archived-note';
            err.textContent = '侧车读取失败：' + sidecarState.error;
            body.appendChild(err);
        }
        body.appendChild(list);
    }

    /**
     * 压缩摘要卡：常驻消息流顶部，让「已压缩」这件事看得见、历史可回看。
     * 压缩本身会砍掉几十上百条消息，原来界面上毫无痕迹，用户只会觉得「对话突然没了」。
     *
     * 它会**递归调用 renderTurn** 渲染归档原文（伪 session id 防折叠记忆串味），
     * 并在末尾自行 append 到消息区宿主——这两点是对外契约，别改成「返回节点由调用方挂」。
     */
    function renderArchivedSummaryCard(session: SessionLike) {
        const archived = Array.isArray(session.archived) ? session.archived : [];
        const sidecarTotal = Math.max(0, Number(session._archiveSidecarTotal) || 0);
        const summaryText = aiTextOf(session && session.summary && session.summary.text).trim();
        if (!archived.length && !sidecarTotal && !summaryText) return;
        const open = !!archivedFlowOpen.get(session.id);

        const card = document.createElement('div');
        card.className = 'ai-archived-card' + (open ? ' open' : '');

        const head = document.createElement('div');
        head.className = 'ai-archived-head';

        const dot = document.createElement('span');
        dot.className = 'ai-archived-dot';
        dot.setAttribute('aria-hidden', 'true');

        const text = document.createElement('span');
        text.className = 'ai-archived-text';
        const parts = ['上下文已压缩'];
        const archivedTotal = archived.length + sidecarTotal;
        if (archivedTotal) parts.push('归档 ' + archivedTotal + ' 条');
        parts.push('保留 ' + session.messages.length + ' 条');
        text.textContent = parts.join(' · ');
        // 触发依据：事后能看出「凭什么压的」——自动/手动、当时窗口、估算占比。
        const trigger = session.summary && session.summary.trigger;
        const storageArchive = session.storageArchive;
        let detailText = '';
        // 存储降级归档：与上下文压缩无关，单独标注，避免再被误认为「凭空压缩」。
        if (storageArchive && storageArchive.moved) {
            detailText = '本地存储告急 · 降级归档 ' + storageArchive.moved + ' 条（与上下文压缩无关）';
        }
        if (!detailText && trigger && trigger.windowSize) {
            const pct = trigger.estimate > 0 ? Math.round(trigger.estimate / trigger.windowSize * 100) : 0;
            detailText = (trigger.kind === 'auto' ? '自动触发' : trigger.kind === 'ai' ? 'AI 请求' : '手动触发') +
                ' · 当时窗口 ' + aiFormatCompactTokens(trigger.windowSize) +
                ' · 估算 ' + aiFormatCompactTokens(trigger.estimate) + '（' + pct + '%）' +
                (trigger.threshold ? ' · 阈值 ' + Math.round(trigger.threshold * 100) + '%' : '') +
                (trigger.model ? ' · ' + trigger.model : '');
        }

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ai-archived-btn';
        btn.textContent = open ? '收起历史' : '展开历史';
        btn.addEventListener('click', () => {
            archivedFlowOpen.set(session.id, !open);
            deps.ui.renderMessages(true);
            // 展开时若历史在侧车（vacuum 后内存归档为空）：先按页读回再重绘。
            if (!open && sidecarTotal && !(deps.sidecarStateOf(session.id) || {messages: []}).messages.length) {
                deps.ensureArchivedSidecar(session);
            }
        });

        head.append(dot, text, btn);
        card.appendChild(head);

        const meta = document.createElement('div');
        meta.className = 'ai-archived-meta';
        const created = session.summary && session.summary.createdAt
            ? new Date(session.summary.createdAt).toLocaleString() : '';
        const lines = [];
        if (detailText) lines.push(detailText);
        if (created) lines.push('压缩于 ' + created);
        meta.textContent = lines.join(' · ');
        if (lines.length) card.appendChild(meta);

        if (open) {
            const body = document.createElement('div');
            body.className = 'ai-archived-body';
            if (summaryText) {
                const sum = document.createElement('div');
                sum.className = 'ai-archived-summary';
                const sumTitle = document.createElement('div');
                sumTitle.className = 'ai-archived-summary-title';
                sumTitle.textContent = '会话摘要（当前上下文以此代替更早的消息）';
                const sumBody = document.createElement('div');
                sumBody.className = 'ai-md';
                sumBody.innerHTML = deps.ui.renderMarkdown(summaryText);
                sum.append(sumTitle, sumBody);
                body.appendChild(sum);
            }
            archivedSidecarSection(session, body, sidecarTotal);
            if (archived.length) {
                const note = document.createElement('div');
                note.className = 'ai-archived-note';
                note.textContent = '以下 ' + archived.length + ' 条为压缩前原文，仅供参考，不再发送给模型';
                body.appendChild(note);
                const list = document.createElement('div');
                list.className = 'ai-archived-list';
                // 伪 session id：让折叠记忆（processFoldState 以 session.id 为键）不与当前消息串味。
                const archivedSession = Object.assign({}, session,
                    {id: session.id + '#archived', messages: archived});
                const groups = groupTurns(archivedSession, 0);
                groups.forEach((group: any) => renderTurn(group, archivedSession, false, list, {archived: true}));
                body.appendChild(list);
            }
            card.appendChild(body);
        }
        const host = deps.msgHost();
        if (host) host.appendChild(card);
    }

    /** 会话被删除时清掉它的展开态（宿主的删会话路径调用）。 */
    function forgetArchivedFlow(sessionId: string) {
        archivedFlowOpen.delete(sessionId);
    }

    /** 归档卡展开态（增量渲染的外壳签名需要读它，只读）。 */
    function archivedFlowOpenOf(sessionId: string): boolean {
        return !!archivedFlowOpen.get(sessionId);
    }

    return {renderTurn, renderArchivedSummaryCard, forgetArchivedFlow, archivedFlowOpenOf};
}
