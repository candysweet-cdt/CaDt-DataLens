// 主程序语音输入的 WAV 编码、光标边界及转写契约。
import test from 'node:test';
import assert from 'node:assert/strict';
import {encodeWav, microphoneLevel, hasRecordingSpeech, observeSilence, recordingDuration} from '../../../src/ai/voice/voice-audio.ts';
import {draftInsertionAnchor, withWordSpacing} from '../../../src/ai/voice/voice-input.ts';
import {isVoiceShortcut, voiceHoldAction} from '../../../src/ai/voice/voice-shortcuts.ts';
import {localRequest, normalizeChinesePunctuation, prepareEngine, prepareMcpRecording, prepareProviderRecording, readyPort} from '../../../src/ai/voice/voice-transcription.ts';
import {normalizeExternalToolsConfig} from '../../../src/ai/tools/ai-external-tools.ts';

test('按住录音支持修饰键的两种按下顺序，松开任一键停录，其他快捷键保留', () => {
    const combo = {type: 'keydown', key: 'Alt', ctrlKey: true, altKey: true} as KeyboardEvent;
    for (const key of ['Alt', 'Control']) {
        assert.equal(voiceHoldAction({...combo, key}), 'start');
        assert.equal(voiceHoldAction({...combo, key, repeat: true}), '');
    }
    assert.equal(voiceHoldAction({...combo, type: 'keyup', altKey: false}), 'release');
    assert.equal(voiceHoldAction({...combo, type: 'keyup', key: 'Control', ctrlKey: false}), 'release');
    assert.equal(voiceHoldAction({...combo, type: 'keyup'}), '');
    for (const extra of [{shiftKey: true}, {key: 'b'}, {isComposing: true}, {getModifierState: () => true}]) {
        assert.equal(voiceHoldAction({...combo, ...extra}), 'cancel');
    }
});

test('生成适合 whisper.cpp 的 16 kHz 单声道 PCM16 WAV，样本值正确裁剪', () => {
    const buffer = encodeWav(new Float32Array([-2, -0.5, 0, 0.5, 2]));
    const view = new DataView(buffer);
    const header = new TextDecoder();
    assert.equal(header.decode(buffer.slice(0, 4)), 'RIFF');
    assert.equal(header.decode(buffer.slice(8, 16)), 'WAVEfmt ');
    assert.equal(header.decode(buffer.slice(36, 40)), 'data');
    assert.equal(view.getUint32(4, true), 46);
    assert.equal(view.getUint16(20, true), 1);
    assert.equal(view.getUint16(22, true), 1);
    assert.equal(view.getUint32(24, true), 16000);
    assert.equal(view.getUint16(34, true), 16);
    assert.equal(view.getUint32(40, true), 10);
    assert.deepEqual(Array.from({length: 5}, (_, i) => view.getInt16(44 + i * 2, true)),
        [-32768, -16384, 0, 16384, 32767]);
});

test('拉丁词和数字接合处补空格，中文、现有空白与标点保持原样', () => {
    const cases = [
        ['world', 'Hello', 'again', ' world '],
        ['版本', '当前', '已更新', '版本'],
        ['更新', 'v1', '。', '更新'],
        ['v2', '版本是 ', '!', 'v2'],
        ['数字', '数字：', '123', '数字'],
        ['123', '值', 'ms', '123 '],
    ];
    for (const [text, before, after, expected] of cases) {
        assert.equal(withWordSpacing(text, before, after), expected);
    }
});

test('转写只统一中文句子的全角标点，保留英文、网址、版本、数值和代码', () => {
    const cases = [
        ['你好, 帮我检查一下. 可以吗? 好的!', '你好，帮我检查一下。可以吗？好的！'],
        ['先跑 git status, 再检查 JSON: 修完就提交;', '先跑 git status，再检查 JSON：修完就提交；'],
        ['Open Settings, then restart. 接下来呢? All done!', 'Open Settings, then restart. 接下来呢？All done!'],
        ['版本是 0.3.1, 大小是 1,200 KB, 12:30 发布.', '版本是 0.3.1，大小是 1,200 KB，12:30 发布。'],
        ['打开 https://example.com?a=3,b=4, 再看 `fn(a, b)`.', '打开 https://example.com?a=3,b=4，再看 `fn(a, b)`。'],
        ['你好，世界。\n  再会, 朋友。', '你好，世界。\n  再会，朋友。'],
        ['请检查这段代码是否有问题?然后把错误原因写到说明里。', '请检查这段代码是否有问题？然后把错误原因写到说明里。'],
    ];
    for (const [input, expected] of cases) {
        assert.equal(normalizeChinesePunctuation(input), expected);
        assert.equal(normalizeChinesePunctuation(expected), expected);
    }
});

test('失焦时追加到最新草稿末尾，聚焦且草稿一致时沿用录音选区', () => {
    const anchor = {value: '旧草稿', start: 1, end: 2, changed: false};
    assert.equal(draftInsertionAnchor('旧草稿', anchor, true), anchor);
    assert.equal(draftInsertionAnchor('新草稿', anchor, true), null);
    assert.deepEqual(draftInsertionAnchor('新草稿', {...anchor, changed: true}, false),
        {value: '新草稿', start: 3, end: 3});
    assert.deepEqual(draftInsertionAnchor('草稿', null, true), {value: '草稿', start: 2, end: 2});
});

test('声波将正负采样转换为电平，静音贴近基线，响声保持在显示上限内', () => {
    assert.equal(microphoneLevel(new Float32Array(8)), 0);
    assert.equal(microphoneLevel(new Float32Array([-0.001, 0.001])), 0);
    assert.equal(microphoneLevel(new Float32Array([-1, 1])), 1);
    const quiet = microphoneLevel(new Float32Array([-0.05, 0.05]));
    const loud = microphoneLevel(new Float32Array([-0.10, 0.10]));
    assert.ok(quiet > 0 && loud > quiet);
});

test('录音请求固定在回环地址，不跟随跳转或附带凭据', async t => {
    const calls: Array<[string, RequestInit]> = [];
    t.mock.method(globalThis, 'fetch', async (path: string, options: RequestInit) => {
        calls.push([path, options]);
        return new Response('ok');
    });
    const body = new Blob(['wav'], {type: 'audio/wav'});
    const {signal} = new AbortController();
    await localRequest(43821, '/inference', signal, body);
    assert.deepEqual(calls, [[
        'http://127.0.0.1:43821/inference',
        {method: 'POST', body, signal, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer'},
    ]]);
    for (const port of [0, 65536, '43821@elsewhere.example']) {
        assert.throws(() => localRequest(port as number, '/inference', signal, body), /本机语音端口无效/);
    }
    assert.equal(calls.length, 1);
});

test('只采用当前托管进程的就绪端口', () => {
    const logs = ['CADT_VOICE_READY 2547 42820', 'CADT_VOICE_READY 6543 43821',
        'CADT_VOICE_READY 6543 68531', 'CADT_VOICE_READY 6543 49824 invalid'];
    assert.equal(readyPort(logs, 6543), 43821);
    assert.equal(readyPort(logs, 0), 0);
    assert.equal(readyPort(logs, 1847), 0);
    assert.equal(readyPort(null, 6543), 0);
});

test('点击时启动托管引擎，健康检查通过才开麦', async t => {
    const controller = new AbortController();
    const calls = [];
    const engine = {
        available: () => true,
        start: async () => { calls.push(['start']); },
        status: async () => ({state: 'running', pid: 6543}),
        logs: async () => ['CADT_VOICE_READY 6543 43821'],
    };
    t.mock.method(globalThis, 'fetch', async (path: string) => {
        calls.push(['http', path]);
        return new Response('ok');
    });
    assert.equal(await prepareEngine(engine, controller.signal), 43821);
    assert.deepEqual(calls, [['start'], ['http', 'http://127.0.0.1:43821/health']]);
    controller.abort();
    await assert.rejects(prepareEngine(engine, controller.signal), {name: 'AbortError'});
    assert.equal(calls.length, 2);
});

test('安装包缺少引擎时反馈明确的重新导入提示', async t => {
    t.mock.method(globalThis, 'fetch', () => assert.fail('失败的引擎不应发起探活'));
    const engine = {
        available: () => true,
        start: async () => { throw new Error('file not found'); },
        status: async () => null,
        logs: async () => [],
    };
    await assert.rejects(prepareEngine(engine, new AbortController().signal), /Windows x64 完整包/);
});

test('MCP 转写只调用已选且可用的工具，取消后不提交录音', async () => {
    const mcpTool = 'mcp__asr__test_asr';
    const calls = [];
    const backend = {
        MCPRecordingTools: async () => [mcpTool],
        MCPTranscribeRecording: async (name: string, bytes: string) => {
            calls.push([name, bytes]);
            return '测试转写';
        },
    };
    await assert.rejects(prepareMcpRecording({}, backend), /选择 MCP/);
    await assert.rejects(prepareMcpRecording({mcpTool: 'mcp__disabled__asr'}, backend), /未就绪/);
    const call = await prepareMcpRecording({mcpTool}, backend);
    const wav = new Blob([encodeWav(new Float32Array([0.2]))]);
    const controller = new AbortController();
    assert.equal(await call(wav, controller.signal), '测试转写');
    assert.deepEqual(calls, [[mcpTool, Buffer.from(await wav.arrayBuffer()).toString('base64')]]);
    controller.abort();
    await assert.rejects(call(wav, controller.signal), {name: 'AbortError'});
    assert.equal(calls.length, 1);
});

test('服务商转写检查配置，把录音前确认的地址交给后端核对', async () => {
    // 多家并存：语音识别绑 p2（已启用有 Key），p1 是别的账号——必须认绑定那家。
    let config = normalizeExternalToolsConfig({
        config: {
            version: 2, sources: {},
            builtinProviders: {
                p1: {id: 'p1', name: '别的账号', enabled: true, baseUrl: 'https://other.example/v1/tools', keyRef: 'dpapi:builtin-p1'},
                p2: {id: 'p2', name: '语音账号', enabled: false, baseUrl: 'https://speech.example/v1/tools', keyRef: 'dpapi:builtin-p2'},
            },
            capabilities: {asr: {mode: 'builtin', builtin: 'deepseek', providerId: 'p2'}},
        },
    });
    const calls = [];
    const backend = {
        ToolsConfigGetV2: async () => ({config: {version: 2, sources: {}, builtinProviders: config.builtinProviders, capabilities: config.capabilities}}),
        ExternalASRRecording: async (baseUrl: string, audio: string) => {
            calls.push([baseUrl, audio]);
            return {text: '服务商返回的草稿'};
        },
    };
    await assert.rejects(prepareProviderRecording(backend), /启用内置 DeepSeek/);
    config = normalizeExternalToolsConfig({
        config: {version: 2, sources: {}, capabilities: config.capabilities,
            builtinProviders: {...config.builtinProviders, p2: {...config.builtinProviders.p2, enabled: true}}},
    });
    const provider = await prepareProviderRecording(backend);
    assert.equal(provider.host, 'speech.example');
    assert.equal(provider.origin, 'https://speech.example');
    assert.deepEqual(calls, []);
    const wav = new Blob([encodeWav(new Float32Array([0.2]))]);
    config = normalizeExternalToolsConfig({
        config: {version: 2, sources: {}, capabilities: config.capabilities,
            builtinProviders: {...config.builtinProviders, p2: {...config.builtinProviders.p2, baseUrl: 'https://moved.example/v1/tools'}}},
    });
    const controller = new AbortController();
    assert.equal(await provider.transcribeWav(wav, controller.signal), '服务商返回的草稿');
    assert.deepEqual(calls, [['https://speech.example/v1/tools', Buffer.from(await wav.arrayBuffer()).toString('base64')]]);
    controller.abort();
    await assert.rejects(provider.transcribeWav(wav, controller.signal), {name: 'AbortError'});
});

test('服务商转写：内置 DeepSeek 未配置 Key 时报 VoiceSetupRequired（v2 掩码判定）', async () => {
    const config = normalizeExternalToolsConfig({
        config: {version: 2, sources: {},
            builtinProviders: {p1: {id: 'p1', name: '未配 Key', enabled: true, baseUrl: 'https://speech.example/v1/tools'}},
            capabilities: {asr: {mode: 'builtin', builtin: 'deepseek', providerId: 'p1'}}},
    });
    const backend = {
        ToolsConfigGetV2: async () => ({config: {version: 2, sources: {}, builtinProviders: config.builtinProviders, capabilities: config.capabilities}}),
        ExternalASRRecording: async () => ({text: '不该被调用'}),
    };
    await assert.rejects(prepareProviderRecording(backend), /启用内置 DeepSeek/);
});

test('静音计时从最后一次检测到声音开始，静音或短促杂音不会交给引擎', () => {
    const silence = {lastVoiceAt: null};
    assert.equal(observeSilence(silence, 0, 9000), false);
    assert.equal(observeSilence(silence, 0.025, 10000), false);
    assert.equal(observeSilence(silence, 0, 17999), false);
    assert.equal(observeSilence(silence, 0.025, 18000), false);
    assert.equal(observeSilence(silence, 0, 25999), false);
    assert.equal(observeSilence(silence, 0, 26000), true);
    const pcm = new Float32Array(16000).fill(0.002);
    assert.equal(hasRecordingSpeech(pcm), false);
    pcm.fill(0.1, 0, 320);
    assert.equal(hasRecordingSpeech(pcm), false);
    pcm.fill(0.04, 640, 640 + 6 * 320);
    assert.equal(hasRecordingSpeech(pcm), true);
});

test('录音时长按秒显示，Space 快捷键避开输入法组合与其他修饰键', () => {
    assert.deepEqual([0, 1950, 59000, 60500].map(recordingDuration), ['0:00', '0:01', '0:59', '1:00']);
    const combo = {code: 'Space', ctrlKey: true, shiftKey: true} as KeyboardEvent;
    assert.equal(isVoiceShortcut(combo), true);
    for (const except of [{isComposing: true}, {keyCode: 229}, {metaKey: true}, {altKey: true}, {shiftKey: false}]) {
        assert.equal(isVoiceShortcut({...combo, ...except}), false);
    }
});
