// dlmap-change 只在副本上执行白名单操作。作用域由调用者提供，模型无权扩大。
// 记录每组写入、移动、依赖与事实证据，最后再验证整个图。
import {dlmapFields,parseDlmap,serializeDlmap,type DlmapDocument} from './document.ts'
type Row=Record<string,any>
type Grant=string|{whole:true}
const tables={Node:'nodes',Edge:'edges',Route:'routes',Source:'sources'} as const
const updates={
    Map:'title summary question',Node:'title summary basis refs',Edge:'label when basis refs from to kind',
    Source:'root path start end symbol hint',Route:'title summary start steps',Block:'text caption ref spec alt'
}
function guardNew(o:Row,ids:Set<string>){
    if(!o||typeof o.id!=='string'||ids.has(o.id)||'digest' in o||'locked' in o||'protectedFields' in o||o.type==='note')
        throw Error('新增对象不得占用原 ID、预设保护、摘要或批注')
    ids.add(o.id)
}
function protectedItem(n:Row):boolean{
    return !!(n.locked||n.protectedFields?.length||n.blocks?.some((b:Row)=>b.type==='note'||b.locked))
}
function protectedBranch(base:DlmapDocument,id:string){
    const below=new Set([id])
    for(let i=0;i<16;i++)for(const n of base.nodes)if(below.has(n.parent))below.add(n.id)
    return base.nodes.some(n=>below.has(n.id)&&protectedItem(n))
}
function replaceFields(o:Row,op:Row,allowed:string,write:(k:string)=>void){
    const fields=op.changes
    dlmapFields(Object.fromEntries(Object.entries(fields||{}).filter(([,v])=>v!==null)),'',allowed,o.id||'/')
    if(!fields||typeof fields!=='object'||Array.isArray(fields)||!Object.keys(fields).length)throw Error('需要非空 changes')
    for(const [k,v] of Object.entries(fields)){
        if(!allowed.split(' ').includes(k))throw Error('禁止修改 '+k)
        write(k)
        if(v===null){
            if(!['symbol','hint','caption','when','summary'].includes(k))throw Error('不能清空 '+k)
            delete o[k]
        }else o[k]=v
    }
}
const all=(m:DlmapDocument)=>[...m.nodes,...m.edges]
const idsOf=(m:DlmapDocument)=>new Set([...all(m),...m.routes,...m.sources,...all(m).flatMap(n=>n.blocks||[])].map(o=>o.id as string))

export function dlmapBatch(base:DlmapDocument,groups:Row[],grant:Grant){
    const m=structuredClone(base),ids=idsOf(base)
    const whole=typeof grant==='object'&&grant?.whole===true
    const writes=new Map<string,string>(),reads=new Map<string,Set<string>>(),removed=new Map<string,string>()
    const evidence=new Set<string>(),facts=new Set<string>()
    if(!whole){
        const owner=all(base).find(n=>n.id===grant)
        if(!owner||owner.locked)throw Error('对象已锁定或不存在')
    }
    const sourcesChanged=new Set<string>()
    for(const group of groups){
        const touched=new Set<string>()
        const read=(id:string)=>{
            if(!id)return
            const used=reads.get(id)||new Set()
            used.add(group.id)
            reads.set(id,used)
        }
        const mark=(o:Row,field:string)=>{
            const id=o.id||'@map'
            if(o.locked||o.protectedFields?.includes(field.split('/')[0]))throw Error('对象或字段受保护 '+id+'/'+field)
            const k=id+'/'+field
            if(writes.has(k))throw Error('写入冲突 '+writes.get(k)+' / '+group.id+' · '+k)
            writes.set(k,group.id)
            read(id)
            touched.add(id)
        }
        function block(op:Row){
            const o=all(m).find(n=>n.id===op.owner)
            if(!o||(!whole&&op.owner!==grant))throw Error('块越出选择范围')
            const blocks:Row[]=o.blocks??=[]
            if(op.op==='addBlock'){
                dlmapFields(op,'op owner after block','',group.id)
                mark(o,'blocks/after/'+(op.after??'@first'))
                const at=op.after===null?-1:blocks.findIndex(b=>b.id===op.after)
                if(at<0&&op.after!==null)throw Error('无效插入位置')
                read(op.after)
                guardNew(op.block,ids)
                blocks.splice(at+1,0,structuredClone(op.block))
                return
            }
            const i=blocks.findIndex(b=>b.id===op.id),b=blocks[i]
            if(!b||b.locked||b.type==='note')throw Error('块不存在或受保护')
            read(b.id)
            if(op.op==='removeBlock'){
                if(!whole)throw Error('局部补充不能删除块')
                dlmapFields(op,'op owner id','',group.id)
                mark(o,'blocks/'+b.id)
                removed.set(b.id,group.id)
                blocks.splice(i,1)
                return
            }
            dlmapFields(op,'op owner id changes','',group.id)
            replaceFields(b,op,updates.Block,k=>mark(o,'blocks/'+b.id+'/'+k))
        }
        function operation(op:Row){
            if(typeof op?.op!=='string')throw Error('操作名无效')
            if(['addBlock','updateBlock','removeBlock'].includes(op.op))return block(op)
            if(op.op==='updateMap'&&whole){
                dlmapFields(op,'op changes','',group.id)
                replaceFields(m,op,updates.Map,k=>mark(m,k))
                return
            }
            const match=/^(add|update|move|remove)(Node|Edge|Source|Route)$/.exec(op.op)
            if(!match)throw Error('不支持的操作 '+op.op)
            const verb=match[1],kind=match[2] as keyof typeof tables
            const table=m[tables[kind]]
            if(verb==='add'){
                dlmapFields(op,'op value','',group.id)
                if(!whole&&kind!=='Source')throw Error('新增越出选择范围')
                const value=structuredClone(op.value)
                if(kind==='Node'&&m.nodes.some(n=>n.id===value.parent&&n.locked))throw Error('父节点已锁定')
                guardNew(value,ids)
                for(const b of value.blocks||[])guardNew(b,ids)
                table.push(value)
                mark(value,'@add')
                if(kind==='Source')sourcesChanged.add(value.id)
                return
            }
            const i=table.findIndex(n=>n.id===op.id),o=table[i]
            if(!o||o.locked||(!whole&&(op.id!==grant||verb!=='update')))throw Error('锁定、不存在或越出选择范围 '+op.id)
            if(verb==='remove'){
                dlmapFields(op,'op id','',group.id)
                if(protectedItem(o)||o.id===m.root||kind==='Node'&&protectedBranch(base,o.id))throw Error('不能删除根或受保护对象')
                mark(o,'@remove')
                removed.set(o.id,group.id)
                table.splice(i,1)
                return
            }
            if(verb==='move'){
                dlmapFields(op,'op id parent order','',group.id)
                if(kind!=='Node'||o.id===m.root||protectedBranch(base,o.id)||m.nodes.some(n=>n.locked&&[o.parent,op.parent].includes(n.id)))throw Error('不能移动根或受保护分支')
                mark(o,'parent');mark(o,'order')
                o.parent=op.parent;o.order=op.order
                return
            }
            dlmapFields(op,'op id changes','',group.id)
            if(kind==='Source'){
                const users=all(base).filter(u=>u.refs.includes(o.id))
                if(users.length>1||users.some(u=>protectedItem(u)))throw Error('共享或受保护来源，请新增来源')
                for(const u of users){read(u.id);touched.add(u.id)}
                delete o.digest
                sourcesChanged.add(o.id)
            }
            if(op.changes&&'refs' in op.changes&&(o.protectedFields?.includes('blocks')||o.blocks?.some((b:Row)=>b.locked&&b.type==='codeRef')))
                throw Error('引用块受保护')
            if(kind==='Edge'&&['from','to','kind'].some(k=>Object.hasOwn(op.changes,k))&&base.routes.some(r=>r.steps.includes(o.id)&&protectedItem(r)))
                throw Error('场景受保护')
            replaceFields(o,op,!whole&&kind==='Edge'?'label when basis refs':updates[kind],k=>mark(o,k))
        }
        try{
            for(const op of group.ops)operation(op)
            const items=all(m).filter(n=>touched.has(n.id))
            for(const n of [...items,...m.routes.filter(r=>touched.has(r.id))]){
                for(const id of [n.parent,n.from,n.to,n.start,...(n.steps||[]),...(n.refs||[])])read(id)
            }
            for(const id of group.evidence){
                if(!m.sources.some(s=>s.id===id))throw Error('不存在的依据 '+id)
                read(id);evidence.add(id)
            }
            for(const item of items){
                if(item.basis==='source'&&!item.refs.some((id:string)=>group.evidence.includes(id)))throw Error('缺少本组依据 '+item.id)
                for(const id of item.refs)facts.add(id)
            }
            if(!whole&&group.evidence.some((id:string)=>!items.some(n=>n.refs.includes(id))))throw Error('依据不属于所选项')
        }catch(e){throw Error('/groups/'+group.id+' · '+String(e))}
    }
    for(const [id,g] of removed)if([...reads.get(id)||[]].some(other=>other!==g))throw Error('删除与其他组依赖冲突 '+id)
    for(const id of sourcesChanged){
        if(!all(m).some(n=>n.refs.includes(id)))throw Error('来源未使用 '+id)
        evidence.add(id)
    }
    const map=parseDlmap(serializeDlmap(m))
    return {map,refs:map.sources.filter(s=>evidence.has(s.id)||facts.has(s.id))}
}
