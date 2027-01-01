// composer-projection.ts：只格式化本条用户消息已验证的位置，原文和环境前缀不变。
// 不查会话表、不打开文件；清单是用户级数据，媒体下标按真正送出的图片计算。
import {splitTurnReminderPrefix,wrapTurnReminder} from './ai-turn-reminder.ts';
import {AI_QUOTE_KIND,quoteChipLabel,splitQuotePrefix,groupAttachmentsForTurn,quoteMarkupFromAttachments} from './ai-quote.ts';
import {renderPromptAttachments} from '../core/ai-attachment-block.ts';
import {aiEstimateTokens,aiEstimateImageTokens,aiEstimateVideoTokens} from '../core/ai-constants.ts';
import {composerControl} from '../../core/text/composer-editor.ts';
import {OBJECT_KINDS,parseObjectLocator,maskObjectLocators} from '../../core/ai-settings/composer-objects.ts';
import type {objectRequestRefs} from './composer-object-access.ts';
import {composerEntitySpans,composerMessageLayout,normalizeComposerLayout,type ComposerMessageLayout} from './composer-message.ts';
import type {ComposerAtom} from './composer-document.ts';

type Resource=NonNullable<ComposerMessageLayout['resources']>[number];
type Slot=ComposerMessageLayout['slots'][number];
const names:Record<string,string>={element:'网页元素',video:'视频',session:'会话',image:'图',file:'文件',paste:'粘贴文本',message_quote:'引用',skill:'技能',reference:'文件引用',selection_reference:'选区'};
const tags:Record<string,string>={element:'element_reference',video:'video',session:'session',image:'image',file:'file',paste:'paste',message_quote:'quote',skill:'skill',reference:'file_reference',selection_reference:'selection_reference'};

// v1 只依据原位置映射，不能用“正文里只有一个同名标记”猜测。旧图序号按历史实物保留。
function upgrade(layout:ComposerMessageLayout,body:string,items:ComposerAtom[]) {
    if(layout.v===2) return layout;
    const links=[];
    for(const {kind,start,n,mark} of layout.slots) {
        if(kind==='session') {links.push({start,id:mark});continue;}
        const item=items.filter(i=>i.kind===kind)[n];
        if(!item || item.composerSpan) return;
        item.composerSpan={v:1,start,mark,end:start+mark.length};
    }
    return composerMessageLayout(body,items,links).composerLayout;
}
function matches(slot:Slot,r:Resource,item:ComposerAtom|undefined) {
    const {mark}=slot;
    if(r.kind==='session') return mark===r.sessionId;
    if(r.kind==='image') return mark===`[图片${r.number}]`;
    if(r.kind==='video') return mark===`[视频${r.number}]`;
    if(r.kind==='element') return item?.kind==='element' && mark===`[网页元素${r.number}]`;
    if(!item || item.kind!==r.kind) return false;
    if(r.kind===AI_QUOTE_KIND) return mark===`[引用${r.number}：${quoteChipLabel(item)}]`;
    if(r.kind==='file') return mark===(item.source==='paste'?`[粘贴文本${r.number}]`:`[文件${r.number}：${item.label}]`);
    if(r.kind==='skill') return mark===`[技能：${item.label}]`;
    if(!item.path || !mark.startsWith('@')) return false;
    const range=item.start && item.end?`:${item.start.line}:${item.start.column}-${item.end.line}:${item.end.column}`:'';
    if(!mark.endsWith(range)) return false;
    let path=mark.slice(1,mark.length-range.length);
    if(path.startsWith('"')) {
        try {path=JSON.parse(path);} catch {return false;}
    }
    const target=item.path.replaceAll('\\','/');
    return typeof path==='string' && !!path && (target===path || target.endsWith('/'+path));
}
function resourceTable(message:any,quotes:ReturnType<typeof splitQuotePrefix>['quotes']) {
    const files:ComposerAtom[]=Array.isArray(message.attachments)?message.attachments.filter((f:any)=>f && typeof f.kind==='string'):[];
    const images:any[]=Array.isArray(message.images)?message.images:[];
    const shots=new Set(files.map((f:any)=>f.shotName || f.shot?.name?.slice(0,32)).filter(Boolean));
    const standalone=images.flatMap((img,i)=>shots.has(img?.name?.slice(0,32))?[]:[i]);
    const items:ComposerAtom[]=[...standalone.map(i=>({kind:'image',id:'old'+i,label:''})),
        ...files.map(f=>({...f,composerSpan:undefined})),...quotes.map((q,i)=>({...q,kind:AI_QUOTE_KIND,id:'q'+i,label:quoteChipLabel(q)}))];
    return {files,images,items,standalone};
}
// 无清单、旧布局、手打、错位、超限与降级路径都不能把应用定位点透传为模型可读的对象键。
export function projectComposerMessage(message:any,onManifest?:(manifest:string,start:number)=>void,objects?:ReturnType<typeof objectRequestRefs>):string {
    const source=String(message?.content??'');
    const result=projectLayout(message,source,onManifest && ((block,start)=>onManifest(block,maskObjectLocators(source.slice(0,start)).length)),objects);
    return message?.role==='user'?maskObjectLocators(result):result;
}
function projectLayout(message:any,source:string,onManifest?: (manifest:string,start:number)=>void,objects?:ReturnType<typeof objectRequestRefs>):string {
    if(!message?.composerLayout || message.role!=='user' || message.systemNote || message.app || message.notice) return source;
    const original=normalizeComposerLayout(message.composerLayout);
    if(!original || original.slots.length!==message.composerLayout.slots?.length) return source;
    const {body,quotes}=splitQuotePrefix(splitTurnReminderPrefix(source).body);
    const prefix=source.slice(0,source.length-body.length);
    const {files,images,items,standalone}=resourceTable(message,quotes);
    const layout=upgrade(original,body,items);
    if(!layout?.resources || layout.resources.length>128) return source;
    const resources=layout.resources;
    const slots=[...layout.slots];
    const appSlots=new Set<Slot>();
    const refs:string[]=[],rows:string[]=[],used=new Set<string>();
    const media=images.map((img,i)=>({img,i})).filter(x=>x.img?.data);
    const slotKeys=new Set(slots.map(s=>s.resource));
    for(const [key,r] of resources.entries()) {
        const file=files[r.attachmentIndex!];
        const kind=r.kind==='file' && file?.source==='paste'?'paste':r.kind;
        const ref=names[kind]+r.number;
        if(!tags[kind] || used.has(ref)) return source;
        used.add(ref);refs.push(ref);
        let detail='';
        if(kind==='session') {
            if(!slotKeys.has(key) || !r.sessionId || typeof r.sessionId!=='string') return source;
            detail=`id="${r.sessionId}"`;
        } else if(kind==='image') {
            const index=original.v===1?standalone[r.n]:r.mediaIndex;
            const i=standalone[r.n]===index?media.findIndex(x=>x.i===index):-1;
            detail=i<0?'available="false"':`index="${i+1}"`;
        } else if(kind==='video') {
            detail='source="videos"';
        } else if(kind===AI_QUOTE_KIND) {
            if(!quotes[r.n]) return source;
            detail=`source="quote" index="${r.n+1}"`;
        } else {
            if(!file || file.kind!==r.kind || !prefix.includes('<attachments>')) return source;
            detail=`source="attachments" index="${r.attachmentIndex!+1}"`;
            if(r.delivery) detail+=` delivery="${r.delivery}"`;
        }
        rows.push(`<${tags[kind]} ref="${ref}" ${detail}/>`);
    }
    const ordinary=refs.length;
    for(const span of layout.entities?.length?composerEntitySpans(body,layout):[]) {
        if(!span.kind || !Object.hasOwn(OBJECT_KINDS,span.kind) || parseObjectLocator(span.id)?.target.kind!==span.kind) continue;
        const slot={start:span.start,mark:span.id,kind:span.kind,n:0,resource:refs.length};
        appSlots.add(slot);slots.push(slot);
        const ref=objects?.add(span.id,span);
        refs.push(ref || `本地对象${appSlots.size}`);
        rows.push(`<object ${ref?`ref="${ref}"`:'available="false"'} kind="${span.kind}"/>`);
    }
    if(!rows.length) return source;
    slots.sort((a,b)=>a.start-b.start);
    let pos=0,plain='',last=-1;
    for(const s of slots) {
        const r=resources[s.resource!];
        const item=r?.kind===AI_QUOTE_KIND?items.filter(i=>i.kind===AI_QUOTE_KIND)[r.n]:files[r?.attachmentIndex!];
        if(s.start<pos || !body.startsWith(s.mark,s.start) || (!appSlots.has(s) && (!r || !matches(s,r,item)))) return source;
        plain+=body.slice(pos,s.start);pos=s.start+s.mark.length;
    }
    plain+=body.slice(pos);
    let alias='';
    for(let i=1;refs.some(ref=>plain.includes(`[${alias}${ref}]`));i++) alias='R'+i+':';
    const manifest='<composer_refs v="1">\n'+rows.map((row,i)=>i>=ordinary?row:row.replace('ref="',`ref="${alias}`)).join('\n')+'\n</composer_refs>';
    if(manifest.length>8192) return source;
    let projected='';pos=0;
    for(const s of slots) {
        projected+=body.slice(pos,s.start)+(last===s.start?' ':'')+`[${appSlots.has(s)?'':alias}${refs[s.resource!]}]`;
        pos=last=s.start+s.mark.length;
    }
    const note=[resources.some(r=>r.kind==='session')?'会话只提供 ID，未附正文。':'',
        resources.some(r=>r.kind==='image')?'图号相同表示同一张图，index 是本条实际附图的顺序。':''].join('');
    onManifest?.(manifest,prefix.length);
    return prefix+manifest+'\n'+note+'\n'+projected+body.slice(pos);
}

// 输入阶段复用已验证的资源身份，打字时不再逐字扫描编码图片。
export function estimateComposerDraft(host:HTMLElement|null|undefined,items:any[]) {
    const port=host?composerControl(host):undefined;
    const raw=String(port?.value||'');
    const list=items.filter(i=>i && i.kind!=='missing-media');
    const {images,videos,texts}=groupAttachmentsForTurn(list,false);
    const content=[wrapTurnReminder(renderPromptAttachments(texts)),quoteMarkupFromAttachments(list),raw.trim()].filter(Boolean).join('\n\n');
    const message={role:'user',content,images,attachments:texts,...composerMessageLayout(raw,list,port?.sessionSpans?.(),false)};
    return aiEstimateTokens(projectComposerMessage(message))+images.reduce((sum,img)=>sum+aiEstimateImageTokens(img),0)+videos.length*aiEstimateVideoTokens();
}
