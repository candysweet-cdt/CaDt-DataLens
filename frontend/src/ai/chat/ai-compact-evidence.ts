// 工具观察值只从宿主结构或可确认的旧展示格式取得。暂存不进入消息协议，
// 在结果落盘裁剪之后再封存，正文被替换时不复用原观察值。
import {fnv1a} from './ai-tool-failure-guard.ts';
import type {CompactMessage} from './ai-compact-plan.ts';

export const compactContinuityEnabled = true;
export type CompactObservation =
    | {kind:'set'; root:string; items:string[]; partial:boolean; total:number; offset:number; shown?:number; refreshed?:boolean}
    | {kind:'lines'|'chars'; target:string; version:string; first:number; last:number; total:number}
    | {kind:'exit'; code:number; timedOut:boolean; tests?:[string,string,'fail'|'pass'][]};
type Sealed = {stamp:string; value:CompactObservation};
const staging = new WeakMap<object, CompactObservation>();
const encoder = new TextEncoder();
export function evidenceBytes(value:unknown) {
    try {return encoder.encode(JSON.stringify(value)).length;}
    catch {return Infinity;} // 损坏或循环的可选字段一律隔离
}
export function evidenceKey(s:unknown): s is string {
    return typeof s === 'string' && !!s.trim() && s.length <= 1024 &&
        !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]|(?:https?:\/\/|[?&](?:token|key|signature)=)/i.test(s);
}
export function validObservation(v:any): v is CompactObservation {
    if (!v || typeof v !== 'object') return false;
    const natural = (n:number) => Number.isSafeInteger(n) && n >= 0;
    const keys = (names:string) => Object.keys(v).every(k => names.split(' ').includes(k));
    if (v.kind === 'set') return keys('kind root items partial total offset shown refreshed') && evidenceKey(v.root) &&
        Array.isArray(v.items) && v.items.every(evidenceKey) && typeof v.partial === 'boolean' &&
        natural(v.total) && natural(v.offset) && (v.shown===undefined || natural(v.shown)) &&
        (v.refreshed===undefined || typeof v.refreshed==='boolean');
    if (v.kind === 'exit') return keys('kind code timedOut tests') && Number.isSafeInteger(v.code) &&
        typeof v.timedOut === 'boolean' && (!('tests' in v) || Array.isArray(v.tests) && v.tests.every((t:any)=>
            Array.isArray(t) && t.length===3 && evidenceKey(t[0]) && evidenceKey(t[1]) && ['fail','pass'].includes(t[2])));
    return (v.kind === 'lines' || v.kind === 'chars') && keys('kind target version first last total') &&
        evidenceKey(v.target) && evidenceKey(v.version) && natural(v.first) && v.first >= 1 &&
        natural(v.last) && natural(v.total) && v.first <= v.last && v.last <= v.total;
}
// 仅采纳完整可见的结构化测试事件。报告来自工具，不能证明当前代码或全套测试已通过。
export function compactTestReport(stdout:string) {
    if (!compactContinuityEnabled || !stdout.startsWith('{')) return {};
    const tests:[string,string,'fail'|'pass'][]=[];
    let left=6400;
    for (const line of stdout.split('\n')) {
        if (!line.endsWith('}')) continue;
        let event;
        try {event=JSON.parse(line);} catch {continue;} // 被截断或普通日志均不取证
        const {Action,Package,Test}=event;
        if ((Action!=='fail' && Action!=='pass') || !evidenceKey(Package) || !evidenceKey(Test)) continue;
        tests.push([Package,Test,Action]);
    }
    const picked=tests.sort((a,b)=>Number(b[2]==='fail')-Number(a[2]==='fail')).filter(t=>{
        const cost=evidenceBytes(t)+1;
        if (cost>left) return false;
        left-=cost;
        return true;
    });
    return picked.length ? {tests:picked} : {};
}
function stamp(m:CompactMessage) {
    // 仅用于识别正文替换，非授权凭据。
    const s = String(m.content || '');
    return [m.name,m.toolCallId,s.length,fnv1a(s)].join(':');
}
export function stageCompactObservation(message:object | undefined, value:CompactObservation) {
    if (compactContinuityEnabled && message && validObservation(value)) staging.set(message,value);
}
export function sealCompactObservation(m:CompactMessage) {
    let value = staging.get(m);
    staging.delete(m);
    if (!value || m.interrupted || (value.kind !== 'exit' && (m.status !== 'done' || m.persistBudgeted))) return;
    const content = String(m.content || '');
    if (value.kind==='exit' && m.persistBudgeted) value={kind:'exit',code:value.code,timedOut:value.timedOut};
    if (value.kind === 'set') {
        let left = 7400;
        const items = value.items.filter(item => {
            const cost = evidenceBytes(item)+1;
            if (cost > left || !content.includes(item)) return false;
            left -= cost;
            return true;
        });
        value = {...value,items,shown:value.items.length,partial:value.partial || items.length !== value.items.length};
    } else if (value.kind !== 'exit' && !content.startsWith('文件：'+value.target+'（')) return;
    const sealed = {stamp:stamp(m),value};
    if (evidenceBytes({compactEvidence:sealed}) <= 8192) m.compactEvidence = sealed;
}
export function checkedCompactEvidence(raw:any, message:CompactMessage): Sealed | undefined {
    if (!raw || message.interrupted || (message.status !== 'done' && raw.value?.kind !== 'exit') || evidenceBytes(raw)>8192 ||
        !validObservation(raw.value) || raw.stamp !== stamp(message)) return;
    return {stamp:raw.stamp,value:raw.value};
}

// 仅兼容单层目录，严格验证每行。旧 glob 的空格和大小后缀不可无歧义拆分。
export function legacyDirectory(m:CompactMessage): CompactObservation | undefined {
    if (m.name !== 'list_dir' || m.interrupted || m.status !== 'done' || m.persistBudgeted) return;
    const [head,...lines] = String(m.content || '').split('\n');
    const root = head.slice(3);
    if (!head.startsWith('目录：') || !evidenceKey(root) || lines.length>201) return;
    const partial = lines.at(-1)?.startsWith('…（条目过多已截断') === true;
    if (partial) lines.pop();
    const items:string[] = [];
    for (const line of lines) {
        if (line.startsWith('[D] ')) continue;
        const match = /^\[F\] (.+)（\d+(?:\.\d+)?\s*[KMGT]?i?B）$/.exec(line);
        if (!match || !evidenceKey(match[1]) || /[\\/]/.test(match[1])) return;
        items.push(match[1]);
    }
    if (items.length) return {kind:'set',root,items,partial,total:partial?0:items.length,offset:0};
}
