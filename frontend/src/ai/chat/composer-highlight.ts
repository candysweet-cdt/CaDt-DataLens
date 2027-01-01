// composer-highlight.ts：仅给已有文字登记绘制范围，不生成可编辑子元素。
// 多宿主共用 CSS 注册表，各自只撤销自己创建的 Range。识别阶段没有网络或文件访问。
import {formatIso8601,parseTimestamp} from '../../core/humanize.ts';
import {composerFileTarget,parseComposerFile,type ComposerFileTarget} from './composer-entities.ts';

type Kind='code'|'link'|'path'|'markup'|'color'|'timestamp'|'regexp';
type Target={url:string}|ComposerFileTarget;
type Span={kind:Kind;start:number;end:number;target?:Target;hint?:string};
const cap=400;

function colorHint(raw:string) {
    const hex=raw.length<=5 ? [...raw.slice(1)].map(c=>c+c).join('') : raw.slice(1);
    const channels=hex.match(/../g)!.map(c=>parseInt(c,16));
    if(channels.length===4) channels[3]=Number((channels[3]/255).toFixed(3));
    return `${channels.length===4?'rgba':'rgb'}(${channels.join(', ')})`;
}

const flagHints:Record<string,string>={d:'匹配位置',g:'全局',i:'忽略大小写',m:'多行',s:'点号含换行',u:'Unicode',v:'Unicode 集合',y:'粘连'};

export function composerHighlightRanges(text:string,enabled?:(kind:string)=>boolean):Span[] {
    if(!text || text.length>32768) return [];
    const result:Span[]=[];
    // 一个扫描器保证代码、链接、路径不互相吞嵌。正则仅按有界字面量识别，绝不编译用户输入。
    const pattern=/(?<code>`[^`\n]{1,512}`)|(?<url>(?:https?:\/\/|localhost:\d{1,5}\b)[^\s<>"'`，。；！？（）【】]{0,2048})|(?<markup>^ {0,3}(?:#{1,6}|>|[-+*]|\d{1,4}\.)(?=\s)|\*\*[^*\n]{1,256}\*\*|~~[^~\n]{1,256}~~|__[^_\n]{1,256}__)|(?<regexp>(?<![\w@./\\:-])\/(?![/*\s])(?:\\[^\r\n]|[^\\/\r\n`]){1,256}(?<!\s)\/(?<flags>[dgimsuvy]{0,8})(?![\w./\\-]))|(?<path>(?<![\w@./\\:-])(?:[a-z]:[\\/]|\.{1,2}[\\/]|\/)?[\w.\-\\/]{1,280}\.[a-z][a-z0-9]{0,9}(?::\d{1,7}(?::\d{1,7})?(?:-\d{1,7}(?::\d{1,7})?)?)?(?![\w/\\]|[:-]\d|:-))|(?<color>(?<![\w#])#(?:[a-f\d]{3,4}|[a-f\d]{6}|[a-f\d]{8})(?!\w))|(?<timestamp>(?<![\w.#-])-?\d{10}(?:\d{3}){0,2}(?![\w.]|-[0-9]))/gim;
    for(const m of text.matchAll(pattern)) {
        const start=m.index!,g=m.groups!;
        let raw=m[0],kind:Kind='markup',target:Target|undefined,hint:string|undefined;
        let policy='markdown';
        if(g.code) kind='code';
        else if(g.url) {
            raw=raw.replace(/[.,;!?)\]]+$/,'');
            const url=/^localhost:/i.test(raw)?'http://'+raw:raw;
            if(!URL.canParse(url) || !/^https?:\/\//i.test(url)) continue;
            target={url};kind='link';policy='url';
        } else if(g.path) {
            const ref=parseComposerFile(raw);
            if(!ref || ref.kind==='directory') continue;
            target=composerFileTarget(ref.target.replaceAll('\\','/'),ref);
            if(!target) continue;
            kind='path';policy=target.line?'location':'path';
        } else if(g.color) {
            kind=policy='color';hint=colorHint(raw);
        } else if(g.timestamp) {
            const ms=parseTimestamp(raw);
            if(ms===null) continue;
            kind=policy='timestamp';hint=formatIso8601(ms);
        } else if(g.regexp) {
            const flags=[...g.flags];
            if(flags.some(f=>!flagHints[f]) || new Set(flags).size!==flags.length || (flags.includes('u') && flags.includes('v'))) continue;
            kind=policy='regexp';hint=['正则字面量',...flags.map(f=>flagHints[f])].join(' · ');
        }
        if(enabled && !enabled(policy)) continue;
        result.push({kind,start,end:start+raw.length,target,...(hint?{hint}:{})});
        if(result.length>=cap) break;
    }
    return result;
}

type PaintSet={add:(range:Range)=>unknown;delete:(range:Range)=>unknown};
type PaintWindow=Window & {Highlight?:new()=>PaintSet;CSS?:{highlights?:Map<string,PaintSet>}};
export class ComposerHighlight {
    private host:HTMLElement;
    private drawn:{layer:PaintSet;range:Range;target?:Target;hint?:string;color?:string}[]=[];
    private tip?:HTMLElement;
    private listening=false;
    constructor(host:HTMLElement) {this.host=host;}
    clear() {
        for(const {layer,range} of this.drawn) layer.delete(range);
        this.drawn=[];
        if(!this.listening) return;
        this.listening=false;
        this.hide();
        this.host.removeEventListener('pointermove',this.hover);
        for(const event of ['pointerleave','pointerdown','scroll','blur']) this.host.removeEventListener(event,this.hide);
    }
    paint(enabled?:(kind:string)=>boolean) {
        this.clear();
        const doc=this.host.ownerDocument,win=doc.defaultView as PaintWindow|null;
        const registry=win?.CSS?.highlights;
        if(!registry || !win?.Highlight) return;
        let remaining=32768;
        for(const node of this.host.childNodes) {
            if(node.nodeType!==3) continue;
            const text=(node as Text).data;
            remaining-=text.length;
            if(remaining<0) break;
            for(const span of composerHighlightRanges(text,enabled)) {
                const key='composer-'+span.kind;
                let layer=registry.get(key);
                if(!layer) {layer=new win.Highlight();registry.set(key,layer);}
                const range=doc.createRange();
                range.setStart(node,span.start);range.setEnd(node,span.end);
                layer.add(range);
                const color=span.kind==='color'?text.slice(span.start,span.end):undefined;
                this.drawn.push({layer,range,target:span.target,hint:span.hint,color});
                if(span.hint && !this.listening) {
                    this.listening=true;
                    this.host.addEventListener('pointermove',this.hover);
                    for(const event of ['pointerleave','pointerdown','scroll','blur']) this.host.addEventListener(event,this.hide);
                }
                if(this.drawn.length>=cap) return;
            }
        }
    }
    private at(x:number,y:number) {
        const caret=this.host.ownerDocument.caretRangeFromPoint?.(x,y);
        if(!caret) return null;
        for(const span of this.drawn) {
            const {range}=span;
            if(range.startContainer!==caret.startContainer || caret.startOffset<range.startOffset || caret.startOffset>range.endOffset) continue;
            if(Array.from(range.getClientRects()).some(r=>x>=r.left && x<=r.right && y>=r.top && y<=r.bottom)) return span;
        }
        return null;
    }
    hit(x:number,y:number) {
        return this.at(x,y)?.target??null;
    }
    private hide=()=>{
        this.tip?.remove();
        this.tip=undefined;
    };
    // Range 不是元素，不能挂 data-tip；在输入面旁显示只读提示，不改变正文 DOM 或选区。
    private hover=(event:PointerEvent)=>{
        const span=!event.buttons && event.target===this.host && this.at(event.clientX,event.clientY);
        if(!span || !span.hint) return this.hide();
        if(this.tip?.textContent===span.hint) return;
        const tip=this.tip??this.host.ownerDocument.createElement('span');
        tip.className='composer-range-hint';
        tip.setAttribute('role','tooltip');
        tip.textContent=span.hint;
        if(span.color) tip.style.setProperty('--preview-color',span.color);
        else tip.style.removeProperty('--preview-color');
        tip.classList.toggle('has-color',!!span.color);
        if(!this.tip) this.host.after(tip);
        this.tip=tip;
        const width=this.host.ownerDocument.documentElement.clientWidth;
        tip.style.left=Math.max(4,Math.min(event.clientX,width-tip.offsetWidth-4))+'px';
        tip.style.top=(event.clientY>tip.offsetHeight+12?event.clientY-tip.offsetHeight-8:event.clientY+18)+'px';
    };
}
