import {createSelect} from '../../core/ui/public.ts';
import {el} from '../../core/dom.ts';

export type Item={rootTaskId:string;agentId?:string;model:string;callKind:string;known:boolean;charged:number;ts:number;requestState:string};
type Filter=Partial<Record<'rootTaskId'|'agentId'|'model'|'callKind',string>>;
export function summarizeStewardUsage(rows:Item[],filter:Filter={}){
    const days=new Map<string,{requests:number;tokens:number;unknown:number}>();
    let own=0,children=0,requests=0,unknown=0,failed=0;
    for(const r of rows){
        if(Object.entries(filter).some(([key,v])=>v&&r[key as keyof Filter]!==v))continue;
        const day=new Date(r.ts);
        const key=[day.getFullYear(),String(day.getMonth()+1).padStart(2,'0'),String(day.getDate()).padStart(2,'0')].join('-');
        const bucket=days.get(key)||{requests:0,tokens:0,unknown:0};
        requests++;bucket.requests++;
        if(r.requestState==='failed')failed++;
        if(r.known){
            if(r.agentId)children+=r.charged;else own+=r.charged;
            bucket.tokens+=r.charged;
        }else{unknown++;bucket.unknown++}
        days.set(key,bucket);
    }
    return {own,children,total:own+children,unknown,failed,requests,days:Array.from(days).sort(([a],[b])=>b.localeCompare(a))};
}

// Fetch only on demand; the endpoint returns usage facts without any chat text.
export function mountStewardUsage(target:HTMLDetailsElement|null,backend?:{StewardCommand?:(input:string)=>Promise<string>}){
    if(!target||!backend?.StewardCommand)return;
    const panel=el('div','');
    target.append(panel);
    let seq=0;
    target.addEventListener('toggle',()=>{
        const n=++seq;
        if(!target.open){panel.replaceChildren();return}
        panel.textContent='正在读取管家用量…';
        void backend.StewardCommand!(JSON.stringify({op:'usage'})).then(raw=>{
            if(seq!==n)return;
            const rows:Item[]=JSON.parse(raw)||[];
            if(!rows.length){panel.textContent='暂无管家请求';return}
            const f:Filter={};
            const filters=el('div','us-card-head');
            const totals=el('p','');
            const timeline=el('div','us-log-scroll');
            const render=()=>{
                const s=summarizeStewardUsage(rows,f);
                totals.textContent='管家自身 '+s.own.toLocaleString()+' · 含子任务 '+s.total.toLocaleString()+' tokens · '+s.requests+' 次请求 · 失败 '+s.failed+' · 用量未知或待结算 '+s.unknown;
                timeline.replaceChildren();
                for(const [day,d]of s.days){
                    timeline.append(el('div','us-log-foot',day+'　'+d.requests+' 次　'+d.tokens.toLocaleString()+' tokens'+(d.unknown?'　未结算或未知 '+d.unknown:'')));
                }
            };
            for(const [k,title] of Object.entries({rootTaskId:'任务',agentId:'子任务',model:'模型',callKind:'调用类型'}) as [keyof Filter,string][]){
                const options=[{value:'',label:'全部'+title}];
                const seen=new Set<string>();
                for(const r of rows){
                    const v=r[k];if(!v||seen.has(v))continue;
                    seen.add(v);
                    options.push({value:v,label:k==='rootTaskId'||k==='agentId'?title+' '+v.slice(0,10):v});
                }
                const picker=createSelect({title,options,searchable:true});
                picker.control.addEventListener('change',()=>{f[k]=picker.control.value;render()});
                filters.append(picker.element);
            }
            panel.replaceChildren(filters,totals,timeline);
            render();
        }).catch(()=>{if(seq===n)panel.textContent='无法读取本机管家用量，请在桌面应用中重试。'});
    });
}
