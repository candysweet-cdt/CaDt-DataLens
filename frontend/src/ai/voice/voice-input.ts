// 主程序的语音输入：录制、权限、会话草稿与生命周期独立于转写来源。
import {iconSvg} from '../../core/icons.ts';
import {VOICE_UPLOAD_ORIGIN_KEY} from '../../core/storage-keys.ts';
import {drawWaveform, maxRecordingMs, monitorMicrophone, observeSilence, recordingDuration, sampleRms} from './voice-audio.ts';
import {bindVoiceHold, bindVoiceToggle} from './voice-shortcuts.ts';
import {prepareEngine, prepareMcpRecording, prepareProviderRecording, transcribe, transcribeOffline, VoiceSetupRequired} from './voice-transcription.ts';
import type {OfflineVoiceEngine, VoiceBackend, WavTranscriber} from './voice-transcription.ts';

type VoicePanel = {
    isOpen(): boolean;
    bridgeGetState(): {viewingSessionId?: string} | undefined;
    bridgeOnSessionSwitch(listener: () => void): () => void;
    bridgeComposerExpandState(sessionId: string): {ok?: boolean} | null;
};
type VoicePreferences = {
    enabled?: boolean; source?: 'offline' | 'mcp' | 'provider'; mcpTool?: string;
    waveform?: boolean; chinesePunctuation?: boolean; holdToRecord?: boolean;
};
export type BuiltinVoiceDeps = {
    backend: VoiceBackend;
    getPanel: () => VoicePanel | null;
    offline: OfflineVoiceEngine;
    toast: (body: string, kind: 'info' | 'error') => void;
    configureSource: (source: VoiceSource) => void;
    openMicrophoneSettings: () => unknown;
};
type DraftAnchor = {value: string; start: number; end: number; changed?: boolean};
type VoiceJob = {
    anchor: DraftAnchor | null; host: VoicePanel; sessionId: string; prefs: VoicePreferences;
    hold: boolean; controller: AbortController; phase: 'preparing' | 'recording' | 'transcribing';
    transcribeWav?: WavTranscriber; providerHost?: string; hasWaveform?: boolean; sessionChanged?: boolean;
    stopRecording?: () => void; stopMonitoring?: () => void;
};
type VoiceDialogAction = {heading: string; message: string; action: string; cancel: string};
type VoiceSource = NonNullable<VoicePreferences['source']>;
const voiceShortcut = 'Ctrl+Shift+Space';
const micIcon = iconSvg('microphone', 16);
const stopIcon = iconSvg('stop', 16);
const busyIcons = `<span class="voice-spinner">${iconSvg('loader', 16)}</span><span class="voice-cancel">${iconSvg('close', 16)}</span>`;

function recordingPreferences(): VoicePreferences {
    try {
        return JSON.parse(document.documentElement.dataset.voiceInputPreferences || '{}') || {};
    } catch {
        // 设置载荷损坏时使用离线默认值。
        return {};
    }
}

export function withWordSpacing(text: string, before: string, after: string) {
    const headSpace = /[\p{Script=Latin}0-9]$/u.test(before) && /^[\p{Script=Latin}0-9]/u.test(text);
    const tailSpace = /[\p{Script=Latin}0-9]$/u.test(text) && /^[\p{Script=Latin}0-9]/u.test(after);
    return (headSpace ? ' ' : '') + text + (tailSpace ? ' ' : '');
}

export function draftInsertionAnchor(value: string, anchor: DraftAnchor | null, focused: boolean) {
    if (!focused || !anchor) return {value, start: value.length, end: value.length};
    return !anchor.changed && value === anchor.value ? anchor : null;
}

function insertDraft(input: HTMLTextAreaElement, anchor: DraftAnchor, text: string) {
    const insertion = withWordSpacing(text, anchor.value.slice(0, anchor.start), anchor.value.slice(anchor.end));
    input.focus();
    input.setSelectionRange(anchor.start, anchor.end);
    // insertText 走浏览器的撤销栈。兼容不支持该操作的 WebView。
    if (document.activeElement !== input || !document.execCommand('insertText', false, insertion)) {
        input.setRangeText(insertion, anchor.start, anchor.end, 'end');
        input.dispatchEvent(new Event('input', {bubbles: true}));
    }
}

function requestVoiceAction(dialog: HTMLDialogElement, {heading, message, action, cancel}: VoiceDialogAction, signal: AbortSignal) {
    if (signal.aborted) return Promise.resolve(false);
    dialog.querySelector('h2')!.textContent = heading;
    dialog.querySelector('p')!.textContent = message;
    dialog.querySelector('[value="yes"]')!.textContent = action;
    dialog.querySelector('[value="no"]')!.textContent = cancel;
    dialog.returnValue = '';
    return new Promise<boolean>(resolve => {
        const abort = () => dialog.close('no');
        signal.addEventListener('abort', abort, {once: true});
        dialog.addEventListener('close', () => {
            signal.removeEventListener('abort', abort);
            resolve(!signal.aborted && dialog.returnValue === 'yes');
        }, {once: true});
        dialog.showModal();
    });
}

function voiceConsent() {
    // 每个 WebView 配置只记最近同意的来源。设置切换至其他来源时重新确认。
    let cached = '';
    return {
        get() {
            try {
                return localStorage.getItem(VOICE_UPLOAD_ORIGIN_KEY) || cached;
            } catch {
                // 禁用存储时仅在当前窗口记住同意。
                return cached;
            }
        },
        remember(origin: string) {
            cached = origin;
            try {
                localStorage.setItem(VOICE_UPLOAD_ORIGIN_KEY, origin);
            } catch (error) {
                console.warn('语音上传同意仅在当前窗口有效', error);
            }
        },
    };
}

function createVoiceDialog() {
    const dialog = document.createElement('dialog');
    dialog.className = 'offline-voice-dialog';
    dialog.setAttribute('aria-labelledby', 'offline-voice-dialog-title');
    dialog.setAttribute('aria-describedby', 'offline-voice-dialog-message');
    dialog.innerHTML = [
        '<h2 id="offline-voice-dialog-title"></h2><p id="offline-voice-dialog-message"></p>',
        '<form method="dialog"><button class="dlg-btn" value="no" autofocus></button>',
        '<button class="dlg-btn primary" value="yes"></button></form>',
    ].join('');
    dialog.querySelector<HTMLButtonElement>('[value="yes"]')!.addEventListener('click', event => {
        if (!event.isTrusted) event.preventDefault();
    });
    document.body.appendChild(dialog);
    return dialog;
}

function createVoiceSetupDialog() {
    const dialog = document.createElement('dialog');
    dialog.id = 'ai-voice-setup';
    dialog.className = 'offline-voice-dialog';
    dialog.setAttribute('aria-labelledby', 'ai-voice-setup-title');
    dialog.innerHTML = `
        <h2 id="ai-voice-setup-title">选择语音转写方式</h2>
        <form method="dialog" class="ai-voice-setup-actions">
            <button class="dlg-btn" value="offline">下载插件</button>
            <button class="dlg-btn" value="mcp">配置 MCP</button>
            <button class="dlg-btn" value="provider">配置服务商</button>
            <button class="dlg-btn ai-voice-setup-close" value="" autofocus>关闭</button>
        </form>`;
    document.body.appendChild(dialog);
    return dialog;
}

function showVoiceSetup(dialog: HTMLDialogElement, configure: BuiltinVoiceDeps['configureSource']) {
    if (dialog.open) return;
    dialog.returnValue = '';
    dialog.addEventListener('close', () => {
        const source = dialog.returnValue;
        if (source === 'offline' || source === 'mcp' || source === 'provider') configure(source);
    }, {once: true});
    dialog.showModal();
}

function handleRecording(stream: MediaStream, job: VoiceJob, handlers: {
    fail: (job: VoiceJob, message: string) => void;
    result: (job: VoiceJob, recording: Blob) => Promise<void>;
}) {
    const {signal} = job.controller;
    signal.addEventListener('abort', () => stream.getTracks().forEach(track => track.stop()), {once: true});
    const recorder = new MediaRecorder(stream);
    const chunks: Blob[] = [];
    const on = {signal};
    recorder.addEventListener('dataavailable', event => {
        if (event.data.size) chunks.push(event.data);
    }, on);
    recorder.addEventListener('error', () => handlers.fail(job, '麦克风录音失败'), on);
    recorder.addEventListener('stop', () => {
        if (job.phase !== 'transcribing') {
            handlers.fail(job, '麦克风录音意外停止');
            return;
        }
        void handlers.result(job, new Blob(chunks, {type: recorder.mimeType}));
    }, on);
    for (const track of stream.getAudioTracks()) {
        track.addEventListener('ended', () => handlers.fail(job, '麦克风已断开'), on);
    }
    recorder.start();
    job.stopRecording = () => {
        recorder.stop();
        stream.getTracks().forEach(track => track.stop());
    };
}

function createVoiceControls(button: HTMLButtonElement) {
    const copy = document.createElement('button');
    const settings = document.createElement('button');
    const wave = document.createElement('canvas');
    const duration = document.createElement('span');
    button.type = copy.type = settings.type = 'button';
    button.className = copy.className = settings.className = 'ai-pill';
    wave.id = 'ai-voice-waveform';
    wave.setAttribute('aria-hidden', 'true');
    copy.textContent = '复制转写';
    settings.textContent = '打开麦克风设置';
    duration.className = 'offline-voice-status';
    duration.id = 'ai-voice-duration';
    duration.dataset.tip = '已录音时长';
    duration.setAttribute('aria-hidden', 'true');
    button.before(copy, settings, duration, wave);
    const dialog = createVoiceDialog();
    const setupDialog = createVoiceSetupDialog();
    return {button, copy, settings, wave, duration, dialog, setupDialog, dispose: () => {
        for (const element of [copy, settings, duration, wave, dialog, setupDialog]) element.remove();
    }};
}

async function prepareTranscriber(job: VoiceJob, deps: BuiltinVoiceDeps,
    dialog: HTMLDialogElement, consent: ReturnType<typeof voiceConsent>): Promise<WavTranscriber | null> {
    const {prefs, controller: {signal}} = job;
    if (prefs.source === 'mcp') {
        return prepareMcpRecording(prefs, deps.backend);
    }
    if (prefs.source === 'provider') {
        const provider = await prepareProviderRecording(deps.backend);
        signal.throwIfAborted();
        if (consent.get() !== provider.origin) {
            const accepted = await requestVoiceAction(dialog, {
                heading: '允许向服务商上传录音？',
                message: `停录后会将整段音频发送到 ${provider.origin} 转写，可能产生服务费。本次同意将用于该服务商的后续录音。`,
                action: '同意并录音',
                cancel: '取消',
            }, signal);
            if (!accepted) return null;
            consent.remember(provider.origin);
        }
        job.providerHost = provider.host;
        return provider.transcribeWav;
    }
    if (!deps.offline.available()) throw new VoiceSetupRequired('离线语音引擎未就绪');
    const port = await prepareEngine(deps.offline, signal);
    return (wav, requestSignal) => transcribeOffline(wav, port, requestSignal);
}

function watchRecording(job: VoiceJob, stream: MediaStream, controls: ReturnType<typeof createVoiceControls>,
    finish: (job: VoiceJob) => void) {
    const start = performance.now();
    const updateDuration = () => { controls.duration.textContent = recordingDuration(performance.now() - start); };
    updateDuration();
    const clock = setInterval(updateDuration, 250);
    const max = setTimeout(() => finish(job), maxRecordingMs);
    let stopMonitor: (() => void) | undefined;
    try {
        const draw = drawWaveform(controls.wave);
        const silence: {lastVoiceAt: number | null} = {lastVoiceAt: null};
        stopMonitor = monitorMicrophone(stream, samples => {
            if (!controls.wave.classList.contains('hidden')) draw?.(samples);
            if (observeSilence(silence, sampleRms(samples), performance.now())) finish(job);
        });
    } catch (error) {
        console.warn('无法监测录音电平', error);
    }
    job.stopMonitoring = () => {
        clearTimeout(max);
        clearInterval(clock);
        stopMonitor?.();
        job.stopMonitoring = undefined;
    };
    return !!stopMonitor;
}

function renderVoiceControls(controls: ReturnType<typeof createVoiceControls>, active: VoiceJob | null,
    pendingText: string, microphoneBlocked: boolean) {
    const {button, copy, settings, wave, duration} = controls;
    const phase = active?.phase;
    const prefs = recordingPreferences();
    const recording = phase === 'recording';
    const label = phase ? {
        preparing: '正在准备语音引擎，点击取消',
        recording: active?.providerHost
            ? `正在录音，停录后上传至 ${active.providerHost} 转写`
            : '正在录音，停录后转写',
        transcribing: '正在转写，点击取消',
    }[phase] : {mcp: 'MCP 语音输入', provider: '服务商语音输入，停录后上传音频', offline: '离线语音输入'}[prefs.source || 'offline'];
    button.innerHTML = recording ? stopIcon : phase ? busyIcons : micIcon;
    const keys = prefs.holdToRecord === true ? `${voiceShortcut} / 按住 Ctrl+Alt` : voiceShortcut;
    button.dataset.tip = phase ? label : `${label}（${keys}）`;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-keyshortcuts', 'Control+Shift+Space');
    button.setAttribute('aria-pressed', String(recording));
    button.setAttribute('aria-busy', String(phase === 'preparing' || phase === 'transcribing'));
    button.classList.toggle('active', !!phase);
    button.classList.toggle('voice-recording', recording);
    button.classList.toggle('hidden', prefs.enabled === false);
    copy.classList.toggle('hidden', prefs.enabled === false || !pendingText);
    settings.classList.toggle('hidden', prefs.enabled === false || !!phase || !microphoneBlocked);
    wave.classList.toggle('hidden', !recording || !active?.hasWaveform || prefs.waveform === false);
    duration.classList.toggle('hidden', !recording);
}

export function mountBuiltinVoiceInput(deps: BuiltinVoiceDeps) {
    const input = document.querySelector<HTMLTextAreaElement>('#ai-input');
    const mic = document.querySelector<HTMLButtonElement>('#ai-voice-input');
    if (input && mic?.parentElement) return bindBuiltinVoiceInput(input, mic, deps);
}

function bindBuiltinVoiceInput(input: HTMLTextAreaElement, mic: HTMLButtonElement, deps: BuiltinVoiceDeps) {
    const panel = input.closest('#ai-panel');
    const controls = createVoiceControls(mic);
    const {button, copy, settings, dialog, setupDialog} = controls;
    const lifetime = new AbortController();
    const on = {signal: lifetime.signal};
    const consent = voiceConsent();
    let active: VoiceJob | null = null;
    let pendingText = '';
    let composing = false;
    let microphoneBlocked = false;
    const showVoiceError = (message: string) => deps.toast(message, 'error');

    const refresh = () => renderVoiceControls(controls, active, pendingText, microphoneBlocked);

    function end(job: VoiceJob | null, message?: string) {
        if (!job || active !== job) return;
        active = null;
        job.stopMonitoring?.();
        job.controller.abort();
        refresh();
        if (message) showVoiceError(message);
    }

    function finish(job: VoiceJob) {
        if (active !== job || job.phase !== 'recording') return;
        job.phase = 'transcribing';
        job.stopMonitoring?.();
        try {
            if (!job.stopRecording) throw new Error('录音器未启动');
            job.stopRecording();
            refresh();
        } catch {
            end(job, '麦克风录音意外停止，请重试');
        }
    }

    async function onResult(job: VoiceJob, recording: Blob) {
        try {
            if (!recording.size) throw new Error('录音为空，请再说一次');
            if (!job.transcribeWav) throw new Error('转写方式未就绪');
            const text = await transcribe(recording, job.transcribeWav, job.controller.signal, job.prefs.chinesePunctuation !== false);
            if (active !== job) return;
            if (!text) throw new Error('没有识别到内容，请再说一次');
            const {host, sessionId} = job;
            const anchor = draftInsertionAnchor(input.value, job.anchor, document.activeElement === input);
            if (anchor && !job.sessionChanged && !composing && host.isOpen() && !input.disabled && !input.readOnly
                && host.bridgeComposerExpandState(sessionId)?.ok) {
                insertDraft(input, anchor, text);
            } else {
                pendingText = text;
            }
            end(job);
        } catch (error) {
            end(job, error instanceof Error && error.name === 'TimeoutError' ? '语音转写超时'
                : error instanceof Error ? error.message : '语音转写失败，请重试');
        }
    }

    const canUseVoice = () => !composing && !dialog.open && !setupDialog.open && !input.disabled && !input.readOnly
        && recordingPreferences().enabled !== false && deps.getPanel()?.isOpen() === true;

    async function start(hold = false) {
        const prefs = recordingPreferences();
        const host = deps.getPanel();
        const sessionId = host?.bridgeGetState?.()?.viewingSessionId;
        if (active || !host || !sessionId || !canUseVoice()) return;
        if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder !== 'function') {
            showVoiceError('当前 WebView2 无法访问麦克风');
            return;
        }
        const anchor = document.activeElement === input
            ? {value: input.value, start: input.selectionStart, end: input.selectionEnd, changed: false}
            : null;
        const job: VoiceJob = {anchor, host, sessionId, prefs, hold, controller: new AbortController(), phase: 'preparing'};
        active = job;
        refresh();
        const {signal} = job.controller;
        const off = host.bridgeOnSessionSwitch(() => {
            if (job.phase === 'transcribing') job.sessionChanged = true;
            else end(job);
        });
        signal.addEventListener('abort', off, {once: true});
        try {
            const transcriber = await prepareTranscriber(job, deps, dialog, consent);
            if (!transcriber) { end(job); return; }
            job.transcribeWav = transcriber;
            signal.throwIfAborted();
            const stream = await navigator.mediaDevices.getUserMedia({audio: true});
            if (signal.aborted) {
                stream.getTracks().forEach(track => track.stop());
                return;
            }
            microphoneBlocked = false;
            handleRecording(stream, job, {fail: end, result: onResult});
            job.phase = 'recording';
            job.hasWaveform = watchRecording(job, stream, controls, finish);
            refresh();
        } catch (error) {
            if (active !== job) return;
            if (error instanceof VoiceSetupRequired) {
                end(job);
                showVoiceSetup(setupDialog, deps.configureSource);
                return;
            }
            const name = error instanceof Error ? error.name : '';
            if (name === 'NotAllowedError' || name === 'SecurityError') {
                microphoneBlocked = true;
                end(job, '麦克风权限被拒绝。请打开麦克风设置，允许桌面应用访问后重试。');
                return;
            }
            const hint = {
                NotFoundError: '未检测到麦克风',
                NotReadableError: '麦克风无法使用，可能被其他应用占用',
            }[name] || (error instanceof Error ? error.message : '无法开始录音，请重试');
            end(job, hint);
        }
    }

    window.addEventListener('cadt-voice-input-settings', () => {
        const prefs = recordingPreferences();
        if (active && (prefs.enabled === false || prefs.source !== active.prefs.source
            || (active.hold && active.phase !== 'transcribing' && prefs.holdToRecord !== true)
            || (prefs.source === 'mcp' && prefs.mcpTool !== active.prefs.mcpTool))) end(active);
        else refresh();
    }, on);
    button.addEventListener('click', event => {
        if (!event.isTrusted) return;
        if (active?.phase === 'recording') finish(active);
        else if (active) end(active);
        else void start();
    }, on);
    settings.addEventListener('click', async () => {
        try {
            await deps.openMicrophoneSettings();
        } catch {
            showVoiceError('请打开 Windows 设置 → 隐私和安全性 → 麦克风');
        }
    }, on);
    copy.addEventListener('click', async () => {
        const text = pendingText;
        try {
            if (deps.backend?.CopyText) await deps.backend.CopyText(text);
            else await navigator.clipboard.writeText(text);
            if (pendingText === text) pendingText = '';
            refresh();
        } catch {
            showVoiceError('暂时无法复制转写文字，请再试一次');
        }
    }, on);
    input.addEventListener('input', () => { if (active?.anchor) active.anchor.changed = true; }, on);
    input.addEventListener('compositionstart', () => { composing = true; }, on);
    input.addEventListener('compositionend', () => { composing = false; }, on);
    bindVoiceToggle(input, button, {
        allowed: canUseVoice,
        toggle: () => {
            if (active?.phase === 'recording') finish(active);
            else if (!active) void start();
        },
        cancel: () => { if (!active) return false; end(active); return true; },
    }, lifetime.signal);
    bindVoiceHold({
        canStart: () => !active && document.activeElement === input && canUseVoice()
            && recordingPreferences().holdToRecord === true,
        start: () => void start(true),
        stop: cancelled => {
            if (!active?.hold || active.phase === 'transcribing') return;
            if (!cancelled && active.phase === 'recording') finish(active);
            else end(active);
        },
    }, lifetime.signal);
    // 面板折叠时停止录音。已提交给本机的转写可以完成，文字留在「复制转写」。
    const visibility = new MutationObserver(() => {
        if (active && active.phase !== 'transcribing' && !active.host.isOpen()) end(active);
    });
    if (panel) visibility.observe(panel, {attributes: true, attributeFilter: ['class']});
    const dispose = () => {
        end(active);
        lifetime.abort();
        visibility.disconnect();
        controls.dispose();
    };
    window.addEventListener('pagehide', dispose, on);
    refresh();
    return dispose;
}

