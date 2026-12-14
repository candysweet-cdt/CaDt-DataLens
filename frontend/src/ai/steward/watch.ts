import {createButton, createCheckbox, createInput, createSelect} from '../../core/ui/public.ts';
import type {Snapshot} from './context.ts';

export type Watch={
    id:string; title:string; kind:string; at:number; daily:boolean; file?:string; field?:string; expected?:string;
    targets?:{root:string}[]; last?:number; summary?:string; unread:boolean; stopped:boolean;
};
function text(tag:string,label:string) {
    const node=document.createElement(tag);
    node.textContent=label;
    return node;
}

export function watchForm(change:(op:string,fields:Record<string,unknown>)=>Promise<void>,report:(error:unknown)=>void) {
    const selected=new Set<string>();
    const title=createInput({placeholder:'要跟进什么？',tabFillPlaceholder:false}).control;
    const when=createInput({type:'datetime-local',title:'首次检查时间（本机时间）'}).control;
    const daily=createCheckbox({label:'按本地时间每天重复，直到我删除或撤权'});
    const file=createInput({placeholder:'例如 reports/check.json',tabFillPlaceholder:false}).control;
    const field=createInput({value:'status',title:'JSON 顶层状态字段'}).control;
    const expected=createInput({value:'ok',title:'预期值'}).control;
    const mode=createSelect({title:'后台任务类型',options:[
        {value:'reminder',label:'到点提醒'},
        {value:'report',label:'核对项目 JSON 报告'},
    ]});
    const projects=text('div','');
    const details=text('div','');
    details.className='st-report';
    details.append(projects,text('small','项目相对路径、顶层字段和期望值'),file,field,expected);
    details.hidden=true;
    mode.control.addEventListener('change',()=>{details.hidden=mode.control.value!=='report'});
    const button=(label:string,job:()=>Promise<unknown>)=>createButton({label,size:'sm',
        onClick:()=>{void job().catch(report)}});
    const submit=button('创建本地跟进',async()=>{
        const at=new Date(when.value).valueOf();
        if(!Number.isFinite(at)||at<=Date.now())throw new Error('请先选择未来的本地时间');
        const reportMode=mode.control.value==='report';
        await change('watch',{value:title.value,at,daily:daily.control.checked,scope:mode.control.value,
            targets:reportMode?[...selected]:[],file:file.value,field:field.value,expected:expected.value});
        title.value='';when.value='';
    });
    return function render(body:HTMLElement,state:Snapshot) {
        body.append(text('h3','本地跟进'),text('p','应用运行时检查，离线期间错过的检查在下次启动合并执行。只更新这里的收件箱，不调用模型、浏览器或外部工具。'));
        for(const w of state.watches||[]){
            const card=text('article','');
            card.className='st-entry';
            card.append(text('strong',(w.unread?'● ':'')+w.title),
                text('small',w.stopped?'已结束':(w.daily?'每天 · 下次 ':'一次 · ')+new Date(w.at).toLocaleString()));
            if(w.file)card.append(text('small',(w.targets||[]).map(g=>g.root).join('、')+' · '+w.file+' · '+w.field+' = '+w.expected));
            if(w.summary)card.append(text('span',w.summary));
            if(w.last)card.append(text('small','上次检查 '+new Date(w.last).toLocaleString()));
            const actions=text('div','');
            actions.className='st-dot-row';
            if(w.unread)actions.append(button('已读',()=>change('watch-read',{id:w.id})));
            actions.append(button(w.stopped?'移除':'停止并移除',()=>change('watch-delete',{id:w.id})));
            card.append(actions);
            body.append(card);
        }
        projects.replaceChildren();
        for(const id of selected)if(!state.grants.some(g=>g.id===id))selected.delete(id);
        for(const g of state.grants) {
            const c=createCheckbox({label:g.root,checked:selected.has(g.id)});
            c.control.addEventListener('change',()=>c.control.checked?selected.add(g.id):selected.delete(g.id));
            projects.append(c.element);
        }
        if(!state.grants.length)projects.append(text('small','请先在设置中授权目标工作区。'));
        body.append(text('h3','添加跟进'),title,mode.element,details,when,daily.element,submit);
    };
}
