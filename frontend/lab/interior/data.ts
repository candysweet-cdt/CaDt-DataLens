// Isolated, local sample data. Nothing here calls a Wails binding or a remote endpoint.

import {btn, type Demo} from './kit.ts';

type Ctx = Parameters<Demo['mount']>[1];
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') {
    const node = document.createElement(tag);
    node.className = cls;
    if (text) node.textContent = text;
    return node;
}
const label = (s: string) => el('span', 'dt-label', s);
const number = (n: number) => n.toLocaleString('zh-CN');
function row(...children: HTMLElement[]) {
    const r = el('div', 'lab-row dt-actions');
    r.append(...children);
    return r;
}
function between(...children: HTMLElement[]) {
    const r = el('div', 'dt-between');
    r.append(...children);
    return r;
}
function start(host: HTMLElement, ctx: Ctx) {
    const root = el('div', 'dt-lab');

    host.append(root);
    const pending = new Set<number>();
    function later(run: () => void, ms: number) {
        const id = window.setTimeout(() => {
            pending.delete(id);
            if (!ctx.signal.aborted) run();
        }, ms);
        pending.add(id);
        return () => {clearTimeout(id); pending.delete(id);};
    }
    let cancelMsg: (() => void) | undefined;
    function say(text: string) {
        cancelMsg?.();
        cancelMsg = later(() => ctx.announce(text), 280);
    }
    ctx.signal.addEventListener('abort', () => {
        pending.forEach(id => clearTimeout(id));
        pending.clear();
        root.querySelectorAll('*').forEach(n => n.getAnimations().forEach(a => a.cancel()));
    }, {once: true});
    function move(items: HTMLElement[], mutate: () => void) {
        const before = items.map(it => it.getBoundingClientRect());
        items.forEach(it => it.getAnimations().forEach(a => a.cancel()));
        mutate();
        if (ctx.reduced()) return;
        items.forEach((it,i) => {
            const from = before[i], to = it.getBoundingClientRect();
            if (!to.width) return;
            const key = from.width ? {transform: 'translate('+(from.x-to.x)+'px,'+(from.y-to.y)+'px)'} : {opacity:0, transform:'translateY(6px)'};
            it.animate([key, {opacity:1, transform:'none'}], {duration:310, easing:'cubic-bezier(.2,.76,.2,1)'});
        });
    }
    return {root, later, move, say};
}
function scrollBox(name: string) {
    const box = el('div', 'dt-scroll');
    box.tabIndex = 0;
    box.setAttribute('role','region');
    box.setAttribute('aria-label',name);
    return box;
}
function horizontalRegion(name:string, content:HTMLElement, ctx:Ctx, style='dt-table-scroll') {
    const box=el('div',style);
    box.setAttribute('role','region');box.setAttribute('aria-label',name);box.append(content);
    const resize=new ResizeObserver(()=>{
        const needed=box.scrollWidth>box.clientWidth+1;
        if(needed)box.tabIndex=0;else box.removeAttribute('tabindex');
    });
    resize.observe(box);
    ctx.signal.addEventListener('abort',()=>resize.disconnect(),{once:true});
    return box;
}
function cells(count: number, name: string) {
    const track = el('div', 'dt-track');
    track.setAttribute('role','progressbar');
    track.setAttribute('aria-label',name);
    track.setAttribute('aria-valuemin','0');
    track.setAttribute('aria-valuemax','100');
    const parts = Array.from({length:count}, () => el('i'));
    track.append(...parts);
    function put(value: number, known = true) {
        const on = Math.round(value * count / 100);
        parts.forEach((p,i) => p.classList.toggle('dt-on',i<on));
        if (known) track.setAttribute('aria-valuenow',String(value));
        else track.removeAttribute('aria-valuenow');
    }
    return {track,put};
}

export const data: Demo[] = [
    {
        id:'skeleton-swap', title:'骨架占位', hint:'比较慢查询与缓存命中。标题和操作区都不会被结果挤开。',
        mount(host,ctx) {
            const {root,later} = start(host,ctx);
            const box = el('div','dt-query');
            box.setAttribute('role','group');
            box.setAttribute('aria-label','统计查询');
            const results = el('div','dt-layer');
            results.append(label('工作区 · 本周查询'),el('strong','dt-num','2,486'),el('span','dt-up','↑ 比上周多 124 次'));
            const ghost = el('div','dt-layer dt-ghost');
            ghost.setAttribute('aria-hidden','true');
            ghost.append(el('i'),el('i'),el('i'));
            box.append(results,ghost);
            let finish: (()=>void) | undefined, show: (()=>void) | undefined;
            function refresh(hot: boolean) {
                show?.(); finish?.();
                box.setAttribute('aria-busy','true');
                results.setAttribute('aria-hidden','true');
                box.dataset.phase = 'pending';
                show = later(() => {box.dataset.phase = 'skeleton';}, 145);
                finish = later(() => {
                    show?.(); box.dataset.phase = 'shown';
                    results.removeAttribute('aria-hidden');
                    box.setAttribute('aria-busy','false');
                    ctx.announce('本周共查询 2,486 次');
                },hot ? 70 : 1250);
            }
            root.append(box,row(btn('重新查询',()=>refresh(false),'primary'),btn('命中缓存',()=>refresh(true))));
            refresh(false);
        },
    },
    {
        id:'progress-bar', title:'进度交接', hint:'先估算文件大小，再按已知总量更新。暂停不会丢失进度。',
        mount(host,ctx) {
            const {root,later} = start(host,ctx);
            const {track,put} = cells(25,'导出进度');
            const readout = el('strong','dt-mono');
            const main = btn('开始导出',toggle,'primary dt-steady');
            const note = label('模拟导出 · 仅演示进度');
            root.append(between(el('strong','','events.parquet'),readout),track,note,row(main));
            let n = 0, active = false, cancel: (()=>void) | undefined;
            function draw() {
                const sizing = n<=8;
                const v = Math.min(100, (n-7)*4);
                put(sizing ? Math.round(4*(1-Math.exp(-n/3)))*4 : v,!sizing);
                readout.textContent = sizing ? '估算中' : v+'%';
                if (n>=32) {
                    note.textContent='导出完成 · 25 个分片';
                    main.textContent='重新导出'; active=false;
                    ctx.announce('导出完成'); return;
                }
                note.textContent = active ? (sizing?'正在计算大小…':'正在合并分片') : '已暂停';
                main.textContent = active ? '暂停' : '继续';
                if (active) cancel=later(()=>{n++;draw();},120);
            }
            function toggle() {cancel?.(); if(n>=32)n=0; active=!active; draw();}
            toggle();
        },
    },
    {
        id:'load-more', title:'滚动续页', gap:'示例用滚动距离触发预读，固定 32 条本地日志；不接后端游标。', hint:'向下滚动预读日志，或手动加载。可以试一次失败再重试。',
        mount(host,ctx) {
            const {root,later} = start(host,ctx);
            const list = scrollBox('导入日志');
            const foot = btn('加载更多',load);
            foot.classList.add('dt-more');
            const fault = btn('模拟下页失败',()=>{if(!busy&&!end){fail=!fail; fault.setAttribute('aria-pressed',String(fail));}});
            let count=0,busy=false,end=false,fail=false,error=false;
            const total=32;
            const badge=label('已加载');
            function append() {
                for(let i=0;i<8;i++) {
                    const num=++count;
                    const entry=between(el('span','dt-mono','part_'+String(num).padStart(2,'0')+'.csv'),label(number(103*num)+' 行'));
                    entry.classList.add('dt-log-row');list.append(entry);
                }
                badge.textContent=count+' / '+total;
                end=count>=total;
            }
            function load() {
                if(busy||end)return;
                busy=true;error=false;
                foot.textContent='加载中…';foot.setAttribute('aria-disabled','true');
                list.setAttribute('aria-busy','true');
                foot.classList.add('dt-pending');
                fault.setAttribute('aria-disabled','true');
                later(()=>{
                    if(fail){fail=false;error=true; fault.setAttribute('aria-pressed','false');}
                    else append();
                    busy=false;fault.setAttribute('aria-disabled',String(end));
                    foot.classList.remove('dt-pending');
                    foot.setAttribute('aria-disabled',String(end));
                    list.setAttribute('aria-busy','false');
                    foot.textContent=error?'加载失败，重试':end?'全部加载完毕':'加载更多';
                    ctx.announce(error?'本次加载失败，请手动重试':'已加载 '+count+' 条日志');
                },650);
            }
            list.addEventListener('scroll',()=>{if(!error&&list.scrollHeight-list.clientHeight-list.scrollTop<62)load();});
            append();root.append(between(el('strong','','分片导入'),badge),list,row(foot,fault));
        },
    },
    {
        id:'streaming-text', title:'逐字输出', hint:'按时间推进，不受刷新率影响。按一下可以直接查看全文。',
        mount(host,ctx) {
            const {root,later} = start(host,ctx);
            const source='📊 近七天共有 2,486 次查询。最慢的 3 条查询都发生在周一早上。先缩小日期范围，再比较两次扫描的行数，通常就能判断是否需要新索引。';
            const text=el('div','dt-text');
            const display=el('span','dt-visible');
            const all=el('span','dt-reserve',source);
            all.setAttribute('aria-hidden','true');
            text.append(all,display);
            const tokens=Array.from(source);
            let started=0,done=false,cancel: (()=>void) | undefined;
            const toggle=btn('直接看全文',()=>{if(!done)finish();else play();},'primary dt-steady');
            function finish(){
                cancel?.();display.textContent=source;display.classList.remove('dt-writing');
                done=true; toggle.textContent='重新播放'; ctx.announce('回复已完成');
            }
            function tick(){
                const n=Math.ceil((performance.now()-started)/53);
                if(n>=tokens.length||ctx.reduced())return finish();
                display.textContent=tokens.slice(0,n).join('');
                cancel=later(tick,40);
            }
            function play(){
                done=false;started=performance.now();display.classList.add('dt-writing');
                toggle.textContent='直接看全文';tick();
            }
            root.append(label('DataLens · 查询助手'),text,row(toggle));play();
        },
    },
    {
        id:'task-steps', title:'任务步骤', hint:'导入按顺序推进；第二步遇到格式冲突时，由你决定如何继续。',
        mount(host,ctx) {
            const {root,later}=start(host,ctx);
            const steps=['读取示例文件','识别日期格式','合并记录','生成索引'];
            const meta=['2 份文件','ISO 8601','640 行','1 个索引'];
            const list=el('ol','dt-steps');
            const nodes=steps.map((s,i)=>{const item=el('li');item.append(el('b','',String(i+1)),el('span','',s),label('等待'));return item;});
            list.append(...nodes);
            const action=btn('开始导入',()=>{if(busy)return;if(step>=4)step=0;else if(step===1)fixed=true;run();},'primary dt-steady');
            root.append(list,row(action));
            let step=0,fixed=false,busy=false;
            function draw(failed=false){
                nodes.forEach((n,i)=>{
                    const status=i<step?'done':i===step?(failed?'failed':'active'):'waiting';
                    n.dataset.state=status;
                    n.firstElementChild!.textContent=i<step?'✓':i===step&&failed?'!':String(i+1);
                    n.lastElementChild!.textContent=i<step?meta[i]:i===step?(failed?'格式冲突':'进行中'):'等待';
                });
            }
            function run(){
                if(step===0)fixed=false;
                busy=true;action.setAttribute('aria-disabled','true');action.textContent='执行中';draw();
                ctx.announce('正在'+steps[step]);
                later(()=>{
                    if(step===1&&!fixed){draw(true);busy=false;action.textContent='按 ISO 日期重试';ctx.announce('日期格式冲突');}
                    else if(++step===4){draw();busy=false;action.textContent='再次导入';ctx.announce('导入完成');}
                    else return run();
                    action.removeAttribute('aria-disabled');
                },640);
            }
        },
    },
    {
        id:'live-activity', title:'实时活动', gap:'活动胶囊只浮现在试验区内，不占用宿主窗口的全局通知层。', hint:'把索引任务压缩成一个状态胶囊。完成后可按 Esc 提前收起。',
        mount(host,ctx){
            const {root,later}=start(host,ctx);
            const capsule=el('div','dt-capsule');
            const icon=el('span','dt-icon','↻');
            const title=el('strong');
            const close=btn('×',hide);
            close.setAttribute('aria-label','关闭已完成的活动');
            const action=btn('索引工作区',run,'primary dt-steady');
            const slot=el('div','dt-slot');
            capsule.setAttribute('role','status');
            capsule.append(icon,title,close);slot.append(capsule);root.append(slot,row(action));
            let busy=false, cancel:(()=>void)|undefined;
            function hide(){
                if(busy)return;
                cancel?.();
                if(document.activeElement===close)action.focus({preventScroll:true});
                capsule.hidden=true;
            }
            function run(){
                if(busy)return;
                hide();busy=true;capsule.hidden=false;close.hidden=true;
                action.setAttribute('aria-disabled','true');
                icon.textContent='↻';icon.classList.add('dt-rotate');
                title.textContent='扫描目录…';
                later(()=>{title.textContent='建立全文索引…';},1100);
                later(()=>{
                    title.textContent='已索引 846 行';busy=false;close.hidden=false;
                    icon.textContent='✓';icon.classList.remove('dt-rotate');
                    action.removeAttribute('aria-disabled');cancel=later(()=>{if(document.activeElement!==close)hide();},4000);
                },2400);
            }
            hide();
            root.addEventListener('keydown',e=>{if(e.key==='Escape'&&!busy&&!capsule.hidden){e.preventDefault();e.stopPropagation();hide();}});
        },
    },
    {
        id:'collapsible-banner', title:'可折叠通知', hint:'折叠后只显示标题，关闭后完全移除。可恢复演示通知。',
        mount(host,ctx){
            const {root}=start(host,ctx);
            const bar=el('section','dt-banner');
            const desc=el('div','dt-fold');
            const inner=el('div');
            const text=el('p','','本次导入有 3 行缺少日期，未计入汇总。');
            const inspect=btn('查看行号',()=>{text.textContent='第 24、86、92 行缺少日期，可补齐后重新导入。';ctx.announce(text.textContent!);});
            const toggle=btn('3 行未导入',()=>setOpen(desc.inert));
            const dismiss=btn('×',()=>{bar.hidden=true;restore.hidden=false;restore.focus({preventScroll:true});ctx.announce('通知已关闭');});
            const restore=btn('恢复通知',()=>{bar.hidden=false;restore.hidden=true;setOpen(true);toggle.focus({preventScroll:true});});
            restore.hidden=true;dismiss.setAttribute('aria-label','关闭导入通知');
            function setOpen(open:boolean){toggle.setAttribute('aria-expanded',String(open));desc.inert=!open;}
            setOpen(true);inner.append(text,inspect);desc.append(inner);
            bar.setAttribute('aria-label','导入提示');bar.append(between(toggle,dismiss),desc);root.append(bar,restore);
        },
    },
    {
        id:'presence-avatars', title:'协作成员', gap:'头像使用本地姓名缩写；不请求真实头像或在线状态。', hint:'模拟成员加入和离开。超过四位时，可展开剩余名单。',
        mount(host,ctx){
            const {root,say,move}=start(host,ctx);
            const team=['陈舟','晓禾','小满','小汐','云青','叶雨','清河','安晓'];
            let here=[0,1,2];
            const rail=el('div','dt-rail');
            const count=label('协作中');
            const roster=el('div','dt-roster');
            const overflow=btn('+1',()=>{roster.hidden=!roster.hidden;overflow.setAttribute('aria-expanded',String(!roster.hidden));});
            const tiles=team.map((t,i)=>{
                const n=el('span','dt-avatar',t.slice(-1));
                n.style.setProperty('--dt-tone',String((215+i*62)%360));n.setAttribute('aria-label',t);n.title=t;return n;
            });
            const add=btn('加入一人',()=>{if(here.length<team.length){here.push(team.findIndex((_,i)=>!here.includes(i)));draw();}},'primary');
            const leave=btn('最早成员离开',()=>{here.shift();draw();});
            function draw(){
                const names=here.map(i=>team[i]);
                const visible=here.slice(0,4).map(i=>tiles[i]);
                move([...tiles,overflow],()=>{
                    overflow.textContent='+'+(here.length-4);
                    overflow.hidden=here.length<=4;
                    overflow.setAttribute('aria-label','查看另外 '+Math.max(here.length-4,0)+' 位成员');
                    rail.replaceChildren(...visible,overflow);roster.hidden=true;
                    overflow.setAttribute('aria-expanded','false');
                });
                count.textContent=here.length+' 人在线';
                roster.textContent=names.join('、');
                rail.setAttribute('aria-label',names.length?names.join('、'):'暂无成员');
                add.setAttribute('aria-disabled',String(here.length===team.length));leave.setAttribute('aria-disabled',String(!here.length));
                say(count.textContent+'：'+names.join('、'));
            }
            rail.setAttribute('role','group');root.append(between(rail,count),roster,row(add,leave));draw();
        },
    },
    {
        id:'typing-indicator', title:'输入状态', gap:'按钮替代远端键入事件，不接收或记录真实聊天。', hint:'每次按键推动一个点；两人可同时输入，停顿后各自淡出。',
        mount(host,ctx){
            const {root,later,say}=start(host,ctx);
            const latest=el('div','dt-msg','请把本月数据也加进来。');
            const names=el('span','dt-label'),bubble=el('div','dt-bubble');
            const dots=[el('i'),el('i'),el('i')];
            const holder=row(bubble,names);holder.classList.add('dt-typing');bubble.append(...dots);
            const active=new Map<string,()=>void>();
            const send=btn('发送回复',()=>{
                if(!active.size)return;
                const text=Array.from(active.keys()).join('、');
                active.forEach(fn=>fn());active.clear();display();
                latest.textContent=text+'：已更新到本月。';ctx.announce(latest.textContent);
                if(!ctx.reduced())latest.animate([{opacity:0,transform:'translateY(8px)'},{opacity:1,transform:'none'}],{duration:260});
            });
            let i=0;
            function display(){
                const text=Array.from(active.keys()).join('、');
                bubble.hidden=!active.size;send.setAttribute('aria-disabled',String(!active.size));
                names.textContent=text?text+' 正在输入…':'';
                say(names.textContent||'');
            }
            function type(name:string) {
                active.get(name)?.();
                active.set(name,later(()=>{active.delete(name);display();},3300));display();
                const dot=dots[i++%3];
                dots.forEach(d=>d.classList.toggle('dt-struck',d===dot));
                if(!ctx.reduced())dot.animate([{transform:'translateY(0)'},{transform:'translateY(-5px)'},{transform:'translateY(0)'}],{duration:300});
            }
            root.append(latest,holder,row(btn('陈舟输入',()=>type('陈舟')),btn('晓禾输入',()=>type('晓禾')),send));display();
        },
    },
    {
        id:'new-items-pill', title:'新消息浮标', hint:'读旧消息时模拟新消息到达；点浮标回到底部，焦点也会回到列表。',
        mount(host,ctx){
            const {root,say}=start(host,ctx);
            const wrap=el('div','dt-feed');
            const list=scrollBox('工作区动态');
            const actions=['开始导入','校验字段','完成类型推断','生成预览','完成合并','保存快照'];
            const pill=btn('查看新消息',()=>{
                list.focus({preventScroll:true});
                list.scrollTo({top:list.scrollHeight,behavior:ctx.reduced()?'instant':'smooth'});
            },'primary');
            let n=0,unread=0;
            const atEnd=()=>list.scrollHeight-list.clientHeight-list.scrollTop<=3;
            function append(){
                list.append(between(label(String(++n).padStart(2,'0')),el('span','',actions[(n-1)%actions.length])));
            }
            function draw(){
                pill.hidden=unread===0;
                pill.textContent='↓ '+(unread>99?'99+':unread)+' 条新动态';
            }
            const add=btn('模拟新动态',()=>{
                const follow=atEnd();append();
                if(follow)list.scrollTop=list.scrollHeight;
                else unread++;
                say(follow?'已到最新动态':unread+' 条新动态');draw();
            });
            for(let i=0;i<12;i++)append();
            list.addEventListener('scroll',()=>{if(atEnd()&&unread){unread=0;draw();}});
            const slot=el('div','dt-pill-slot');slot.append(pill);wrap.append(list,slot);root.append(wrap,row(add));draw();
        },
    },
    {
        id:'sortable-table', title:'行排序', hint:'选中一行后点列名，观察它随排序移动。第三次点击复原。',
        mount(host,ctx){
            const {root,move}=start(host,ctx);
            const source:[string,number,number][]=[['事件表',384,32],['订单表',1030,86],['用户表',630,41],['产品表',384,29],['索引表',245,37]];
            const table=el('table','dt-table');
            table.setAttribute('aria-label','查询速度');
            const head=table.createTHead().insertRow(),body=table.createTBody();
            head.append(el('th','','标记'));
            let key=-1,dir=0,mark=-1;
            const headings=['表名','行数','耗时'];
            const heads=headings.map((t,i)=>{
                const th=el('th');th.scope='col';th.append(btn(t,()=>sort(i)));head.append(th);return th;
            });
            const rows=source.map(([name,n,ms],i)=>{
                const tr=body.insertRow();
                const star=btn('☆',()=>{
                    mark=mark===i?-1:i;
                    rows.forEach((r,index)=>{
                        const b=r.querySelector('button')!;
                        b.setAttribute('aria-pressed',String(mark===index));b.textContent=mark===index?'★':'☆';
                        r.classList.toggle('dt-mark',mark===index);
                    });
                });
                star.setAttribute('aria-label','标记'+name);star.setAttribute('aria-pressed','false');
                tr.insertCell().append(star);
                [name,number(n),ms+' ms'].forEach(text=>{tr.insertCell().textContent=text;});
                return tr;
            });
            function sort(k:number){
                dir=key!==k?1:dir===1?-1:dir===-1?0:1;key=k;
                const order=source.map((_,i)=>i);
                if(dir)order.sort((a,b)=>{
                    const av=source[a][k],bv=source[b][k];
                    return dir*(typeof av==='number'?av-Number(bv):av.localeCompare(String(bv),'zh-CN'));
                });
                move(rows,()=>{order.forEach(i=>body.append(rows[i]));});
                heads.forEach((h,i)=>{
                    if(k===i&&dir)h.setAttribute('aria-sort',dir>0?'ascending':'descending');
                    else h.removeAttribute('aria-sort');
                    h.firstElementChild!.textContent=headings[i]+(k!==i||!dir?' ↕':dir>0?' ↑':' ↓');
                });
                ctx.announce(dir?headings[k]+(dir>0?'升序':'降序'):'原始顺序');
            }
            heads.forEach((th,i)=>{th.firstElementChild!.textContent=headings[i]+' ↕';});
            const scroller=horizontalRegion('查询速度表格',table,ctx);
            root.append(scroller);
        },
    },
    {
        id:'filter-grid', title:'筛选重排', hint:'切换文件类型，保留原有条目和网格高度。方向键也能切换。',
        mount(host,ctx){
            const {root,move}=start(host,ctx);
            const grid=el('div','dt-grid');
            const kinds=['全部','表格','文档','图像'];
            const files=['日报.csv','结构图.svg','索引.md','预算.xlsx','指标.csv','封面.png','记录.txt','季度.csv','签收.pdf'];
            const types=[1,3,2,1,1,3,2,1,2];
            const items=files.map((f,i)=>{
                const d=el('div','dt-card');
                d.dataset.t=String(types[i]);
                d.append(label(f.split('.')[1].toUpperCase()),el('strong','',f.split('.')[0]));return d;
            });
            grid.append(...items);
            const filters=row();filters.setAttribute('role','radiogroup');filters.setAttribute('aria-label','文件类型');
            let current=-1;
            const keys=kinds.map((name,i)=>{
                const b=btn(name+' '+types.filter(t=>!i||t===i).length,()=>apply(i));
                b.setAttribute('role','radio');
                b.addEventListener('keydown',e=>{
                    let next=i;
                    if(['ArrowLeft','ArrowUp'].includes(e.key))next=(i+3)%4;
                    else if(['ArrowRight','ArrowDown'].includes(e.key))next=(i+1)%4;
                    else if(e.key==='Home')next=0;else if(e.key==='End')next=3;else return;
                    e.preventDefault();apply(next);keys[next].focus();
                });
                return b;
            });
            function apply(i:number){
                if(current===i)return;
                const update=()=>items.forEach((item,j)=>{item.hidden=i!==0&&types[j]!==i;});
                keys.forEach((key,j)=>{key.tabIndex=i===j?0:-1;key.setAttribute('aria-checked',String(i===j));});
                if(current<0)update();else{move(items,update);ctx.announce(keys[i].textContent+' 个文件');}
                current=i;
            }
            filters.append(...keys);root.append(filters,grid);apply(0);
        },
    },
    {
        id:'value-flash', title:'数值闪记', hint:'连续改变查询速度，方向和差值跟随最后一次调整。',
        mount(host,ctx){
            const {root,later,say}=start(host,ctx);
            const val=el('span','dt-num'),delta=el('strong','dt-delta');
            const stat=el('div','dt-stat');stat.append(val,delta);
            let n=1284,clear:(()=>void)|undefined;
            val.textContent=number(n);
            function adjust(change:number){
                const old=n;
                n=Math.max(0,n+change);if(old===n)return;
                val.textContent=number(n);delta.textContent=(change>0?'↑ +':'↓ −')+Math.abs(n-old);
                stat.dataset.trend=change>0?'up':'down';
                clear?.();
                clear=later(()=>{delta.textContent='';delete stat.dataset.trend;},1100);
                say('每秒查询 '+number(n)+' 次');
            }
            root.append(label('每秒查询 · QPS'),stat,row(...[-120,-17,25,140].map(i=>btn((i>0?'+':'')+i,()=>adjust(i)))));
        },
    },
    {
        id:'poll-results', title:'投票结果', hint:'投一票后揭晓比例，得票最高的选项最后出现。每轮只能投一次。',
        mount(host,ctx){
            const {root}=start(host,ctx);
            const question='接下来最想增加哪项导出格式？';
            const options=['Parquet','JSON Lines','Arrow','YAML'];
            const votes=[31,52,15,23];
            const note=label('121 票');
            const stack=el('div','dt-poll');
            stack.setAttribute('role','group');stack.setAttribute('aria-label',question);
            let voted=false;
            const rows=options.map((s,i)=>{
                const b=btn(s,()=>choose(i));
                b.replaceChildren(el('i'),el('span','',s),el('strong'));
                return b;
            });
            function choose(i:number){
                if(voted)return;
                voted=true;
                const ballot=votes.map((v,j)=>v+Number(i===j)),all=ballot.reduce((a,b)=>a+b,0);
                const best=ballot.indexOf(Math.max(...ballot));
                rows.forEach((b,j)=>{
                    b.setAttribute('aria-disabled','true');
                    b.setAttribute('aria-pressed',String(i===j));
                    b.children[1].textContent=(i===j?'✓ ':'')+options[j];
                    const pct=(ballot[j]/all*100).toFixed(1)+'%';
                    b.lastElementChild!.textContent=pct;
                    b.style.setProperty('--dt-wait',(ctx.reduced()?0:j===best?360:50*j)+'ms');
                    b.style.setProperty('--dt-fraction',pct);
                    b.classList.toggle('dt-best',j===best);
                    b.setAttribute('aria-label',options[j]+'，'+ballot[j]+' 票，'+pct);
                });
                note.textContent=all+' 票 · '+options[best]+' 领先';ctx.announce(note.textContent);
            }
            const reset=btn('重新投票',()=>{
                voted=false;note.textContent='121 票';
                rows.forEach((b,i)=>{
                    b.classList.remove('dt-best');b.removeAttribute('aria-disabled');b.removeAttribute('aria-pressed');
                    b.removeAttribute('aria-label');b.children[1].textContent=options[i];
                    b.lastElementChild!.textContent='';b.style.removeProperty('--dt-fraction');b.style.removeProperty('--dt-wait');
                });
                rows[0].focus({preventScroll:true});
            });
            stack.append(...rows);root.append(el('strong','',question),stack,between(note,reset));
        },
    },
    {
        id:'segment-meter', title:'分段仪表', hint:'切换已使用时长。70% 和 90% 两个阈值分别触发提醒。',
        mount(host,ctx) {
            const {root,say}=start(host,ctx);
            const {track,put}=cells(50,'工作流运行时长');
            const stat=el('strong','dt-mono');
            const ticks=el('div','dt-ticks');
            ticks.append(label('70%'),label('90%'));
            const message=label('');
            const opts=[180,520,760,940].map(n=>btn(n+' 分',()=>show(n)));
            function show(n:number){
                const pct=n/10;
                put(pct);
                stat.textContent=number(n)+' / 1,000 分';
                Array.from(track.children).forEach((cell,i)=>{(cell as HTMLElement).dataset.band=i<35?'normal':i<45?'warn':'bad';});
                opts.forEach(b=>b.setAttribute('aria-pressed',String(b.textContent===n+' 分')));
                message.dataset.band=pct>=90?'bad':pct>=70?'warn':'normal';
                message.textContent=pct+'% · '+(pct>=90?'即将耗尽':pct>=70?'注意余量':'充足')+'，剩余 '+(1000-n)+' 分钟';
                say(message.textContent);
            }
            root.append(between(el('strong','','工作流时长'),stat),track,ticks,message,row(...opts));show(520);
        },
    },
    {
        id:'spark-bars', title:'小时微柱图', hint:'悬停、触摸或用左右键查看单小时请求量，按 Esc 返回总览。',
        mount(host,ctx) {
            const {root}=start(host,ctx);
            const values=[46,35,28,15,18,30,65,97,146,188,223,185,133,156,182,196,158,134,98,68,99,85,62,58];
            const bars=el('div','dt-bars');
            const readout=el('strong','dt-num'),key=label(''),tip=label('');
            const total=values.reduce((a,b)=>a+b,0),max=Math.max(...values);
            const hour=(i:number)=>String(i).padStart(2,'0')+':00';
            bars.tabIndex=0;bars.setAttribute('role','slider');bars.setAttribute('aria-label','小时查询量');
            bars.setAttribute('aria-valuemin','0');bars.setAttribute('aria-valuemax','23');
            let active=-1;
            function show(i:number) {
                active=i;
                bars.setAttribute('aria-valuenow',String(Math.max(0,i)));
                key.textContent=i<0?'今日查询':hour(i)+' 至 '+hour(i+1);
                readout.textContent=number(i<0?total:values[i]);
                tip.textContent=i<0?'峰值 '+hour(values.indexOf(max))+' · '+max+' 次':values[i]===max?'当日峰值':'按 Esc 返回总览';
                bars.setAttribute('aria-valuetext',key.textContent+'，'+readout.textContent+' 次');
                Array.from(bars.children).forEach((p,j)=>p.classList.toggle('dt-lit',i===j||(i<0&&values[j]===max)));
            }
            values.forEach(v=>{const bar=el('i');bar.style.height=(v/max*100)+'%';bars.append(bar);});
            function point(e:PointerEvent){
                const rect=bars.getBoundingClientRect();
                show(Math.max(0,Math.min(23,Math.floor((e.clientX-rect.left)/rect.width*24))));
            }
            bars.addEventListener('pointermove',point);
            bars.addEventListener('pointerdown',point);
            bars.addEventListener('pointerleave',e=>{if(e.pointerType==='mouse'&&!bars.matches(':focus-visible'))show(-1);});
            bars.addEventListener('blur',()=>show(-1));
            bars.addEventListener('keydown',e=>{
                const next=({ArrowRight:Math.min(active+1,23),ArrowUp:Math.min(active+1,23),ArrowLeft:Math.max(active-1,0),ArrowDown:Math.max(active-1,0),Home:0,End:23,Escape:-1} as Record<string,number>)[e.key];
                if(next!==undefined){e.preventDefault();e.stopPropagation();show(next);}
            });
            root.append(between(key,tip),readout,bars,between(label('00:00'),label('均值 '+Math.round(total/24)),label('23:00')));show(-1);
        },
    },
    {
        id:'quota-ring', title:'容量环', hint:'选择本地缓存占用量，环形读数和剩余空间一起更新。',
        mount(host,ctx) {
            const {root,say}=start(host,ctx);
            const meter=el('div','dt-gauge');
            const ring=el('div','dt-ring');
            ring.setAttribute('role','meter');ring.setAttribute('aria-label','缓存占用');
            ring.setAttribute('aria-valuemin','0');ring.setAttribute('aria-valuemax','100');
            const ns='http://www.w3.org/2000/svg';
            const svg=document.createElementNS(ns,'svg');svg.setAttribute('viewBox','0 0 100 100');svg.setAttribute('aria-hidden','true');
            const arc=document.createElementNS(ns,'circle');
            arc.setAttribute('cx','50');arc.setAttribute('cy','50');arc.setAttribute('r','44');arc.setAttribute('pathLength','100');
            svg.append(arc.cloneNode(),arc);
            const val=el('strong','dt-num');
            const desc=label(''),tag=el('strong');
            ring.append(svg,val);const info=el('div','lab-stack');info.append(el('span','','缓存空间'),desc,tag);
            meter.append(ring,info);
            const opts=[12,46,78,96].map(n=>btn(n+' GB',()=>show(n)));
            function show(n:number){
                ring.setAttribute('aria-valuenow',String(n));
                ring.setAttribute('aria-valuetext','已用 '+n+' GB，共 100 GB');
                arc.style.strokeDashoffset=String(100-n);
                meter.dataset.band=n>=90?'bad':n>=70?'warn':'normal';
                val.textContent=n+'%';desc.textContent=n+' / 100 GB';
                tag.textContent=(n>=90?'紧张':n>=70?'注意余量':'充足')+' · 剩 '+(100-n)+' GB';
                opts.forEach(b=>b.setAttribute('aria-pressed',String(b.textContent===n+' GB')));
                say('缓存空间'+tag.textContent);
            }
            root.append(meter,row(...opts));show(46);
        },
    },
    {
        id:'heat-cells', title:'活动热图', hint:'逐日查看最近十七周的运行记录。方向键换天或换周，Home / End 跳至两端。',
        mount(host,ctx){
            const {root}=start(host,ctx);
            const count=17*7;
            const counts=Array.from({length:count},(_,i)=>Math.max(0,Math.floor((Math.cos(i*7+i*i)+1)*5)-(i%7>=5?6:1)));
            const summary=label(number(counts.reduce((s,n)=>s+n,0))+' 次');
            const grid=el('div','dt-heat');
            grid.setAttribute('role','group');grid.setAttribute('aria-label','十七周运行记录');
            const info=el('strong','dt-mono');
            const dots=el('div','dt-scale');dots.append(label('少'));
            for(let i=0;i<5;i++){const dot=el('i');dot.dataset.heat=String(i);dots.append(dot);}
            dots.append(label('多'));
            const monday=new Date();
            monday.setHours(12,0,0,0);monday.setDate(monday.getDate()-((monday.getDay()+6)%7)-17*7);
            const stamp=(i:number)=>{
                const d=new Date(monday);d.setDate(d.getDate()+i);
                return (d.getMonth()+1)+'月'+d.getDate()+'日 · '+counts[i]+' 次';
            };
            let cursor=count-1;
            function inspect(i:number){
                info.textContent=stamp(i);
                cells.forEach((b,j)=>b.classList.toggle('dt-selected',j===i));
            }
            function select(i:number){
                cells[cursor].tabIndex=-1;cursor=i;cells[i].tabIndex=0;inspect(i);
            }
            const cells=counts.map((n,i)=>{
                const b=btn(stamp(i),()=>select(i));
                b.setAttribute('aria-label',stamp(i));b.textContent='';b.tabIndex=cursor===i?0:-1;
                b.dataset.heat=String(Math.min(4,Math.ceil(n/2)));
                b.addEventListener('pointerenter',()=>inspect(i));
                b.addEventListener('focus',()=>select(i));
                b.addEventListener('keydown',e=>{
                    const to=({ArrowRight:i+7,ArrowLeft:i-7,ArrowUp:i-1,ArrowDown:i+1,Home:0,End:count-1} as Record<string,number>)[e.key];
                    if(to!==undefined){e.preventDefault();cells[Math.max(0,Math.min(count-1,to))].focus();}
                });
                return b;
            });
            grid.addEventListener('pointerleave',()=>inspect(cursor));
            grid.append(...cells);
            const scroller=horizontalRegion('十七周运行记录横向滚动',grid,ctx,'dt-heat-scroll');
            root.append(between(el('strong','','最近 17 个完整周'),summary),scroller,between(info,dots));select(cursor);
        },
    },
];
