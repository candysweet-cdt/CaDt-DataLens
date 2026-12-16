// 接线守卫：会话级「不可重建字段」的写坏防护（事故回归）。
//
// 事故现象（同一会话 session-mx22svlmnzrbw，四个症状一起出现）：
//   · 权限档从 full 变 read（下一轮工具集只剩只读，run_command 被拒）
//   · 模型从 OpenCode/v4.1-flash 变 Deepseek/deepseek-flash，且没有任何 model-switch 留痕
//   · 隔离区登记变 null（目录与分支其实都还在，胶囊消失、写闸失效）
//   · 归档累计用量变 null（统计行从 1.33B tok 掉到当前正文的 176M）
// 共同机理：buildSessionMeta 对每个字段都做缺省兜底，而写盘无条件整份写 —— 一次读侧残缺
// 就永久固化成"合法值"。本测试钉住四处修复点，防止有人把兜底路径改回去。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {stripTypes} from '../_helpers/source-normalize.ts';

const panelSrc = stripTypes(readFileSync(
    fileURLToPath(new URL('../../src/ai/ai-panel.ts', import.meta.url)), 'utf8'));
const diskSrc = readFileSync(
    fileURLToPath(new URL('../../src/ai/session/ai-session-disk.ts', import.meta.url)), 'utf8');
const refSrc = readFileSync(
    fileURLToPath(new URL('../../src/ai/session/ai-session-model-ref.ts', import.meta.url)), 'utf8');

test('sessionModelRef：账号/条目失效时返回 fallback 标记，而不是静默当成有效绑定', () => {
    assert.ok(/fallback:\s*true/.test(refSrc), '失效绑定必须带 fallback 标记（ai-session-model-ref.ts）');
    assert.ok(/missingProfileId/.test(refSrc), '账号被删时要能报出失效的账号 id（供提示/诊断）');
    assert.ok(/!findModelEntry\(effective/.test(refSrc),
        '条目 id 失效必须判为回落（modelEntryOf 找不到会静默回落首条，不能当有效）；模型归分组后看生效清单');
    // 面板侧只留薄转发：解析逻辑不许回流 ai-panel.ts
    const panelRef = panelSrc.match(/function sessionModelRef\(session\)\s*\{([\s\S]*?)\n    \}/);
    assert.ok(panelRef, '应能定位面板侧的 sessionModelRef');
    assert.ok(/resolveSessionModelRef\(/.test(panelRef[1]), '面板侧必须是薄转发');
    assert.ok(!/config\.profiles\.find/.test(panelRef[1]), '账号查找逻辑不许回流 ai-panel.ts（只减不增）');
});

test('起轮：回落值不 pin 到会话，非法权限档不写回字段', () => {
    // TE4：起轮编排在 ai/turn/ai-turn-start.ts
    const turnSrc = readFileSync(new URL('../../src/ai/turn/ai-turn-start.ts', import.meta.url), 'utf8');
    const turn = turnSrc.match(/async function startSessionTurnInner\(([\s\S]*?)\n    \}/);
    assert.ok(turn, '应能定位 startSessionTurnInner');
    // 模块里宿主调用带 deps. 前缀：断言只关心「用了几次解析结果」，先抹掉前缀
    const body = turn[1].replace(/deps\./g, '');
    // R5 起解析改由模块内纯函数完成（配置经 getConfig 活引用传入）；
    // 账号分组轮换（rotation 方案）加了「组感知解析」可选分支，但仍是同一处赋值：
    // resolveSessionModelRef 在整个函数体里只允许出现一次（profile/entry/fallback 同源）。
    assert.ok(/const modelRef = /.test(body), '起轮必须先得到唯一一次解析结果');
    assert.equal((body.match(/resolveSessionModelRef\(session, getConfig\(\)\)/g) || []).length, 1,
        '起轮必须用一次解析结果（profile/entry/fallback 同源；组感知解析只是同一赋值的可选分支）');
    assert.ok(/if \(!modelRef\.fallback\) requestCfg\.pinModel\(session, profile, entry\)/.test(body),
        '回落值绝不能 pin：否则一次读不到就把失效账号永久改写成窗口当前账号');
    assert.ok(/if \(AI_SCOPES\.includes\(session\.scope\)\) session\.scope = scope;/.test(body),
        '权限档缺省时只在会话本来合法时才写回：否则一次残缺就把 full 永久降成 read');
    assert.ok(!/^\s*session\.scope = scope;$/m.test(body), '不许退回无条件写回权限档的旧写法');
});

test('切会话：回落值不写回窗口默认（否则别的会话也一起漂移）', () => {
    // 写回本体在 config/ai-group-host（2026-12 从面板下沉），面板只留一行转发
    const hostSrc = readFileSync(
        fileURLToPath(new URL('../../src/ai/config/ai-group-host.ts', import.meta.url)), 'utf8');
    const sync = hostSrc.match(/function syncActiveFromSession\(([\s\S]*?)\n    \}/);
    assert.ok(sync, '应能定位 ai-group-host 的 syncActiveFromSession');
    assert.ok(/ref\.fallback/.test(sync[1]) && /return;/.test(sync[1]),
        '回落值不是这个会话的选择，写回 config 会污染所有新会话的默认模型');
    const panelSync = panelSrc.match(/function syncActiveFromSession\(session\)\s*\{([\s\S]*?)\n    \}/);
    assert.ok(panelSync, '应能定位面板侧的 syncActiveFromSession');
    assert.ok(/accountGroupMod\.syncActiveFromSession\(/.test(panelSync[1]),
        '面板侧必须是薄转发（写回逻辑不许回流 ai-panel.ts）');
});

test('/clear：显式清空压缩累计用量要打标记，写盘兜底才放行 null', () => {
    assert.ok(/session\.archivedUsage = null;\s*\n\s*\/\/[^\n]*\n\s*session\._archivedUsageCleared = true;/.test(panelSrc),
        '/clear 设 archivedUsage=null 时必须同时置 _archivedUsageCleared（否则旧值会被 preserve 塞回来，'
        + '不置又不行——显式清空必须能落盘）');
});

test('写盘：meta 落盘前必须过 preserveSuspiciousMeta，且带上会话对象与显式清空标记', () => {
    const write = diskSrc.match(/async function writeMetaIfChanged\(session: any, force: any\)\s*\{([\s\S]*?)\n    \}/);
    assert.ok(write, '应能定位 writeMetaIfChanged');
    assert.ok(/const meta = metaForWrite\(session\);/.test(write[1]), '写盘必须使用已保护的会话元数据');
    assert.ok(/session\._metaDisk = meta;/.test(write[1]), '写成功后要更新磁盘快照，后续兜底以最新落盘值为准');
    const build = diskSrc.match(/function metaForWrite\(session: any\)\s*\{([\s\S]*?)\n    \}/);
    assert.ok(build, '应能定位写盘和占位预检共用的 metaForWrite');
    const body = build[1];
    assert.ok(/preserveSuspiciousMeta\(buildSessionMeta\(session\), session\._metaDisk/.test(body),
        '写盘必须用磁盘 meta 快照兜底缺省值');
    assert.ok(/session,/.test(body), '必须把会话对象一起传进去（scope 的「缺失 vs 真设 read」只能靠它区分）');
    assert.ok(/worktreeCleared: session\._worktreeCleared === true/.test(body), '隔离区显式丢弃标记要透传');
    assert.ok(/archivedUsageCleared: session\._archivedUsageCleared === true/.test(body), '/clear 标记要透传');
});

test('写盘：loadOne / toStubs 都要把磁盘 meta 快照挂到会话上', () => {
    // 右值变量名不固定：toStubs 会先剔除 _historyBytes 再挂快照（diskMeta），
    // 护栏只钉「三处都给 _metaDisk 赋了磁盘快照」这个事实，不绑死变量名。
    const hits = diskSrc.match(/session\._metaDisk = \w+;/g) || [];
    assert.ok(hits.length >= 3, '至少 loadOne、toStubs、writeMetaIfChanged 三处记录 _metaDisk，实际 ' + hits.length);
});
