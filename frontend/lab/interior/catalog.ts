import {actions} from './actions.ts';
import {data} from './data.ts';
import {navigation} from './navigation.ts';
import {motion} from './motion.ts';
import {inventory} from './inventory.ts';

export const groups = [
    ['操作反馈',9],['输入控件',9],['异步状态',5],['提醒与协作',5],['浮层与菜单',7],
    ['导航切换',6],['滚动交互',5],['数据展示',8],['手势操作',5],['内容呈现',4],
] as const;
export const priority = ['lightbox','show-more','reorder-list','copy-button','loading-button'] as const;

const byId = new Map([...actions, ...data, ...navigation, ...motion].map(d=>[d.id,d]));
let category = 0, end: number = groups[0][1];
export const entries = inventory.map((name, i)=>{
    if(i>=end) end+= groups[++category][1];
    const key=name.toLowerCase().replaceAll(' ','-');
    const d=byId.get(key);
    if(!d) throw Error('Missing demo: '+key);
    return {...d, name, category, num:i+1};
});
if(entries.length!==63||new Set(entries.map(e=>e.id)).size!==63||byId.size!==entries.length)throw Error('Interior catalog mismatch');
export type Entry = typeof entries[number];

export function searchEntry(query: string, items: readonly Entry[] = entries) {
    const q=query.trim().toLowerCase();
    if(!q) return [...items];
    const exact=items.filter(d=>[d.title,d.id,d.name,String(d.num).padStart(2,'0')].some(s=>s.toLowerCase()===q));
    if(exact.length) return exact;
    const hits=items.filter(d=>[d.title,d.name,d.id,groups[d.category][0],String(d.num).padStart(2,'0')].some(s=>s.toLowerCase().includes(q)));
    return hits.length?hits:items.filter(d=>d.hint.toLowerCase().includes(q));
}
