// composer-selection.ts：扁平内容和浏览器选区互转。只认本视图登记的原子节点，
// 末尾辅助换行不参与逻辑长度；浏览器组字生成的临时容器按文本遍历。
import {AI_QUOTE_KIND,quoteCardExcerpt} from './ai-quote.ts';
import {composerEntityRegistry,composerRawText} from './composer-entities.ts';
import {composerRawAction,paintComposerPreview} from './composer-preview.ts';
import {ComposerHighlight} from './composer-highlight.ts';
import {createButton} from '../../core/ui/public.ts';
import {formatBytes} from '../../core/humanize.ts';
import {aiImageSrc} from '../core/ai-constants.ts';
import {countPasteLines} from './ai-paste.ts';
import {numberComposerImages} from './composer-resources.ts';
import {composerParts,type ComposerAtom,type ComposerPart,type ComposerRange} from './composer-document.ts';

type ImageInfo={number:number;count:number;ordinal:number};

// 已发消息的切换只作用于该行 DOM；不覆盖原消息或破坏其他右键操作。
const bubbleToggles=new WeakMap<Element,()=>void>();
export function composerBubbleMenu(target:Element|null) {
    const button=target?.closest?.('.ai-user-text .composer-token');
    const toggle=button && bubbleToggles.get(button);
    return toggle?composerRawAction(button.classList.contains('composer-raw'),toggle):undefined;
}
export function composerBubbleNode(item:ComposerAtom,options:{tip:string;compact:boolean;info?:ImageInfo;enabled:(kind:string)=>boolean},open:()=>void) {
    const build=(showRaw:boolean)=>{
        const node=composerChipButton({...item,showRaw},options.tip,options.compact,options.info,options.enabled);
        const toggle=()=>{if(node.parentNode) node.replaceWith(build(!showRaw));};
        bubbleToggles.set(node,toggle);
        node.addEventListener('click',event=>{event.stopPropagation();if(showRaw) toggle();else open();});
        return node;
    };
    return build(false);
}

// 图号只在当前编辑面或单条气泡中有效，不能跨消息匹配。
function syncImagePeers(host:Element,entered?:HTMLElement) {
    const nodes=host.querySelectorAll<HTMLElement>('.composer-token[data-image-number]');
    if(!nodes.length) return;
    const selection=host.ownerDocument.getSelection();
    const range=selection && !selection.isCollapsed && selection.rangeCount &&
        host.contains(selection.anchorNode) && host.contains(selection.focusNode) ? selection.getRangeAt(0) : null;
    const active=new Set<string>();
    for(const node of nodes) {
        if(node===entered || node.matches(':hover, :focus') || range?.intersectsNode(node)) active.add(node.dataset.imageNumber!);
    }
    for(const node of nodes) node.classList.toggle('composer-image-linked',active.has(node.dataset.imageNumber!));
}
function imagePeerEvent(this:HTMLElement,event:Event) {
    if(this.parentElement) syncImagePeers(this.parentElement,event.type==='mouseenter' || event.type==='focus'?this:undefined);
}
// 仅在有图片的编辑面获得焦点时监听文档选区，不捕获视图或原子对象。
function imageSelectionChanged(this:Document) {
    const host=this.activeElement?.closest('.composer-editable');
    if(host) syncImagePeers(host);
}
function imageFocus(this:HTMLElement) {
    if(this.querySelector('.composer-token[data-image-number]')) this.ownerDocument.addEventListener('selectionchange',imageSelectionChanged);
}
function imageBlur(this:HTMLElement) {
    this.ownerDocument.removeEventListener('selectionchange',imageSelectionChanged);
    for(const node of this.querySelectorAll('.composer-image-linked')) node.classList.remove('composer-image-linked');
}
// 只有附件栏模式显式插入的短引用才省略文件名。重复次数不改变显示模式。
function imageKey(item:ComposerAtom,compact:boolean,info?:ImageInfo) {
    return `${info?.number}:${info?.count}:${info?.ordinal}:${compact?(item.compactRef?'ref':'chip'):'thumb'}`;
}

export class ComposerView {
    host:HTMLElement;
    atoms=new WeakMap<Node,ComposerAtom>();
    tail:HTMLElement;
    highlight:ComposerHighlight;
    constructor(host:HTMLElement) {
        this.host=host;
        this.highlight=new ComposerHighlight(host);
        this.tail=host.ownerDocument.createElement('br');
        host.addEventListener('focus',imageFocus);
        host.addEventListener('blur',imageBlur);
    }
    dispose() {
        this.host.removeEventListener('focus',imageFocus);
        this.host.removeEventListener('blur',imageBlur);
        if(this.host.ownerDocument.activeElement===this.host) imageBlur.call(this.host);
        this.highlight.clear();
    }
    read(node:Node=this.host):ComposerPart[] {
        if(node===this.tail) return [];
        const atom=this.atoms.get(node);
        if(atom) return [atom];
        if(node.nodeType===3) return [node.textContent||''];
        if(node.nodeName==='BR') return node.parentNode?.childNodes.length===1?[]:['\n'];
        return composerParts(Array.from(node.childNodes).flatMap(child=>this.read(child)));
    }
    length(node:Node):number {
        if(node===this.tail) return 0;
        if(this.atoms.has(node)) return 1;
        if(node.nodeType===3) return (node as Text).length;
        return Array.from(node.childNodes).reduce((sum,n)=>sum+this.length(n),0);
    }
    offset(node:Node,k:number) {
        let pos=node.nodeType===3?k:Array.from(node.childNodes).slice(0,k).reduce((n,c)=>n+this.length(c),0);
        while(node!==this.host && node.parentNode) {
            if(this.atoms.has(node)) pos=pos?1:0;
            for(let prev=node.previousSibling;prev;prev=prev.previousSibling) pos+=this.length(prev);
            node=node.parentNode;
        }
        return pos;
    }
    selection():ComposerRange|null {
        const s=this.host.ownerDocument.getSelection();
        if(!s?.anchorNode || !s.focusNode || !this.host.contains(s.anchorNode) || !this.host.contains(s.focusNode)) return null;
        return {anchor:this.offset(s.anchorNode,s.anchorOffset),focus:this.offset(s.focusNode,s.focusOffset)};
    }
    private point(at:number):[Node,number] {
        let i=0;
        for(const node of this.host.childNodes) {
            const len=this.length(node);
            if(node.nodeType===3 && at<=len) return [node,Math.max(0,at)];
            if(at<=0 || node===this.tail) break;
            at-=len; i++;
        }
        return [this.host,i];
    }
    atPoint(x:number,y:number) {
        const doc=this.host.ownerDocument;
        const target=doc.elementFromPoint(x,y);
        if(!target || !this.host.contains(target)) return null;
        const chip=target.closest('.composer-token');
        if(chip && this.atoms.has(chip)) {
            const box=chip.getBoundingClientRect();
            return this.offset(chip,0)+Number(x>=box.left+box.width/2);
        }
        const range=doc.caretRangeFromPoint?.(x,y);
        if(!range || !this.host.contains(range.startContainer)) return null;
        return this.offset(range.startContainer,range.startOffset);
    }
    guide(pos:number|null) {
        const host=this.host;
        host.classList.toggle('composer-drop-caret',pos!==null);
        if(pos===null) return;
        const [node,offset]=this.point(pos);
        const range=host.ownerDocument.createRange();
        range.setStart(node,offset);range.collapse(true);
        const box=host.getBoundingClientRect();
        const rect=range.getBoundingClientRect();
        const next=host.childNodes[offset],prev=host.childNodes[offset-1];
        const near=rect.height ? rect : next instanceof Element && next!==this.tail ? next.getBoundingClientRect() :
            prev instanceof Element ? prev.getBoundingClientRect() : box;
        const x=!rect.height && (!next || next===this.tail)?near.right:near.left;
        host.style.setProperty('--drop-x',`${x-box.left+host.scrollLeft}px`);
        host.style.setProperty('--drop-y',`${near.top-box.top+host.scrollTop}px`);
        host.style.setProperty('--drop-h',`${Math.max(16,near.height)}px`);
    }
    select(range:ComposerRange) {
        const doc=this.host.ownerDocument;
        if(doc.activeElement!==this.host) return;
        const selection=doc.getSelection();
        selection?.setBaseAndExtent(...this.point(range.anchor),...this.point(range.focus));
        if (!selection?.rangeCount || this.host.scrollHeight<=this.host.clientHeight) return;
        const caret=selection.getRangeAt(0).cloneRange();
        caret.collapse(range.anchor>range.focus);
        let rect=caret.getBoundingClientRect();
        if (!rect.height && this.tail.parentElement===this.host && range.focus===this.length(this.host)) {
            rect=this.tail.getBoundingClientRect();
        }
        if (!rect.height) return;
        const bounds=this.host.getBoundingClientRect();
        if (rect.bottom>bounds.bottom-2) this.host.scrollTop+=rect.bottom-bounds.bottom+4;
        else if (rect.top<bounds.top+2) this.host.scrollTop-=bounds.top-rect.top+4;
    }
    private enabled?:(kind:string)=>boolean;
    private chip(item:ComposerAtom,tip:string,compact:boolean,info?:ImageInfo) {
        const node=composerChipButton(item,tip,compact,info,this.enabled);
        node.contentEditable='false';
        node.addEventListener('mousedown',event=>event.preventDefault());
        node.addEventListener('keydown',event=>event.stopPropagation());
        this.atoms.set(node,item);
        return node;
    }
    paint(parts:ComposerPart[],tip:(a:ComposerAtom)=>string,rich=true,compact=false,enabled?:(kind:string)=>boolean) {
        const repaint=this.enabled!==enabled;
        this.enabled=enabled;
        const host=this.host;
        host.dataset.empty=String(!parts.length);
        const images=numberComposerImages(parts);
        if(host.ownerDocument.activeElement===host) {
            if(images.size) host.ownerDocument.addEventListener('selectionchange',imageSelectionChanged);
            else host.ownerDocument.removeEventListener('selectionchange',imageSelectionChanged);
        }
        let i=0;
        for(const part of parts) {
            const old=host.childNodes[i++];
            if(typeof part==='string' && old?.nodeType===3) {
                if(old.textContent!==part) old.textContent=part;
                continue;
            }
            const info=typeof part==='string'?undefined:images.get(part);
            if(!repaint && typeof part!=='string' && old && this.atoms.get(old)===part &&
                ((part.kind!=='image' && part.kind!=='pending-image') ||
                (old as HTMLElement).dataset.imageKey===imageKey(part,compact,info))) continue;
            const node=typeof part==='string'?host.ownerDocument.createTextNode(part):this.chip(part,tip(part),compact,info);
            if(old) host.replaceChild(node,old); else host.append(node);
        }
        while(host.childNodes.length>i && (host.lastChild!==this.tail || host.childNodes.length>i+1)) host.lastChild?.remove();
        const last=parts.at(-1);
        if(last && (typeof last!=='string' || last.endsWith('\n'))) {
            if(this.tail.parentNode!==host) host.append(this.tail);
        } else this.tail.remove();
        if(rich) this.highlight.paint(enabled);else this.highlight.clear();
    }
}

// 输入与已发送气泡共用外观；单行图片模式不创建 img，也不设置 src。
export function composerChipButton(item:ComposerAtom,tip:string,compact:boolean,info?:ImageInfo,enabled?:(kind:string)=>boolean) {
        const icon=composerEntityRegistry.get(item.kind)?.icon || 'file';
        if(item.raw) tip=item.raw.slice(0,2048);
        if(item.showRaw) {
            const raw=composerRawText(item,info?.number);
            const node=createButton({appearance:'plain',className:'composer-token composer-raw',label:raw,tip:'恢复富元素'});
            node.dataset.kind=item.kind;
            if(item.kind==='image') node.dataset.imageKey=imageKey(item,compact,info);
            return node;
        }
        const pending=item.kind.startsWith('pending-');
        const picture=item.kind==='image' || item.kind==='pending-image';
        const short=compact && item.compactRef;
        const image=picture && !compact;
        const pasted=item.kind==='file' && item.source==='paste';
        let label=item.label || item.path || '引用';
        let accessible='';
        if(item.kind==='image' && info) {
            const number=`图 ${info.number}`;
            const filename=item.name || item.label || item.path?.split(/[\\/]/).pop() || '图片';
            const size=item.width && item.height?`${item.width} × ${item.height} · `:'';
            const full=`${number} · ${filename}`;
            label=short?number:full;
            accessible=`${full}，第 ${info.ordinal} 处引用，共 ${info.count} 处`;
            tip=`${full}\n${size}引用 ${info.count} 次`+(tip && tip!==filename && tip!==item.label?`\n${tip}`:'');
        } else if(item.kind===AI_QUOTE_KIND) label=quoteCardExcerpt(item.content,48).replace(/\s+/g,' ') || '引用';
        else if(item.start && !item.raw) label+=':'+item.start.line+(item.end && item.end.line!==item.start.line?'–'+item.end.line:'');
        else if(pasted && item.textStats) {
            const {lines,bytes,chars}=item.textStats;
            label=`粘贴文本 · ${lines} 行 · ${formatBytes(bytes)}`;
            tip=`${chars} 字符 · ${lines} 行\n${tip}`;
        } else if(pasted && !item.path) label=`粘贴文本 · ${countPasteLines(item.content)} 行`;
        else if(item.kind==='file' && item.textStats) label+=' · '+formatBytes(item.textStats.bytes);
        const node=createButton({appearance:'plain',className:'composer-token',label,icon,tip});
        if(pasted) node.classList.add('composer-paste');
        if(picture) node.dataset.imageKey=imageKey(item,compact,info);
        if(info && item.kind==='image') {
            node.dataset.imageNumber=String(info.number);
            node.setAttribute('aria-label',accessible);
            if(info.count>1) {
                for(const event of ['mouseenter','mouseleave','focus','blur']) node.addEventListener(event,imagePeerEvent);
            }
        }
        if(image) node.classList.add('composer-image');
        if(pending) {
            node.classList.add('ai-image-pending');
            node.disabled=true;
            node.setAttribute('aria-label','正在处理：'+label);
            const spinner=document.createElement('span');
            spinner.className='ai-tool-spinner';
            node.replaceChildren(spinner);
            if(!image) node.append(label);
        } else if(image) {
            const img=document.createElement('img');
            img.alt=label;
            img.className='ai-chip-img';
            img.draggable=false;
            img.src=aiImageSrc(item);
            // 图号用 CSS 从 data-image-number 绘制。绝对定位的真实文字即便透明，
            // 也会干扰 Chromium 在不可编辑图片后的 IME 替换范围，导致预编辑文本残留。
            node.replaceChildren(img);
        }
        node.dataset.kind=item.kind;
        if(item.kind==='element' && item.shot?.data && enabled?.('mediaPreview')) {
            const thumb=document.createElement('img');thumb.src=aiImageSrc(item.shot);thumb.alt='';thumb.draggable=false;
            thumb.className='composer-element-thumb';node.prepend(thumb);
        }
        paintComposerPreview(node,item,enabled);
        return node;
}
