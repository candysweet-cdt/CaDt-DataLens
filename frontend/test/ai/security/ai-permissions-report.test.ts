// ai-permissions-report.test.ts —— get_permissions 的探针结论与计数。
//
// 钉子：
//   ① 探针结论与 decidePermission / 能力表**同源**（表驱动对照，杜绝手写矩阵漂移）；
//   ② read 档的写类/命令/页面交互必须是「拒绝」（执行侧兜底之后的事实口径）；
//   ③ verbose 决定是否带规则原文；计数来自会话与配置的真实字段。

import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIPermissionsReport, PERMISSION_PROBES} from '../../../src/ai/security/ai-permissions-report.ts';
import {decidePermission, emptyPermissionRules} from '../../../src/ai/security/ai-permissions.ts';
import {resolveScopePolicy} from '../../../src/ai/security/permission-policy.ts';

// createAIPermissionsReport 的 deps 是完整端口契约；本用例只注判定内核与作用域读取，
// 其余端口在这两条路径上不被触达，故桩对象按 any 传入（行为仍由被测模块自校验）。
function makeReport(session: any) {
    const deps: any = {
        decidePermission,
        resolveScopePolicy,
        currentScopeOf: (s: any) => (s && s.scope) || 'read',
    };
    return createAIPermissionsReport(deps);
}

// over 是逐例覆写的会话字段集合（默认 {} 会被推断成 {}，读键即报错）→ any。
function makeSession(over: any = {}) {
    return {
        id: 's1', title: '会话', scope: 'auto', planMode: false, desktopEnabled: false,
        readRoots: ['D:/repo/docs', 'D:/repo/src'],
        approvedPaths: [],
        browserScriptAllow: ['bs-1a2b3c4d'],
        browserActAllowOrigins: ['https://oa.example.com', 'https://x.test'],
        ...over,
    };
}

const CONFIG = {
    approvedPaths: ['D:/a.js', 'D:/b.js', 'D:/c.js'],
    approvedReadRoots: ['D:/shared'],
};

// params / rules 缺省就是「概览只带默认规则」的场景，与调用方相同（|| {} / || emptyPermissionRules）。
function report(session: any, params: any = {}, rules: any = null) {
    const deps: any = {
        decidePermission,
        resolveScopePolicy,
        currentScopeOf: (s: any) => (s && s.scope) || 'read',
        getConfig: () => CONFIG,
    };
    return createAIPermissionsReport(deps).permissionsText(session, params || {}, rules || emptyPermissionRules());
}

test('概览头：档位 / 计划模式 / 桌面控制 / 六类计数', () => {
    const text = report(makeSession());
    assert.ok(text.startsWith('权限概览（本会话 · 权限档=auto · 计划模式=关 · 桌面控制=未启用）'), text);
    assert.ok(text.includes('会话读根 2'), 'readRoots 计数');
    assert.ok(text.includes('会话写路径 0'), 'approvedPaths 计数');
    assert.ok(text.includes('脚本指纹 1'), 'browserScriptAllow 计数');
    assert.ok(text.includes('站点授权 2'), 'browserActAllowOrigins 计数');
    assert.ok(text.includes('全局写路径 3'), 'config.approvedPaths 计数');
    assert.ok(text.includes('全局读根 1'), 'config.approvedReadRoots 计数');
    assert.ok(text.includes('项目规则 0 条'), '空规则不写括号分布');
});

test('探针结论与内核 / 能力表一致（四档表驱动）', () => {
    const rules = emptyPermissionRules();
    for (const scope of ['read', 'edit', 'auto', 'full']) {
        const text = report(makeSession({scope}), {}, rules);
        for (const probe of PERMISSION_PROBES) {
            const line = text.split('\n').find((row) => row.startsWith('- ' + probe.label + ' → '));
            assert.ok(line, scope + ' 缺少探针行：' + probe.label);
            const shown = line.split('→ ')[1];
            const policy = resolveScopePolicy(probe.capability, scope);
            if (policy === 'deny') {
                assert.equal(shown, '拒绝', probe.label + ' @ ' + scope + '：表 deny 必须显示拒绝');
                continue;
            }
            if (probe.noKernel) {
                assert.equal(shown, policy === 'allow' ? '直通' : '弹卡', probe.label + ' @ ' + scope + '：只按能力表');
                continue;
            }
            if (probe.insideRead) {
                assert.equal(shown, policy === 'allow' ? '直通' : '弹卡', '工作区内读走路径闸');
                continue;
            }
            // scope 来自上面的字面量数组（推断成 string），内核参数是四档联合 → 单点放宽
            const decision = decidePermission({scope: scope as any, rules, ...probe.input} as any);
            const expected = decision.decision === 'classify' ? '分类器判定'
                : decision.decision === 'allow' ? '直通'
                    : decision.decision === 'deny' ? '拒绝' : '弹卡';
            assert.equal(shown, expected, probe.label + ' @ ' + scope + '：与内核不一致');
        }
    }
});

test('read 档：写 / 删 / 命令 / 页面交互全部拒绝', () => {
    const text = report(makeSession({scope: 'read'}));
    for (const label of ['工作区内写', '工作区外写', '删除（工作区内）', '普通命令', '危险命令', '页面点击 / 输入', '页面内执行脚本']) {
        const line = text.split('\n').find((row) => row.startsWith('- ' + label + ' → '));
        assert.ok(line && line.endsWith('拒绝'), label + ' 在 read 档应拒绝，实际：' + line);
    }
    assert.ok(text.includes('- 工作区内读 → 直通'));
    assert.ok(text.includes('- 网页抓取 → 直通'));
});

test('verbose：默认不带规则原文，开启后列前 5 条', () => {
    const rules = emptyPermissionRules();
    rules.write.allow.push('src/**', 'docs/**');
    rules.command.deny.push('rm -rf:*');
    rules.read.ask.push('D:/secret/**');
    const quiet = report(makeSession(), {}, rules);
    assert.ok(!quiet.includes('项目规则（前 5 条）'), '默认不列规则原文');
    assert.ok(quiet.includes('项目规则 4 条'), quiet);
    assert.ok(quiet.includes('（allow 2 / ask 1 / deny 1）'), quiet);

    const loud = report(makeSession(), {verbose: true}, rules);
    assert.ok(loud.includes('项目规则（前 5 条）：'), loud);
    assert.ok(loud.includes('allow · src/**'));
    assert.ok(loud.includes('deny · rm -rf:*'));
    assert.ok(loud.includes('ask · D:/secret/**'));
});

test('verbose 超过 5 条时只列前 5 条', () => {
    const rules = emptyPermissionRules();
    for (let i = 1; i <= 8; i += 1) rules.write.allow.push('dir' + i + '/**');
    const loud = report(makeSession(), {verbose: true}, rules);
    const listed = loud.split('\n').filter((row) => row.startsWith('  · '));
    assert.equal(listed.length, 5);
});
