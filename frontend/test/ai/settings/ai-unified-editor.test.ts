import test from 'node:test';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../../_helpers/ui-browser.ts';

const MODULES = ['./test/ai/settings/ai-unified-editor-fixture.ts'];

test('模型账号编辑器大一统：新建预设列表 / 草稿式保存 / 模型互斥 / 分组四段 / 用量统一', t => {
    // 模拟生产分包顺序：公共弹窗 CSS 可能晚于编辑器加载。
    const css = ['settings/ai-unified-editor.css', 'components/dialogs.css']
        .map(file => readFileSync(new URL(`../../../src/styles/${file}`, import.meta.url), 'utf8')).join('\n');
    inBrowser(t, MODULES, async ({runSmoke}, check) => { await runSmoke(check); }, css, '', {strict: true});
});
