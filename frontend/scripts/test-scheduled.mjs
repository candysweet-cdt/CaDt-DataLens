// 完整分组用 node:test 的显式 files 队列，避免 CLI 按路径重新排序。
// 历史耗时只能改变顺序，不能决定测试集合或通过状态。
import {run} from 'node:test';
import {spec} from 'node:test/reporters';
import {pipeline} from 'node:stream/promises';
import {readFileSync, mkdirSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {frontend, runtimeGroups, groupFiles, mayReuseTestResults} from './test-runtime.mjs';

const coldFirst = new Set([
    'test/ai/git/git-repo-exec-integration.test.ts',
    'test/ai/ai-ui-components.test.ts',
    'test/ai/source-syntax.test.ts',
    'test/core/check-undefined-idents.test.ts',
    'test/editor/markdown-live-source.test.ts',
    'test/settings/p5-settings-ai-config.test.ts',
    'test/settings/p5-settings-pages.test.ts',
    'test/settings/p5-settings-participants.test.ts',
]);

export function orderedTestFiles(files, durations) {
    if (!files.length || new Set(files).size !== files.length) throw Error('测试清单为空或有重复');
    const weight = f => Number.isFinite(durations?.[f]) && durations[f] >= 0
        ? durations[f] : coldFirst.has(f) ? 10000 : 0;
    return [...files].sort((a, b) => weight(b) - weight(a));
}

// 历史慢文件常集中在队首。真 DOM 文件会同步拉起独立 Chromium，单独限流，
// 普通文件仍用 Node 默认并发。按引用识别，兼容静态导入和按需 import()。
export function scheduledTestBatches(files) {
    const regular = [], browser = [];
    for (const name of files) {
        const source = readFileSync(resolve(frontend, name), 'utf8');
        (source.includes('_helpers/ui-browser.ts') ? browser : regular).push(name);
    }
    return [
        {files: regular, concurrency: true},
        {files: browser, concurrency: 3},
    ].filter(batch => batch.files.length);
}

function readCache(path) {
    try {
        return JSON.parse(readFileSync(path, 'utf8')) ?? {};
    } catch (error) {
        if (error.code !== 'ENOENT') console.warn('忽略不可读的测试缓存', error.message);
        return {};
    }
}

async function execute(group) {
    if (!runtimeGroups.includes(group)) throw Error('未知测试组 ' + group);
    const dir = resolve(frontend, 'node_modules/.cache/cadt-tests');
    const cache = resolve(dir, group.replace(':', '-') + '.json');
    const previous = readCache(cache);
    const all = orderedTestFiles(groupFiles(group), previous);
    const resultPath = cache + '.passed';
    const keys = new Map(), hits = new Map();
    let verify;
    const timings = {};
    if (process.argv[3] === '--local-cache' && mayReuseTestResults(process.env) &&
        ['test:ai', 'test:ui-core', 'test:ui-shell'].includes(group)) {
        try {
            const {createLocalTestCache} = await import('./test-result-cache.mjs');
            verify = () => createLocalTestCache(frontend);
            const fingerprint = createLocalTestCache(frontend);
            const saved = readCache(resultPath);
            for (const name of all) {
                const key = fingerprint(name);
                if (!key) continue;
                keys.set(name, key);
                const entry = saved[name];
                if (entry?.key !== key || !Number.isSafeInteger(entry.count) || entry.count <= 0) continue;
                hits.set(name, entry);
                timings[name] = previous[name];
                console.log('  (cached) ' + name + ' · ' + entry.count);
            }
        } catch (error) {
            console.warn('无法启用结果缓存，实跑', error.message);
            keys.clear();
            hits.clear();
        }
        console.log('纯单测复用 ' + hits.size + ' 个文件，实跑 ' + (all.length - hits.size) + ' 个文件');
    }
    const files = all.filter(name => !hits.has(name));
    if (!files.length) return 0;
    const pending = new Map(files.map(f => [resolve(frontend, f), f]));
    function recordSummary(data) {
        const name = pending.get(data.file);
        if (!name) throw Error('重复或未登记的测试结果 ' + data.file);
        pending.delete(data.file);
        timings[name] = data.duration_ms;
        const count = data.counts.tests;
        if (keys.has(name) && data.success && count > 0 && count === data.counts.passed &&
            !data.counts.skipped && !data.counts.cancelled && !data.counts.todo) {
            hits.set(name, {key: keys.get(name), count});
        }
    }
    let failed = false;
    for (const batch of scheduledTestBatches(files)) {
        let passed = false;
        const stream = run({...batch, isolation: 'process'});
        stream.on('test:summary', data => {
            if (data.file) recordSummary(data);
            else passed = data.success && data.counts.tests > 0;
        });
        await pipeline(stream, spec(), process.stdout, {end: false});
        if (!passed) failed = true;
    }
    if (failed) return 1;
    if (pending.size) throw Error('未收到测试结果 ' + [...pending.values()].join(', '));
    if (keys.size) {
        const current = verify();
        for (const [name, key] of keys) {
            if (current(name) !== key) throw Error('测试期间依赖发生变化，请重新运行 ' + name);
        }
    }
    try {
        mkdirSync(dir, {recursive: true});
        writeFileSync(cache, JSON.stringify(timings));
        if (keys.size) writeFileSync(resultPath, JSON.stringify(Object.fromEntries(hits)));
    } catch (error) {
        console.warn('无法保存测试缓存', error.message);
    }
    return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.exitCode = await execute(process.argv[2]);
}
