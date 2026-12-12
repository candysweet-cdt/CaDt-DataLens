// 表单控件「通用替换」的静态护栏。
//
// 此前只针对某个 textarea 打补丁，各主题各自硬编码了偏蓝的
// --field-focus-bg，运行时动态创建的裸 checkbox / select 仍是浏览器原生外观。
// 现在统一成「主题变量 + 全局零特异性兜底」，这两条断言防止以后又退化成
// 逐处硬编码 / 逐处补 CSS。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {compileBuiltInThemeCss} from '../../src/core/theme/theme-model.ts';
import {readAllStyles} from '../_helpers/css.ts';

const css = readAllStyles();
const themeCss = compileBuiltInThemeCss();

test('所有主题的聚焦底色都走统一中性变量，不再有硬编码蓝色', () => {
    const defs = [...themeCss.matchAll(/--field-focus-bg:\s*([^;]+);/g)].map((m) => m[1].trim());
    // 主题体系重构后软件主题只剩深色 / 浅色两套（原九套降级为代码主题，
    // 代码主题块只管编辑器观感，不碰聚焦底色这类界面变量）
    assert.equal(defs.length, 2, '软件主题的聚焦底色定义数量异常：' + defs.length);
    for (const value of defs) {
        assert.equal(value, 'var(--hover)', '发现硬编码聚焦底色：' + value);
    }
});

test('原生 checkbox / radio / 无 class select 有全局零特异性兜底，且排除自绘开关', () => {
    assert.ok(css.includes(':where(input[type="checkbox"]'), '缺少 checkbox 全局兜底');
    assert.ok(css.includes('input[type="radio"]'), '缺少 radio 全局兜底');
    assert.ok(css.includes(':where(select:not([class]))'), '缺少无 class select 全局兜底');
    assert.ok(css.includes(':not(:is(.set-switch input))'), '必须排除已自绘的 .set-switch input');
});

test('禁用态开关用实体描边标轮廓，不拿 opacity 整体压平', () => {
    // 事故（2026-12-11 作者反馈「禁用态看不清」）：轨道基规则是 border:none，
    // 禁用态只写 border-color → 描边压根不渲染；再叠 opacity:.4 把填充一起压掉，
    // 浅色主题下轨道对白底只剩 1.03:1，整个开关近乎隐形。
    const track = css.match(/\.set-switch input:disabled ~ \.set-switch-track\s*\{([\s\S]*?)\}/);
    assert.ok(track, '缺少禁用态轨道规则');
    assert.match(track[1], /border:\s*1px solid var\(--line-strong\)/, '禁用态必须用实体描边标出轮廓');
    assert.ok(!/opacity\s*:/.test(track[1]), '轨道不得靠 opacity 降透明（会把轮廓一起抹掉）');

    const thumb = css.match(/\.set-switch input:disabled ~ \.set-switch-thumb\s*\{([\s\S]*?)\}/);
    assert.ok(thumb, '缺少禁用态滑块规则');
    assert.match(thumb[1], /background:\s*var\(--muted\)/, '滑块要用在轨道上看得清的灰');
    assert.ok(!/opacity\s*:/.test(thumb[1]), '滑块同样不得整片降透明度');
});
