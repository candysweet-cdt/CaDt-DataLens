// composer-token-actions.ts：胶囊菜单和视图内指针拖动，不向系统拖放暴露附件内容。
// 操作由调用方校验文档版本；只把完整选区作为一个移动单元。
import {copyImageUrlToClipboard} from '../../core/image-clipboard.ts';
import {copyTextToClipboard} from '../../core/clipboard.ts';
import {aiImageSrc} from '../core/ai-constants.ts';
import {AI_QUOTE_KIND} from './ai-quote.ts';
import {composerLength,sliceComposer,spliceComposer,type ComposerAtom,type ComposerFrame} from './composer-document.ts';
import {composerEntityRegistry,composerRawText} from './composer-entities.ts';
import {composerPreviewActions,composerRawAction} from './composer-preview.ts';
import type {ComposerView} from './composer-selection.ts';

type TokenCommand={label:string;icon:string;action:()=>void;danger?:boolean};
type TokenActions={
    open:(item:ComposerAtom)=>void;
    jump?:(index:number)=>boolean;
    file?:(path:string)=>void;
    flash:(message:string,error?:boolean)=>void;
    menu:(items:TokenCommand[],x:number,y:number,options:{variant:'command'})=>void;
    read:(path:string)=>Promise<string>;
    fetchPage?:(url:string)=>Promise<string>;
    openPath?:(path:string)=>void;
};
type TokenEdit={
    valid:()=>boolean;replace:(text:string)=>void;saveBlock?:(raw:string)=>boolean;
    reuse?:()=>void;removeAll?:()=>void;count?:number;number?:number;
    toggleRaw:()=>void;toggleExpanded:()=>void;enabled:(kind:string)=>boolean;
};
export function composerTokenMenu(e:MouseEvent,item:ComposerAtom,actions:TokenActions,edit:TokenEdit) {
    const guarded=(fn:()=>void)=>()=>{if(edit.valid()) return fn();};
    const rows:TokenCommand[]=[composerRawAction(item.showRaw,guarded(edit.toggleRaw))];
    const add=(label:string,icon:string,fn:()=>void)=>rows.push({label,icon,action:guarded(fn)});
    const show=()=>{
        rows.push({label:'移除',icon:'trash',danger:true,action:guarded(()=>edit.replace(''))});
        actions.menu(rows,e.clientX,e.clientY,{variant:'command'});
    };
    const {kind,path,content}=item;
    const quote=kind===AI_QUOTE_KIND;
    const image=kind==='image';
    const ref=kind==='reference'||kind==='selection_reference';
    const paste=kind==='file' && item.source==='paste';
    const copy=async(value:string)=>{
        if(!await copyTextToClipboard(value)) actions.flash('复制失败',true);
    };
    const raw=composerRawText(item,edit.number);
    add('复制原文','copy',()=>copy(raw));
    if(!item.showRaw) rows.push(...composerPreviewActions(item,{...actions,...edit}));
    if(item.raw) {
        const entity=composerEntityRegistry.get(kind);
        add(entity?.action || '打开',entity?.icon || 'arrow-up-right',()=>actions.open(item));
        add('转为纯文本','text',()=>edit.replace(raw));
        return show();
    }
    if(kind==='session' && item.sessionId) {
        const id=item.sessionId;
        add('打开会话','chats',()=>actions.open(item));
        add('复制会话 ID','copy',()=>copy(id));
        add('转为纯文本','text',()=>edit.replace(id));
        return show();
    }
    if(kind!=='video') add(image?'预览图片':ref?'打开源文件':'查看全文',image?'image':ref?'file':'book-open',()=>actions.open(item));
    if(quote && actions.jump && Number.isInteger(item.index)) add('跳转到原消息','locate',()=>{
        if(!actions.jump?.(item.index!)) actions.flash('未找到原消息，可查看引用全文');
    });
    if(image && edit.reuse) add('再次引用','quote',edit.reuse);
    if(image) add('复制图片','copy',async()=>{
        if(!await copyImageUrlToClipboard(aiImageSrc(item))) actions.flash('图片复制失败',true);
    });
    if(paste && path) add('复制全文','copy',async()=>{
        try {const text=await actions.read(path);if(edit.valid()) await copy(text);}
        catch {actions.flash('无法读取粘贴文本',true);}
    });
    else if(content) {
        add('复制内容','copy',()=>copy(content));
        if(quote || paste) add('展开为正文','text',()=>edit.replace(content.replace(/\r\n?/g,'\n')));
    }
    if(path) {
        if(!ref && actions.file) add('打开源文件','file',()=>actions.file?.(path));
        add('复制路径','copy',()=>copy(path));
    }
    if(image && edit.removeAll && (edit.count||0)>1) {
        rows.push({label:`移除本图的全部引用（${edit.count} 处）`,icon:'trash',danger:true,action:guarded(edit.removeAll)});
    }
    show();
}

export function composerMoveRange(frame:ComposerFrame,index:number,to:number) {
    const {anchor,focus}=frame.range;
    const selected=index>=Math.min(anchor,focus) && index<Math.max(anchor,focus);
    const start=selected?Math.min(anchor,focus):index;
    const end=selected?Math.max(anchor,focus):index+1;
    if(to<0 || to>composerLength(frame.parts) || (to>=start && to<=end)) return null;
    const moving=sliceComposer(frame.parts,start,end);
    const cut=spliceComposer({parts:frame.parts,range:{anchor:start,focus:end}},[]);
    const dest=to>end?to-(end-start):to;
    return spliceComposer({parts:cut.parts,range:{anchor:dest,focus:dest}},moving);
}

type DragPorts={frame:()=>ComposerFrame;valid:()=>boolean;commit:(before:ComposerFrame,after:ComposerFrame)=>void};
export function bindComposerTokenDrag(view:ComposerView,ports:DragPorts,signal:AbortSignal) {
    const {host}=view, opt={signal};
    let drag:{pointer:number;x:number;y:number;frame:ComposerFrame;index:number;moving:boolean}|undefined;
    let suppressClick=false;
    function clear() {
        const prev=drag;
        drag=undefined;
        host.classList.remove('composer-dragging','composer-drop-caret');
        if(prev && host.hasPointerCapture(prev.pointer)) host.releasePointerCapture(prev.pointer);
    }
    host.addEventListener('pointerdown',e=>{
        suppressClick=false;
        if(!e.isPrimary || e.button!==0 || !ports.valid()) return;
        const chip=(e.target as Element).closest('.composer-token');
        if(!chip || !view.atoms.has(chip) || chip.matches(':disabled')) return;
        const frame=ports.frame();
        drag={pointer:e.pointerId,x:e.clientX,y:e.clientY,frame,index:view.offset(chip,0),moving:false};
        // 捕获在胶囊上，普通点击仍以胶囊为目标。阈值后改由宿主捕获。
        if(e.isTrusted) chip.setPointerCapture(e.pointerId);
    },opt);
    host.addEventListener('pointermove',e=>{
        if(!drag || drag.pointer!==e.pointerId) return;
        if(!ports.valid() || drag.frame.parts!==ports.frame().parts || !(e.buttons&1)) return clear();
        if(!drag.moving && Math.hypot(e.clientX-drag.x,e.clientY-drag.y)<5) return;
        if(!drag.moving) {
            drag.moving=suppressClick=true;
            if(e.isTrusted) host.setPointerCapture(e.pointerId);
            host.classList.add('composer-dragging');
        }
        const bounds=host.getBoundingClientRect();
        if(e.clientY<bounds.top+10) host.scrollTop-=12;
        else if(e.clientY>bounds.bottom-10) host.scrollTop+=12;
        const pos=view.atPoint(e.clientX,e.clientY);
        view.guide(pos);
    },opt);
    host.addEventListener('pointerup',e=>{
        if(!drag || drag.pointer!==e.pointerId) return;
        const {frame,index,moving}=drag;
        clear();
        if(!moving || !ports.valid() || frame.parts!==ports.frame().parts) return;
        const to=view.atPoint(e.clientX,e.clientY);
        if(to===null) return;
        const after=composerMoveRange(frame,index,to);
        if(after) {host.focus();ports.commit(frame,after);}
    },opt);
    host.addEventListener('click',e=>{
        if(suppressClick && e.detail) {e.preventDefault();e.stopImmediatePropagation();suppressClick=false;}
    },{...opt,capture:true});
    host.addEventListener('pointercancel',clear,opt);
    host.addEventListener('lostpointercapture',e=>{if(e.target===host) clear();},opt);
    signal.addEventListener('abort',clear,{once:true});
}
