// 子代理历史只追加已确定的消息与事件。按会话对象去重，同进程唤醒沿用队列。
// 保存时白名单选择索引字段，避免把模型账号、能力与整个续跑上下文放入回放。
import {newId} from '../../core/id.ts';
import {serializeSessionMessage} from '../session/ai-session-store.ts';
import type {Backend} from '../../types/backend.d.ts';

type Writer = Pick<Backend,'AISessionAppendAgentHistory'>;
type Packet = {payload:string; info:any; saved?:(info:any)=>void};
type State = {
    seen:WeakSet<object>; pending:Packet[]; tail:Promise<void>; partial:boolean;
    cancelled:boolean; warned:boolean; broken:boolean;
};

function indexOfAgent(sub:any, partial:boolean) {
    const now = Date.now();
    return {
        id:sub.id, rootSessionId:sub.rootSessionId || sub.parentSessionId, parentSessionId:sub.parentSessionId,
        key:sub.key, toolCallId:sub.toolCallId, name:String(sub.name || '子代理').slice(0,256),
        task:String(sub.task || '').slice(0,512), depth:sub.depth, mode:sub.mode, state:sub.state,
        startedAt:sub.startedAt, updatedAt:now, ms:Math.max(0,now-(sub.startedAt || now)),
        rounds:sub.flow?.roundNo ?? sub.rounds ?? 0, tokens:sub.flow?.usage?.totalTokens ?? sub.tokens ?? 0,
        ...(partial ? {partial:true} : {}),
    };
}

export function createAgentHistoryWriter(backend:Writer, report:(text:string,root:string)=>void,
    track?:(root:string,write:Promise<void>)=>void) {
    const states = new WeakMap<object,State>();
    const writing = new Map<State,string>();
    function stateFor(session:object) {
        let state = states.get(session);
        if (!state) {
            state = {seen:new WeakSet(),pending:[],tail:Promise.resolve(),partial:false,
                cancelled:false,warned:false,broken:false};
            states.set(session,state);
        }
        return state;
    }

    // 重启续跑沿用已提交的历史。旧版本只有快照时从现存消息开始，并标明早期可能缺失。
    function restore(session:any, info:any) {
        const state = stateFor(session);
        state.partial = !info || !!info.partial;
        if (info) {
            for (const m of session.messages || []) state.seen.add(m);
            for (const change of session.changes || []) state.seen.add(change);
        }
    }

    function warn(state:State, error:unknown) {
        if (!state.warned && !state.cancelled) report('子代理执行记录保存失败，已保留续跑快照。' + String(error),writing.get(state) || '');
        state.warned = true;
    }

    async function drain(state:State) {
        while (state.pending.length && !state.cancelled) {
            const packet = state.pending[0];
            const send = () => backend.AISessionAppendAgentHistory(packet.info.rootSessionId,packet.info.id,packet.payload);
            try {
                await send();
            } catch {
                // 复用同一个批次号，后端会忽略已提交但丢失回执的重试。
                if (state.cancelled) return;
                try { await send(); } catch (error) { warn(state,error); return; }
            }
            state.pending.shift();
            state.warned = false;
            if (!state.cancelled && !state.broken) packet.saved?.(packet.info);
        }
    }

    function capture(sub:any, extra:any[]=[], saved?:(info:any)=>void) {
        if (!backend?.AISessionAppendAgentHistory || !sub?.session) return;
        const session = sub.session, state = stateFor(session);
        if (state.cancelled) return;
        const events:any[] = [], fresh:object[] = [];
        try {
            for (const m of session.messages || []) {
                if (!m || state.seen.has(m) || m.status==='streaming' || m.status==='running') continue;
                events.push(serializeSessionMessage(m));
                fresh.push(m);
            }
            // 单次补丁可能超过界面变更列表的条数上限。写入点先把原始条目留至工具结束。
            for (const change of session._agentHistoryChanges?.length ? session._agentHistoryChanges : session.changes || []) {
                if (!change || state.seen.has(change)) continue;
                events.push({...change,role:'change',ts:change.time});
                fresh.push(change);
            }
            events.push(...extra);
            if (events.length) {
                const info = indexOfAgent(sub,state.partial);
                // 在工具消息可被压缩、复用或修改之前固定内容。
                const payload = JSON.stringify({key:newId('batch-'),info,events});
                state.pending.push({payload,info,saved});
                for (const obj of fresh) state.seen.add(obj);
                writing.set(state,info.rootSessionId);
            }
            session._agentHistoryChanges = [];
        } catch (error) {
            state.broken = true;
            warn(state,error);
            return;
        }
        if (!state.pending.length) return state.tail;
        const tail = state.tail.then(()=>drain(state)).catch(error=>warn(state,error)).finally(()=>{
            if (state.tail===tail) writing.delete(state);
        });
        state.tail = tail;
        track?.(sub.rootSessionId || sub.parentSessionId,tail);
        return tail;
    }

    function cancel(root:string) {
        for (const [state,id] of writing) {
            if (id!==root) continue;
            state.cancelled = true;
            state.pending.length = 0;
        }
    }
    return {capture,restore,cancel};
}

// 只有终态记录已提交，才能丢弃 done 快照。运行中、停止和失败仍走现有续跑策略。
export function commitAgentHistory(owner:any, info:any) {
    owner._agentHistory = [...(owner._agentHistory || []).filter((row:any)=>row.id!==info.id),info];
    if (info.state!=='done' || !owner.agentRuns?.length) return;
    const keep = owner.agentRuns.filter((run:any)=>run.id!==info.id || run.state!=='done');
    if (keep.length===owner.agentRuns.length) return;
    owner.agentRuns = keep;
    owner._agentRunsCleared = !keep.length;
}
