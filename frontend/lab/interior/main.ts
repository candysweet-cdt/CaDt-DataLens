import './shell.css';
import {btn, el, type Demo} from './kit.ts';
import './actions.css';
import './data.css';
import './navigation.css';
import './motion.css';
import {entries as all,groups,priority as defaults,searchEntry,type Entry} from './catalog.ts';
const root=document.documentElement;
const at = (id: string)=>document.getElementById(id)!;
const nav=at('catalog'), stage=at('stage'), status=at('status'), search=at('filter') as HTMLInputElement;

let current=byHash(), controller:AbortController | undefined, openCat=current.category;
let manualMotion=false, liveTimer=0;
const systemReduced = matchMedia('(prefers-reduced-motion: reduce)');
const reduced=()=>manualMotion||systemReduced.matches;
function byHash(){return all.find(d=>location.hash==='#'+d.id)??all.find(d=>d.id===defaults[0])!}
function announce(value:string){
    clearTimeout(liveTimer);
    status.textContent='';
    liveTimer=window.setTimeout(()=>status.textContent=value,30);
}
function paintPref(){
    root.dataset.reduced=String(reduced());
    const reduce=at('reduce');
    reduce.setAttribute('aria-pressed',String(reduced()));
    reduce.textContent = systemReduced.matches?'系统减弱动效':manualMotion?'已减弱动效':'减弱动效';
    (reduce as HTMLButtonElement).disabled=systemReduced.matches;
    at('mode').textContent = root.dataset.theme==='dark'?'浅色':'深色';
}
function filter(){return searchEntry(search.value)}
function goto(d:Entry,resetQuery=true){
    if(resetQuery) search.value='';
    if(current.id!==d.id) history.pushState(null,'','#'+d.id);
    current=d; openCat=d.category;
    render();
    if(matchMedia('(max-width: 760px)').matches) at('sidebar').classList.remove('open');
    at('menu').setAttribute('aria-expanded','false');
    at('name').focus({preventScroll:true});
    window.scrollTo(0,0);
}
function paintNav(){
    nav.replaceChildren();
    const list=filter(), searchMode=!!search.value.trim();
    at('result').textContent=searchMode?list.length+' 项匹配':'全部交互';
    if(!list.length){nav.append(el('p','no-hit','没有匹配项，试试「拖拽」或「图」。'));return;}
    for(let i=0;i<groups.length;i++){
        const rows=list.filter(d=>d.category===i);
        if(!rows.length)continue;
        const open=searchMode||openCat===i;
        const head=btn(groups[i][0],()=>{
            if(!searchMode){openCat=open?-1:i;paintNav();nav.querySelector<HTMLButtonElement>('[data-group="'+i+'"]')?.focus({preventScroll:true})}
        },'group');
        head.dataset.group=String(i);
        head.setAttribute('aria-expanded',String(open));
        head.append(el('span','group-count',String(rows.length)));
        if(searchMode)head.disabled=true;
        nav.append(head);
        if(!open)continue;
        rows.forEach(d=>{
            const row=btn(d.title,()=>goto(d,false),'entry');
            row.prepend(el('small','',String(d.num).padStart(2,'0')));
            row.dataset.demo=d.id;
            row.title=d.name;
            if(current.id===d.id)row.setAttribute('aria-current','page');
            nav.append(row);
        });
    }
}
function mount(d:Demo) {
    controller?.abort();
    controller = new AbortController();
    stage.replaceChildren();
    status.textContent='';
    stage.dataset.active=d.id;
    const host=el('div','fixture');
    host.dataset.demoId=d.id;
    stage.append(host);
    const signal=controller.signal;
    d.mount(host,{signal,reduced,announce:value=>{if(!signal.aborted)announce(value)}});
}
function render() {
    paintNav();
    at('name').textContent=current.title;
    document.title=current.title+' · DataLens 微交互试验台';
    at('eng').textContent=current.name;
    at('index').textContent=String(current.num).padStart(2,'0')+' / 63';
    at('category').textContent=groups[current.category][0];
    at('hint').textContent=current.hint;
    at('scope').textContent=current.gap?'原型差异':'原生试作';
    at('difference').textContent=current.gap || '按交互目标独立实现；不复刻 React 组件 API 或 Motion 弹簧参数。';
    const src=at('reference') as HTMLAnchorElement;
    src.href='https://www.interior.dev/docs/'+current.id;
    src.textContent='Interior 参考 ↗';
    at('quick').querySelectorAll('button').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.quick===current.id)));
    const prev=all[(current.num+all.length-2)%all.length], next=all[current.num%all.length];
    at('prev').textContent='← '+prev.title;
    at('next').textContent=next.title+' →';
    at('prev').onclick=()=>goto(prev);
    at('next').onclick=()=>goto(next);
    mount(current);
    const row=nav.querySelector<HTMLElement>('[aria-current]');
    if(row){const r=row.getBoundingClientRect(),b=nav.getBoundingClientRect();if(r.top<b.top||r.bottom>b.bottom) nav.scrollTop+=r.top-b.top-b.height*.35}
}
function menu(open:boolean) {
    at('sidebar').classList.toggle('open', open);
    at('menu').setAttribute('aria-expanded', String(open));
    if(open)search.focus();else at('menu').focus();
}
at('menu').onclick=()=>menu(!at('sidebar').classList.contains('open'));
at('mode').onclick=()=>{root.dataset.theme=root.dataset.theme==='dark'?'light':'dark';paintPref()};
at('reduce').onclick=()=>{manualMotion=!manualMotion;paintPref()};
systemReduced.addEventListener('change',paintPref);
search.oninput=()=>{paintNav();nav.scrollTop=0};
search.onkeydown=e=>{
    if(e.key==='Enter'&&filter()[0]){e.preventDefault();goto(filter()[0])}
    if(e.key==='ArrowDown'){e.preventDefault();nav.querySelector<HTMLButtonElement>('[data-demo]')?.focus()}
};
document.addEventListener('keydown',e=>{
    if(e.defaultPrevented||document.querySelector('dialog[open]'))return;
    if(e.key==='Escape'&&at('sidebar').classList.contains('open')){menu(false);return}
    if(e.key==='/'&&!e.ctrlKey&&!e.altKey&&!e.metaKey&&!(e.target as HTMLElement)?.closest('input,textarea,[contenteditable=true],.fixture')){
        e.preventDefault(); if(matchMedia('(max-width:760px)').matches)menu(true);search.focus();search.select();
    }
});
for(const id of defaults){
    const d=all.find(item=>item.id===id)!;
    const b=btn(d.title,()=>goto(d),'quick');
    b.dataset.quick=d.id;at('quick').append(b);
}
at('reset').onclick=()=>{mount(current);announce('已重置当前示例')};
addEventListener('popstate',()=>{current=byHash();openCat=current.category; search.value='';render()});
addEventListener('hashchange',()=>{if(current.id!==byHash().id){current=byHash();openCat=current.category;search.value='';render()}});
document.addEventListener('pointerdown',e=>{if(at('sidebar').classList.contains('open')&&!(e.target as HTMLElement).closest('#sidebar,#menu'))menu(false)});
paintPref(); render();
