// @ts-check
// 只从不可变基础版重算。局部任务不修改已有共享来源。
// 新来源需与本轮已展示的行段匹配，人工批注永不进入模型输入。
import {dlmapFields,dlmapJson,parseDlmap,type DlmapDocument} from './document.ts'
import {dlmapBatch} from './operations.ts'
type Row=Record<string,any>
export function dlmapFence(text:string,change:boolean){
    const lines=text.trim().split(/\r?\n/)
    const open=lines[0].match(/^(`{3,})\s*(dlmap(?:-change)?)$/)
    if(!open||open[2]!== (change?'dlmap-change':'dlmap')||lines.at(-1)!==open[1]||
        lines.slice(1,-1).some(s=>s.includes(open[1]))) throw Error('请仅提交一个完整的候选围栏')
    return lines.slice(1,-1).join('\n')
}
export function dlmapCandidate(raw:string){
    const m=parseDlmap(raw)
    if(![...m.nodes,...m.edges].some(item=>item.basis==='source'&&item.refs.length))
        throw Error('建图需要至少一条直接源码依据')
    for(const o of [m,...m.nodes,...m.edges,...m.routes,...m.sources,...[...m.nodes,...m.edges].flatMap(n=>n.blocks||[])] as Row[]){
        if('locked' in o||'protectedFields' in o||'digest' in o||o.type==='note'||'extensions' in o)
            throw Error('候选不能设置保护、批注、扩展或摘要')
    }
    return m
}
export function dlmapChanges(base:DlmapDocument,raw:string,version:string,owner:string|{whole:true},selected?:Set<string>){
    const change=dlmapJson(raw)
    dlmapFields(change,'format version mapId baseVersion groups','reason','/')
    if(change.format!=='dlmap-change'||change.version!==1||change.mapId!==base.mapId||!version||
        change.baseVersion!==version||!Array.isArray(change.groups)||change.groups.length>20) throw Error('任务版本或变更格式无效')
    const seen=new Set<string>()
    let count=0
    const groups=change.groups as Row[]
    for(const group of groups){
        dlmapFields(group,'id reason evidence ops','','/groups')
        if(typeof group.id!=='string'||!/^[a-z][a-z0-9_-]{0,63}$/.test(group.id)||seen.has(group.id)||
            !Array.isArray(group.ops)||!group.ops.length||(count+=group.ops.length)>100||
            !Array.isArray(group.evidence)||group.evidence.length>500||new Set(group.evidence).size!==group.evidence.length||
            typeof group.reason!=='string'||!group.reason.trim())throw Error('变更组无效')
        seen.add(group.id)
    }
    if(selected&&[...selected].some(id=>!seen.has(id)))throw Error('未知变更组')
    const chosen=groups.filter(g=>!selected||selected.has(g.id))
    if(chosen.length>1)for(const group of chosen)dlmapBatch(base,[group],owner)
    return {...dlmapBatch(base,chosen,owner),groups}
}
