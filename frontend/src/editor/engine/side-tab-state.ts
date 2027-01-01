// 虚拟侧聊页只随所属主会话出现。隐藏缓存和选择订阅都属于当前编辑区，
// 删除或提升时同时移除在场页和隐藏记录，避免切回后复活。
export function createSideTabState(close:(id:string)=>void) {
    // 标签跨主会话隐藏时保留同一 doc。只记成功激活的顺序，关页后随 doc 回收。
    const visits = new WeakMap<object,number>();
    let sequence = 0;
    function visited(doc:any) {
        if (doc.sideChatMeta?.ownerId) visits.set(doc,++sequence);
    }
    function preferred(rows: {doc:any;active:boolean}[]) {
        let best:typeof rows[number] | undefined;
        for (const row of rows) {
            const diff = (visits.get(row.doc) || 0) - (best ? visits.get(best.doc) || 0 : 0);
            if (!best || diff > 0 || (!diff && row.active && !best.active)) best = row;
        }
        return best?.doc;
    }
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
    function park(doc:any,group:string,index:number,active:boolean) {
        const key=doc.sideChatMeta.ownerId;
        const rows=hiddenSides.get(key) || [];
        if (rows.some(row=>row.doc.sideChat===doc.sideChat)) return;
        rows.push({doc,group,index,before:'',active});
        hiddenSides.set(key,rows);
    }
    function rows() {return Array.from(hiddenSides.values()).flat();}
    return {hidden:hiddenSides,bind,park,rows,visited,preferred};
}
