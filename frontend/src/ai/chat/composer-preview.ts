// composer-preview.ts：只装配增量菜单和不可编辑胶囊内的有限摘录。复制、全文、
// 转正文由胶囊通用菜单处理；联网和媒体解码必须由用户显式触发，不写回附件。
import {audioExtensions,documentExtensions,pdfExtensions,videoExtensions} from '../../core/formats.ts';
import {parseJson} from '../../core/json/json-safe.ts';
import {openModal} from '../../core/ui/public.ts';
import {AI_VIDEO_MAX_INPUT_BYTES,AI_VIDEO_MIMES} from '../core/ai-constants.ts';
import {composerCodeBlock,openComposerBlockEditor,paintComposerCode} from './composer-code.ts';
import type {ComposerAtom} from './composer-document.ts';

type PreviewPorts={
    valid:()=>boolean;
    open:(item:ComposerAtom)=>void;
    replace:(text:string)=>void;
    flash:(msg:string,error?:boolean)=>void;
    enabled:(kind:string)=>boolean;
    toggleExpanded:()=>void;
    saveBlock?:(raw:string)=>boolean;
    openPath?:(path:string)=>void;
    fetchPage?:(url:string)=>Promise<string>;
};
type Row={label:string;icon:string;action:()=>void};
// 输入胶囊和已发气泡使用同一组切换命令；各自负责校验目标是否仍有效。
export function composerRawAction(showRaw:boolean|undefined,action:()=>void):Row {
    return showRaw ? {label:'恢复富元素',icon:'view-render',action} : {label:'显示原文',icon:'text-lines',action};
}
const maxJson=65536, maxPage=32768, maxExcerpt=1200;

function previewText(item:ComposerAtom) {
    if(item.kind==='block') return item.raw || item.content;
    if(item.kind==='element') return item.preview || item.content;
    // 落盘粘贴的 content 是给模型的文件说明，并非原文。
    if(item.kind==='file' && item.source==='paste' && !item.path) return item.content;
}

// 只改 JSON 字符串之外的空白，不能 stringify 解析结果（大整数、重复键、指数会被改写）。
// 限制输入、嵌套及缩进膨胀；围栏和普通代码不在这里做猜测性改写。
function formattedJson(text:string) {
    if(text.length>maxJson || !/^\s*[\[{]/.test(text) || !parseJson(text)) return;
    let depth=0, result='', previous='';
    for(const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[\[\]{},:]|[^\s\[\]{},:"]+/g)) {
        const closes=token===']' || token==='}';
        const opens=previous==='[' || previous==='{';
        if(closes) depth--;
        if((opens && !closes) || (closes && !opens) || previous===',') result+='\n'+'  '.repeat(depth);
        if(previous===':') result+=' ';
        result+=token;
        if(token==='[' || token==='{') depth++;
        if(depth>64 || result.length>maxJson*4) return;
        previous=token;
    }
    return result;
}

function excerpt(text:string) {
    const sample=text.slice(0,maxExcerpt).replace(/[\uD800-\uDBFF]$/,'');
    const lines=sample.split(/\r\n?|\n/,9);
    return lines.slice(0,8).join('\n')+(sample.length<text.length || lines.length>8?'…':'');
}

export function paintComposerPreview(node:HTMLElement,item:ComposerAtom,enabled:PreviewPorts['enabled']=()=>true):void {
    if(node.classList.contains('composer-expanded')) {
        node.querySelector('.composer-excerpt')?.remove();
        node.classList.remove('composer-expanded');
    }
    const text=previewText(item);
    if(!text || item.showRaw) return;
    if(!enabled('block')) {
        node.removeAttribute('aria-expanded');
        delete node.dataset.tip;
        return;
    }
    if(!item.expanded) {
        node.setAttribute('aria-expanded','false');
        return;
    }
    const span=node.ownerDocument.createElement('span');
    span.className='composer-excerpt';
    const sample=excerpt(text);
    span.textContent=sample;
    const code=composerCodeBlock(item);
    if(code) paintComposerCode(span,code,sample);
    node.classList.add('composer-expanded');
    node.setAttribute('aria-expanded','true');
    node.append(span);
}

// 仅接收本地附件的 base64。不给 URL、播放列表或任意 MIME 进入媒体元素的机会。
// 直接点击由宿主在 mediaPreview 打开时调用；菜单在执行时再次检查开关。
export function openComposerVideo(item:ComposerAtom,flash:PreviewPorts['flash']):void {
    const audio=item.kind==='audio';
    const mime=item.mime?.toLowerCase() || (audio?'':'video/mp4');
    const allowed=audio ? ['audio/mpeg','audio/mp4','audio/wav','audio/ogg','audio/flac','audio/aac','audio/webm'] : AI_VIDEO_MIMES;
    const data=item.data;
    if((!audio && item.kind!=='video') || !allowed.includes(mime) || !data || data.length%4 ||
        data.length/4*3-(data.endsWith('==')?2:data.endsWith('=')?1:0)>AI_VIDEO_MAX_INPUT_BYTES ||
        !/^[a-zA-Z0-9+/]+={0,2}$/.test(data)) {
        flash('无法预览：媒体格式不支持或超过 16 MB',true);
        return;
    }
    const player=document.createElement(audio?'audio':'video');
    player.controls=true;
    player.preload='metadata';
    player.disableRemotePlayback=true;
    player.setAttribute('controlslist','nodownload noremoteplayback');
    player.setAttribute('disablepictureinpicture','');
    player.onerror=()=>flash('无法播放这条媒体附件',true);
    player.src=`data:${mime};base64,${data}`;
    openModal({id:'composer-media-preview',mask:'auto',cardClass:['composer-media-preview'],
        initialFocus:player,restoreFocus:true,onClose:()=>{
            player.onerror=null;
            player.pause();
            player.removeAttribute('src');
            player.load();
        }}, {title:(item.name || item.label || (audio?'音频':'视频')).slice(0,160),body:player});
}

function mediaPath(item:ComposerAtom) {
    if(!['path','location','reference','selection_reference','file','audio','video','markdown'].includes(item.kind)) return;
    const path=item.target || item.path;
    if(!path || path.length>4096 || /^[\\/]{2}|[\u0000-\u001f]/.test(path) || path.replace(/^[a-z]:[\\/]/i,'').includes(':')) return;
    const ext=path.match(/\.(\w+)$/)?.[1].toLowerCase();
    if(!ext) return;
    const label=videoExtensions.includes(ext)?'视频':audioExtensions.includes(ext)?'音频':pdfExtensions.includes(ext)?'PDF':
        documentExtensions.includes(ext)?(ext.startsWith('xls')?'Excel':'文档'):'';
    if(label) return {path,label};
}

// 仅给 HTTP(S) 公网页面入口；DNS、重定向和响应体上限仍由宿主抓取服务强制校验。
function pageUrl(item:ComposerAtom) {
    if(!['url','markdown','issue'].includes(item.kind)) return;
    const raw=item.target || item.raw;
    if(!raw || raw.length>4096 || !/^https?:\/\//i.test(raw) || /[\s\\\u0000-\u001f]/.test(raw)) return;
    try {
        const url=new URL(raw);
        const host=url.hostname.replace(/\.$/,'');
        if(url.username || url.password || !host.includes('.') || /(?:^|\.)(?:localhost|local|internal)$|^[\d.]+$|:/.test(host)) return;
        url.hash='';
        return url.href;
    } catch {return;}
}

export function composerPreviewActions(item:ComposerAtom,ports:PreviewPorts):Row[] {
    const rows:Row[]=[];
    if(item.showRaw) return rows;
    const active=(kind:string)=>ports.valid() && ports.enabled(kind);
    const add=(kind:string,label:string,icon:string,run:()=>void)=>{
        if(ports.enabled(kind)) rows.push({label,icon,action:()=>{if(active(kind)) return run();}});
    };
    const text=previewText(item);
    if(text && ports.enabled('block')) {
        add('block',item.expanded?'收起预览':'展开预览',item.expanded?'chevron-up':'chevron-down',ports.toggleExpanded);
        const save=ports.saveBlock;
        const code=save && composerCodeBlock(item);
        if(code && save) add('block','编辑代码块','edit-square',()=>openComposerBlockEditor(code,()=>active('block'),save));
        const formatted=item.kind!=='element' && formattedJson(text);
        if(formatted && formatted!==text) add('block','格式化 JSON 为正文','braces',()=>ports.replace(formatted));
    }
    const media=ports.openPath && mediaPath(item);
    if(media) add('mediaPreview',`预览${media.label}`,'eye',()=>ports.openPath?.(media.path));
    else if(item.kind==='video' || item.kind==='audio') {
        add('mediaPreview',item.kind==='audio'?'预览音频':'预览视频','play',()=>openComposerVideo(item,ports.flash));
    }
    const fetchPage=ports.fetchPage;
    const url=fetchPage && pageUrl(item);
    if(url && fetchPage) add('webPreview','预览网页（联网）','globe',async()=>{
        try {
            const page=await fetchPage(url);
            if(!active('webPreview')) return;
            const content=page.slice(0,maxPage).trim();
            if(!content) return ports.flash('网页没有可预览的文本',true);
            ports.open({id:item.id,kind:'file',label:'网页预览.txt',content:content+(page.length>maxPage?'\n…':'')});
        } catch {
            if(active('webPreview')) ports.flash('网页预览失败',true);
        }
    });
    return rows;
}
