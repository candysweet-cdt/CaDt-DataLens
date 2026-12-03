// core/scroll-styles.ts：代码视图滚动手感的选项表（**单一来源**）。
//
// 为什么在 core：这张表同时被两侧需要——编辑器实现按 mode/factor/duration 跑动画，
// 设置页只用 value/label 渲染下拉。原先它躺在 editor/engine/editor-smooth-scroll.ts 里，
// 设置域就得反向 import 编辑器（settings tier2 → editor tier2，R2 违规、且与
// settings→editor 的另一条边凑成环）。表是纯数据，下沉到 core 层谁都能用，边就没了。

export interface ScrollStyle {
    value: string;
    label: string;
    mode: 'exp' | 'duration' | 'off';
    factor?: number;
    duration?: number;
    desc: string;
}

// value 落盘，label 给用户看，mode 决定算法：
// - exp：累积目标 + 指数逼近，factor 越大越快；连续滚动不断推高目标，跟手不拖尾。
// - duration：固定时长 easeOut，每格重启一段（VSCode 风格），干脆利落。
export const SCROLL_STYLES: ScrollStyle[] = [
    {value: 'standard', label: '标准', mode: 'exp', factor: 0.5, desc: '均衡跟手（默认）'},
    {value: 'swift', label: '迅捷', mode: 'exp', factor: 0.7, desc: '最快、最跟手'},
    {value: 'brisk', label: '轻快', mode: 'duration', duration: 80, desc: '短促的 VSCode 风格'},
    {value: 'off', label: '关闭', mode: 'off', desc: '恢复原生逐行硬切'},
];

export const DEFAULT_SCROLL_STYLE = 'standard';
