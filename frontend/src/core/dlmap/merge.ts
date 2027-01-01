// 以对象 ID 和字段为单位比较基础版、编辑副本与最新磁盘版。
// 顺序独立于内容，来源的路径、行号和摘要作为整体，避免拼出不存在的依据。
import {parseDlmap,serializeDlmap,type DlmapDocument} from './document.ts'
type Row=Record<string,any>
type Choice='local'|'disk'
type Conflict={path:string,base:unknown,local:unknown,disk:unknown}

function equal(a:any,b:any):boolean{
    if(a===b)return true
    if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false
    return Object.keys(a).length===Object.keys(b).length&&Object.keys(a).every(k=>Object.hasOwn(b,k)&&equal(a[k],b[k]))
}

export function dlmapMerge(base:DlmapDocument,local:DlmapDocument,disk:DlmapDocument,choices=new Map<string,Choice>()){
    if(base.mapId!==local.mapId||base.mapId!==disk.mapId)throw Error('图标识已变化，不能合并，请创建副本')
    const conflicts:Conflict[]=[]
    function resolve(path:string,b:any,l:any,d:any){
        conflicts.push({path,base:b,local:l,disk:d})
        return choices.get(path)==='disk'?d:l
    }
    function scalar(path:string,b:any,l:any,d:any){
        if(equal(l,d)||equal(b,d))return l
        if(equal(b,l))return d
        return resolve(path,b,l,d)
    }
    function collection(path:string,original:Row[],edited:Row[],saved:Row[]){
        const index=(arr:Row[])=>new Map(arr.map(o=>[o.id,o]))
        const [b,l,d]=[original,edited,saved].map(index)
        const items=new Map<string,Row>()
        for(const id of new Set([...b.keys(),...l.keys(),...d.keys()])){
            const key=path+'/'+id
            const x=b.get(id),y=l.get(id),z=d.get(id)
            const item=x&&y&&z&&path!=='/sources'?fields(key,x,y,z):scalar(key,x,y,z)
            if(item)items.set(id,item)
        }
        const common=(m:Map<string,Row>)=>[...m.keys()].filter(id=>items.has(id)&&b.has(id)&&l.has(id)&&d.has(id))
        const order:string[]=scalar(path+'/@order',common(b),common(l),common(d)).slice()
        // Insert concurrent additions after the closest surviving predecessor.
        for(const side of [d,l]){
            let at=0
            for(const id of side.keys()){
                if(!items.has(id))continue
                const pos=order.indexOf(id)
                if(pos===-1)order.splice(at++,0,id)
                else at=pos+1
            }
        }
        return order.map(id=>items.get(id)!)
    }
    function fields(path:string,b:Row,l:Row,d:Row){
        const out:Row={}
        if(path&&((!b.locked&&l.locked&&!equal(b,d))||(!b.locked&&d.locked&&!equal(b,l)))&&!equal(l,d))
            return resolve(path,b,l,d)
        for(const key of new Set([...Object.keys(b),...Object.keys(l),...Object.keys(d)])){
            const name=path+'/'+key
            let value
            if((!path&&['edges','nodes','routes','sources'].includes(key))||key==='blocks'){
                value=collection(name,b[key]||[],l[key]||[],d[key]||[])
                if(!value.length&&(!l[key]||!d[key])&&path)value=undefined
            }else if(key==='protectedFields'&&l[key]&&d[key]&&(b[key]||[]).every((k:string)=>l[key].includes(k)&&d[key].includes(k))){
                value=[...new Set([...l[key],...d[key]])]
            }else if(!equal(l[key],d[key])&&!b.protectedFields?.includes(key)&&
                (l.protectedFields?.includes(key)&&!equal(b[key],d[key])||d.protectedFields?.includes(key)&&!equal(b[key],l[key]))){
                value=resolve(name,b[key],l[key],d[key])
            }else value=scalar(name,b[key],l[key],d[key])
            if(value!==undefined)out[key]=value
        }
        return out
    }
    const candidate=fields('',base,local,disk) as DlmapDocument
    const unresolved=conflicts.filter(c=>!choices.has(c.path))
    let map:DlmapDocument|undefined,diagnostic=''
    if(!unresolved.length){
        try{map=parseDlmap(serializeDlmap(candidate))}catch(e){diagnostic=String(e)}
    }
    return {conflicts,unresolved,map,diagnostic}
}
