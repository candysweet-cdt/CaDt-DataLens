// 隔离的只读建图请求。只发送用户预览过的行段，不提供工具或会话历史。
// 原始流只存在内存里，永不进入聊天 Markdown 和活卡管线。
import {applyOutboundPrivacy} from '../security/ai-privacy-gateway.ts'
import {readPrivacyOwner} from '../../core/ai-settings/privacy-policy.ts'
import {newId} from '../../core/id.ts'
import {dlmapKey} from '../../core/dlmap/storage.ts'
import {resolveWorkspacePathBinding} from '../core/ai-workspace-paths.ts'
import {trackAuxRequest,handleAuxUsageStreamEvent} from '../usage/ai-aux-usage.ts'

type DlmapTaskDeps={
    session:()=>any, root:(s:any)=>string, skills:(force:boolean,s:any)=>Promise<any[]>,
    config:(s:any)=>any, allowed:(s:any)=>boolean, backend:any
    authorize:(ctx:any,tool:string,path:string,options:any)=>Promise<any>
}
export function createDlmapTask(deps:DlmapTaskDeps){
    const jobs=new Map<string,(event:string,data:any)=>void>()
    async function prepare(workspace:string){
        const session=deps.session()
        const cfg=deps.config(session)
        if(!cfg?.model||!deps.backend.AISendChat)throw Error('请先配置 AI 模型')
        if(session?.planMode||!deps.allowed(session))throw Error('当前会话仅可调查或缺少读取权限')
        const signature=(c:any)=>JSON.stringify([c?.model,c?.baseUrl,c?.apiKey,c?.provider,c?.profileId])
        const initial=signature(cfg)
        const valid=()=>!session?.planMode&&deps.allowed(session)&&deps.session()===session&&dlmapKey(deps.root(session)||'')===dlmapKey(workspace)&&signature(deps.config(session))===initial
        if(!valid())throw Error('当前会话与工作区不一致')
        const skill=(await deps.skills(true,session)).find(s=>s.name==='dlmap')
        if(!skill?.content||skill.disabled||skill.source!=='builtin'||skill.requiredTools?.some((t:string)=>t!=='read_file'))
            throw Error('内置 dlmap 不可用，当前来源 '+(skill?.source||'缺失')+'，可手动导入')
        async function check(root:string,path:string,scan=false){
            if(!valid())throw Error('工作区或模型已切换，请重新取证')
            let target=workspace.replace(/[\\/]+$/,'')+(path?'/'+path:'')
            if(root!=='main'){
                const bound=resolveWorkspacePathBinding(workspace,root+'::'+path,scan?'directory':'file')
                if(bound.code!=='OK'||bound.binding.isMajor||bound.binding.alias!==root||bound.binding.relativePath!==path)
                    throw Error('成员根或相对路径无效')
                target=bound.binding.absolutePath
            }
            const access=await deps.authorize({session},scan?'search_text':'read_file',target,{scanRoot:scan,metadataOnly:true})
            if(!valid()||!access?.ok||dlmapKey(access.path||'')!==dlmapKey(target))
                throw Error('当前会话没有此范围的读取授权，请先在 AI 面板授权或更换范围')
        }
        return {model:cfg.model,check,valid,async run(input:string,signal:AbortSignal){
            if(!valid()||signal.aborted)throw Error('任务已失效')
            const msgs=[{role:'system',content:skill.content},{role:'user',content:input}]
            const sent=applyOutboundPrivacy(msgs,{session,source:'dlmap'},readPrivacyOwner(cfg)).messages
            if(sent.at(-1)?.content!==input)throw Error('隐私处理改变了证据，请缩小范围后重试')
            const id=newId('dlmap-')
            trackAuxRequest({id,sessionId:session?.id,kind:'dlmap',model:cfg.model,provider:cfg.provider,accountId:cfg.profileId})
            return new Promise<string>((resolve,reject)=>{
                let raw=''
                const abort=()=>finish('建图已取消')
                const timer=setTimeout(()=>finish('建图超时'),180000)
                function finish(reason?:string){
                    if(!jobs.delete(id))return
                    clearTimeout(timer)
                    signal.removeEventListener('abort',abort)
                    if(reason){
                        handleAuxUsageStreamEvent(deps.backend,'ai-error',{id})
                        Promise.resolve(deps.backend.AIStop?.(id)).catch(console.warn)
                        reject(Error(reason))
                    }else if(!valid())reject(Error('工作区或模型已切换'))
                    else resolve(raw)
                }
                signal.addEventListener('abort',abort,{once:true})
                jobs.set(id,(name,data)=>{
                    if(name==='ai-chunk')raw+=data.delta||''
                    if(raw.length>2097152||name==='ai-toolcall')finish('超出建图任务范围')
                    if(name==='ai-error')finish(data.message||'请求失败')
                    if(name==='ai-done')finish(data.cancelled||['length','stopped','cancelled','content_filter','tool_calls'].includes(data.finishReason)||!raw.trim()?'输出不完整':undefined)
                })
                Promise.resolve().then(()=>jobs.has(id)&&deps.backend.AISendChat(id,cfg,sent,[],0)).catch(e=>finish(String(e)))
            })
        }}
    }
    return {prepare,deliver(name:string,payload:any){
        const job=jobs.get(payload?.id)
        job?.(name,payload)
        return !!job
    }}
}
