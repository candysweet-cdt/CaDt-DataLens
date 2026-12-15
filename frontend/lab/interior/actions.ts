
import {btn, el, described, type Demo, type LabContext} from './kit.ts';
import {createCheckbox, createInput, createSwitch} from '../../src/core/ui/public.ts';
import {iconSvg} from '../../src/core/icons.ts';

// DataLens-native interaction studies: no app bridge, model, remote data or persistence.
const field = (name:string, placeholder = '', type = 'text') =>
    createInput({type, placeholder, autocomplete: type === 'password' ? 'new-password' : 'off',
        tabFillPlaceholder:false, className:'lab-field ac-field', attrs:{'aria-label':name}}).control as HTMLInputElement;
function group(host:HTMLElement, label:string, ...items: (Node | string)[]) {
    const frame = el('section','ac-frame');
    frame.append(el('div','ac-heading',label), ...items);
    host.append(frame);
    return frame;
}
function row(...items:(Node|string)[]) {
    const line = el('div','ac-row'); line.append(...items); return line;
}
const cap = (s:string) => el('div','ac-caption',s);
const glyph = (name:string) => {
    const n = el('span','ac-glyph'); n.setAttribute('aria-hidden','true'); n.innerHTML = iconSvg(name,17); return n;
};
function iconButton(name:string, icon:string, click?:()=>void) {
    const b = btn(name,click,'ac-icon-btn'); described(b,name);
    b.replaceChildren(glyph(icon));
    return b;
}
function clock(ctx:LabContext) {
    let id = 0;
    const stop = () => window.clearTimeout(id);
    ctx.signal.addEventListener('abort',stop,{once:true});
    return (callback:()=>void,ms:number) => {
        stop();
        if (!ctx.signal.aborted) id = window.setTimeout(callback,ms);
    };
}
function transition(ctx:LabContext, node:HTMLElement, steps:Keyframe[], ms=210) {
    if (!ctx.reduced()) node.animate(steps,{duration:ms, easing:'cubic-bezier(.2,.7,.25,1)'});
}
function feedback(host:HTMLElement, ctx:LabContext, copy:boolean) {
    const again = clock(ctx), reset = clock(ctx);
    const value = 'report-2026.csv';
    const name = copy ? '复制文件名' : '测试连接';
    const check = createCheckbox({label:copy ? '模拟写入失败' : '模拟下一次失败'});
    check.element.classList.add('ac-toggle');
    const log = cap(copy ? '点击才会复制示例文件名。' : '只在本地模拟，不发送网络请求。');
    log.classList.add('ac-feedback');
    const action = described(btn(name,undefined,'ac-action' + (copy ? '' : ' primary')),name);
    const message = el('span','ac-action-face');
    action.replaceChildren(message);
    let pending = false;
    function state(label:string, status:string) {
        action.dataset.acState = status;
        action.setAttribute('aria-disabled',String(pending));
        action.setAttribute('aria-busy',String(pending));
        const symbol = status==='idle' ? (copy?'copy':'refresh') : status==='ok' ? 'check' : status==='error' ? 'close' : 'refresh';
        message.replaceChildren(glyph(symbol),el('span','',label));
        if(status!=='idle') transition(ctx,message,[{opacity:.45,transform:'translateY(3px)'},{opacity:1,transform:'none'}]);
    }
    const idle = () => state(name,'idle');
    const done = (ok:boolean) => {
        if (ctx.signal.aborted) return;
        pending = false;
        state(ok ? (copy ? '已复制':'连接成功') : (copy ? '复制失败':'重试'), ok?'ok':'error');
        log.dataset.tone = ok?'ok':'error';
        log.textContent = ok ? (copy?'文件名已写入剪贴板。':'示例连接成功，未发送网络请求。') :
            (copy?'剪贴板写入失败，可手动选中文件名。':'模拟服务暂不可用，可以重试。');
        ctx.announce(log.textContent);
        if(ok || copy) reset(idle,2000);
    };
    action.onclick = () => {
        if(pending) return;
        pending = true;
        delete log.dataset.tone;
        reset(()=>{},0);
        state(copy ? '复制中' : '测试中','pending');
        const fails = check.control.checked;
        if (!copy) {
            check.control.checked = false;
            log.textContent = '正在检查示例连接…';
            again(()=>done(!fails),1000);
        } else if(fails) done(false);
        else if(ctx.copyExample) void ctx.copyExample(value).then(done,()=>done(false));
        else if(!navigator.clipboard?.writeText) done(false);
        else {
            try { void navigator.clipboard.writeText(value).then(()=>done(true),()=>done(false)); }
            catch { done(false); }
        }
    };
    idle();
    group(host,copy?'导出结果':'数据源 · 示例', row(el('code','ac-file',copy ? value : 'DataLens / 本地库'), action),log,check.element);
}

// End abandoned pointer/keyboard gestures even when the tab loses focus.
function abandon(ctx:LabContext, stop:()=>void) {
    window.addEventListener('blur',stop,{signal:ctx.signal});
    document.addEventListener('visibilitychange',()=>{if(document.hidden)stop();},{signal:ctx.signal});
    ctx.signal.addEventListener('abort',stop,{once:true});
}
function press(ctx:LabContext, b:HTMLButtonElement, start:()=>void, stop:()=>void) {
    let key='', pointer = -1;
    const cancel = () => {
        if(pointer===-1&&!key) return;
        pointer = -1; key = ''; stop();
    };
    b.onpointerdown = e=>{
        if(e.button!==0||!e.isPrimary||key||pointer!==-1)return;
        pointer=e.pointerId;
        b.setPointerCapture(pointer); start();
    };
    b.onpointermove=e=>{
        if(e.pointerId!==pointer)return;
        const r=b.getBoundingClientRect();
        if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)cancel();
    };
    b.onpointerup=b.onpointercancel=b.onlostpointercapture=e=>{if(e.pointerId===pointer)cancel();};
    b.onkeydown=e=>{
        if(e.key==='Escape'){cancel();return;}
        if(e.key!==' '&&e.key!=='Enter')return;
        e.preventDefault();
        if(key||pointer!==-1||e.repeat)return;
        key=e.key; start();
    };
    b.onkeyup=e=>{if(e.key===key){e.preventDefault();cancel();}};
    b.onblur=cancel;
    abandon(ctx,cancel);
}
const reactions = [
    {emoji:'❤️',name:'喜欢',base:25},
    {emoji:'👏',name:'赞同',base:25},
    {emoji:'🔥',name:'精彩',base:24},
    {emoji:'👀',name:'关注',base:24},
];
export const actions:Demo[] = [
    {id:'copy-button',title:'复制反馈',hint:'复制文件名；也可以模拟失败。两秒后复原，宽度保持不变。',mount:(h,c)=>feedback(h,c,true)},
    {id:'loading-button',title:'异步按钮',hint:'模拟连接成功或失败。处理中重复点击只会发起一次操作。',mount:(h,c)=>feedback(h,c,false)},
    {id:'hold-to-confirm',title:'长按确认',hint:'按住 1.8 秒确认，用鼠标、空格或回车均可。移出、失焦或提前松开会取消。',mount(host,ctx){
        const b=btn('按住清空示例',undefined,'ac-confirm');
        const fill=el('span','ac-fill'),label=el('span','','按住清空示例');
        b.replaceChildren(fill,label);
        const status=cap('示例中有 8 行。不会清理真实数据。');
        const restore=btn('恢复示例',()=>{
            done=false;
            label.textContent='按住清空示例'; status.textContent='已恢复 8 行示例。'; b.removeAttribute('aria-disabled');
            fill.style.transform='scaleX(0)'; restore.disabled=true; b.focus();
        },'ac-restore');
        restore.disabled=true;
        let done=false,timer=0;
        press(ctx,b,()=>{
            if(done)return;
            status.textContent='保持按住 1.8 秒，松开即可取消。';
            fill.style.transitionDuration=ctx.reduced()?'0s':'1.8s';
            fill.style.transform='scaleX(1)';
            timer=window.setTimeout(()=>{
                done=true; label.textContent='已清空示例'; b.setAttribute('aria-disabled','true');
                status.textContent='仅清除了本次演示的 8 行。'; ctx.announce(status.textContent); restore.disabled=false;
            },1800);
        },()=>{
            window.clearTimeout(timer);
            if(done)return;
            fill.style.transitionDuration='0s'; fill.style.transform='scaleX(0)';
            status.textContent='已取消，8 行示例未变。';
        });
        group(host,'清空预览',row(b,restore),status);
    }},
    {id:'like-burst',title:'收藏回弹',hint:'快速连续切换，仅最后一次选择生效。模拟保存失败可看到回滚。',mount(host,ctx){
        const star=glyph('star'), count=el('span','ac-like-count');
        const b=btn('收藏',undefined,'ac-like');
        const fail=createCheckbox({label:'模拟提交失败'}); fail.element.classList.add('ac-toggle');
        const status=cap('尚未收藏');
        const settle=clock(ctx);
        let saved=false, liked=false;
        const sync=()=>{
            b.setAttribute('aria-pressed',String(liked)); count.textContent=liked?'49':'48';
        };
        b.replaceChildren(star,el('span','','收藏'),count);
        b.onclick=()=>{
            liked=!liked; sync();
            const intended=liked, reject=fail.control.checked;
            delete status.dataset.tone;
            status.textContent='正在保存…';
            if(liked&&!ctx.reduced()) {
                transition(ctx,star,[{transform:'scale(.8)'},{transform:'scale(1.38)'},{transform:'none'}],350);
                for(let k=0;k<8;k++){
                    const dot=el('i','ac-speck'); star.append(dot);
                    const a=k*Math.PI/4;
                    dot.animate([{opacity:1, transform:'scale(1)'},{opacity:0,transform:'translate('+Math.sin(a)*26+'px,'+Math.cos(a)*26+'px) scale(.25)'}],{duration:410,easing:'ease-out'}).finished.then(()=>dot.remove(),()=>dot.remove());
                }
            }
            settle(()=>{
                if(reject){liked=saved; sync(); status.dataset.tone='error'; status.textContent='保存失败，已恢复上次状态。';}
                else {saved=intended; status.textContent=saved?'已收藏':'未收藏';}
                ctx.announce(status.textContent);
            },500);
        };
        sync(); group(host,'常用查询', row(el('span','','本周活跃度'),b),status,fail.element);
    }},
    {id:'ripple',title:'触点涟漪',hint:'在不同位置按下；按空格或回车时，涟漪从中心扩散。',mount(host,ctx){
        const b=btn('刷新预览',undefined,'ac-ripple'), n=cap('预览版本 01');
        let index=1;
        function add(x:number,y:number){
            if(ctx.reduced())return;
            const size=2*Math.hypot(Math.max(x,b.clientWidth-x),Math.max(y,b.clientHeight-y));
            const ink=el('i','ac-ink');
            ink.style.cssText='width:'+size+'px;height:'+size+'px;left:'+(x-size/2)+'px;top:'+(y-size/2)+'px;';
            if(b.childElementCount>=3)b.firstElementChild?.remove();
            b.append(ink);
            ink.animate([{transform:'scale(0)',opacity:.36},{transform:'scale(1)',opacity:0}],{duration:550,easing:'ease-out'}).finished.then(()=>ink.remove(),()=>ink.remove());
        }
        b.onpointerdown=e=>{if(e.button===0){const r=b.getBoundingClientRect();add(e.clientX-r.left,e.clientY-r.top);}};
        b.onclick=e=>{if(e.detail===0)add(b.clientWidth/2,b.clientHeight/2);n.textContent='预览版本 '+String(++index).padStart(2,'0');};
        group(host,'缓存预览',b,n);
    }},
    {id:'icon-morph',title:'图标变形',hint:'试着在过渡中再次切换播放或展开状态，图形从当前位置反向过渡。',mount(host){
        const frame=group(host,'工具栏');
        for(const [i,name] of ['播放预览','显示目录'].entries()){
            const b=btn(name,undefined,'ac-morph');
            const shape=el('span',i?'ac-bars':'ac-play');
            shape.setAttribute('aria-hidden','true'); shape.append(el('i'),el('i'),el('i'));
            b.prepend(shape); b.setAttribute('aria-label', name);
            const status=cap(i?'已收起':'已暂停');
            let on=false;
            b.setAttribute('aria-pressed','false');
            b.onclick=()=>{on=!on;b.setAttribute('aria-pressed',String(on));status.textContent=i?(on?'已展开':'已收起'):(on?'播放中':'已暂停');};
            frame.append(row(b,status));
        }
    }},
    {id:'press-depth',title:'实体按键',hint:'按住观察键程；松开后才计入操作。用方向按钮调整示例视图的比例。',mount(host,ctx){
        let level=100;
        const value=el('output','ac-level','100%');
        const controls=[-1,1].map(dir=>{
            const b=iconButton(dir>0?'放大':'缩小',dir>0?'plus':'minus');
            b.classList.add('ac-depth');
            let armed=false;
            const apply=()=>{level=Math.min(300,Math.max(10,level+dir*10));value.textContent=level+'%';ctx.announce(value.textContent);};
            const clear=()=>{delete b.dataset.down;armed=false;};
            b.onpointerdown=e=>{if(e.button===0)b.dataset.down='true';};
            b.onpointerleave=b.onpointercancel=clear;
            b.onpointerup=clear;
            b.onclick=apply;
            b.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();b.dataset.down='true';armed=true;}else if(e.key==='Escape')clear();};
            b.onkeyup=e=>{if(armed&&(e.key==='Enter'||e.key===' ')){e.preventDefault();clear();apply();}};
            b.onblur=clear; abandon(ctx,clear);
            return b;
        });
        const adjust=row(controls[0],value,controls[1]);adjust.classList.add('ac-controls');
        group(host,'画布缩放',adjust);
    }},
    {id:'reaction-bar',title:'表情回应',hint:'选择或取消一项回应。票数变化后重新排位，焦点仍跟随你的选择。',mount(host,ctx){
        const toolbar=el('div','ac-reactions');
        let choice=-1;
        const buttons=reactions.map(({emoji,name},i)=>{
            const b=btn(name,()=>{choice=choice===i?-1:i;paint(true);},'ac-react');
            b.replaceChildren(el('span','',emoji),el('span'));return b;
        });
        const score=(i:number)=>reactions[i].base+Number(choice===i);
        function paint(animate:boolean){
            const boxes=buttons.map(b=>b.getBoundingClientRect());
            const focused=buttons.find(b=>b===document.activeElement);
            const order=buttons.map((_,i)=>i).sort((a,b)=>score(b)-score(a)||a-b);
            for(const i of order){
                const b=buttons[i], count=b.lastElementChild as HTMLElement;
                const current=String(score(i));
                if(count.textContent!==current&&animate)transition(ctx,count,[{transform:'translateY(6px)',opacity:0},{transform:'none',opacity:1}]);
                count.textContent=current;
                b.setAttribute('aria-label',reactions[i].name+' · '+current); b.setAttribute('aria-pressed',String(choice===i));
                toolbar.append(b);
            }
            focused?.focus({preventScroll:true});
            if(animate){
                buttons.forEach((b,i)=>{
                    const before=boxes[i];b.getAnimations().forEach(a=>a.cancel());
                    const after=b.getBoundingClientRect();
                    transition(ctx,b,[{transform:'translate('+(before.x-after.x)+'px,'+(before.y-after.y)+'px)'},{transform:'none'}],280);
                });
                ctx.announce(choice<0?'已取消回应':reactions[choice].name+'，'+score(choice)+' 票');
            }
        }
        paint(false); group(host,'本周发布摘要',toolbar);
    }},
    {id:'status-tag',title:'任务状态',hint:'切换状态，徽标、文案和颜色一起更新；连续切换只播报最终结果。',mount(host,ctx){
        const labels=['待运行','同步中','同步完成','同步失败'];
        const badge=el('span','ac-badge');
        const say=clock(ctx);
        const options=labels.map((label,i)=>btn(label,()=>paint(i),'ac-option'));
        const paint=(i:number)=>{
            badge.dataset.kind=['idle','busy','done','error'][i];
            badge.replaceChildren(glyph(['minus','refresh','check','close'][i]),el('span','',labels[i]));
            options.forEach((b,k)=>b.setAttribute('aria-pressed',String(k===i)));
            transition(ctx,badge,[{opacity:.3,transform:'scale(.94)'},{opacity:1,transform:'none'}]);
            say(()=>ctx.announce(labels[i]),350);
        };
        const choices=el('div','ac-options');choices.append(...options);
        paint(0); group(host,'同步作业',row(el('code','ac-file','events.csv'),badge),choices);
    }},

    {id:'floating-label',title:'浮动标签',hint:'聚焦时标签上移，失焦后仍为非空内容留出位置。',mount(host){
        const input=field('连接别名',' ');
        input.maxLength=16;
        const label=el('label','ac-float');
        const counter=cap('0 / 16'); counter.classList.add('ac-count');
        input.oninput=()=>{counter.textContent=input.value.length+' / 16';};
        label.append(input,el('span','','连接别名'));
        group(host,'连接配置',label,row(cap('仅在当前画布中显示。'),counter));
    }},
    {id:'inline-validation',title:'行内校验',hint:'离开输入框或按 Enter 后开始校验。错误消失时，下方元素不会跳动。',mount(host){
        const input=field('视图名称','sales_2026');
        const status=cap('以字母开头，可含数字和下划线。');
        status.classList.add('ac-status'); status.id='ac-inline-status';
        input.setAttribute('aria-describedby',status.id); status.setAttribute('role','status');
        let dirty=false;
        function validate(){
            dirty=true;
            const valid=/^[a-z][a-z0-9_]{0,23}$/i.test(input.value);
            input.setAttribute('aria-invalid',String(!valid));
            status.dataset.tone=valid?'ok':'error';
            status.textContent=valid?'名称可用。':!input.value?'请输入视图名称。':'请以字母开头，限 24 位字母、数字或下划线。';
        }
        input.onblur=validate;
        input.oninput=()=>{if(dirty)validate();};
        input.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing)validate();};
        const sample=btn('填入示例',()=>{input.value='sales_2026';validate();input.focus();});
        group(host,'视图名称',input,status,row(sample));
    }},
    {id:'password-strength',title:'强度分段',hint:'只用虚构示例，不要输入真实密码。本地演示四项格式检查，不是安全评级。',gap:'仅演示分段反馈，不评估真实口令安全性。',mount(host){
        const input=field('虚构测试文本','仅输入示例','password');
        input.maxLength=80; input.spellcheck=false;
        const names=['至少 12 位','大小写字母','包含数字','特殊符号'];
        const meter=el('div','ac-meter');
        meter.setAttribute('role','meter');meter.setAttribute('aria-label','样例满足条件数');
        meter.setAttribute('aria-valuemin','0');meter.setAttribute('aria-valuemax','4');
        const rules=el('ul','ac-rules');
        const items=names.map(n=>el('li','',n));rules.append(...items);
        const bars=names.map(()=>el('i'));meter.append(...bars);
        const summary=cap('未输入');
        const paint=()=>{
            const v=input.value,checks=[v.length>=12,/[A-Z]/.test(v)&&/[a-z]/.test(v),/\d/.test(v),/[^A-Za-z0-9\s]/.test(v)];
            const score=checks.filter(Boolean).length;
            meter.setAttribute('aria-valuenow',String(score));meter.dataset.score=String(score);
            bars.forEach((bar,i)=>bar.dataset.on=String(i<score));
            items.forEach((item,i)=>{
                item.dataset.on=String(checks[i]); item.replaceChildren(glyph(checks[i]?'check':'minus'),el('span','',names[i]));
                item.setAttribute('aria-label',names[i]+(checks[i]?'，已满足':'，未满足'));
            });
            summary.textContent=v?'格式条件 · '+score+' / 4':'未输入';
        };
        input.oninput=paint;paint();
        const sample=btn('填入虚构示例',()=>{input.value='Demo_Only_2026';paint();});
        group(host,'本地格式演示',input,meter,rules,row(summary,sample));
    }},
    {id:'otp-input',title:'分格验证码',hint:'使用虚构代码 204815。支持整串粘贴、左右方向键和退格。输错可直接覆盖。',mount(host){
        const cells=el('div','ac-otp');cells.setAttribute('role','group');cells.setAttribute('aria-label','六位示例数字');
        const status=cap('请输入 204815，或尝试其他数字。');status.setAttribute('role','status');
        const fields=Array.from({length:6},(_,i)=>field('第 '+(i+1)+' 位，共 6 位'));
        function clearError(){
            status.dataset.tone='';status.textContent='请输入 204815，或尝试其他数字。';
            fields.forEach(f=>f.removeAttribute('aria-invalid'));
        }
        function edit(i:number,text:string){
            clearError();
            const digits=text.replace(/\D/g,'').slice(0,6);
            if(!digits){fields[i].value='';return;}
            const start=digits.length===6?0:i;
            Array.from(digits).forEach((d,j)=>{if(start+j<6)fields[start+j].value=d;});
            const value=fields.map(f=>f.value).join('');
            const focus=fields[Math.min(start+digits.length,5)];
            if(value.length<6){focus.focus();focus.select();return;}
            const ok=value==='204815';
            status.dataset.tone=ok?'ok':'error';
            status.textContent=ok?'验证通过（本地演示）':'不匹配，请重试 204815。';
            if(!ok){
                fields.forEach(f=>f.setAttribute('aria-invalid','true'));
                fields[0].focus();fields[0].select();
            } else {focus.focus();focus.select();}
        }
        let recovering=false;
        fields.forEach((f,i)=>{
            f.inputMode='numeric'; f.maxLength=6;
            f.onfocus=f.onclick=()=>f.select();
            const enter=(value:string)=>{
                if(recovering&&i===0){fields.forEach(x=>x.value='');}
                edit(i,value);
                recovering=status.dataset.tone==='error';
            };
            f.oninput=()=>enter(f.value);
            f.onpaste=e=>{e.preventDefault();const text=e.clipboardData?.getData('text')||'';if(/\d/.test(text))enter(text);};
            f.onkeydown=e=>{
                const prev=(e.key==='Backspace'&&!f.value)||e.key==='ArrowLeft';
                if(prev||e.key==='ArrowRight'){
                    e.preventDefault();
                    const target=fields[Math.max(0,Math.min(5,i+(prev?-1:1)))];
                    if(e.key==='Backspace'){target.value='';clearError();recovering=false;}
                    target.focus();target.select();
                }
            };
        });
        cells.append(...fields);group(host,'虚构验证码 · 本地模拟',cells,status);
    }},
    {id:'tag-input',title:'标签输入',hint:'输入后按回车或逗号。空输入时第一次退格选中末项，再按一次删除。',mount(host){
        const source=['报表','本地'];
        const tags=el('div','ac-tags'), input=field('输入标签','添加标签');
        input.maxLength=16;
        const status=cap('');status.setAttribute('role','status');
        let selected=false;
        function paint(message=''){
            tags.replaceChildren();
            source.forEach((name,i)=>{
                const tag=el('span','ac-tag',name);
                if(selected&&i===source.length-1)tag.dataset.active='true';
                tag.append(iconButton('删除标签 '+name,'close',()=>{source.splice(i,1);selected=false;paint();input.focus();}));
                tags.append(tag);
            });
            status.textContent=(message||'回车添加 · 空白处退格删除')+'　'+source.length+' / 6';
        }
        const add=()=>{
            const name=input.value.trim();
            selected=false;
            if(!name){paint('请输入非空标签');return;}
            if(source.includes(name)){paint('此标签已经存在');return;}
            if(source.length>=6){paint('标签已满');return;}
            source.push(name);input.value='';paint();
        };
        input.onkeydown=e=>{
            if(e.isComposing)return;
            if(['Enter',',','，'].includes(e.key)){e.preventDefault();add();}
            else if(e.key==='Backspace'&&!input.value&&source.length){
                e.preventDefault(); if(selected)source.pop();selected=!selected;
                paint(selected?'已选中 '+source.at(-1)+'，再次退格删除':'');
            }else if(selected){selected=false;paint();}
        };
        input.oninput=()=>{if(selected){selected=false;paint();}};
        const line=row(input,btn('添加',()=>{add();input.focus();}));
        line.classList.add('ac-add-line');paint();
        group(host,'为查询添加标签',tags,line,status);
    }},
    {id:'expanding-search',title:'展开搜索',hint:'打开后直接输入。Esc 先清空，再收起并归还焦点；离开空搜索框也会收起。',mount(host){
        const data=['日报汇总.csv','项目清单.xlsx','指标说明.md'];
        const wrap=el('div','ac-search');
        const input=field('搜索示例文档','搜索文件'), clear=iconButton('清空','close',()=>{input.value='';show();input.focus();});
        const toggle=iconButton('切换搜索','search',()=>setOpen(toggle.getAttribute('aria-expanded')!=='true',true));
        const results=el('div','ac-results');results.setAttribute('aria-live','polite');
        const show=()=>{
            const q=input.value.trim().toLocaleLowerCase();
            const names=data.filter(x=>x.toLocaleLowerCase().includes(q));
            results.replaceChildren(...(names.length?names.map(n=>{
                const item=el('div','ac-result');item.append(glyph('file'),el('span','',n));return item;
            }):[el('div','ac-result ac-result-empty','没有匹配的文档')]));
            clear.hidden=!q;
        };
        function setOpen(open:boolean,focus:boolean){
            toggle.setAttribute('aria-expanded',String(open));wrap.dataset.open=String(open);
            input.inert=!open;clear.inert=!open;
            if(!open){input.value='';show();}
            if(focus)(open?input:toggle).focus();
        }
        wrap.append(toggle,input,clear); setOpen(false,false);
        input.oninput=show;
        wrap.onkeydown=e=>{
            if(e.key!=='Escape'||e.isComposing)return;
            e.preventDefault();e.stopPropagation();
            if(input.value){input.value='';show();input.focus();}
            else setOpen(false,true);
        };
        wrap.addEventListener('focusout',e=>{
            if(!input.value&&!wrap.contains(e.relatedTarget as Node|null))setOpen(false,false);
        });
        const frame=group(host,'',results);
        const header=el('div','ac-search-head');
        const heading=frame.firstElementChild!;heading.textContent='最近的文档';
        frame.prepend(header);header.append(heading,wrap);
    }},
    {id:'spring-switch',title:'弹性开关',hint:'轻点、拖动或快速甩动切换。按空格也能切换，拖动中按 Esc 取消。',mount(host,ctx){
        const frame=group(host,'显示选项 · 局部试验');
        for(const [i,name] of ['自动换行','显示行号','高亮当前行'].entries()){
            const {element,control}=createSwitch({checked:i===1,attrs:{'aria-label':name,role:'switch'}});
            element.classList.add('ac-switch');
            const label=el('span','',name);
            let x=0, last=0, velocity=0, time=0, start=false, pointer=-1, moved=false;
            const paint=()=>{
                element.dataset.on=String(control.checked);
                element.style.setProperty('--travel',control.checked?'20px':'0px');
            };
            const cancel=()=>{pointer=-1;delete element.dataset.drag;paint();};
            control.onchange=paint;
            element.onpointerdown=e=>{
                if(!e.isPrimary||e.button!==0||pointer!==-1)return;
                control.focus({preventScroll:true});
                pointer=e.pointerId;x=last=e.clientX;time=e.timeStamp;velocity=0;moved=false;
                start=control.checked;
                element.setPointerCapture(pointer);
            };
            element.onpointermove=e=>{
                if(e.pointerId!==pointer)return;
                const dx=e.clientX-x;
                if(!moved&&Math.abs(dx)<3)return;
                moved=true;element.dataset.drag='true';
                if(e.timeStamp>time)velocity=(e.clientX-last)/(e.timeStamp-time);
                last=e.clientX;time=e.timeStamp;
                element.style.setProperty('--travel',Math.min(20,Math.max(0,(start?20:0)+dx))+'px');
            };
            element.onpointerup=e=>{
                if(e.pointerId!==pointer)return;
                const flick=e.timeStamp-time<80&&Math.abs(velocity)>.35;
                control.checked=!moved?!start:flick?velocity>0:(start?20:0)+e.clientX-x>=10;
                cancel();
                if(control.checked!==start)control.dispatchEvent(new Event('change',{bubbles:true}));
            };
            // A native checkbox click generated by Space has detail zero; keep it.
            element.addEventListener('click',e=>{if(e.detail>0)e.preventDefault();});
            element.onpointercancel=element.onlostpointercapture=()=>cancel();
            control.onkeydown=e=>{if(e.key==='Escape')cancel();};
            control.onblur=cancel; abandon(ctx,cancel);paint();frame.append(row(label,element));
        }
    }},
    {id:'number-stepper',title:'长按步进',hint:'按住逐渐加速。聚焦数值后用方向键或 Home、End；触底与触顶均有反馈。',mount(host,ctx){
        let n=4;
        const status=cap('可选范围 1–12');
        const output=described(el('span','ac-level'),'并发数');
        output.tabIndex=0;output.setAttribute('role','spinbutton');
        output.setAttribute('aria-valuemin','1');output.setAttribute('aria-valuemax','12');
        const sides=[-1,1].map(dir=>{
            const b=iconButton(dir===1?'增加':'减少',dir===1?'plus':'minus');
            let timer=0, steps=0;
            const stop=()=>window.clearTimeout(timer);
            function advance(){
                const ok=update(n+dir);
                if(ok)timer=window.setTimeout(advance,steps++===0?410:Math.max(70,190-steps*17));
            }
            press(ctx,b,()=>{steps=0;advance();},stop);
            b.onclick=e=>{if(!e.detail)update(n+dir);}; // AT / programmatic activation
            return b;
        });
        const update=(next:number)=>{
            const bounded=Math.max(1,Math.min(12,next)), before=n;
            n=bounded;
            output.textContent=String(n);output.setAttribute('aria-valuenow',String(n));
            sides[0].setAttribute('aria-disabled',String(n===1));sides[1].setAttribute('aria-disabled',String(n===12));
            status.textContent=n===12?'已达上限 12':n===1?'已达下限 1':'可选范围 1–12';
            if(next!==n)transition(ctx,output,[{transform:'translateX(0)'},{transform:'translateX('+(next<n?-5:5)+'px)'},{transform:'none'}]);
            else if(before!==n)transition(ctx,output,[{opacity:.25,transform:'translateY('+(before<n?4:-4)+'px)'},{opacity:1,transform:'none'}]);
            return n===next;
        };
        output.onkeydown=e=>{
            const next:Record<string,number>={ArrowUp:n+1,ArrowRight:n+1,ArrowDown:n-1,ArrowLeft:n-1,Home:1,End:12};
            if(Object.hasOwn(next,e.key)){e.preventDefault();update(next[e.key]);}
        };
        update(n);
        const adjust=row(sides[0],output,sides[1]);adjust.classList.add('ac-step-controls');
        group(host,'并发预览任务',adjust,status);
    }},
    {id:'shortcut-keys',title:'快捷键回显',hint:'先聚焦演示区，按 Shift + K，或点击演练。不监听全局键盘。',gap:'仅示范一个快捷组合，限演示区焦点，不注册系统快捷键。',mount(host,ctx){
        const area=btn('演练快捷键',undefined,'ac-shortcut');
        area.setAttribute('aria-label','演练 Shift 加 K');area.setAttribute('aria-keyshortcuts','Shift+K');
        const keys=[el('kbd','','Shift'),el('kbd','','K')];
        const plus=el('span','ac-key-plus','+');plus.setAttribute('aria-hidden','true');
        area.replaceChildren(keys[0],plus,keys[1]);
        const status=cap('等待组合键…');
        let total=0;
        const reset=clock(ctx);
        function held(shift:boolean,k:boolean){
            keys[0].dataset.down=String(shift);keys[1].dataset.down=String(k);
        }
        const activate=()=>{
            status.textContent='已触发 '+(++total)+' 次';ctx.announce(status.textContent);
        };
        area.onclick=()=>{held(true,true);activate();reset(()=>held(false,false),230);};
        area.onkeydown=e=>{
            if(e.isComposing||e.altKey||e.ctrlKey||e.metaKey||e.repeat)return;
            if(e.key==='Shift')keys[0].dataset.down='true';
            if(e.code==='KeyK'||e.key.toLowerCase()==='k'){
                e.preventDefault();held(e.shiftKey,true);if(e.shiftKey)activate();
            }
        };
        area.onkeyup=e=>{
            if(e.key==='Shift')keys[0].dataset.down='false';
            if(e.code==='KeyK'||e.key.toLowerCase()==='k')keys[1].dataset.down='false';
        };
        area.onblur=()=>held(false,false);abandon(ctx,()=>held(false,false));
        group(host,'键盘演练',row(area,status));
    }},
];

