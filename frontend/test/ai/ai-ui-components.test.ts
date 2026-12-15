import test from 'node:test';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../_helpers/ui-browser.ts';

const css = ['app', 'settings', 'ai', 'overlay'].map(f =>
    readFileSync(new URL('../../src/styles/' + f + '.css', import.meta.url), 'utf8')).join('\n');

test('会话、群聊和工具卡通过公共组件保留焦点、菜单、流式刷新和工具动作', t => {
    inBrowser(t, ['./test/_helpers/ai-ui-fixture.ts'], async ({verifyAISurfaces}, check) => {
        await verifyAISurfaces(check);
    }, css + '\n* {transition-duration:0s!important}');
});
