// 自动恢复与命名快照共用侧聊布局。快照仅保存定位信息，正文由会话仓库读取。
// 按当前主会话分流，隐藏的标签只登记位置，不挂载输入区或发起请求。
import {serializeVirtual} from './tab-session-codec.ts';

export function createSideLayoutCodec(deps:any) {
    const warn=(msg:string)=>deps.logFrontend?.('warn',msg);
    function capture(gidToIdx:Map<string,number>) {
        const virtuals:any[]=[];
        for (const d of deps.docs || []) {
            if (!d.sideChatMeta?.ownerId) continue;
            const g=deps.groupOfDoc(d.id);
            const state=deps.aiPanel?.bridgeSideChatState(d.sideChat);
            if (!g || !gidToIdx.has(g.id) || !state?.work || state.draft) continue;
            const spec=serializeVirtual(d,warn);
            if (spec) virtuals.push({...spec,groupIndex:gidToIdx.get(g.id),slot:g.docIds.indexOf(d.id),selected:g.activeId===d.id});
        }
        for (const row of deps.sideLayout?.rows() || []) {
            const state=deps.aiPanel?.bridgeSideChatState(row.doc.sideChat);
            if (!state?.work || state.draft || !state.ownerId) continue;
            const spec=serializeVirtual(row.doc,warn);
            if (spec) virtuals.push({...spec,groupIndex:gidToIdx.get(row.group) ?? 0,slot:row.index,selected:row.active});
        }
        return virtuals;
    }
    async function readySides(snap:any,parked:any[]) {
        const groups = new Map<number,any[]>();
        for (const spec of snap.virtuals || []) {
            if (spec?.kind !== 'sidechat' || !spec.ownerId) continue;
            try {
                await deps.aiPanel?.bridgeSessionListReady?.();
                const state = deps.aiPanel?.bridgeSideChatState(spec.sessionId);
                if (!state?.work || state.draft || state.ownerId !== spec.ownerId) continue;
                if (!state.inPlace) {
                    if (deps.sideLayout && !state.ownerGone) parked.push(spec);
                    continue;
                }
                await deps.aiPanel?.bridgeLoadSide(spec.sessionId);
                const loaded = deps.aiPanel?.bridgeSideChatState(spec.sessionId);
                if (!loaded?.work || loaded.stub || loaded.draft || loaded.ownerId !== spec.ownerId || !loaded.inPlace) continue;
                const index = Number.isInteger(spec.groupIndex) ? spec.groupIndex : 0;
                const rows = groups.get(index) || [];
                rows.push(spec);
                groups.set(index,rows);
            } catch (e) { warn('侧聊恢复失败 ' + String(e)); }
        }
        return groups;
    }

    async function rebuildVirtual(spec:any) {
        const open=deps.tabOpeners?.openSideChatTab || deps.openSideChatTab;
        if (!open) return null;
        const doc=open({sessionId:spec.sessionId,title:spec.title,ownerId:spec.ownerId,ownerTitle:spec.ownerTitle,
            snapAt:spec.snapAt,scroll:spec.scroll,sourceOpen:spec.sourceOpen,parked:spec.parked===true});
        await doc?.activation;
        return doc;
    }
    async function mount(rows:any[],g:any,activeDoc:any) {
        for (const spec of rows.sort((a,b)=>a.slot-b.slot)) {
            const doc = await rebuildVirtual(spec);
            const from = doc && g.docIds.indexOf(doc.id);
            if (!doc || from < 0) continue;
            if (Number.isInteger(spec.slot) && spec.slot >= 0) {
                g.docIds.splice(from,1);
                g.docIds.splice(spec.slot,0,doc.id);
            }
            if (spec.selected) activeDoc = doc;
        }
        return activeDoc;
    }
    async function park(parked:any[],idxToGid:Map<number,string>) {
        deps.sideLayout?.clear();
        for (const spec of parked) {
            const doc=await rebuildVirtual({...spec,parked:true});
            if (doc && !deps.docs.includes(doc)) deps.sideLayout.park(doc,idxToGid.get(spec.groupIndex) || '',spec.slot,!!spec.selected);
        }
    }
    return {capture,readySides,mount,park,rebuildVirtual};
}
