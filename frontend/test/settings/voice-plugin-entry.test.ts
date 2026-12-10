// 内置麦克风在转写来源缺少配置时交给选择框处理。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {prepareMcpRecording, prepareProviderRecording, VoiceSetupRequired} from '../../src/ai/voice/voice-transcription.ts';

test('主程序提供统一麦克风入口', () => {
    const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
    assert.match(html, /<button[^>]+id="ai-voice-input"/);
    assert.doesNotMatch(html, /id="ai-voice-install"/);
});

test('未配置的转写方式进入设置选择流程', async () => {
    const mcp = {MCPRecordingTools: async () => [], MCPTranscribeRecording: async () => ''};
    const provider = {WebToolsConfigGet: async () => ({}), ExternalASRRecording: async () => ({})};
    await assert.rejects(prepareMcpRecording({}, mcp), VoiceSetupRequired);
    await assert.rejects(prepareMcpRecording({mcpTool: 'mcp__unavailable'}, mcp), VoiceSetupRequired);
    await assert.rejects(prepareProviderRecording(provider), VoiceSetupRequired);
});

test('读取服务商配置失败作为运行错误传递', async () => {
    const error = new Error('读取配置失败');
    const provider = {WebToolsConfigGet: async () => { throw error; }, ExternalASRRecording: async () => ({})};
    await assert.rejects(prepareProviderRecording(provider), actual => actual === error);
});
