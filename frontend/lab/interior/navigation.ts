import {createCheckbox,createInput,createSelect} from '../../src/core/ui/public.ts';
import {btn,el,described,type Demo,type LabContext} from './kit.ts';


function state(node:HTMLElement, key:string, value:string|boolean) { node.setAttribute('aria-'+key,String(value)); }
function announce(host:HTMLElement, initial:string) {
    const note=el('p','lab-caption nv-caption',initial);
    note.setAttribute('role','status');
    host.append(note);
    return (s:string)=>{note.textContent=s};
}
function clamp(x:number, low:number, high:number){return Math.min(Math.max(low,x),Math.max(low,high))}
function cycle(e:KeyboardEvent,i:number,n:number,forward:string,back:string) {
    if (!n) return i;
    if (!['Home','End',forward,back].includes(e.key)) return i;
    e.preventDefault();
    return e.key==='Home'?0:e.key==='End'?n-1:(i+(e.key===forward?1:-1)+n)%n;
}
function shiftTo(line:HTMLElement,item:HTMLElement) {
    line.style.width=item.offsetWidth+'px';
    line.style.transform='translateX('+item.offsetLeft+'px)';
}
function bounds(node:HTMLElement, anchor:HTMLElement, offset?:[number,number], preferAbove=false) {
    const rect=anchor.getBoundingClientRect();
    const pane=anchor.closest('.apppage-scroll')?.getBoundingClientRect();
    const minX=Math.max(0,pane?.left??0),minY=Math.max(0,pane?.top??0);
    const maxX=Math.min(document.documentElement.clientWidth||innerWidth,pane?.right??innerWidth);
    const maxY=Math.min(document.documentElement.clientHeight||innerHeight,pane?.bottom??innerHeight);
    if(rect.right<=minX||rect.bottom<=minY||rect.left>=maxX||rect.top>=maxY||maxX-minX<32||maxY-minY<32)return false;
    const gap=8, pad=8, roomWidth=maxX-minX-2*pad,roomHeight=maxY-minY-2*pad;
    node.style.setProperty('--nv-room-w',roomWidth+'px');
    node.style.setProperty('--nv-room-h',roomHeight+'px');
    const x=offset?rect.left+offset[0]:rect.left+rect.width/2;
    const downFrom=offset?rect.top+offset[1]:rect.bottom;
    const upFrom=offset?rect.top+offset[1]:rect.top;
    const below=maxY-pad-Math.max(minY,downFrom)-gap;
    const above=Math.min(maxY,upFrom)-minY-pad-gap;
    const naturalHeight=node.offsetHeight;
    const useAbove=preferAbove
        ? above>=naturalHeight||above>below
        : naturalHeight>below&&above>below;
    const sideRoom=useAbove?above:below;
    if(sideRoom>=Math.min(naturalHeight,84))node.style.setProperty('--nv-room-h',sideRoom+'px');
    const h=node.offsetHeight,w=node.offsetWidth;
    const left=clamp(offset?x:x-w/2,minX+pad,maxX-pad-w);
    const top=clamp(useAbove?upFrom-h-gap:downFrom+gap,minY+pad,maxY-pad-h);
    node.style.left=left+'px';node.style.top=top+'px';
    node.style.transformOrigin=clamp(x-left,8,w-8)+'px '+(useAbove?'bottom':'top');
    return true;
}
// Top layer supplies inert background and focus containment. In the app, register Escape
// with the host stack so a lab dialog participates in its one-layer-at-a-time dismissal.
function sheet(host:HTMLElement,ctx:LabContext,label:string,heading:string,kind:string) {
    const dialog=el('dialog','nv-dialog nv-'+kind);
    const trigger=btn(label,()=>open(),'primary');
    const title=el('h2','',heading);title.id='nv-dialog-heading';
    let release=()=>{};
    const close=(restore=true)=>{
        release();release=()=>{};
        if(dialog.open)dialog.close();
        if(restore&&trigger.isConnected&&!ctx.signal.aborted&&trigger.getClientRects().length)trigger.focus({preventScroll:true});
    };
    const x=described(btn('×',()=>close(),'nv-close'),'关闭');
    const head=el('div','nv-header');
    head.append(title,x);dialog.append(head);
    state(dialog,'labelledby',title.id);state(trigger,'haspopup','dialog');
    let initial:HTMLElement=x, before=()=>{};
    function open(){
        if(dialog.open||ctx.signal.aborted)return;
        before();dialog.showModal();
        release=ctx.registerOverlay?.({kind:'modal',element:dialog,anchor:trigger,outside:false,
            alive:()=>dialog.open&&dialog.isConnected&&dialog.getClientRects().length>0,close})??(()=>{});
        initial.focus({preventScroll:true});
    }
    dialog.oncancel=e=>{e.preventDefault();close()};
    let outside=false;
    function off(e:MouseEvent){
        const r=dialog.getBoundingClientRect();
        return e.target===dialog&&(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom);
    }
    dialog.onpointerdown=e=>outside=off(e);
    dialog.onclick=e=>{if(outside&&off(e))close();outside=false};
    dialog.onkeydown=e=>{
        if(e.key!=='Tab')return;
        const choices=Array.from(dialog.querySelectorAll<HTMLElement>('button:enabled,input:enabled,[tabindex="0"]')).filter(b=>b.getClientRects().length);
        if(!choices.length)return;
        const from=e.shiftKey?choices[0]:choices.at(-1);
        if(document.activeElement===from){e.preventDefault();(e.shiftKey?choices.at(-1):choices[0])?.focus()}
    };
    ctx.signal.addEventListener('abort',()=>close(false),{once:true});
    host.append(trigger,dialog);
    return {trigger,dialog,open,close:()=>close(),init(focus:HTMLElement,onOpen?:()=>void){initial=focus;before=onOpen??before}};
}
const modal:Demo={id:'modal',title:'模态框',hint:'先用 Tab 试试焦点循环。Esc、遮罩和取消不会执行操作，关闭后回到原按钮。',mount(host,ctx){
    const m=sheet(host,ctx,'移除示例筛选','移除当前筛选？','modal');
    const msg=announce(host,'当前筛选：来源为海城站');
    const desc=el('p','lab-caption','将显示全部观测记录，不会删除行。这个操作只影响当前示例。');
    desc.id='nv-modal-desc';state(m.dialog,'describedby',desc.id);
    const no=btn('取消',m.close),yes=btn('移除筛选',()=>{msg('筛选已移除 · 共 1,820 行');m.close();m.trigger.textContent='恢复筛选';m.trigger.removeAttribute('aria-haspopup')},'nv-danger');
    m.trigger.addEventListener('click',e=>{if(!m.trigger.hasAttribute('aria-haspopup')){
        e.stopImmediatePropagation();m.trigger.textContent='移除示例筛选';state(m.trigger,'haspopup','dialog');msg('当前筛选：来源为海城站');
    }},true);
    const row=el('div','nv-foot');row.append(no,yes);m.dialog.append(desc,row);m.init(no);
}};
const drawer:Demo={id:'drawer',title:'侧边抽屉',hint:'调整列的可见性并应用。取消会丢弃草稿，重新打开保留上次选择。',mount(host,ctx){
    const m=sheet(host,ctx,'自定义列','选择要保留的列','drawer');
    const cols=['船次','测站名称','日期','潮位 (m)','风向','备注'];
    let saved=[true,true,true,true,false,false];
    const message=announce(host,'已显示 4 / 6 列');
    const body=el('div','nv-fields');m.dialog.append(body);
    const row=el('div','nv-foot'),summary=el('p','lab-caption');
    const choices=cols.map(name=>{
        const {element,control}=createCheckbox({label:name,onChange:update});
        body.append(element);return control;
    });
    const apply=btn('应用列设置',()=>{saved=choices.map(c=>c.checked);message('已显示 '+saved.filter(Boolean).length+' / 6 列');m.close()},'primary');
    function update(){const n=choices.filter(c=>c.checked).length;apply.disabled=!n;summary.textContent=n?'已选 '+n+' 列':'请至少保留一列'}
    row.append(btn('取消',m.close),apply);
    row.prepend(summary);
    m.dialog.append(row);
    m.init(choices[0],()=>{choices.forEach((c,i)=>c.checked=saved[i]);update()});
}};
const palette:Demo={id:'command-palette',title:'命令面板',hint:'输入“导出”或“列”筛选，↑ ↓ 选择，Enter 试运行；这里只会回显命令。',gap:'命令只在当前示例生效，不注册全局快捷键，采用本地关键词排序。',mount(host,ctx){
    const m=sheet(host,ctx,'打开命令面板','搜索命令','palette');
    const message=announce(host,'可用关键词：固定、CSV、表格');
    const {control:field}=createInput({type:'search',className:'lab-field',placeholder:'输入命令名称…',
        autocomplete:'off',tabFillPlaceholder:false,attrs:{'aria-label':'搜索命令'}});
    const list=described(el('div','nv-results'),'候选命令');
    list.setAttribute('role','listbox');list.id='nv-result-list';
    field.setAttribute('role','combobox');state(field,'controls',list.id);state(field,'autocomplete','list');
    const commands=['显示隐藏列','导出当前页为 CSV','复制表格为 Markdown','固定首列','导出筛选结果','重置表格视图'];
    let active=0, options:HTMLElement[]=[];
    function select(index:number,scroll=true) {
        active=index;
        options.forEach((o,i)=>state(o,'selected',i===active));
        const row=options[active];
        if(row){state(field,'activedescendant',row.id);if(scroll)row.scrollIntoView({block:'nearest'})}
        else field.removeAttribute('aria-activedescendant');
    }
    function search(){
        const query=field.value.toLowerCase().trim();
        const result=commands.map((command,i)=>({command,i,score:command.toLowerCase().indexOf(query)})).filter(t=>t.score>=0).sort((a,b)=>a.score-b.score||a.i-b.i);
        list.replaceChildren();
        options=result.map(({command,i},idx)=>{
            const o=el('div','nv-option',command);
            o.id='nv-command-'+i;o.setAttribute('role','option');
            o.onpointermove=()=>select(idx,false);o.onmousedown=e=>e.preventDefault();
            o.onclick=()=>{message('试运行：'+command);m.close()};
            list.append(o);return o;
        });
        if(!options.length)list.append(el('p','lab-caption','没有匹配命令，试试“列”'));
        state(field,'expanded',true);select(0,false);list.scrollTop=0;
    }
    field.oninput=search;field.onkeydown=e=>{
        if(e.isComposing)return;
        if(e.key==='Enter'){e.preventDefault();options[active]?.click()}
        else if(['ArrowDown','ArrowUp'].includes(e.key)) select(cycle(e,active,options.length,'ArrowDown','ArrowUp'));
    };
    m.dialog.append(field,list);m.init(field,()=>{field.value='';search()});
}};
function anchored(host:HTMLElement,ctx:LabContext,kind:'popover'|'context-menu'|'dropdown'){
    const pop=kind==='popover', context=kind==='context-menu';
    const layer=el('div','nv-float nv-'+kind),row=el('div',context?'nv-source':'nv-bar');
    layer.id='nv-positioned';layer.hidden=true;layer.setAttribute('role',pop?'dialog':'menu');
    host.append(row,layer);
    let current:HTMLButtonElement|null=null,selected=0,anchorOffset:[number,number]|undefined;
    let release=()=>{},layoutFrame=0;
    const place=()=>{if(current&&!bounds(layer,current,anchorOffset))close(false)};
    function schedulePlace(){
        if(layoutFrame||!current)return;
        layoutFrame=requestAnimationFrame(()=>{layoutFrame=0;place()});
    }
    if(ctx.registerOverlay)layer.dataset.nvRegistered='true';
    const sources=pop?['周昀','纪安','姚青']:context?['潮汐表.csv','海城航线.json','观测手册.md']:['排序：按日期'];
    const commands=context?['查看文件信息','标记为收藏','在列表中定位']:['按日期','按名称','按大小','按记录数'];
    const message=announce(host,pop?'查看协作成员名片':context?'右键或点击文件行均可试用':'当前按日期排序');
    function close(restore=true){
        release();release=()=>{};
        if(layoutFrame){cancelAnimationFrame(layoutFrame);layoutFrame=0}
        const back=current;current=null;anchorOffset=undefined;
        if(!back)return;
        state(back,'expanded',false);layer.hidden=true;
        if(restore&&back.isConnected&&back.getClientRects().length)back.focus({preventScroll:true});
    }
    function open(trigger:HTMLButtonElement,idx:number,pos?:[number,number],last=false){
        if(current===trigger&&!pos){close(true);return}
        close(false);current=trigger;
        const triggerRect=trigger.getBoundingClientRect();
        anchorOffset=pos?[pos[0]-triggerRect.x,pos[1]-triggerRect.y]:undefined;
        state(trigger,'expanded',true);layer.replaceChildren();layer.hidden=false;
        let focusTarget:HTMLElement;
        if(pop){
            const role=['数据校验','整理批注','入库复核'][idx];
            const done=btn('收起',()=>close(true));
            described(layer,'协作成员 '+sources[idx]);layer.append(el('strong','',sources[idx]),el('span','lab-caption',role+' · '+[18,7,13][idx]+' 条批注'),done);
            focusTarget=done;
        }else{
            described(layer,context?sources[idx]+' 的操作':'选择排序');
            const marker=el('span','nv-hot');layer.append(marker);
            const items=commands.map((command,i)=>{
                const item=btn(command,()=>{
                    if(context)message(sources[idx]+' · '+command+'（示例）');
                    else{
                        selected=i;trigger.querySelector('.nv-anchor-label')!.textContent='排序：'+command;
                        message('当前排序：'+command.slice(1));
                    }
                    close(true);
                },'nv-choice');
                item.setAttribute('role',context?'menuitem':'menuitemradio');
                if(!context)state(item,'checked',i===selected);
                item.tabIndex=-1;
                item.onpointermove=()=>item.focus({preventScroll:true});
                item.onfocus=()=>{marker.style.transform='translateY('+item.offsetTop+'px)';marker.style.height=item.offsetHeight+'px'};
                layer.append(item);return item;
            });
            layer.onkeydown=e=>{
                const i=items.indexOf(document.activeElement as HTMLButtonElement);
                if(e.key==='Tab'){close(true);return}
                if(!e.isComposing && (e.key==='Enter'||e.key===' ')){e.preventDefault();if(!e.repeat)items[i]?.click();return}
                const next=cycle(e,i,items.length,'ArrowDown','ArrowUp');
                if(next!==i)items[next]?.focus();
            };
            focusTarget=items[last?items.length-1:context?0:selected];
        }
        if(!bounds(layer,trigger,anchorOffset)){close(false);return}
        release=ctx.registerOverlay?.({kind:pop?'popover':'menu',element:layer,anchor:trigger,outside:true,
            alive:()=>current===trigger&&!layer.hidden&&trigger.isConnected&&trigger.getClientRects().length>0,close})??(()=>{});
        focusTarget.focus({preventScroll:true});
    }
    sources.forEach((name,i)=>{
        const trigger=btn(name,()=>open(trigger,i),'nv-anchor');
        const label=el('span','nv-anchor-label',name);
        const icon=el('span','nv-anchor-icon',context?'⋯':'⌄');icon.setAttribute('aria-hidden','true');
        trigger.replaceChildren(...(pop?[label]:[label,icon]));
        row.append(trigger);state(trigger,'haspopup',pop?'dialog':'menu');state(trigger,'expanded',false);state(trigger,'controls',layer.id);
        if(context)trigger.oncontextmenu=e=>{e.preventDefault();open(trigger,i,[e.clientX,e.clientY])};
        trigger.onkeydown=e=>{
            if(context&&(e.key==='ContextMenu'||(e.shiftKey&&e.key==='F10'))){e.preventDefault();open(trigger,i)}
            if(!pop&&['ArrowDown','ArrowUp'].includes(e.key)){e.preventDefault();open(trigger,i,undefined,e.key==='ArrowUp')}
        };
    });
    const signal=ctx.signal;
    const isInside=(target:EventTarget|null)=>target instanceof Node&&
        (layer.contains(target)||!!current?.contains(target));
    if(!ctx.registerOverlay){
        const outside=(e:Event)=>{if(current&&!isInside(e.target))close(false)};
        document.addEventListener('pointerdown',outside,{signal});
        document.addEventListener('focusin',outside,{signal});
        host.addEventListener('keydown',e=>{if(e.key==='Escape'&&current){e.preventDefault();close()}},{signal});
    }else{
        // Outside clicks are routed by the app; Tab/other focus transitions still dismiss our anchored layer.
        layer.addEventListener('focusout',e=>{if(current&&e.relatedTarget&&!isInside(e.relatedTarget))close(false)},{signal});
    }
    window.addEventListener('resize',schedulePlace,{signal});
    const scroller=host.closest('.apppage-scroll');
    const scrollTarget=scroller??document;
    scrollTarget.addEventListener('scroll',e=>{if(!layer.contains(e.target as Node))schedulePlace()},{signal,capture:true});
    const resize=new ResizeObserver(schedulePlace);
    if(scroller)resize.observe(scroller);
    resize.observe(row);signal.addEventListener('abort',()=>resize.disconnect(),{once:true});
    window.addEventListener('blur',()=>close(false),{signal});
    signal.addEventListener('abort',()=>close(false),{once:true});
}
const tooltip:Demo={id:'tooltip-group',title:'成组提示',hint:'首次悬停稍等片刻，再移到邻近按钮会立即出现。Tab 聚焦也能读到提示，Esc 关闭。',mount(host,ctx){
    const bar=el('div','nv-bar'),tip=el('div','nv-float nv-tip'),sample=el('p','nv-sample','海城 · 值守笔记');
    tip.id='nv-tooltip';tip.hidden=true;tip.setAttribute('role','tooltip');host.append(bar,tip,sample);
    let recent=-1000,timer=0,owner:HTMLButtonElement|null=null;
    function hide(){
        clearTimeout(timer);if(!tip.hidden)recent=performance.now();
        tip.hidden=true;owner=null;
    }
    function show(button:HTMLButtonElement,msg:string,keyboard=false){
        hide();owner=button;
        const display=()=>{tip.textContent=msg;tip.hidden=false;if(!bounds(tip,button,undefined,true))hide()};
        if(keyboard||performance.now()-recent<420)display();else timer=window.setTimeout(display,380);
    }
    ['加粗','斜体','下划线','等宽','高亮'].forEach((name,i)=>{
        const b=btn(['B','I','U','{ }','A'][i],()=>state(b,'pressed',sample.classList.toggle('nv-f'+i)),'nv-style nv-f'+i);
        described(b,name);state(b,'pressed',false);
        b.onpointerenter=()=>show(b,name);b.onfocus=()=>show(b,name,true);
        b.onpointerleave=b.onblur=()=>{if(owner===b)hide()};bar.append(b);
    });
    const keyHost=ctx.registerOverlay?host:document;
    keyHost.addEventListener('keydown',(e:Event)=>{if((e as KeyboardEvent).key==='Escape')hide()},{signal:ctx.signal});
    const scrollTarget=ctx.registerOverlay?host.closest('.apppage-scroll')??host:window;
    scrollTarget.addEventListener('scroll',hide,{signal:ctx.signal});window.addEventListener('resize',hide,{signal:ctx.signal});
    ctx.signal.addEventListener('abort',hide);
}};
function tabs(host:HTMLElement,ctx:LabContext,seg:boolean){
    const names=seg?['日','周','月','季']:['概览','变更','成员'];
    const box=el('div','nv-box'),bar=el('div',seg?'nv-seg':'nv-tabs'),line=el('span','nv-marker');
    bar.setAttribute('role',seg?'radiogroup':'tablist');described(bar,seg?'统计范围':'工作区信息');bar.append(line);
    const body=el('div','nv-body');body.id='nv-report';
    if(!seg){body.setAttribute('role','tabpanel');body.tabIndex=0}
    else body.setAttribute('role','status');
    let active=0;
    function activate(i:number,focus=true){
        active=i;
        buttons.forEach((b,n)=>{state(b,seg?'checked':'selected',i===n);b.tabIndex=i===n?0:-1});
        if(focus)buttons[i].focus();
        shiftTo(line,buttons[i]);body.replaceChildren();
        if(seg){
            body.append(el('strong','','本'+names[i]+'记录数 · '+[73,328,1460,4935][i]));
            const chart=el('div','nv-mini');
            state(chart,'hidden',true);
            for(let n=0;n<14;n++){const bar=el('i');bar.style.height=(15+((n+7)*(n+5+i*7)%85))+'%';chart.append(bar)}
            body.append(chart);
        }else{
            state(body,'labelledby',buttons[i].id);
            body.append(el('strong','',['海城 · 潮汐观测','最近变更','3 位协作成员'][i]),el('p','lab-caption',['4 个数据源，1,820 行有效记录。','纪安整理了 7 条异常测值批注。','周昀 · 纪安 · 姚青'][i]));
        }
    }
    const buttons=names.map((name,i)=>{
        const b=btn(name,()=>activate(i),'nv-tab');b.id='nv-tab-'+i;
        b.setAttribute('role',seg?'radio':'tab');if(!seg)state(b,'controls',body.id);
        b.onkeydown=e=>{
            const key=e.key==='ArrowDown'?'ArrowDown':'ArrowRight',back=e.key==='ArrowUp'?'ArrowUp':'ArrowLeft';
            const n=cycle(e,i,names.length,key,back);if(n!==i)activate(n);
        };
        bar.append(b);return b;
    });
    box.append(bar,body);host.append(box);activate(0,false);
    const ro=new ResizeObserver(()=>shiftTo(line,buttons[active]));ro.observe(bar);ctx.signal.addEventListener('abort',()=>ro.disconnect());
}
const accordion:Demo={id:'accordion',title:'折叠面板',hint:'依次展开不同长度的说明，内容高度随文字自动收放；可用方向键切换标题。',mount(host){
    const outer=el('div','nv-box nv-faq');host.append(outer);
    const buttons:HTMLButtonElement[]=[];
    [
        ['原始数据会被覆盖吗？','不会。先打开预览，再选择另存为副本。这里的操作只模拟交互，不会读取本机数据。'],
        ['为什么两条记录的船次相同？','同一航班会在不同码头分别登记船次。请比较停靠站点、日期和记录时间，确认始发与到达信息。仅凭一列去重可能会丢掉有效航次。'],
        ['如何保留空白行？','导入时取消勾选“跳过空行”，然后核对预览里的总行数。']
    ].forEach(([question,answer],i)=>{
        const section=el('section'),heading=el('h3'),panel=el('div','nv-answer'),inner=el('div');
        const b=btn(question,()=>set(b.getAttribute('aria-expanded')!=='true'),'nv-question');
        function set(open:boolean){state(b,'expanded',open);panel.inert=!open;panel.classList.toggle('nv-open',open)}
        b.id='nv-faq-'+i;panel.id=b.id+'-body';state(b,'controls',panel.id);state(panel,'labelledby',b.id);panel.setAttribute('role','region');
        b.onkeydown=e=>{const next=cycle(e,i,buttons.length,'ArrowDown','ArrowUp');buttons[next]?.focus()};
        buttons.push(b);set(i===0);heading.append(b);inner.append(el('p','lab-caption',answer));panel.append(inner);section.append(heading,panel);outer.append(section);
    });
}};
const wizard:Demo={id:'wizard-steps',title:'分步引导',hint:'选择数据源与分隔符，前进和后退的方向不同；返回修改时保留先前选择。',mount(host,ctx){
    const box=el('div','nv-box'),steps=el('ol','nv-steps'),pane=el('div','nv-wizard'),row=el('div','nv-foot');
    const names=['数据源','解析','核对'],labels=names.map(n=>el('li','',n));
    const picks=['潮汐表.csv','逗号'];let current=0;
    const prev=btn('上一步',()=>go(current-1)),next=btn('下一步',()=>go(current===3?0:current+1),'primary');
    row.append(prev,next);steps.append(...labels);box.append(steps,pane,row);host.append(box);
    function go(to:number,move=true){
        pane.classList.toggle('nv-back',to<current);
        current=to;labels.forEach((l,i)=>{state(l,'current',i===to?'step':'false');l.classList.toggle('nv-done',i<to)});
        const content=el('div','nv-slide');
        const heading=el('strong','',['选择要导入的样本','指定分隔符','确认预览设置','样本预览就绪'][to]);
        heading.tabIndex=-1;content.append(heading);pane.replaceChildren(content);
        if(to<2){
            const values=to===0?['潮汐表.csv','船班表.csv']:['逗号','分号','制表符'];
            if(ctx.registerOverlay){
                // The app provides the themed shared select portal. The standalone shell does
                // not load app-wide control CSS; use its native, color-scheme-aware select.
                const {element,control}=createSelect({title:heading.textContent!,options:values.map(value=>({value})),
                    value:picks[to],className:'nv-picker',onChange:()=>picks[to]=control.value});
                content.append(element);
            }else{
                const select=described(el('select','lab-field nv-picker-native'),heading.textContent!);
                values.forEach(value=>select.add(new Option(value,value)));
                select.value=picks[to];select.onchange=()=>picks[to]=select.value;
                content.append(select);
            }
        }else content.append(el('span','lab-caption',picks.join(' · ')+(to===3?' · 未写入文件':'')));
        prev.disabled=to===0||to===3;next.textContent=to===2?'完成预览':to===3?'重新体验':'下一步';
        if(move){heading.focus({preventScroll:true});ctx.announce(heading.textContent!)}
    }
    go(0,false);
}};
const pagination:Demo={id:'pagination',title:'分页器',hint:'连续翻页时固定五个数字位，方向键翻页，Home / End 跳到首尾。',mount(host,ctx){
    const box=el('div','nv-box'),body=el('div','nv-list'),nav=described(el('nav','nv-pages'),'样例数据分页'),summary=el('span','lab-caption');
    const total=24;
    let page=1;
    const jump=(n:number)=>{if(n<1||n>total)return;paint(n);ctx.announce(summary.textContent!)};
    const prev=described(btn('‹',()=>jump(page-1)),'上一页'),next=described(btn('›',()=>jump(page+1)),'下一页');
    const items=Array.from({length:5},()=>{const b=btn('1',()=>{jump(Number(b.textContent));focusCurrent()});return b});
    function focusCurrent(){items.find(b=>b.getAttribute('aria-current')==='page')?.focus()}
    function paint(n:number){
        page=n;
        const left=Math.min(total-4,Math.max(1,n-2));
        body.replaceChildren();
        for(let i=1;i<=3;i++){
            const k=(page-1)*3+i,record=el('div','nv-record');
            record.append(el('span','','海城站 · '+String(k).padStart(3,'0')),el('span','',((k*19)%26/10+.32).toFixed(2)+' m'));body.append(record);
        }
        items.forEach((b,i)=>{b.textContent=String(left+i);state(b,'current',n===left+i?'page':'false');described(b,'第 '+(left+i)+' 页')});
        state(prev,'disabled',page===1);state(next,'disabled',page===total);
        summary.textContent=page+' / '+total+' 页 · 72 条';
    }
    nav.onkeydown=e=>{
        const key=e.key;
        if(!['Home','End','ArrowLeft','ArrowRight'].includes(key))return;
        e.preventDefault();jump(key==='Home'?1:key==='End'?total:page+(key==='ArrowLeft'?-1:1));focusCurrent();
    };
    nav.append(prev,...items,next);box.append(summary,body,nav);host.append(box);paint(1);
}};
const tree:Demo={id:'tree-view',title:'目录树',hint:'↑ ↓ 逐项移动，→ 展开或进入子级，← 折叠或回到父级，Enter 选择文件。',mount(host){
    const list=described(el('div','nv-box nv-tree'),'工作区样例文件');list.setAttribute('role','tree');
    host.append(list);const message=announce(host,'请选择一份样例文件');
    const folders=new Map<HTMLElement,HTMLElement>();
    let selected:HTMLElement|undefined;
    function visible(){return Array.from(list.querySelectorAll<HTMLElement>('[role=treeitem]')).filter(b=>!b.closest('[hidden]'))}
    function focus(row?:HTMLElement|null){
        if(!row)return;
        visible().forEach(b=>b.tabIndex=b===row?0:-1);
        row.focus({preventScroll:true});
    }
    function toggle(node:HTMLElement){
        const sub=folders.get(node);
        if(!sub){if(selected)state(selected,'selected',false);selected=node;state(node,'selected',true);message('已选择：'+node.getAttribute('aria-label'));return}
        sub.hidden=!sub.hidden;state(node,'expanded',!sub.hidden);
    }
    function add(parent:HTMLElement,name:string,branch=false,open=false){
        const item=described(el('div','nv-node'),name),line=el('span','nv-node-label',name);
        item.setAttribute('role','treeitem');item.tabIndex=-1;
        item.append(line);parent.append(item);
        const group=el('div','nv-children');
        if(branch){
            group.setAttribute('role','group');group.hidden=!open;item.append(group);folders.set(item,group);state(item,'expanded',open);
        }else state(item,'selected',false);
        line.onclick=()=>{focus(item);toggle(item)};
        item.onkeydown=e=>{
            if(e.target!==item)return;
            const shown=visible(),i=shown.indexOf(item);
            switch(e.key){
                case 'ArrowDown':focus(shown[i+1]);break;
                case 'ArrowUp':focus(shown[i-1]);break;
                case 'Home':focus(shown[0]);break;
                case 'End':focus(shown.at(-1));break;
                case 'ArrowRight':if(branch){if(group.hidden)toggle(item);else focus(group.firstElementChild as HTMLElement)}break;
                case 'ArrowLeft':if(branch&&!group.hidden)toggle(item);else focus(item.parentElement?.closest<HTMLElement>('[role=treeitem]'));break;
                case ' ':case 'Enter':toggle(item);break;
                default:return;
            }
            e.preventDefault();e.stopPropagation();
        };
        return group;
    }
    const first=add(list,'海城观测',true,true),sub=add(first,'原始记录',true);
    add(sub,'潮汐表.csv');add(sub,'风向.json');add(first,'日志.md');
    add(add(list,'校验结果',true),'异常记录.tsv');add(list,'字段说明.md');
    visible()[0].tabIndex=0;
}};
const navigationDemos:Demo[]=[
    modal,
    {id:'popover',title:'锚点浮层',hint:'点击不同成员试试。靠近窗口边缘时名片会自动换向；Esc 关闭并回焦。',mount:(host,ctx)=>anchored(host,ctx,'popover')},
    tooltip,palette,drawer,
    {id:'context-menu',title:'右键菜单',hint:'右键点击文件行，或聚焦后按 Shift + F10；方向键选择，Esc 取消。',mount:(host,ctx)=>anchored(host,ctx,'context-menu')},
    {id:'dropdown',title:'下拉菜单',hint:'通过鼠标或 ↑ ↓ 选择排序方式，Enter 确认，Esc 保留原选项。',mount:(host,ctx)=>anchored(host,ctx,'dropdown')},
    {id:'tabs',title:'选项卡',hint:'点击或用左右键切换面板，底部指示线在各个标签之间移动。',mount:(host,ctx)=>tabs(host,ctx,false)},
    {id:'segmented-control',title:'分段选择',hint:'切换统计周期，观察滑块和下方的趋势变化。',gap:'用单一滑块代替双层遮罩，滑动时文字保持原色以避免短暂失去对比。',mount:(host,ctx)=>tabs(host,ctx,true)},
    accordion,wizard,pagination,tree,
];
export const navigation=navigationDemos.map(demo=>({
    ...demo,
    mount(host:HTMLElement,ctx:LabContext){
        host.classList.add('nv-specimen');
        demo.mount(host,ctx);
    },
}));
