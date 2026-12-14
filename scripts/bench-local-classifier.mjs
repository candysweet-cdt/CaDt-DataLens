// bench-local-classifier.mjs: offline, synthetic text only. No plugin, model training,
// command runner, real workspace samples, credentials, logs or network dependencies.
import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {createAILocalClassifier} from '../frontend/src/ai/security/ai-local-classifier.ts';
import {LOCAL_CLASSIFIER_FACTORY_VERSION} from '../frontend/src/ai/security/local-classifier-weights.mjs';

const classifier = createAILocalClassifier({
    getAIAppDir: async () => 'memory:',
    getBackend: () => ({}),
    getConfig: () => ({localClassifierEnabled: true, localClassifierSemantic: 'off', localClassifierPersonalize: false}),
    getPluginClassifiers: () => [],
    readTextFile: async () => ({text: ''}),
    flash: () => {},
});
const inputs = Array.from({length: 120}, (_, i) => {
    const s = '样本 ' + i + '　Ｄａｔａ ' + (i % 13);
    return [s, s + '   元数据'.repeat(8), s + '\n第二列 ' + i, s.repeat(30)][i % 4];
});
function median(values) {
    return values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

async function batch(repeats) {
    globalThis.gc?.();
    const startHeap = process.memoryUsage().heapUsed;
    const cpu = process.cpuUsage();
    const start = performance.now();
    const latencies = [];
    let peakHeap = startHeap;
    for (let i = 0; i < repeats * inputs.length; i++) {
        const t0 = performance.now();
        const r = await classifier.classifyAll(inputs[i % inputs.length], {});
        latencies.push((performance.now() - t0) * 1000);
        if (!r || !Number.isFinite(r.score)) throw new Error('Expected a linear score');
        if (i % 16 === 15) peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
    }
    const elapsed = performance.now() - start;
    const used = process.cpuUsage(cpu);
    latencies.sort((a, b) => a - b);
    return {
        p50us: median(latencies), p95us: latencies[Math.ceil(latencies.length * .95) - 1],
        meanUs: elapsed * 1000 / latencies.length, cpuUs: (used.user + used.system) / latencies.length,
        sampledHeapGrowthKiB: (peakHeap - startHeap) / 1024,
    };
}

const digest = createHash('sha256');
let allowCount = 0;
for (const text of inputs) {
    const r = await classifier.classifyAll(text, {});
    if (!r || !Number.isFinite(r.score)) throw new Error('Missing result');
    digest.update(JSON.stringify([r.score, r.threshold, r.allow]));
    if (r.allow) allowCount++;
}
await batch(3);
const rounds = [];
// Windows 的进程 CPU 时钟粒度较粗；跨等长批次累计，避免短轮次量化到 0。
const repeats = 15;
for (let i = 0; i < 5; i++) rounds.push(await batch(repeats));
const cpuUsPerCall = Number((rounds.reduce((sum, r) => sum + r.cpuUs, 0) / rounds.length).toFixed(2));
const metrics = Object.fromEntries(Object.keys(rounds[0]).filter(key => key !== 'cpuUs').map(key =>
    [key, Number(median(rounds.map(r => r[key])).toFixed(2))]));
console.log(JSON.stringify({node: process.version, factory: LOCAL_CLASSIFIER_FACTORY_VERSION,
    fixtureCount: inputs.length, allowCount, scoreAndVerdictSHA256: digest.digest('hex'),
    warmup: 3 * inputs.length, measuredPerRound: repeats * inputs.length, rounds: rounds.length, cpuUsPerCall,
    explicitGc: !!globalThis.gc, medians: metrics}));
