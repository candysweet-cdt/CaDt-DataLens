// composer-object-host.ts：窗口组合根只传真实会话与既有宿主能力。
// 补全只查当前工作区的有限元数据，不加载归档消息；后台请求不回退到活动输入框。
import {aiJoinPath} from '../core/ai-path.ts';
import {composerControl} from '../../core/text/composer-editor.ts';
import {composerDisplayPolicy,type ComposerDisplaySettings} from '../../core/ai-settings/composer-display.ts';
import {installComposerObjects,ObjectRegistry} from '../../core/ai-settings/composer-objects.ts';
import {fsPathEquals} from '../../core/path-key.ts';
import {isArchived,isWorkspaceEligibleSession} from '../session/ai-session-scope.ts';
import {persistentObjects,type PersistentObjectDeps} from './composer-persistent-objects.ts';
import {runtimeObjects} from './composer-runtime-objects.ts';

type Ports=PersistentObjectDeps & Parameters<typeof runtimeObjects>[0] & {
    backend:Pick<import('../../types/backend.d.ts').Backend,'FindFiles'>;
    settings:ComposerDisplaySettings; input:()=>HTMLElement|null; current:()=>any; list:()=>any[];
    root:(s:any)=>string; show:()=>void;flash:(message:string,error?:boolean)=>void;
    menu:ConstructorParameters<typeof ObjectRegistry>[0]['menu']|null;
};
export function wireComposerObjects(p:Ports) {
    const registry=new ObjectRegistry({
        context:id=>{
            const s=id?p.sessionById(id):p.current();
            if(!s?.id || (id && s.id!==id) || isArchived(s) || !s.workspace || s.noWorkspace || s.sideChatMode==='ask') return;
            const root=p.root(s);
            if(!root || !fsPathEquals(root,s.workspace)) return;
            return {sessionId:s.id,root,windowId:p.windowId()};
        },
        paths:{findFiles:async(root,pattern)=>await p.backend.FindFiles(root,pattern,16) as {files?:{name:string;path:string;dir:string}[];directories?:string[]},joinPath:aiJoinPath},
        enabled:kind=>composerDisplayPolicy(p.settings).enabled(kind),
        sessions:(ctx,q)=>p.list().slice(0,256).filter(s=>isWorkspaceEligibleSession(s) && !isArchived(s) && fsPathEquals(s.workspace,ctx.root) &&
            [s.id,s.title].some(value=>String(value||'').toLowerCase().includes(q.toLowerCase())))
            .sort((a,b)=>Number(b.id===ctx.sessionId)-Number(a.id===ctx.sessionId) || (b.updatedAt||0)-(a.updatedAt||0))
            .slice(0,8).map(s=>({id:s.id,label:s.title||s.id})),
        insert:target=>{
            const id=p.current()?.id;
            p.show();const input=p.input();
            if(!input || !id || p.current()?.id!==id) return false;
            input.focus();return !!composerControl(input).insertObject?.(target);
        },
        flash:p.flash,menu:(...args)=>p.menu?.(...args),
    },[...persistentObjects(p),...runtimeObjects(p)]);
    return installComposerObjects(registry);
}
