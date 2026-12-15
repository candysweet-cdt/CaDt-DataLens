import './page.css';
import {el} from '../../core/dom.ts';
import {attachDismissibleLayer,Button,createBadge,createCheckbox,createInput,createSegmentedControl,renderEmptyState} from '../../core/ui/public.ts';
import {copyTextToClipboard} from '../../core/clipboard.ts';

import {entries,groups,priority,searchEntry,type Entry} from '../../../lab/interior/catalog.ts';
import type {LabContext} from '../../../lab/interior/kit.ts';
import actionStyles from '../../../lab/interior/actions.css?inline';
import dataStyles from '../../../lab/interior/data.css?inline';
import navigationStyles from '../../../lab/interior/navigation.css?inline';
import motionStyles from '../../../lab/interior/motion.css?inline';
import {references} from './reference.ts';

const samples = [actionStyles,dataStyles,navigationStyles,motionStyles].join('\n')
    .replaceAll(':root[data-theme=dark]',':scope[data-dark=true]')
    .replaceAll(':root[data-reduced=true]',':scope[data-reduced=true]');
const specimenStyles = '@scope (.cadt-interior) {\n'+samples+'\n}';

export function mountEvaluation(root: HTMLElement): () => void {
    const life = new AbortController(), {signal}=life;
    const host=el('section','cadt-interior'), pane=root.closest<HTMLElement>('.apppage-pane');
    host.setAttribute('aria-label','组件交互评测');
    const styles=el('style','',specimenStyles);
    host.append(styles);
    const pref=matchMedia('(prefers-reduced-motion: reduce)');
    const less=createCheckbox({label:'减弱示例动效',checked:pref.matches,onChange:paintMotion});
    less.element.classList.add('ci-motion');
    const control=el('div','ap-head-actions');
    control.append(less.element);
    const h=el('h1','ap-head-title','组件交互评测');h.tabIndex=-1;
    h.append(createBadge({text:'试点',tone:'warn'}));
    const info=el('div','ap-head-main');
    info.append(h,el('p','ap-head-desc','在 DataLens 中比较现有控件与新交互。使用内置示例，不修改工作区。'));
    const head=el('header','ap-head');head.append(info,control);
    const tips=el('div','set-card ci-priority');
    const featured=priority.map(id=>entries.find(d=>d.id===id)!);
    const hot=createSegmentedControl(featured.map(d=>({value:d.id,label:d.title,dataset:{ciQuick:d.id}})),{
        size:'sm',ariaLabel:'优先体验',semantics:'radio',value:featured[0].id,allowEmpty:true,reselectable:true,activateOnFocus:false,
        onChange:(id)=>{const d=featured.find(e=>e.id===id);if(d)select(d,false)},
    });
    tips.append(el('span','ci-small','优先体验'),hot.element);
    const frame=el('div','ci-frame'), aside=el('aside','set-card ci-side'), article=el('section','ci-content');
    const field=createInput({type:'search',placeholder:'搜中英文或编号',tabFillPlaceholder:false,attrs:{'aria-label':'搜索评测项目','data-esc-local':true}});
    field.control.dataset.ciSearch='true';
    const nav=el('nav','ci-list');nav.setAttribute('aria-label','分组目录');
    const count=el('p','ci-small');
    aside.append(field.element,count,nav);
    const caseHead=el('div','ap-head ci-case-head');
    const caseIntro=el('div','ap-head-main'),crumb=el('p','ci-small');
    const title=el('h2','ap-head-title');title.tabIndex=-1;
    const hint=el('p','ap-head-desc');
    caseIntro.append(crumb,title,hint);
    const reset=Button({label:'重置示例',icon:'refresh',size:'sm',onClick:()=>renderSpecimen()});
    reset.dataset.ciReset='true';caseHead.append(caseIntro,reset);
    const compare=el('section','ci-compare'), footer=el('p','ci-small ci-note');
    const live=el('span','ci-sr');live.setAttribute('role','status');live.setAttribute('aria-atomic','true');
    article.append(caseHead,compare,footer,live);
    frame.append(aside,article);host.append(head,tips,frame);root.append(host);

    let selected=featured[0], openGroup=selected.category, active:AbortController|undefined, timer=0;
    let mounted=true, onScreen=true;
    function reduced() {return pref.matches||less.control.checked}
    function paintMotion(){
        if(pref.matches) less.control.checked=true;
        less.control.disabled=pref.matches;
        host.dataset.reduced=String(reduced());
        if(reduced()) {
            // Finish the active transition instead of leaving half-drawn visual state.
            // Infinite spinners and marquee are disabled by scoped presentation rules.
            for(const animation of compare.getAnimations({subtree:true})){
                if(animation.effect?.getComputedTiming().endTime!==Infinity){
                    try {animation.finish()} catch {animation.cancel()}
                }
            }
        }
    }
    const announce=(text:string)=>{
        clearTimeout(timer);live.textContent='';
        timer=window.setTimeout(()=>{if(mounted)live.textContent=text},30);
    };
    function chooseFocus(to:HTMLElement) {to.focus({preventScroll:true})}
    function paintNav(focusGroup=-1) {
        nav.replaceChildren();
        const found=searchEntry(field.control.value);
        const filtered=!!field.control.value.trim();
        count.textContent=filtered?found.length+' 项匹配':'全部 '+entries.length+' 项 · '+groups.length+' 类';
        if(!found.length) {nav.append(renderEmptyState({title:'找不到示例',hint:'试试「灯箱」或 Lightbox。'}));return}
        groups.forEach(([name],idx)=>{
            const group=found.filter(d=>d.category===idx);
            if(!group.length)return;
            if(filtered) nav.append(el('div','ci-group ci-small',name));
            else {
                const opener=Button({label:name+' · '+group.length,icon:openGroup===idx?'chevron-down':'chevron-right',appearance:'plain',className:'ci-group',
                    onClick:()=>{openGroup=openGroup===idx?-1:idx;paintNav(idx)}});
                opener.dataset.ciGroup=String(idx);opener.setAttribute('aria-expanded',String(idx===openGroup));
                nav.append(opener);if(focusGroup===idx)chooseFocus(opener);
            }
            if(filtered||openGroup===idx){
                const list=el('div','ci-rows');
                group.forEach(d=>{
                    const item=Button({label:d.title,appearance:'plain',className:'ci-entry',onClick:()=>select(d,true)});
                    item.dataset.ciDemo=d.id;item.title=d.name;item.prepend(el('span','ci-mono',String(d.num).padStart(2,'0')));
                    if(selected.id===d.id)item.setAttribute('aria-current','page');
                    list.append(item);
                });
                nav.append(list);
            }
        });
    }
    function makeCard(label:string, tone:'muted'|'accent') {
        const card=el('div','set-card ci-card'), cardHead=el('div','ci-card-title');
        cardHead.append(createBadge({text:label,tone}));
        const body=el('div','ci-card-body');
        card.append(cardHead,body);
        return {card,body};
    }
    function renderSpecimen() {
        active?.abort();active=undefined;
        compare.replaceChildren();
        if(!onScreen||!mounted)return;
        const ref=references[selected.id];
        compare.dataset.comparison=String(!!ref);
        const candidate=makeCard('候选 · 原生实现','accent');
        const specimen=el('div','fixture');specimen.dataset.demoId=selected.id;
        candidate.body.append(specimen);
        let base:ReturnType<typeof makeCard>|undefined;
        if(ref){base=makeCard(ref.label,'muted');compare.append(base.card)}
        compare.append(candidate.card);
        const controller=new AbortController();
        active=controller;
        const context:LabContext={
            signal:controller.signal,reduced,announce,
            copyExample:copyTextToClipboard,
            registerOverlay(options) {
                return attachDismissibleLayer({...options,id:'interior-evaluation:'+selected.id},controller.signal);
            },
        };
        try {
            selected.mount(specimen,context);
            if(base&&ref)ref.mount(base.body,specimen,controller.signal);
        } catch (error) {
            controller.abort();
            candidate.body.replaceChildren(renderEmptyState({title:'示例未能加载',hint:'请选择其他示例，或重置后重试。'}));
            console.warn('[interior-evaluation] 示例加载失败', selected.id, error);
        }
    }
    function select(d:Entry, moveFocus:boolean) {
        selected=d;openGroup=d.category;
        crumb.textContent=groups[d.category][0]+' · '+String(d.num).padStart(2,'0')+' / '+entries.length;
        title.textContent=d.title;title.append(el('span','ci-en',d.name));
        hint.textContent=d.hint;
        footer.textContent=d.gap ? '原型差异：'+d.gap+' ' : '';
        const difference=references[d.id]?.difference;
        if(difference)footer.append(difference);
        if(!difference&&!d.gap)footer.append('保留核心交互，不复刻外部组件 API。');
        hot.setValue(featured.some(e=>e.id===d.id)?d.id:'',false);
        paintNav();renderSpecimen();
        if(moveFocus)chooseFocus(title);
    }
    field.control.addEventListener('input',()=>paintNav(),{signal});
    field.control.addEventListener('keydown',e=>{
        if(e.isComposing)return;
        if(e.key==='Enter'){
            const match=searchEntry(field.control.value)[0];
            if(match){e.preventDefault();select(match,true)}
        } else if(e.key==='ArrowDown'){
            const first=nav.querySelector<HTMLButtonElement>('[data-ci-demo]');
            if(first){e.preventDefault();chooseFocus(first)}
        }else if(e.key==='Escape'&&field.control.value){
            e.stopPropagation();field.control.value='';paintNav();
        }
    },{signal});
    const appearance=()=>{
        host.dataset.dark=String(getComputedStyle(document.documentElement).colorScheme.includes('dark'));
    };
    const themeWatch=new MutationObserver(appearance);
    themeWatch.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme','data-theme-mode','data-ui-theme']});
    const paneWatch=new ResizeObserver(()=>{
        const visible=!!root.getClientRects().length;
        if(visible!==onScreen){onScreen=visible;renderSpecimen()}
    });
    paneWatch.observe(pane||root);
    pref.addEventListener('change',()=>{
        less.control.checked=pref.matches;paintMotion();
    },{signal});
    appearance();paintMotion();select(selected,false);
    const focus=requestAnimationFrame(()=>{
        const mode=document.activeElement;
        if(!signal.aborted&&pane?.classList.contains('active')&&(!mode||mode===document.body||mode.closest('[data-menu=help]')))chooseFocus(h);
    });
    return () => {
        mounted=false;life.abort();active?.abort();active=undefined;
        clearTimeout(timer);cancelAnimationFrame(focus);
        paneWatch.disconnect();themeWatch.disconnect();hot.destroy();host.remove();
    };
}
