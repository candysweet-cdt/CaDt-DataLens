// 有路径的逻辑图专用视图。没有隐藏 Ace，候选、编辑副本、磁盘版分离。
// 读源码仅由用户点击触发，切换视图不改变文件。
import {el} from '../../core/dom.ts'
import {newId} from '../../core/id.ts'
import {legacyPathKey} from '../../core/path-key.ts'
import {workspaceProfileForPath} from '../../core/workspace/workspace-profile-registry.ts'
import {isDocReadOnly} from '../../core/readonly.ts'
import {createInput,createTextarea,createSelect} from '../../core/ui/public.ts'
import {dlmapButton as btn,dlmapReview} from '../../core/render/dlmap-review.ts'
import {dlmapBlock,dlmapCode} from '../../core/render/dlmap-block.ts'
import {parseDlmap,serializeDlmap,type DlmapDocument} from '../../core/dlmap/document.ts'
import {DlmapConflict,dlmapTarget,dlmapSlug,dlmapStore} from '../../core/dlmap/storage.ts'
import {dlmapMerge} from '../../core/dlmap/merge.ts'
import {bindDlmapEvidence,dlmapRelocation} from './dlmap-relocate.ts'
import {drawDlmapFlow} from './dlmap-flow.ts'


type Row=Record<string,any>
export function mountDlmap(doc:any,deps:any,sync:(d:any)=>void){
    const pane=doc.pane=el('div','jsoneditor-pane dm-pane')
    const workspace=deps.workspaceFolder
    const live=()=>!disposed&&doc.pane===pane&&workspace===deps.workspaceFolder
    const writable=()=>live()&&!isDocReadOnly(doc,deps.settings)
    let m:DlmapDocument
    try{m=parseDlmap(doc.savedText)}catch(e){
        pane.append(el('h3','','只读原文 · '+String(e)),el('pre','',doc.savedText))
        return
    }
    const bar=el('div','dm-bar'),intro=el('div','dm-intro'),body=el('div','dm-body')
    const canvas=el('div','dm-canvas'),detail=el('div','dm-detail'),review=el('div','dm-review')
    const status=el('div','dm-status')
    pane.append(bar,intro,body,status)
    body.append(canvas,detail,review)
    const undo:DlmapDocument[]=[],redo:DlmapDocument[]=[]
    const folded=new Set<string>(),positions=new Map<string,[number,number]>()
    const checks=new Map<string,string>()
    const proofs=new WeakMap<DlmapDocument,Array<()=>Promise<void>>>()
    let selected=m.root,mode='结构',route='',focus='',query='',zoom=1,revision=0,step=0
    let binding='',disposed=false,stop:(()=>void)|undefined
    const all=()=>[...m.nodes,...m.edges]
    const find=(id:string)=>all().find(n=>n.id===id)||m.nodes.find(n=>n.id===m.root)!
    const children=(parent:string)=>m.nodes.filter(n=>n.parent===parent).sort((a,b)=>a.order-b.order||a.id.localeCompare(b.id))
    const reading=()=>m.routes.find(r=>r.id===route)
    const remember=()=>{if(live())deps.scheduleSessionSave?.()}
    const scroll=trackDlmapScroll(canvas,detail,remember)
    doc.mapDetach=scroll.read
    doc.mapReattach=scroll.resume
    const position=()=>({mapId:m.mapId,workspace,selected,mode,route,step,focus,zoom,...scroll.read(),
        folded:[...folded],positions:[...positions],ancestors:mapAncestors(m,selected)})
    doc.mapPosition=position
    doc.mapRestore=(p:Row)=>{
        if(!p||p.mapId!==m.mapId||p.workspace!==workspace||!live())return false
        if(JSON.stringify(p)===JSON.stringify(position()))return true
        selected=all().some(n=>n.id===p.selected)?p.selected:mapFallback(m,p.ancestors)
        if(selected!==p.selected)status.textContent='原条目已移除，已返回仍存在的上级'
        restoreLayout(p,m,folded,positions)
        mode=['结构','流程','导读','原文'].includes(p.mode)?p.mode:'结构'
        route=m.routes.some(r=>r.id===p.route)?p.route:''
        step=Number.isInteger(p.step)&&p.step>=0&&p.step<=128?p.step:0
        focus=m.nodes.some(n=>n.id===p.focus)?p.focus:''
        zoom=Number.isFinite(p.zoom)?Math.max(.5,Math.min(2,p.zoom)):1
        render()
        scroll.restore(p)
        return true
    }
    doc.tabUnmount=()=>{
        disposed=true
        scroll.dispose()
        stop?.()
        doc.mapReview=doc.mapMerging=false
        checks.clear()
        delete doc.mapDetach
        delete doc.mapReattach
        delete doc.mapSourceSignal
    }
    const message=(e:unknown)=>{status.textContent=String(e)}
    doc.mapSourceSignal=sourceSignals({live,workspace,checks,message,pane,map:()=>m,all})
    function dirty(value:boolean){
        doc.dirty=value
        if(doc===deps.file)deps.setDirty(value)
        sync(doc)
    }
    function apply(next:DlmapDocument,history=true){
        if(!writable())throw Error('图已只读或工作区已变更')
        const text=serializeDlmap(next)
        if(history)proofs.set(next,[...(proofs.get(m)||[])])
        if(history){undo.push(m);if(undo.length>20)undo.shift();redo.length=0}
        m=next
        doc.editRevision=++revision
        dirty(text!==doc.savedText)
        render()
    }
    function edit(fn:MapEdit,owner=selected){
        try{
            const next=structuredClone(m)
            const item=[...next.nodes,...next.edges].find(n=>n.id===owner)!
            fn(item,next)
            apply(next)
        }catch(e){message(e)}
    }
    function history(back:boolean){
        if(!writable()||doc.mapReview)return
        const source=back?undo:redo
        if(!source.length)return
        ;(back?redo:undo).push(m)
        apply(source.pop()!,false)
    }
    pane.tabIndex=0
    pane.onkeydown=e=>{
        if((e.target as HTMLElement).closest('input,textarea,[contenteditable]'))return
        if(e.ctrlKey&&['z','y'].includes(e.key)){
            e.preventDefault();e.stopPropagation();history(e.key==='z'&&!e.shiftKey)
        }
    }
    const io=()=>({doc,deps,workspace,proofs,writable,message,dirty,live,m,revision:()=>revision})
    let saving=false
    doc.mapSave=async()=>{
        if(saving||doc.mapMerging)return false
        saving=true
        const rev=revision
        try{return await saveMap(io())}
        catch(e){
            if(!(e instanceof DlmapConflict)||!writable()||rev!==revision||doc.mapReview){
                message(doc.mapReview?'请先结束审阅，再保存并合并':String(e))
                return false
            }
            try{mergeReview(review,io(),e.latest,apply)}catch(err){message(err)}
            return false
        }finally{saving=false}
    }
    async function lookup(s:Row,action:string,path:string,fields:Row){
        if(!live()||disposed||!m.sources.includes(s))throw Error('工作区或引用已改变')
        const store=await dlmapStore(deps.backend,workspace)
        if(binding&&binding!==store.identity)throw Error('根已改变，请重新打开图')
        binding=store.identity
        if(!live()||!m.sources.includes(s))throw Error('引用已失效')
        const value=await store.request(action,path,fields)
        if(!live()||disposed||!m.sources.includes(s))throw Error('引用已失效')
        return value
    }
    async function excerpt(s:Row){
        const value=await lookup(s,'excerpt',s.path,{alias:s.root,start:s.start,end:s.end,digest:s.digest||''})
        checks.set(s.id,!s.digest?'未建立基线':value.digest===s.digest?(value.start===s.start?'片段一致':'位置变化 · '+value.start+'–'+value.end):'内容变化 · 待核对')
        return value
    }
    const jump=sourceJump({deps,workspace,live,excerpt})
    function select(id:string,index?:number){
        if(index!=null)step=index
        selected=id
        detail.scrollTop=0
        render()
    }
    function startReview(n:Row,whole=false){
        if(doc.mapReview)return
        const rev=revision
        doc.mapReview=true
        review.replaceChildren()
        const close=()=>{stop?.();review.replaceChildren();doc.mapReview=false}
        stop=dlmapReview(review,{base:m,owner:n,whole,workspace,backend:deps.backend,prepare:deps.aiPanel?.prepareDlmap,
            current:()=>live()&&revision===rev&&!disposed,apply:async (next,verify)=>{apply(next);proofs.get(next)!.push(verify);close()},cancel:close})
    }
    function render(){
        scroll.cancel()
        remember()
        const n=find(selected)
        selected=n.id
        const {article,controls}=mapArticles({m,checks,lookup,excerpt,jump,all,writable,edit,message,find,select,detail,startReview,children})
        const {branch,flow}=mapCanvas({m,checks,selected,step,positions,folded,zoom:()=>zoom,find,reading,children,article,select,render,focusOn:id=>{focus=id;render()}})
        bar.replaceChildren()
        for(const v of ['结构','流程','导读','原文']){
            const b=btn(v,()=>{mode=v;render()})
            b.classList.toggle('chosen',mode===v);bar.append(b)
        }
        const search=createInput({placeholder:'搜图内…',value:query}).control
        search.onkeydown=e=>{
            if(e.key!=='Enter')return
            query=search.value
            const hits=all().filter(o=>JSON.stringify([o,m.sources.filter(s=>o.refs.includes(s.id))]).toLowerCase().includes(query.toLowerCase()))
            if(!hits.length){message('未找到');return}
            const hit=hits[(hits.indexOf(n)+1)%hits.length]
            folded.clear();focus='';mode=hit.title?'结构':'流程';route='';select(hit.id)
            canvas.querySelector('.chosen')?.scrollIntoView({block:'nearest'})
        }
        bar.append(search,btn('检查引用',()=>deps.openConfirmDialog(
            '仅在本机核对 '+workspace+' 下以下来源，成员根使用当前别名。\n'+m.sources.map(s=>s.root+'::'+s.path).join('\n'),async()=>{
            for(const s of m.sources){
                if(!live()||disposed)return
                try{await excerpt(s)}catch(e){checks.set(s.id,'待核对 · '+String(e))}
            }
            message(m.sources.map(s=>s.path+' · '+checks.get(s.id)).join('\n'))
            render()
        },'核对','读取源码')),btn('撤销',()=>history(true)),btn('重做',()=>history(false)),btn('保存',()=>deps.file===doc&&deps.save()))
        if(writable())bar.append(btn('创建副本',()=>deps.openConfirmDialog('复制到当前工作区，不含批注和扩展。',()=>copyMap(io()).catch(message),'确认创建','项目逻辑图')))
        intro.replaceChildren(el('strong','',m.title),el('span','',m.summary))
        if(m.routes.length)intro.append(btn('全部关系',()=>{route='';render()}))
        for(const r of m.routes){
            const b=btn(r.title,()=>{route=r.id;mode='流程';step=0;select(r.start)})
            b.classList.toggle('chosen',route===r.id);intro.append(b)
        }
        canvas.replaceChildren()
        detail.replaceChildren()
        detail.hidden=mode==='原文'||mode==='导读'
        if(mode==='原文'){canvas.append(el('pre','',doc.dirty?serializeDlmap(m):doc.savedText));return}
        if(mode==='导读'){
            if(reading())flow(canvas,true)
            else{
                function visit(item:Row){canvas.append(article(item));children(item.id).forEach(visit)}
                visit(find(focus||m.root))
            }
            return
        }
        const layer=el('div','dm-world')
        layer.style.zoom=String(zoom)
        canvas.append(layer)
        if(mode==='结构')layer.append(branch(find(focus||m.root)))
        else flow(layer,false)
        const scaleButton=btn(Math.round(zoom*100)+'%',()=>rescale(1))
        scaleButton.classList.add('dm-scale')
        bar.append(btn('−',()=>rescale(Math.max(.5,zoom-.1))),scaleButton,
            btn('+',()=>rescale(Math.min(2,zoom+.1))),btn('聚焦',()=>{focus=n.from||n.id;mode='结构';render()}),
            btn('全图',()=>{positions.clear();focus='';folded.clear();render()}))
        detail.append(article(n))
        for(const e of m.edges.filter(e=>e.from===n.id||e.to===n.id))
            detail.append(btn(find(e.from).title+' → '+e.label+' → '+find(e.to).title,()=>select(e.id)))
        if(writable())controls(n)
    }
    function rescale(v:number){
        zoom=v
        remember()
        const world=canvas.querySelector<HTMLElement>('.dm-world'),label=bar.querySelector('.dm-scale')
        if(world)world.style.zoom=String(v)
        if(label)label.textContent=Math.round(zoom*100)+'%'
    }
    bindCanvas(canvas,()=>mode,()=>zoom,rescale)
    if(!doc.mapRestore(doc.mapPending))render()
    delete doc.mapPending
}

// 后台标签和会话恢复中的面板可能还没有尺寸。此时 scrollTo 会被忽略，
// 也不能让一次途中的会话保存把等待恢复的坐标改成零。
function trackDlmapScroll(canvas:HTMLElement,detail:HTMLElement,remember:()=>void){
    type Offset={x:number,y:number,detail:number}
    let pending:Offset|undefined
    let observed:ResizeObserver|undefined
    const current=()=>({x:canvas.scrollLeft,y:canvas.scrollTop,detail:detail.scrollTop})
    let last=current()
    const visible=()=>canvas.isConnected&&canvas.clientHeight>0
    function read(){
        if(pending)return pending
        if(visible())last=current()
        return last
    }
    function cancel(){
        observed?.disconnect()
        observed=undefined
        pending=undefined
    }
    function apply(){
        if(!pending||!visible())return
        const offset=pending
        cancel()
        canvas.scrollTo(offset.x,offset.y)
        detail.scrollTop=offset.detail
        last=current()
    }
    function restore(p:Row){
        cancel()
        const valid=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)?v:0
        pending={x:valid(p.x),y:valid(p.y),detail:valid(p.detail)}
        if(visible())apply()
        else{
            observed=new ResizeObserver(apply)
            observed.observe(canvas)
        }
    }
    function onScroll(){
        if(pending||!visible())return
        last=current()
        remember()
    }
    canvas.addEventListener('scroll',onScroll)
    detail.addEventListener('scroll',onScroll)
    return {read,restore,cancel,resume:()=>restore(pending??last),dispose(){
        cancel()
        canvas.removeEventListener('scroll',onScroll)
        detail.removeEventListener('scroll',onScroll)
    }}
}

function mapAncestors(m:DlmapDocument,id:string){
    let current=m.edges.find(e=>e.id===id)?.from||m.nodes.find(n=>n.id===id)?.parent
    const parents:string[]=[]
    while(current&&parents.length<16){
        parents.push(current)
        current=m.nodes.find(n=>n.id===current)?.parent
    }
    return parents
}
function mapFallback(m:DlmapDocument,ancestors:unknown){
    if(Array.isArray(ancestors))return ancestors.slice(0,16).find(id=>m.nodes.some(n=>n.id===id))||m.root
    return m.root
}
function restoreLayout(p:Row,m:DlmapDocument,folded:Set<string>,positions:Map<string,[number,number]>){
    const ids=new Set(m.nodes.map(n=>n.id))
    if(Array.isArray(p.folded)){
        folded.clear()
        for(const id of p.folded.slice(0,150))if(ids.has(id))folded.add(id)
    }
    if(Array.isArray(p.positions)){
        positions.clear()
        for(const entry of p.positions.slice(0,300)){
            if(!Array.isArray(entry)||typeof entry[0]!=='string'||!ids.has(entry[0].replace(/^flow:/,'')))continue
            const offset=entry[1]
            if(Array.isArray(offset)&&offset.length===2&&offset.every(n=>Number.isFinite(n)&&Math.abs(n)<=100000))
                positions.set(entry[0],[offset[0],offset[1]])
        }
    }
}

function bindCanvas(canvas:HTMLElement,mode:()=>string,scale:()=>number,resize:(v:number)=>void){
    const enabled=()=>mode()==='流程'||mode()==='结构'
    canvas.onpointerdown=e=>{
        if(!enabled()||e.button!==0||(e.target as Element).closest('button,.dm-card'))return
        const x=canvas.scrollLeft,y=canvas.scrollTop
        canvas.setPointerCapture(e.pointerId)
        canvas.onpointermove=p=>canvas.scrollTo(x+e.clientX-p.clientX,y+e.clientY-p.clientY)
        canvas.onlostpointercapture=()=>canvas.onpointermove=null
    }
    canvas.onwheel=e=>{
        if(!enabled()||!e.ctrlKey)return
        e.preventDefault()
        const rect=canvas.getBoundingClientRect(),x=e.clientX-rect.left,y=e.clientY-rect.top
        const next=Math.min(2,Math.max(.5,scale()*Math.exp(-e.deltaY/500)))
        const ratio=next/scale(),left=canvas.scrollLeft,top=canvas.scrollTop
        resize(next)
        canvas.scrollTo((x+left)*ratio-x,(y+top)*ratio-y)
    }
}
type MapEdit=(o:Row,next:DlmapDocument)=>void
type Common={m:DlmapDocument,checks:Map<string,string>,find:(id:string)=>Row,select:(id:string,i?:number)=>void,children:(id:string)=>Row[]}
function mapArticles({m,checks,lookup,excerpt,jump,all,writable,edit,message,find,select,detail,startReview,children}: Common & {
    lookup:(s:Row,action:string,path:string,fields:Row)=>Promise<Row>,
    excerpt:(s:Row)=>Promise<Row>,jump:(s:Row)=>Promise<void>,all:()=>Row[],writable:()=>boolean,edit:(fn:MapEdit,id?:string)=>void,
    message:(e:unknown)=>void,detail:HTMLElement,startReview:(n:Row,whole?:boolean)=>void
}){
    function evidence(id:string,caption=''){
        const s=m.sources.find(n=>n.id===id)!
        const row=el('div','dm-source'),preview=el('div')
        row.dataset.ref=id
        row.classList.toggle('dm-stale',checks.get(id)?.includes('待核对'))
        const label=(s.root==='main'?'':s.root+'::')+s.path+':'+s.start+'–'+s.end
        const users=all().filter(o=>o.refs.includes(id))
        const routes=m.routes.filter(r=>users.some(u=>r.start===u.id||r.steps.includes(u.id)||r.steps.some((id:string)=>find(id).to===u.id)))
        const affected=[...users,...routes].map(n=>n.title||n.label).join('、')
        const bind=(value:Row)=>{
            if(!row.isConnected||!writable())throw Error('图已变化，请重新选择引用')
            const owner=row.closest<HTMLElement>('[data-owner]')!.dataset.owner!
            edit((item,next)=>bindDlmapEvidence(next,item,id,value),owner)
        }
        if(caption)row.append(el('strong','',caption))
        row.append(el('div','',label),btn('查看依据',async()=>{
            try{
                const data=await excerpt(s)
                row.classList.toggle('dm-stale',checks.get(id)?.includes('待核对'))
                preview.replaceChildren(el('small','',checks.get(id)+' · '+affected),
                    dlmapCode(s.path,data.text.split('\n').slice(0,40).join('\n')))
                if(data.text.split('\n').length>40)preview.append(btn('展开全部',()=>preview.querySelector('pre')!.textContent=data.text))
                if(writable())preview.append(btn('确认本项依据',async()=>{
                    try{
                        const current=await excerpt(s)
                        if(current.start!==data.start||current.digest!==data.digest||!m.sources.includes(s))throw Error('依据已变更')
                        bind({...data,path:s.path})
                    }catch(e){message(e)}
                }))
            }catch(e){preview.textContent=String(e)}
        }))
        row.append(btn(s.root==='main'?'打开源码':'只读查看源码',()=>jump(s).catch(message)))
        if(writable())row.append(btn('查找改名文件',()=>dlmapRelocation(preview,s,affected,
            (action,path,fields)=>lookup(s,action,path,fields),bind)))
        row.append(preview)
        return row
    }
    function article(n:Row){
        const a=el('article')
        a.dataset.owner=n.id
        a.append(el('small','',n.basis==='inferred'?'推断':n.basis==='group'?'结构分组':'源码依据 · '+n.refs.length),
            el('h2','',n.title||n.label),el('p','',n.summary||n.when||''))
        if(n.from)a.append(btn('起点 · '+find(n.from).title,()=>select(n.from)),btn('终点 · '+find(n.to).title,()=>select(n.to)))
        const shown=new Set()
        for(const b of n.blocks||[]){
            if(b.type==='codeRef'){a.append(evidence(b.ref,b.caption));shown.add(b.ref)}
            else a.append(dlmapBlock(b))
        }
        for(const id of n.refs)if(!shown.has(id))a.append(evidence(id))
        return a
    }
    function controls(n:Row){
        const note=createTextarea({rows:3,placeholder:'我的批注'}).control
        const title=createInput({value:n.title||n.label}).control
        const summary=createTextarea({rows:3,value:n.summary||n.when||'',placeholder:n.title?'摘要':'条件'}).control
        detail.append(title,summary,btn('保存说明到编辑副本',()=>edit(item=>{
            const fields=item.title?{title:title.value,summary:summary.value}:{label:title.value,when:summary.value}
            for(const [key,value] of Object.entries(fields))if(value&&item[key]!==value){
                item[key]=value
                item.protectedFields=[...new Set([...(item.protectedFields||[]),key])]
            }
        })),btn(n.locked?'解除固定':'固定内容',()=>edit(item=>item.locked=!item.locked)),
            note,btn('添加批注',()=>edit(item=>(item.blocks??=[]).push({id:newId('note-'),type:'note',text:note.value}))),
            btn('用 AI 补充此项',()=>{
                startReview(n)
            }))
        const authoring=mapAuthoring(m,n,edit)
        if(n.id===m.root)authoring.append(btn('AI 维护整图 · 可提议移动与删除',()=>startReview(n,true),'sparkles'))
        detail.append(authoring)
        if(n.title){
            const child=createInput({placeholder:'子节点标题'}).control
            detail.append(child,btn('添加子节点',()=>edit((item,next)=>{
                next.nodes.push({id:newId('item-'),title:child.value,summary:child.value,parent:item.id,order:children(item.id).length,basis:'group',blocks:[],refs:[]})
            })))
        }
    }
    return {article,controls}
}
function mapCanvas({m,checks,selected,step,positions,folded,zoom,find,reading,children,article,select,render,focusOn}:Common & {
    selected:string,step:number,positions:Map<string,[number,number]>,folded:Set<string>,zoom:()=>number,reading:()=>Row|undefined,
    article:(o:Row)=>HTMLElement,render:()=>void,focusOn:(id:string)=>void
}){
    function card(n:Row,inFlow=false){
        const node=el('div','dm-card'+(selected===n.id?' chosen':''))
        const kids=children(n.id)
        const label=btn(n.title,()=>select(n.id))
        if(!inFlow&&kids.length)node.append(btn(folded.has(n.id)?'▸':'▾',()=>{
            if(!folded.delete(n.id))folded.add(n.id)
            render()
        }))
        node.append(label,el('p','',n.summary),el('small','',(n.basis==='inferred'?'推断 · ':'')+kids.length+' 子项 · '+n.refs.length+' 依据'))
        if(n.refs.some((r:string)=>checks.get(r)?.includes('待核对')))node.append(' · 待核对')
        node.ondblclick=()=>{focusOn(n.id)}
        if(inFlow)return node
        const [x,y]=positions.get(n.id)||[0,0]
        node.style.translate=x+'px '+y+'px'
        node.onpointerdown=e=>{
            if((e.target as HTMLElement).closest('button'))return
            node.setPointerCapture(e.pointerId)
            node.onpointermove=p=>{
                const a=x+(p.clientX-e.clientX)/zoom(),b=y+(p.clientY-e.clientY)/zoom()
                positions.set(n.id,[a,b]);node.style.translate=a+'px '+b+'px'
            }
            node.onlostpointercapture=()=>node.onpointermove=null
        }
        return node
    }
    function branch(n:Row):HTMLElement{
        const wrap=el('div','dm-branch')
        wrap.append(card(n))
        const kids=children(n.id)
        if(kids.length&&!folded.has(n.id)){
            const group=el('div','dm-kids')
            for(const k of kids)group.append(branch(k))
            wrap.append(group)
        }
        return wrap
    }
    function flow(host:HTMLElement,guide:boolean){
        const r=reading()
        if(!r&&!m.edges.length)host.append('尚未描述执行顺序')
        const edges:Row[]=r?r.steps.map(find):m.edges
        if(!guide){
            if(edges.length)drawDlmapFlow(host,{owner:m,edges,selected,step,zoom,offsets:positions,card:id=>card(find(id),true),select})
            return
        }
        if(r)host.append(article(find(r.start)))
        const visited=new Set<string>(r?[r.start]:[])
        edges.forEach((edge,i)=>{
            const line=btn('↓ '+(i+1)+' · '+edge.label+(edge.when?' · '+edge.when:'')+(edge.basis==='inferred'?'（推断）':''),()=>{
                select(edge.id,i)
            })
            line.classList.toggle('chosen',selected===edge.id&&step===i)
            host.append(line)
            if(!visited.has(edge.id))host.append(article(edge))
            if(visited.has(edge.to))host.append(btn('返回 · '+find(edge.to).title,()=>host.querySelector('[data-owner="'+edge.to+'"]')?.scrollIntoView()))
            else host.append(article(find(edge.to)))
            visited.add(edge.id);visited.add(edge.to)
        })
    }
    return {branch,flow}
}

function mapAuthoring(m:DlmapDocument,n:Row,edit:(fn:MapEdit)=>void){
    const box=el('details')
    box.append(el('summary','','图文、依据和流程'))
    const source=createInput({placeholder:'main::src/app.ts:10-40'}).control
    const text=createTextarea({rows:3,placeholder:'导读 Markdown'}).control
    box.append(text,btn('插入说明',()=>edit(item=>{
        ;(item.blocks??=[]).push({type:'markdown',text:text.value,id:newId('md-'),locked:true})
    })),source,btn('添加源码依据',()=>edit((item,next)=>{
        const matched=source.value.trim().match(/^(?:([^:/\\]+)::)?([^:]+):(\d+)-(\d+)$/)
        if(!matched)throw Error('请填写相对路径和起止行号')
        const [,root='main',path,a,b]=matched
        const id=newId('source-')
        next.sources.push({id,root,path,start:Number(a),end:Number(b)})
        item.refs.push(id)
        item.basis='source'
        ;(item.blocks??=[]).push({id:newId('code-'),type:'codeRef',ref:id,locked:true})
        item.protectedFields=[...new Set([...(item.protectedFields||[]),'refs'])]
    })))
    if(n.title){
        const target=createSelect({title:'目标节点',options:m.nodes.map(o=>({label:o.title,value:o.id}))})
        const label=createInput({placeholder:'关系说明'}).control
        const condition=createInput({placeholder:'条件或推断理由'}).control
        box.append(target.element,label,condition,btn('添加关系',()=>edit((item,next)=>{
            next.edges.push({id:newId('edge-'),from:item.id,to:target.control.value,kind:'next',label:label.value,when:condition.value,basis:'inferred',refs:[],locked:true})
        })))
    }else{
        const title=createInput({placeholder:'新场景名称'}).control
        box.append(title,btn('从这一步创建场景',()=>edit((edge,next)=>{
            next.routes.push({id:newId('route-'),title:title.value,start:edge.from,steps:[edge.id],locked:true})
        })))
        for(const r of m.routes.filter(r=>m.edges.find(e=>e.id===r.steps.at(-1))?.to===n.from)){
            box.append(btn('追加到 '+r.title,()=>edit((edge,next)=>next.routes.find(x=>x.id===r.id)!.steps.push(edge.id))))
        }
    }
    return box
}
type MapIO={doc:any,deps:any,m:DlmapDocument,workspace:string,proofs:WeakMap<DlmapDocument,Array<()=>Promise<void>>>,writable:()=>boolean,live:()=>boolean,message:(e:unknown)=>void,dirty:(value:boolean)=>void,revision:()=>number}
async function saveMap(ctx:MapIO){
    const {doc,deps,m,workspace,proofs,writable,message,dirty,revision}=ctx
        try{
            if(!writable()||!doc.diskVersion)throw Error('图只读或缺少磁盘版本')
            if(!doc.dirty)return true
            const version=doc.diskVersion,text=serializeDlmap(m),rev=revision()
            for(const verify of proofs.get(m)||[])await verify()
            const path=doc.path
            const target=await dlmapTarget(deps.backend,workspace,path)
            if(!writable()||doc.path!==path||revision()!==rev||doc.diskVersion!==version)throw Error('文档已变化，请重新保存')
            const result=await target.save(text,version)
            if(!result.ok||!result.version)throw Error('保存未确认，请重新核对磁盘版本')
            if(rev===revision())proofs.delete(m)
            doc.savedText=doc.content=text
            doc.diskVersion=result.version
            doc.diskMtime=result.mtime
            doc.staleOnDisk=false
            dirty(rev!==revision())
            message((result.reconciled?'回读确认内容一致 · ':'已保存 · ')+doc.path)
            return true
        }catch(e){
            if(e instanceof DlmapConflict)throw e
            message(e);deps.flash('保存失败，编辑副本已保留 · '+String(e),true);return false
        }
    }
function mergeReview(host:HTMLElement,ctx:MapIO,latest:Row,apply:(m:DlmapDocument)=>void){
    const {doc,m,workspace,deps,revision,writable,message}=ctx
    const rev=revision(),version=doc.diskVersion
    const base=parseDlmap(doc.savedText),disk=parseDlmap(latest.content)
    const choices=new Map<string,'disk'|'local'>()
    const calculate=()=>dlmapMerge(base,m,disk,choices)
    const initial=calculate()
    const output=el('div'),error=el('div','dm-error')
    doc.mapReview=doc.mapMerging=true
    const close=()=>{host.replaceChildren();doc.mapReview=doc.mapMerging=false}
    host.replaceChildren(el('strong','','磁盘有新版本 · 三方合并'),el('p','','独立改动已汇入预览。请选择冲突项，应用后仍需显式保存。'),btn('取消合并',close))
    for(const c of initial.conflicts){
        const values=el('div')
        values.append(el('strong','',c.path),el('pre','',JSON.stringify({基础:c.base??'已删除',本地:c.local??'已删除',磁盘:c.disk??'已删除'},null,2)))
        for(const side of ['local','disk'] as const){
            const b=btn(side==='local'?'保留本地':'采用磁盘',()=>{
                choices.set(c.path,side)
                for(const other of values.querySelectorAll('button'))other.classList.toggle('chosen',other===b)
                refresh()
            })
            values.append(b)
        }
        host.append(values)
    }
    host.append(output,error)
    function refresh(){
        const {unresolved,map,diagnostic}=calculate()
        output.replaceChildren()
        if(!map){output.append(diagnostic||'待选择 '+unresolved.length+' 项');return}
        output.append(el('pre','',serializeDlmap(map)),btn('应用合并到编辑副本',async()=>{
            try{
                const target=await dlmapTarget(deps.backend,workspace,doc.path)
                const now=await target.read()
                if(!doc.mapMerging||!writable()||rev!==revision()||doc.diskVersion!==version||
                    now.version!==latest.version||now.content!==latest.content||calculate().map===undefined||
                    serializeDlmap(calculate().map!)!==serializeDlmap(map))throw Error('合并依据已变化，请取消后重新保存')
                doc.savedText=doc.content=now.content
                doc.diskVersion=now.version
                doc.diskMtime=now.mtime
                doc.staleOnDisk=false
                apply(map)
                close()
                message('已合并，请核对后保存')
            }catch(e){error.textContent=String(e)}
        }))
    }
    refresh()
}
async function copyMap(ctx:MapIO){
    const {deps,workspace,writable,m,live,proofs}=ctx
        for(const verify of proofs.get(m)||[])await verify()
        const store=await dlmapStore(deps.backend,workspace,true)
        if(!writable())throw Error('图只读或工作区已变化')
        const name=dlmapSlug(m.title+'-'+newId('copy-'))
        const clean=structuredClone(m)
        clean.mapId=newId('map-')
        for(const o of [...clean.nodes,...clean.edges])if(o.blocks)o.blocks=o.blocks.filter((b:Row)=>b.type!=='note')
        delete clean.extensions
        await store.publish(name,serializeDlmap(clean))
        if(live())await deps.mapOpen(store.path(name))
    }
function sourceSignals({live,workspace,checks,message,pane,map,all}:{
    live:()=>boolean,workspace:string,checks:Map<string,string>,message:(v:string)=>void,pane:HTMLElement,
    map:()=>DlmapDocument,all:()=>Row[]
}){
    return (root:string,paths:ReadonlySet<string>,overflow:boolean)=>{
        if(!live()||!workspace)return
        const affected=map().sources.filter(s=>{
            const base=s.root==='main'?workspace:workspaceProfileForPath(workspace)?.roots.find(r=>r.alias===s.root)?.path
            if(!base)return false
            let path=legacyPathKey(base+'/'+s.path)
            if(!path.startsWith(root))return false
            if(overflow)return true
            while(path.length>=root.length){
                if(paths.has(path))return true
                path=path.slice(0,path.lastIndexOf('/'))
            }
            return false
        })
        if(!affected.length)return
        const ids=new Set(affected.map(s=>s.id))
        for(const id of ids)checks.set(id,'文件变化 · 待核对')
        const items=all().filter(n=>n.refs.some((id:string)=>ids.has(id)))
        message('源码有变化，请核对 · '+items.map(n=>n.title||n.label).join('、'))
        for(const row of pane.querySelectorAll<HTMLElement>('[data-ref]')){
            if(ids.has(row.dataset.ref||''))row.classList.add('dm-stale')
        }
    }
}

function sourceJump({deps,workspace,live,excerpt}:{
    deps:any,workspace:string,live:()=>boolean,excerpt:(s:Row)=>Promise<Row>
}){
    return async function jump(s:Row){
        const cited=await excerpt(s)
        if(cited.digest!==s.digest&&s.digest)throw Error('引用内容已经改变，请先查看依据并重新确认')
        if(s.root!=='main'){
            const profile=workspaceProfileForPath(workspace)
            const root=profile?.roots.find(m=>m.alias===s.root&&m.id!==profile.major)
            if(!profile||!root)throw Error('成员根未绑定')
            const ref={workspaceId:profile.id,rootId:root.id,relativePath:s.path}
            const isCurrent=()=>live()&&workspaceProfileForPath(workspace)===profile
            return deps.mapPreview(ref,profile.revision,s.root+'::'+s.path,{line:cited.start,isCurrent,expected:cited.text})
        }
        const path=workspace.replace(/[\\/]+$/,'')+'/'+s.path
        const origin=deps.mapOrigin()
        await deps.mapOpen(path)
        if(!live())return
        const target=deps.findDocByPath(path)
        if(!target)throw Error('未能打开源码')
        if(target.dirty){
            deps.flash('编辑器有未保存内容，依据来自磁盘，未自动选行')
            return
        }
        if(!await deps.mapSelect(target,cited.start||s.start,origin,cited.text.split('\n')[0]))deps.flash('定位未确认，请核对编辑器内容')
    }
}
