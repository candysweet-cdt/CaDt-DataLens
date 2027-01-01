// 会话草稿按会话发布，视图只持有自己的订阅。持久化策略由会话仓库决定。
// 输入法组合期间保留本地编辑权，程序化回填不会再次发布。
import {composerControl} from '../../core/text/composer-editor.ts';
import type {ComposerSessionSpan} from '../chat/composer-serialization.ts';
export type ComposerDraft = {text: string; attachments: any[]; detached?: boolean; links?:ComposerSessionSpan[]};

export function createDraftChannel(records=new Map<string,ComposerDraft>()){
    type Listener=(value:ComposerDraft)=>void;
    const listeners=new Map<string,Set<Listener>>();
    const applying=new Set<HTMLElement>();
    function write(id:string,value:ComposerDraft){
        if(!id) return;
        const entry={...value,attachments:value.attachments.slice(),...(value.links?{links:value.links.slice()}:{})};
        if(entry.text || entry.attachments.length) records.set(id,entry);
        else records.delete(id);
        for(const listener of listeners.get(id) || []) listener(entry);
    }
    function bind(id:string,input:HTMLElement,read:()=>ComposerDraft,apply:Listener,signal:AbortSignal){
        let composing=false;
        const receive:Listener=entry=>{
            if(composing || applying.has(input) || signal.aborted) return;
            const local=read();
            if(local.text===entry.text && local.attachments.length===entry.attachments.length &&
                local.attachments.every((item,i)=>item===entry.attachments[i]) &&
                JSON.stringify(local.links || [])===JSON.stringify(entry.links || [])) return;
            applying.add(input);
            try { apply(entry); } finally { applying.delete(input); }
        };
        const publish=()=>{
            if(!composing && !applying.has(input) && !signal.aborted) write(id,read());
        };
        if(signal.aborted) return publish;
        const group=listeners.get(id) || new Set<Listener>();
        group.add(receive);
        listeners.set(id,group);
        signal.addEventListener('abort',()=>{
            group.delete(receive);
            if(!group.size) listeners.delete(id);
        },{once:true});
        input.addEventListener('compositionstart',()=>{composing=true;},{signal});
        input.addEventListener('compositionend',()=>{composing=false;publish();},{signal});
        const initial=records.get(id);
        if(initial) receive(initial);
        return publish;
    }
    function bindText(id:string,input:HTMLElement,resize:()=>void,signal:AbortSignal){
        const port=composerControl(input);
        const publish=bind(id,input,()=>({text:port.value,attachments:[]}),draft=>{
            port.value=draft.text;resize();
        },signal);
        input.addEventListener('input',publish,{signal});
        return publish;
    }
    return {write,bind,bindText,applying:(input:HTMLElement)=>applying.has(input)};
}
