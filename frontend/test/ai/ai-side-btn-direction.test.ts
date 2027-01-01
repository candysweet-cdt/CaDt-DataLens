// 换侧入口移至更多菜单。静态模板不再占用头部按钮位，
// 方向、可见性及点击行为由 ai-settings-menus.test.ts 覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {readAllStyles} from '../_helpers/css.ts';

test('标题栏保留更多入口，不再创建换侧按钮或依赖它定位摘要', () => {
    const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
    const refs = readFileSync(new URL('../../src/ai/panel/ai-dom-refs.ts', import.meta.url), 'utf8');
    assert.match(html, /id="ai-more"/);
    assert.doesNotMatch(html, /id="ai-side-btn"/);
    assert.doesNotMatch(refs, /#ai-side-btn/);
    assert.doesNotMatch(readAllStyles(), /#ai-side-btn/);
});
