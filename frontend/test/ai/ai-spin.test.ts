// 会话列表「运行中」转环的相位对齐（ai/core/ai-spin.ts）。
// 背景：renderSessionList 每次刷新整树重建，转环动画若从 0 开始，运行中的列表每次刷新都会
// 「转一点又归零」，看起来像卡住跳动。这里钉住对齐公式与周期常量。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {AI_SPIN_PERIOD_MS, spinPhaseDelayMs} from '../../src/ai/core/ai-spin.ts';

const APP_CSS = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'styles', 'app.css'), 'utf8');

test('相位落在 [0, 周期) 的负延迟', () => {
    assert.equal(spinPhaseDelayMs(0), 0);
    assert.equal(spinPhaseDelayMs(100), -100);
    assert.equal(spinPhaseDelayMs(899), -899);
    assert.equal(spinPhaseDelayMs(900), 0);
    assert.equal(spinPhaseDelayMs(950), -50);
    assert.equal(spinPhaseDelayMs(1800 + 450), -450);
});

test('负值 / 小数时间同样取模（相位不跳）', () => {
    assert.equal(spinPhaseDelayMs(-100), -800);
    assert.equal(spinPhaseDelayMs(-1000), -800);
    assert.equal(spinPhaseDelayMs(-901), -899);
    assert.ok(Math.abs(spinPhaseDelayMs(1234.5) - (-334.5)) < 1e-9);
});

test('非有限时间与非法周期走兜底', () => {
    assert.equal(spinPhaseDelayMs(Number.NaN), 0);
    assert.equal(spinPhaseDelayMs(Number.POSITIVE_INFINITY), 0);
    assert.equal(spinPhaseDelayMs(1200, 0), -300);
    assert.equal(spinPhaseDelayMs(1200, Number.NaN), -300);
    assert.equal(spinPhaseDelayMs(1200, -900), -300);
});

test('周期常量与 app.css 的动画时长一致（双写漂移护栏）', () => {
    const block = APP_CSS.match(/\.ai-session-status-spin\s*\{[^}]*\}/)?.[0] || '';
    const seconds = Number((block.match(/animation:\s*ai-spin\s+([\d.]+)s/) || [])[1]);
    assert.ok(Number.isFinite(seconds) && seconds > 0, '找不到 .ai-session-status-spin 的动画时长');
    assert.equal(AI_SPIN_PERIOD_MS, Math.round(seconds * 1000));
});
