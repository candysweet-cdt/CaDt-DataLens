// @ts-check
// structure-worker.js：结构解析 Web Worker 入口（parseStructureWithOutline 在子线程跑，主线程不卡）。
import {parseStructureWithOutline} from './structure.js';

self.onmessage = (event) => {
    const data = event.data || {};
    try {
        const result = parseStructureWithOutline(data.name, data.text);
        self.postMessage({id: data.id, ok: true, result});
    } catch (e) {
        self.postMessage({id: data.id, ok: false, error: String((e && /** @type {{message?: string}} */ (e).message) || e)});
    }
};
