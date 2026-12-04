// workspace-crumbs.test.mjs：标题栏面包屑域里项目徽标的纯函数契约。
// projectBadgeText 从 main.ts 下沉到这里（面包屑与标题栏项目弹层共用）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {projectBadgeText} from '../../src/shell/workspace/workspace-crumbs.ts';

test('项目徽标：取前两个词的首字母，驼峰也切词', () => {
    assert.equal(projectBadgeText('CaDt-DataLens'), 'CD');
    assert.equal(projectBadgeText('my-project.name'), 'MP', '超过两个词只取前两个');
    assert.equal(projectBadgeText('OpenAI'), 'OA', '小写接大写处切词');
    assert.equal(projectBadgeText('项目 X'), '项X', '中文按字符算一个词');
});

test('项目徽标：只有一个词取首字母，空名给「?」', () => {
    assert.equal(projectBadgeText('datalens'), 'D');
    assert.equal(projectBadgeText('项目'), '项');
    assert.equal(projectBadgeText(''), '?');
    assert.equal(projectBadgeText(null), '?');
    assert.equal(projectBadgeText(undefined), '?');
    assert.equal(projectBadgeText('---'), '?', '只剩分隔符也算空名');
});
