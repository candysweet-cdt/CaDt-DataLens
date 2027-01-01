// 跨文件复核只提出候选。改绑前再读用户实际看到的行段，
// 多个对象共用依据时只分离当前对象，保留其他对象与批注。
import {el} from '../../core/dom.ts'
import {newId} from '../../core/id.ts'
import {createInput} from '../../core/ui/public.ts'
import {dlmapButton as btn} from '../../core/render/dlmap-review.ts'
import {dlmapCode} from '../../core/render/dlmap-block.ts'
import type {DlmapDocument} from '../../core/dlmap/document.ts'

type Row=Record<string,any>
export function bindDlmapEvidence(next:DlmapDocument,item:Row,id:string,value:Row){
    const source=next.sources.find(s=>s.id===id)
    if(!source||!item?.refs.includes(id)||item.locked||item.protectedFields?.includes('refs')||
        item.blocks?.some((b:Row)=>b.ref===id&&b.locked))throw Error('引用已失效或受保护')
    const updated={path:value.path,start:value.start,end:value.end,digest:value.digest}
    if(![...next.nodes,...next.edges].some(n=>n.id!==item.id&&n.refs.includes(id))){
        Object.assign(source,updated)
        return
    }
    if(item.protectedFields?.includes('blocks')&&item.blocks?.some((b:Row)=>b.ref===id))throw Error('引用块已受保护')
    const copy={...source,...updated,id:newId('proof-')}
    next.sources.push(copy)
    item.refs=item.refs.map((v:string)=>v===id?copy.id:v)
    for(const b of item.blocks||[])if(b.ref===id)b.ref=copy.id
}

type Lookup=(action:string,path:string,fields:Row)=>Promise<Row>
export function dlmapRelocation(host:HTMLElement,s:Row,users:string,lookup:Lookup,apply:(data:Row)=>void){
    const dir=createInput({placeholder:'限定子目录，留空搜索当前根'}).control
    const direct=createInput({placeholder:'或指定新位置，如 src/new.ts:1-20'}).control
    const results=el('div'),error=el('div','dm-error')
    const path=(h:Row)=>(s.root==='main'?'':s.root+'::')+h.path+':'+h.start+'–'+h.end
    const prompt=el('div','dm-relocate')
    let epoch=0
    async function run(fn:(id:number)=>Promise<void>){
        const id=++epoch
        error.textContent=''
        try{await fn(id)}catch(e){
            if(id!==epoch)return
            if(!results.childElementCount)results.replaceChildren()
            error.textContent=String(e)
        }
    }
    const ready=(id:number)=>epoch===id&&host.contains(prompt)
    async function read(hit:Row){
        const {start,end}=hit
        const data=await lookup('excerpt',hit.path,{alias:s.root,start,end})
        if(data.start!==start||data.end!==end||!data.digest)throw Error('候选行段已失效')
        return {...data,path:hit.path} as Row
    }
    async function preview(hit:Row,id:number,exact:boolean){
        const data=await read(hit)
        if(!ready(id))return
        if(exact&&data.digest!==s.digest)throw Error('检索后文件已变化，请重新查找')
        const equal=data.digest===s.digest
        const confirm=btn('确认改绑本项',()=>run(async key=>{
            const current=await read(data)
            if(!ready(key))return
            if(current.digest!==data.digest||current.text!==data.text)throw Error('源码已变化，请重新核对')
            apply(current)
        }),'check')
        results.replaceChildren(el('strong','','新位置 · '+path(data)),
            el('p','',equal?'引用片段一致':s.digest?'片段内容已变化，请逐行核对':'旧位置无摘要，请核对完整片段'),
            dlmapCode(data.path,data.text),confirm)
    }
    async function search(id:number){
        results.replaceChildren('正在本地查找…')
        const value=await lookup('locate',dir.value.trim(),{alias:s.root,text:s.path,digest:s.digest,start:s.start,end:s.end})
        if(!ready(id))return
        const hits=value.ranges.filter((h:Row)=>h.path!==s.path||h.start!==s.start)
        results.replaceChildren(el('p','',hits.length+' 个匹配位置 · 已检查 '+value.scanned+' 个文件'+(value.limited?' · 仅覆盖部分范围，请缩小目录':'')))
        for(const hit of hits)results.append(btn(path(hit),()=>run(k=>preview(hit,k,true)),'eye'))
    }
    dir.oninput=direct.oninput=()=>{epoch++;results.replaceChildren();error.textContent=''}
    prompt.append(el('small','','原位置 · '+path(s)),el('p','','关联对象 · '+users+'。仅更改当前项。'))
    if(s.digest)prompt.append(dir,btn('查找相同片段',()=>run(search),'search'))
    prompt.append(direct,btn('核对新位置',()=>run(async id=>{
        const match=direct.value.trim().match(/^([^:]+):(\d+)-(\d+)$/)
        if(!match)throw Error('请填写当前根内的相对路径和行段')
        await preview({path:match[1],start:Number(match[2]),end:Number(match[3])},id,false)
    }),'eye'),results,error)
    host.replaceChildren(prompt)
}
