// deps 容器守卫：禁止把可变状态容器（Map / Set / WeakMap）塞进 deps 类型。
//
// 为什么需要这条 —— 「分节拆分判据」的执行面（见 frontend/arch-policy.mjs）：
// 大文件按分节拆时，如果各节共享同一套状态机（如群聊的 groups / streams），
// 拆出去的模块只能把这些容器当参数传进来传出去。结果不是解耦，而是把闭包搬到了
// 参数列表，还多了跨模块调用协议——这正是 ai/group/ai-group-runtime.ts 不能按
// 分节拆的原因（speak 调 8 个内部函数、runDiscussion 调 11 个，全都读写 groups）。
//
// 所以这条守卫拦的不是「用 Map」本身，而是「用 deps 搬运状态所有权」这个信号。
// 合理例外（只读索引表）登记在 BASELINE，只减不增。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, statSync} from 'node:fs';
import {join, relative, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const SRC = join(here, '..', '..', 'src');

// 允许在 deps 类型里出现可变容器的位置（只减不增）。
// 每条都要能回答「为什么它是只读索引 / 表，而不是状态所有权」。
//
// 补登 10 条：这批不是新增的所有权转移，而是「类型收紧把原来写成 any 的字段
// 变成了 Map」（ed6f925c / 3e463f86 的 Deps 补型），本守卫因此第一次看见它们。
// 逐条按「模块到底写不写它」标注：✅只读＝真例外，⚠待收编＝确实是宿主持有的状态表，
// 收编方式是按域搬进模块自持（判据见 arch-policy「分节拆分」），登记只为不让它继续隐形。
const BASELINE = new Map([
    ['ai/chat/ai-stream-ticker.ts|AIStreamTickerDeps|pendingApprovals',
        '审批待办表：面板持有，ticker 只读它判断是否有挂起项（键分区，非所有权转移）'],
    ['ai/chat/ai-stream-ticker.ts|AIStreamTickerDeps|pendingEnvCreations',
        '同上：环境变量创建待办表'],
    ['editor/editor-groups.ts|EditorGroupsDeps|plainTextExtensions',
        '纯文本扩展名集合：常量配置，不是可变状态'],
    ['editor/tools/json-query.ts|JsonQueryDeps|lineMap',
        '行号映射：调用方算好后传入的只读索引，模块只查不写'],
    // ---- 补登（类型收紧后可见）----
    // ：`ai/chat/ai-takeover.ts|AITakeoverDeps|pendingApprovals` 已从本表删除——
    // 该字段不再是容器（原 `Map` → 显式 `{set, get}` 写/读口），守卫判据不再命中；
    // 顺带纠正原注释「不写」的不实：takeover 确实经 `registerPendingApproval` 写它。
    ['ai/agent/ai-agent-view.ts|AIAgentViewDeps|agentRegistry',
        '✅只读：只 .get(view.toolCallId) 查归属，不写（注释见于本文件 505 行）'],
    // 2026-12-05 S2 契约收口：agentRegistry 从 any 收成 Map 后本守卫第一次看见它。
    // HUD 只 for..of 遍历它拼列表条目（listAgentsForHud），注册 / 写入全部在 ai-subagents 的
    // 派单路径（本模块是唯一所有者），HUD 拿的是同源活引用的只读面。
    ['ai/agent/ai-head-hud.ts|AIHeadHudDeps|agentRegistry',
        '✅只读：只 for..of 遍历拼 HUD 条目（listAgentsForHud），写入在 ai-subagents 派单路径'],
    // 列表和消息队列均已改为 ReadonlyMap，不能再豁免可变的 streams 入口。
    ['ai/tools/ai-tool-cards.ts|AIToolCardsDeps|subAgentTranscripts',
        '✅只读：只 .get(agent.key) 展示子代理转写，写入在 ai-agent-view'],
    ['ai/tools/ai-tool-cards.ts|AIToolCardsDeps|thinkFoldState',
        '✅只读：只 .get(thinkKey) 恢复折叠态，写入在宿主'],
    ['ai/chat/ai-transcript-blocks.ts|AITranscriptBlocksDeps|thinkFoldState',
        '✅只读：过程折叠里的思考体只 .get(thinkKey) 恢复折叠态，写入在宿主 toggleThink'],
    // 隐私脱敏纯计算登记表（按调用传入/会话作用域缓存，非状态所有权；无 Deps 持有者状态簇）。
    ['core/ai-settings/privacy-redact.ts|RedactOptions|tokenMap', '跨轮同值同掩码编号的纯映射缓存'],
    ['core/ai-settings/privacy-redact.ts|RedactOptions|maskedToRaw', '单次脱敏作用域内的掩码碰撞登记表'],
    // ai-agent-view 的 subAgentTranscripts 走 extras（不是 AIAgentViewDeps 字段），故不登记
    // ---- 收编：三条 ⚠ 全部落地，只留下面这些说明作为决策记录 ----
    // · askDrafts：表搬进 ai/chat/ai-ask-cards.ts 自持，宿主经 draftAnswersOf / dropDraft 读写。
    // · patch-card 的 pendingApprovals：表仍归宿主（审批通道 20 处读写），但补丁卡不再拿到整张表，
    // 只借 `registerPending(key, entry)` 一个写口——它本来也只做 .set。
    // · session-list 的 renderWindows：同款处理，收成 `setRenderWindow(sessionId, state)` 写口；
    // 表与宿主 re-render（renderWindowState / loadEarlierMessages / 大纲控制器）共管，不归模块。
    // 判据：**模块要的是「登记一条 / 设置一格」，不是「整张表」时，收成函数而不是搬表。**
]);

function walk(dir, out) {
    for (const name of readdirSync(dir)) {
        if (name === 'vendor' || name === 'node_modules') continue;
        const p = join(dir, name);
        const st = statSync(p);
        if (st.isDirectory()) { walk(p, out); continue; }
        if (!/\.(ts|js)$/.test(name) || name.endsWith('.d.ts')) continue;
        out.push(p);
    }
    return out;
}

function scan() {
    const found = new Map();
    for (const file of walk(SRC, [])) {
        const src = readFileSync(file, 'utf8');
        for (const m of src.matchAll(/(?:type|interface)\s+(\w*(?:Deps|Ctx|Options|Config)\w*)\s*=?\s*\{([\s\S]*?)\n\};/g)) {
            const typeName = m[1];
            for (const line of m[2].split('\n')) {
                if (/^\s*\/\//.test(line)) continue;
                const f = /^\s*(\w+)\??\s*:\s*(?:\(\)\s*=>\s*)?(Readonly)?(Map|Set|WeakMap|WeakSet)\b/.exec(line);
                if (!f || f[2]) continue; // ReadonlyMap 是合法声明
                const key = relative(SRC, file).replace(/\\/g, '/') + '|' + typeName + '|' + f[1];
                found.set(key, f[3]);
            }
        }
    }
    return found;
}

test('deps 类型不得携带可变状态容器（分节拆分判据的执行面）', () => {
    const found = scan();
    const added = [...found.keys()].filter((k) => !BASELINE.has(k));
    const msg = added.map((k) => {
        const [file, type, field] = k.split('|');
        return `  + ${file} → ${type}.${field}:${found.get(k)}`;
    }).join('\n');
    assert.equal(added.length, 0,
        '新增了把可变状态容器塞进 deps 的字段。这通常意味着「按分节拆共享状态机」，'
        + '不是解耦而是把闭包搬到参数列表（判据见 frontend/arch-policy.mjs）。\n'
        + '若确属只读索引表，在 BASELINE 里登记并写明为什么不是状态所有权：\n' + msg);
});

test('基线只减不增：已删除的条目要从 BASELINE 里清掉', () => {
    const found = scan();
    const stale = [...BASELINE.keys()].filter((k) => !found.has(k));
    assert.equal(stale.length, 0,
        '这些条目的容器字段已不存在，请从 BASELINE 删除对应行（保持只减不增）：\n  '
        + stale.map((s) => s.split('|').join(' → ')).join('\n  '));
});
