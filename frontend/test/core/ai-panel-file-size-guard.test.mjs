// ai-panel.js 拆分守卫：行数基线只减不增 + 已迁出域回流锚点。
//
// 背景（2026-11-29）：phase4（docs/finished-plans/frontend-split-phase4.md）2026-11-24 收口时
// 19,474 行，收口后 5 天涨到 22,876 行（+17.5%）——收口后的 11 个新特性无一例外内联进主文件，
// 而 39 个兄弟工厂模式（factory + 显式 deps 注入）现成可用。main.js 已有同类护栏
// （main-file-size-guard.test.mjs：行数基线 + 回流守卫 + 运行时契约），被点名的最严重超线
// 文件反而裸奔。本护栏把「增长失控」变成「增长显式申报」：新增逻辑请放进 ai/<域>/ 兄弟模块，
// 主文件只留接线与薄转发。
//
// 与 main-file-size-guard 的差异：main.js 是无 export 的组合根，拆出模块的 deps 契约错误
// （getter 属性 vs 函数形状）曾致启动即崩，所以那边必须有「运行时」那一半。ai-panel.js 的
// 兄弟模块全部有独立行为测试（ai-turn-steer-wiring / ai-group-model 等），运行时契约在各自
// 模块的测试里，本文件只管「行数 + 回流」。被锚定函数的既有薄转发（如 buildApiMessages）
// 按「只许薄转发」锚定，不误伤 phase4 批准的委托层。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const panel = readFileSync(here + '../../src/ai/ai-panel.js', 'utf8');
// 与 `wc -l` 同口径：末尾换行不算一行（split 会多出一个空元素）
const panelLines = panel.split('\n').length - (panel.endsWith('\n') ? 1 : 0);

// 拆分行数快照。**只许往下调**（拆得更多了就改小并写明批次）；上调必须在这里写明原因。
// 22876（2026-11-29 立基线）：phase4 收口 19,474 后 5 天涨到 22,876（+3,402，11 个特性内联），
// 从本行起恢复「只减不增」。
// 22876 → 22740：phase5 C1 拆出 usage/ai-usage-render.js（额度胶囊 + 弹层 body 绘制，−136）。
// 22740 → 22691：phase5 C2 拆出 tools/ai-delete-path.js（delete_path 清单解析 + 审批卡组装，−49）。
// 22691 → 22584：phase5 C3 拆出 session/ai-backing-workspace.js（沙盒根缓存）与
// session/ai-session-groups.js（分组簿记），创建/切换会话状态机留守（−107）。
const PANEL_BASELINE_LINES = 22584;

// 去掉注释行后再匹配：否则 `// 旧写法：function setPanelView()` 这类说明会误报。
const panelCode = panel.split('\n')
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join('\n');

/** 花括号配对取出从 from 开始的完整块（与 main-file-size-guard 同法，防固定切片越界）。 */
function braceBlock(source, from) {
    let depth = 0;
    let seen = false;
    for (let i = from; i < source.length; i++) {
        const ch = source[i];
        if (ch === '{') { depth++; seen = true; }
        else if (ch === '}') {
            depth--;
            if (seen && depth === 0) return source.slice(from, i + 1);
        }
    }
    return null;
}

/** 取「4 空格缩进的 function 声明」的完整函数体（含签名行与花括号）。 */
function findFunction(source, name) {
    const re = new RegExp('^    (async\\s+)?function\\s+' + name + '\\s*\\(', 'm');
    const m = re.exec(source);
    if (!m) return null;
    const body = braceBlock(source, m.index);
    return body ? {start: m.index, text: body} : null;
}

test('ai-panel.js 行数只减不增', () => {
    assert.ok(panelLines <= PANEL_BASELINE_LINES,
        'ai-panel.js 现有 ' + panelLines + ' 行，超过基线 ' + PANEL_BASELINE_LINES + ' 行。\n'
        + 'AGENTS.md 规定：存量超线文件「只减不增」。新增逻辑请放进 ai/<域>/ 兄弟模块'
        + '（factory + 显式 deps 注入、getter 活引用），主文件只留接线与薄转发；'
        + '确需上调基线必须在 ai-panel-file-size-guard.test.mjs 的 PANEL_BASELINE_LINES 上方写明原因。');
});

test('已整体迁出的函数不得在 ai-panel.js 重新声明（按 function 声明锚定，排除注释）', () => {
    const movedOut = [
        // phase4 P3：内容视图切换（会话 | 群聊）的 5 状态 + 4 函数
        ['applyPanelViewDom', 'ai/group/ai-group-bridge.js'],
        ['notifyPanelView', 'ai/group/ai-group-bridge.js'],
        ['releaseGroupView', 'ai/group/ai-group-bridge.js'],
        ['setPanelView', 'ai/group/ai-group-bridge.js'],
        // phase5 C1：用量渲染（额度胶囊 / 弹层 body 绘制）
        ['paintUsageBody', 'ai/usage/ai-usage-render.js'],
        ['usageItemVisual', 'ai/usage/ai-usage-render.js'],
        ['formatCountCompact', 'ai/usage/ai-usage-render.js'],
        // phase5 C2：delete_path 清单解析 + 审批卡组装（闸门执行体 applyDelete 留守）
        ['resolveDeleteEntry', 'ai/tools/ai-delete-path.js'],
        ['requestDeleteApproval', 'ai/tools/ai-delete-path.js'],
        // phase5 C3：会话沙盒根缓存 + 分组簿记（创建/切换会话状态机流程留守）
        ['sessionBackingWorkspace', 'ai/session/ai-backing-workspace.js'],
        ['setSessionGroup', 'ai/session/ai-session-groups.js'],
        ['sessionsOfGroup', 'ai/session/ai-session-groups.js'],
        ['renameSessionGroup', 'ai/session/ai-session-groups.js'],
        ['dissolveSessionGroup', 'ai/session/ai-session-groups.js'],
        // phase5 批次每落地一批就在这里登记一批（与该批提交同文件改动）。
    ];
    const offenders = movedOut
        .filter(([name]) => findFunction(panelCode, name))
        .map(([name, target]) => name + '  ← 应留在 ' + target);
    assert.deepEqual(offenders, [],
        '这些实现已迁到独立兄弟模块，不要再写回 ai-panel.js（主文件只做接线与薄转发）：\n'
        + offenders.join('\n'));
});

test('薄转发必须保持「单行委托」（批准的委托层不许长出新逻辑）', () => {
    // 两种形态都认：
    // - function 声明（phase4 P2 先例）：buildApiMessages 执行体在 ai/chat/ai-context-estimate.js，
    //   面板留 3 行薄转发（状态经模块 setter 写回主闭包）；
    // - const 箭头别名（phase5 C1 先例）：renderQuotaPill 指向 usageRender.renderQuotaPill。
    const forwarders = [
        ['buildApiMessages', 'contextEstimate.buildApiMessages('],
        ['renderQuotaPill', 'usageRender.renderQuotaPill('],
        ['resolveDeleteEntry', 'deletePathMod.resolveDeleteEntry('],
        ['requestDeleteApproval', 'deletePathMod.requestDeleteApproval('],
        ['sessionBackingWorkspace', 'backingWsMod.sessionBackingWorkspace('],
        ['setSessionGroup', 'groupsMod.setSessionGroup('],
        ['sessionsOfGroup', 'groupsMod.sessionsOfGroup('],
        ['renameSessionGroup', 'groupsMod.renameSessionGroup('],
        ['dissolveSessionGroup', 'groupsMod.dissolveSessionGroup('],
    ];
    const problems = [];
    for (const [name, delegate] of forwarders) {
        const fn = findFunction(panelCode, name);
        if (fn) {
            const codeLines = fn.text.split('\n')
                .map((l) => l.trim())
                .filter((l) => l && !l.startsWith('//') && l !== '{' && l !== '}');
            if (codeLines.length > 3) problems.push(name + ': 转发体超过 3 行代码，长出逻辑了');
            if (!fn.text.includes(delegate)) problems.push(name + ': 不再委托 ' + delegate.trim());
            continue;
        }
        // const 别名形态：单行箭头委托
        const aliasRe = new RegExp('const\\s+' + name + '\\s*=\\s*[^\\n]*' + delegate.replace(/[()]/g, '\\$&'));
        if (!aliasRe.test(panelCode)) {
            problems.push(name + ': 薄转发消失了（调用点会断）——既没有 function 声明也没有 const 别名委托 ' + delegate.trim());
        }
    }
    assert.deepEqual(problems, [], problems.join('\n'));
});
