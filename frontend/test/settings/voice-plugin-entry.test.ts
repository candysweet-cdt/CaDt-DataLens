// 内置麦克风在转写来源缺少配置时交给选择框处理。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {VOICE_TRANSCRIPTION_OPTIONS} from '../../src/core/voice-source.ts';
import {voiceInputPreferences} from '../../src/settings/panes/voice-input-settings.ts';
import {prepareMcpRecording, prepareProviderRecording, VoiceSetupRequired} from '../../src/ai/voice/voice-transcription.ts';

test('主程序提供统一麦克风入口', () => {
    const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
    assert.match(html, /<button[^>]+id="ai-voice-input"/);
    assert.doesNotMatch(html, /id="ai-voice-install"/);
});

test('未配置的转写方式进入设置选择流程', async () => {
    const mcp = {MCPRecordingTools: async () => [], MCPTranscribeRecording: async () => ''};
    const provider = {ToolsConfigGetV2: async () => ({})};
    await assert.rejects(prepareMcpRecording({}, mcp), VoiceSetupRequired);
    await assert.rejects(prepareMcpRecording({mcpTool: 'mcp__unavailable'}, mcp), VoiceSetupRequired);
    await assert.rejects(prepareProviderRecording(provider), VoiceSetupRequired);
});

test('读取语音识别来源失败作为运行错误传递', async () => {
    const error = new Error('读取配置失败');
    const provider = {ToolsConfigGetV2: async () => { throw error; }};
    await assert.rejects(prepareProviderRecording(provider), actual => actual === error);
});

test('旧 provider 沿用语音识别来源，不再显示厂商直连或重复配置行', () => {
    const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
    assert.doesNotMatch(html, /ai-voice-provider-row|服务商（DeepSeek 工具 API）|配置服务商/);
    const prefs = voiceInputPreferences({source: 'provider', mcpTool: 'fixed', waveform: false});
    const method = VOICE_TRANSCRIPTION_OPTIONS.find(o => o.value === prefs.source);
    assert.equal(method?.label, '跟随外部工具');
    assert.equal(method?.action, '配置语音识别');
    assert.equal(prefs.mcpTool, 'fixed');
    assert.equal(prefs.waveform, false);
    assert.deepEqual(VOICE_TRANSCRIPTION_OPTIONS.map(o => o.value), ['offline', 'mcp', 'provider']);
});
