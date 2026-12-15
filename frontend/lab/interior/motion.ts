import {blendGeometry,photoGeometry,photoMask,photoTransform,type PhotoGeometry} from './lightbox-flight.ts';
import {el,btn,type Demo,type LabContext} from './kit.ts';


// Self-contained sample thumbnails. No external images, user documents or URL requests.
const names=['潮汐与灯塔','落日列岛','远山班轮'];
function coastal(i:number) {
    const [sky,haze,sun,back,mid,sea,glow,front] = [
        ['#5888b3','#f8d9a6','#fff2ca','#a2a3a4','#4b7889','#4c90a5','#f9cd92','#143f55'],
        ['#764e78','#ffaf79','#ffda9d','#c77a72','#824b64','#8e6989','#e9a07d','#402f4d'],
        ['#305989','#89c2d7','#f5edd2','#588798','#356685','#307392','#c7deca','#142f48'],
    ][i];
    const x=[682,393,812][i], y=[226,277,140][i];
    let lines='', seed=431+i;
    const rand=()=>((seed=(seed*1664525+1013904223)>>>0)/4294967296);
    for(let t=0;t<385;t++){
        const h=363+rand()*216;
        const cx=rand()<.53?x+(rand()-.5)*(h-200):rand()*1000;
        const w=(h-300)*(.016+rand()*.24);
        lines+='<path d="M'+Math.round(cx-w/2)+' '+Math.round(h)+'h'+Math.round(w)+'" stroke="'+(Math.abs(x-cx)<h*.26?glow:front)+'" stroke-width="'+(1+Math.floor(rand()*3))+'" opacity="'+(rand()*.58+.12).toFixed(2)+'"/>';
    }
    const lighthouse='<path fill="'+front+'" d="M0 396 90 345 183 361 266 334 322 350 367 397 441 416 479 438 0 472Z"/>'+
        '<g transform="translate(261,170)"><path fill="#f9e7cc" d="M-13 52h26l12 120h-50Z"/><path fill="#cf6149" d="M-15 76h30l3 30h-36Z"/><path fill="'+front+'" d="M-19 48h38v9h-38zm6-21h26v21h-26zM-17 26 0 11l17 15ZM-3 121h6v11h-6Zm0 29h7v20h-7Z"/><path fill="#fbd087" d="M-7 31H7v13H-7Z"/></g>';
    const ferry='<g transform="translate(604 405)"><path fill="'+front+'" d="M-85 0h182L64 23H-60Z"/><path fill="#fff2d9" d="M-61-21h121V0H-61Zm24-15h73v15h-73Z"/><path fill="'+front+'" d="M-52-15H50v6H-52Zm37-39h7v18h-7Z"/></g>';
    const svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 600" width="1000" height="600"><defs><linearGradient id="sky" x2="0" y2="1"><stop stop-color="'+sky+'"/><stop offset="1" stop-color="'+haze+'"/></linearGradient><linearGradient id="sea" x2="0" y2="1"><stop stop-color="'+glow+'"/><stop stop-color="'+sea+'" offset=".27"/><stop offset="1" stop-color="'+front+'"/></linearGradient></defs>'+
        '<path fill="url(#sky)" d="M0 0h1000v365H0Z"/><circle cx="'+x+'" cy="'+y+'" r="72" fill="'+sun+'"/>'+
        '<path fill="'+back+'" d="M0 273 116 235 196 268 319 215 394 273 492 301 525 281 648 327 769 266 833 279 926 195 1000 229V375H0Z"/>'+
        '<path fill="'+mid+'" d="M0 273 67 291 139 258 195 312 256 302 357 349 506 368 0 374ZM1000 248 931 277 853 295 801 340 708 346 643 367H1000Z"/>'+
        '<path fill="url(#sea)" d="M0 360H1000V600H0Z"/>'+lines+(i!==2?lighthouse:'')+(i!==0?ferry:'')+
        '<path d="M485 132q10-6 19 3 5-10 14-10m41 33q6-5 12 1 3-5 10-8M440 150q7-4 12 3 5-7 9-6" fill="none" stroke="'+front+'" stroke-width="3" stroke-linecap="round"/>'+
        '<path fill="'+front+'" d="M1000 454 934 469 853 496 811 534 738 560 690 600h310Z"/></svg>';
    return 'data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);
}
const gallery=names.map((_,i)=>coastal(i));
function photo(i:number) {
    const img=el('img','coast');
    img.src=gallery[i];img.alt=names[i];img.draggable=false;return img;
}
const lightbox:Demo={id:'lightbox',title:'图片灯箱',hint:'点图从原位置展开；滚轮或双击缩放、拖动画面，← → 切图，Esc 返回。',mount(host,ctx){
    const figure=el('figure','poster');
    const thumb=btn('打开大图',()=>open(thumb,index),'coast-open');
    const small=photo(0);thumb.setAttribute('aria-label','打开海岸插图灯箱');thumb.replaceChildren(small);
    const caption=el('figcaption'),title=el('strong','',names[0]),counter=el('span','','01 / 03');
    caption.append(title,counter);figure.append(thumb,caption);
    const tiles=el('div','lab-row');
    const thumbs=names.map((name,n)=>{
        const button=btn(name,()=>open(button,n),'proof');
        button.setAttribute('aria-label','打开：'+name);button.replaceChildren(photo(n));tiles.append(button);return button;
    });
    const dialog=el('dialog','coast-dialog');
    dialog.setAttribute('aria-label','海岸插图浏览');
    const shade=el('div','coast-shade');shade.setAttribute('aria-hidden','true');
    const frame=el('div','coast-frame'),full=photo(0),controls=el('div','coast-controls');
    frame.append(full);frame.tabIndex=0;frame.setAttribute('aria-label','图片缩放区域');
    const meter=el('output'),quit=btn('关闭',()=>close(),'coast-quit');
    controls.append(btn('←',()=>change(index-1)),btn('−',()=>zoomBy(-.5)),meter,btn('＋',()=>zoomBy(.5)),btn('→',()=>change(index+1)),quit);
    ['上一张','缩小','放大','下一张','关闭'].forEach((label,i)=>controls.querySelectorAll('button')[i].setAttribute('aria-label',label));
    const layer=el('div','coast-flight'), clone=el('img','coast-fly-image');
    clone.alt='';clone.draggable=false;layer.setAttribute('aria-hidden','true');layer.hidden=true;layer.append(clone);
    dialog.append(shade,frame,controls,layer);host.append(figure,tiles,dialog);

    const signal=ctx.signal;
    let index=0,zoom=1,px=0,py=0,drag:null|{id:number,x:number,y:number}=null;
    let opener:HTMLButtonElement|null=null,source:HTMLImageElement|null=null;
    let effects:Animation[] = [],deadline=0,run=0,dispose:(()=>void)|undefined;
    let trajectory:{from:PhotoGeometry;to:PhotoGeometry;clock:Animation}|null=null;
    let viewportAtStart:{w:number;h:number;x:number;y:number;scale:number}|null=null;
    let phase:'closed'|'opening'|'open'|'closing'='closed',restoreFocus=true;
    function setPhase(next:typeof phase){
        phase=next;dialog.dataset.phase=next;
    }
    function muteSource(next:HTMLImageElement|null) {
        source?.removeAttribute('data-coast-origin');
        source=next;
        source?.setAttribute('data-coast-origin','');
    }
    function stopFlight(){
        run++;
        clearTimeout(deadline);
        for(const effect of effects) effect.cancel();
        effects=[];
        trajectory=null;
        viewportAtStart=null;
        layer.hidden=true;
        frame.removeAttribute('data-coast-clone');
        muteSource(null);
    }
    function settleOpen(){
        stopFlight();
        setPhase('open');
    }
    function settleClosed(){
        stopFlight();
        dispose?.();dispose=undefined;
        setPhase('closed');
        if(dialog.open)dialog.close();
        if(restoreFocus&&!signal.aborted){
            const back=[opener,thumb,...thumbs].find(button=>button?.isConnected&&button.getClientRects().length
                &&getComputedStyle(button).visibility!=='hidden');
            const heading=host.closest('.ci-content')?.querySelector<HTMLElement>('.ci-case-head h2')
                ?? document.getElementById('name');
            (back??heading)?.focus({preventScroll:true});
        }
        opener=null;
    }
    function scale(value:number) {
        zoom=Math.max(1,Math.min(value,4));
        const boundX=full.clientWidth*(zoom-1)/2,boundY=full.clientHeight*(zoom-1)/2;
        px=Math.max(-boundX,Math.min(px,boundX));py=Math.max(-boundY,Math.min(py,boundY));
        full.style.transform='translate('+px+'px,'+py+'px) scale('+zoom+')';
        frame.dataset.zoomed=String(zoom>1);meter.textContent=Math.round(zoom*100)+'%';
    }
    function choose(n:number){
        index=(n+names.length)%names.length;
        small.src=full.src=gallery[index];small.alt=full.alt=title.textContent=names[index];
        counter.textContent='0'+(index+1)+' / 03';
        thumbs.forEach((b,i)=>i===index?b.setAttribute('aria-current','true'):b.removeAttribute('aria-current'));
        px=py=0;scale(1);ctx.announce(names[index]);
    }
    function change(n:number){
        if(phase==='closing')return;
        if(phase==='opening')settleOpen();
        choose(n);
    }
    function zoomBy(by:number,absolute=false){
        if(phase==='closing')return;
        if(phase==='opening')settleOpen();
        scale(absolute?by:zoom+by);
    }
    function opacity(node:HTMLElement){
        const value=parseFloat(getComputedStyle(node).opacity);
        return Number.isFinite(value)?value:1;
    }
    function tweenImage(from:PhotoGeometry|null,to:PhotoGeometry|null,anchor:HTMLImageElement|null,out:boolean,shadeFrom:number,controlsFrom:number,fadeImage=false){
        viewportAtStart=viewportStamp();
        const duration=out?330:420;
        const easing=out?'cubic-bezier(.38,.02,.47,.99)':'cubic-bezier(.16,.76,.25,1)';
        const opts:KeyframeAnimationOptions={duration,easing,fill:'both'};
        let trigger:Animation;
        if(from&&to){
            muteSource(anchor);
            layer.hidden=false;
            frame.setAttribute('data-coast-clone','');
            const bounds=layer.getBoundingClientRect();
            clone.src=full.src;
            const paths=[photoMask(from,bounds),photoMask(to,bounds)];
            const transforms=[photoTransform(from,bounds,clone),photoTransform(to,bounds,clone)];
            // Pin the fallback style as well, even before the animation timeline gets its first frame.
            layer.style.clipPath=paths[0];clone.style.transform=transforms[0];
            trigger=clone.animate(transforms.map((transform,i)=>({transform,opacity:fadeImage&&i===1?0:1})),opts);
            effects.push(trigger,layer.animate(paths.map(clipPath=>({clipPath})),opts));
            trajectory={from,to,clock:trigger};
        } else {
            trigger=frame.animate([{opacity:out?1:0},{opacity:out?0:1}],opts);
            effects.push(trigger);
        }
        effects.push(shade.animate([{opacity:shadeFrom},{opacity:out?0:1}],opts));
        effects.push(controls.animate([{opacity:controlsFrom},{opacity:out?0:controlsFrom,offset:out?.38:.24},{opacity:out?0:1}],opts));
        const stamp=run;
        const finish=()=>{if(stamp===run){if(out)settleClosed();else settleOpen()}};
        // A background or hidden Windows WebView can freeze the compositor while timers still run.
        deadline=window.setTimeout(finish,duration+80);
        void trigger.finished.then(finish,()=>{/* A newer flight or an unmount cancelled this one. */});
    }
    function open(trigger:HTMLButtonElement,n:number){
        if(phase==='closing'){restoreFocus=false;settleClosed()}
        if(dialog.open||signal.aborted)return;
        const origin=trigger.querySelector('img');
        const from=origin?photoGeometry(origin):null;
        opener=trigger;restoreFocus=true;
        choose(n);
        setPhase('opening');
        dialog.showModal();
        dispose=ctx.registerOverlay?.({kind:'lightbox',element:dialog,close,alive:()=>dialog.open});
        frame.focus({preventScroll:true});
        const to=photoGeometry(full,dialog);
        if(ctx.reduced()||document.hidden)settleOpen();
        else tweenImage(from,to,origin,false,0,0);
    }
    function close(restore=true){
        if(!dialog.open||phase==='closing')return;
        restoreFocus=restore;drag=null;
        // If Escape interrupts an opening flight, reverse from that exact intermediate frame.
        const shape=trajectory
            ? blendGeometry(trajectory.from,trajectory.to,trajectory.clock.effect?.getComputedTiming().progress??0)
            : photoGeometry(full,dialog);
        const shadeFrom=opacity(shade),controlsFrom=opacity(controls);
        const same=opener?.querySelector('img');
        const target=same?.src===full.src?same:thumbs[index]?.querySelector('img');
        const to=target?photoGeometry(target):null;
        stopFlight();
        setPhase('closing');
        if(ctx.reduced()||document.hidden)settleClosed();
        else tweenImage(shape,to??shape,to?(target||null):null,true,shadeFrom,controlsFrom,!to);
    }
    function settleForLayout() {
        if(phase==='opening')settleOpen();
        else if(phase==='closing')settleClosed();
        else if(phase==='open')scale(zoom);
    }
    function viewportStamp() {
        const vv=window.visualViewport;
        return {w:innerWidth,h:innerHeight,x:vv?.offsetLeft??0,y:vv?.offsetTop??0,scale:vv?.scale??1};
    }
    function viewportResize() {
        if(viewportAtStart){
            const next=viewportStamp(),prev=viewportAtStart;
            // Win32/WebView can deliver the prior resize after an already measured open.
            if(next.w===prev.w&&next.h===prev.h&&next.x===prev.x&&next.y===prev.y&&next.scale===prev.scale)return;
        }
        settleForLayout();
    }
    window.addEventListener('resize',viewportResize,{signal});
    window.visualViewport?.addEventListener('resize',viewportResize,{signal});
    document.addEventListener('scroll',e=>{
        const target=e.target;
        if(!trajectory||!source||!(target===document||(target instanceof HTMLElement&&target.contains(source))))return;
        // scrollIntoView may already be reflected in the source rect at click time.
        // Finish only when a real geometry change invalidates the measured endpoint.
        const current=photoGeometry(source),end=phase==='opening'?trajectory.from:trajectory.to;
        if(!current||Math.abs(current.clip.left-end.clip.left)>.5||Math.abs(current.clip.top-end.clip.top)>.5
            ||Math.abs(current.clip.width-end.clip.width)>.5||Math.abs(current.clip.height-end.clip.height)>.5)settleForLayout();
    },{signal,capture:true});
    matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change',()=>{if(ctx.reduced())settleForLayout()},{signal});
    const owner=host.closest('.cadt-interior')||document.documentElement;
    const preference=new MutationObserver(()=>{if(ctx.reduced())settleForLayout()});
    preference.observe(owner,{attributes:true,attributeFilter:['data-reduced']});
    dialog.oncancel=e=>{e.preventDefault();close()};
    // Clicking the contained image is not a background click, including pointer-capture releases.
    let backgroundPressed=false;
    const isBackground=(target:EventTarget|null)=>target===dialog||target===shade||target===frame;
    dialog.onpointerdown=e=>backgroundPressed=isBackground(e.target);
    dialog.onclick=e=>{if(backgroundPressed&&isBackground(e.target))close();backgroundPressed=false};
    dialog.onkeydown=e=>{
        // Some WebView2 hosts hand Tab from the last control to the native shell,
        // even with an HTML top-layer modal. Keep both wrap directions in the viewer.
        if(e.key==='Tab') {
            const items=[frame,...controls.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
            const at=items.findIndex(item=>item===document.activeElement);
            if(at===-1||(e.shiftKey?at===0:at===items.length-1)){
                e.preventDefault();(e.shiftKey?items.at(-1):items[0])?.focus({preventScroll:true});
            }
            return;
        }
        if(e.key==='ArrowLeft')change(index-1);else if(e.key==='ArrowRight')change(index+1);
        else if(e.key==='+'||e.key==='=')zoomBy(.5);else if(e.key==='-')zoomBy(-.5);else if(e.key==='0')zoomBy(1,true);else return;e.preventDefault();
    };
    full.ondblclick=()=>zoomBy(zoom===1?2:1,true);
    frame.addEventListener('wheel',e=>{e.preventDefault();if(e.deltaY)zoomBy(e.deltaY<0?.25:-.25)},{passive:false,signal});
    full.onpointerdown=e=>{if(phase!=='open'||e.button!==0||zoom===1||!e.isPrimary)return;full.setPointerCapture(e.pointerId);drag={id:e.pointerId,x:e.clientX-px,y:e.clientY-py}};
    full.onpointermove=e=>{if(drag?.id===e.pointerId){px=e.clientX-drag.x;py=e.clientY-drag.y;scale(zoom)}};
    full.onlostpointercapture=()=>drag=null;
    signal.addEventListener('abort',()=>{preference.disconnect();restoreFocus=false;settleClosed()},{once:true});
    choose(0);
}};

const show:Demo={id:'show-more',title:'展开全文',hint:'长说明先读三行。试着在动画中反向切换，或调整窗口宽度，段落不会被压扁。',mount(host,ctx){
    const note=el('article','mx-paper note');note.append(el('h3','','关于这次导入'));
    const viewport=el('div','more-mask'), copy=el('div','more-text');viewport.id='full-note';
    copy.append(el('p','','三月的海风把测站的落款吹花了。整理本次观测记录时，录入员发现同一份船期表在两个目录中各存了一份。它们有相同的编号，却分别标着出发时间和到港时间。先别急着去重。'),
        el('p','','把灰色的旧记录单独保留，展开变更摘要，按照“潮位”和“风向”重新核对几个时间点。表末空白的两行是没有观测，而不是潮位为零。'),
        el('p','','下次导入时，先确认日期格式和时区，再把两份文件按船次合并。这样每次点回原始行，依然能读到当天值班人的批注。'));
    viewport.append(copy);
    let open=false;const toggle=btn('展开全文 ↓',()=>{open=!open;reflow()},'more-trigger');
    toggle.setAttribute('aria-controls',viewport.id);
    function reflow(){
        const limit=parseFloat(getComputedStyle(copy).lineHeight)*3;
        toggle.hidden=copy.scrollHeight<=limit+1;
        toggle.setAttribute('aria-expanded',String(open));toggle.textContent=open?'收起全文 ↑':'展开全文 ↓';
        viewport.classList.toggle('closed',!open&&!toggle.hidden);
        viewport.style.height=(open?copy.scrollHeight:Math.min(copy.scrollHeight,limit))+'px';
    }
    note.append(viewport,toggle);host.append(note);reflow();
    const ro=new ResizeObserver(reflow);ro.observe(copy);
    ctx.signal.addEventListener('abort',()=>ro.disconnect());
}};
const order:Demo={id:'reorder-list',title:'拖拽排序',hint:'拖动左侧把手，或空格抓取、方向键移动、空格落下，Esc 撤销。也能直接点右侧的上移、下移按钮。',mount(host,ctx){
    const list=el('ol','mx-list'), report=el('p','lab-caption','拖动任务以改变执行顺序');
    host.append(list,report);list.setAttribute('aria-label','导入流水线');
    const phases=['校验文件格式','标记重复项','合并同名列','建立日期索引','生成变更摘要'];
    let grabbed:HTMLLIElement|null=null, start=0, target=0,pointer=-1,origin=0,offset=0;
    let rows:HTMLLIElement[]=[];
    function say(s:string){report.textContent=s;ctx.announce(s)}
    function step(){return rows[1].offsetTop-rows[0].offsetTop}
    function position(){
        rows.forEach((row,i)=>{
            (row.querySelector('.rank') as HTMLElement).textContent='0'+(i+1);
            const buttons=row.querySelectorAll('button');
            buttons[1].setAttribute('aria-disabled',String(!i));
            buttons[2].setAttribute('aria-disabled',String(i===rows.length-1));
        });
    }
    function move(to:number,delta?:number){
        if(!grabbed)return;
        target=Math.max(0,Math.min(rows.length-1,to));
        const size=step();
        rows.forEach((row,i)=>{
            const shift=i===start?delta??(target-start)*size:i>start&&i<=target?-size:i<start&&i>=target?size:0;
            row.style.transform='translateY('+shift+'px)';
        });
        say('第 '+(target+1)+' 位 · '+grabbed.dataset.name+'，松开或空格放下');
    }
    function take(row:HTMLLIElement){
        if(grabbed)finish(false);
        grabbed=row;start=target=rows.indexOf(row);
        row.classList.add('grabbed');row.querySelector('button')!.setAttribute('aria-pressed','true');move(start);
    }
    function finish(commit:boolean, focus=true){
        if(!grabbed)return;const row=grabbed;grabbed=null;
        pointer=-1;
        row.classList.remove('grabbed','under-pointer');
        const handle=row.querySelector('button')!;
        handle.setAttribute('aria-pressed','false');
        const prev=rows.map(r=>r.getBoundingClientRect().top), before=rows.slice();
        rows.forEach(r=>{r.style.transition='none';r.style.transform=''});
        if(commit&&target!==start){
            rows.splice(start,1);rows.splice(target,0,row);
            list.insertBefore(row,rows[target+1]??null);
        }
        position();
        for(const r of rows){
            const y=prev[before.indexOf(r)]-r.getBoundingClientRect().top;
            r.style.transition='';
            if(!ctx.reduced()&&Math.abs(y)>1)r.animate([{transform:'translateY('+y+'px)'},{transform:'none'}],{duration:145,easing:'ease-out'});
        }
        if(focus)handle.focus({preventScroll:true});
        say(commit?row.dataset.name+' 已放在第 '+(target+1)+' 位':'已还原原来的顺序');
    }
    rows=phases.map((name)=>{
        const row=el('li','mx-item');row.dataset.name=name;
        const grip=btn('⠿',undefined,'handle');grip.setAttribute('aria-label','抓取 '+name);grip.setAttribute('aria-pressed','false');
        grip.onkeydown=e=>{
            if(e.key===' '||e.key==='Enter'){e.preventDefault();if(!e.repeat)grabbed===row?finish(true):take(row);return;}
            if(grabbed!==row)return;
            if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();move(target+(e.key==='ArrowDown'?1:-1))}
            if(e.key==='Tab')finish(false,false);
        };
        grip.onclick=e=>{if(!e.detail)grabbed===row?finish(true):take(row)};
        grip.onpointerdown=e=>{
            if(!e.isPrimary||e.button!==0)return;
            e.preventDefault();grip.focus({preventScroll:true});grip.setPointerCapture(e.pointerId);take(row);
            pointer=e.pointerId;origin=e.clientY;offset=0;row.classList.add('under-pointer');
        };
        grip.onpointermove=e=>{
            if(grabbed!==row||e.pointerId!==pointer)return;
            offset=Math.max(-start*step(),Math.min((rows.length-start-1)*step(),e.clientY-origin));
            move(start+Math.round(offset/step()),offset);
        };
        grip.onpointerup=e=>{if(e.pointerId===pointer&&grabbed===row)finish(true)};
        grip.onpointercancel=grip.onlostpointercapture=()=>{if(grabbed===row&&pointer>=0)finish(false)};
        const arrows=[-1,1].map(delta=>{
            const arrow=btn(delta<0?'↑':'↓',()=>{
                if(grabbed)finish(false);
                if(arrow.getAttribute('aria-disabled')==='true')return;
                take(row);move(start+delta);finish(true,false);arrow.focus({preventScroll:true});
            },'shift');
            arrow.setAttribute('aria-label',(delta<0?'上移 ':'下移 ')+name);return arrow;
        });
        const task=el('span','task',name);task.title=name;
        row.append(grip,el('span','rank'),task,...arrows);list.append(row);return row;
    });
    position();
    window.addEventListener('keydown',e=>{if(e.key==='Escape'&&grabbed){e.preventDefault();finish(false)}},{signal:ctx.signal});
    window.addEventListener('blur',()=>finish(false,false),{signal:ctx.signal});
    document.addEventListener('pointerdown',e=>{if(grabbed&&!(e.target as HTMLElement).closest('.handle'))finish(false,false)},{signal:ctx.signal});
}};
const slider:Demo={id:'slider-detents',title:'刻度吸附',hint:'拖动预览比例，靠近常用刻度会吸附。用左右键细调，或直接点刻度。',mount(host,ctx){
    const wrap=el('div','mx-paper lab-stack mx-slider'),out=el('output'),bar=el('input','mx-scale');
    const frame=el('div','scale-frame'),image=photo(1);frame.append(image);
    bar.type='range';bar.min='25';bar.max='175';bar.value='100';bar.setAttribute('aria-label','预览比例');
    const stops=[25,50,75,100,125,150,175],keys=el('div','detents');
    let dragging=false, lock=-1;
    stops.forEach(n=>keys.append(btn(n+'%',()=>{bar.value=String(n);paint()},'detent')));
    function paint(){
        let v=Number(bar.value);
        if(dragging){
            if(lock>0&&Math.abs(lock-v)>5)lock=-1;
            lock=lock>0?lock:stops.find(t=>Math.abs(v-t)<=3)??-1;
            if(lock>0)v=lock;
            bar.value=String(v);
        }
        image.style.transform='scale('+(v/100)+')';out.textContent='预览比例 '+v+'%';
        bar.setAttribute('aria-valuetext',v+'%');
        Array.from(keys.children).forEach((b,i)=>b.setAttribute('aria-pressed',String(v===stops[i])));
    }
    bar.onpointerdown=()=>dragging=true;
    window.addEventListener('pointerup',()=>{dragging=false;lock=-1},{signal:ctx.signal});
    bar.onpointercancel=bar.onblur=()=>{dragging=false;lock=-1};
    bar.oninput=paint;wrap.append(frame,out,bar,keys);host.append(wrap);paint();
}};
const swipe:Demo={id:'swipe-deck',title:'滑动筛选',hint:'向右保留图片，向左跳过。短拖会弹回，方向键和底部按钮也能操作。',mount(host,ctx){
    const wrap=el('div','mx-deck'), deck=el('div','deck-card'),status=el('div','lab-caption');
    const img=photo(0),title=el('strong'),buttons=el('div','lab-row');
    deck.tabIndex=0;deck.setAttribute('role','group');deck.setAttribute('aria-label','左右滑动图片以筛选');
    let card=0, choices:boolean[]=[],start=0,ptr=-1,sent=false;
    function paint(){
        deck.style.transform='';img.src=gallery[card];img.alt=names[card];
        title.textContent=names[card];status.textContent='第 '+(card+1)+' / 3 张 · 已保留 '+choices.filter(Boolean).length+' 张';
        ptr=-1;sent=false;
    }
    function submit(keep:boolean){
        if(sent)return;sent=true;
        const complete=()=>{
            choices.push(keep);
            if(++card>=names.length){
                status.textContent='本轮保留：'+(names.filter((_,i)=>choices[i]).join('、')||'无');
                const reset=btn('再筛一次',()=>{choices=[];card=0;buttons.replaceChildren(skip,yes);wrap.hidden=false;paint();deck.focus()});
                buttons.replaceChildren(reset);wrap.hidden=true;reset.focus();
            }else paint();
            ctx.announce(status.textContent!);
        };
        if(ctx.reduced())complete();
        else deck.animate([{transform:deck.style.transform||'none'},{opacity:0,transform:'translateX('+(keep?65:-65)+'%) rotate('+(keep?15:-15)+'deg)'}],{duration:160}).finished.then(complete,()=>{});
    }
    const skip=btn('← 跳过',()=>submit(false)),yes=btn('保留 →',()=>submit(true),'primary');
    deck.onpointerdown=e=>{if(!sent&&e.isPrimary&&e.button===0){start=e.clientX;ptr=e.pointerId;deck.setPointerCapture(ptr)}};
    deck.onpointermove=e=>{if(ptr===e.pointerId){const dx=Math.max(-140,Math.min(140,e.clientX-start));deck.style.transform='translateX('+dx+'px) rotate('+dx/13+'deg)'}};
    deck.onpointerup=e=>{if(ptr===e.pointerId){ptr=-1;const dx=e.clientX-start;if(Math.abs(dx)>=60)submit(dx>0);else deck.style.transform=''}};
    deck.onpointercancel=deck.onlostpointercapture=()=>{if(ptr!==-1){ptr=-1;deck.style.transform=''}};
    deck.onkeydown=e=>{if(['ArrowLeft','ArrowRight'].includes(e.key)){e.preventDefault();submit(e.key==='ArrowRight')}};
    buttons.append(skip,yes);deck.append(img,title);wrap.append(deck);host.append(wrap,status,buttons);paint();
}};
const longPress:Demo={id:'long-press',title:'长按预览',hint:'按住样本 650 ms 打开摘要；拖离、松开、切窗或按 Esc 都会中止。也可用空格。',mount(host,ctx){
    const pad=btn('按住查看元数据',undefined,'mx-hold'),track=el('span','mx-fill'),message=el('p','lab-caption','未展开');
    let timer=0,point:{x:number,y:number}|null=null;
    const stop=(text:string)=>{
        if(timer){clearTimeout(timer);timer=0;message.textContent=text;track.classList.remove('filling')}
        point=null;
    };
    const begin=()=>{
        if(timer)return;
        message.textContent='继续按住…';track.classList.add('filling');
        timer=window.setTimeout(()=>{stop('观测点 A-07 · 24 列 · 1,820 行 · UTF-8');ctx.announce(message.textContent!)},650);
    };
    const cancel=()=>stop('已取消，重新按住即可查看');
    pad.onpointerdown=e=>{if(e.isPrimary&&e.button===0){point={x:e.clientX,y:e.clientY};begin()}};
    pad.onpointermove=e=>{if(point&&Math.hypot(e.clientX-point.x,e.clientY-point.y)>12)cancel()};
    pad.onpointerleave=pad.onpointerup=pad.onpointercancel=pad.onblur=cancel;
    pad.oncontextmenu=e=>e.preventDefault();
    pad.onkeydown=e=>{if(e.key==='Escape')cancel();if([' ','Enter'].includes(e.key)){e.preventDefault();if(!e.repeat)begin()}};
    pad.onkeyup=e=>{if([' ','Enter'].includes(e.key))cancel()};
    window.addEventListener('blur',cancel,{signal:ctx.signal});document.addEventListener('visibilitychange',cancel,{signal:ctx.signal});
    ctx.signal.addEventListener('abort',cancel);
    pad.append(track);host.append(pad,message);
}};
const reveal:Demo={id:'text-reveal',title:'文字渐显',hint:'按阅读顺序揭开一段摘要；可随时重播，减弱动效时直接呈现全文。',mount(host,ctx){
    const copy=el('p','mx-reveal'),parts=['潮水','正在','退去，','灯塔','也熄了。','但在','交班簿上，','还有','一封','无人','签收的','信。'];
    copy.setAttribute('aria-label',parts.join(''));
    parts.forEach(part=>{const s=el('span','',part);s.setAttribute('aria-hidden','true');copy.append(s)});
    function replay(){
        [...copy.children].forEach((span,i)=>{span.getAnimations().forEach(a=>a.cancel());if(!ctx.reduced())span.animate([{opacity:0,transform:'translateY(9px)',filter:'blur(3px)'},{opacity:1,transform:'none',filter:'blur(0)'}],{duration:390,delay:i*78,easing:'ease-out',fill:'backwards'})});
    }
    host.append(copy,btn('再读一遍',replay));replay();
}};
const marquee:Demo={id:'logo-marquee',title:'循环标识',hint:'悬停或聚焦时停止，离开后从原处接续；减弱动效时可手动横向查看。',mount(host){
    const frame=el('div','mx-band'),rail=el('div','mx-rail');
    frame.tabIndex=0;frame.setAttribute('aria-label','支持的文件格式');
    for(let i=0;i<2;i++){
        const row=el('div','mx-logos');
        if(i)row.setAttribute('aria-hidden','true');
        ['◫ CSV','⌗ SQL','◈ YAML','▦ XLSX','{} JSON','◉ XML','↳ LOG'].forEach(t=>row.append(el('span','',t)));rail.append(row);
    }
    let stopped=false;
    const pause=btn('暂停滚动',()=>{stopped=!stopped;rail.classList.toggle('paused',stopped);pause.textContent=stopped?'继续滚动':'暂停滚动'});
    frame.append(rail);host.append(frame,pause);pause.classList.add('mx-marquee-toggle');
}};
const blur:Demo={id:'blur-up-image',title:'渐进载图',hint:'先显示本地低清占位图，待新图解码完成后淡入；快速切换时只保留最近一次请求。',gap:'内置插图模拟加载延迟，不发起网络请求。',mount(host,ctx){
    const pic=el('figure','mx-blur'),placeholder=photo(0),status=el('div','lab-caption');
    const canvas=el('canvas');canvas.width=24;canvas.height=14;
    let token=0,timer=0,i=0;
    function load(i:number){
        const n=++token;clearTimeout(timer);pic.replaceChildren(placeholder);
        status.textContent='加载占位图…';
        const next=photo(i);
        next.decode().then(()=>{
            if(n!==token)return;
            canvas.getContext('2d')!.drawImage(next,0,0,24,14);
            placeholder.src=canvas.toDataURL();placeholder.alt=names[i];
            timer=window.setTimeout(()=>{
                if(n!==token)return;next.className='mx-resolved';pic.append(next);status.textContent=names[i]+' · 解码完成';
            },680);
        }).catch(()=>{if(n===token)status.textContent='载入失败，请重试'});
    }
    host.append(pic,status,btn('换一张',()=>load(i=(i+1)%3)));load(i);
    ctx.signal.addEventListener('abort',()=>{token++;clearTimeout(timer)});
}};
const carousel:Demo={id:'snap-carousel',title:'吸附轮播',hint:'横向扫动本地图集，松手停在最近的一张；用方向键或下方按钮也可切换。',mount(host,ctx){
    const reel=el('div','mx-carousel'),controls=el('div','lab-row mx-carousel-nav'),out=el('output','lab-caption');
    reel.tabIndex=0;reel.setAttribute('aria-label','海城图集');
    names.forEach((title,i)=>{const fig=el('figure');fig.append(photo(i),el('figcaption','',title));reel.append(fig)});
    const index=()=>Math.round(reel.scrollLeft/reel.clientWidth);
    function go(d:number){reel.scrollTo({left:(index()+d)*reel.clientWidth,behavior:ctx.reduced()?'instant':'smooth'})}
    const prev=btn('← 上一张',()=>go(-1)),next=btn('下一张 →',()=>go(1));
    function update(){out.textContent=index()+1+' / 3';prev.disabled=index()===0;next.disabled=index()===2}
    reel.onscroll=update;
    reel.onkeydown=e=>{if(e.key==='ArrowRight'||e.key==='ArrowLeft'){e.preventDefault();go(e.key==='ArrowRight'?1:-1)}};
    controls.append(prev,out,next);host.append(reel,controls);update();
}};
function scrollDoc(id:string,title:string,hint:string):Demo{
    return{id,title,hint,mount(host,ctx){
        const frame=el('div','mx-paper mx-scroll'),head=el('div','mx-head'),meter=el('progress'),output=el('output','lab-caption'),toolbar=el('div','lab-row mx-tools');
        const chapters=[
            ['准备','选取海城的潮汐表与船班记录，先保留原来的行序。按站点和日期查看缺失值，确认哪些是当天没有观测，哪些是导入异常。'],
            ['清洗','切换到列视图，把“上午”和“下午”规范为二十四小时制。不同来源对空白的定义不同，不要将列里所有的空值都改写为零。'],
            ['核验','同一班船可能先在东码头登记，再去西码头取货。发现船次相同时，把两条记录并排放，核对航向、到港时间和实际停靠点。'],
            ['交付','生成一份变更摘要并确认新增记录的数量。只有当摘要与值班簿完全相符时才导出副本，保留原始数据供交班人复核。']
        ];
        frame.tabIndex=0;frame.setAttribute('aria-label','可滚动的示例手册');
        const sections=chapters.map(([h,p],i)=>{
            const s=el('section');s.append(el('h3','','0'+(i+1)+'　'+h),el('p','',p));return s;
        });
        const links=sections.map((s,i)=>btn(chapters[i][0],()=>frame.scrollTo({top:s.offsetTop-sections[0].offsetTop,behavior:ctx.reduced()?'instant':'smooth'}),'mx-jump'));
        const back=btn('回到开头 ↑',()=>frame.scrollTo({top:0,behavior:ctx.reduced()?'instant':'smooth'}));
        head.append(el('strong','','潮汐表 · 导入手册'),output);frame.append(head,...sections);
        meter.max=100;meter.setAttribute('aria-label','阅览进度');
        if(id==='scroll-spy'){toolbar.append(...links);host.append(toolbar)}
        if(id==='reading-progress'){head.append(meter)}
        if(id==='hide-on-scroll'){head.prepend(btn('收藏',e=>{const b=e.currentTarget as HTMLButtonElement;b.textContent=b.textContent==='收藏'?'已收藏':'收藏'}))}
        frame.dataset.mode=id;host.append(frame,back);
        let last=0;
        function read(){
            const top=frame.scrollTop,progress=Math.round(top/Math.max(1,frame.scrollHeight-frame.clientHeight)*100);
            if(id==='sticky-header')head.classList.toggle('compact',top>35);
            if(id==='hide-on-scroll'&&(Math.abs(last-top)>3||top<15))head.classList.toggle('away',top>last&&top>70);
            let active=0;
            sections.forEach((s,i)=>{if(s.offsetTop-sections[0].offsetTop<=top+6||progress===100)active=i});
            links.forEach((b,i)=>b.setAttribute('aria-current',i===active?'location':'false'));
            meter.value=progress;output.textContent=id==='reading-progress'?progress+'%':chapters[active][0];last=top;
        }
        head.addEventListener('focusin',()=>head.classList.remove('away'));
        frame.onscroll=read;read();
    }}
}
export const motion:Demo[]=[lightbox,show,order,slider,swipe,longPress,reveal,marquee,blur,carousel,
    scrollDoc('sticky-header','收缩页眉','向下滚动内页，标题栏缩窄，返回顶部后恢复。'),
    scrollDoc('reading-progress','阅读进度','滚动这份导入手册，百分比和进度条一起更新。'),
    scrollDoc('scroll-spy','章节跟随','可点击章节跳转，也可滚动阅读；高亮跟随当前小节。'),
    scrollDoc('hide-on-scroll','滚动收起','下滑让工具栏让出阅读空间，上滑或键盘聚焦时恢复。')];
