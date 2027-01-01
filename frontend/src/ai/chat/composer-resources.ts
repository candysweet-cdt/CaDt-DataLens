// composer-resources.ts：消息内图片归并。位置 id 独立，resourceId 仅在编辑期间索引，
// 传输前仍按最终编码逐字比较；网页元素截图保留独立归属。不缓存跨会话的图片内容。
import type {ComposerAtom,ComposerPart} from './composer-document.ts';
import {newId} from '../../core/id.ts';

type Picture={kind?:unknown; mime?:unknown; data?:unknown; resourceId?:string; id?:string};
type Info={number:number;count:number;ordinal:number};
function mime(item:Picture) {
    const type=String(item.mime||'').trim().toLowerCase();
    return type==='image/jpg'?'image/jpeg':type;
}
function encoded(item:Picture) {
    return typeof item.data==='string'?item.data.replace(/\s+/g,''):'';
}
export function composerImageEqual(a:Picture,b:Picture) {
    if(!a.data || !b.data || !mime(a) || mime(a)!==mime(b)) return false;
    const data=encoded(a);
    return !!data && data===encoded(b);
}
// 只在新数据进入时运行；复用同一份已编码字符串，保留各位置自己的文件名。
export function reuseComposerImage(item:ComposerAtom,items:readonly ComposerAtom[]) {
    const prior=items.find(x=>x?.kind==='image' && composerImageEqual(x,item));
    return {...item,resourceId:prior?.resourceId || prior?.id || newId('asset-'),data:prior?.data ?? item.data};
}
// 可信编辑对象之间按资源身份查表。未分配身份的外来数据和提交快照必须按内容核验。
export function numberComposerImages(parts:readonly ComposerPart[],verify=false) {
    const byId=new Map<string,Info[]>(),buckets=new Map<string,{data:string;refs:Info[]}[]>();
    const result=new Map<ComposerAtom,Info>();
    let next=0;
    for(const p of parts) {
        if(!p || typeof p==='string' || p.kind!=='image') continue;
        const key=p.resourceId || p.id;
        let refs=!verify && key?byId.get(key):undefined;
        if(!refs) {
            refs=[];
            if(verify || !p.resourceId) {
                const data=encoded(p),type=mime(p);
                if(data && type) {
                    const bucketKey=type+':'+data.length;
                    const bucket=buckets.get(bucketKey) || [];
                    const match=bucket.find(entry=>entry.data===data);
                    if(match) refs=match.refs;
                    else {bucket.push({data,refs});buckets.set(bucketKey,bucket);}
                }
            }
            if(key) byId.set(key,refs);
        }
        const info={number:refs[0]?.number ?? ++next,count:1,ordinal:refs.length+1};
        refs.push(info);result.set(p,info);
    }
    for(const refs of new Set(byId.values())) for(const ref of refs) ref.count=refs.length;
    return result;
}
// 不使用对象作为「出现次数」的唯一键：同一对象引用可被外部调用者重复放入数组。
export function uniqueComposerImages<T extends Picture>(items:readonly T[],verify=true):T[] {
    const pictures=items.filter(i=>i?.kind==='image');
    const numbers=numberComposerImages(pictures as unknown as ComposerAtom[],verify);
    const seen=new Set<number>();
    return pictures.filter(item=>{
        const n=numbers.get(item as unknown as ComposerAtom)!.number;
        if(seen.has(n)) return false;
        seen.add(n);return true;
    });
}
