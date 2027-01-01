// 主程序的语音输入：录制、权限、会话草稿与生命周期独立于转写来源。
import {createButton} from '../../core/ui/public.ts';
import {createVoiceDialogs} from './voice-setup.ts';
import type {VoiceSource} from '../../core/voice-source.ts';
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
    enabled?: boolean; source?: VoiceSource; mcpTool?: string;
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
import {composerControl} from '../../core/text/composer-editor.ts';
type DraftAnchor = {value: string; start: number; end: number; changed?: boolean; revision?:number};
type VoiceJob = {
    anchor: DraftAnchor | null; host: VoicePanel; sessionId: string; prefs: VoicePreferences;
    hold: boolean; controller: AbortController; phase: 'preparing' | 'recording' | 'transcribing';
    transcribeWav?: WavTranscriber; providerHost?: string; hasWaveform?: boolean; sessionChanged?: boolean;
    stopRecording?: () => void; stopMonitoring?: () => void;
};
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

function insertDraft(input: HTMLElement, anchor: DraftAnchor, text: string) {
    const insertion = withWordSpacing(text, anchor.value.slice(0, anchor.start), anchor.value.slice(anchor.end));
    input.focus();
    const port = composerControl(input);
    if (port.pastePlain) return port.setRangeText(insertion,anchor.start,anchor.end,'end');
    port.setSelectionRange(anchor.start, anchor.end);
    // insertText 走浏览器的撤销栈。兼容不支持该操作的 WebView。
    if (document.activeElement !== input || !document.execCommand('insertText', false, insertion)) {
        port.setRangeText(insertion, anchor.start, anchor.end, 'end');
        input.dispatchEvent(new Event('input', {bubbles: true}));
    }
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
    const copy = createButton({label: '复制转写', className: 'ai-pill', appearance: 'plain'});
    const settings = createButton({label: '打开麦克风设置', className: 'ai-pill', appearance: 'plain'});
    const wave = document.createElement('canvas');
    const duration = document.createElement('span');
    button.type = 'button';
    button.className = button.id ? 'ai-pill' : 'ai-pill session-voice-input';
    if (button.id) wave.id = 'ai-voice-waveform';
    else wave.className = 'session-voice-waveform';
    wave.setAttribute('aria-hidden', 'true');
    duration.className = 'offline-voice-status';
    if (button.id) duration.id = 'ai-voice-duration';
    else duration.classList.add('session-voice-duration');
    duration.dataset.tip = '已录音时长';
    duration.setAttribute('aria-hidden', 'true');
    button.before(copy, settings, duration, wave);
    const dialog = createVoiceDialogs();
    return {button, copy, settings, wave, duration, dialog, dispose: () => {
        dialog.dispose();
        for (const element of [copy, settings, duration, wave]) element.remove();
    }};
}

async function prepareTranscriber(job: VoiceJob, deps: BuiltinVoiceDeps,
    dialog: ReturnType<typeof createVoiceDialogs>, consent: ReturnType<typeof voiceConsent>): Promise<WavTranscriber | null> {
    const {prefs, controller: {signal}} = job;
    if (prefs.source === 'mcp') {
        return prepareMcpRecording(prefs, deps.backend);
    }
    if (prefs.source === 'provider') {
        const provider = await prepareProviderRecording(deps.backend);
        signal.throwIfAborted();
        if (consent.get() !== provider.origin) {
            const accepted = await dialog.confirmTransfer(provider.origin, signal);
            if (!accepted || signal.aborted) return null;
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
            ? `正在录音，停录后发送至 ${active.providerHost} 转写`
            : '正在录音，停录后转写',
        transcribing: '正在转写，点击取消',
    }[phase] : {mcp: 'MCP 语音输入', provider: '跟随外部工具，停录后发送录音转写', offline: '离线语音输入'}[prefs.source || 'offline'];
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

const voiceServices = new WeakMap<Document, BuiltinVoiceDeps>();
const recordingOwner = new WeakMap<Document,VoiceJob>();
const retained = new WeakMap<object,string>();
type HoldTarget = Parameters<typeof bindVoiceHold>[0];
const holdGroups = new WeakMap<Document,{targets:Set<HoldTarget>; lifetime:AbortController}>();

// 每个窗口只安装一组按住录音监听。抬键、取消始终投给按下时的输入框。
function registerHold(target:HoldTarget, signal:AbortSignal) {
    let group = holdGroups.get(document);
    if (!group) {
        const targets = new Set<HoldTarget>();
        const lifetime = new AbortController();
        group = {targets,lifetime};
        holdGroups.set(document,group);
        let candidate:HoldTarget|undefined, owner:HoldTarget|undefined;
        bindVoiceHold({
            canStart:()=>{
                if (candidate && (!targets.has(candidate) || !candidate.canStart())) candidate=undefined;
                candidate ??= [...targets].find(t=>t.canStart());
                return !!candidate;
            },
            start:()=>{owner=candidate; candidate=undefined; owner?.start();},
            stop:cancelled=>{candidate=undefined; owner?.stop(cancelled); owner=undefined;},
        },lifetime.signal);
    }
    const activeGroup = group;
    activeGroup.targets.add(target);
    signal.addEventListener('abort',()=>{
        activeGroup.targets.delete(target);
        if (!activeGroup.targets.size) {
            activeGroup.lifetime.abort();
            holdGroups.delete(document);
        }
    },{once:true});
}

export function mountSessionVoice(input:HTMLElement, button:HTMLButtonElement, id:string, session:object) {
    const services = voiceServices.get(input.ownerDocument);
    if (!services) return;
    const isOpen = () => input.isConnected && !composerControl(input).disabled && !!input.closest('.sidechat-pane.active');
    const panel:VoicePanel = {
        isOpen, bridgeGetState:()=>({viewingSessionId:id}),
        bridgeComposerExpandState:key=>({ok:key===id && isOpen()}),
        bridgeOnSessionSwitch:fn=>services.getPanel()?.bridgeOnSessionSwitch(fn) || (()=>undefined),
    };
    return bindBuiltinVoiceInput(input, button, {...services,getPanel:()=>panel},session);
}

export function mountBuiltinVoiceInput(deps: BuiltinVoiceDeps) {
    voiceServices.set(document,deps);
    const input = document.querySelector<HTMLElement>('#ai-input');
    const mic = document.querySelector<HTMLButtonElement>('#ai-voice-input');
    if (input && mic?.parentElement) return bindBuiltinVoiceInput(input, mic, deps);
}

function bindBuiltinVoiceInput(input: HTMLElement, mic: HTMLButtonElement, deps: BuiltinVoiceDeps, session?:object) {
    const panel = input.closest('#ai-panel, .sidechat-pane');
    const controls = createVoiceControls(mic);
    const {button, copy, settings, dialog} = controls;
    const lifetime = new AbortController();
    const on = {signal: lifetime.signal};
    const consent = voiceConsent();
    let active: VoiceJob | null = null;
    let pendingText = session ? retained.get(session) || '' : '';
    let composing = false;
    let microphoneBlocked = false;
    const showVoiceError = (message: string) => deps.toast(message, 'error');

    const refresh = () => renderVoiceControls(controls, active, pendingText, microphoneBlocked);

    function end(job: VoiceJob | null, message?: string) {
        if (!job || active !== job) return;
        if (recordingOwner.get(document)===job) recordingOwner.delete(document);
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
            const port = composerControl(input);
            const anchor = job.anchor && port.revision !== job.anchor.revision ? null :
                draftInsertionAnchor(port.logicalText ?? port.value, job.anchor, document.activeElement === input);
            if (anchor && !job.sessionChanged && !composing && host.isOpen() && !composerControl(input).disabled && !composerControl(input).readOnly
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

    const canUseVoice = () => !composing && !dialog.open && !composerControl(input).disabled && !composerControl(input).readOnly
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
            ? {value: composerControl(input).logicalText ?? composerControl(input).value, start: composerControl(input).selectionStart,
                end: composerControl(input).selectionEnd, revision: composerControl(input).revision, changed: false}
            : null;
        const job: VoiceJob = {anchor, host, sessionId, prefs, hold, controller: new AbortController(), phase: 'preparing'};
        if (recordingOwner.has(document)) return showVoiceError('另一个会话正在录音或转写');
        recordingOwner.set(document,job);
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
                dialog.choose(deps.configureSource);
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
    registerHold({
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
        if (session) {
            if (pendingText) retained.set(session,pendingText);
            else retained.delete(session);
        }
        end(active);
        lifetime.abort();
        visibility.disconnect();
        controls.dispose();
    };
    window.addEventListener('pagehide', dispose, on);
    refresh();
    return dispose;
}

