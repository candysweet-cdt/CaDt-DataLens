// composer-object-search.ts：所有编辑面共用两级 @ 补全。冒号前只筛选静态前缀，
// 冒号后才向指定来源查询；选中候选前不打开对象，也不登记读取凭据。
import {composerObjectHub,OBJECT_KINDS,type ObjectRegistry,type ObjectTarget} from '../../core/ai-settings/composer-objects.ts';
import {composerControl} from '../../core/text/composer-editor.ts';
import {el} from '../../core/dom.ts';
import {attachDismissibleLayer,createButton,placePopover} from '../../core/ui/public.ts';
import {newId} from '../../core/id.ts';

const prefixes={file:'文件',dir:'目录',session:'会话',...OBJECT_KINDS};
type Row={name:string;desc:string;prefix?:boolean;sessionId?:string;target?:ObjectTarget;path?:string;directory?:boolean};
type Query=NonNullable<ReturnType<typeof composerQueryAt>>;
type Paths=NonNullable<ObjectRegistry['ports']['paths']>;
export function composerQueryAt(value:string,end:number) {
    const match=value.slice(0,end).match(/(?:^|[\s\uFFFC，。；：（(【\p{Script=Han}])(@(?:([a-z]+):)?(?:"([^"\u0000-\u001f\uFFFC*?]{0,256})"?|([^\s"@\uFFFC，。；：()（）【】*?]*)))$/iu);
    if(!match) return null;
    const filter=match[2]?.toLowerCase()||'';
    const query=(match[3]??match[4]).replaceAll('\\','/');
    if(filter ? !Object.hasOwn(prefixes,filter) : match[3]!=null || !/^[a-z]*$/i.test(query)) return null;
    return {start:end-match[1].length,end,query,filter};
}
export function composerPrefixRows(host:HTMLElement,query:string,paths=true):Row[] {
    const port=composerControl(host);
    return Object.entries(prefixes).flatMap(([kind,desc])=>{
        if(!kind.startsWith(query.toLowerCase())) return [];
        if(kind==='file' || kind==='dir') {
            if(!paths || (kind==='dir' && !port.entityEnabled?.('directory'))) return [];
        } else if(!port.insertObject || !port.entityEnabled?.(kind)) return [];
        return [{name:`@${kind}:`,desc,prefix:true}];
    });
}
// 目录只接受后端明确返回的相对目录，不能从文件路径推断父级。
function directoryCandidate(path:string) {
    if(!path.endsWith('/') || /[\\:"\u0000-\u001f]/.test(path)) return false;
    return path.slice(0,-1).split('/').every(part=>part!=='' && part!=='.' && part!=='..');
}
export async function composerPathRows(paths:Paths,root:string,{filter,query}:Query):Promise<Row[]> {
    if(!root || query.length>256 || query.startsWith('/') || query.includes('..') || query.includes(':')) return [];
    const pattern=(query.includes('/')?'**':'*')+query+'*';
    if(filter==='dir') {
        const result=await paths.findFiles(root,query.endsWith('/')?'**'+query:pattern+'/');
        return (result?.directories||[]).filter(directoryCandidate).slice(0,6).map(name=>({name,desc:'目录',directory:true}));
    }
    if(filter!=='file') return [];
    const result=await paths.findFiles(root,pattern);
    return (result?.files||[]).slice(0,16).map(file=>({name:file.name,desc:file.dir||'根目录',path:paths.joinPath(root,file.path)}));
}
export async function searchObjectRows(host:HTMLElement,session:string,token:Query) {
    const {query,filter}=token;
    const hub=composerObjectHub(),port=composerControl(host);
    const rows:Row[]=[];
    if(!filter || !hub || !session || !port.insertObject || query.length>256) return rows;
    const ctx=hub.context(session);
    if(!ctx) return rows;
    if(filter==='file'||filter==='dir') {
        if(!hub.ports.paths || !port.entityEnabled?.(filter==='dir'?'directory':'reference')) return rows;
        rows.push(...await composerPathRows(hub.ports.paths,ctx.root,token));
    } else if(filter==='session') {
        if(!port.entityEnabled?.('session')) return rows;
        for(const s of hub.ports.sessions(ctx,query).slice(0,8)) rows.push({name:s.label,desc:'会话',sessionId:s.id});
    } else if(Object.hasOwn(OBJECT_KINDS,filter) && port.entityEnabled?.(filter)) {
        for(const target of await hub.search(ctx,query.toLowerCase(),filter)) {
            rows.push({target,name:target.label||target.id,desc:OBJECT_KINDS[target.kind]});
        }
    }
    const next=hub.context(session);
    return hub===composerObjectHub() && next?.root===ctx.root && next.windowId===ctx.windowId?rows:[];
}
// 展开页和原地编辑没有主面板的命令浮层，沿用相同的前缀、对象候选和光标范围。
export function bindObjectCompletions(host:HTMLElement,session:()=>string,valid:()=>boolean,signal:AbortSignal,
    insertFile:(path:string,name:string,start:number,end:number)=>void) {
    const port=composerControl(host);
    let seq=0,timer:ReturnType<typeof setTimeout>|undefined,layer:AbortController|undefined;
    let buttons:HTMLButtonElement[]=[],index=0;
    function close() {
        seq++;clearTimeout(timer);buttons=[];index=0;
        const old=layer;layer=undefined;old?.abort();
    }
    function update() {
        close();
        const end=port.selectionEnd,rev=port.revision,id=session(),stamp=seq;
        const q=composerQueryAt(port.logicalText||'',end);
        const hub=composerObjectHub(),ctx=hub?.context(id);
        if(!q || !valid() || port.selectionStart!==end || !ctx) return;
        const live=()=>seq===stamp && valid() && host.isConnected && host.ownerDocument.activeElement===host && session()===id &&
            hub===composerObjectHub() && hub?.context(id)?.root===ctx.root && rev===port.revision && port.selectionStart===end && port.selectionEnd===end;
        const show=(rows:Row[])=>{
            if(!live() || !rows.length) return;
            const menu=el('div','ai-slash');
            Object.assign(menu.style,{position:'fixed',right:'auto',bottom:'auto',width:Math.min(440,window.innerWidth-20)+'px'});
            layer=new AbortController();
            layer.signal.addEventListener('abort',()=>menu.remove(),{once:true});
            for(const row of rows) {
                const button=createButton({appearance:'plain',className:'ai-slash-item ai-file-option',label:row.name});
                button.replaceChildren(el('span','',row.name),el('span','ai-slash-desc',row.desc));
                button.addEventListener('mousedown',e=>e.preventDefault());
                button.addEventListener('click',()=>{
                    if(!live()) return close();
                    close();
                    if(row.prefix) port.setRangeText(row.name,q.start,end,'end');
                    else if(row.target) port.insertObject?.(row.target,{anchor:q.start,focus:end});
                    else if(row.path) insertFile(row.path,row.name,q.start,end);
                    else if(row.directory || row.sessionId) {
                        port.setSelectionRange(q.start,end);
                        port.pastePlain?.(row.sessionId || (/\s/.test(row.name)?JSON.stringify(row.name):row.name));
                    }
                });
                buttons.push(button);menu.append(button);
            }
            buttons[0].classList.add('selected');document.body.append(menu);
            attachDismissibleLayer({id:newId('object-completion-'),kind:'popover',element:menu,anchor:host,outside:true,close},layer.signal);
            placePopover(menu,host,{placement:'top',gap:4});
        };
        if(!q.filter) return show(composerPrefixRows(host,q.query,!!hub?.ports.paths).filter(row=>row.name!=='@file:' || port.entityEnabled?.('reference')));
        timer=setTimeout(()=>{
            if(live()) void searchObjectRows(host,id,q).then(show,()=>{if(live()) composerObjectHub()?.ports.flash('引用搜索失败',true);});
        },120);
    }
    host.addEventListener('keydown',e=>{
        if(e.isComposing || e.keyCode===229 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        if(!buttons.length || !['ArrowDown','ArrowUp','Enter','Tab'].includes(e.key)) return;
        e.preventDefault();e.stopImmediatePropagation();
        if(e.key==='Enter'||e.key==='Tab') {if(!e.repeat) buttons[index].click();return;}
        buttons[index].classList.remove('selected');index=(index+(e.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length;
        buttons[index].classList.add('selected');buttons[index].scrollIntoView({block:'nearest'});
    },{signal,capture:true});
    host.addEventListener('blur',close,{signal});host.addEventListener('compositionstart',close,{signal});
    signal.addEventListener('abort',close,{once:true});
    return update;
}
