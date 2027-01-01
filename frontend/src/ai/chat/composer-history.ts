// composer-history.ts：两个视图共享同一条编辑历史；媒体按对象去重计入独立预算。
// 连续输入按时间与光标分组；剪切、组合输入、令牌替换分别独占一步。
import type {ComposerFrame} from './composer-document.ts';
import {composerLength} from './composer-document.ts';

export class ComposerHistoryStack {
    private undo: ComposerFrame[]=[];
    private redo: ComposerFrame[]=[];
    private until=0;
    private next=-1;
    clear() { this.undo=[]; this.redo=[]; this.until=0; this.next=-1; }
    private push(stack:ComposerFrame[],frame:ComposerFrame) {
        stack.push(frame);
        let budget=2*1024*1024,media=32*1024*1024;
        const counted=new Set<object>(),resources=new Set<string>();
        for(let i=stack.length-1;i>=0;i--) {
            budget-=composerLength(stack[i].parts)*2;
            for(const p of stack[i].parts) {
                if(typeof p==='string' || counted.has(p)) continue;
                counted.add(p);
                budget-=128+2*((p.content?.length||0)+(p.raw?.length||0));
                media-=p.shot?.data?.length||0;
                if(!p.resourceId || !resources.has(p.resourceId)) media-=p.data?.length||0;
                if(p.resourceId) resources.add(p.resourceId);
            }
            if(budget<0 || media<0 || stack.length-i>100) { stack.splice(0,i+1);break; }
        }
    }
    record(before:ComposerFrame,after:ComposerFrame,typing=false,now=Date.now()) {
        const {anchor,focus}=before.range;
        if(!typing || anchor!==focus || focus!==this.next || now>this.until) this.push(this.undo,before);
        this.redo=[];
        this.next=typing?after.range.focus:-1;
        this.until=now+800;
    }
    // 处理中占位与历史帧共享引用。回包只结算原槽位，撤销/重做不能复活转圈状态。
    settle(rewrite:(frame:ComposerFrame)=>ComposerFrame) {
        this.undo=this.undo.map(rewrite);
        this.redo=this.redo.map(rewrite);
        this.next=-1;
    }
    move(current:ComposerFrame,forward:boolean) {
        this.next=-1;
        const target=(forward?this.redo:this.undo).pop();
        if(target) this.push(forward?this.undo:this.redo,current);
        return target;
    }
}
