// 独立于普通文件选择、拖放和批量命令的逻辑图分组。
// 分组折叠时不列目录，异步结果绑定当前工作区。
import {el} from '../../core/dom.ts'
import {createButton,createInput,createIconButton} from '../../core/ui/public.ts'
import {iconSvg} from '../../core/icons.ts'
import {dlmapButton as button} from '../../core/render/dlmap-review.ts'
import {blankDlmap,dlmapStore,dlmapSlug,dlmapKey,dlmapPath} from '../../core/dlmap/storage.ts'
import {serializeDlmap,type DlmapDocument} from '../../core/dlmap/document.ts'
import {kvGetJson,kvSetJson} from '../../core/kv-store.ts'

export function dlmapTree(options:any){
    const box=el('section','dm-tree')
    const list=el('div'),form=el('div','dm-form')
    const head=createButton({label:'项目逻辑图',appearance:'plain',className:'sb-row',
        onClick:()=>{expanded=!expanded;render();if(expanded)void load()}})
    const chev=el('span','sb-chev')
    chev.innerHTML=iconSvg('chevron-right')
    const symbol=el('span','sb-icon sb-dir-icon')
    symbol.innerHTML=iconSvg('branch')
    const count=el('span','dm-count')
    head.replaceChildren(chev,symbol,el('span','sb-name',head.textContent!),count)
    function icon(label:string,name:string,onClick:()=>void){
        return createIconButton({accessibleName:label,icon:name,appearance:'plain',className:'dm-icon',onClick})
    }
    let workspace='',filter='',active='',selected='',expanded=false,seq=0
    let names:string[]=[],root=''
    const close=()=>form.replaceChildren()
    const pins=()=>new Set<string>(kvGetJson('dlmap.pins.'+workspace,[]))
    async function create(m:DlmapDocument){
        const ws=workspace
        const store=await dlmapStore(options.backend,ws,true)
        const name=dlmapSlug(m.title)
        if(ws!==workspace||options.readOnly())throw Error('工作区已切换或被锁定')
        await store.publish(name,serializeDlmap(m))
        if(ws!==workspace)return
        close()
        await load()
        await options.openMap(store.path(name))
    }
    function blank(){
        close()
        const field=createInput({placeholder:'图的主题'}).control
        const msg=el('div')
        form.append(field,button('确认创建',async()=>{
            try{await create(blankDlmap(field.value.trim()))}catch(e){msg.textContent=String(e)}
        }),button('取消',close),msg)
        field.focus()
    }
    function generate(){
        close()
        const ws=workspace
        options.openStudio(ws,()=>{if(workspace===ws&&expanded)void load()})
    }
    async function load(){
        const id=++seq
        try{
            const store=await dlmapStore(options.backend,workspace)
            const files=await store.request('list')
            if(id!==seq)return
            names=files.filter((name:string)=>/^[^\\/:*?"<>|]+\.dlmap$/i.test(name))
            root=store.root
            render()
        }catch(e){if(id===seq)list.append(el('div','dm-error',String(e)))}
    }
    function links(){
        const paths=kvGetJson('dlmap.links.'+workspace,[])
        return Array.isArray(paths)?paths.filter((p):p is string=>typeof p==='string'&&/^(?:[a-z]:[\\/]|\/).+\.dlmap$/i.test(p)):[]
    }
    async function manage(path:string){
        if(form.childElementCount){
            form.scrollIntoView({block:'nearest'})
            return
        }
        const ws=workspace,name=path.split(/[\\/]/).pop()!
        const panel=el('div'),message=el('div','dm-error')
        const cancel=button('取消',close)
        panel.append(el('strong','','管理受管图'),el('p','dm-hint',path),message,cancel)
        form.append(panel)
        const ready=()=>{
            if(ws!==workspace||!form.contains(panel)||options.readOnly())throw Error('操作已取消或工作区只读')
            if(options.findMapDoc?.(path))throw Error('请先保存并关闭此图，再进行管理')
        }
        try{
            ready()
            const store=await dlmapStore(options.backend,ws,true)
            if(dlmapKey(store.path(name))!==dlmapKey(path))throw Error('图目录已变化，请刷新')
            const file=await store.request('open',name)
            if(!file.version)throw Error('缺少磁盘版本')
            ready()
            const field=createInput({value:name.slice(0,-6),placeholder:'新文件名'}).control
            const actions=el('div','dm-tools')
            let busy=false
            async function submit(action:'rename'|'recycle'){
                if(busy)return
                busy=true
                try{
                    ready()
                    const next=field.value.trim().replace(/\.dlmap$/i,'')
                    const dest=next+'.dlmap'
                    if(action==='rename'&&(!next||dlmapSlug(next)!==dest))throw Error('请使用有效的文件名，最多 64 字')
                    if(action==='rename'&&options.findMapDoc?.(store.path(dest)))throw Error('目标图仍在编辑器中')
                    const current=await dlmapStore(options.backend,ws,true)
                    if(store.identity!==current.identity)throw Error('数据根已变化')
                    ready()
                    await current.request(action,name,{version:file.version,text:action==='rename'?dest:''})
                    if(ws!==workspace)return
                    const saved=pins()
                    if(saved.delete(path)&&action==='rename')saved.add(store.path(dest))
                    kvSetJson('dlmap.pins.'+ws,[...saved])
                    if(form.contains(panel))close()
                    await load()
                }catch(e){message.textContent=String(e)}finally{busy=false}
            }
            actions.append(button('重命名',()=>submit('rename'),'rename'),button('移到回收站',()=>{
                field.hidden=true
                actions.replaceChildren(el('p','dm-hint','仅移走上方图文件，引用的源码保持原样。'),
                    button('确认移到回收站',()=>submit('recycle'),'trash'))
            },'trash'))
            panel.insertBefore(field,message);panel.insertBefore(actions,message)
            field.focus();field.select()
        }catch(e){message.textContent=String(e)}
    }
    async function associate(){
        const ws=workspace
        try{
            const path=await options.backend.ShowOpenFileDialog('打开并关联到本工作区','dlmap')
            if(!path||ws!==workspace)return
            if(!/\.dlmap$/i.test(path))throw Error('请选择 .dlmap 文件')
            const known=links()
            if(!known.some(p=>dlmapKey(p)===dlmapKey(path))&&!/[\\/]\.cadt[\\/]maps[\\/]/i.test(path)){
                kvSetJson('dlmap.links.'+workspace,[...known,path])
            }
            render()
            await options.openMap(path)
        }catch(e){if(ws===workspace)list.append(el('div','dm-error',String(e)))}
    }
    function render(){
        head.setAttribute('aria-expanded',String(expanded))
        chev.classList.toggle('open',expanded)
        list.replaceChildren()
        list.hidden=form.hidden=!expanded
        if(!expanded)return
        const tools=el('div','dm-tools')
        tools.append(button('让 AI 建图',generate,'sparkles'),button('新建',blank,'plus'),icon('打开并关联…','open-folder',associate),icon('刷新','refresh',load))
        list.append(tools)
        const pinned=pins()
        const entries=[...names.map(name=>({path:dlmapPath(root,name),linked:false})),...links().map(path=>({path,linked:true}))]
        count.textContent=String(entries.length)
        if(!entries.length)list.append(el('div','dm-hint','新建一张图，或关联已有 .dlmap 文件'))
        for(const {path,linked} of entries.sort((a,b)=>Number(pinned.has(b.path))-Number(pinned.has(a.path))||a.path.localeCompare(b.path))){
            const name=path.split(/[\\/]/).pop()!
            if(!name.toLowerCase().includes(filter))continue
            const row=el('div','dm-row')
            const item=button(name.slice(0,-6).trim()||name,()=>{
                selected=path
                for(const other of list.querySelectorAll('.dm-row'))other.classList.toggle('selected',other===row)
            },linked?'arrow-up-right':'git-graph')
            item.title=path
            item.ondblclick=()=>options.openMap(path)
            item.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();options.openMap(path)}}
            row.classList.toggle('current',dlmapKey(path)===active)
            row.classList.toggle('selected',path===selected)
            const pin=icon(pinned.has(path)?'取消置顶':'置顶',pinned.has(path)?'star':'star-o',()=>{
                if(pinned.has(path))pinned.delete(path)
                else pinned.add(path)
                kvSetJson('dlmap.pins.'+workspace,[...pinned])
                render()
            })
            pin.classList.toggle('pinned',pinned.has(path))
            row.append(item,pin)
            if(!linked&&!options.readOnly()){
                row.append(icon('管理受管图','more',()=>void manage(path)))
                row.oncontextmenu=e=>{e.preventDefault();void manage(path)}
                row.onkeydown=e=>{
                    if(e.key==='F2'||e.key==='Delete'){
                        e.preventDefault()
                        void manage(path)
                    }
                }
            }
            if(linked)row.append(icon('移出关联','close',()=>{
                kvSetJson('dlmap.links.'+workspace,links().filter(p=>p!==path))
                render()
            }))
            list.append(row)
        }
    }
    box.append(head,list,form)
    for(const event of ['click','contextmenu','keydown','dragstart','drop','pointerdown'])box.addEventListener(event,e=>{
        e.stopPropagation()
        if(event==='drop')e.preventDefault()
    })
    const attach=(ws:string,q:string,current:string)=>{
        if(ws!==workspace){
            close();seq++;workspace=ws;expanded=false;names=[];selected=root=''
        }
        filter=String(q||'').toLowerCase()
        active=dlmapKey(current||'')
        render()
        return box
    }
    return Object.assign(attach,{refresh:()=>{if(expanded)void load()}})
}
