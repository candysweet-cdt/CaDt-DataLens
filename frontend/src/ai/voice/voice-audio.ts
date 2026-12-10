// WebView2 录音转换及电平监测。所有来源使用同一份 16 kHz 单声道 PCM。
const sampleRate = 16000;
export const maxRecordingMs = 60000;
const silenceMs = 8000;
const speechRms = 0.008;

// WebView2 录出的 Opus 先由 Web Audio 解码、重采样和混成单声道。
// 本机引擎直接读取 16 kHz 单声道 PCM WAV。
export async function recordingToWav(recording: Blob) {
    const decoder = new OfflineAudioContext(1, 1, sampleRate);
    const decoded = await decoder.decodeAudioData(await recording.arrayBuffer());
    const mixer = new OfflineAudioContext(1, decoded.length, sampleRate);
    const source = mixer.createBufferSource();
    source.buffer = decoded;
    source.connect(mixer.destination);
    source.start();
    const pcm = (await mixer.startRendering()).getChannelData(0);
    return pcm.subarray(0, sampleRate * maxRecordingMs / 1000);
}

export function encodeWav(pcm: Float32Array) {
    const buffer = new ArrayBuffer(44 + pcm.length * 2);
    const view = new DataView(buffer);
    view.setUint32(0, 0x52494646); // RIFF
    view.setUint32(4, buffer.byteLength - 8, true);
    view.setUint32(8, 0x57415645); // WAVE
    view.setUint32(12, 0x666d7420); // fmt
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    view.setUint32(36, 0x64617461); // data
    view.setUint32(40, pcm.length * 2, true);
    pcm.forEach((sample, index) => {
        const clipped = Math.max(-1, Math.min(1, sample));
        view.setInt16(44 + index * 2, Math.round(clipped * (clipped < 0 ? 32768 : 32767)), true);
    });
    return buffer;
}

export function sampleRms(samples: Float32Array) {
    let energy = 0;
    for (const sample of samples) energy += sample * sample;
    return samples.length ? Math.sqrt(energy / samples.length) : 0;
}

export function microphoneLevel(samples: Float32Array) {
    return Math.min(1, Math.max(0, (sampleRms(samples) - 0.005) * 5));
}

export function hasRecordingSpeech(pcm: Float32Array) {
    // 短促的敲击不算说话；累计至少 120 ms 有声采样才交给转写。
    const frame = sampleRate / 50;
    let voicedFrames = 0;
    for (let start = 0; start + frame <= pcm.length; start += frame) {
        if (sampleRms(pcm.subarray(start, start + frame)) >= speechRms && ++voicedFrames === 6) return true;
    }
    return false;
}

export function observeSilence(state: {lastVoiceAt: number | null}, rms: number, now: number) {
    if (rms >= speechRms) {
        state.lastVoiceAt = now;
        return false;
    }
    return state.lastVoiceAt !== null && now - state.lastVoiceAt >= silenceMs;
}

export function drawWaveform(canvas: HTMLCanvasElement) {
    const width = 96;
    const height = 24;
    const bars = new Float32Array(24);
    const scale = window.devicePixelRatio || 1;
    canvas.width = width * scale;
    canvas.height = height * scale;
    const draw = canvas.getContext('2d');
    if (!draw) return;
    draw.scale(scale, scale);
    draw.fillStyle = getComputedStyle(canvas).color;
    return (samples: Float32Array) => {
        bars.copyWithin(0, 1);
        bars[bars.length - 1] = microphoneLevel(samples);
        draw.clearRect(0, 0, width, height);
        draw.beginPath();
        bars.forEach((level, index) => {
            const barHeight = 4 + level * 16;
            draw.roundRect(index * 4 + 1, (height - barHeight) / 2, 2, barHeight, 1);
        });
        draw.fill();
    };
}

export function monitorMicrophone(stream: MediaStream, onSamples: (samples: Float32Array) => void) {
    const audio = new AudioContext();
    const source = audio.createMediaStreamSource(stream);
    const analyser = audio.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const timer = setInterval(() => {
        if (audio.state !== 'running') return;
        analyser.getFloatTimeDomainData(samples);
        onSamples(samples);
    }, 50);

    void audio.resume().catch(error => console.warn('无法读取录音电平', error));
    return () => {
        clearInterval(timer);
        source.disconnect();
        void audio.close().catch(error => console.warn('无法关闭录音电平监测', error));
    };
}

export function recordingDuration(ms: number) {
    const seconds = Math.min(60, Math.floor(ms / 1000));
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

