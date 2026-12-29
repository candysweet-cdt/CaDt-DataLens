// 顾问选择器真 DOM：独立选型不切主模型、清空、失效、忙碌与 Esc。
import test from 'node:test';
import {inBrowser} from '../../_helpers/ui-browser.ts';

const MODULES = ['./test/_helpers/ai-advisor-fixture.ts'];
test('顾问选择器（真 DOM）：选择/过滤/清除、失效与浮层关闭', t => {
    inBrowser(t, MODULES, async ({verifyAdvisorPicker}, check) => {
        await verifyAdvisorPicker(check);
    }, '', '', {strict: true});
});
