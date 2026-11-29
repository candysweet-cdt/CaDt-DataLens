// ai-health-report.test.mjs —— get_health 的聚合与降级。
//
// 钉子：
//   ① 五项信息都有：运行环境 / AI 配置 / 工具面 / 当前会话 / 统计库；
//   ② 密钥只说「已配置 / 缺失」，绝不出现密钥内容；
//   ③ 依赖抛错时降级成「不可用」而不是把整个自检搞崩；
//   ④ 提示最多两条，且只给「会真正挡住工作」的。

import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIHealthReport} from '../../../src/ai/session/ai-health-report.js';

function makeDeps(over = {}) {
    return {
        getVersion: async () => '1.4.2',
        getConfig: () => ({
            profiles: [{name: '默认', model: 'deepseek-chat', apiKey: 'sk-secret-123'}],
            defaultScope: 'edit',
            autoClassifier: false,
            mcpServers: {demo: {command: 'npx'}},
        }),
        profileOf: () => ({name: '默认', model: 'deepseek-chat', apiKey: 'sk-secret-123'}),
        currentScopeOf: () => 'auto',
        sessionRoot: () => 'D:/repo',
        panelOpen: () => true,
        appControlOn: () => true,
        getMcpState: () => ({enabled: true, loaded: true, servers: [{name: 'demo', toolCount: 7}]}),
        getPluginLoadErrors: () => [],
        desktopState: () => ({installed: true, enabled: false, active: false}),
        sessionState: () => ({busy: false, queued: 0, compacting: false, approvals: 1}),
        getUsageSnapshot: async () => ({summary: {totalTokens: 100}}),
        ...over,
    };
}

const text = (deps) => createAIHealthReport(deps).healthText({id: 's1'});

test('五项信息齐全，且不含密钥内容', async () => {
    const out = await text(makeDeps());
    assert.ok(out.includes('CaDt-DataLens v1.4.2'), out);
    assert.ok(out.includes('工作区 D:/repo'));
    assert.ok(out.includes('面板 已打开'));
    assert.ok(out.includes('1 个模型配置'));
    assert.ok(out.includes('当前 默认 · 密钥已配置'));
    assert.ok(out.includes('新会话默认档 edit'));
    assert.ok(out.includes('云分类器 关'));
    assert.ok(out.includes('app_control 开'));
    assert.ok(out.includes('MCP 1 个 server / 7 个工具'));
    assert.ok(out.includes('插件加载错误 0'));
    assert.ok(out.includes('桌面控制 已安装未启用'));
    assert.ok(out.includes('当前会话：空闲 · 排队 0 条 · 压缩 无 · 待批准 1 · 权限档 auto'));
    assert.ok(out.includes('统计库：可用'));
    assert.ok(out.includes('不含任何密钥内容与会话正文'));
    assert.ok(!out.includes('sk-secret-123'), '绝不能出现密钥内容');
    assert.ok(!out.includes('sk-'), '连前缀都不给');
});

test('密钥缺失：明说会失败，并进提示', async () => {
    const out = await text(makeDeps({
        getConfig: () => ({profiles: [{name: '默认'}], defaultScope: 'edit'}),
        profileOf: () => ({name: '默认', model: 'x', apiKey: ''}),
    }));
    assert.ok(out.includes('密钥缺失'), out);
    assert.ok(out.includes('提示：') && out.includes('没有密钥'));
});

test('无工作区 / MCP 总闸关闭 / 统计库失败：各自如实降级', async () => {
    const noRoot = await text(makeDeps({sessionRoot: () => ''}));
    assert.ok(noRoot.includes('未绑定（AI 不能读写文件）'), noRoot);
    assert.ok(noRoot.includes('先打开文件夹'));

    const mcpOff = await text(makeDeps({getMcpState: () => ({enabled: false, servers: []})}));
    assert.ok(mcpOff.includes('MCP 总闸关闭'), mcpOff);

    const usageErr = await text(makeDeps({getUsageSnapshot: async () => ({error: 'database is locked'})}));
    assert.ok(usageErr.includes('统计库：读取失败（database is locked）'), usageErr);
});

test('桌面控制三态', async () => {
    assert.ok((await text(makeDeps({desktopState: () => ({installed: false})}))).includes('桌面控制 未安装'));
    assert.ok((await text(makeDeps({desktopState: () => ({installed: true, enabled: true, active: true})})))
        .includes('桌面控制 控制中'));
    assert.ok((await text(makeDeps({desktopState: () => ({installed: true, enabled: true, active: false})})))
        .includes('桌面控制 已启用（未进入控制模式）'));
});

test('依赖抛错 / 缺失：全部降级，不抛', async () => {
    const out = await text(makeDeps({
        getVersion: async () => { throw new Error('boom'); },
        getConfig: () => { throw new Error('boom'); },
        getMcpState: () => { throw new Error('boom'); },
        getPluginLoadErrors: () => { throw new Error('boom'); },
        desktopState: () => { throw new Error('boom'); },
        sessionState: () => { throw new Error('boom'); },
        getUsageSnapshot: async () => { throw new Error('boom'); },
        profileOf: () => { throw new Error('boom'); },
    }));
    assert.ok(out.includes('版本不可用'), out);
    assert.ok(out.includes('MCP 状态不可用'));
    assert.ok(out.includes('统计库：绑定不可用'));
    assert.ok(out.includes('当前会话：空闲'), '运行时缺失时按空闲展示，不崩');
});

test('提示最多两条', async () => {
    const out = await text(makeDeps({
        getConfig: () => ({profiles: [{name: '默认'}], mcpServers: {a: {}}}),
        profileOf: () => ({name: '默认', apiKey: ''}),
        getPluginLoadErrors: () => [{name: 'x'}, {name: 'y'}],
        sessionRoot: () => '',
        getMcpState: () => ({enabled: true, servers: []}),
    }));
    const hintLine = out.split('\n').find((row) => row.startsWith('提示：'));
    assert.ok(hintLine, out);
    const sentences = hintLine.replace('提示：', '').split('。').filter((item) => item.trim());
    assert.ok(sentences.length <= 2, '提示最多两条：' + hintLine);
});
