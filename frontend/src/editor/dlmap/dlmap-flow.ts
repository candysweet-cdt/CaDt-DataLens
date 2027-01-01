// 独立的流程画布。先给出可交互的分层布局，ELK 成功后用正交线替换。
// 仅根据图对象和可见边缓存几何，每次拖动只更新相邻线。
import {el} from '../../core/dom.ts'
import {newId} from '../../core/id.ts'
import {dlmapButton} from '../../core/render/dlmap-review.ts'
import {runElkLayout,simpleLayeredLayout} from '../../core/render/layout-render.ts'
type Point={x:number,y:number}
type Row=Record<string,any>
type Layout={nodes:Map<string,Point>,lines:Map<number,Point[]>}
const width=214,height=116
const layouts=new WeakMap<Row,Map<string,{current:Layout,pending?:Promise<void>}>>()

export function dlmapFlowLine(a:Point,b:Point,lane:number,self:boolean):Point[]{
    const midA=a.y+height/2,midB=b.y+height/2
    if(self){
        const right=a.x+width,side=right+38+lane*22,y=a.y-30-lane*18
        return [{x:right,y:midA},{x:side,y:midA},{x:side,y},{x:right-48,y},{x:right-48,y:a.y}]
    }
    const forward=b.x-a.x>=width+16
    if(forward){
        const left=a.x+width,x=(left+b.x)/2+Math.min(lane*8,(b.x-left)*.3)
        const offset=lane?Math.min(45,12*lane):0
        return [{x:left,y:midA+offset},{x,y:midA+offset},{x,y:midB+offset},{x:b.x,y:midB+offset}]
    }
    const x=a.x+width/2,y=Math.max(a.y,b.y)+height+32+lane*18
    return [{x,y:a.y+height},{x,y},{x:b.x-28-lane*8,y},{x:b.x-28-lane*8,y:midB},{x:b.x,y:midB}]
}

function layout(owner:Row,ids:string[],edges:Row[]){
    let cache=layouts.get(owner)
    if(!cache){cache=new Map();layouts.set(owner,cache)}
    const key=edges.map(e=>e.id).join(',')
    const hit=cache.get(key)
    if(hit)return hit
    // Never pass user IDs into ELK's shared node/edge ID space.
    const index=new Map(ids.map((id,i)=>[id,'n'+i]))
    const spec={algorithm:'layered',nodes:ids.map(id=>({id:index.get(id),label:''})),
        edges:edges.map(e=>({from:index.get(e.from),to:index.get(e.to),label:e.label}))}
    const nodes=new Map<string,Point>()
    for(const [col,list] of simpleLayeredLayout(spec).columns){
        list.forEach((n:Row,i:number)=>nodes.set(ids[Number(n.id.slice(1))],{x:col*342+50,y:i*204+64}))
    }
    const state:{current:Layout,pending?:Promise<void>}={current:{nodes,lines:new Map()}}
    if(cache.size>=6)cache.delete(cache.keys().next().value!)
    cache.set(key,state)
    const sizes=new Map(spec.nodes.map(n=>[n.id,{width,height}]))
    const point=(p:Point)=>({x:p.x+54,y:p.y+60})
    let timer:ReturnType<typeof setTimeout>
    const timeout=new Promise<never>((_,fail)=>{timer=setTimeout(()=>fail(Error('保留分层布局')),3000)})
    state.pending=Promise.race([runElkLayout(spec,sizes),timeout]).then(res=>{
        const next=new Map<string,Point>(),lines=new Map<number,Point[]>()
        for(const [id,n] of index){
            const pos=res.positions.get(n)
            if(!pos||!Number.isFinite(pos.x)||!Number.isFinite(pos.y))return
            next.set(id,point(pos))
        }
        for(const path of res.edgePaths)lines.set(path.index,path.points.map(point))
        state.current={nodes:next,lines}
    }).catch(e=>console.warn('逻辑图采用分层布局',e)).finally(()=>{clearTimeout(timer);delete state.pending})
    return state
}

type FlowOptions={
    owner:Row, edges:Row[], selected:string,step:number,zoom:()=>number,offsets:Map<string,[number,number]>,
    card:(id:string)=>HTMLElement,select:(id:string,i:number)=>void
}
export function drawDlmapFlow(host:HTMLElement,o:FlowOptions){
    const {edges,selected,step,offsets}=o
    const unique=[...new Map(edges.map(e=>[e.id,e])).values()]
    const ids=[...new Set<string>(unique.flatMap(e=>[e.from,e.to]))]
    const state=layout(o.owner,ids,unique)
    const board=el('div','dm-flow'),rail=el('div','dm-steps')
    const svg=(name:string)=>document.createElementNS('http://www.w3.org/2000/svg',name)
    const wire=svg('svg'),arrow=svg('marker'),tip=svg('path')
    arrow.id=newId('arrow-')
    for(const [k,v] of Object.entries({markerWidth:'8',markerHeight:'8',refX:'7',refY:'4',orient:'auto'}))arrow.setAttribute(k,v)
    tip.setAttribute('d','M0 0 L8 4 L0 8 Z')
    arrow.append(tip);wire.append(arrow);board.append(wire)
    host.append(rail,board)
    const cards=new Map<string,HTMLElement>()
    const offset=(id:string)=>offsets.get('flow:'+id)
    const position=(id:string)=>{
        const p=state.current.nodes.get(id)!,[x,y]=offset(id)||[0,0]
        return {x:Math.max(32,p.x+x),y:Math.max(36,p.y+y)}
    }
    const lanes=new Map<string,number>()
    const lines=unique.map((e,i)=>{
        const path=svg('path'),key=e.from+'/'+e.to,lane=lanes.get(key)||0
        lanes.set(key,lane+1)
        path.dataset.edge=e.id
        path.setAttribute('marker-end','url(#'+arrow.id+')')
        path.classList.toggle('active',selected===e.id||[e.from,e.to].includes(selected))
        path.classList.toggle('conditional',!!e.when)
        const first=edges.indexOf(e)
        const label=dlmapButton((first+1)+' · '+e.label,()=>o.select(e.id,first))
        label.title=[e.label,e.when].filter(Boolean).join(' · ')
        label.classList.add('dm-link')
        label.classList.toggle('chosen',selected===e.id)
        path.addEventListener('click',()=>label.click())
        wire.append(path);board.append(label)
        return (changed?:string)=>{
            if(changed&&e.from!==changed&&e.to!==changed)return
            const fixed=!offset(e.from)&&!offset(e.to)?state.current.lines.get(i):undefined
            const points=fixed?.length?fixed:dlmapFlowLine(position(e.from),position(e.to),lane,e.from===e.to)
            path.setAttribute('d','M'+points.map(p=>p.x+' '+p.y).join(' L'))
            const j=Math.floor(points.length/2),p=points[j-1],q=points[j]
            label.style.left=(p.x+q.x)/2+'px'
            label.style.top=((p.y+q.y)/2-(p.y===q.y?17:0))+'px'
        }
    })
    function paint(changed?:string){
        let w=0,h=0
        for(const [id,card] of cards){
            const {x,y}=position(id)
            w=Math.max(w,x+width+96);h=Math.max(h,y+height+84)
            if(!changed||changed===id)card.style.translate=x+'px '+y+'px'
        }
        board.style.width=w+'px';board.style.height=h+'px'
        lines.forEach(draw=>draw(changed))
    }
    let dragged=false
    for(const id of ids){
        const node=o.card(id)
        node.onpointerdown=e=>{
            if(e.button!==0||(e.target as Element).closest('button'))return
            dragged=true
            const [x,y]=offset(id)||[0,0]
            node.setPointerCapture(e.pointerId)
            node.onpointermove=p=>{
                offsets.set('flow:'+id,[x+(p.clientX-e.clientX)/o.zoom(),y+(p.clientY-e.clientY)/o.zoom()])
                paint(id)
            }
            node.onlostpointercapture=()=>node.onpointermove=null
        }
        cards.set(id,node);board.append(node)
    }
    edges.forEach((e,i)=>{
        const b=dlmapButton((i+1)+' · '+e.label+(e.when?' · '+e.when:'')+(e.basis==='inferred'?'（推断）':''),()=>o.select(e.id,i))
        b.classList.toggle('chosen',selected===e.id&&step===i)
        rail.append(b)
    })
    paint()
    void state.pending?.then(()=>{if(board.isConnected&&!dragged)paint()})
}
