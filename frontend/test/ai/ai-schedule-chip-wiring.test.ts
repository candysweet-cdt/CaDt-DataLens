// ai-schedule-chip-wiring 接线守卫：头部「定时」胶囊的两个历史缺陷钉死。
// ① 点击无反应：togglePop 注入了 createAISchedule 却从没绑到 chip 上——弹层机制
//    （chips-pop kind=schedules）、renderSchedulePop 全就位，唯独差一行 addEventListener，
//    用户点胶囊永远没反应（实测，计时胶囊 ai-timer.js 有同款接线可对照）。
// ② 弹层内容口径：renderSchedulePop 只列绑定当前会话的任务，与胶囊角标同一口径。
// ③ 弹层按钮点不了：renderSchedulePop 内曾调 refreshSchedulesUI，成功后经
//    onSchedulesChanged → renderChipsPop → renderSchedulePop 无限递归，按钮在点击前
//    被反复销毁重建，mousedown/mouseup 落不到同一元素，click 永不触发（实测）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {stripTypes} from '../_helpers/source-normalize.ts';

const scheduleSrc = readFileSync(fileURLToPath(new URL('../../src/ai/settings/ai-schedule.ts', import.meta.url)), 'utf8');
// B5 起定时任务装配在 compose/settings-factory.ts：接线字符串的扫描面必须跟上，
// 否则搬进工厂的接线会整片逃过守卫（与 deps-contract 扩到 compose/ 同源）。
const settingsFactorySrc = readFileSync(fileURLToPath(new URL('../../src/ai/compose/settings-factory.ts', import.meta.url)), 'utf8');
const panelSrc = stripTypes(readFileSync(fileURLToPath(new URL('../../src/ai/ai-panel.ts', import.meta.url)), 'utf8'))
    + '\n' + settingsFactorySrc;

test('定时任务权限变化只提醒用户，实际任务仍投递', () => {
    const start = scheduleSrc.indexOf("if (effectiveScope === 'full'");
    assert.ok(start >= 0);
    const warning = scheduleSrc.slice(start, scheduleSrc.indexOf('if (session.archivedAt)', start));
    assert.match(warning, /flash\(detail, true\)/);
    assert.doesNotMatch(warning, /deliverAgentNotice/);
    assert.match(scheduleSrc.slice(start), /deliverAgentNotice\(session, \{\s*kind: 'schedule'/);
});

test('仅空闲正常退出的终端跳过唤醒，活动会话和异常退出继续通知', () => {
    const start = panelSrc.indexOf('notifyAITerminalExit:');
    assert.ok(start > 0);
    const body = panelSrc.slice(start, panelSrc.indexOf('refreshDockFill,', start));
    assert.match(body, /if \(\(code === 0 \|\| code === '0'\) && !streamOf\(sessionId\)\) return;/);
    assert.match(body, /deliverAgentNotice\(session, buildTerminalExitNotice/);
});

test('定时胶囊必须在工厂时绑 click → ctx.togglePop（与计时胶囊同款）', () => {
    assert.ok(scheduleSrc.includes("ctx.togglePop(schedChip)"),
        'ai-schedule.js 必须给头部胶囊绑 click → ctx.togglePop，否则点击永远无反应');
    assert.ok(/schedChip\.addEventListener\('click'/.test(scheduleSrc),
        '定时胶囊的 click 监听丢失');
    assert.ok(panelSrc.includes("toggleChipsPop('schedules', chip)"),
        'ai-panel.ts / settings-factory.ts 必须把 schedules 弹层开关注入 createAISchedule');
});

test('定时胶囊显隐与角标都是「绑定当前会话」口径', () => {
    assert.ok(scheduleSrc.includes("s.sessionId === sid"),
        'currentSessionTasks 必须按会话 id 过滤（胶囊是当前会话口径，不是应用级总数）');
    assert.ok(scheduleSrc.includes("chip.classList.toggle('hidden'"),
        '无任务时胶囊必须隐藏');
});

test('renderSchedulePop 必须是纯渲染，不得在内部调 refreshSchedulesUI（防递归重建打断点击）', () => {
    const sig = /function renderSchedulePop\(host: any[^)]*\) \{/.exec(scheduleSrc);
    const start = sig ? sig.index : -1;
    assert.ok(start > 0, '找不到 renderSchedulePop');
    // 取函数体到下一个顶层函数定义为止
    const end = scheduleSrc.indexOf('\n    function renderScheduleRow', start);
    assert.ok(end > start, '找不到 renderSchedulePop 的结束位置');
    const body = scheduleSrc.slice(start, end);
    assert.ok(!body.includes('refreshSchedulesUI'),
        'renderSchedulePop 内禁止调 refreshSchedulesUI：refresh → onSchedulesChanged → '
        + 'renderChipsPop → renderSchedulePop 会无限递归，弹层按钮在点击前被反复销毁，'
        + '导致「新建任务/全部管理」点不了。刷新应放在胶囊 click 处');
    // 「打开即拉最新」的刷新必须挪到胶囊点击处（在 togglePop 之前）
    assert.ok(/refreshSchedulesUI\(\);[\s\S]{0,80}ctx\.togglePop\(schedChip\)/.test(scheduleSrc),
        '打开弹层前应在胶囊 click 处拉一次最新列表，再 togglePop');
});
