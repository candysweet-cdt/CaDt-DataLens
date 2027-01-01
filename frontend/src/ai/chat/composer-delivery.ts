// 每个窗口只有一个失败稿集合。输入视图在发送前冻结正文、附件和引用，
// 交付失败仅向原会话的空输入区回填，用户已继续输入时保留手动取回入口。
import {createButton} from '../../core/ui/public.ts';
import {composerControl} from '../../core/text/composer-editor.ts';
import {createComposerSubmission,type AIComposerDeps,type createAIComposer} from './ai-composer.ts';
import {trimComposerPayload} from './composer-serialization.ts';
import type {createAIMessageQueue} from './ai-message-queue.ts';

type Snapshot={text:string;items:any[];links?:{start:number;id:string}[]};
type Intent='queue'|'steer'|'preempt';

export function createComposerDelivery(exists:(id:string)=>boolean){
    const failed=new Map<string,Snapshot[]>();
    const views=new Set<()=>void>();
    function refresh(){for(const paint of views) paint();}
    function attach(options:AIComposerDeps,editor:ReturnType<typeof createAIComposer>,
                    queue:()=>ReturnType<typeof createAIMessageQueue>,allowed:()=>boolean){
        const {el,currentSession,submitText}=options;
        const transaction=createComposerSubmission({...options,...editor});
        let disposed=false;
        let button:HTMLButtonElement|undefined;
        const idOf=()=>String(currentSession()?.id || '');
        function recover(automatic=false){
            if(disposed || !el.input) return;
            const id=idOf(),list=failed.get(id),entry=list?.[0];
            if(!entry || !list || !allowed() || composerControl(el.input).value || editor.getAttachments().length) {
                if(!automatic && entry) options.flash('请先清空输入区，再取回失败稿');
                return;
            }
            list.shift();
            if(!list.length) failed.delete(id);
            transaction.restoreComposerAfterFailure(id,entry.text,entry.items);
            if(entry.links?.length) editor.rich?.reset(entry.text,entry.links);
            refresh();
        }
        function paint(){if(button) button.hidden=!failed.has(idOf());}
        function mount(signal:AbortSignal){
            if(button || signal.aborted) return;
            signal.addEventListener('abort',()=>{
                disposed=true;
                views.delete(paint);
                button?.remove();
            },{once:true});
            if(options.submitInstruction || (!el.attachBtn && !el.send?.ownerDocument)) return;
            button=createButton({label:'取回失败稿',tip:'输入区为空时可取回上次未发送的内容'});
            if(el.attachBtn) el.attachBtn.after(button);
            else el.send?.before(button);
            button.addEventListener('click',()=>recover(),{signal});
            views.add(paint);
            paint();
        }
        async function deliver(text?:string,intent?:Intent){
            if(disposed || !el.input || !allowed()) return false;
            const id=idOf();
            const raw=composerControl(el.input).value;
            const items=editor.getAttachments().slice();
            const links=editor.rich?.sessionSpans();
            const payload=trimComposerPayload(raw,items);
            const outgoing=(text ?? payload.text).trim();
            if(!id || (!outgoing && !items.length)) return false;
            const layout=editor.messageLayout();
            if(intent){
                const result=queue().queueComposerPayload(id,outgoing,payload.attachments,intent,layout.composerLayout);
                if(!result.ok){
                    options.flash('当前无法加入队列，输入内容已保留。',true);
                    return false;
                }
                transaction.clearComposerOnSubmit(id,items);
                return true;
            }
            transaction.clearComposerOnSubmit(id,items);
            let ok=false;
            try {
                ok=!!await submitText(outgoing,null,{composerSubmit:true,composerConsumed:true,attachments:payload.attachments,...layout});
                return ok;
            } finally {
                if(!ok && exists(id)){
                    failed.set(id,[...(failed.get(id)||[]),{text:raw,items,links}]);
                    if(!disposed && idOf()===id) recover(true);
                    refresh();
                }
            }
        }
        return {mount,deliver,paint,recover};
    }
    return {attach,has:(id:string)=>failed.has(id),delete:(id:string)=>{failed.delete(id);refresh();}};
}
