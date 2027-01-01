// ai-message-queue.js：AI 面板消息排队 / 插话 / 抢占（流式生成中 Enter 排队、Ctrl+Enter 插话、
// Ctrl+Shift+Enter 抢占，结束后冲刷）。队列状态机是纯模型（createQueueModel），DOM 壳只做渲染与接线；
// 方案见 docs/finished-plans/ai-turn-steering.md。
import {iconSvg} from '../../core/icons.ts';
import {kvGetJson, kvRemove, kvSet} from '../../core/kv-store.ts';
import {createButton} from '../../core/ui/public.ts';
import {
    sharedRawPassTable, getComposerSwitchChecked, setComposerSwitchChecked, computeRawValuesForText,
} from './ai-privacy-queue.ts';
import {createDragReorder} from '../../core/ui/drag-reorder.ts';
import {AI_MSG_QUEUE_KEY} from '../../core/storage-keys.ts';
import {conversationCommandAllowed,conversationKind} from '../../core/conversation-policy.ts';
import {workSideAllowed} from '../session/side-work.ts';
import {losesComposerImage, missingMediaAttachment, omitImageSpans, trustedImageSpans} from '../session/ai-composer-drafts.ts';
import {createSessionBusyProbe, canStartTurn} from '../session/ai-session-scope.ts';
import {composerCommandOf} from '../core/ai-constants.ts';
import {composerControl} from '../../core/text/composer-editor.ts';
import {AI_QUOTE_KIND, quoteMarkupFromAttachments, groupAttachmentsForTurn} from './ai-quote.ts';
import {shouldAnimateLayout, heightKeyframes, LAYOUT_MOTION_OPTIONS} from './ai-layout-motion.ts';
// 纯函数改 import（依赖倒置 R1）。
import {planApprovalKey} from './ai-plan-approval.ts';
import {planAwaitingUserReply} from '../core/ai-plan-file.ts';
import {normalizeComposerLayout,type ComposerMessageLayout} from './composer-message.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';
import type {AIDomRefs} from '../panel/ai-dom-refs.ts';
import type {AIFlash, SessionLike} from '../core/ai-contract-types.ts';

// 普通生成由停止按钮表示。提示区只显示压缩及实际排队状态。
export function composerActivityHint(compacting:boolean,items:ReadonlyArray<{delivery?:string}>=[]) {
    if(compacting) return '正在压缩上下文…'+(items.length?' · 已排队 '+items.length+' 条':'');
    if(!items.length) return '';
    const steer=items.filter(item=>item.delivery==='steer').length;
    const count=items.length-steer;
    return '已'+[count && '排队 '+count+' 条',steer && '插话 '+steer+' 条'].filter(Boolean).join(' · ');
}

// 队列条目 → startSessionTurn 的附件载荷：分组本体在 ai-quote.js 的 groupAttachmentsForTurn
// （手动发送 / 排队冲刷 / 原地编辑三条路共用）。保留这个导出名给测试桩与旧调用方。
export function queuedAttachmentsPayload(attachments: any) {
    return groupAttachmentsForTurn(attachments);
}

// 插话（steer）请求模板：只作用于发给模型的请求，落盘与气泡仍是用户原文（见 ai-panel.js buildApiMessages）。
// 文案与 ZCode 的 user_steer 对齐——改文案要同步 test/ai/ai-turn-steer-wiring.test.ts。
export function formatSteerMessage(text: any) {
    return 'The user sent a new message while you were working:\n' + String(text == null ? '' : text) + '\n\n' +
        'This is a mid-turn message. Address it as you continue your current task, ' +
        'rather than treating it as a separate conversation turn.';
}

// 队列 item id 用字符串：跨端合并按 id 去重（自增数字在两端会撞号）。
let queueItemSeq = 0;
let queueItemOrderSeq = 0;
function nextQueueItemId() {
    queueItemSeq += 1;
    return 'q_' + Date.now() + '_' + queueItemSeq;
}
function nextQueueItemOrder() {
    queueItemOrderSeq += 1;
    return queueItemOrderSeq;
}
function queueItemOrder(item: any) {
    const seq = Number(item && item.seq);
    return Number.isFinite(seq) && seq > 0 ? seq : 0;
}
function compareQueueItemOrder(a: any, b: any) {
    const aSeq = queueItemOrder(a);
    const bSeq = queueItemOrder(b);
    // 新条目用 seq 定序；旧快照没有 seq 时回落 ts，保证旧数据仍可恢复。
    if (aSeq && bSeq) return aSeq - bSeq;
    return (Number(a && a.ts) || 0) - (Number(b && b.ts) || 0);
}

// ---------- 重启恢复（localStorage 轻量快照） ----------
// 队列本体是纯内存，重启即丢。排队消息虽是秒级缓冲，但「被 over_budget 拦下等压缩」「后台会话挂着」的条目可能活很久，
// 丢了用户无从察觉。读写时机：每次队列渲染后全量覆盖（队列变更必然触发渲染，见 renderMessageQueue）；启动读盘完成后恢复一次。
// 局限：多窗口双开时各自恢复同一批条目（队列本就 per-window、互不同步），只有窗口主动消费才会发送，风险面与恢复前一致。

const QUEUE_STORAGE_KEY = AI_MSG_QUEUE_KEY;
// 序列化超过这个体积就整体放弃（恢复后重写同样守它）：localStorage 配额 5MB，快照
// 是尽力而为的兜底，不能反过来把存储撑爆。
const QUEUE_STORAGE_BUDGET = 800 * 1024;

// 快照保留原正文与布局，仅额外记录已核对的图片位置，不存图片、视频或元素截图本体。
// 缺图占位只在恢复后加入，不能让空白正文 + 纯媒体的条目通过淘汰检查。
function blockedByMissingMedia(item:any) {
    return item?.missingMedia===true || (Array.isArray(item?.attachments) &&
        item.attachments.some((att:any)=>att?.kind==='missing-media'));
}

export function persistSafeItem(item: any) {
    const text=item.text==null?'':String(item.text);
    const attachments:any[]=Array.isArray(item.attachments)?item.attachments:[];
    const missingMedia=item.missingMedia===true || losesComposerImage(attachments);
    const imageSpans=trustedImageSpans(text,attachments);
    return {
        id: item.id,
        sessionId: item.sessionId,
        text,
        ...(missingMedia?{missingMedia:true}:{}),
        ...(imageSpans.length?{imageSpans}:{}),
        ...(item.composerLayout?{composerLayout:normalizeComposerLayout(item.composerLayout)}:{}),
        attachments: attachments
            .filter((att: any) => att && att.kind !== 'image' && att.kind !== 'video' && att.kind !== 'missing-media')
            .map((att: any) => {
                if (!att || att.kind !== 'element' || !att.shot) return att;
                const {shot, ...rest} = att;
                const shotName = typeof shot.name === 'string' && shot.name
                    ? shot.name.slice(0, 32)
                    : (typeof att.shotName === 'string' ? att.shotName : '');
                return shotName ? {...rest, shotName} : rest;
            }),
        delivery: item.delivery === 'steer' ? 'steer' : 'queue',
        ts: Number(item.ts) || 0,
        seq: Number(item.seq) || 0,
        roundId: item.roundId || '',
    };
}

// 旧版只有布局或截图认领名时可以判定缺图，但不能凭它们删除任何正文。
// 编辑取回只会读取剩余附件与会话槽；同步平移，避免第二次重启又删到同名手写标记。
function restoreQueueSnapshot(item:any) {
    const attachments:any[]=Array.isArray(item.attachments)?item.attachments:[];
    const layout=normalizeComposerLayout(item.composerLayout);
    const missing=blockedByMissingMedia(item) || losesComposerImage(attachments) ||
        attachments.some(a=>a?.kind==='element' && a.shotName) || layout?.slots.some(s=>s.kind==='image') ||
        layout?.resources?.some(r=>r.kind==='image');
    if (!missing) return item;
    const raw=typeof item.text==='string'?item.text:'';
    const {text,shift,shiftItem}=omitImageSpans(raw,Array.isArray(item.imageSpans)?item.imageSpans:[]);
    const remaining=attachments.filter(a=>a && !['image','video','missing-media'].includes(a.kind)).map(a=>{
        if (a.kind!=='element') return shiftItem(a);
        const {shot,shotName,...rest}=a;
        return shiftItem(rest);
    });
    if (!text.trim() && !remaining.length) return null;
    const slots=layout?.slots.filter(s=>s.kind!=='image' && s.kind!=='video').map(s=>({...s,start:shift(s.start)}));
    const entities=layout?.entities?.map(p=>({...p,start:shift(p.start)}));
    const {imageSpans,...rest}=item;
    return {...rest,text,delivery:'queue',missingMedia:true,attachments:[...remaining,missingMediaAttachment()],
        composerLayout:layout?{...layout,slots,...(entities?{entities}:{})}:undefined};
}

// 从快照列表挑出可恢复的条目：剔除失效（无 id / 无会话 / 无正文且无可恢复附件、会话已删除或归档）
// 与内存里已有的（双窗口先后恢复同一批时按 id 去重）。纯函数，便于单测。
export function restorableQueueItems(list: any, existingIds: any, sessionLookup: any) {
    const seen = existingIds instanceof Set ? existingIds : new Set(existingIds || []);
    const out: any[] = [];
    for (const item of Array.isArray(list) ? list : []) {
        if (!item || !item.id || seen.has(item.id)) continue;
        if (!item.sessionId) continue;
        const hasText = typeof item.text === 'string' && item.text.trim().length > 0;
        const hasRestorableAttachment = Array.isArray(item.attachments) && item.attachments.some(
            (att: any) => att && att.kind !== 'image' && att.kind !== 'video');
        if (!hasText && !hasRestorableAttachment) continue;
        if (typeof sessionLookup === 'function' && !sessionLookup(item.sessionId)) continue;
        const restored=restoreQueueSnapshot(item);
        if (!restored) continue;
        seen.add(item.id);
        out.push(restored);
    }
    return out;
}

function copyQueueItem(item: any) {
    // 快照是跨端同步的同步单元：优先整体深拷贝，附件里可能有嵌套对象（选区行号等）。
    if (typeof structuredClone === 'function') {
        try {
            return structuredClone(item);
        } catch (e) {
            // 含不可克隆值（理论上不该有）时退回浅拷贝，至少不把队列本体交出去
        }
    }
    return {...item, attachments: (item.attachments || []).map((att: any) => ({...att}))};
}

// 纯队列模型（无 DOM / 无 flash 依赖）：单一队列 + delivery 车道（'queue' | 'steer'）。
// 单一队列是为了将来跨端整体同步：item 自带 delivery，合并按 id 去重即可。
/**
 * 队列条目：形状真源就是 `persistSafeItem`（内存条目与快照条目同形，只是快照剔掉媒体附件）。
 * 用 `ReturnType` 取而不是手写第二份——加字段时两处不会漂移。
 */
export type QueueItem = ReturnType<typeof persistSafeItem>;

/**
 * 输入区捕获到的待发消息（composer 的 `captureComposerMessage` 产物，也是 `enqueue` 的入参）。
 * 队列模型会补 id / ts / seq 并归一 delivery。
 */
export type ComposerMessagePayload = {
    sessionId: string;
    text: string;
    attachments: unknown[];
    composerLayout?:ComposerMessageLayout;
    /** 车道：`'steer'` = 插话（下一个工具边界注入），缺省按排队。 */
    delivery?: 'queue' | 'steer';
    roundId?: string;
};

/**
 * createQueueModel 的依赖。
 *
 * 纯模型不认识会话与等待者：`onChange` 是唯一的对外出口（入队后通知，宿主用它唤醒
 * wait_agent 的调用方），所以这里只有一个键、一个形状。
 */
export type QueueModelDeps = {
    /** 条目入队（含 enqueueFront）后的通知钩子。 */
    onChange: (item: QueueItem) => void;
};

export function createQueueModel(options: QueueModelDeps) {
    // onChange：条目入队后的通知钩子（ai-message-queue 用它唤醒 wait_agent 的调用方）。
    // 纯模型本身不认识会话与等待者，钩子由装配方传入，测试不传即空跑。
    const onChange = options && typeof options.onChange === 'function' ? options.onChange : null;
    let items: any[] = [];

    function makeItem(payload: any) {
        return {
            id: nextQueueItemId(),
            sessionId: payload.sessionId,
            text: payload.text == null ? '' : String(payload.text),
            attachments: (payload.attachments || []).slice(),
            ...(payload.composerLayout?{composerLayout:payload.composerLayout}:{}),
            delivery: payload.delivery === 'steer' && !blockedByMissingMedia(payload) ? 'steer' : 'queue',
            ...(payload.missingMedia===true?{missingMedia:true}:{}),
            ts: Date.now(),
            seq: nextQueueItemOrder(),
            roundId: payload.roundId || '',
        };
    }

    function enqueue(payload: any) {
        const item = makeItem(payload || {});
        items.push(item);
        if (onChange) onChange(item);
        return item;
    }

    function enqueueFront(payload: any) {
        const item = makeItem(payload || {});
        items.unshift(item);
        if (onChange) onChange(item);
        return item;
    }

    function findIndex(itemOrId: any) {
        const id = itemOrId && typeof itemOrId === 'object' ? itemOrId.id : itemOrId;
        return items.findIndex((item: any) => item.id === id);
    }

    return {
        enqueue,
        enqueueFront,
        all: () => items.slice(),
        // items 容器本身就是 QueueItem[]（入队两处都按 persistSafeItem 产出），
        // 这里补返回类型让上层 deps 能声明成具体数组而不是 unknown[]。
        forSession: (sessionId: any): QueueItem[] => items.filter((item: any) => item.sessionId === sessionId),
        hasItems: () => items.length > 0,
        indexOf: (item: any) => findIndex(item),
        remove(item: any) {
            const index = findIndex(item);
            if (index < 0) return false;
            items.splice(index, 1);
            return true;
        },
        insert(index: any, item: any) {
            items.splice(Math.max(0, Math.min(index, items.length)), 0, item);
        },
        hasSteer: (sessionId: any) => items.some((item: any) => item.sessionId === sessionId && item.delivery === 'steer' && !blockedByMissingMedia(item)),
        // 改投车道：队列行「插话 / 排队」按钮与窗口关闭时的静默降级都走这里（一次同步操作内完成）。
        setDelivery(itemOrId: any, delivery: any) {
            const index = findIndex(itemOrId);
            if (index < 0) return false;
            const target = items[index];
            const next = delivery === 'steer' ? 'steer' : 'queue';
            if (target.delivery === next || (next==='steer' && blockedByMissingMedia(target))) return false;
            target.delivery = next;
            return true;
        },
        // 队列行拖动排序：只重排目标会话的条目，其它会话的槽位保持不动（flush 按会话取队首）。
        reorderSession(sessionId: any, orderedIds: any) {
            const ids = Array.isArray(orderedIds) ? orderedIds : [];
            const slots: any[] = [];
            const byId = new Map();
            for (let i = 0; i < items.length; i++) {
                if (items[i].sessionId !== sessionId) continue;
                slots.push(i);
                byId.set(items[i].id, items[i]);
            }
            const ordered: any[] = [];
            const seen = new Set();
            for (const id of ids) {
                const item = byId.get(id);
                if (!item || seen.has(id)) continue;
                seen.add(id);
                ordered.push(item);
            }
            // 防御：orderedIds 漏掉的条目按原顺序补在末尾（不丢消息）。
            for (const item of byId.values()) if (!seen.has(item.id)) ordered.push(item);
            if (ordered.length !== slots.length) return false;
            slots.forEach((slot: any, index) => { items[slot] = ordered[index]; });
            return true;
        },
        // FIFO 取出该会话全部 steer（roundId 只用于诊断，不参与过滤）；取后从队列移除。
        drainSteer(sessionId: any) {
            const taken = items.filter((item: any) => item.sessionId === sessionId && item.delivery === 'steer' && !blockedByMissingMedia(item));
            if (!taken.length) return [];
            items = items.filter((item: any) => !taken.includes(item));
            return taken;
        },
        // drain 后预算超限的回滚：按入队顺序放回同会话队列项之间（保持 FIFO），并改投 queue。
        restoreItems(list: any, delivery: any = 'queue') {
            const next = delivery === 'steer' ? 'steer' : 'queue';
            const restored = (list || []).slice();
            if (!restored.length) return;
            for (const item of restored) item.delivery = blockedByMissingMedia(item)?'queue':next;
            const sessionId = restored[0].sessionId;
            // 新条目按 seq 定序，避免同毫秒 ts 相同时误插；旧快照没有 seq 时保持原回落逻辑。
            const useSeq = restored.every((item: any) => queueItemOrder(item) > 0);
            if (useSeq) restored.sort((a: any, b: any) => queueItemOrder(a) - queueItemOrder(b));
            // 逐条归位，不能把整批插到最后一个回滚项之前——否则 q1,steerA,q2,steerB
            // drain 后会变成 q1,q2,steerA,steerB，破坏原始交错顺序。
            for (const item of restored) {
                let insertAt = items.length;
                for (let i = 0; i < items.length; i++) {
                    if (items[i].sessionId !== sessionId) continue;
                    const existingSeq = queueItemOrder(items[i]);
                    const later = useSeq && existingSeq > 0
                        ? existingSeq > queueItemOrder(item)
                        : (Number(items[i].ts) || 0) > (Number(item.ts) || 0);
                    if (later) {
                        insertAt = i;
                        break;
                    }
                }
                items.splice(insertAt, 0, item);
            }
        },
        fallbackSteerToQueue(sessionId: any) {
            let changed = false;
            for (const item of items) {
                if (item.sessionId === sessionId && item.delivery === 'steer') {
                    item.delivery = 'queue';
                    changed = true;
                }
            }
            return changed;
        },
        clearSteer(sessionId: any) {
            const dropped = items.filter((item: any) => item.sessionId === sessionId && item.delivery === 'steer');
            if (!dropped.length) return [];
            items = items.filter((item: any) => !dropped.includes(item));
            return dropped;
        },
        clearForSession(sessionId: any) {
            items = items.filter((item: any) => item.sessionId !== sessionId);
        },
        clearAll() {
            items = [];
        },
        // 重启恢复：原样收回快照条目（保留原 id / ts / delivery / roundId）。不触发
        // onChange——恢复的旧条目不该去唤醒 wait_agent。调用方负责去重与失效过滤。
        restore(restored: any) {
            const list = (Array.isArray(restored) ? restored : []).filter((item: any) => item && item.id && item.sessionId);
            if (!list.length) return false;
            // 新快照带 seq，恢复时按 seq 排序；旧快照没有 seq 时保留原数组顺序，避免破坏旧数据。
            const ordered = list.every((item: any) => queueItemOrder(item) > 0)
                ? list.slice().sort(compareQueueItemOrder)
                : list;
            for (const item of ordered) {
                items.push(blockedByMissingMedia(item) && item.delivery==='steer'?{...item,delivery:'queue'}:item);
                queueItemOrderSeq = Math.max(queueItemOrderSeq, queueItemOrder(item));
            }
            return true;
        },
        // 跨端同步快照（深拷贝：改快照不影响队列本体）。
        snapshot: (sessionId: any) => ({
            sessionId,
            items: items.filter((item: any) => item.sessionId === sessionId).map(copyQueueItem),
        }),
    };
}

/**
 * createAIMessageQueue 的依赖。
 *
 * 值类型按**本模块内实际的 `ctx.xxx` 用法**写（依赖倒置第 1 步起的形式是「一律 any」，
 * deps 契约类型化 S5 把它收窄到真实签名）。三条口径：
 * - 横切概念取 S0 类型（`el` → `AIDomRefs`、`flash` → `AIFlash`、`currentSession` →
 *   `SessionLike`）；
 * - **可缺省的能力显式写成 `X | null`**：起轮内核 / 会话查询 / 未读标记 / 失败文案在测试桩里
 *   可能不注入（代码里都有 `typeof … === 'function'` 的降级分支），把降级写进类型比留 `any` 诚实；
 * - 参数确实是宿主的任意内建对象（起轮结果 / 计划对象 / 附件）时写 `unknown`，
 *   由消费处自己收窄——`any` 会让拼错字段名一路静默到运行时。
 */
export type AIMessageQueueDeps = {
    /** 宿主界面重绘出口（D 类：散回调收成 1 个契约，见 core/ai-ui-port.ts）。 */
    ui: AIUiPort;
    refreshActivity?:()=>void;
    /** 输入区捕获；null = 输入区没内容（只带附件不算，由 composer 判定）。 */
    captureComposerMessage: () => ComposerMessagePayload | null;
    /** 会话 id → 压缩中的 oneShot（null = 没在压缩）；只喂忙探针。 */
    compactOf: (sessionId: unknown) => unknown;
    /** 该会话是否有未结算的提问（存在性判断：队列只需要知道输入区是否被接管）。 */
    hasPendingAsk: (sessionId: string) => boolean;
    /** 面板当前会话；无当前会话时为 null。 */
    currentSession: () => SessionLike | null;
    /** 起轮失败的文案（与手动发送同一张表，queued 语境的措辞由宿主负责）。 */
    describeTurnFailure: (result: unknown, session: SessionLike | null) => string;
    /** 取回排队项到输入区编辑。 */
    editQueuedMessage: (item: QueueItem) => void;
    el: AIDomRefs;
    flash: AIFlash;
    /** 输入区已附加的附件（判「有内容可排」：文字或附件任一）。 */
    getAttachments: () => unknown[];
    /** 被「继续规划」忽略掉的计划 key。 */
    getDismissedPlanApproval: (key:string) => string;
    /** 当前查看会话的流（本模块只读 sessionId / roundId / stopped / finished 四个标记）。 */
    getStream: () => {sessionId?: string; roundId?: string; stopped?: boolean; finished?: boolean} | null;
    /** 输入框内容交给斜杠命令域处理；返回是否被当成命令吃掉。 */
    handleSlashText: (text: string) => unknown;
    /** 信箱等待者（wait_agent 的调用方）：只在插话入队时被唤醒，排队消息不打扰等待。 */
    inboxWaiters: {notify: (sessionId: string, source: string, detail?: {kind?: string; label?: string; id?: string}) => number | void} | null;
    /** 失败提醒（状态栏 + 系统通知）：排队消息没发出去时用户必须看得见。 */
    notifyFailure: (title: string, body: string, opts: {key: string; kind: string; sessionId: string}) => void;
    /** 内核预检拦下（over_budget）时的兜底钩子（宿主触发一次自动压缩）。 */
    onQueueOverBudget: ((session: SessionLike, tokens?: number) => void) | null;
    /** 该会话待批准的计划（没有则 null；判定本体在 chat/ai-plan-approval）。 */
    planApprovalMessage: (session: SessionLike) => unknown;
    /** 浮层重定位（队列高度变化后要重算锚点）。 */
    positionOverlays: () => void;
    /** 按 id 查会话（后台会话冲刷用）；未注入时退回 currentSession。 */
    sessionById: ((sessionId: string) => SessionLike | null) | null;
    setDismissedPlanApproval: (key:string,id?:string) => void;
    /** 会话未读标记（内容仍留在队列，不能让用户漏掉）。 */
    setSessionUnread: ((session: SessionLike, kind: 'done' | 'error') => void) | null;
    /** 会话级起轮内核（所有会话同一条路径）；未注入时「不发送、留队」。 */
    startSessionTurn: ((
        session: SessionLike,
        text: string,
        opts: {attachments: unknown; allowPendingEdit: boolean; truncateAt: null; preserveScroll: boolean},
    ) => Promise<{ok?: boolean; reason?: string; error?: string} | null>) | null;
    /** 停当前流的生成。 */
    stopGeneration: (stream?: unknown, byUser?: boolean) => unknown;
    /** 会话 id → 在跑的流（`has` 判忙，`.get` 取流）。 */
    streams: ReadonlyMap<string, unknown>;
    /** 当前查看会话的流镜像（刷新队列壳时先同步一次）。 */
    syncStreamView: () => unknown;
    /** 视频 steer 的协议门禁（与正常发送同源：模型条目未勾选视频输入时不许插话）。 */
    videoSteerAllowed: (session: SessionLike) => boolean;
};

export function createAIMessageQueue(ctx: AIMessageQueueDeps) {
    const el = ctx.el;
    // 队列所有权在本模块（阶段 A 迁移）：panel / composer / 设置页一律经下面这组 API 访问，不再各自持有数组引用
    // ——历史上所有权在 panel、flush 调用点散布在三处，容易漏刷。入队即唤醒 wait_agent 的调用方：主代理可能在等
    // 「用户插话 / 排队消息」。只唤醒不注入——真正注入仍在轮边界（flushMessageQueue / steer 边界），在工具调用中间插消息会破坏轮次模型。
    const model = createQueueModel({
        onChange: (item: any) => {
            // 只有插话（steer）唤醒 wait_agent：排队消息（queue）不打扰等待——它按排队语义在本轮结束后由 flushMessageQueue
            // 送达，唤醒只会让等待白醒一轮（注入仍只在轮边界，wait 拿不到排队消息的内容）。来源随 notify 带回，供 waitForInbox 按来源分文案。
            const waiter = ctx.inboxWaiters;
            if (waiter && typeof waiter.notify === 'function' && item && item.sessionId
                && item.delivery === 'steer') {
                waiter.notify(item.sessionId, 'steer', {kind: 'steer'});
            }
        },
    });
    // 单次放行纯内存侧表挂钩：队列 item 字面量与 persistSafeItem 快照均不携带放行字段。
    // 入队时若 Switch 处于关则捕获本条敏感原值集合并立刻复位 Switch 为开。
    const wrapEnqueue = (orig: (payload: any) => any) => (payload: any) => {
        const item = orig(payload);
        if (item && !getComposerSwitchChecked(item.sessionId)) {
            sharedRawPassTable.set(item.id, computeRawValuesForText(String(item.text || ''), item.attachments));
            setComposerSwitchChecked(item.sessionId, true);
        }
        return item;
    };
    model.enqueue = wrapEnqueue(model.enqueue.bind(model));
    model.enqueueFront = wrapEnqueue(model.enqueueFront.bind(model));
    const baseClearSteer = model.clearSteer.bind(model);
    model.clearSteer = (sessionId: any) => {
        const dropped = baseClearSteer(sessionId);
        for (const item of dropped) sharedRawPassTable.delete(item?.id);
        return dropped;
    };
    const baseClearSession = model.clearForSession.bind(model);
    model.clearForSession = (sessionId: any) => {
        for (const item of model.forSession(sessionId)) sharedRawPassTable.delete(item?.id);
        baseClearSession(sessionId);
    };
    const baseClearAll = model.clearAll.bind(model);
    model.clearAll = () => {
        baseClearAll();
        sharedRawPassTable.clear();
    };
    const interjectPending = new Set();  // sessionId：该会话有一条「抢占」消息待优先发送
    // 停止后队列暂停：用户点停止后排队消息不再自动冲刷，等用户点【继续】才发
    // （对齐 ZCode：stop 保留队列 + autoDrain=false + pauseReason=stopped + 显式 resume）。
    const queuePaused = new Set();      // sessionId：该会话的队列处于「停止后暂停」态
    const flushingSessions = new Map<string, {cleared: boolean}>();
    const flushRetries = new Map<string, ReturnType<typeof setTimeout>>();
    // 拖动排序：内核在起拖时快照行几何，拖动中不重绘队列（重绘会换掉行 DOM、打断拖拽）。
    let panelQueue: ReturnType<typeof mountSessionQueue> | undefined;
    const streams = ctx.streams;
    const flash = ctx.flash;
    const notifyFailure = typeof ctx.notifyFailure === 'function' ? ctx.notifyFailure : () => {};
    const positionOverlays = ctx.positionOverlays;
    const compactOf = ctx.compactOf;
    const currentSession = ctx.currentSession;
    const syncStreamView = ctx.syncStreamView;
    const planApprovalMessage = ctx.planApprovalMessage;
    const editQueuedMessage = ctx.editQueuedMessage;
    const captureComposerMessage = ctx.captureComposerMessage;
    const handleSlashText = ctx.handleSlashText;
    const stopGeneration = ctx.stopGeneration;
    const hasPendingAsk = ctx.hasPendingAsk;
    const getAttachments = ctx.getAttachments;
    const getDismissedPlanApproval = ctx.getDismissedPlanApproval;
    const setDismissedPlanApproval = ctx.setDismissedPlanApproval;
    const getStream = ctx.getStream;
    const videoSteerAllowed = ctx.videoSteerAllowed;
    // 起轮依赖（所有会话共用一条路径）：会话查询 / 内核起轮 / 未读标记 / 失败文案。
    // 旧调用方（测试桩）没传 startSessionTurn 时降级为「不发送、留队」。
    const sessionById = typeof ctx.sessionById === 'function' ? ctx.sessionById : null;
    const startSessionTurn = typeof ctx.startSessionTurn === 'function' ? ctx.startSessionTurn : null;
    const setSessionUnread = typeof ctx.setSessionUnread === 'function' ? ctx.setSessionUnread : null;
    // 失败文案单一来源在 panel（turnStartFailureText），queued=true 时它负责「留在队列」措辞；
    // 队列侧不另写一套 reason → 人话映射。
    const describeTurnFailure = typeof ctx.describeTurnFailure === 'function' ? ctx.describeTurnFailure : null;
    // 内核预检拦下（over_budget）时的兜底钩子：panel 注入 maybeAutoCompact，
    // 让「队列消息塞不下」也能自动腾地方（与手动路径 autoCompactOnGateBlocked 对称）。
    const onQueueOverBudget = typeof ctx.onQueueOverBudget === 'function' ? ctx.onQueueOverBudget : null;

    // 会话查询：显式 id 优先；没注入 sessionById 时退回 currentSession（单会话测试桩）。
    function sessionOf(sessionId: any) {
        if (!sessionId) return null;
        if (sessionById) return sessionById(sessionId) || null;
        const cur = typeof currentSession === 'function' ? currentSession() : null;
        return cur && cur.id === sessionId ? cur : null;
    }

    // 会话是否忙（生成中 / 压缩中）：队列一律等服务。判定本体在 ai-session-scope.js
    // （与面板、子代理信箱、起轮内核同一口径），这里只注入 streams / compactOf。
    const sessionBusy = createSessionBusyProbe({streams, compactOf});

    // 当前查看会话的流是否还能接受 steer：已停止 / 已收尾的流不再收——stopGeneration 后
    // 最多 1.2s 内 streams 仍登记着它，此时入队 steer 会被 finishStream 的 clearSteer 丢掉。
    function liveSteerableStream(sessionId: any) {
        const live = (streams?.get?.(sessionId) as any) || getStream?.();
        if (!live || live.sessionId !== sessionId) return null;
        if (live.stopped || live.finished) return null;
        return live;
    }

    function queueSorter(el:{queue:HTMLElement},currentSession:()=>any,currentQueueItems:()=>QueueItem[],
            renderMessageQueue:()=>void,finish:()=>void) {
        // 拖动排序：内核在起拖时快照行几何，让位用 transform（见 core/ui/drag-reorder.ts）。
        // 队列行分「排队 / 插话」两条车道：插话由 drainSteer 一次性先取，跨车道拖动不会改变
        // 实际发送时机，所以 canDrop 直接禁掉——避免「拖了但没反应」的错觉。
        function sameQueueLane(draggedId: any, targetId: any): boolean {
            const list = currentQueueItems();
            const a = list.find((item: any) => item.id === draggedId);
            const b = list.find((item: any) => item.id === targetId);
            return !!(a && b && a.delivery === b.delivery);
        }

        function mountQueueReorder() {
            return createDragReorder({
                container: el.queue,
                itemSelector: '.ai-queue-row[data-queue-id]',
                handleSelector: '.ai-queue-drag',
                axis: 'y',
                // 插入位占位框：拖动行原位收起，落点显示同尺寸空框
                mode: 'slot',
                // 键盘排序：聚焦手柄 Space 拾起、方向键移动、Esc 取消；播报用消息摘要
                keyboard: {
                    labelOf: (id: string) => {
                        const item = currentQueueItems().find((entry: any) => entry && entry.id === id);
                        const text = String((item && item.text) || '').replace(/\s+/g, ' ').trim();
                        if (!text) return '排队消息';
                        return text.length > 24 ? text.slice(0, 24) + '…' : text;
                    },
                },
                canDrop: (draggedId: string, targetId: string) => sameQueueLane(draggedId, targetId),
                onDrop: (draggedId: string, targetId: string, before: boolean) => {
                    if (!sameQueueLane(draggedId, targetId)) {
                        flash('排队与插话是两条车道：跨车道拖动不会改变发送顺序', true);
                        return;
                    }
                    reorderQueueItem(draggedId, targetId, !before);
                },
                onDragEnd: () => {
                    finish();
                },
            });
        }

        // 把拖动项放到目标项之前 / 之后（只重排当前会话，其它会话槽位不动）。
        function reorderQueueItem(draggedId: any, targetId: any, after: any) {
            if (!draggedId || !targetId || draggedId === targetId) return;
            const session = currentSession();
            if (!session) return;
            const ids = model.forSession(session.id).map((item: any) => item.id);
            const from = ids.indexOf(draggedId);
            if (from < 0) return;
            ids.splice(from, 1);
            let to = ids.indexOf(targetId);
            if (to < 0) return;
            if (after) to += 1;
            ids.splice(to, 0, draggedId);
            if (model.reorderSession(session.id, ids)) renderMessageQueue();
        }

        return mountQueueReorder();
    }

    // 队列快照写盘：渲染后全量覆盖（清空 / 移除等不一定走渲染的变更点在 API 层单独挂）。
    // 超预算 / 存储不可用时清键放弃——快照是尽力而为的兜底，不能反过来撑爆 localStorage。
    function persistQueueSnapshot() {
        let payload;
        try {
            payload = JSON.stringify(model.all().map(persistSafeItem));
        } catch (e) {
            return; // 尽力而为路径：条目里出现无法序列化的字段就放弃这次快照，不影响内存队列
        }
        if (!payload || payload.length > QUEUE_STORAGE_BUDGET) {
            kvRemove(QUEUE_STORAGE_KEY);
            return;
        }
        kvSet(QUEUE_STORAGE_KEY, payload);
    }

    // 启动恢复：读盘完成后调用一次（sessionLookup 校验会话还在且未归档，返回会话或空值）。
    // 恢复后立刻回写一次快照，把失效条目从存储里清掉。
    function restorePersistedQueue(sessionLookup: any) {
        const list = kvGetJson(QUEUE_STORAGE_KEY, []);
        if (!Array.isArray(list)) return 0;
        const existing = new Set(model.all().map((item: any) => item.id));
        const restored = restorableQueueItems(list, existing, sessionLookup);
        if (!model.restore(restored)) return 0;
        persistQueueSnapshot();
        renderMessageQueue();
        return restored.length;
    }

    function paintQueue(queue:HTMLElement,session:any,items:QueueItem[],actions:{
        edit:(item:QueueItem)=>void;active:()=>boolean;reopen?:()=>void;
    }){
        const reminder=reminderFor(session);
        queue.innerHTML='';
        queue.classList.toggle('hidden',!items.length && !reminder);
        if(session && reminder) appendPlanReminder(queue,session.id,actions.reopen);
        if(session) renderQueueRows({queue},session,items,actions.edit,actions.active);
    }
    function renderMessageQueue() {
        if (el.queue && !panelQueue) {
            panelQueue=mountSessionQueue(el.queue,currentSession,editQueuedMessage,{position:positionOverlays});
        }
        if(el.queue) syncStreamView();
        ctx.refreshActivity?.();
        for(const refresh of queueViews) refresh();
        if(!el.queue) return;
        persistQueueSnapshot();
    }

    function renderQueueRows(el:{queue:HTMLElement},session:any,items:QueueItem[],
        editQueuedMessage:(item:QueueItem)=>void,allowed:()=>boolean) {
        const paused = !!(session && queuePaused.has(session.id) && items.length);
        if (paused) {
            const row = document.createElement('div');
            row.className = 'ai-queue-row ai-queue-paused';
            const badge = document.createElement('span');
            badge.className = 'ai-queue-badge';
            badge.textContent = '已停止';
            const text = document.createElement('span');
            text.className = 'ai-queue-text';
            text.textContent = '队列已暂停：排队消息不会自动发送';
            const resume = createButton({label:'继续',appearance:'plain'});
            resume.type = 'button';
            resume.className = 'ai-queue-action';
            resume.textContent = '继续';
            resume.dataset.tip = '继续发送排队消息';
            resume.setAttribute('aria-label', '继续发送排队消息');
            resume.addEventListener('click', () => {
                if (!allowed()) return;
                queuePaused.delete(session.id);
                renderMessageQueue();
                flushMessageQueue(session.id);
            });
            row.append(badge, text, resume);
            el.queue.appendChild(row);
        }
        for (const item of items) {
            const row = document.createElement('div');
            row.className = 'ai-queue-row';
            // 拖动排序手柄（3×3 点阵）：只让手柄可拖，行内按钮仍可正常点击。
            const handle = document.createElement('span');
            handle.className = 'ai-queue-drag';
            handle.dataset.tip = '拖动排序：调整排队消息的发送顺序';
            handle.setAttribute('aria-label', '拖动排序');
            handle.innerHTML = iconSvg('grip', 12);
            // draggable 由 core/ui/drag-reorder 统一设置：只认这个手柄，行内按钮不会误拖。
            row.dataset.queueId = item.id;
            const steering = item.delivery === 'steer';
            const badge = document.createElement('span');
            badge.className = 'ai-queue-badge';
            // 两条车道用不同颜色：排队=蓝（accent），插话=琥珀（warn）
            badge.classList.toggle('is-steer', steering);
            const missing=blockedByMissingMedia(item);
            badge.textContent = missing ? '缺图' : steering ? '插话' : '排队';
            const text = document.createElement('span');
            text.className = 'ai-queue-text';
            const imageCount = (item.attachments || []).filter((att: any) => att.kind === 'image').length;
            const attachCount = (item.attachments || []).filter((att: any) => att.kind !== 'image' && att.kind !== 'missing-media').length;
            const meta: any[] = [];
            if (imageCount) meta.push(imageCount + ' 张图片');
            if (attachCount) meta.push(attachCount + ' 个附件');
            text.textContent = (item.text || '（无文字）') + (meta.length ? ' · ' + meta.join(' · ') : '');
            const edit = createButton({label:'编辑',appearance:'plain'});
            edit.type = 'button';
            edit.className = 'ai-queue-action ai-queue-icon';
            edit.innerHTML = iconSvg('rename', 12);
            const warning='图片未恢复，请取回编辑并重新附加，或移除这条消息';
            if (missing) text.textContent=warning+' · '+text.textContent;
            edit.dataset.tip = missing ? warning : '编辑：取回输入区重新编辑，附件一并带回';
            edit.setAttribute('aria-label', '编辑排队消息');
            edit.addEventListener('click', () => { if (allowed()) editQueuedMessage(item); });
            const interject = createButton({label:'插话',appearance:'plain'});
            interject.type = 'button';
            interject.className = 'ai-queue-action';
            interject.textContent = steering ? '排队' : '插话';
            interject.dataset.tip = steering
                ? '撤回插话，改回当前轮结束后发送'
                : '在当前轮的下一个工具边界注入，不打断当前工作';
            interject.addEventListener('click', () => {
                if (!allowed()) return;
                if (steering) {
                    if (model.setDelivery(item, 'queue')) {
                        renderMessageQueue();
                        flash('已改回排队：本轮结束后发送');
                    }
                    return;
                }
                // 不可 steer 的状态（压缩中）静默保持排队；轮已结束则按普通发送冲刷。
                if (compactOf(item.sessionId)) {
                    flash('正在压缩上下文，消息保持排队');
                    return;
                }
                if (!streams.has(item.sessionId)) {
                    flushMessageQueue(item.sessionId);
                    return;
                }
                if (!liveSteerableStream(item.sessionId)) {
                    // 停止 / 收尾窗口：改投 steer 必被清掉，保持排队并登记待冲刷。
                    interjectPending.add(item.sessionId);
                    flash('当前轮正在停止，消息将随后发送');
                    return;
                }
                if (model.setDelivery(item, 'steer')) {
                    renderMessageQueue();
                    flash('已改为插话：将在下一个工具边界生效');
                }
            });
            const preempt = createButton({label:'抢占',appearance:'plain'});
            preempt.type = 'button';
            preempt.className = 'ai-queue-action ai-queue-icon';
            preempt.innerHTML = iconSvg('zap', 12);
            preempt.dataset.tip = '抢占：停止当前回复并立即发送这条消息';
            preempt.setAttribute('aria-label', '抢占发送');
            // 只有当前轮还活着（含停止收尾窗口）时才有抢占语义；空闲时队列会自行冲刷。
            if (streams.has(item.sessionId)) preempt.addEventListener('click', () => { if (allowed()) preemptQueuedItem(item); });
            else preempt.classList.add('hidden');
            const remove = createButton({label:'移除',appearance:'plain'});
            remove.type = 'button';
            remove.className = 'ai-queue-action';
            remove.textContent = '×';
            remove.dataset.tip = '移除这条排队消息';
            remove.addEventListener('click', () => {
                if (!allowed()) return;
                sharedRawPassTable.delete(item.id);
                model.remove(item);
                renderMessageQueue();
            });
            if (missing) row.append(handle, badge, text, edit, remove);
            else row.append(handle, badge, text, edit, interject, preempt, remove);
            if (sharedRawPassTable.has(item.id)) {
                const rawTag = document.createElement('span');
                rawTag.className = 'ai-queue-raw-badge';
                rawTag.textContent = '原文';
                rawTag.dataset.tip = '本条入队时关闭了单次脱敏：发出后下一条自动恢复';
                badge.after(rawTag);
            }
            el.queue.appendChild(row);
        }
    }

    const queueViews = new Set<()=>void>();
    const draftChecks = new Set<(id:string)=>boolean>();
    function reminderFor(session:any) {
        const plan = session && planApprovalMessage ? planApprovalMessage(session) : null;
        const planKey = plan ? planApprovalKey(session, plan) : '';
        // 横条只在「用户点了继续规划、但还没发出修订消息」时作为回到审批卡的入口出现。
        // 用户一旦发言（ts 晚于计划提交），说明已在继续规划，横条收起，不再反复提示批准。
        return !!(plan && getDismissedPlanApproval(planKey) === planKey &&
            planAwaitingUserReply(session));
    }
    function appendPlanReminder(queue:HTMLElement,id:string,reopen?:()=>void) {
        const row = document.createElement('div');
        row.className = 'ai-queue-row ai-plan-reminder';
        const badge = document.createElement('span');
        badge.className = 'ai-queue-badge';
        badge.textContent = '计划';
        const text = document.createElement('span');
        text.className = 'ai-queue-text';
        text.textContent = '计划等待批准';
        const view = createButton({label: '查看', appearance: 'plain', className: 'ai-queue-action'});
        view.addEventListener('click', () => {
            setDismissedPlanApproval('',id);
            ctx.ui.updateComposerTakeover(true);
            reopen?.();
            renderMessageQueue();
        });
        row.append(badge, text, view);
        queue.appendChild(row);
    }

    function mountSessionQueue(queue:HTMLElement,sessionOf:()=>any,edit:(item:QueueItem)=>void,
            {hasDraft,reopen,position=()=>{}}:{hasDraft?:()=>boolean;reopen?:()=>void;position?:()=>void}) {
        let queueHeightAnim:Animation|null=null;
        function animateQueue(oldHeight:number,wasHidden:boolean){
            // 队列增减/清空的收缩/展开动画。display:none 无法做高度动画，所以清空（新态 hidden）
            // 时先临时撤掉 hidden、从旧高度收到 0，结束后再补回；出现（旧态 hidden）时从 0 展开到新高度。
            const nowHidden = queue.classList.contains('hidden');
            const newHeight = nowHidden ? 0 : queue.getBoundingClientRect().height;
            const reduce = !!(typeof window !== 'undefined' && window.matchMedia &&
                window.matchMedia('(prefers-reduced-motion: reduce)').matches);
            const canAnimate = typeof queue.animate === 'function';
            if (shouldAnimateLayout(oldHeight, newHeight, reduce, canAnimate)) {
                if (nowHidden) queue.classList.remove('hidden');
                // 新动画来了先取消旧的：cancel 会触发旧 finish，把 hidden 状态按旧目标收口——
                // 随后新动画按新目标重建，最终状态以最后一次渲染为准。
                if (queueHeightAnim) queueHeightAnim.cancel();
                const anim = queue.animate(heightKeyframes(oldHeight, newHeight), LAYOUT_MOTION_OPTIONS);
                queueHeightAnim = anim;
                const finish = () => {
                    const stale = queueHeightAnim !== anim;
                    if (!stale) queueHeightAnim = null;
                    // cancel 事件是异步排队的：闭包里的 nowHidden 可能已经过期
                    //（期间删空又快速入队）。只有「仍是当前动画」且「此刻队列真的为空」
                    // 才补 hidden，否则会把有消息的队列一起藏掉。
                    if (nowHidden && !stale && !queue.querySelector('[data-queue-id]')) {
                        queue.classList.add('hidden');
                    }
                    position();
                };
                anim.addEventListener('finish', finish, {once: true});
                anim.addEventListener('cancel', finish, {once: true});
                // height 参与布局、逐帧改变堆叠区高度：贴底态逐帧补底，padding 平滑跟随。
                const follow = () => {
                    if (!mounted || anim.playState === 'finished' || anim.playState === 'idle') return;
                    position();
                    requestAnimationFrame(follow);
                };
                requestAnimationFrame(follow);
            }
        }

        const currentQueueItems = () => model.forSession(sessionOf()?.id || '');
        let mounted=true, previous='', previousSession:unknown;
        const check=(id:string)=>sessionOf()?.id===id && !!hasDraft?.();
        draftChecks.add(check);
        const refresh = () => {
            if (!mounted || sorter.isDragging()) return;
            const session=sessionOf();
            const items=currentQueueItems();
            const reminder=reminderFor(session);
            const key=JSON.stringify([reminder,session?.id,queuePaused.has(session?.id),streams.has(session?.id),
                items.map((item:any)=>[item.id,item.delivery])]);
            if (session===previousSession && key===previous) return;
            previousSession=session;
            previous=key;
            const wasHidden=queue.classList.contains('hidden');
            const oldHeight=wasHidden?0:queue.getBoundingClientRect().height;
            paintQueue(queue,session,items,{edit,active:()=>mounted && sessionOf()===session,reopen});
            sorter.refresh();
            position();
            animateQueue(oldHeight,wasHidden);
        };
        const sorter=queueSorter({queue},sessionOf,currentQueueItems,renderMessageQueue,refresh);
        queueViews.add(refresh);
        return {refresh,dispose:()=>{mounted=false;queueHeightAnim?.cancel();draftChecks.delete(check);queueViews.delete(refresh);sorter.destroy();}};
    }

    // plain 表示上游已完成命令判定；其余入口也只接管已注册的完整系统命令。
    function enqueueComposerMessage(opts: any) {
        if (!syncStreamView() && !compactOf((currentSession() || {}).id)) return false;
        const text = el.input ? String(composerControl(el.input).value || '').trim() : '';
        if (!(opts && opts.plain) && composerCommandOf(text)) {
            handleSlashText(text);
            return true;
        }
        const payload = captureComposerMessage();
        if (!payload) return false;
        // 停止收尾窗口（流还登记着但已 stopped/finished）：本轮收尾的 shouldFlush 只认
        // interjectPending，不登记的话这条排队消息会滞留到下次切换会话才有机会发出。
        const session = currentSession();
        return enqueuePayload(session,payload);
    }

    function enqueuePayload(session:any,payload:any) {
        releasePauseForSubmit(session && session.id);
        if (session && !liveSteerableStream(session.id)) interjectPending.add(session.id);
        const item = model.enqueue(payload);
        renderMessageQueue();
        flash('已加入排队：' + (item.text ? item.text.slice(0, 24) : '图片'));
        return true;
    }

    // 插话（steer）：不打断当前轮，条目以 delivery:'steer' 留在队列，下一个工具边界注入。
    // 压缩中 / 空闲 / 带文件类附件时静默降级为排队（不报错，见方案 §4.5）。
    function interjectComposerMessage(opts: any) {
        const session = currentSession();
        if (!session) return;
        const text = el.input ? String(composerControl(el.input).value || '').trim() : '';
        if (!(opts && opts.plain) && composerCommandOf(text)) {
            handleSlashText(text);
            return;
        }
        const payload = captureComposerMessage();
        if (!payload) return;
        steerPayload(session,payload);
    }

    function steerPayload(session:any,payload:any) {
        // 用户主动插话 = 明确「继续」：遗留的停止后暂停态一并解除，否则降级入队的条目不会冲刷。
        releasePauseForSubmit(session.id);
        if (compactOf(session.id)) {
            model.enqueue(payload);
            renderMessageQueue();
            flash('正在压缩上下文，消息已排队');
            return;
        }
        if (!streams.has(session.id)) {
            model.enqueue(payload);
            renderMessageQueue();
            flushMessageQueue(session.id);
            return;
        }
        const live = liveSteerableStream(session.id);
        if (!live) {
            // 停止 / 收尾窗口（stopGeneration 已置 stopped、finishStream 还没跑）：此时入队
            // steer 会被收尾的 clearSteer 丢弃，降级为排队并登记待冲刷，消息不丢。
            model.enqueue(payload);
            interjectPending.add(session.id);
            renderMessageQueue();
            flash('当前轮已停止，消息将在收尾后发送');
            return;
        }
        // 第一版 steer 只支持文字 + 引用 markup + 图片/视频：文件 / 技能 / 选区附件
        // 需要在轮中重组 <attachments> 环境块，直接按排队处理。
        const unsupported = (payload.attachments || []).some((att: any) =>
            att.kind !== 'image' && att.kind !== 'video' && att.kind !== AI_QUOTE_KIND);
        if (unsupported) {
            model.enqueue(payload);
            renderMessageQueue();
            flash('文件附件将随下一轮发送：已排队');
            return;
        }
        // 视频 steer 与正常发送走同一条协议门禁：否则历史里会留下一条每轮请求都被拒收的视频消息。
        const hasVideo = (payload.attachments || []).some((att: any) => att.kind === 'video');
        if (hasVideo && !videoSteerAllowed(session)) {
            model.enqueue(payload);
            renderMessageQueue();
            flash('当前模型或协议不支持视频输入：已改为排队，请换模型或移除视频', true);
            return;
        }
        model.enqueue({...payload, delivery: 'steer', roundId: live.roundId || ''});
        renderMessageQueue();
        flash('已插话：将在下一个工具边界生效');
    }

    // 抢占 = 立即发出这条消息：待批准的计划卡收起让路（只改显示、计划保持 pending，
    // 队列上方出现「计划等待批准 · 查看」入口，随时可回到批准卡）。流式期间卡片本就
    // 不显示（planApprovalMessage 对未注销的流返回 null），这里覆盖「轮已空闲、卡正
    // 显示」的直冲刷分支；收尾竞态由 ai-panel.js finishStream 的同款收起兜底。
    function dismissPendingPlanCard(session: any) {
        if (!session || typeof planApprovalMessage !== 'function' ||
            typeof getDismissedPlanApproval !== 'function' || typeof setDismissedPlanApproval !== 'function') return;
        const plan = planApprovalMessage(session);
        if (!plan) return;
        const key = typeof planApprovalKey === 'function' ? planApprovalKey(session, plan) : '';
        if (!key || getDismissedPlanApproval(key) === key) return;
        setDismissedPlanApproval(key);
        if (typeof ctx.ui.updateComposerTakeover === 'function') ctx.ui.updateComposerTakeover(true);
    }

    // 抢占（preempt）：停掉当前轮，消息作为普通用户消息开新一轮（原「插话」语义）。
    function preemptComposerMessage(opts: any) {
        const session = currentSession();
        if (!session) return;
        if (blockedByMissingMedia({attachments:getAttachments?.()})) {
            flash('图片未恢复，请移除并重新附加',true);
            return;
        }
        // 抢占 = 立即发出 + 后续自动冲刷，不该被暂停：清掉可能遗留的暂停态与 pauseOnce
        // 标记（用户先停止再抢占时，stopGeneration 置的 pauseOnce 会让抢占后的轮也暂停）。
        queuePaused.delete(session.id);
        const preemptStream = streams.get(session.id) as any;
        if (preemptStream) preemptStream.pauseOnce = false;
        const text = el.input ? String(composerControl(el.input).value || '').trim() : '';
        if (!(opts && opts.plain) && composerCommandOf(text)) {
            handleSlashText(text);
            return;
        }
        const payload = captureComposerMessage();
        if (!payload) return;
        preemptPayload(session,payload);
    }

    function preemptPayload(session:any,payload:any) {
        // 轮已空闲且计划卡正显示时先收起让路；流式 / 收尾窗口交给 finishStream 兜底
        dismissPendingPlanCard(session);
        if (compactOf(session.id)) {
            model.enqueue(payload);
            renderMessageQueue();
            flash('正在压缩上下文，消息已排队');
            return;
        }
        if (!streams.has(session.id)) {
            model.enqueue(payload);
            renderMessageQueue();
            flushMessageQueue(session.id);
            return;
        }
        if (!liveSteerableStream(session.id)) {
            // 已在停止 / 收尾：不再重复 stopGeneration，消息插到队首由收尾冲刷。
            // 收尾的 finishStream 会 clearSteer，先把其它 steer 降级保留，避免连带丢失。
            model.fallbackSteerToQueue(session.id);
            model.enqueueFront(payload);
            interjectPending.add(session.id);
            renderMessageQueue();
            flash('当前轮正在停止，消息将随后发送');
            return;
        }
        // 抢占 = 放弃当前任务：steer 统一降级为 queue 保留（本条 payload 是 queue，不受影响），
        // 它们会在本条发出后按 FIFO 依次冲刷。stopGeneration 现在同样降级不丢弃，这里是双保险。
        model.fallbackSteerToQueue(session.id);
        model.enqueueFront(payload);
        renderMessageQueue();
        flash('已抢占：正在停止当前回复…');
        interjectPending.add(session.id);
        stopGeneration(streams.get(session.id));
    }

    // 所有输入区按明确的会话 ID 投递，侧聊额外校验父会话。
    function queueComposerPayload(id:string,text:string,attachments:any[],intent:string,composerLayout?:ComposerMessageLayout) {
        const session:any = sessionOf(id);
        if (!session || session._stub || session.archivedAt || session._loadError ||
            (session.sideOf && (session.sideChatMode!=='work' || session.sideOf!==currentSession()?.id)) ||
            !conversationCommandAllowed(conversationKind(session),text,session) ||
            !workSideAllowed(session,sessionOf) || (intent !== 'resume' && !text.trim() && !attachments.length)) return {ok:false};
        if (intent === 'resume') {
            resumeQueue(id);
            return {ok:true};
        }
        const live:any = streams.get?.(id) || (currentSession()?.id===id && syncStreamView());
        if ((!live && !compactOf(id)) || (live && live.sessionId !== id)) return {ok:false};
        const payload = {sessionId:id,text,attachments,composerLayout};
        if (blockedByMissingMedia(payload)) {
            flash('图片未恢复，请移除并重新附加',true);
            return {ok:false};
        }
        if (intent !== 'steer' && intent !== 'preempt') return {ok:enqueuePayload(session,payload)};
        releasePauseForSubmit(id);
        if(intent==='preempt' && live) live.pauseOnce=false;
        if (intent === 'steer') steerPayload(session,payload);
        else preemptPayload(session,payload);
        return {ok:true};
    }

    // 队列行「抢占」：停掉当前轮，把这条消息作为普通用户消息立即发送（原「插话」语义）。
    // 行内已有编辑 / 改投 / 删除三个文字动作，这里用 ⚡ 图标 + tooltip，避免把行挤爆。
    function preemptQueuedItem(item: any) {
        if (blockedByMissingMedia(item)) {
            flash('图片未恢复，请取回编辑并重新附加',true);
            return;
        }
        const sessionId = item.sessionId;
        if (compactOf(sessionId)) {
            flash('正在压缩上下文，消息保持排队');
            return;
        }
        // 轮已空闲且计划卡正显示时先收起让路（后续直冲刷分支才不会被计划守卫静默拦下）
        dismissPendingPlanCard(sessionOf(sessionId));
        // 暂停态下抢占 = 用户显式「立即发」，绕过暂停（对齐 composer 直发）；否则 takeQueuedItem
        // 的暂停守卫会静默吞掉这次点击（流已注销 → flushMessageQueue → null → 无提示）。
        queuePaused.delete(sessionId);
        const index = model.indexOf(item);
        if (index < 0) return;
        model.setDelivery(item, 'queue');
        // 抢占 = 让这一条立即发出，其它消息必须保留。stopGeneration / finishStream 会 clearSteer 丢弃本会话所有 steer，
        // 所以提前把「除本条外」的 steer 降级为 queue（本条已 setDelivery 成 queue，不受影响）——clearSteer 清不到它们，
        // 它们会在本条发出后按 FIFO 依次冲刷。否则用户排队的多条插话会随抢占一起消失（实测）。
        model.fallbackSteerToQueue(sessionId);
        model.remove(item);
        model.insert(0, item);
        interjectPending.add(sessionId);
        renderMessageQueue();
        if (liveSteerableStream(sessionId)) {
            flash('已抢占：正在停止当前回复…');
            stopGeneration(streams.get(sessionId));
            return;
        }
        if (streams.has(sessionId)) {
            // 已在停止 / 收尾窗口：交给 finishStream 的 shouldFlush 冲刷。
            flash('当前轮正在停止，消息将随后发送');
            return;
        }
        flushMessageQueue(sessionId);
    }

    // 取项（纯守卫，不碰 UI）：返回 {session, item} 并把条目从队列摘掉；不满足条件返回 null。
    // 后台会话与当前会话共用这一套守卫——输入区草稿保护只对「用户正看着的那个输入区」有意义。
    // opts.ignoreDraft：跳过草稿保护，只给「用户刚明确提交的内容」用（回答非阻塞提问）。
    function takeQueuedItem(sessionId: any, opts?: any) {
        if (!sessionId || sessionBusy(sessionId)) return null;
        // 停止后暂停态：不取队首（队列停着，等用户点【继续】）。所有冲刷路径都汇到这一个守卫。
        if (queuePaused.has(sessionId)) return null;
        const session = sessionOf(sessionId);
        if (!session) return null;
        // 归档 / 正文读取失败与起轮内核同一判定（canStartTurn）：改造前这里只判归档，_loadError 的会话会把条目取走再被内核拒收，
        // 然后每 2.5s 自愈重试一次（永远发不出去）。_stub 刻意不算拦截理由：正文还没读上来时内核会先 ensureSessionLoaded，
        // 「投递到没点开过的会话」正是靠这条路径工作的。
        if (!workSideAllowed(session,sessionOf) || !canStartTurn(session, {busy: false}).ok) return null;
        // 待回答：输入区被接管卡占着，队列不动（与手动发送同一口径）
        if (typeof hasPendingAsk === 'function' && hasPendingAsk(sessionId)) return null;
        // 计划待批准只在审批卡「正显示」时拦队列：被「继续规划」或抢占收起后输入区已空闲、
        // 手动发送可行，冲刷同一口径放行——否则 pending 计划会把队列永远钉住（
        // plan 模式抢占实测：抢占消息变成排队后发不出去）。
        const pendingPlan = typeof planApprovalMessage === 'function' ? planApprovalMessage(session) : null;
        if (pendingPlan && typeof planApprovalKey === 'function' &&
            typeof getDismissedPlanApproval === 'function' &&
            getDismissedPlanApproval(planApprovalKey(session,pendingPlan)) !== planApprovalKey(session, pendingPlan)) return null;
        const item = model.forSession(sessionId)[0];
        // 缺图的队首留给用户取回或删除，后台冲刷、重试及 ignoreDraft 都不能绕过。
        if (!item || blockedByMissingMedia(item)) return null;
        const viewing = typeof currentSession === 'function' ? currentSession() : null;
        if (!opts?.ignoreDraft && [...draftChecks].some(check=>check(sessionId))) return null;
        if (!(opts && opts.ignoreDraft) && viewing && viewing.id === sessionId &&
            ((el.input && composerControl(el.input).value.trim()) || getAttachments().length)) return null;
        model.remove(item);
        renderMessageQueue();
        return {session, item};
    }

    // 失败回插：放到该会话的队首（其它会话的条目位置不受影响）。
    function restoreQueuedItem(session: any, item: any) {
        const all = model.all();
        let at = all.length;
        for (let i = 0; i < all.length; i++) {
            if (all[i].sessionId === session.id) {
                at = i;
                break;
            }
        }
        model.insert(at, item);
        renderMessageQueue();
    }

    // 起轮失败多为瞬态（回合租约释放 / 写盘排空的时序差）：延 2.5s 自愈重试一次。
    // 既有守卫（忙 / 草稿 / 接管卡）让重试天然防重入；持续失败由下一次自然触发点兜底。
    function scheduleFlushRetry(sessionId: string, opts: any) {
        if (opts?.fromRetry || flushRetries.has(sessionId)) return;
        const timer = setTimeout(() => {
            if (flushRetries.get(sessionId) !== timer) return;
            flushRetries.delete(sessionId);
            void flushMessageQueue(sessionId, {fromRetry: true}).catch((error) => {
                console.warn('排队消息重试失败', error);
            });
        }, 2500);
        flushRetries.set(sessionId, timer);
    }

    function cancelFlushRetry(sessionId: string) {
        const timer = flushRetries.get(sessionId);
        if (timer === undefined) return;
        clearTimeout(timer);
        flushRetries.delete(sessionId);
    }

    // 排队项 → 内核起轮：**所有会话只有这一条发送路径**（当前会话与后台会话完全等价）。历史上这里分两条：当前会话先把文字灌回
    // 输入区再 submitText 代发，后台会话直接起轮（方案 A）。代发没提供任何发送语义——视图渲染在内核里按 viewed 判定
    // （ai-panel.js startSessionTurnInner），它只多做了「写 UI → 发 → 自己擦掉」的自偿还，并留下「await 窗口里切走会话 →
    // 文字留在别的会话输入框」的隐患。已按方案 B 统一，依据 docs/finished-plans/ai-queue-background-flush.md §4.2 / §10。
    async function dispatchQueuedItem(session: any, item: any, opts: any, flush: {cleared: boolean}) {
        if (flush.cleared) return;
        if (!startSessionTurn) {
            // 没接内核（测试桩 / 旧装配）：不发送也不丢，留队等下次触发
            restoreQueuedItem(session, item);
            return;
        }
        // 引用前缀与附件载荷和手动发送同一口径：引用已进正文，不能再当附件送一遍。
        const quoteMarkup = quoteMarkupFromAttachments(item.attachments || []);
        let text = String(item.text || '');
        if (quoteMarkup) text = text ? quoteMarkup + '\n\n' + text : quoteMarkup;
        let result: any = null;
        const rawPass = sharedRawPassTable.get(item.id);
        try {
            result = await startSessionTurn(session, text, {
                attachments: queuedAttachmentsPayload(item.attachments),
                ...(item.composerLayout?{composerLayout:item.composerLayout}:{}),
                // 冲刷不是用户主动发送：绝不拿它去截断用户正在原地编辑的那条（§5 唤醒防护）
                allowPendingEdit: false,
                truncateAt: null,
                preserveScroll: true,
                ...(rawPass && rawPass.size ? {privacyRawValues: Array.from(rawPass)} : {}),
            });
        } catch (e) {
            result = {ok: false, reason: 'error', error: ((e as Error)?.message) || String(e)};
        }
        if (flush.cleared || result?.ok === true) {
            // 出队一次性消费；busy / over_budget 失败退回队列时保留 Map 项（等价放回）
            sharedRawPassTable.delete(item.id);
            return;
        }
        restoreQueuedItem(session, item);
        if (result && result.reason === 'over_budget' && onQueueOverBudget) {
            // 消息塞不下：兜底触发一次自动压缩腾地方。消息已退回队列，压缩完成后
            // flushMessageQueue 会自动重发（panel 侧压缩完成路径已有冲刷，闭环不丢消息）。
            onQueueOverBudget(session, result.tokens);
        }
        reportFlushFailure(session, result);
        // 失败都排一次重试（fromRetry 防无限打转）：busy 是流注册 / 压缩的时序差，
        // 其余是租约 / 写盘的瞬态失败，2.5s 后一次自愈窗口足够。
        scheduleFlushRetry(session.id, opts);
    }

    // 发送失败要让用户看得见：状态栏一句话 + 会话未读标记（内容仍留在队列，不丢）。
    // 文案由 panel 的 describeTurnFailure 给（与手动发送同一张表），队列侧不再另维护一份。
    function reportFlushFailure(session: any, result: any) {
        const reason = (result && result.reason) || 'error';
        if (reason === 'busy') return; // 纯时序差：不打扰用户，等重试
        const detail = (describeTurnFailure ? describeTurnFailure(result, session) : '')
            || '排队消息未能发出（' + reason + '），已留在队列';
        flash(detail, true);
        // B 级：排队消息没发出去，用户不看状态栏就会漏掉（内容仍在队列，不丢）。
        notifyFailure('排队消息未发送', detail, {key: 'queue-flush-' + reason, kind: 'error', sessionId: session.id});
        if (setSessionUnread) setSessionUnread(session, 'done');
    }

    // 冲刷排队消息（一轮一条，队首优先）：取项 → 内核起轮，没有第二套发送路径。
    // opts.fromRetry：失败自动重试的那次调用——防止重试自身失败后再排下一次。
    // opts.ignoreDraft：透传给取项守卫，跳过输入区草稿保护。
    async function flushMessageQueue(sessionId: any, opts?: any) {
        if (!sessionId || flushingSessions.has(sessionId)) return;
        const flush = {cleared: false};
        flushingSessions.set(sessionId, flush);
        try {
            const taken = takeQueuedItem(sessionId, opts);
            if (!taken) return;
            cancelFlushRetry(sessionId);
            return await dispatchQueuedItem(taken.session, taken.item, opts, flush);
        } finally {
            flushingSessions.delete(sessionId);
        }
    }


    function clearQueueForSession(sessionId: any) {
        const flush = flushingSessions.get(sessionId);
        if (flush) flush.cleared = true;
        cancelFlushRetry(sessionId);
        model.clearForSession(sessionId);
        interjectPending.delete(sessionId);
        queuePaused.delete(sessionId);
        renderMessageQueue();
    }
    // ---- 队列所有权 API（供 panel / composer / 设置页消费；不暴露可变数组本体）----
    function items() {
        return model.all();
    }

    function itemsForSession(sessionId: any) {
        return model.forSession(sessionId);
    }

    function hasItems() {
        return model.hasItems();
    }

    function indexOfItem(item: any) {
        return model.indexOf(item);
    }

    function removeItem(item: any) {
        const ok = model.remove(item);
        if (ok) {
            // 手动移除与「编辑取回」共用 removeItem：同步清除单次放行资格
            sharedRawPassTable.delete(item.id);
            persistQueueSnapshot();
        }
        return ok;
    }

    function insertItem(index: any, item: any) {
        model.insert(index, item);
        persistQueueSnapshot();
    }

    function clearAll() {
        for (const flush of flushingSessions.values()) flush.cleared = true;
        for (const timer of flushRetries.values()) clearTimeout(timer);
        flushRetries.clear();
        model.clearAll();
        interjectPending.clear();
        queuePaused.clear();
        persistQueueSnapshot();
    }

    function hasInterject(sessionId: any) {
        return interjectPending.has(sessionId);
    }

    function addInterject(sessionId: any) {
        interjectPending.add(sessionId);
    }

    function clearInterject(sessionId: any) {
        interjectPending.delete(sessionId);
    }

    // 停止后暂停态：panel stopGeneration 置位，队列渲染出【继续】横幅，
    // takeQueuedItem 在暂停态一律不取队首（队列停着）。resumeQueue 解除并立即冲刷。
    // 用户主动提交（排队 / 插话）也是明确的「继续」：解除暂停，否则新条目进去也不会被冲刷，
    // 而 composer 又已不再把生成中的提交降级成直发——不解除就成了「点了发送没反应」。
    function releasePauseForSubmit(sessionId: any) {
        if (!sessionId || !queuePaused.has(sessionId)) return;
        queuePaused.delete(sessionId);
    }
    function pauseQueue(sessionId: any) {
        if (!sessionId) return;
        queuePaused.add(sessionId);
        renderMessageQueue();
    }

    function resumeQueue(sessionId: any) {
        if (!sessionId) return;
        queuePaused.delete(sessionId);
        // 清流上的 pauseOnce 标记：否则 1.2s 收尾窗口内 finishStream 会据 pauseOnce 重新
        // 暂停（current.stopped 仍为 true），这次点击完全无效。
        const stream = streams.get(sessionId) as any;
        if (stream) stream.pauseOnce = false;
        // 收尾窗口（流还登记着、1.2s 兜底 finishStream 还没跑）：此刻 sessionBusy 会拦下
        // takeQueuedItem，直接冲刷是空操作。登记 interjectPending 让 finishStream 的
        // shouldFlush 自动冲刷（对齐 enqueueComposerMessage 的收尾窗口兜底），否则这次
        // 点击完全无效、横幅会在 finishStream 里重现。
        if (sessionBusy(sessionId)) interjectPending.add(sessionId);
        renderMessageQueue();
        flushMessageQueue(sessionId);
    }

    function isQueuePaused(sessionId: any) {
        return !!sessionId && queuePaused.has(sessionId);
    }

    // 只解除暂停标记，不触发冲刷（composer 直发成功起轮后调用——直发已起了新轮，
    // 不需要再冲排队消息；不解除的话该会话的排队/插话手势会永久失效）。
    function clearPause(sessionId: any) {
        if (!sessionId) return;
        queuePaused.delete(sessionId);
        renderMessageQueue();
    }

    return {
        renderMessageQueue,
        restorePersistedQueue,
        queueComposerPayload, mountSessionQueue, enqueueComposerMessage,
        interjectComposerMessage,
        preemptComposerMessage,
        preemptQueuedItem,
        flushMessageQueue,
        clearQueueForSession,
        items,
        itemsForSession,
        hasItems,
        enqueueItem: (payload: any) => model.enqueue(payload),
        indexOfItem,
        removeItem,
        insertItem,
        clearAll,
        hasInterject,
        addInterject,
        clearInterject,
        pauseQueue,
        resumeQueue,
        clearPause,
        isQueuePaused,
        // steer 车道（ai-panel.js 轮边界 drain / 收尾兜底；第二期跨端同步从这里接）
        hasSteer: (sessionId: any) => model.hasSteer(sessionId),
        drainSteer: (sessionId: any) => model.drainSteer(sessionId),
        restoreItems: (list: any, delivery: any) => model.restoreItems(list, delivery),
        setDelivery: (item: any, delivery: any) => model.setDelivery(item, delivery),
        reorderSession: (sessionId: any, ids: any) => model.reorderSession(sessionId, ids),
        fallbackSteerToQueue: (sessionId: any) => model.fallbackSteerToQueue(sessionId),
        clearSteer: (sessionId: any) => model.clearSteer(sessionId),
        snapshot: (sessionId: any) => model.snapshot(sessionId),
    };
}
