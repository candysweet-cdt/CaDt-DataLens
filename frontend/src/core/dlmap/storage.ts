// @ts-check
// 受管图的工作区定位与重绑定。每次访问都核对数据根。
// 文件名来自目录或宿主，引用路径不参与目标解析。
import {workspaceDataRoot,workspaceDataRootCached,workspaceDataRootForWrite} from '../workspace/workspace-profile-path.ts'
import {newId} from '../id.ts'
import {workspaceProfileForPath} from '../workspace/workspace-profile-registry.ts'
import {kvGetJson} from '../kv-store.ts'
import {parseDlmap,type DlmapDocument} from './document.ts'
export class DlmapConflict extends Error{
    latest:Record<string,any>
    constructor(latest:Record<string,any>){
        super('磁盘版已变化，请核对并合并')
        this.latest=latest
    }
}
export function dlmapKey(path:string){return path.replace(/\\/g,'/').toLowerCase()}
export function dlmapPath(root:string,name:string){
    if(!/^[^\\/:*?"<>|]+\.dlmap$/i.test(name))throw Error('无效图文件名')
    return root.replace(/[\\/]+$/,'')+(root.includes('\\')?'\\maps\\':'/maps/')+name
}
export function dlmapSlug(title:string){
    const clean=Array.from(title.replace(/[\x00-\x1f\\/:*?"<>|]/g,'-').trim()).slice(0,64).join('').replace(/[ .]+$/,'')
    return (clean&&!/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(clean)?clean:'map-'+newId())+'.dlmap'
}
export function blankDlmap(title:string):DlmapDocument{
    return {format:'dlmap',version:1,mapId:newId('map-'),title,question:title,summary:title,root:'topic',
        nodes:[{id:'topic',title,summary:title,parent:null,order:0,basis:'group',refs:[],blocks:[]}],edges:[],sources:[],routes:[]}
}
export async function dlmapStore(backend:any,workspace:string,write=false){
    if(!workspace||!backend.WorkspaceDataRoots||!backend.WorkspaceMap)throw Error('需要主窗口工作区')
    const root=await (write?workspaceDataRootForWrite(backend,workspace):workspaceDataRoot(backend,workspace,{fresh:true}))
    const roots=workspaceDataRootCached(workspace)
    if(!root||!roots||roots.detached||dlmapKey(roots.projectRoot)!==dlmapKey(workspace))throw Error('工作区已改变')
    const identity=[workspace,root,roots.workspaceId,roots.revision].join('|')
    const request=async(action:string,name='',fields:Record<string,any>={})=>{
        const {workspaceId,revision}=roots
        const bound=()=>{
            if(!fields.alias||fields.alias==='main')return ''
            const profile=workspaceProfileForPath(workspace)
            const member=profile?.roots.find(m=>m.alias===fields.alias&&m.id!==profile.major)
            if(!member||profile?.id!==workspaceId||profile?.revision!==revision)throw Error('成员根已失效，请核对工作区')
            return member.id
        }
        const rootId=bound()
        const value=await backend.WorkspaceMap({...fields,workspace,workspaceId,root,rootId,revision,action,name})
        if(bound()!==rootId)throw Error('成员根已变更')
        return value
    }
    async function publish(name:string,text:string,version?:string){
        if(!write||version==='')throw Error('缺少写入授权或版本')
        parseDlmap(text)
        try{
            const result=await request(version?'save':'create',name,{text,version})
            if(!result?.ok||!result.version)throw Error('未收到完整的保存回执')
            return result
        }catch(error){
            // IPC 可能在写入完成后断开。只回读，不以空版本重试。
            let saved
            try{saved=await request('open',name)}catch{throw error}
            if(saved?.version&&saved.content===text&&!saved.hasBom&&saved.eol==='lf')
                return {ok:true,version:saved.version,mtime:saved.mtime,reconciled:true}
            if(version&&saved?.version&&saved.version!==version)throw new DlmapConflict(saved)
            throw error
        }
    }
    return {identity,root,workspaceId:roots.workspaceId,revision:roots.revision,request,publish,path:(name:string)=>dlmapPath(root,name)}
}
function linked(workspace:string,path:string){
    const paths=kvGetJson('dlmap.links.'+workspace,[])
    const key=dlmapKey(path)
    return !!workspace&&/^(?:[a-z]:\/|\/[^/]).+\.dlmap$/.test(key)&&!key.split('/').some(p=>p==='.'||p==='..'||p==='.cadt')&&
        Array.isArray(paths)&&paths.some(p=>typeof p==='string'&&dlmapKey(p)===key)
}
// 共享图只能写回在本机明确关联的那个路径。没有创建、无版本写入或冲突覆盖分支。
export async function dlmapTarget(backend:any,workspace:string,path:string){
    const store=await dlmapStore(backend,workspace,true)
    const name=path.split(/[\\/]/).pop()!
    if(dlmapKey(store.path(name))===dlmapKey(path))return {
        read:()=>store.request('open',name),
        save:(text:string,version:string)=>{
            if(!version)throw Error('缺少版本')
            return store.publish(name,text,version)
        },
    }
    if(!linked(workspace,path))throw Error('请明确关联到此工作区，或先创建副本')
    const read=()=>backend.OpenFile(path,'utf-8')
    const save=async(text:string,version:string)=>{
        if(!linked(workspace,path)||!version?.startsWith('v1:'))throw Error('关联已解除或缺少文件版本')
        parseDlmap(text)
        let failure:unknown
        try{
            const result=await backend.SaveFileChecked(path,text,'lf',false,'utf-8',version)
            if(!result?.ok||!result.version)failure=Error('共享图写入未确认')
        }catch(e){failure=e}
        const current=await read()
        if(current.version&&current.content===text&&!current.hasBom&&current.eol==='lf')
            return {ok:true,mtime:current.mtime,version:current.version,reconciled:!!failure}
        if(current.version&&current.version!==version)throw new DlmapConflict(current)
        throw failure||Error('写入后回读不一致')
    }
    return {read,save}
}
export function dlmapLocator(doc:any,workspace:string){
    const roots=workspaceDataRootCached(workspace)
    const root=roots?.workspaceDataRoot
    const name=doc.path?.split(/[\\/]/).pop()
    if(!root||!name||doc.format?.id!=='dlmap')return
    try{
        const shared=dlmapKey(doc.path)!==dlmapKey(dlmapPath(root,name))
        if(shared&&!linked(workspace,doc.path))return
        const mapId=parseDlmap(doc.savedText).mapId
        // 后台页可能尚未挂载。仅沿用本工作区、同一张图的待恢复位置。
        const pending=doc.mapPending
        const view=doc.mapPosition?.()??(pending?.workspace===workspace&&pending.mapId===mapId?pending:undefined)
        return {name,shared,mapId,workspaceId:roots.workspaceId,view}
    }catch{return undefined} // 损坏的图不能作为自动恢复依据
}
export async function restoreDlmapPaths(sess:any,backend:any){
    if(!sess.maps||!sess.workspace)return sess
    const result=structuredClone(sess)
    const remap=new Map<string,string>()
    for(const [old,loc] of Object.entries<any>(sess.maps)){
        remap.set(old,'')
        try{
            const store=await dlmapStore(backend,sess.workspace)
            if(loc.workspaceId && loc.workspaceId!==workspaceDataRootCached(sess.workspace)?.workspaceId)continue
            if(loc.shared&&!linked(sess.workspace,old))continue
            const path=loc.shared?old:store.path(loc.name)
            const data=loc.shared?await backend.OpenFile(path,'utf-8'):await store.request('open',loc.name)
            if(parseDlmap(data.content).mapId===loc.mapId)remap.set(old,path)
        }catch(e){console.warn('逻辑图未恢复',e)}
    }
    const path=(p:string)=>remap.get(p)??p
    for(const group of result.groups){
        group.paths=group.paths.map(path).filter(Boolean)
        group.active=path(group.active)
    }
    result.current=path(result.current)
    result.maps=Object.fromEntries([...remap].filter(([,p])=>p).map(([old,p])=>[p,sess.maps[old]]))
    return result
}
