// core/ui/progress.ts：轨道 + 填充的进度条（唯一体）。
// 只负责「按百分比写填充宽度」与 aria 状态；文案、标签位置、行布局都留给调用方——
// 各调用方（批量转换 / 桌面端安装进度 / 更新下载）的标签位置本来就不一样，抽进组件只会变成没人敢改的全能工厂。
// 调用方应缓存返回的句柄、只调 setPercent：每次重绘都重建节点会把 width 过渡打断，也让同值跳过失效。

import {el} from '../dom.ts';

export type ProgressBar = {
    element: HTMLElement;
    fill: HTMLElement;
    setPercent: (p: number) => void;
};

/**
 * 建一条进度条。percent 取值 0–100，越界钳制；同值重复写入会跳过（流式回调里省重排）。
 * @param {{className?: string, percent?: number}} [o] className 挂到轨道上，供调用方做局部尺寸覆盖
 */
export function createProgressBar(o: { className?: string; percent?: number; } = {}): ProgressBar {
    const track = el('div', 'app-progress' + (o.className ? ' ' + o.className : ''));
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    const fill = el('div', 'app-progress-fill');
    track.appendChild(fill);

    let current = -1;
    function setPercent(p: number) {
        const raw = Number(p);
        // NaN / undefined 这类「没有数」归 0；±Infinity 交给钳制（分母为 0 算出的「超额完成」该钉在满格，
        // 而不是从高位掉回 0%）。null 与 '' 被 Number() 转成 0，天然落在「无数据」这一侧。
        const next = Number.isNaN(raw) ? 0 : Math.max(0, Math.min(100, raw));
        if (next === current) return;
        current = next;
        fill.style.width = next + '%';
        track.setAttribute('aria-valuenow', String(Math.round(next)));
    }

    setPercent(o.percent == null ? 0 : o.percent);
    return {element: track, fill, setPercent};
}
