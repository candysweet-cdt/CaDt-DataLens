// @ts-check
// mounters.js：开发域两个应用页面（接口调试 / 工具箱）的挂载器集合。
// main.js 组合根以 spread 接线（照 shell/plugin-host-wiring 的 pluginPageMounters 先例）——
// 组合根只传 deps getter，页面实现与页面清单不进 main.js（main-file-size-guard 只减不增）。
//
// deps：{backend, flash, openVirtualDoc, openPath} getter 活引用（两个页面各取所需）。

import {createHttpPage} from './http/http-page.js';
import {createToolboxPane} from './toolbox-pane.js';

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
    };
}
