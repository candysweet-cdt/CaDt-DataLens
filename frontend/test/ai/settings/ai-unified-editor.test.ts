import test from 'node:test';
import {inBrowser} from '../../_helpers/ui-browser.ts';

const MODULES = ['./test/ai/settings/ai-unified-editor-fixture.ts'];

test('模型账号编辑器大一统：新建预设列表 / 草稿式保存 / 模型互斥 / 分组四段 / 用量统一', t => {
    inBrowser(t, MODULES, async ({runSmoke}, check) => { await runSmoke(check); }, '', '', {strict: true});
});
