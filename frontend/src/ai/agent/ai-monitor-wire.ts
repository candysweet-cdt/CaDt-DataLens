// 目标流由持有它的窗口发布只读投影。不能按 id.split('#')[0] 接裸 ai-*：压缩、主席和工具续轮会共用前缀。
// 频道一维是会话种类，另一维是完整目标 ID。只在 Wails 同源窗口间传投影视图，不转发写入、工具参数或配置。

import {monitorChannelName, type MonitorChannelKind} from '../../core/platform/broadcast-channels.ts';

export interface Target { id:string; kind:MonitorChannelKind }
export interface Wire {
    onmessage: ((event:{data:unknown})=>void)|null;
    postMessage:(data:unknown)=>void;
    close:()=>void;
}
export interface Projection {key:string;ts:number;mid:string;name:string;text:string;note:string}
export interface MonitorRow extends Projection {rev:number;epoch:string;ended:boolean}
type Open=(name:string)=>Wire|null;
const openDefault:Open=name=>typeof window!=='undefined' && typeof window.BroadcastChannel==='function'
    ? new window.BroadcastChannel(name) as unknown as Wire:null;
function nonce(){try{return globalThis.crypto?.randomUUID?.()||null;}catch{return null;}}
function connect(target:Target,open:Open){try{return target.id?open(monitorChannelName(target.kind,target.id)):null;}catch{return null;}}
function send(w:Wire|null,msg:object){try{w?.postMessage(msg);}catch{/* Closing a viewer must never interrupt the owning turn. */}}
function record(x:unknown):x is Record<string,unknown>{return !!x && typeof x==='object';}

// One producer owns one live run. No viewer: no snapshot construction, no timer, no permanent reader or disk writes.
export function createMonitorPublisher(target:Target,read:()=>Projection|null,open:Open=openDefault){
    const id=nonce();if(!id)return null;
    const epoch:string=id;
    const wire=connect(target,open);if(!wire)return null;
    let revision=0,closed=false,delay=120;const peers=new Set<string>();
    let timer:ReturnType<typeof setTimeout>|undefined;
    function emit(ended:boolean,to?:string){
        if(!peers.size||closed)return;
        try{
            const value=read();if(!value?.key)return;
            const {key,ts,mid,name,text,note}=value;
            const row:MonitorRow={key,ts,mid,name,text,note,rev:++revision,epoch,ended};
            delay=Math.min(1800,120+Math.floor(text.length/256));
            for(const peer of to?[to]:peers)send(wire,{type:'snapshot',peer,row});
        }catch{/* Monitoring is optional; failures do not affect delivery to the original consumer. */}
    }
    function cancel(){if(timer!==undefined)clearTimeout(timer);timer=undefined;}
    const host=typeof window!=='undefined'?window:null;
    function close(){closed=true;peers.clear();cancel();host?.removeEventListener?.('pagehide',hide);try{wire!.onmessage=null;wire!.close();}catch{/* best effort during host teardown */}}
    function hide(event:PageTransitionEvent){if(closed||event.persisted)return;send(wire,{type:'owner-away',epoch});close();}
    host?.addEventListener?.('pagehide',hide);
    wire.onmessage=({data})=>{
        if(!record(data)||typeof data.peer!=='string'||data.peer.length>64)return;
        if(data.type==='read'&&(!data.epoch||data.epoch===epoch)){if(!peers.has(data.peer)&&peers.size>=16)return;peers.add(data.peer);emit(false,data.peer);}
        else if(data.type==='leave'){peers.delete(data.peer);if(!peers.size)cancel();}
    };
    send(wire,{type:'offer',epoch});
    return {
        changed(){if(peers.size&&!closed&&timer===undefined)timer=setTimeout(()=>{timer=undefined;emit(false);},delay);},
        flush(){cancel();emit(false);},
        finish(){if(closed)return;cancel();emit(true);send(wire,{type:'settled',epoch});close();},
    };
}
export function subscribeMonitor(target:Target,onRow:(row:MonitorRow)=>void,open:Open=openDefault,onBoundary?:(event:'offer'|'settled'|'owner-away',epoch:string)=>void){
    const peer=nonce();if(!peer)return null;
    const wire=connect(target,open);if(!wire)return null;
    wire.onmessage=({data})=>{
        if(!record(data))return;
        if((data.type==='settled'||data.type==='owner-away')&&typeof data.epoch==='string'){onBoundary?.(data.type,data.epoch);return;}
        if(data.type==='offer'&&typeof data.epoch==='string'){onBoundary?.('offer',data.epoch);send(wire,{type:'read',peer,epoch:data.epoch});return;}
        const r=data.row;
        if(data.type!=='snapshot'||data.peer!==peer||!record(r)||typeof r.key!=='string'||typeof r.epoch!=='string'
            ||typeof r.rev!=='number'||!Number.isSafeInteger(r.rev)||typeof r.ts!=='number'||typeof r.ended!=='boolean'
            ||typeof r.text!=='string'||typeof r.mid!=='string'||typeof r.name!=='string'||typeof r.note!=='string')return;
        onRow(r as unknown as MonitorRow);
    };
    send(wire,{type:'read',peer});
    return ()=>{send(wire,{type:'leave',peer});wire.onmessage=null;wire.close();};
}
export interface HistoryRow {silent?:unknown;role?:unknown;kind?:unknown;content?:unknown;text?:unknown;name?:unknown;speaker?:unknown;agentName?:unknown;_mid?:unknown;ts?:unknown;turnId?:unknown;timing?:{startedAt?:unknown}|null}
export interface DisplayRow {role:string;name:string;text:string;live?:boolean;source?:string}
export function normalizeReplayRow(m:HistoryRow|null|undefined):DisplayRow|null{
    if(!m||typeof m!=='object')return null;
    const role=String(m.role||m.kind||'assistant'),name=String(m.speaker||m.agentName||m.name||'');
    if(m.silent||!['assistant','user'].includes(role))return null;
    const content=m.content??m.text;
    const text=typeof content==='string'?content:'';
    if(/^\s*(?:<system-reminder>\s*)?<task_todos_check>/.test(text))return null;
    return text||role==='user'?{role,name,text}:null;
}
export function identity(r:MonitorRow){return r.epoch+'|'+r.key;}
export function putRow(rows:Map<string,MonitorRow>,r:MonitorRow){
    const id=identity(r),prev=rows.get(id);
    if(prev&&(prev.rev>=r.rev||prev.ended))return false;
    rows.set(id,r);return true;
}
export function matchingIndex(disk:HistoryRow[],r:MonitorRow,group:boolean){
    if(group)return disk.findIndex(m=>m.turnId===r.key&&Number(m.timing?.startedAt)===r.ts);
    if(r.mid)return disk.findIndex(m=>m._mid===r.mid);
    // Some newly created messages do not have their disk id until the first append. Don't collapse equal text or ambiguous timestamps.
    let found=-1;
    for(let i=0;i<disk.length;i++)if(disk[i].role==='assistant'&&Number(disk[i].ts)===r.ts&&r.ts>0){
        if(found!==-1)return -1;found=i;
    }
    return found;
}
export function collectMonitorRows(disk:HistoryRow[],frames:MonitorRow[],group:boolean):DisplayRow[]{
    const latest=new Map<string,MonitorRow>();for(const r of frames)putRow(latest,r);
    const items=disk.map(normalizeReplayRow);
    for(const r of latest.values()){
        const i=matchingIndex(disk,r,group);
        const row:DisplayRow={role:'assistant',name:r.name,text:r.text || (!r.ended?r.note:''),live:!r.ended,source:identity(r)};
        if(i>=0){
            // A stale partial disk write cannot erase the completed in-memory answer. Final durable content wins once reconciled.
            if(!r.ended||!items[i]||String(disk[i].content??'')!==r.text)items[i]=row;
        }else if(r.text||(!r.ended&&r.note))items.push(row);
    }
    return items.filter((x):x is DisplayRow=>!!x);
}
