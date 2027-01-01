// plot-sliders.ts：二维曲线和三维曲面共用的参数滑块。
// 数值按声明顺序写入新视图，恢复状态时不重复触发输入事件。
import {el} from '../dom.ts';
import {createSlider} from '../ui/public.ts';
import {plotValueLabel} from './plot-geometry.ts';
import type {PlotSpec} from './plot-expression.ts';

export function createPlotSliders<T extends {values: readonly number[]}>(spec: Pick<PlotSpec, 'sliders'>,
    nav: {get: () => T; set: (view: T) => void}) {
    const panel = el('div', 'ai-plot-params');
    const controls = spec.sliders.map(({name, min, max, value, step}, i) => {
        const row = el('label', 'ai-plot-param', name);
        const slider = createSlider({min, max, step, value, format: (n: number) => plotValueLabel(n, 8),
            attrs: {'aria-label': '参数 ' + name}, onInput(n: number) {
                const view = nav.get();
                const values = [...view.values];
                values[i] = n;
                nav.set({...view, values});
            }});
        // 整数端点时原生 range 默认取整，省略步长也应保留小数初值。
        if (step === undefined) {
            slider.control.step = 'any';
            slider.setValue(value);
        }
        row.append(slider.element);
        panel.append(row);
        return slider;
    });
    return {panel, sync: (view: T) => controls.forEach((s, i) => s.setValue(view.values[i]))};
}
