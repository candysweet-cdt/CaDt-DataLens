// composer-entities.ts：显示清单配对识别器和交互语义。自动识别仅处理一次完整粘贴，
// 不查文件、网络、会话或仓库；只保存原文位置，历史恢复也须重新通过相同的解析器。
import {COMPOSER_ENTITY_SPECS} from '../../core/ai-settings/composer-display.ts';
import {OBJECT_KINDS,parseObjectLocator} from '../../core/ai-settings/composer-objects.ts';
import {matchComposerPlugin} from '../../core/ai-settings/composer-plugins.ts';
import {newId} from '../../core/id.ts';
import type {ComposerAtom,ComposerPart} from './composer-document.ts';

type Match=Pick<ComposerAtom,'label'|'target'|'start'|'end'>;
type Handler={icon:string;action?:string;detect?:(raw:string)=>Match|undefined};
function web(raw:string) {
    if(!/^(?:https?:\/\/|localhost:\d{1,5}\b)/i.test(raw) || /[\s<>"`\\\u0000-\u001f]/.test(raw)) return;
    if(/[，。！？；【】]/.test(raw) || /[.,;!]$/.test(raw)) return;
    try {
        const url=new URL(/^localhost:/i.test(raw)?'http://'+raw:raw);
        if(url.username || url.password || !['https:','http:'].includes(url.protocol)) return;
        return url;
    } catch {return;}
}
function issue(raw:string) {
    const url=web(raw);
    if(!url || !['github.com','gitee.com','gitlab.com'].includes(url.hostname)) return;
    const m=url.pathname.match(/^\/([^/]+)\/([^/]+)\/(?:-\/)?(issues|pull|pulls|merge_requests)\/([\w-]+)\/?$/);
    if(m) return {label:`${m[1]}/${m[2]} · ${m[3]==='issues'?'Issue':'PR'} #${m[4]}`,target:url.href};
}
function link(raw:string) {
    const url=web(raw);
    if(!url || issue(raw)) return;
    const path=url.pathname.split('/').filter(Boolean);
    const tail=path.length>2?'…/'+path.at(-1):path.join('/');
    return {label:url.host+(tail?' · '+tail:''),target:url.href};
}
function markdown(raw:string) {
    const m=raw.match(/^\[([^\[\]\n]{1,256})\]\(([^\s]+)\)$/);
    if(!m) return;
    const url=web(m[2]);
    if(url) return {label:m[1]+' · '+url.host,target:url.href};
}
// 列和行都从 1 开始。显式结束列为编辑器的排他端点，省略时覆盖到结束行行尾。
export type ComposerFileTarget={path:string;line:number;column:number;endLine?:number;endColumn?:number};
type RefPoint={line?:number;column?:number};
type RefRange={start?:RefPoint;end?:RefPoint};
export function composerFileTarget(path:string,item:RefRange & {range?:RefRange}):ComposerFileTarget|undefined {
    const {start,end}=item.range || item;
    if(!start && !end) return {path,line:0,column:0};
    const line=Number(start?.line),column=Number(start?.column ?? 1);
    if(!Number.isSafeInteger(line) || line<1 || !Number.isSafeInteger(column) || column<1) return;
    if(!end) return {path,line,column};
    const endLine=Number(end.line);
    if(!Number.isSafeInteger(endLine) || endLine<line) return;
    if(end.column===undefined) return {path,line,column,endLine};
    const endColumn=Number(end.column);
    if(!Number.isSafeInteger(endColumn) || endColumn<1 || (endLine===line && endColumn<column)) return;
    return {path,line,column,endLine,endColumn};
}

export function parseComposerFile(raw:string):(Match & {kind:string;target:string})|undefined {
    let path=raw.replace(/^"([^"\r\n]+)"$/,'$1');
    if(/^file:\/\/\//i.test(path)) {
        try {
            const url=new URL(path);
            if(url.host || url.search || url.hash) return;
            path=decodeURIComponent(url.pathname).replace(/^\/([a-z]:\/)/i,'$1');
        } catch {return;}
    }
    if(!path || /[\u0000-\u001f<>"|?*`]/.test(path) || /^[\\/]{2}/.test(path) || path.includes('://') ||
        /^\/[^/\s]+\/[dgimsuvy]{1,8}$/.test(path) || /^\/[\w-]+\s/.test(path)) return;
    // 复制一段话、算式、分支名或附有标点的 URL 时，不把任意一个斜杠当目录。
    if(!raw.startsWith('"') && /[，。！？；、]|\s(?:--?|\/)[a-z]/i.test(path)) return;
    const loc=path.match(/:(\d{1,7})(?::(\d{1,7}))?(?:-(\d{1,7})(?::(\d{1,7}))?)?$/);
    if(loc) path=path.slice(0,-loc[0].length);
    if(path.replace(/^[a-z]:[\\/]/i,'').includes(':') || /^(?:https?|localhost)$/i.test(path)) return;
    const absolute=/^(?:[a-z]:[\\/]|\.{1,2}[\\/]|\/)/i.test(path);
    const directory=/[\\/]$/.test(path);
    const name=path.split(/[\\/]/).filter(Boolean).at(-1);
    if(!name || name==='.' || name==='..') return;
    if(!absolute && ((!/^".*"$/.test(raw) && /\s/.test(path)) || !/^[\p{L}\d_@.\- /\\]+$/u.test(path))) return;
    const file=/\.[a-z][\w-]{0,14}$/i.test(name) || /^(?:Dockerfile|Makefile|LICENSE|README|CHANGELOG|Procfile|Gemfile|CMakeLists\.txt)$/.test(name);
    if(!absolute && !/[\\/]/.test(path) && (!file || /\.(?:com|net|org|cn|io|dev|app)$/i.test(path))) return;
    if(!absolute && !directory && !file && !loc && !path.includes('\\') && !/^(?:src|frontend|backend|internal|docs|test|tests|tools|scripts|build|lib|app|packages|public|assets)\//i.test(path)) return;
    if(!absolute && /^[^/\\]+@/.test(path)) return;
    if(/^\/(?:[a-z][\w-]*)$/i.test(path) && !file) return;
    if(loc) {
        const start={line:Number(loc[1]),column:Number(loc[2] ?? 1)};
        const end=loc[3] ? {line:Number(loc[3]),...(loc[4] ? {column:Number(loc[4])} : {})} : undefined;
        if(directory || !composerFileTarget(path,{start,end})) return;
        return {kind:'location',label:`${name} · L${loc[0].slice(1)}`,target:path,start,end};
    }
    const dir=directory || !file && /[\\/]/.test(path);
    return {kind:dir?'directory':'path',label:name+(dir?'/':''),target:path};
}
function block(raw:string) {
    if(raw.length>65536 || (!raw.includes('\n') && raw.length<100)) return;
    const lines=raw.split('\n').length;
    let label='';
    if(/^[\[{]/.test(raw)) {
        try {JSON.parse(raw);label='JSON';} catch { /* 非 JSON 继续尝试日志或代码 */ }
    }
    if(!label && /^```[\w+.-]*\n[\s\S]*\n```$/.test(raw)) label=raw.slice(3,raw.indexOf('\n')).slice(0,24)||'代码';
    if(!label && lines>=3 && /^(?:diff --git |@@ -\d|\+\+\+ )/m.test(raw)) label='补丁';
    if(!label && lines>=3 && /(?:\b(?:ERROR|WARN|INFO|DEBUG|FATAL|Traceback|Exception)\b|^\s+at .+:[0-9]+|^\d{4}-\d\d-\d\d[ T]\d\d:)/im.test(raw)) label='日志';
    if(!label && lines>=3 && /^\s*(?:(?:export |async )?(?:class|function|def|func|import|interface|const|let|package|select|insert into|create table)\s+|#include\b)/im.test(raw)) label='代码';
    if(label) return {label:`${label} · ${lines} 行`};
}
// 显示和点击使用同一个解析结果。路由只从原文中的有效定位点生成。
export function parseComposerLocator(raw:string) {
    if(typeof raw!=='string' || raw.length>4096 || raw.trim()!==raw) return;
    const memo=raw.match(/^cadt-memo:\/\/(workspace|global)\/(block|item)\/([\w.-]{1,128})$/);
    if(memo) return {route:'memo' as const,label:`${memo[1]==='global'?'全局':''}便签 · ${memo[3]}`};
    const msg=raw.match(/^cadt-message:\/\/((?:side-v1-)?session-[a-z0-9]{1,64})\/(\d{1,7})$/);
    if(msg) return {route:'message' as const,id:msg[1],index:Number(msg[2]),label:`消息 · #${msg[2]}`};
    const page=raw.match(/^cadt-page:\/\/(schedules|patches|usage-stats|activity|agents|external-tools|plugins|http-client|codec-toolbox|tool-diagnostics)$/);
    if(page) return {route:'page' as const,id:page[1],label:'应用页面 · '+page[1]};
}
function internal(raw:string) {
    const locator=parseComposerLocator(raw);
    if(locator) return {label:locator.label,target:raw};
}
const handlers:Record<string,Handler>={
    image:{icon:'image'},video:{icon:'video'},element:{icon:'browser'},skill:{icon:'sparkles'},session:{icon:'chats'},
    reference:{icon:'file'},file:{icon:'file'},paste:{icon:'file'},message_quote:{icon:'quote'},selection_reference:{icon:'code'},
    issue:{icon:'git-commit',action:'打开链接',detect:issue},markdown:{icon:'globe',action:'打开链接',detect:markdown},
    url:{icon:'globe',action:'打开链接',detect:link},commit:{icon:'git-commit',action:'查看提交',detect:raw=>{
        const m=raw.match(/^(?:commit\s+)?([a-f\d]{7,40})$/i);
        if(m && (raw.startsWith('commit ') || m[1].length===40 || /[a-f]/i.test(m[1]) && /\d/.test(m[1]))) return {label:'提交 · '+m[1].slice(0,10),target:m[1]};
    }},internal:{icon:'bookmark',action:'跳转到对象',detect:internal},block:{icon:'code',action:'打开全文',detect:block},
    plugin:{icon:'puzzle',action:'查看原文',detect:raw=>{const m=matchComposerPlugin(raw);return m?{label:m.label}:undefined;}},
};
for(const kind of Object.keys(OBJECT_KINDS)) handlers[kind]={
    icon:kind==='git'?'git-commit':kind==='browser'?'browser':kind==='term'?'terminal':'bookmark',action:'查看对象',
    detect:raw=>{
        const t=parseObjectLocator(raw)?.target;
        if(t?.kind===kind) return {label:OBJECT_KINDS[t.kind]+' · '+t.id.slice(0,42)+(t.version && ['git','plan'].includes(kind)?'（固定）':''),target:raw};
    },
};
for(const kind of ['path','directory','location']) handlers[kind]={
    icon:kind==='directory'?'folder':kind==='location'?'code':'file',action:kind==='directory'?'定位目录':'打开文件',
    detect:raw=>{const m=parseComposerFile(raw);return m?.kind===kind?m:undefined;},
};
export const composerEntityRegistry=new Map<string,Handler & {form:string;label:string}>(COMPOSER_ENTITY_SPECS.map(spec=>[
    spec.kind,{...spec,...handlers[spec.kind],icon:handlers[spec.kind]?.icon || 'file'},
]));
export function composerTextEntity(kind:string) {
    return kind!=='session' && composerEntityRegistry.get(kind)?.form==='text';
}
export function detectComposerEntity(raw:string,enabled:(kind:string)=>boolean,wanted?:string):ComposerAtom|undefined {
    if(!raw || raw.length>65536 || raw.trim()!==raw) return;
    for(const [kind,spec] of composerEntityRegistry) {
        if(!spec.detect || (wanted && wanted!==kind) || !enabled(kind)) continue;
        if(kind!=='block' && (raw.length>4096 || /[\r\n]/.test(raw))) continue;
        const value=spec.detect(raw);
        if(value) return {...value,id:newId('text-'),kind,raw};
    }
}
export function composerEntityPaste(text:string,enabled:(kind:string)=>boolean):ComposerPart[] {
    const raw=text.trim(),atom=detectComposerEntity(raw,enabled);
    if(!atom) return [text];
    const start=text.indexOf(raw);
    return [text.slice(0,start),atom,text.slice(start+raw.length)].filter(Boolean);
}
export function composerRawText(item:ComposerAtom,number?:number) {
    if(item.raw || item.sessionId) return item.raw || item.sessionId!;
    if(item.kind==='image') return `[图片${number||1}]`;
    if(item.kind==='video') return '[视频1]';
    if(item.kind==='element') return item.preview || item.label;
    if(item.kind==='message_quote' || item.source==='paste' && !item.path) return item.content || item.label;
    if(item.kind==='skill') return `[技能：${item.label}]`;
    if(item.kind==='selection_reference' && item.path && item.start && item.end) {
        return `${item.path}:${item.start.line}:${item.start.column}-${item.end.line}:${item.end.column}`;
    }
    return item.path || item.composerSpan?.mark || item.label;
}
