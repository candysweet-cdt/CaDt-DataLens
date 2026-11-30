// @ts-check
// regex-worker.js：用户正则的 Worker 执行体（docs/unfinished-plans/new-features-roadmap.md §4.2）。
//
// 灾难性回溯会把主线程卡死，所以用户输入的正则一律在这颗 Worker 里跑；toolbox-pane.ts
// 200ms 收不到回包就 terminate() 本文件实例并重建。匹配/收集/替换的真正实现全在
// core/regex-test.js——这里只是消息壳，导出 handleRegexJob 供 Node 测试直接调用。

import {runRegexJob} from '../core/regex-test.ts';

/**
 * Worker 消息处理体（独立导出：测试不需要真 Worker 就能锁行为）。
 * @param {{id?: number, pattern?: string, flags?: string, text?: string,
 *          replacement?: string|null, limit?: number}|null|undefined} msg
 */
export function handleRegexJob(msg: { id?: number; pattern?: string; flags?: string; text?: string; replacement?: string | null; limit?: number; } | null | undefined) {
    return runRegexJob(msg);
}

// Worker 自举（{type:'module'} 环境）：主包不 import 本文件的执行体，只有这里会跑；
// Node 测试环境没有 self，直接跳过。
if (typeof self !== 'undefined') {
    self.onmessage = (e) => {
        self.postMessage(handleRegexJob(e && e.data));
    };
}
