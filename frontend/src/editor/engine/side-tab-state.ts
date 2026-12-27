// 虚拟侧聊页只随所属主会话出现。隐藏缓存和选择订阅都属于当前编辑区，
// 删除或提升时同时移除在场页和隐藏记录，避免切回后复活。
export function createSideTabState(close:(id:string)=>void) {
    const hiddenSides = new Map<string, {doc:any; group:string; index:number; before:string; active:boolean}[]>();
    let panel:any;
    let dispose:(()=>void)|undefined;
    function detach(id:string) {
        close(id);
        for (const [key,rows] of hiddenSides) {
            const keep = rows.filter(r=>r.doc.sideChat!==id);
            if (keep.length) hiddenSides.set(key,keep);
            else hiddenSides.delete(key);
        }
    }
    function bind(next:any,sync:(id:string)=>void) {
        if (!next || panel===next) return;
        dispose?.();
        panel=next;
        const offSelection=panel.bridgeOnSessionSwitch?.(sync);
        const offDetach=panel.bridgeOnSideDetach?.(detach);
        dispose=()=>{offSelection?.();offDetach?.();};
    }
    return {hidden:hiddenSides,bind};
}
