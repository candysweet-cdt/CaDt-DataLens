// ai-usage-render.test.mjs —— 用量渲染纯函数（phase5 C1 自 ai-panel.js 拆出）。
// 覆盖 usageItemVisual 的四条分支与 formatCountCompact 的缩写档位；
// renderQuotaPill 是 DOM 绘制 + 面板状态注入，接线由 ai-panel-file-size-guard 与
// module-scope 裸用扫描守着，这里不重复。
import test from 'node:test';
import assert from 'node:assert/strict';
import {usageItemVisual, formatCountCompact} from '../../../src/ai/usage/ai-usage-render.ts';

test('usageItemVisual：百分比型按「已用」画进度，百分比钳到 0-100', () => {
    const v = usageItemVisual({unit: '%', used: 8, remaining: 92, total: 100, label: '5h', value: '8%'});
    assert.equal(v.pct, 8);
    assert.equal(v.invalid, false);
});

test('usageItemVisual：余额型（remaining/total）按已用比例画进度', () => {
    const v = usageItemVisual({remaining: 25, total: 100, label: '余额', value: '$25'});
    assert.equal(v.pct, 75);
});

test('usageItemVisual：余额型无比例（pct === null）不画圆环', () => {
    const v = usageItemVisual({label: '余额', value: '$25'});
    assert.equal(v.pct, null);
});

test('usageItemVisual：total 为 0 / 非法条目不画圆环且标 invalid', () => {
    assert.equal(usageItemVisual({remaining: 1, total: 0}).pct, null);
    const bad = usageItemVisual({isValid: false, invalidMessage: '已失效'});
    assert.equal(bad.invalid, true);
    assert.equal(bad.pct, null);
    assert.equal(usageItemVisual(null).invalid, true);
});

test('usageItemVisual：有 label+value 用原文，planName 前缀被剥掉', () => {
    assert.equal(usageItemVisual({label: 'x', value: '8%'}).text, '8%');
    assert.equal(usageItemVisual({label: 'x', value: 'Pro 8%', planName: 'Pro'}).text, '8%');
});

test('formatCountCompact：K/M 缩写档位与非法入参', () => {
    assert.equal(formatCountCompact(500), '500');
    assert.equal(formatCountCompact(1500), '1.5K');
    assert.equal(formatCountCompact(1e6), '1M');
    assert.equal(formatCountCompact(2.5e6), '2.5M');
    assert.equal(formatCountCompact(NaN), '—');
    assert.equal(formatCountCompact(0.5), '0.50');
});
