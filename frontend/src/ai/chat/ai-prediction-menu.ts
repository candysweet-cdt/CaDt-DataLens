// ai-prediction-menu.ts：主面板和侧聊共用的预测评价浮层。
// 始终绑定右键时的预测，位置跟随 Tab；关闭与记录写入互不等待。
import {el} from '../../core/dom.ts';
import {iconSvg} from '../../core/icons.ts';
import {attachDismissibleLayer, createMenuSurface, placePopover} from '../../core/ui/public.ts';
import {SUGGESTION_VERDICTS} from '../../core/ai-settings/suggestion-review.ts';
import type {PredictionReviewEditor} from './ai-prediction-review.ts';

// 同屏只保留一个评价菜单：打开句柄由菜单模块自己管，调用方不持有状态。
let activeClose: (() => void) | undefined;

/** 关掉当前打开的评价菜单；没有打开时是空操作。 */
export function closePredictionMenu() {
    activeClose?.();
}

type Reason = NonNullable<PredictionReviewEditor['reason']>;
const glyphs: Record<Reason,string> = {
    exact:'thumb-up', close:'edit-square', intent:'locate', repeat:'copy',
    voice:'message-voice', verbose:'text-lines', unneeded:'eye-off',
};

export function showPredictionMenu(anchor:HTMLElement, editor:PredictionReviewEditor | undefined,
    flash:(message:string,error?:boolean)=>void) {
    if (!editor || !anchor.isConnected) return;
    activeClose?.();
    const previous = document.activeElement;
    const controller = new AbortController();
    const {signal} = controller;
    const close = () => controller.abort();
    activeClose = close;
    const {element:menu,item,focusInitial} = createMenuSurface('ai-prediction-menu','评价本次预测');
    const header = el('div','apr-header');
    const privacy = el('span','apr-privacy','仅本地记录');
    privacy.insertAdjacentHTML('afterbegin',iconSvg('lock',14));
    header.append(el('strong','','这次预测怎么样？'),privacy);
    const quick = el('div','apr-quick');
    const reasons = el('div','apr-reasons');
    menu.append(header,quick,el('div','apr-divider','不太合适'),reasons);

    const commit = async (reason?:Reason) => {
        if (signal.aborted) return;
        close();
        try {
            await editor.set(reason);
            flash(reason ? '已保存预测评价' : '已撤回预测评价');
        } catch (e) { flash('预测评价未保存：' + String((e as Error)?.message || e),true); }
    };
    for (const {key,label,group} of SUGGESTION_VERDICTS) {
        const isQuick = group !== 'bad';
        const selected = editor.reason === key;
        const row = item({label,icon:glyphs[key],iconSize:isQuick ? 20 : 16,appearance:'plain',
            className:'apr-option apr-'+group,onClick:()=>commit(key)},selected);
        if (selected) {
            const mark = el('span','apr-check');
            mark.innerHTML = iconSvg('check',16);
            row.append(mark);
        }
        (isQuick ? quick : reasons).append(row);
    }
    if (editor.reason) {
        const foot = el('div','apr-footer');
        const saved = el('span','apr-saved','已记录');
        saved.insertAdjacentHTML('afterbegin',iconSvg('circle-check',14));
        const undo = item({appearance:'plain',className:'apr-undo',icon:'undo',label:'撤回评价',onClick:()=>commit()});
        foot.append(saved,undo);
        menu.append(foot);
    }
    document.body.append(menu);
    anchor.setAttribute('aria-expanded','true');
    attachDismissibleLayer({id:'ai-prediction-menu',kind:'menu',element:menu,outside:true,close},signal);
    function position() {
        const rect = anchor.getBoundingClientRect();
        const above = rect.top - 17;
        const below = window.innerHeight - rect.bottom - 17;
        const top = above >= below || above >= menu.scrollHeight + 2;
        const room = Math.max(1, top ? above : below);
        menu.style.maxHeight = Math.floor(room) + 'px';
        menu.classList.toggle('apr-compact',room < 395);
        placePopover(menu,anchor,{placement:top ? 'top' : 'bottom',align:'center',gap:9});
    }
    position();
    const observer = new ResizeObserver(() => {
        if (!anchor.isConnected || !anchor.getClientRects().length) close();
        else position();
    });
    observer.observe(anchor);
    signal.addEventListener('abort',()=>{
        if (activeClose === close) activeClose = undefined;
        observer.disconnect();
        const restore = menu.contains(document.activeElement);
        menu.remove();
        anchor.removeAttribute('aria-expanded');
        if (restore && previous instanceof HTMLElement && previous.isConnected) previous.focus({preventScroll:true});
    },{once:true});
    window.addEventListener('resize',close,{signal});
    window.addEventListener('blur',close,{signal});
    document.addEventListener('scroll',event=>{
        if (event.target instanceof Node && event.target.contains(anchor)) close();
    },{signal,capture:true});
    quick.addEventListener('keydown',event=>{
        if (event.isComposing || event.defaultPrevented || !['ArrowLeft','ArrowRight'].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        quick.querySelector<HTMLButtonElement>('button:not(:focus)')?.focus();
    },{signal});
    menu.addEventListener('focusout',event=>{
        if (event.relatedTarget instanceof Node && !menu.contains(event.relatedTarget)) close();
    },{signal});
    focusInitial();
    return close;
}
