// @ts-check
// dlmap v1 读写边界。展示顺序独立于文件顺序。
// 先扫描 JSON token，避免重复键在反序列化时静默丢失。
import {validWorkspaceAlias} from '../workspace/workspace-profile-path.ts'
type Row = Record<string, any>
export type DlmapDocument = {
    format:'dlmap', version:1, mapId:string, title:string, question:string, summary:string, root:string,
    nodes:Row[], edges:Row[], routes:Row[], sources:Row[], protectedFields?:string[], extensions?:Row
}
function check(ok: unknown, at: string, why: string) {
    if (!ok) throw Error(at+' · '+why)
}
export function dlmapJson(raw:string):Row {
    check(new TextEncoder().encode(raw).length<=2097152,'/','超过 2 MiB，请拆分主题')
    const text=raw.replace(/^\uFEFF/,'')
    let depth=0
    for(const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]|-?\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?/g)){
        if(token==='{'||token==='[') check(++depth<=48,'/','嵌套过深')
        else if(token==='}'||token===']') depth--
        else if(!token.startsWith('"')) check(Number.isFinite(Number(token)),'/','数字溢出')
    }
    const obj=JSON.parse(text)
    const keys:Set<string>[]=[]
    for(const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)){
        if(token==='{') keys.push(new Set())
        else if(token==='}') keys.pop()
        else if(token.endsWith(':')){
            const name=JSON.parse(token.slice(0,-1))
            check(!keys.at(-1)?.has(name),'/'+name,'重复字段')
            keys.at(-1)?.add(name)
        }
    }
    check(record(obj),'/','需要 JSON 对象')
    return obj
}
const record=(o:any)=>o && typeof o==='object' && !Array.isArray(o)
const validId=(v:any)=>typeof v==='string' && /^[a-z][a-z0-9_-]{0,63}$/.test(v)
const nonempty=(v:any)=>typeof v==='string' && v.trim().length>0
function list(v:any,max:number,path:string):any[]{
    check(Array.isArray(v)&&v.length<=max,path,'需要数组，最多 '+max+' 项')
    return v
}
export function dlmapFields(o:Row,required:string,optional:string,path:string){
    check(record(o),path,'需要对象')
    const allowed=new Set((required+' '+optional).split(' ').filter(Boolean))
    for(const k of required.split(' ').filter(Boolean)) check(Object.hasOwn(o,k),path+'/'+k,'缺少字段')
    for(const k of Object.keys(o)) check(allowed.has(k),path+'/'+k,'未知字段')
    for(const k of ['title','summary','question','text','symbol','hint','when','caption','alt','label'])
        if(k in o) check(nonempty(o[k]),path+'/'+k,'需要非空文字')
    if('locked' in o) check(typeof o.locked==='boolean',path,'锁定值无效')
}
function protect(o:Row,allowed:string,path:string){
    if(!('protectedFields' in o))return
    const fields=list(o.protectedFields,16,path)
    check(new Set(fields).size===fields.length&&fields.every(k=>allowed.split(' ').includes(k)),path,'保护字段无效')
}
export function parseDlmap(raw:string):DlmapDocument{
    const m=dlmapJson(raw) as DlmapDocument
    check(m.format==='dlmap'&&m.version===1&&validId(m.mapId),'/','不支持的格式、版本或图 ID')
    dlmapFields(m,'format version mapId title question summary root nodes edges sources routes','extensions protectedFields','/')
    protect(m,'title question summary','/')
    if('extensions' in m)check(record(m.extensions)&&Object.keys(m.extensions!).every(k=>/^[\w-]+[.:][\w.-]+$/.test(k)),'/extensions','需要命名空间')
    const ids=new Set(), nodes=new Map<string,Row>(), edges=new Map<string,Row>(), sources=new Set()
    function identity(o:Row,p:string){
        check(validId(o?.id)&&!ids.has(o.id),p,'ID 无效或重复 '+o?.id)
        ids.add(o.id)
        return p+' ('+o.id+')'
    }
    list(m.sources,500,'/sources').forEach((s,i)=>{
        const p=identity(s,'/sources/'+i)
        dlmapFields(s,'id root path start end','symbol hint digest',p)
        check(nonempty(s.root)&&validWorkspaceAlias(s.root)&&s.root===s.root.trim()&&nonempty(s.path)&&s.path.split('/').every((part:string)=>part&&!/[\\:*?"<>|\x00-\x1f]|[. ]$/.test(part)&&!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)),p,'非法相对路径')
        check(Number.isSafeInteger(s.start)&&Number.isSafeInteger(s.end)&&s.start>=1&&s.end>=s.start,p,'行段无效')
        if('digest' in s)check(typeof s.digest==='string'&&/^sha256:[a-f0-9]{64}$/.test(s.digest),p,'摘要无效')
        sources.add(s.id)
    })
    function content(o:Row,p:string,node:boolean){
        const refs=list(o.refs,500,p)
        check(new Set(refs).size===refs.length&&refs.every(r=>sources.has(r)),p,'来源重复或缺失')
        check(o.basis==='source'?refs.length:o.basis==='inferred'||(node&&o.basis==='group'),p,'依据不足或类型错误')
        list('blocks' in o?o.blocks:[],32,p).forEach((b,i)=>{
            const q=identity(b,p+'/blocks/'+i)
            const pair=new Map([['note','text'],['markdown','text'],['codeRef','ref'],['mermaid','text alt'],['svg','text alt'],['html','text alt'],['graph','spec alt'],['echarts','spec alt']]).get(b.type)
            check(pair,q,'未知块')
            dlmapFields(b,'id type '+pair,b.type==='codeRef'?'caption locked':'locked',q)
            if(b.type==='codeRef')check(refs.includes(b.ref),q,'引用不属于此对象')
            if('spec' in b)check(record(b.spec),q,'需要图表对象')
            check(new TextEncoder().encode(JSON.stringify(b)).length<=65536,q,'块超过 64 KiB')
        })
    }
    list(m.nodes,150,'/nodes').forEach((n,i)=>{
        const p=identity(n,'/nodes/'+i)
        dlmapFields(n,'id parent order title summary basis refs blocks','locked protectedFields',p)
        protect(n,'parent order title summary basis refs blocks',p)
        check(Number.isSafeInteger(n.order)&&n.order>=0&&(n.id===m.root?n.parent===null:validId(n.parent)),p,'父节点或排序无效')
        content(n,p,true)
        nodes.set(n.id,n)
    })
    check(nodes.has(m.root),'/root','根缺失')
    for(const n of nodes.values()){
        let item=n
        for(let depth=1;item.parent;depth++){
            const parent=nodes.get(item.parent)
            check(parent&&depth<16,'/nodes/'+n.id,'父链断开、成环或超过 16 层')
            item=parent!
        }
    }
    list(m.edges,300,'/edges').forEach((e,i)=>{
        const p=identity(e,'/edges/'+i)
        dlmapFields(e,'id from to kind label basis refs','when blocks locked protectedFields',p)
        protect(e,'from to kind label basis refs when blocks',p)
        check(nodes.has(e.from)&&nodes.has(e.to)&&'calls reads writes emits depends next fallback verifies related'.split(' ').includes(e.kind),p,'端点或关系类型无效')
        content(e,p,false)
        edges.set(e.id,e)
    })
    list(m.routes,64,'/routes').forEach((r,i)=>{
        const p=identity(r,'/routes/'+i)
        dlmapFields(r,'id title start steps','summary locked protectedFields',p)
        protect(r,'title start steps summary',p)
        let current=r.start
        check(list(r.steps,128,p).length,p,'路径为空')
        r.steps.forEach((id:string,j:number)=>{
            const edge=edges.get(id)
            check(edge&&edge.from===current&&!['depends','related'].includes(edge.kind),p+'/steps/'+j,'路径不连续，预期从 '+current+' 出发')
            current=edge!.to
        })
    })
    return m
}
export function serializeDlmap(m:DlmapDocument){
    const raw=JSON.stringify(m,null,2)+'\n'
    parseDlmap(raw)
    return raw
}
