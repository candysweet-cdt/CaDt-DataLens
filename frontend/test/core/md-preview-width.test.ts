// md-preview-width.test.ts：Markdown 预览宽度档位表与 CSS 换算。
// 口径与 AI 内容宽度一致：auto 是默认档（min(容器宽度, 1320px)），'0' 为不限宽跟随。
import test from 'node:test';
import assert from 'node:assert/strict';
import {MD_PREVIEW_AUTO_MAX, MD_PREVIEW_WIDTH_OPTIONS, mdPreviewWidthCss, mdPreviewWidthLabel, normalizeMdPreviewWidth} from '../../src/core/md-preview-width.ts';

test('档位表：auto 排第一（默认档），档位值不重复', () => {
    assert.equal(MD_PREVIEW_WIDTH_OPTIONS[0][0], 'auto');
    const values = MD_PREVIEW_WIDTH_OPTIONS.map(([value]) => value);
    assert.deepEqual(values, ['auto', '720', '860', '920', '1100', '1300', '0']);
    assert.equal(new Set(values).size, values.length);
    // 每档都带菜单标签，不允许空文案（空标签在弹出层里是一行空白）
    for (const [, label] of MD_PREVIEW_WIDTH_OPTIONS) assert.ok(label);
});

test('mdPreviewWidthLabel：auto / 跟随 / 固定像素', () => {
    const cases = [
        ['auto', '自动'],
        ['0', '跟随'],
        ['720', '720px'],
        ['1300', '1300px'],
        [undefined, '自动'],
        ['', '自动'],
        [null, '自动'],
    ];
    for (const [value, expected] of cases) assert.equal(mdPreviewWidthLabel(value), expected, 'label ' + String(value));
});

test('mdPreviewWidthCss：auto = min(100%, 上限)，跟随 = none，其余像素', () => {
    assert.equal(mdPreviewWidthCss('auto'), 'min(100%, ' + MD_PREVIEW_AUTO_MAX + 'px)');
    assert.equal(mdPreviewWidthCss(undefined), 'min(100%, ' + MD_PREVIEW_AUTO_MAX + 'px)');
    assert.equal(mdPreviewWidthCss('0'), 'none');
    assert.equal(mdPreviewWidthCss('920'), '920px');
    assert.equal(MD_PREVIEW_AUTO_MAX, 1320);
});

test('normalizeMdPreviewWidth：非法值回落自动档', () => {
    const s = {mdPreviewWidth: '999'};
    assert.equal(normalizeMdPreviewWidth(s), 'auto');
    assert.equal(s.mdPreviewWidth, 'auto');
    assert.equal(normalizeMdPreviewWidth(null), 'auto');
});

test('normalizeMdPreviewWidth：旧默认「跟随」/ 920px 一次性迁到自动档', () => {
    // 旧默认「跟随窗口宽度」→ 自动，标记落盘后不再重复迁移
    // 迁移标记随后由实现写到这个对象上 → 放宽
    const follow: any = {mdPreviewWidth: '0'};
    assert.equal(normalizeMdPreviewWidth(follow), 'auto');
    assert.equal(follow.mdWidthAutoDefaultMigrated, true);
    follow.mdPreviewWidth = '0';
    assert.equal(normalizeMdPreviewWidth(follow), '0', '迁移只跑一次，之后手动选的「跟随」保留');

    // 更早的 920px 出厂默认 → 自动；之后手动选回 920px 必须保留
    const legacy = {mdPreviewWidth: '920'};
    assert.equal(normalizeMdPreviewWidth(legacy), 'auto');
    legacy.mdPreviewWidth = '920';
    assert.equal(normalizeMdPreviewWidth(legacy), '920');

    // 合法固定档位原样保留
    const fixed = {mdPreviewWidth: '1100'};
    assert.equal(normalizeMdPreviewWidth(fixed), '1100');
});
