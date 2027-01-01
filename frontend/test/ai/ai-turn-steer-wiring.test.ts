// ai-turn-steer 接线护栏：源码级的插话（steer）/ 抢占（preempt）合同。
// 这些行为无法在 node 里跑（依赖 Wails 后端与 DOM），只能锁住接线点与文案：
// 方案见 docs/finished-plans/ai-turn-steering.md §6.2。改实现时同步改这里。
import test from 'node:test';
import {stripTypes} from '../_helpers/source-normalize.ts';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createAIMessageQueue} from '../../src/ai/chat/ai-message-queue.ts';
import {readAllStyles} from '../_helpers/css.ts';
import {panelSource} from './_helpers/panel-source.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const composer = read('../../src/ai/chat/ai-composer.ts');
const queue = read('../../src/ai/chat/ai-message-queue.ts');
const panel = panelSource();
// S7：压缩生命周期在 ai/session/ai-compact-flow.ts（门禁断言按新位置读）
const compactFlow = read('../../src/ai/session/ai-compact-flow.ts');
// TE1/TE2：回合的发请求与收尾在 ai/turn/ai-round-runner.ts
const roundRunner = read('../../src/ai/turn/ai-round-runner.ts');
// N1 起 normalizeMessage 在 chat/ai-message-normalize.ts
const normSrc = read('../../src/ai/chat/ai-message-normalize.ts');
// B17：turn 域函数体（setStreamingUI / syncSendStopButtons / syncCtxCompactButton /
// stopGeneration 等）迁进 compose/turn-factory.ts，切片改指实现体
const turn = read('../../src/ai/compose/turn-factory.ts');
const estimate = read('../../src/ai/chat/ai-context-estimate.ts');
const store = read('../../src/ai/session/ai-session-store.ts');
const usage = read('../../src/ai/usage/ai-usage-ui.ts');
const outline = read('../../src/ai/session/session-outline.ts');
const rail = read('../../src/ai/session/session-rail.ts');
// B12：paintCtxPop 函数体随上下文域迁进 compose/chat-factory.ts
const chatFactory = read('../../src/ai/compose/chat-factory.ts');

function sliceBetween(source, startMarker, endMarker) {
    const start = source.indexOf(startMarker);
    assert.notEqual(start, -1, '找不到起点：' + startMarker);
    const end = source.indexOf(endMarker, start + startMarker.length);
    assert.notEqual(end, -1, '找不到终点：' + endMarker);
    return source.slice(start, end);
}

function sliceFunction(source, marker) {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, '找不到函数：' + marker);
    const end = source.indexOf('\n    function ', start + marker.length);
    return source.slice(start, end < 0 ? undefined : end);
}

// el.queue 为空时 DOM 壳的渲染直接 return，不需要真 DOM
// el 只给空对象（queue 为空时渲染直接 return）→ deps 放宽
const makeShell = () => (createAIMessageQueue as any)({el: {}});

test('生成中手势：Enter 排队 / Ctrl+Enter 插话 / Ctrl+Shift+Enter 抢占 / Shift+Enter 换行', () => {
    const handler = sliceBetween(composer, 'function handleComposerKey(e: any) {', 'function currentQueueItems()');
    const branchStart = handler.indexOf('if (isTurnBlocked(');
    assert.notEqual(branchStart, -1, '找不到生成中分支');
    const branch = handler.slice(branchStart);
    assert.match(branch, /if \(!ctrl && e\.shiftKey\) return;/);
    // Shift+Enter 必须在 preventDefault 之前 return，否则换行被吃掉
    assert.ok(branch.indexOf('if (!ctrl && e.shiftKey) return;') < branch.indexOf('e.preventDefault();'));
    assert.match(branch, /if \(ctrl && e\.shiftKey\) \{\s*preemptComposerMessage\(\);/);
    assert.match(branch, /else if \(ctrl\) \{\s*interjectComposerMessage\(\);/);
    assert.match(branch, /else \{\s*enqueueComposerMessage\(\);/);
});

test('点击发送：Ctrl+点击 = 插话，Ctrl+Shift+点击 = 抢占', () => {
    // Ctrl 分流已收口到 sendComposerMessage（submitFromComposer 与斜杠技能调用共用）
    const send = sliceFunction(composer, 'async function sendComposerMessage(text: any, ev?: any) {');
    assert.match(send, /if \(ctrl && ev\.shiftKey\) \{\s*preemptComposerMessage\(\{plain: true, text\}\);/);
    assert.match(send, /else if \(ctrl\) \{\s*interjectComposerMessage\(\{plain: true, text\}\);/);
    // 斜杠命令仍从 submitFromComposer 短路进 handleSlashText
    const submit = sliceFunction(composer, 'function submitFromComposer(ev?: any) {');
    assert.match(submit, /handleSlashText\(trimmed\)/);
});

test('排队、插话及抢占只截获固定命令，普通斜杠正文不再转回 handleSlashText', () => {
    for (const fn of ['function enqueueComposerMessage(opts: any) {', 'function interjectComposerMessage(opts: any) {',
        'function preemptComposerMessage(opts: any) {']) {
        const body = sliceFunction(queue, fn);
        assert.match(body, /!\(opts && opts\.plain\) && composerCommandOf\(text\)/, fn + ' 缺少固定命令判定');
    }
    const send = sliceFunction(composer, 'async function sendComposerMessage(text: any, ev?: any) {');
    assert.match(send, /enqueueComposerMessage\(\{plain: true, text\}\)/);
});

test('interjectComposerMessage：只入队 delivery:steer，不再停当前轮', () => {
    const interject = sliceBetween(queue, 'function interjectComposerMessage(opts: any) {', 'function preemptComposerMessage(opts: any) {');
    assert.match(interject, /delivery: 'steer'/);
    assert.equal(interject.includes('stopGeneration()'), false, '插话不得停掉当前轮');
    // 不可 steer 的附件（文件 / 技能 / 选区）降级排队；引用 kind 走 ai-quote.js 单一来源
    assert.match(interject, /att\.kind !== 'image' && att\.kind !== 'video' && att\.kind !== AI_QUOTE_KIND/);
    // 正常插话路径不碰抢占的待发标记：interjectPending 只出现在「停止收尾窗口」的降级分支
    const fallback = interject.indexOf('if (!live) {');
    assert.notEqual(fallback, -1, '缺少停止 / 收尾窗口的降级分支');
    assert.ok(interject.indexOf('interjectPending.add') > fallback);
});

test('停止 / 收尾窗口：steer 降级为排队，避免被 clearSteer 静默丢弃', () => {
    const interject = sliceBetween(queue, 'function interjectComposerMessage(opts: any) {', 'function preemptComposerMessage(opts: any) {');
    assert.match(interject, /liveSteerableStream\(session\.id\)/);
    assert.match(interject, /当前轮已停止，消息将在收尾后发送/);
    const row = sliceBetween(queue, 'const interject = createButton', 'const remove = createButton');
    assert.match(row, /liveSteerableStream\(item\.sessionId\)/);
    assert.match(row, /当前轮正在停止，消息将随后发送/);
    const preempt = sliceBetween(queue, 'function preemptComposerMessage(opts: any) {', 'async function flushMessageQueue');
    assert.match(preempt, /liveSteerableStream\(session\.id\)/);
    // 已停止的流不再重复 stopGeneration（避免叠 1.2s 兜底定时器）
    assert.ok(preempt.indexOf('if (!liveSteerableStream(session.id))') < preempt.indexOf('stopGeneration(streams.get(session.id))'));
});

test('视频插话与正常发送同一条协议门禁', () => {
    const interject = sliceBetween(queue, 'function interjectComposerMessage(opts: any) {', 'function preemptComposerMessage(opts: any) {');
    assert.match(interject, /hasVideo && !videoSteerAllowed\(session\)/);
    assert.match(panel, /videoSteerAllowed: \(session\) => modelVideoInputEnabled\(profileOf\(session\), entryOf\(session\)\)/);
});

test('preemptComposerMessage：停轮 + 队首 + 抢占待发标记 + 保留其它 steer', () => {
    const input = sliceFunction(queue, 'function preemptComposerMessage(opts: any) {');
    assert.match(input, /preemptPayload\(session,\s*payload\)/);
    const preempt = sliceFunction(queue, 'function preemptPayload(session:any,payload:any) {');
    assert.match(preempt, /model\.enqueueFront\(payload\)/);
    assert.match(preempt, /interjectPending\.add\(session\.id\)/);
    assert.match(preempt, /stopGeneration\(streams\.get\(session\.id\)\)/);
    // 抢占前先把其它 steer 降级为 queue，避免被 stopGeneration / finishStream 的
    // clearSteer 连带丢弃（实测：两条插话抢占一条后另一条消失）
    assert.match(preempt, /model\.fallbackSteerToQueue\(session\.id\)/);
    // plan 模式抢占：待批准的计划卡收起让路（实测：卡在显示时队列冲刷被静默拦下）
    assert.match(preempt, /dismissPendingPlanCard\(session\)/);
});

test('wait_agent 唤醒语义：排队不打扰等待，只有 steer 唤醒并带来源', () => {
    // 方案 docs/finished-plans/ai-wait-input-gestures.md：排队消息按排队语义本轮结束后送达，
    // 唤醒只会让等待白醒一轮（注入仍只在轮边界，wait 拿不到排队消息内容）。
    const onChange = sliceBetween(queue, 'const model = createQueueModel({', '});');
    assert.match(onChange, /item\.delivery === 'steer'/, '只有 steer 车道唤醒');
    // 注意：切片终点 '});' 会命中 detail 字面量里的 '}）;' 收尾，断言不要求尾部闭合
    assert.match(onChange, /notify\(item\.sessionId, 'steer', \{kind: 'steer'/, '唤醒要带来源与载荷（B 档 detail）');
    // 排队入队路径（Enter）不得出现 notify
    const enqueue = sliceFunction(queue, 'function enqueueComposerMessage(opts: any) {');
    const shared = sliceFunction(queue,'function enqueuePayload(');
    assert.ok(enqueue.includes('enqueuePayload('));
    assert.ok(sliceFunction(queue,'function queueComposerPayload(').includes('enqueuePayload('));
    assert.equal((enqueue+shared).includes('notify'), false, '排队不打扰等待');
    // 停止收尾窗口内排队也要登记待冲刷：shouldFlush 只认 interjectPending
    assert.match(shared, /!liveSteerableStream\(session\.id\)\) interjectPending\.add\(session\.id\)/);
});

test('wait_agent 档位：全档下发（只读档也等得到插话 / 计时器），不再是写权限档专属', () => {
    // A 档（docs/unfinished-plans/ai-wait-event.md §3.1 第 2 条）：wait_agent 零副作用、
    // 不碰工作区、不产生进程；只读档没有 spawn_agent / session_send，「等插话 / 等计时器」
    // 恰是它最真实的等待需求。反向风险由 waitForInbox 的累计空等预算兜底。
    const defs = read('../../src/ai/tools/ai-tool-defs.ts');
    // （清单声明成 let：聊天会话在末尾会按 CHAT_TOOL_SURFACE 重新赋值，见 toolsForScope 尾部）
    const universal = sliceBetween(defs, 'let list: ToolDefLike[] = [', '];');
    assert.match(universal, /AI_TOOL_DEFS\.wait_agent/, 'wait_agent 应在全档清单');
    const spawnBlock = sliceBetween(defs, '// 子代理：写权限档与计划模式可用', '// 页面脚本：');
    assert.doesNotMatch(spawnBlock, /AI_TOOL_DEFS\.wait_agent/, '写权限档块里不应再留它（重复下发）');
});

test('flushMessageQueue：唯一分派路径走内核起轮，失败自动重试一次（瞬态失败自愈，不无限打转）', () => {
    // 重试逻辑收在 scheduleFlushRetry（唯一发送路径共用），fromRetry 是防无限打转的标记
    const retry = sliceFunction(queue, 'function scheduleFlushRetry(');
    assert.match(retry, /opts\?\.fromRetry/, '自动重试不能再排下一次');
    assert.match(retry, /setTimeout\(\(\) => \{[\s\S]*flushMessageQueue\(sessionId, \{fromRetry: true\}\)[\s\S]*\}, 2500\)/,
        '失败后仍由同一发送路径自动重试一次');
    const dispatch = sliceBetween(queue, 'async function dispatchQueuedItem(',
        '// 发送失败要让用户看得见');
    assert.match(dispatch, /scheduleFlushRetry\(session\.id, opts\)/, '起轮失败要排重试');
    // 所有会话（含当前会话）都走内核起轮，不能退回「当前会话灌输入区代发」的第二条路
    assert.match(dispatch, /startSessionTurn\(session, text, \{/);
    assert.match(dispatch, /allowPendingEdit: false/);
    assert.match(dispatch, /truncateAt: null/);
    assert.match(dispatch, /preserveScroll: true/);
    // 冲刷只有一条分派：不许再按 currentSession 分叉、也不许再碰 submitText
    const flush = sliceBetween(queue, 'async function flushMessageQueue(sessionId: any, opts?: any) {',
        'function clearQueueForSession');
    assert.match(flush, /dispatchQueuedItem\(taken\.session, taken\.item, opts, flush\)/);
    assert.equal(flush.includes('submitText'), false, '冲刷不再经过输入区代发');
    assert.equal(/flushThroughComposer|flushInBackground/.test(queue), false, '两条旧发送路径已合并');
});

test('队列行按钮：按 delivery 切换插话 / 排队，改投是同步 setDelivery', () => {
    assert.match(queue, /model\.setDelivery\(item, 'steer'\)/);
    assert.match(queue, /model\.setDelivery\(item, 'queue'\)/);
    assert.match(queue, /steering \? '排队' : '插话'/);
    assert.match(queue, /streams\.has\(item\.sessionId\)/);
});

test('takeQueuedItem：计划审批卡「正显示」才拦队列，收起后与手动发送同口径放行', () => {
    // 实测：pending 计划曾把队列冲刷永远钉住（plan 模式抢占消息停在排队框）
    const guard = sliceFunction(queue, 'function takeQueuedItem(sessionId: any, opts?: any) {');
    assert.match(guard, /getDismissedPlanApproval\(planApprovalKey\(session,\s*pendingPlan\)\) !== planApprovalKey\(session, pendingPlan\)/);
    // 待回答（ask 卡）仍然无条件拦：它必须被回答或取消，没有「收起」语义。
    // B21 起提问归窗口服务，队列只要存在性判断（不再交付整条记录）。
    assert.match(guard, /hasPendingAsk\(sessionId\)/);
    // 草稿保护只对「用户正看着的输入区」有意义：非阻塞提问的回答（opts.ignoreDraft）是用户刚明确
    // 提交的内容，不受它拦挡，否则输入框里有半句话时回答会无声卡在队列里。flush 把 opts 透传给守卫。
    assert.match(guard, /if \(!\(opts && opts\.ignoreDraft\) && viewing && viewing\.id === sessionId/);
    assert.match(queue, /const taken = takeQueuedItem\(sessionId, opts\);/);
});

test('队列行提供点击抢占（⚡ 图标，仅当前轮活着时显示）', () => {
    const row = sliceBetween(queue, 'const interject = createButton', 'const remove = createButton');
    assert.match(row, /iconSvg\('zap'/);
    assert.match(row, /preemptQueuedItem\(item\)/);
    assert.match(row, /抢占：停止当前回复并立即发送这条消息/);
    const preemptItem = sliceBetween(queue, 'function preemptQueuedItem(item: any) {', 'async function flushMessageQueue');
    assert.match(preemptItem, /model\.setDelivery\(item, 'queue'\)/);
    assert.match(preemptItem, /interjectPending\.add\(sessionId\)/);
    assert.match(preemptItem, /stopGeneration\(streams\.get\(sessionId\)\)/);
    // 抢占前降级其它 steer 保留，避免被 clearSteer 连带丢弃（bug）
    assert.match(preemptItem, /model\.fallbackSteerToQueue\(sessionId\)/);
    // 同款计划卡收起（队列行抢占走的是 sessionOf 查询，输入区手势走 currentSession）
    assert.match(preemptItem, /dismissPendingPlanCard\(sessionOf\(sessionId\)\)/);
});

test('队列行拖动排序：3×3 手柄 + 内核意图消费（同车道限制）', () => {
    const row = sliceBetween(queue, "const handle = document.createElement('span')", 'const steering = item.delivery');
    assert.match(row, /iconSvg\('grip'/);
    assert.doesNotMatch(row, /addEventListener\('dragstart'/, '拖拽事件归 core/drag-reorder，行内不再手写');
    assert.match(row, /row\.dataset\.queueId = item\.id/);
    const mount = sliceBetween(queue, 'function mountQueueReorder', 'function reorderQueueItem');
    assert.match(mount, /createDragReorder\(/);
    assert.match(mount, /container: el\.queue/);
    assert.match(mount, /itemSelector: '\.ai-queue-row\[data-queue-id\]'/);
    assert.match(mount, /handleSelector: '\.ai-queue-drag'/);
    assert.match(mount, /sameQueueLane/);
    assert.match(mount, /reorderQueueItem\(draggedId, targetId, !before\)/);
    // 排序语义：只重排目标会话、按「先移除再 indexOf」插入
    const reorder = sliceBetween(queue, 'function reorderQueueItem(draggedId: any, targetId: any, after: any) {', 'function renderMessageQueue() {');
    assert.match(reorder, /model\.reorderSession\(session\.id, ids\)/);
    assert.match(queue, /reorderSession: \(sessionId: any, ids: any\) => model\.reorderSession\(sessionId, ids\)/);
    // 手柄必须在行首（最左边）
    assert.match(queue, /row\.append\(handle, badge, text, edit, interject, preempt, remove\)/);
    // 拖动中不重绘：行 DOM 被换掉会让拖拽卡死
    const render = sliceBetween(queue, 'function mountSessionQueue(', 'queueViews.add(refresh)');
    assert.match(render, /isDragging\(\)/);
    assert.match(render, /queueSorter\(.*renderMessageQueue,refresh\)/);
    // 视觉契约：让位走 transform，不再用 margin 插槽
    const css = readAllStyles();
    assert.match(css, /\.ai-queue-row \{ transition: transform/);
    assert.match(css, /\.drag-reorder-src \{ opacity: 0; \}/);
    assert.match(css, /\[data-drag-mode="line"\] \.drag-reorder-src \{ opacity: 0\.35; \}/);
    assert.equal(/drop-gap/.test(css), false);
});

test('startRound：第 2 次及以后请求前 drain，且先落盘再组装请求', () => {
    // 模块里宿主调用统一带 deps. 前缀；本组断言只关心顺序与文案，先抹掉前缀再匹配
    const startRound = sliceFunction(roundRunner, 'function startRound(target: any) {').replace(/deps\./g, '');
    assert.match(startRound, /s\.roundNo > 1 && queue\.hasSteer\(s\.sessionId\)/);
    assert.match(startRound, /queue\.drainSteer\(s\.sessionId\)/);
    assert.match(startRound, /steer: true/);
    assert.ok(startRound.indexOf('queue.drainSteer') < startRound.indexOf('dispatchPrepared(s, session'));
    const dispatch = sliceFunction(roundRunner, 'function dispatchPrepared(');
    assert.ok(dispatch.indexOf('build.messages(projection, index') >= 0);
    assert.ok(dispatch.includes("deps.queue.restoreItems(drainedSteer, 'queue')"));
    // drain / 回滚后队列行要重绘（否则残留幽灵「插话」行）
    assert.match(startRound, /queue\.render\(\)/);
    // 预算超 90% 回滚为排队
    assert.match(startRound, /queue\.restoreItems\(drainedSteer, 'queue'\)/);
    // 纯附件插话也要有正文，模板才不会被跳过
    assert.match(startRound, /body = '（附图）'/);
});

test('buildApiMessages：steer 消息只在请求里包 user_steer 模板', () => {
    assert.match(estimate, /import \{formatSteerMessage\} from '\.\/ai-message-queue\.ts';/);
    const build = sliceFunction(estimate, 'function buildApiMessages(session: any, endIndex: any, systemText: any) {');
    assert.match(build, /message\.role === 'user' && message\.steer/);
    assert.match(build, /content = formatSteerMessage\(content\)/);
});

test('重放 / 懒加载：normalizeMessage 保留 steer 标记', () => {
    const normalize = sliceBetween(normSrc, 'function normalizeMessage(', "if (role === 'tool') {");
    assert.match(normalize, /if \(raw\.steer === true\) message\.steer = true;/);
});

test('steer 不进轮次口径：lastUserIndex / 回合边界 / 统计', () => {
    const lastUser = sliceFunction(panel, 'function lastUserIndex(');
    // 轮次口径收敛到单一判据：lastUserIndex 直接复用 isTurnBoundaryMessage（steer 在那边排除）
    assert.match(lastUser, /if \(isTurnBoundaryMessage\(session\.messages\[i\]\)\) return i;/);
    const boundary = sliceBetween(store, 'export function isTurnBoundaryMessage(message: any) {', '// 轮次起点：最后一条边界消息的时间');
    assert.match(boundary, /if \(message\.steer\) return false;/);
    // 统计口径也走同一判据（steer 在 isTurnBoundaryMessage 里排除，这里不能再各写一份）。
    // 逐条累加已抽到 store.accumulateUsage，sessionUsageTotals 与归档累加器共用它。
    assert.match(store, /export function accumulateUsage\(acc: any, message: any\)/);
    assert.match(store, /if \(isTurnBoundaryMessage\(message\)\) acc\.rounds \+= 1;/);
    assert.match(usage, /accumulateUsage\(acc, message\)/, '统计行走共享累加核');
});

test('插话可见性：会话滑轨列出插话（同轮号 + 标记），回合折叠不藏用户插话', () => {
    // 数据层：steer 项带 steer: true、不占新轮号
    assert.match(outline, /const steer = message\.steer === true;/);
    assert.match(outline, /if \(!steer\) round \+= 1;/);
    assert.match(outline, /steer,/);
    // 呈现层：结构面板「会话结构」来源已下线，插话标记由会话滑轨承担
    assert.match(rail, /ai-rail-tick-steer/);
    // 回合折叠：插话切成独立段，整条渲染在折叠区外
    // 提交 6：renderTurn 搬进 chat/ai-transcript-blocks.ts
    const blocksSrc = read('../../src/ai/chat/ai-transcript-blocks.ts');
    const turn = sliceBetween(blocksSrc, 'function renderTurn(group: GroupLike, session: SessionLike, isLastGroup: boolean, parent: Element | null, extraOptions?: any) {', 'function renderArchivedSummaryCard(');
    assert.match(turn, /if \(item\.message\.steer\) \{/);
    assert.match(turn, /segments\.push\(\{steer: item\}\)/);
    assert.match(turn, /if \(seg\.steer\) \{/);
    assert.match(turn, /deps\.blocks\.message\(seg\.steer\.message, seg\.steer\.index, session, host, turnOptions\)/);
    assert.match(turn, /!seg\.steer &&/);
});

test('ai-done：stop + pending steer 时新建 assistant 续轮，不复用已完成消息', () => {
    // B8：ai-done 的 case 体迁到 ai/chat/ai-stream-event-handlers.ts 的 onDone。断言关心的仍是
    // 「续轮必须新建占位、已停止的流不许复活」，所以按新位置读，并抹掉 deps 端口前缀再匹配。
    const done = sliceBetween(read('../../src/ai/chat/ai-stream-event-handlers.ts'), 'function onDone(', 'function onError(')
        .replace(/deps\.[a-zA-Z]+\./g, '');
    const branchStart = done.indexOf('hasSteer(current.sessionId)');
    assert.notEqual(branchStart, -1, 'ai-done 缺少 pending steer 续轮分支');
    const startRoundAt = done.indexOf('startRound(current);', branchStart);
    assert.notEqual(startRoundAt, -1, '续轮分支必须调用 startRound');
    const branch = done.slice(branchStart, startRoundAt);
    assert.match(branch, /newAssistantMessage\(profileOf\(session\), entryOf\(session\)\)/);
    assert.match(branch, /current\.assistant = assistant;/);
    // 用户已停止的流不许被续轮复活
    assert.match(done, /!current\.stopped && payload\.finishReason === 'stop'/);
});

test('finishStream / stopGeneration：停止与自然结束统一降级排队（不丢插话），停止后队列暂停', () => {
    const finish = sliceFunction(roundRunner, 'function finishStream(target: any) {').replace(/deps\./g, '');
    // 停止路径不再 clearSteer（物理删除 = 插话随停止消失的 bug）；两条路径统一降级为排队保留
    assert.match(finish, /queue\.fallbackSteerToQueue\(current\.sessionId\);/);
    assert.equal(finish.includes('queue.clearSteer'), false, '停止路径不得物理删除 steer');
    // shouldFlush 尊重暂停态：停止后队列停着，等用户点【继续】
    assert.match(finish, /const shouldFlush = !queue\.isPaused\(current\.sessionId\) &&/);
    // pauseOnce 是「只暂停用户停掉的那一轮」标记：resume 后起的新轮 / 抢占轮不暂停
    assert.match(finish, /if \(current\.stopped && current\.pauseOnce\) \{/);
    assert.match(finish, /current\.pauseOnce = false;/);
    assert.match(finish, /queue\.pause\(current\.sessionId\);/);
    assert.ok(finish.indexOf('queue.pause') < finish.indexOf('const shouldFlush'));
    // 只有本会话确实有排队项时才跳过信箱即时冲刷；自然完成但队列为空时必须冲通知。
    assert.match(finish, /const shouldFlush = !queue\.isPaused\(current\.sessionId\) \(&&|\|\|/);
    assert.match(finish, /queue\.hasInterject\(current\.sessionId\) \|\|/);
    assert.match(finish, /queue\.itemsForSession\(current\.sessionId\)\.length > 0\)/);
    assert.ok(finish.indexOf('const shouldFlush') < finish.indexOf('queue.flush(session.id)'),
        '冲刷必须在 shouldFlush 判定之后');
    // plan 模式抢占：冲刷前收起待批准的计划卡，否则 takeQueuedItem 静默拦下、
    // 消息永远停在排队框（实测）。只对停止 / 抢占收尾生效，自然结束不收卡。
    assert.match(finish, /if \(shouldFlush && current\.stopped && session\) \{/);
    // TE2 起「已收起」是宿主状态，模块经 deps 动作读写（getter/setter 口径）
    assert.match(finish, /planApproval\.isDismissed\(planKey\)/);
    assert.match(finish, /planApproval\.dismiss\(planKey\)/);

    const stop = sliceFunction(turn, 'function stopGeneration(target?: any, byUser?: boolean, options?: any): void {');
    // 停止不再丢弃 steer：降级为排队保留（插话是用户说过的话）
    assert.match(stop, /queueFallbackSteerToQueue\(sessionId\)/, '停止降级 steer 为排队，不丢弃');
    assert.ok(stop.indexOf('queueFallbackSteerToQueue') < stop.indexOf('stopSubAgentsOf'));
    // 用户主动停止才暂停队列（内部守卫 / 计划 / 后台停止不算）：置 pauseOnce 标记 + 立即置暂停
    assert.match(stop, /if \(byUser === true\) \{/);
    assert.match(stop, /current\.pauseOnce = true;/);
    assert.match(stop, /ports\.stop\.queuePause\(sessionId\);/);
    assert.ok(stop.indexOf('queuePause') < stop.indexOf('stopSubAgentsOf'));
    // 「仅停止主会话」：options 透传给 stopSubAgentsOf，缺省时行为不变
    assert.match(stop, /stopSubAgentsOf\(sessionId, options\)/);
});

test('输入区提示：生成中保留常规占位，按键说明只在发送按钮提示中显示', () => {
    const render = sliceBetween(queue, 'function renderMessageQueue() {', 'function enqueueComposerMessage(opts: any) {');
    assert.doesNotMatch(render, /Enter 排队|Ctrl\+Enter 插话|Ctrl\+Shift\+Enter 抢占/);
    // 文案按会话模式生成，具体返回值由 ai-message-queue.test.ts 覆盖。
    assert.match(render, /ctx\.refreshActivity\?\.\(\)/);
    assert.doesNotMatch(render, /el\.hint/);
    assert.match(queue, /if\(!items\.length\) return '';/);
    const streaming = sliceBetween(turn, 'function setStreamingUI(): void {', 'function setCtxGate(next: any): void {');
    assert.doesNotMatch(streaming, /\.placeholder\s*=|Enter 排队|Ctrl\+Enter 插话|Ctrl\+Shift\+Enter 抢占/);
    assert.match(streaming, /updateSendState\(\);/);
    const stack=read('../../src/ai/chat/ai-input-stack.ts');
    assert.match(stack,/composerActivityHint\(compacting,queueMod\.itemsForSession\(id\)\)/);
    assert.match(stack,/activities\.delete\(surface\.syncActivity\)/);
    // 发送按钮 tooltip：生成中且有内容时显示三行简洁文案
    const sendBtn = sliceBetween(turn, 'function syncSendStopButtons(busy: boolean,', 'function setStreamingUI(): void {');
    assert.match(sendBtn, /发送消息 Enter\\n插话 Ctrl \+ Enter\\n抢占 Ctrl \+ Shift \+ Enter/);
});

test('formatSteerMessage：文案合同（while you were working / mid-turn）', () => {
    assert.match(queue, /The user sent a new message while you were working/);
    assert.match(queue, /This is a mid-turn message/);
});

test('上下文弹层「压缩上下文」按钮：生成中改为排队态，仅本会话提交时禁用', () => {
    const sync = sliceFunction(turn, 'function syncCtxCompactButton(');
    // 其他会话占槽时仍可排队，本会话可单独取消摘要
    assert.match(sync, /viewing=currentSession\(\)/);
    assert.match(sync, /const oneShot = compactOf\(viewing\?\.id\);/);
    assert.doesNotMatch(sync, /anyStreaming\(\)/);
    assert.match(sync, /el\.ctxPopCompact\.disabled = !!oneShot\?\.committing/);
    assert.match(sync, /queuedCompactOf\(viewing\)/);
    assert.match(sync, /'取消本次压缩'/);
    assert.match(sync, /'已排队 · 点击取消'/);
    assert.match(sync, /is-queued/);
    assert.doesNotMatch(sync, /'请先停止当前生成，再压缩上下文'/, '生成中不再报「先停止」');
    // 手动压缩统一入口：已排队再点 = 取消；生成中登记；空闲立即执行（都经 insight 域的单一槽位）
    const smart = sliceFunction(turn, 'function requestCompactSmart(');
    assert.match(smart, /if \(queuedCompactOf\(session\) && opts\?\.toggle !== false\)/);
    assert.match(smart, /cancelManualCompact\(session\)/);
    assert.match(smart, /queueManualCompact\(options, session\)/);
    assert.doesNotMatch(smart, /startCompact\(/);
    const register = sliceFunction(turn, 'function queueManualCompact(');
    assert.match(register, /queueCompact\(session,[\s\S]*result\.ok && runPendingCompact\(session\)/);
    // 流开始/结束（setStreamingUI）与弹层打开（paintCtxPop）两处都要同步，覆盖弹层开着时别的会话起轮
    const streaming = sliceFunction(turn, 'function setStreamingUI(): void {');
    assert.match(streaming, /syncCtxCompactButton\(\)/);
    const paint = sliceFunction(chatFactory, 'function paintCtxPop(session: any, systemText: string,');
    assert.match(paint, /syncCtxCompactButton\(\)/);
    // startCompact 门禁同口径：生成按目标会话 streamOf，oneShot 仍全局。
    // S7 起函数体在 ai/session/ai-compact-flow.ts——断言跟着走，不合并源。
    const compact = sliceFunction(compactFlow, 'function startCompact(options?: any): boolean {');
    assert.match(compact, /const session = \(options && options\.session\) \|\| (?:deps\.)?sessions\.current\(\);/);
    assert.match(compact, /if \(session && !boundary && (?:deps\.)?streams\.get\(session\.id\)\)/);
    assert.doesNotMatch(compact, /if \(anyStreaming\(\)\)/);
    assert.match(compact, /if \(compactRun\(\)\)/);
    // 视觉：禁用态压暗（.dlg-btn:disabled 只改 cursor，看不出来）；排队态另有强调色
    const css = readAllStyles();
    assert.match(css, /\.ai-ctx-compact:disabled \{ opacity: \.45; \}/);
    assert.match(css, /\.ai-ctx-compact\.is-queued/);
    assert.match(css, /\.ai-ctx-banner-btn\.is-queued/);
});

test('停止后暂停队列：横幅 + 【继续】按钮 + 用户主动提交解除暂停', () => {
    // 队列渲染：暂停态横幅（已停止 badge + 继续按钮），点击解除暂停并冲刷
    const render = sliceBetween(queue, 'function renderMessageQueue() {', 'function enqueueComposerMessage(opts: any) {');
    assert.match(render, /queuePaused\.has\(session\.id\)/);
    assert.match(render, /ai-queue-paused/);
    assert.match(render, /resume\.textContent = '继续'/);
    assert.match(render, /queuePaused\.delete\(session\.id\)/);
    assert.match(render, /flushMessageQueue\(session\.id\)/);
    // takeQueuedItem：暂停态一律不取队首（所有冲刷路径共用这一个守卫）
    const guard = sliceFunction(queue, 'function takeQueuedItem(sessionId: any, opts?: any) {');
    assert.match(guard, /if \(queuePaused\.has\(sessionId\)\) return null;/);
    // 队列 API 导出暂停三件套 + clearPause（composer 直发成功后解除暂停用）
    for (const api of ['pauseQueue', 'resumeQueue', 'clearPause', 'isQueuePaused']) {
        assert.match(queue, new RegExp(api + '[,:]'), '队列壳缺少导出：' + api);
    }
    // resume 清 pauseOnce 标记：否则 1.2s 收尾窗口内 finishStream 会重新暂停（点击无效）
    assert.match(queue, /stream\.pauseOnce = false;/);
    // resume 在收尾窗口登记 interjectPending，让 finishStream 的 shouldFlush 自动冲刷
    assert.match(queue, /if \(sessionBusy\(sessionId\)\) interjectPending\.add\(sessionId\);/);
    // 抢占绕过暂停：清 pauseOnce + 清暂停态（抢占 = 立即发出 + 后续自动冲刷）
    assert.match(queue, /preemptStream\.pauseOnce = false;/);
    assert.match(queue, /queuePaused\.delete\(session\.id\);/);
    // composer 直发成功后解除暂停（否则该会话排队消息一直停着，等不到自动冲刷）
    assert.match(composer, /if \(sent\) clearPause\(String\(\(busySession \|\| \{\}\)\.id\)\);/);
    assert.match(composer, /clearPause: \(sessionId: string\) => void;/);
    // composer：生成中一律走三手势（**暂停态不再降级成直发**——那样必撞内核忙闸）
    const send = sliceFunction(composer, 'async function sendComposerMessage(text: any, ev?: any) {');
    assert.match(send, /if \(isTurnBlocked\(String\(\(busySession \|\| \{\}\)\.id\)\)\) \{/);
    const key = sliceBetween(composer, 'function handleComposerKey(e: any) {', 'function currentQueueItems()');
    assert.match(key, /if \(isTurnBlocked\(String\(\(busySession \|\| \{\}\)\.id\)\)\) \{/);
    // 门禁必须与起轮内核同源（忙 / 压缩准备 / 重读），否则「composer 以为空闲 → 直发 → 内核 busy」
    assert.match(composer, /isTurnBlocked\?: \(sessionId: string\) => boolean;/);
    const input = stripTypes(read('../../src/ai/chat/ai-input-stack.ts'));
    assert.match(input, /isTurnBlocked: \(id\) => \{[\s\S]{0,160}includeCompactStarting: true[\s\S]{0,160}isSessionReloading\(key\)/);
    // 用户主动提交（排队 / 插话）解除遗留的暂停态，否则条目进去也不会被冲刷
    assert.match(queue, /releasePauseForSubmit\(session && session\.id\);/);
    assert.match(queue, /releasePauseForSubmit\(session\.id\);/);
});

test('接线：composer 拿到 preempt，队列壳导出 steer 车道与手势 API', () => {
    const input = stripTypes(read('../../src/ai/chat/ai-input-stack.ts'));
    assert.match(input, /preemptComposerMessage:\s*o\s*=>\s*outbox\.deliver\(o\?\.text,\s*'preempt'\)/);
    assert.match(read('../../src/ai/chat/composer-delivery.ts'),/queue\(\)\.queueComposerPayload\(id,outgoing,payload\.attachments,intent,/);
    const shell = makeShell();
    for (const api of ['preemptComposerMessage', 'preemptQueuedItem', 'interjectComposerMessage', 'enqueueComposerMessage',
        'hasSteer', 'drainSteer', 'restoreItems', 'setDelivery', 'reorderSession', 'fallbackSteerToQueue', 'clearSteer', 'snapshot']) {
        assert.equal(typeof shell[api], 'function', '队列壳缺少导出：' + api);
    }
    // 纯模型现在接受可选的 {onChange}（steer 入队即唤醒 wait_agent 的调用方），签名不再是无参
    // deps 收成类型后签名是 QueueModelDeps（依赖倒置 R1）；锚点按新签名放宽
    assert.match(queue, /export function createQueueModel\(options: (?:any|QueueModelDeps)\)/);
    // 引用 kind 与附件分组的单一来源（对话引用前缀、起轮载荷分组都从同一模块取）
    assert.match(queue, /import \{AI_QUOTE_KIND, quoteMarkupFromAttachments, groupAttachmentsForTurn\} from '\.\/ai-quote\.ts';/);
});
