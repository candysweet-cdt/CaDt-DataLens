// turn-start-deps-contracts.test.mjs —— 起轮模块的同域端口宽度守卫（R5-3）。
//
// R5-3 把租约 / 磁盘存取 / 生命周期 / 标题 / 流表 各自收成一个端口。
// 与回合执行器同一判据：端口只声明模块真正调用的方法，多一个少一个都要红。
// 这条守卫锁住两个方向：
//   ① 模块调用的方法必须在端口里声明过（否则是隐性依赖，换个实现就炸）；
//   ② 端口声明的方法必须真被调用（否则契约在虚胖，别人还得为没人用的方法负责）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const runner = readFileSync(new URL('../../../src/ai/turn/ai-turn-start.ts', import.meta.url), 'utf8');

// 端口类型 → deps 上的键名
const PORTS = {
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
};

function declaredMethods(typeName) {
    const start = runner.indexOf('export type ' + typeName + ' = {');
    assert.notEqual(start, -1, '找不到端口类型：' + typeName);
    // 花括号配对截取，别用「下一个 \n};」——单行声明会让它吞掉后面的类型。
    let depth = 0;
    let end = start;
    for (let i = start; i < runner.length; i += 1) {
        if (runner[i] === '{') depth += 1;
        else if (runner[i] === '}') {
            depth -= 1;
            if (depth === 0) { end = i; break; }
        }
    }
    const block = runner.slice(start, end);
    return [...block.matchAll(/^\s{4}([A-Za-z_$][\w$]*)\??:/gm)].map((m) => m[1]);
}

function usedMethods(key) {
    const re = new RegExp('deps\\.' + key + '\\.([A-Za-z_$][\\w$]*)', 'g');
    return [...new Set([...runner.matchAll(re)].map((m) => m[1]))];
}

test('每个端口的声明宽度 = 实际调用宽度（不多不少）', () => {
    const problems = [];
    for (const [typeName, key] of Object.entries(PORTS)) {
        const declared = declaredMethods(typeName).sort();
        const used = usedMethods(key).sort();
        const undeclared = used.filter((m) => !declared.includes(m));
        const dead = declared.filter((m) => !used.includes(m));
        if (undeclared.length) problems.push(key + '：调用了未声明的方法 ' + undeclared.join('/'));
        if (dead.length) problems.push(key + '：声明了但没人调用 ' + dead.join('/'));
    }
    assert.deepEqual(problems, [], '端口契约与调用点不一致：\n' + problems.join('\n'));
});

test('全部端口都在 deps 里，且没有任何 *Mod / *Guard / *Quota 句柄', () => {
    const start = runner.indexOf('export type AITurnStartDeps = {');
    const end = runner.indexOf('\n};', start);
    const depsBlock = runner.slice(start, end);
    const keys = [...depsBlock.matchAll(/^\s{4}([A-Za-z_$][\w$]*)\??:/gm)].map((m) => m[1]);
    for (const key of Object.values(PORTS)) {
        assert.ok(keys.includes(key), 'deps 缺契约：' + key);
    }
    // R5-4 已把 cognitionMod / systemCtxMod 收进 prompt 契约，豁免表清零。
    const offenders = keys.filter((k) => /(Mod|Guard|Quota|Store)$/.test(k));
    assert.deepEqual(offenders, [], '兄弟域整对象不许当 deps——要么收成窄契约，要么别传');
});
