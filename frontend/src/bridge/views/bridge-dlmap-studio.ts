// AI 建图只在当前窗口保留草稿。开页前截取干净编辑器的行号，
// 不保存编辑器对象和未提交的源码，也不把虚拟页当作 .dlmap 存盘。
import {createVirtualTabDoc} from './virtual-tab-doc.ts'
import {newId} from '../../core/id.ts'
import {dlmapKey} from '../../core/dlmap/storage.ts'

function selection(doc:any,workspace:string){
    const ace=doc?.editor?.aceEditor
    const path=String(doc?.path||'').replace(/\\/g,'/')
    const root=dlmapKey(workspace).replace(/\/+$/,'')+'/'
    if(!ace||doc.dirty||!dlmapKey(path).startsWith(root))return ''
    const {start,end}=ace.getSelectionRange()
    const first=start.row+1
    const last=ace.getSelectedText()?Math.max(first,end.row+(end.column?1:0)):Math.min(first+79,ace.session.getLength())
    return path.slice(root.length)+':'+first+'-'+last
}
export function openDlmapStudio(o:{
    workspace:string,docs:any[],source:any,refresh:()=>void,
    addDocToFocusedGroup:(doc:any)=>void,activateDoc:(doc:any)=>void
}){
    const key=dlmapKey(o.workspace)
    if(!key)return
    const opened=o.docs.find(d=>d.dlmapStudio===key)
    if(opened)return o.activateDoc(opened)
    const doc=createVirtualTabDoc({
        id:newId('dlmap-studio-'),name:'AI 建图',mode:'dlmapStudio',
        format:{id:'dlmapStudio',name:'AI 建图',extensions:[],aceMode:'text',rawOnly:true},
        marker:'dlmapStudio',key,
        extra:{mapWorkspace:o.workspace,mapSelection:selection(o.source,o.workspace),mapRefresh:o.refresh},
    })
    o.docs.push(doc)
    o.addDocToFocusedGroup(doc)
    o.activateDoc(doc)
}
