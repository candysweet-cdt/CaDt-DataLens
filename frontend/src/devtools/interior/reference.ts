import {Button, createDragReorder, createImageLightbox, createProgressBar, createSegmentedControl} from '../../core/ui/public.ts';
import {el} from '../../core/dom.ts';


import {copyTextToClipboard} from '../../core/clipboard.ts';

type Reference = {
    label: string;
    difference: string;
    mount(root: HTMLElement, specimen: HTMLElement, signal: AbortSignal): void;
};

// The current helper is window-lifetime (resize and theme subscriptions). Just like
// its editor use, reuse one instance and move its own mount between lab specimens.
let imageReference: {box: HTMLElement; viewer: ReturnType<typeof createImageLightbox>} | undefined;

export const references: Partial<Record<string, Reference>> = {
    'lightbox': {
        label:'现有 · DataLens 图片查看',
        difference:'现有灯箱已经能缩放和平移。候选额外提供多图切换、缩略图、过渡和退出回焦，不建议平行维护两套。',
        mount(root,specimen,signal) {
            const img=specimen.querySelector<HTMLImageElement>('.coast-open img');
            if(!img) return;
            if(!imageReference) {
                const box=el('div','ci-image-base');
                imageReference={box,viewer:createImageLightbox(box)};
            }
            const {box,viewer}=imageReference;
            const preview=img.cloneNode(true) as HTMLImageElement;
            preview.className='ci-ref-image';
            root.append(preview,Button({label:'用现有控件查看',icon:'expand-diagonal',size:'sm',onClick:()=>viewer.open(preview,preview.src,preview.alt)}),box);
            signal.addEventListener('abort',()=>{viewer.close();box.remove()},{once:true});
        },
    },
    'show-more': {
        label:'基准 · 浏览器折叠说明',
        difference:'基准用原生折叠，没有过渡；候选保留三行预览，并重算宽度变化后的全文高度。',
        mount(root,specimen) {
            const copy=specimen.querySelector('.more-text');
            const details=el('details','ci-ref-note');
            details.append(el('summary','','关于这次导入'));
            if(copy) details.append(copy.cloneNode(true));
            root.append(details);
        },
    },
    'reorder-list': {
        label:'现有 · DataLens 拖拽排序',
        difference:'现有通用内核使用 HTML 拖放。候选增加键盘移动、撤销和按钮备选，仍需验证与真实业务列表的集成。',
        mount(root,specimen,signal) {
            const labels=Array.from(specimen.querySelectorAll('.task')).map(node=>node.textContent||'');
            const list=el('ol','ci-ref-order');
            labels.forEach((label,i)=>{
                const row=el('li','ci-ref-item',label);
                row.dataset.dragId=String(i+1);
                list.append(row);
            });
            root.append(list);
            const drag=createDragReorder({
                container:list,itemSelector:'.ci-ref-item',mode:'shift',autoScroll:false,
                onDrop:(from,to,before)=>{
                    const rows=Array.from(list.children) as HTMLElement[];
                    const a=rows.find(row=>row.dataset.dragId===from),b=rows.find(row=>row.dataset.dragId===to);
                    if(a&&b&&a!==b) {if(before) b.before(a);else b.after(a)}
                }
            });
            signal.addEventListener('abort',()=>drag.destroy(),{once:true});
        },
    },
    'copy-button': {
        label:'现有 · 按钮与复制能力',
        difference:'两边使用同一个本地剪贴板入口。候选的成功/错误提示在按钮内切换，宽度不跳变。',
        mount(root,_specimen,signal) {
            const message=el('p','ci-reference-status','只复制固定示例文件名。');message.setAttribute('role','status');
            root.append(el('code','','report-2026.csv'),Button({label:'复制文件名',icon:'copy',size:'sm',onClick:()=>{
                void copyTextToClipboard('report-2026.csv').then(ok=>{if(!signal.aborted)message.textContent=ok?'已复制示例文件名。':'无法写入剪贴板。'});
            }}),message);
        },
    },
    'loading-button': {
        label:'基准 · DataLens 按钮与进度条',
        difference:'两种方案使用同一套按钮外观。基准在按钮外显示进度、结果；候选在按钮内显示阶段并防重。',
        mount(root,_specimen,signal) {
            const {element,setPercent}=createProgressBar();
            const status=el('p','ci-reference-status','只模拟本地检查，不发请求。');status.setAttribute('role','status');
            let timer=0;
            const start=Button({label:'测试连接',icon:'refresh',size:'sm',onClick:()=>{
                start.disabled=true;setPercent(35);status.textContent='正在检查示例…';
                timer=window.setTimeout(()=>{start.disabled=false;setPercent(100);status.textContent='连接成功（模拟）。'},1000);
            }});
            root.append(start,element,status);
            signal.addEventListener('abort',()=>clearTimeout(timer),{once:true});
        },
    },
    'segmented-control': {
        label:'现有 · DataLens 分段控件',
        difference:'标准控件已有选中、滑块与键盘交互；候选主要增加内容随选项变化的过渡效果。',
        mount(root,_specimen,signal) {
            const status=el('p','ci-reference-status','当前周期：周');
            const ctl=createSegmentedControl(['日','周','月','季'].map(value=>({label:value,value})),
                {ariaLabel:'周期',value:'周',semantics:'radio',onChange:v=>{status.textContent='当前周期：'+v;}});
            root.append(ctl.element,status);
            signal.addEventListener('abort',()=>ctl.destroy(),{once:true});
        },
    },
};
