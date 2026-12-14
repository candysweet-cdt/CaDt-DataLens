import {createVirtualTabDoc} from './virtual-tab-doc.ts';
import {createButton} from '../../core/ui/public.ts';

type View={element:HTMLElement;attach:()=>void;detach:()=>void};
type Doc=Record<string, any>;
type Host={
    docs:Doc[];
    tabs:HTMLElement;
    editor:{
        activateDoc:(doc:Doc)=>unknown;
        addDocToFocusedGroup:(doc:Doc)=>unknown;
        groupOfDoc:(id:string)=>any;
        splitDocToGroup:(id:string,side:string)=>{ok:boolean};
        moveDocToGroup:(id:string,group:string)=>{ok:boolean};
        renderTabs:()=>unknown;
    };
};
export function createStewardTabs(host:Host){
    const editor=host.editor;
    const find=()=>host.docs.find(doc=>doc.steward===true);
    let view:View|undefined;
    let bar:HTMLElement|undefined;
    let ownSplit='';
    let activeTab='';
    let alert=false;
    function create(doc:Doc){
        if(!view)throw new Error('管家视图尚未就绪');
        const pane=document.createElement('div');
        pane.className='jsoneditor-pane active st-editor-pane';
        host.tabs.append(pane);
        doc.pane=pane;
        const current=view;
        pane.append(current.element);
        doc.tabUnmount=()=>{current.detach();current.element.remove()};
        current.attach();
    }
    function open(next:View){
        view=next;
        const existing=find();
        if(existing){editor.activateDoc(existing);return}
        const doc=createVirtualTabDoc({
            id:'steward-global',name:alert?'管家 ·':'管家',mode:'steward',marker:'steward',key:true,
            format:{id:'steward',name:'管家',extensions:[],aceMode:'text',rawOnly:true},
        });
        host.docs.push(doc);
        editor.addDocToFocusedGroup(doc);
        editor.activateDoc(doc);
    }
    function badge(unread:boolean){
        alert=unread;
        const doc=find();
        const name=alert?'管家 ·':'管家';
        if(doc&&doc.name!==name){doc.name=name;editor.renderTabs()}
    }
    function merge(){
        const dot=find();
        const source=editor.groupOfDoc(activeTab);
        const dest=dot&&editor.groupOfDoc(dot.id);
        if(ownSplit&&source?.id===ownSplit&&dest&&source.docIds.length===1&&dest.id!==ownSplit){
            editor.moveDocToGroup(activeTab,dest.id);
        }
        ownSplit='';
    }
    function release(){
        if(!activeTab)return;
        bar?.remove();bar=undefined;
        merge();
        activeTab='';
        const dot=find();if(dot)editor.activateDoc(dot);
    }
    function present(id:string,giveBack:()=>void){
        const browser=host.docs.find(d=>d.id===id&&d.browser);
        const dot=find();
        if(!browser||!dot)return false;
        editor.activateDoc(browser);
        const toolbar=browser.pane?.querySelector('.browser-toolbar');
        if(!toolbar)return false;
        activeTab=id;
        // WebView2 is an independent HWND. This strip consumes real layout
        // space above .browser-surface, never a z-index overlay over a login.
        bar?.remove();
        bar=document.createElement('div');
        bar.className='st-control-strip';
        const label=document.createElement('span');label.textContent='由你操作';
        const layout=createButton({label:'全宽',size:'sm'});
        const split=()=>{
            if(editor.groupOfDoc(id)?.id===editor.groupOfDoc(dot.id)?.id&&editor.splitDocToGroup(id,'right').ok){
                ownSplit=editor.groupOfDoc(id)?.id||'';
            }
            layout.hidden=!ownSplit;
        };
        layout.addEventListener('click',()=>{
            if(ownSplit){merge();layout.textContent='并排'}
            else{split();layout.textContent='全宽'}
        });
        bar.append(label,layout,createButton({label:'归还并继续',size:'sm',variant:'primary',onClick:giveBack}));
        toolbar.after(bar);
        if(host.tabs.clientWidth>=820)split();else layout.hidden=true;
        return true;
    }
    return {open,badge,present,release,create};
}
