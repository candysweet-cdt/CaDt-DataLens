// 预测效果与人工评价：分开展示行为转化及用户判断。仅手动导出当前筛选的样本，默认不含原句。
// 组件不读取会话；筛选、翻页和展开明细只操作本次快照。
import {iconSvg} from '../../core/icons.ts';
import {el} from '../../core/dom.ts';
import {formatFullTime} from '../../core/humanize.ts';
import {SUGGESTION_VERDICTS, type SuggestionReview} from '../../core/ai-settings/suggestion-review.ts';
import {createBadge, createButton, createCheckbox, createProgressBar, createSelect, renderEmptyState} from '../../core/ui/public.ts';
import {snapshotRangeLabel} from './usage-stats-model.ts';

type Stats = Record<string,number>;
type Snapshot = {range:string; generatedAt:number; suggestions?:Stats; reviews?:SuggestionReview[]};
type Ports = {
    backend:{SaveFileDialog:(name:string)=>Promise<string>; SaveFile:(path:string,data:string,eol:string,bom:boolean,encoding:string)=>Promise<unknown>};
    flash:(text:string,error?:boolean)=>void;
    infoTip:(text:string,label:string)=>HTMLElement;
};
const results = {shown:'仅展示', adopted:'已采纳', dismissed:'主动忽略', direct:'原样发送', edited:'修改后发送', abandoned:'采纳后放弃', other:'未采纳，已发送'};
const verdict = (r:SuggestionReview) => SUGGESTION_VERDICTS.find(v=>v.key === r.reason);
const rate = (value:number,total:number) => total ? (value * 100 / total).toFixed(1) + '%' : '—';
const seconds = (ms:number) => (ms / 1000).toFixed(2) + ' 秒';

// 导出字段逐项列出，防止将来统计快照增加的敏感字段被透传。时间均为 Unix 毫秒。
export function predictionReviewExport(snapshot:Snapshot, filter='', includeText=false) {
    const items = (snapshot.reviews || []).filter(r=>!filter || r.reason === filter).map(r=>({
        reason:r.reason, label:verdict(r)?.label, outcome:r.outcome, outcomeLabel:results[r.outcome],
        requestedAt:r.ts, shownAt:r.shownAt, ratedAt:r.ratedAt, adoptedAt:r.adoptedAt || null, outcomeAt:r.outcomeAt,
        surface:r.surface, target:r.target, model:r.model, sourceModel:r.sourceModel, protocol:r.protocol, policy:r.policy,
        modelMs:r.modelMs, style:r.style, behavior:r.behavior, adaptive:r.adaptive, truncated:r.truncated,
        predictionChars:r.text.length, sentChars:r.sentChars, sharedChars:r.sharedChars,
        ...(includeText ? {text:r.text} : {}),
    }));
    return {schema:'cadt.prediction-reviews.v1', exportedAt:Date.now(), snapshotAt:snapshot.generatedAt,
        range:snapshot.range, rangeBy:'requestedAt', timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone,
        filter:filter || 'all', includeText, count:items.length, items};
}

function renderPerformance(stats:Stats, tip:Ports['infoTip']) {
    const {requested=0,shown=0,adopted=0,direct=0,edited=0,elapsed=0,chars=0} = stats;
    const box = el('div','pred-performance');
    const bars = el('div','pred-bars');
    const lines = [
        {label:'展示率',count:shown,base:requested,tip:'首次展示数 ÷ 请求数。重复展示只记一次。'},
        {label:'采纳率',count:adopted,base:shown,tip:'通过 Tab 键或点击采纳的建议数 ÷ 展示数。'},
        {label:'有效采纳率',count:direct+edited,base:shown,tip:'采纳后成功直发且保留至少一半建议字符的次数 ÷ 展示数。按顺序匹配正文前 512 个字符，不含排队消息。'},
    ];
    for (const line of lines) {
        const name = el('span','us-metric-label',line.label);
        name.append(tip(line.tip,line.label+'说明'));
        const bar = createProgressBar({percent:line.base ? line.count * 100 / line.base : 0});
        bar.element.setAttribute('aria-label',line.label);
        bars.append(name,bar.element,el('strong','',rate(line.count,line.base)),el('span','us-card-sub',line.count+' / '+line.base));
    }
    const totals = el('div','pred-totals');
    for (const [name,value,help] of [
        ['预测请求',String(requested),'按请求发起时间统计。'],
        ['平均耗时',shown ? seconds(elapsed/shown) : '—','只统计已展示建议的生成耗时。'],
        ['节省输入',chars+' 字','累计建议与有效发送正文按顺序匹配的字符数，按发送内容估算。'],
    ]) {
        const metric = el('div');
        const title = el('span','us-metric-label',name);
        title.append(tip(help,name+'说明'));
        metric.append(title,el('strong','',value));
        totals.append(metric);
    }
    box.append(bars,totals);
    return box;
}

function reviewRow(r:SuggestionReview) {
    const option = verdict(r);
    const row = el('details','pred-review');
    const title = el('summary');
    const tone = option?.group === 'good' ? 'success' : option?.group === 'partial' ? 'accent' : 'warn';
    const expand = el('span','pred-expand');
    expand.innerHTML = iconSvg('chevron-right',14);
    title.append(expand,createBadge({text:option?.label,tone}),el('span','pred-sentence',r.text),
        el('span','us-card-sub',results[r.outcome]),el('span','us-card-sub',formatFullTime(r.ts)));
    const meta = el('div','pred-meta us-card-sub');
    const settings = [r.style && '表达风格',r.behavior && '行为偏好',r.adaptive && '自适应'].filter(Boolean);
    const lines = [
        (r.target === 'helper' ? '辅助模型 ' : '会话模型 ') + r.model + ' · ' + r.protocol + ' · ' + r.policy,
        (r.target === 'helper' ? '来源模型 '+r.sourceModel+' · ' : '') + (r.surface === 'side' ? '侧聊' : '主面板') + ' · ' + (settings.join('、') || '默认策略'),
        '生成 '+seconds(r.modelMs)+(r.truncated ? '（截断后保留）' : '')+' · 首次展示 '+formatFullTime(r.shownAt)+' · 评价 '+formatFullTime(r.ratedAt),
    ];
    if (r.adoptedAt) lines.push('首次采纳 '+formatFullTime(r.adoptedAt));
    if (r.sentChars) lines.push('发送 '+formatFullTime(r.outcomeAt)+' · 发送长度 '+r.sentChars+' 字 · 与预测重合 '+r.sharedChars+' / '+r.text.length+' 字');
    for (const line of lines) meta.append(el('div','',line));
    row.append(title,meta);
    return row;
}

function renderReviews(host:HTMLElement, snapshot:Snapshot, ports:Ports) {
    const reviews = snapshot.reviews || [];
    const head = el('div','pred-review-head');
    head.append(el('div','us-card-title','预测评价 · '+reviews.length));
    host.append(head);
    if (!reviews.length) {
        head.append(el('span','us-card-sub','右键输入区的 Tab 即可评价预测'));
        return;
    }
    const counts = SUGGESTION_VERDICTS.map(o=>({...o,n:reviews.filter(r=>r.reason===o.key).length})).filter(o=>o.n);
    const count = (group:string) => counts.reduce((n,c)=>n+(c.group === group ? c.n : 0),0);
    head.append(createBadge({text:'正合我意 '+count('good'),tone:'success'}),createBadge({text:'需修改 '+count('partial')}),
        createBadge({text:'不合适 '+count('bad'),tone:'warn'}));
    const actions = el('div','pred-actions');
    const picker = createSelect({title:'筛选预测评价',variant:'compact',options:[{value:'',label:'全部评价'},
        ...counts.map(o=>({value:o.key,label:o.label+'（'+o.n+'）'}))]});
    const include = createCheckbox({label:'导出含预测原句'});
    const download = createButton({label:'导出 JSON',size:'sm',icon:'download',onClick:async ()=>{
        download.disabled = true;
        try {
            const data = predictionReviewExport(snapshot,picker.control.value,include.control.checked);
            const name = 'prediction-reviews-'+snapshot.range+(data.includeText ? '-with-text' : '')+'.json';
            const path = await ports.backend.SaveFileDialog(name);
            if (!path) return;
            await ports.backend.SaveFile(path,JSON.stringify(data,null,2),'lf',false,'utf-8');
            ports.flash('已导出 '+data.count+' 条预测评价');
        } catch (e) { ports.flash('导出评价失败：'+String((e as Error)?.message || e),true); }
        finally { download.disabled = false; }
    }});
    actions.append(picker.element,include.element,download);
    head.append(actions);
    const list = el('div','pred-reviews');
    host.append(list);
    function paint(page:number) {
        const filter = picker.control.value;
        const selected = reviews.filter(r=>!filter || r.reason === filter);
        const size = 5;
        list.replaceChildren(...selected.slice(page*size,(page+1)*size).map(reviewRow));
        if (selected.length <= size) return;
        const pager = el('div','pred-pager');
        pager.append(createButton({label:'上一页',size:'sm',disabled:page===0,onClick:()=>paint(page-1)}),
            el('span','us-card-sub',(page+1)+' / '+Math.ceil(selected.length/size)),
            createButton({label:'下一页',size:'sm',disabled:(page+1)*size>=selected.length,onClick:()=>paint(page+1)}));
        list.append(pager);
    }
    picker.control.addEventListener('change',()=>paint(0));
    paint(0);
}

export function renderPredictionStats(host:HTMLElement,snapshot:Snapshot,ports:Ports) {
    const stats = snapshot.suggestions || {};
    const header = el('div','us-card-head');
    header.append(el('div','us-card-title','预测下一句'),el('span','us-card-sub',snapshotRangeLabel(snapshot.range)+' · 按请求发起时间'));
    host.replaceChildren(header);
    if (!stats.requested && !snapshot.reviews?.length) {
        host.append(renderEmptyState({title:'所选时段暂无预测记录',hint:'右键输入区的 Tab 即可评价预测'}));
        return;
    }
    const outcomes = el('div','pred-outcomes us-card-sub');
    for (const [key,label] of [['direct','原样发送'],['edited','修改后发送'],['abandoned','采纳后放弃'],['dismissed','主动忽略'],
        ['hidden','生成时未展示'],['failed','失败或超时'],['filtered','过滤'],['cancelled','取消']]) {
        const item = el('span','',label+' ');
        item.append(el('b','',stats[key] || 0));
        outcomes.append(item);
    }
    host.append(renderPerformance(stats,ports.infoTip),outcomes);
    renderReviews(host,snapshot,ports);
}
