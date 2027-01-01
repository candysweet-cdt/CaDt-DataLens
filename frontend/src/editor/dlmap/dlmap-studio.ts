// 建图虚拟页的生命周期和最终发布。页面销毁会中止模型流，
// 只有用户确认并通过最后一次工作区与源码校验才创建受管文件。
import {el} from '../../core/dom.ts'
import {dlmapKey,dlmapStore,dlmapSlug} from '../../core/dlmap/storage.ts'
import {serializeDlmap} from '../../core/dlmap/document.ts'
import {dlmapReview} from '../../core/render/dlmap-review.ts'

export function mountDlmapStudio(doc:any,deps:any,close:(doc:any)=>void){
    const pane=doc.pane=el('div','jsoneditor-pane active dm-studio')
    const workspace=doc.mapWorkspace
    deps.els.tabsHost.appendChild(pane)
    let disposed=false
    const current=()=>!disposed&&doc.pane===pane&&dlmapKey(deps.workspaceFolder||'')===doc.dlmapStudio
    pane.addEventListener('input',()=>{doc.mapReview=true})
    const stop=dlmapReview(pane,{
        workspace,backend:deps.backend,selection:doc.mapSelection,studio:true,current,
        prepare:(...args:any[])=>deps.aiPanel?.prepareDlmap(...args),
        cancel:()=>close(doc),
        async apply(m,verify,checkApproval){
            const store=await dlmapStore(deps.backend,workspace,true)
            const name=dlmapSlug(m.title)
            checkApproval()
            await verify()
            checkApproval()
            if(!current()||deps.settings.readOnlyMode)throw Error('工作区已切换或只读，未创建图文件')
            await store.publish(name,serializeDlmap(m))
            if(!current())return
            doc.mapRefresh()
            doc.mapReview=false
            close(doc)
            await deps.mapOpen(store.path(name))
        },
    })
    doc.tabUnmount=()=>{disposed=true;stop()}
}
