// 协议样本与技能正文使用同一验证入口。
// 不依赖工作区被忽略的方案文件。
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {parseDlmap,serializeDlmap} from '../../src/core/dlmap/document.ts'
import {dlmapCandidate,dlmapChanges,dlmapFence} from '../../src/core/dlmap/review.ts'
const read=(p:string)=>readFileSync(new URL('../../../docs/skills/dlmap/'+p,import.meta.url),'utf8')
const raw=read('examples/compact.dlmap')
import {dlmapMerge} from '../../src/core/dlmap/merge.ts'
test('三方合并按稳定 ID 合入独立说明与批注，不受文件排序影响',()=>{
    const b=parseDlmap(raw),l=structuredClone(b),d=structuredClone(b)
    l.nodes[3].blocks.push({id:'local',type:'note',text:'人工批注'})
    d.nodes[3].blocks.push({id:'remote',type:'note',text:'另一条批注'})
    l.nodes[3].title='本地'
    d.nodes[3].summary='磁盘'
    d.nodes.reverse()
    const merged=dlmapMerge(b,l,d)
    assert.deepEqual(merged.unresolved,[])
    const item=merged.map!.nodes.find(n=>n.id==='verify')!
    assert.equal(item.title,'本地')
    assert.equal(item.summary,'磁盘')
    assert.deepEqual(item.blocks.slice(-2).map((b:any)=>b.id).sort(),['local','remote'])
    assert.deepEqual(b,parseDlmap(raw))
    assert.deepEqual(merged.map!.nodes.map(n=>n.id),d.nodes.map(n=>n.id))
})
test('双方改同字段、删除与修改、锁与改写、证据行号冲突必须显式解决',()=>{
    const b=parseDlmap(raw),l=structuredClone(b),d=structuredClone(b)
    l.nodes[3].title='本地'
    d.nodes[3].title='另一版'
    l.nodes[3].blocks[0].caption='修订'
    d.nodes[3].blocks.shift()
    d.nodes[2].locked=true
    l.nodes[2].summary='改写'
    l.sources[0].start--
    d.sources[0].end++
    const review=dlmapMerge(b,l,d)
    assert.equal(review.map,undefined)
    assert.equal(review.unresolved.length,4)
    const resolved=dlmapMerge(b,l,d,new Map(review.conflicts.map(c=>[c.path,'disk' as const])))
    assert.deepEqual(resolved.map,d)
    d.mapId='other'
    assert.throws(()=>dlmapMerge(b,l,d))
})
test('独立改动合并后的父环禁止应用',()=>{
    const b=parseDlmap(raw),l=structuredClone(b),d=structuredClone(b)
    l.nodes[2].parent='verify'
    d.nodes[3].parent='submit'
    const combined=dlmapMerge(b,l,d)
    assert.equal(combined.map,undefined)
    assert.match(combined.diagnostic,/成环/)
})
test('内置图均可独立往返，源码区间存在且场景可追踪',()=>{
    for(const filename of ['compact','compact-full','scroll']){
        const m=parseDlmap(read('examples/'+filename+'.dlmap'))
        assert.deepEqual(parseDlmap(serializeDlmap(m)),m)
        assert.ok(m.routes.length>0)
        for(const source of m.sources){
            const text=readFileSync(new URL('../../../'+source.path,import.meta.url),'utf8').split(/\r?\n/)
            assert.ok(source.end<=text.length,source.path)
            assert.ok(text.slice(source.start-1,source.end).join('').trim())
        }
    }
})
const change=read('references/maintenance.md').split('```json')[1].split('```')[0]
test('结构维护限定整图授权、每组独立、合并后再次查环并禁止覆盖人工内容',()=>{
    const base=parseDlmap(raw)
    const group=(id:string,ops:any[],evidence:string[]=[])=>({id,ops,evidence,reason:'核对'})
    const run=(groups:any[],grant:string|{whole:true}={whole:true})=>dlmapChanges(base,JSON.stringify({
        format:'dlmap-change',version:1,mapId:base.mapId,baseVersion:'v',groups,
    }),'v',grant).map
    const branch=group('branch',[
        {op:'addNode',value:{id:'extra',title:'附录',summary:'额外资料',order:2,parent:'front',blocks:[],refs:[],basis:'group'}},
        {op:'addEdge',value:{id:'next-step',from:'verify',to:'extra',kind:'next',label:'继续',basis:'inferred',refs:[],when:'待核对'}},
        {op:'addRoute',value:{id:'extended',title:'阅读附录',start:'verify',steps:['next-step']}},
        {op:'updateMap',changes:{summary:'补充附录'}},
    ])
    assert.throws(()=>run([branch],'verify'))
    const result=run([branch])
    assert.equal(result.routes.at(-1)?.id,'extended')
    assert.equal(result.summary,'补充附录')
    const left=group('left',[{op:'moveNode',id:'submit',parent:'verify',order:1}],['flow'])
    const right=group('right',[{op:'moveNode',id:'verify',parent:'submit',order:1}],['test'])
    assert.equal(run([left]).nodes[2].parent,'verify')
    assert.equal(run([right]).nodes[3].parent,'submit')
    assert.throws(()=>run([left,right]),/成环/)
    assert.throws(()=>run([branch,group('another',[{op:'updateNode',id:'extra',changes:{summary:'覆盖'}}])]))
    assert.throws(()=>run([group('remove',[{op:'removeNode',id:'verify'}])]))
    const update=group('source',[{op:'updateSource',id:'flow',changes:{start:749}}],['flow'])
    assert.equal(run([update]).sources[0].start,749)
    base.nodes[2].locked=true
    assert.throws(()=>run([update]))
    assert.throws(()=>run([left]))
    base.nodes[3].blocks.push({id:'human',type:'note',text:'人工'})
    assert.throws(()=>run([group('drop',[{op:'removeBlock',id:'human',owner:'verify'}],['test'])]))
})
test('增量删除必须显式解除依赖，不允许借重建复用 ID',()=>{
    const base=parseDlmap(raw)
    const ops:any[]=[{op:'removeRoute',id:'receipt'},{op:'removeEdge',id:'lost'}]
    const run=()=>dlmapChanges(base,JSON.stringify({format:'dlmap-change',version:1,mapId:base.mapId,baseVersion:'v',
        groups:[{id:'remove',reason:'删除路线',evidence:[],ops}]}),'v',{whole:true})
    assert.equal(run().map.edges.length,1)
    ops.push({op:'addEdge',value:base.edges[1]})
    assert.throws(run,/原 ID/)
    assert.equal(base.routes.length,1)
})
test('技能正文自足，候选必须完整且唯一',()=>{
    const [doc,patch]=read('SKILL.md').match(/```dlmap[^]*?```/g)!
    const m=dlmapCandidate(dlmapFence(doc,false))
    assert.equal(dlmapChanges(m,dlmapFence(patch,true),'review-1','submit').map.nodes[0].blocks.length,2)
    for(const v of [doc+doc,doc.slice(0,-1),'> '+doc])assert.throws(()=>dlmapFence(v,false))
})
test('回执丢失样例往返与局部更新保留人工内容',()=>{
    const m=parseDlmap(raw)
    m.extensions={'example.local':{x:1}}
    const n=m.nodes[3]
    n.protectedFields=['title']
    n.blocks.push({type:'note',id:'mine',text:'复查'})
    const updated=dlmapChanges(m,change,'review-17','verify').map
    assert.deepEqual(parseDlmap(serializeDlmap(updated)),updated)
    assert.equal(updated.nodes[3].blocks.at(-1).id,'mine')
    assert.equal(n.blocks.length,4)
    assert.deepEqual(updated.edges,m.edges)
    assert.throws(()=>dlmapChanges(m,change,'review-18','verify'))
    assert.throws(()=>dlmapChanges(m,change,'review-17','submit'))
    n.locked=true
    assert.throws(()=>dlmapChanges(m,change,'review-17','verify'))
})
test('拒绝重名、越界、父环、非连续路径、悬空引用和未来版本',()=>{
    for(const [a,b] of [['"version"','"ver\\u0073ion":1,"version"'],['"version": 1','"version": 2'],['"parent": "front"','"parent": "submit"'],['"save", "lost"','"lost", "save"'],['frontend/','../'],['"ref": "test"','"ref": "missing"'],['"start": 1252','"start": 1280']])
        assert.throws(()=>parseDlmap(raw.replace(a,b)),a)
})
