// deps-inversion-contracts.test.ts —— 依赖倒置的「每模块契约」守卫（数据驱动，方案 §4 的 ①）。
//
// 背景：R1–R5 给两个模块做完倒置后，每个模块都配了 2 个守卫文件（端口宽度 / UI 事件对账），
// 两份代码几乎逐字相同，只差「模块路径 + 端口表 + 事件表」。第三个模块再复制一遍就是技术债。
//
// 分工（别重复写）：
//   · test/core/deps-shape.test.ts —— 全仓棘轮：所有 `*Deps` 的键数 / 渲染回调 / 兄弟域整对象，
//     只减不增。它管「有没有偷偷变胖」。
//   · 本文件 —— 只覆盖**已完成倒置**的模块，管「契约与调用点对不对得上」：
//       ① 端口声明宽度 = 模块实际调用宽度（多一个少一个都红）
//       ② UI 事件：联合类型 ↔ 宿主分派表 集合相等
//       ③ 模块发出的 type 字面量必须已声明（防拼写漂移）
//       ④ 事件粒度下限（防止有人把 18 种事件「简化」成 3 种）
//       ⑤ deps 里不许再有 *Mod / *Guard / *Quota / *Store 整对象
//
// 新增一个做完倒置的模块：在 MODULES 里加一行即可，不要新建文件。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const PANEL = fileURLToPath(new URL('../../src/ai/ai-panel.ts', import.meta.url));

// port 类型名 → deps 上的键名
const MODULES = [
    {
        name: 'ai-round-runner（回合执行器）',
        file: 'turn/ai-round-runner.ts',
        depsType: 'AIRoundRunnerDeps',
        ports: {
            RoundStreamsPort: 'streams',
            RoundScopePort: 'scope',
            RoundBuildPort: 'build',
            RoundQueuePort: 'queue',
            RoundCompactPort: 'compact',
            RoundAuditPort: 'audit',
            RoundPlanApprovalPort: 'planApproval',
            RoundUsagePort: 'usage',
        },
        ui: {type: 'RoundUiEvent', dispatch: 'roundUiDispatch', minEvents: 18},
    },
    {
        name: 'ai-compact-flow（压缩编排，第三个样本：非 turn 模块）',
        file: 'session/ai-compact-flow.ts',
        depsType: 'AICompactFlowDeps',
        ports: {
            CompactLeasePort: 'lease',
            CompactStorePort: 'store',
            CompactNoticesPort: 'notices',
            CompactQueuePort: 'queue',
            CompactPersistPort: 'persist',
            CompactSessionsPort: 'sessions',
            CompactStreamsPort: 'streams',
            CompactRequestCfgPort: 'requestCfg',
        },
        ui: {type: 'CompactUiEvent', dispatch: 'compactUiDispatch', minEvents: 5},
    },
    {
        name: 'ai-tool-round（工具批次执行）',
        file: 'turn/ai-tool-round.ts',
        depsType: 'AIToolRoundDeps',
        ports: {
            ToolRoundStreamsPort: 'streams',
            ToolRoundSessionsPort: 'sessions',
            ToolRoundViewPort: 'view',
            ToolRoundScopePort: 'scope',
            ToolRoundAuditPort: 'audit',
            ToolRoundWipeguardPort: 'wipeguard',
        },
        ui: {type: 'ToolRoundUiEvent', dispatch: 'toolRoundUiDispatch', minEvents: 7},
    },
    {
        name: 'ai-turn-start（起轮编排）',
        file: 'turn/ai-turn-start.ts',
        depsType: 'AITurnStartDeps',
        ports: {
            TurnStartLeasePort: 'lease',
            TurnStartStorePort: 'store',
            TurnStartLifecyclePort: 'lifecycle',
            TurnStartStreamsPort: 'streams',
            TurnStartSessionsPort: 'sessions',
            TurnStartScopePort: 'scope',
            TurnStartBuildPort: 'build',
            TurnStartMessageKitPort: 'messageKit',
            TurnStartPersistPort: 'persist',
            TurnStartNoticesPort: 'notices',
            TurnStartWorkspacePort: 'workspace',
            TurnStartEditStatePort: 'editState',
            TurnStartRequestCfgPort: 'requestCfg',
            TurnStartPromptPort: 'prompt',
            TurnStartViewPort: 'view',
        },
        ui: {type: 'TurnStartUiEvent', dispatch: 'turnStartUiDispatch', minEvents: 8},
    },
];

const panel = readFileSync(PANEL, 'utf8') + '\n' + readFileSync(new URL('../../src/ai/panel/turn-ui.ts', import.meta.url), 'utf8');

function source(mod) {
    return readFileSync(new URL('../../src/ai/' + mod.file, import.meta.url), 'utf8');
}

/** 花括号配对截出 `{ ... }` 区间（单行类型声明也能正确处理）。 */
function braceBody(text, start) {
    let depth = 0;
    for (let i = start; i < text.length; i += 1) {
        if (text[i] === '{') depth += 1;
        else if (text[i] === '}') {
            depth -= 1;
            if (depth === 0) return text.slice(start, i + 1);
        }
    }
    throw new Error('未闭合的类型体');
}

function typeBody(src, typeName) {
    const at = src.indexOf('export type ' + typeName + ' = {');
    assert.notEqual(at, -1, '找不到类型：' + typeName);
    return braceBody(src, at + 'export type '.length + typeName.length + 3);
}

function typeKeys(src, typeName) {
    return [...typeBody(src, typeName).matchAll(/^\s{4}([A-Za-z_$][\w$]*)\??:/gm)].map((m) => m[1]);
}

/** 判别联合的成员 type（`export type X = | {type: 'a'} | ...;`）。 */
function unionTypes(src, typeName) {
    const at = src.indexOf('export type ' + typeName + ' =');
    assert.notEqual(at, -1, '找不到联合类型：' + typeName);
    // 不能用「第一个 ;」结尾：成员内部也有 ;（`{type: 'x'; session: any}`），
    // 会提前截断丢掉后面一半成员。空行才是声明边界。
    const end = src.indexOf('\n\n', at);
    return [...src.slice(at, end).matchAll(/\{type: '([a-z-]+)'/g)].map((m) => m[1]);
}

/** 宿主侧分派表的键（形如 'event-name': (e) => ...）。 */
function dispatchKeys(name) {
    const at = panel.indexOf('const ' + name + ' = {');
    assert.notEqual(at, -1, '找不到分派表：' + name);
    const body = braceBody(panel, at + ('const ' + name + ' = ').length);
    return [...body.matchAll(/'([a-z-]+)':\s*(?:\([^)]*\)|[\w$]+)\s*=>/g)].map((m) => m[1]);
}

for (const mod of MODULES) {
    const src = source(mod);

    test(mod.name + '：端口声明宽度 = 实际调用宽度', () => {
        const problems = [];
        for (const [typeName, key] of Object.entries(mod.ports)) {
            const declared = typeKeys(src, typeName).sort();
            const used = [...new Set([...src.matchAll(new RegExp('deps\\.' + key + '\\.([A-Za-z_$][\\w$]*)', 'g'))]
                .map((m) => m[1]))].sort();
            const undeclared = used.filter((m) => !declared.includes(m));
            const dead = declared.filter((m) => !used.includes(m));
            if (undeclared.length) problems.push(key + '：调用了未声明的方法 ' + undeclared.join('/'));
            if (dead.length) problems.push(key + '：声明了但没人调用 ' + dead.join('/'));
        }
        assert.deepEqual(problems, [], '端口契约与调用点不一致：\n' + problems.join('\n'));
    });

    test(mod.name + '：UI 事件两边集合相等', () => {
        const declared = unionTypes(src, mod.ui.type).sort();
        const handled = dispatchKeys(mod.ui.dispatch).sort();
        assert.deepEqual(declared.filter((t) => !handled.includes(t)), [],
            '这些事件模块会发，但宿主没有处理者（静默不刷新）');
        assert.deepEqual(handled.filter((t) => !declared.includes(t)), [], '这些分派项没有对应事件');
    });

    test(mod.name + '：发出的 type 都在联合类型里，且粒度不缩水', () => {
        const declared = new Set(unionTypes(src, mod.ui.type));
        // 通知可以先写 sessionId；只认同一对象内的判别字段，不跨到下一次调用。
        const emitted = [...src.matchAll(/ui\.notify\(\s*\{[^{}]*?\btype:\s*'([a-z-]+)'/g)].map((m) => m[1]);
        assert.deepEqual([...new Set(emitted.filter((t) => !declared.has(t)))], [], '发出了未声明的类型');
        assert.equal(declared.size, mod.ui.minEvents, '事件种类数低于登记值（被合并了？）');
        assert.ok(emitted.length >= mod.ui.minEvents, 'notify 调用点少于事件种类数');
    });

    test(mod.name + '：deps 里没有兄弟域整对象', () => {
        const keys = typeKeys(src, mod.depsType);
        assert.deepEqual(keys.filter((k) => /(Mod|Guard|Quota|Store)$/.test(k)), [],
            '兄弟域整对象不许当 deps——收成窄契约或别传');
    });
}
