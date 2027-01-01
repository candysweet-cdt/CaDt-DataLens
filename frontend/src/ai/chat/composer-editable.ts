// composer-editable.ts：主输入和展开页共享同一文档；附件表由 composer 持有。
// 浏览器负责组字，DOM 仅在组字结束后归一化。每次提交只广播一次变更。
import {bindComposerControl,type ComposerControl} from '../../core/text/composer-editor.ts';
import {newId} from '../../core/id.ts';
import {composerLength,composerBoundary,spliceComposer,sliceComposer,composerParts,type ComposerPart,type ComposerAtom,type ComposerFrame,type ComposerRange} from './composer-document.ts';
import {numberComposerImages} from './composer-resources.ts';
import {composerSessionPaste,composerSelectionText,projectComposer,recoverComposer,type ComposerSessionSpan} from './composer-serialization.ts';
import type {AISourceLinkDeps} from './ai-source-session-link.ts';
import {ComposerHistoryStack} from './composer-history.ts';
import {composerDisplayPolicy,type ComposerDisplaySettings} from '../../core/ai-settings/composer-display.ts';
import {layoutComposerFrame} from './composer-layout.ts';
import {composerEntityPaste,composerTextEntity,detectComposerEntity} from './composer-entities.ts';
import {PASTE_INLINE_MAX_CHARS} from './ai-paste.ts';
import {objectSourceDrag,type ObjectTarget} from '../../core/ai-settings/composer-objects.ts';
import {bindObjectCompletions} from './composer-object-search.ts';
import {selectComposerObject} from './composer-object-access.ts';
import {ComposerView} from './composer-selection.ts';
import {bindComposerTokenDrag,composerTokenMenu} from './composer-token-actions.ts';

type Ports={
    settings?:ComposerDisplaySettings;
    layout?:(items:ComposerAtom[])=>void;
    sessionLinks?:AISourceLinkDeps;
    root:()=>string; session:()=>string; items:()=>ComposerAtom[];
    sync:(items:ComposerAtom[],removed:Set<string>)=>void;
    tip:(item:ComposerAtom)=>string; open:(item:ComposerAtom)=>void;
    actions?:Omit<Parameters<typeof composerTokenMenu>[2],'open'>;
    navigate?:(target:{url:string}|import('./composer-entities.ts').ComposerFileTarget)=>void;
};
type Surface={complete?:()=>void;view:ComposerView;range:ComposerRange;current:()=>boolean;locked:boolean;dispose:()=>void;plainPaste?:boolean};
const clipType='application/x-cadt-composer-cut';
const collapsed=(at:number)=>({anchor:at,focus:at});

export class ComposerEditable {
    private ports:Ports;
    private main:HTMLElement;
    private views=new Map<HTMLElement,Surface>();
    private history=new ComposerHistoryStack();
    private parts:ComposerPart[]=[];
    private activeIds=new Set<string>();
    private value='';
    private revision=0;
    private composition?:{owner:Surface;before:ComposerFrame;rev:number;session:string};
    private clip?:{ticket:string;text:string;parts:ComposerPart[];expires:number;session:string;rev:number};
    private policy:ReturnType<typeof composerDisplayPolicy>;
    private refreshPending=false;
    constructor(host:HTMLElement,ports:Ports) {
        this.main=host; this.ports=ports;
        this.policy=composerDisplayPolicy(ports.settings);
        this.mount(host,()=>true);
    }
    private deferred: Array<()=>void>=[];
    private surface() {
        const active=this.main.ownerDocument.activeElement;
        return this.views.get(active as HTMLElement) || this.views.get(this.main)!;
    }
    private flushDeferred() {for(const run of this.deferred.splice(0)) run();}
    get composing() {return !!this.composition;}
    get pending() {return this.parts.some(p=>typeof p!=='string' && p.kind.startsWith('pending-'));}
    isInline(item:ComposerAtom) {return this.activeIds.has(item.id);}
    private frame(s:Surface):ComposerFrame {
        s.range=s.view.selection() || s.range;
        return {parts:this.parts,range:s.range};
    }
    private render(s:Surface) {
        if (!s.current() || this.composition?.owner===s) return;
        s.view.paint(this.parts,this.ports.tip,this.policy.rich,this.policy.mode!=='thumbnail',this.policy.enabled);
        const max=composerLength(this.parts);
        s.range={anchor:Math.min(max,s.range.anchor),focus:Math.min(max,s.range.focus)};
        s.view.select(s.range);
    }
    private checkNumbers(next:ComposerPart[]) {
        if(!this.ports.actions || !next.some(p=>typeof p==='string' && /图(?:片)?\s*\d/.test(p))) return;
        const old=new Map(Array.from(numberComposerImages(this.parts),([p,info])=>[p.resourceId||p.id,info.number]));
        for(const [p,info] of numberComposerImages(next)) {
            const key=p.resourceId||p.id;
            if(old.has(key) && old.get(key)!==info.number) {this.ports.actions.flash('图片编号已变化，请核对手写图号');return;}
            old.delete(key);
        }
        if(old.size) this.ports.actions.flash('已移除图片，请核对手写图号');
    }
    private commit(s:Surface,after:ComposerFrame,before?:ComposerFrame,typing=false) {
        if (!s.current() || s.locked || this.views.get(this.main)?.locked || this.composing) return;
        if(before) this.history.record(before,after,typing);
        if(!typing) this.checkNumbers(after.parts);
        this.parts=after.parts; s.range=after.range;
        const {text,items}=projectComposer(this.parts,this.ports.root());
        const removed=this.activeIds;
        this.activeIds=new Set(items.map(i=>i.id));
        this.value=text;this.revision++;
        for (const view of this.views.values()) this.render(view);
        if(removed.size || items.length) this.ports.sync(items,removed);
        this.main.dispatchEvent(new CustomEvent('input',{bubbles:true,detail:s.view.host===this.main?'composer':'expand'}));
        s.complete?.();
        if(this.refreshPending && !this.pending) this.applyDisplay();
    }
    inline(item:{kind:string;source?:string}) {return this.policy.inline(item);}
    private arrange(previous?:ReturnType<typeof composerDisplayPolicy>) {
        const layout=layoutComposerFrame(this.parts,this.ports.items(),this.policy,previous);
        this.parts=layout.parts;
        const {text,items}=projectComposer(this.parts,this.ports.root());
        this.activeIds=new Set(items.map(i=>i.id));
        this.value=text;
        this.ports.layout?.([...items,...layout.tray]);
    }
    applyDisplay() {
        const next=composerDisplayPolicy(this.ports.settings);
        this.refreshPending=next.signature!==this.policy.signature;
        if(!this.refreshPending || this.composing || this.pending) return false;
        this.refreshPending=false;
        const previous=this.policy;
        this.policy=next;
        const before=this.parts;
        this.arrange(previous);
        if(before.length!==this.parts.length || before.some((p,i)=>p!==this.parts[i])) {
            this.history.clear();this.clip=undefined;this.revision++;
        } else {
            // 历史帧可能含已删除的、现改走附件栏的节点，不让撤销复活旧样式。
            this.history.settle(frame=>{
                const parts=layoutComposerFrame(frame.parts,[],next).parts;
                return {...frame,parts};
            });
            this.clip=undefined;
        }
        for(const view of this.views.values()) this.render(view);
        this.main.dispatchEvent(new CustomEvent('input',{bubbles:true,detail:'composer'}));
        return true;
    }
    // 仅存正文偏移和 ID，标题从会话表实时解析，不随消息或附件发送。
    sessionSpans() {
        const spans:ComposerSessionSpan[]=[];
        if(this.parts.some(p=>typeof p!=='string' && (p.kind==='session' || composerTextEntity(p.kind)))) projectComposer(this.parts,this.ports.root(),spans);
        return spans;
    }
    // 外部快照必须在附件表就位后恢复；旧数据缺定位时按普通文本处理。
    reset(text:string,spans?:ComposerSessionSpan[]) {
        this.deferred=[];
        this.composition=undefined;this.clip=undefined;this.history.clear();this.revision++;
        this.policy=composerDisplayPolicy(this.ports.settings);this.refreshPending=false;
        this.value=text.replace(/\r\n?/g,'\n');
        this.parts=recoverComposer(this.value,this.ports.items(),this.ports.root(),spans,this.ports.sessionLinks);
        if(this.parts.some(p=>typeof p!=='string' && !this.inline(p)) || this.ports.items().some(p=>p.trayOffset!=null && this.inline(p))) this.arrange();
        else this.activeIds=new Set(this.parts.flatMap(p=>typeof p==='string' || p.kind==='session' || p.raw?[]:[p.id]));
        for(const view of this.views.values()) {
            view.range=collapsed(composerLength(this.parts));
            this.render(view);
        }
    }
    insert(item:ComposerAtom,range?:ComposerRange) {
        const s=this.surface();
        if(!s || !s.current() || s.locked || this.views.get(this.main)?.locked || this.composing) return false;
        this.replace(s,[item],range);
        return true;
    }
    // 异步读取前按光标或落点预留位置。槽位不参与序列化，回包不再读取当前光标。
    reserve(slots:ComposerAtom[],point?:{x:number;y:number}) {
        const s=point?this.views.get(this.main):this.surface();
        if(!slots.length || !s || !s.current() || s.locked || this.composing || this.views.get(this.main)?.locked) return false;
        const pos=point?s.view.atPoint(point.x,point.y):null;
        this.replace(s,slots,collapsed(pos??this.frame(s).range.focus));
        return true;
    }
    settle(slot:ComposerAtom,item?:ComposerAtom):boolean {
        if(!this.views.size) return false;
        if(this.composing) {
            this.deferred.push(()=>this.settle(slot,item));
            return true;
        }
        const present=this.parts.includes(slot);
        const replacement=present?item:undefined;
        const rewrite=(frame:ComposerFrame):ComposerFrame=>{
            const i=frame.parts.indexOf(slot);
            if(i<0) return frame;
            const start=composerLength(frame.parts.slice(0,i));
            const shift=(p:number)=>!replacement && p>start?p-1:p;
            const result=spliceComposer({parts:frame.parts,range:{anchor:start,focus:start+1}},replacement?[replacement]:[]);
            return {...result,range:{anchor:shift(frame.range.anchor),focus:shift(frame.range.focus)}};
        };
        this.history.settle(rewrite);
        if(!present) return false;
        const s=this.surface();
        this.commit(s,rewrite(this.frame(s)));
        return !!replacement;
    }
    private replace(s:Surface,insert:ComposerPart[],range?:ComposerRange,typing=false) {
        const before=this.frame(s);
        const from=range?{...before,range}:before;
        this.commit(s,spliceComposer(from,insert),before,typing);
    }
    private move(s:Surface,forward:boolean) {
        if(this.composing || s.locked || !s.current()) return;
        const frame=this.history.move(this.frame(s),forward);
        if(frame) this.commit(s,frame);
    }
    private copy(s:Surface,e:ClipboardEvent) {
        if (!e.clipboardData || this.composing || !s.current()) return;
        e.preventDefault();
        const {anchor,focus}=this.frame(s).range;
        if(anchor===focus) return;
        const parts=sliceComposer(this.parts,Math.min(anchor,focus),Math.max(anchor,focus));
        const text=composerSelectionText(this.parts,this.ports.root(),{anchor,focus});
        e.clipboardData.setData('text/plain',text);
        if(e.type!=='cut' || s.locked) return;
        this.replace(s,[]);
        if(!parts.some(p=>typeof p!=='string') || parts.some(p=>typeof p!=='string' && p.kind.startsWith('pending-'))) return;
        const ticket=newId('cut-');
        this.clip={ticket,text,parts,expires:Date.now()+60000,session:this.ports.session(),rev:this.revision};
        e.clipboardData.setData(clipType,ticket);
    }
    private paste(s:Surface,raw:string,ticket?:string) {
        const text=raw.replace(/\r\n?/g,'\n');
        const cut=this.clip;
        const valid=cut && ticket===cut.ticket && text===cut.text && cut.expires>Date.now() &&
            cut.session===this.ports.session() && cut.rev===this.revision;
        this.clip=undefined;
        if(!text || s.locked || this.composing || !s.current() || this.views.get(this.main)?.locked) return;
        if(s.plainPaste) {s.plainPaste=false;return this.replace(s,[text]);}
        if(valid) return this.replace(s,cut.parts);
        const session=composerSessionPaste(text,this.inline({kind:'session'})?this.ports.sessionLinks:undefined);
        const parts=session.some(p=>typeof p!=='string')?session:composerEntityPaste(text,this.policy.enabled);
        if(parts.some(p=>typeof p!=='string' && p.raw)) {
            // 将粘贴和自动富化拆成两步撤销，但只向外广播最终一次输入。
            const before=this.frame(s),plain=spliceComposer(before,[text]);
            this.history.record(before,plain);
            this.commit(s,spliceComposer(before,parts),plain);
        } else this.replace(s,parts);
    }
    private insertObject(s:Surface,target:ObjectTarget,range?:ComposerRange) {
        if(!s.current() || s.locked || this.views.get(this.main)?.locked || this.composing || !this.policy.enabled(target.kind)) return false;
        const selection=selectComposerObject(target,this.ports.session());
        if(!selection) return false;
        const atom=detectComposerEntity(selection.raw,this.policy.enabled,target.kind);
        if(!atom) return false;
        this.replace(s,[{...atom,...selection,label:target.label?.slice(0,80)||atom.label}],range);
        return true;
    }
    private port(s:Surface):ComposerControl {
        const editor=this,host=s.view.host;
        function lock(value:boolean) {
            if (s.locked===value && host.contentEditable===String(!value)) return;
            s.locked=value;
            host.contentEditable=String(!value);
            host.setAttribute('aria-readonly',String(value));
        }
        return {
            get revision(){return editor.revision;},
            get value(){return editor.value;},set value(text){editor.reset(text);},
            get logicalText(){return editor.parts.map(p=>typeof p==='string'?p:'\uFFFC').join('');},
            get selectedLength(){return composerSelectionText(editor.parts,editor.ports.root(),editor.frame(s).range).length;},
            get selectionStart(){const {anchor,focus}=editor.frame(s).range;return Math.min(anchor,focus);},
            get selectionEnd(){const {anchor,focus}=editor.frame(s).range;return Math.max(anchor,focus);},
            setSelectionRange(anchor,focus){s.range={anchor,focus};s.view.select(s.range);},
            setRangeText(text,anchor,focus){editor.replace(s,[text],{anchor,focus});},
            get disabled(){return s.locked;},set disabled(v){lock(v);},
            get readOnly(){return s.locked;},set readOnly(v){lock(v);},
            get placeholder(){return host.dataset.placeholder||'';},set placeholder(v){host.dataset.placeholder=v;},
            sessionSpans:()=>editor.sessionSpans(),resetDocument:(text,spans)=>editor.reset(text,spans),
            insertObject:(target,range)=>editor.insertObject(s,target,range),
            entityEnabled:kind=>editor.policy.enabled(kind),
            pastePlain:(text,ticket)=>editor.paste(s,text,ticket),refresh:()=>editor.render(s),
        };
    }
    // IME 结束后的尾随 input 和取消组字都可能没有正文变化，不占用撤销帧或重发 input。
    private acceptDOM(s:Surface,before:ComposerFrame) {
        const parts=s.view.read(),range=s.view.selection()||s.range;
        if(parts.length===this.parts.length && parts.every((p,i)=>p===this.parts[i])) {
            s.range=range;this.render(s);return;
        }
        this.commit(s,{parts,range},before);
    }
    private beforeInput(s:Surface,e:InputEvent) {
        if(s.locked || !s.current()) {e.preventDefault();return;}
        if(e.isComposing || this.composing) return;
        const type=e.inputType;
        if(!e.cancelable) return;
        e.preventDefault();
        if(type==='historyUndo' || type==='historyRedo') return this.move(s,type==='historyRedo');
        if(type==='insertLineBreak' || type==='insertParagraph') return this.replace(s,['\n']);
        const target=e.getTargetRanges?.()[0];
        const range=target && s.view.host.contains(target.startContainer) && s.view.host.contains(target.endContainer)?
            {anchor:s.view.offset(target.startContainer,target.startOffset),focus:s.view.offset(target.endContainer,target.endOffset)}:this.frame(s).range;
        if(type==='insertText' || type==='insertReplacementText') {
            const text=e.data??e.dataTransfer?.getData('text/plain');
            if(text) this.replace(s,[text],range,type==='insertText');
        } else if(type.startsWith('delete')) {
            const sel=this.frame(s).range;
            if(sel.anchor===sel.focus && /^deleteContent(Backward|Forward)$/.test(type)) {
                range.anchor=sel.anchor;
                range.focus=composerBoundary(this.parts,sel.anchor,type.endsWith('Backward')?-1:1);
            }
            if(range.anchor!==range.focus) this.replace(s,[],range);
        }
    }
    private key(s:Surface,e:KeyboardEvent) {
        if(this.composing || e.isComposing || e.keyCode===229) return;
        // 只跳过本次粘贴的自动识别；长文本、附件和安全预算仍由原粘贴入口处理。
        s.plainPaste=(e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase()==='v';
        if((e.ctrlKey||e.metaKey) && !e.altKey && /^[zy]$/i.test(e.key)) {
            e.preventDefault();e.stopImmediatePropagation();this.move(s,e.shiftKey||e.key.toLowerCase()==='y');return;
        }
        if(e.altKey || e.ctrlKey || e.metaKey || !['ArrowLeft','ArrowRight','Delete','Backspace'].includes(e.key)) return;
        const {anchor,focus}=this.frame(s).range;
        const arrow=e.key.startsWith('Arrow');
        const dir=e.key==='ArrowLeft'||e.key==='Backspace'?-1:1;
        // 文字内部仍交给浏览器（双向文字、换行和字素）。跨过胶囊时一次只移动一个位置。
        if(anchor!==focus && (!arrow || !e.shiftKey)) {
            if(e.shiftKey || !sliceComposer(this.parts,Math.min(anchor,focus),Math.max(anchor,focus)).some(p=>typeof p!=='string')) return;
            e.preventDefault();
            if(!arrow) return this.replace(s,[]);
            s.range=collapsed(dir<0?Math.min(anchor,focus):Math.max(anchor,focus));
            s.view.select(s.range);return;
        }
        if(!arrow && e.shiftKey) return;
        const index=focus+(dir<0?-1:0);
        if(index<0 || typeof sliceComposer(this.parts,index,index+1)[0]!=='object') return;
        e.preventDefault();
        if(arrow) {s.range=e.shiftKey?{anchor,focus:focus+dir}:collapsed(focus+dir);s.view.select(s.range);}
        else this.replace(s,[],{anchor,focus:focus+dir});
    }
    private updateAtom(s:Surface,item:ComposerAtom,patch:Partial<ComposerAtom>) {
        const before=this.frame(s);
        if(!before.parts.includes(item)) return;
        this.commit(s,{...before,parts:before.parts.map(p=>p===item?{...item,...patch}:p)},before);
    }
    // 截图晚于元素卡到达；依位置 ID 同步当前文档和历史，不把图片数据挂到消息外的对象。
    attachShot(id:string,shot:ComposerAtom) {
        const s=this.surface();
        if(!s || !s.current() || this.composing || s.locked) return false;
        const rewrite=(frame:ComposerFrame)=>({...frame,parts:frame.parts.map(p=>
            typeof p!=='string' && p.kind==='element' && p.id===id && !p.shot?{...p,shot}:p)});
        const before=this.frame(s),next=rewrite(before);
        if(!next.parts.some((p,i)=>before.parts[i]!==p)) return false;
        this.history.settle(rewrite);this.commit(s,next);return true;
    }
    private removeImage(s:Surface,item:ComposerAtom) {
        const before=this.frame(s);
        const keep=before.parts.filter(p=>typeof p==='string' || p.kind!=='image' || (p.resourceId||p.id)!==(item.resourceId||item.id));
        const parts=composerParts(keep);
        this.commit(s,{parts,range:collapsed(Math.min(before.range.focus,composerLength(parts)))},before);
    }
    // 保留独立位置身份，引用不复制图片；纯文本模式仅写可编辑的图号。
    referenceImage(item:ComposerAtom,number:number,range?:ComposerRange) {
        const s=this.surface();
        if(!s || !s.current() || s.locked || this.composing || !item.data) return;
        if(!this.policy.rich) return this.replace(s,[`图 ${number}`],range);
        const {composerSpan,trayOffset,trayOwner,...picture}=item;
        this.replace(s,[{...picture,id:newId('pos-'),resourceId:item.resourceId||item.id,compactRef:!this.inline(item)}],range);
    }
    mount(host:HTMLElement,current:()=>boolean) {
        this.views.get(host)?.dispose();
        const abort=new AbortController(),opt={signal:abort.signal};
        const view=new ComposerView(host);
        const s:Surface={view,current,locked:false,range:collapsed(composerLength(this.parts)),dispose:()=>{
            view.dispose();abort.abort();unbind();this.views.delete(host);
            if(this.composition?.owner===s) {this.composition=undefined;this.flushDeferred();}
        }};
        this.views.set(host,s);
        const unbind=bindComposerControl(host,this.port(s));
        this.render(s);
        host.addEventListener('keydown',e=>this.key(s,e),opt);
        host.addEventListener('focus',()=>{if(current() && !s.locked && !this.composing) view.select(s.range);},opt);
        host.addEventListener('keyup',()=>{s.plainPaste=false;},opt);
        host.addEventListener('blur',()=>{s.plainPaste=false;this.frame(s);},opt);
        host.addEventListener('beforeinput',e=>this.beforeInput(s,e),opt);
        host.addEventListener('copy',e=>this.copy(s,e),opt);
        host.addEventListener('cut',e=>this.copy(s,e),opt);
        host.addEventListener('dragover',e=>objectSourceDrag(e,this.ports.session()),{...opt,capture:true});
        host.addEventListener('drop',e=>{
            e.preventDefault();
            const t=objectSourceDrag(e,this.ports.session());
            if(t) {
                const pos=view.atPoint(e.clientX,e.clientY);
                if(!this.insertObject(s,t,pos===null?undefined:collapsed(pos))) this.ports.actions?.flash('无法引用此对象',true);
            }
        },{...opt,capture:true});
        host.addEventListener('dragstart',e=>e.preventDefault(),opt);
        const valid=()=>current() && !s.locked && !this.views.get(this.main)?.locked && !this.composing && this.views.get(host)===s;
        if(host!==this.main || host.classList.contains('ai-edit-input')) {
            s.complete=bindObjectCompletions(host,this.ports.session,valid,abort.signal,(path,label,anchor,focus)=>{
                if(!valid() || !this.policy.enabled('reference')) return;
                if(this.ports.items().some(item=>item.kind==='reference' && item.path===path)) {
                    this.ports.actions?.flash('该引用已在输入区');return;
                }
                this.replace(s,[{id:newId('ref-'),kind:'reference',path,label}],{anchor,focus});
            });
        }
        bindComposerTokenDrag(view,{frame:()=>this.frame(s),valid,commit:(before,after)=>this.commit(s,after,before)},abort.signal);
        host.addEventListener('contextmenu',e=>{
            const chip=(e.target as Element).closest('.composer-token');
            const item=chip && view.atoms.get(chip);
            if(!chip || !item || !this.ports.actions) return;
            e.preventDefault();e.stopImmediatePropagation();
            if(!valid() || item.kind.startsWith('pending-')) return;
            const index=view.offset(chip,0),rev=this.revision,session=this.ports.session();
            const point=this.frame(s).range.focus;
            const info=item.kind==='image'?numberComposerImages(this.parts).get(item):undefined;
            const stillCurrent=()=>valid() && session===this.ports.session() && rev===this.revision && host.contains(chip);
            composerTokenMenu(e,item,{...this.ports.actions,open:this.ports.open},{
                saveBlock:raw=>{
                    if(!stillCurrent() || item.kind!=='block' || !item.raw || !this.parts.includes(item) ||
                        this.value.length-item.raw.length+raw.length>PASTE_INLINE_MAX_CHARS) return false;
                    const next=detectComposerEntity(raw,this.policy.enabled,'block');
                    // 代码缩成一行等不再满足识别条件时，保留原位文字，不强造无从恢复的胶囊。
                    if(next) this.updateAtom(s,item,{label:next.label,raw});
                    else this.replace(s,[raw],{anchor:index,focus:index+1});
                    return this.revision!==rev;
                },
                count:info?.count,number:info?.number,enabled:this.policy.enabled,
                toggleRaw:()=>this.updateAtom(s,item,{showRaw:!item.showRaw}),
                toggleExpanded:()=>this.updateAtom(s,item,{expanded:!item.expanded}),
                reuse:()=>{host.focus();this.referenceImage(item,info?.number||1,collapsed(point));},
                removeAll:()=>{host.focus();this.removeImage(s,item);},
                valid:stillCurrent,
                replace:text=>{host.focus();this.replace(s,text?[text]:[],{anchor:index,focus:index+1});},
            });
        },{...opt,capture:true});
        host.addEventListener('click',e=>{
            const chip=(e.target as Element).closest('.composer-token');
            const item=chip && view.atoms.get(chip);
            if(item?.showRaw && valid()) return this.updateAtom(s,item,{showRaw:false});
            if(item && current()) return this.ports.open(item);
            if(!valid() || !(e.ctrlKey || e.metaKey)) return;
            const target=view.highlight.hit(e.clientX,e.clientY);
            if(target) {e.preventDefault();this.ports.navigate?.(target);}
        },opt);
        host.addEventListener('compositionstart',()=>{
            if(!valid()) return;
            view.highlight.clear();
            this.composition={owner:s,before:this.frame(s),rev:this.revision,session:this.ports.session()};host.dataset.empty='false';
        },opt);
        host.addEventListener('compositionend',e=>{
            const pending=this.composition;
            if(!pending || pending.owner!==s) return this.render(s);
            this.composition=undefined;
            if(!current() || pending.rev!==this.revision || pending.session!==this.ports.session()) {
                this.deferred=[];return this.render(s);
            }
            if(s.locked || this.views.get(this.main)?.locked) {this.render(s);return;}
            const {before}=pending;
            // Chromium 取消末尾组字时可能用新 <br> 替换辅助换行。只在原来是
            // 胶囊末尾的折叠光标且确实取消时复原，防止把占位换行写入正文。
            if(!e.data && before.range.anchor===before.range.focus && before.range.focus===composerLength(before.parts) &&
                typeof before.parts.at(-1)==='object' && host.lastChild?.nodeName==='BR' && host.lastChild!==view.tail &&
                host.childNodes.length===before.parts.length+1 && before.parts.every((part,i)=>{
                    const node=host.childNodes[i];
                    return typeof part==='string'?node.nodeType===3 && node.textContent===part:view.atoms.get(node)===part;
                })) {
                s.range=before.range;
                this.render(s);
            } else this.acceptDOM(s,before);
            this.flushDeferred();
            if(this.refreshPending && !this.pending) this.applyDisplay();
        },opt);
        host.addEventListener('input',e=>{
            if(!(e instanceof InputEvent)) return;
            e.stopImmediatePropagation();
            if(!this.composing && !e.isComposing && current()) {
                this.acceptDOM(s,{parts:this.parts,range:s.range});
            }
        },opt);
        return s.dispose;
    }
    dispose() {for(const s of this.views.values()) s.dispose();this.history.clear();this.clip=undefined;}
}
