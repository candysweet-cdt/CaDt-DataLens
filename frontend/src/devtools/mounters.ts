// mounters.js：开发域两个应用页面（接口调试 / 工具箱）的挂载器集合。
// main.js 组合根以 spread 接线（照 plugin/plugin-host-wiring 的 pluginPageMounters 先例）——
// 组合根只传 deps getter，页面实现与页面清单不进 main.js（main-file-size-guard 只减不增）。
//
// deps：{backend, flash, openVirtualDoc, openPath} getter 活引用（两个页面各取所需）。

import {createHttpPage} from './http/http-page.ts';
import {createToolboxPane} from './toolbox-pane.ts';
import {INTERIOR_EVALUATION, INTERIOR_PAGE_ID} from '../core/app-pages.ts';

/**
 * @param {object} deps
 * @returns {Record<string, (root: HTMLElement, workspace?: string) => (() => void)|undefined>}
 */
export function devtoolsPageMounters(deps: object): Record<string, (root: HTMLElement, workspace?: string) => (() => void) | undefined> {
    return {
        // 接口调试：请求发送在 Go 侧（internal/httpclient），响应当数据开虚拟标签页走
        // JSONPath / 树 / 表格全链（docs/unfinished-plans/http-debug-client.md）
        'http-client': (root) => createHttpPage(deps).mount(root),
        // 工具箱：转换引擎在 core/codec.js + core/humanize.js（docs/unfinished-plans/codec-toolbox.md）
        'codec-toolbox': (root) => createToolboxPane(deps).mount(root),
        ...(INTERIOR_EVALUATION ? {[INTERIOR_PAGE_ID]: mountEvaluationOnDemand} : {}),
    };
}

function mountEvaluationOnDemand(root: HTMLElement): () => void {
    let unmount: (() => void) | undefined;
    let closed = false;
    root.textContent = '正在加载评测页…';
    void import('./interior/page.ts').then(({mountEvaluation}) => {
        if (closed) return;
        root.replaceChildren();
        unmount = mountEvaluation(root);
    }).catch(error => {
        if (closed) return;
        root.textContent = '组件评测页未能加载，请关闭后重试。';
        console.warn('[interior-evaluation]', error);
    });
    return () => {
        closed = true;
        unmount?.();
    };
}
