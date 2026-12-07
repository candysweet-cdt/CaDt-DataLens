// range-fill.ts：自绘滑杆的填充比例同步（--slider-fill）。
//
// 起因（2026-12-07）：新版 Chromium 的原生 range 未填充轨道是**固定深灰**（浅色主题下
// 也是 #3b3b3b），与设置页薄荷绿 on 色同框刺眼；而 CSS 覆盖 ::-webkit-slider-runnable-track
// 背景会把 accent 填充一并抹掉（填充就是 UA 画在轨道背景里的），color-scheme 也不影响轨道。
// 所以 app.css 对 input[type="range"] 全站自绘，填充段写成
// `linear-gradient(to right, var(--switch-on-bg) var(--slider-fill), var(--line) var(--slider-fill))`，
// 比例由本模块负责写入，来源三个：
//   1. 导入时全量扫一遍（deferred script，静态 HTML 里的滑杆此时已存在）；
//   2. `input` 事件委托（该事件冒泡，一个监听覆盖全站实时联动，含 AI / 阅读 / 终端域）；
//   3. MutationObserver 兜动态创建的滑杆（form-controls / ai-model-picker / reading-view），
//      按帧去抖，只补同步不重复触发。
// min/max 属性缺失时按 0..100 兜底（与浏览器默认一致）。

function syncRange(el: HTMLInputElement): void {
    const min = Number(el.min || 0);
    const max = Number(el.max || 100);
    const val = Number(el.value || 0);
    const pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
    el.style.setProperty('--slider-fill', pct.toFixed(2) + '%');
}

function sweep(root: ParentNode = document): void {
    root.querySelectorAll('input[type="range"]').forEach((el) => syncRange(el as HTMLInputElement));
}

document.addEventListener('input', (e) => {
    const t = e.target;
    if (t instanceof HTMLInputElement && t.type === 'range') syncRange(t);
});

let raf = 0;
const mo = new MutationObserver(() => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
        raf = 0;
        sweep();
    });
});
mo.observe(document.documentElement, { childList: true, subtree: true });

sweep();
