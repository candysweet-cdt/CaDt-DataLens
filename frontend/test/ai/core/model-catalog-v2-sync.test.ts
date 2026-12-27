// model-catalog-v2-sync.test.ts：模型目录 v2 同步（票据流 / 单槽缓存 / 版本与字节口径 / 切源与迟到过滤）。
import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

import {
    BUILTIN_CATALOG_V2,
    CATALOG_V2_BUILTIN_EXPORT_SHA256,
    CATALOG_V2_BUILTIN_REVISION,
    CATALOG_V2_URL_DEFAULT,
    CATALOG_V2_URL_GITHUB,
    CATALOG_URL_DEFAULT,
    MODEL_CATALOG_V2_READ_ENABLED,
    catalogSourceKey,
    createModelCatalogStore,
    isModelCatalogV2ReadEnabled,
    planCatalogSync,
    sha256Hex,
    validateCatalogV2Candidate,
} from '../../../src/ai/core/model-catalog.ts';
import {
    catalogV2SummaryFromText,
    formatCatalogV2Status,
    resolveCatalogSourcePlan,
} from '../../../src/core/ai-settings/model-catalog-summary.ts';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const SOURCE_V2 = fileURLToPath(new URL('../../../src/ai/core/model-catalog.v2.json', import.meta.url));

function v2Text(revision = 2, extra = '') {
    return JSON.stringify({
        schemaVersion: 2,
        revision,
        source: 'sync test',
        profiles: {
            chat: {openai: {effort: ['low', 'high'], off: 'thinking.disabled'}},
            msgs: {anthropic: {thinking: true}},
        },
        models: [
            {id: 'm1', profile: 'chat', limits: {context: 8192, output: 1024}, input: {text: true}},
            ...(extra ? [JSON.parse(extra)] : []),
        ],
    }, null, 2) + '\n';
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return {promise, resolve, reject};
}

const baseCandidate = (overrides = {}) => ({
    text: v2Text(2),
    official: true,
    sourceKey: 'k1',
    builtinRevision: 1,
    builtinDigest: CATALOG_V2_BUILTIN_EXPORT_SHA256,
    ...overrides,
});

test('sha256 摘要与内置导出口径：算法正确，构建期摘要与官方导出字节一致', () => {
    assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    for (const sample of ['中文与 emoji 🍊', 'a'.repeat(1000), '{"k":1}\n', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(64)]) {
        const expected = createHash('sha256').update(sample, 'utf8').digest('hex');
        assert.equal(sha256Hex(sample), expected, 'sample len=' + sample.length);
    }
    const sourceText = readFileSync(SOURCE_V2, 'utf8');
    assert.equal(sha256Hex(sourceText), CATALOG_V2_BUILTIN_EXPORT_SHA256);
    assert.equal(CATALOG_V2_BUILTIN_REVISION, BUILTIN_CATALOG_V2.revision, '构建期内置 revision 常量必须与 v2 真源一致');
    const run = spawnSync(process.execPath, ['scripts/export-model-catalog.mjs', '--v2'], {cwd: ROOT, encoding: 'utf8'});
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, sourceText, '导出脚本输出应与源文件逐字节一致');
    assert.equal(sha256Hex(run.stdout), CATALOG_V2_BUILTIN_EXPORT_SHA256, '改 v2 数据后必须同步重算摘要常量');
});

test('来源计划：默认源随 v2 开关走 catalog.v2.json，旧自定义 URL 默认 v1', () => {
    assert.equal(MODEL_CATALOG_V2_READ_ENABLED, true, 'v2 读取开关已启用（批次 F）');
    assert.equal(isModelCatalogV2ReadEnabled(), true);

    assert.deepEqual(resolveCatalogSourcePlan({v2Enabled: false}),
        {format: 'v1', url: CATALOG_URL_DEFAULT, official: true, custom: false});
    assert.deepEqual(resolveCatalogSourcePlan({v2Enabled: true}),
        {format: 'v2', url: CATALOG_V2_URL_DEFAULT, official: true, custom: false});
    assert.deepEqual(resolveCatalogSourcePlan({source: 'github', v2Enabled: false}),
        {format: 'v1', url: 'https://raw.githubusercontent.com/cadt-datalens-data/model-catalog/main/catalog.json', official: true, custom: false});
    assert.deepEqual(resolveCatalogSourcePlan({source: 'github', v2Enabled: true}),
        {format: 'v2', url: CATALOG_V2_URL_GITHUB, official: true, custom: false});

    // 旧自定义 URL 维持 v1（即便 v2 开关已开）
    assert.deepEqual(resolveCatalogSourcePlan({url: ' https://example.com/catalog.json ', v2Enabled: true}),
        {format: 'v1', url: 'https://example.com/catalog.json', official: false, custom: true});
    // 显式选择 v2 的自定义源
    assert.deepEqual(resolveCatalogSourcePlan({url: 'https://example.com/catalog.v2.json', format: 'v2', v2Enabled: true}),
        {format: 'v2', url: 'https://example.com/catalog.v2.json', official: false, custom: true});
    // 非法地址（非 http/https）不当作自定义源
    assert.deepEqual(resolveCatalogSourcePlan({url: 'file:///C:/secret.json', format: 'v2', v2Enabled: true}),
        {format: 'v2', url: CATALOG_V2_URL_DEFAULT, official: true, custom: false});

    const plan = planCatalogSync({aiCatalogURL: 'https://example.com/a.json'}, 'gitee', false);
    assert.equal(plan.sourceKey, catalogSourceKey('https://example.com/a.json'));
    assert.equal(plan.sourceKey, sha256Hex('https://example.com/a.json'));
    assert.notEqual(catalogSourceKey('https://example.com/a.json?x=1'), plan.sourceKey, '查询串区分来源键');
    assert.equal(catalogSourceKey('  https://example.com/a.json  '), plan.sourceKey, '首尾空白不影响来源键');
});

test('v2 摘要与状态文案：接受合法结构、拒绝垃圾', () => {
    const ok = catalogV2SummaryFromText(v2Text(7));
    assert.deepEqual(ok, {ok: true, revision: 7, count: 1});
    for (const bad of ['', '<html>403</html>', '[]', '{"schemaVersion":1,"revision":1,"profiles":{},"models":[{"id":"a"}]}',
        '{"schemaVersion":2,"revision":0,"profiles":{},"models":[{"id":"a"}]}',
        '{"schemaVersion":2,"revision":1.5,"profiles":{},"models":[{"id":"a"}]}',
        '{"schemaVersion":2,"revision":1,"profiles":[],"models":[{"id":"a"}]}',
        '{"schemaVersion":2,"revision":1,"profiles":{},"models":[]}',
        '{"schemaVersion":2,"revision":1,"profiles":{},"models":[{"id":"  "}]}']) {
        assert.deepEqual(catalogV2SummaryFromText(bad), {ok: false}, bad.slice(0, 60));
    }
    const line = formatCatalogV2Status({revision: 7, count: 3}, 0, '来自本地缓存');
    assert.ok(line.includes('revision 7') && line.includes('3 个模型') && line.includes('来自本地缓存'));
});

test('候选校验：官方以内置 revision 为下限，同 revision 必须与官方导出字节一致', () => {
    const accepted = validateCatalogV2Candidate(baseCandidate());
    assert.equal(accepted.ok, true);
    assert.equal(accepted.revision, 2);

    // 与内置同 revision（1）：导出字节一致接受，篡改后拒绝
    const officialBytes = readFileSync(SOURCE_V2, 'utf8');
    assert.equal(validateCatalogV2Candidate(baseCandidate({text: officialBytes})).ok, true);
    const tampered = officialBytes.replace('"source": "CaDt-DataLens BUILTIN_CATALOG 2026.12.18"', '"source": "tampered"');
    assert.notEqual(tampered, officialBytes);
    const rejected = validateCatalogV2Candidate(baseCandidate({text: tampered}));
    assert.equal(rejected.ok, false);
    assert.ok(rejected.error.includes('导出字节'));

    // 低于内置 revision 拒绝
    const lower = validateCatalogV2Candidate(baseCandidate({builtinRevision: 5, text: v2Text(3)}));
    assert.equal(lower.ok, false);
    assert.ok(lower.error.includes('低于内置'));

    // 自定义源不套内置序号 / 摘要规则
    assert.equal(validateCatalogV2Candidate(baseCandidate({official: false, builtinRevision: 5, text: v2Text(1)})).ok, true);

    // 同源当前快照：旧 revision 拒绝、同 revision 不同原文拒绝、同 revision 同原文接受
    const currentRemote = {revision: 4, text: v2Text(4)};
    const back = validateCatalogV2Candidate(baseCandidate({text: v2Text(3), currentRemote}));
    assert.equal(back.ok, false);
    assert.ok(back.error.includes('回退'));
    const changed = validateCatalogV2Candidate(baseCandidate({text: v2Text(4, '{"id":"m2"}'), currentRemote}));
    assert.equal(changed.ok, false);
    assert.ok(changed.error.includes('不一致'));
    assert.equal(validateCatalogV2Candidate(baseCandidate({text: v2Text(4), currentRemote})).ok, true);

    // 票据返回的 revision / 来源键必须自洽
    const revMismatch = validateCatalogV2Candidate(baseCandidate({returnedRevision: 9}));
    assert.equal(revMismatch.ok, false);
    assert.ok(revMismatch.error.includes('revision'));
    const keyMismatch = validateCatalogV2Candidate(baseCandidate({returnedSourceKey: 'other'}));
    assert.equal(keyMismatch.ok, false);
    assert.ok(keyMismatch.error.includes('来源'));

    // 非法结构 / 未知字段由完整校验器拒绝
    const unknownField = validateCatalogV2Candidate(baseCandidate({text: v2Text(2, '{"id":"m2","bogus":true}')}));
    assert.equal(unknownField.ok, false);
    assert.ok(unknownField.error.includes('bogus'));
});

test('store：v2 读取缓存生效、损坏退回内置、状态可读', async () => {
    const cachedText = v2Text(2);
    const backend = {
        async AIModelCatalogCachedV2(url) {
            assert.equal(url, CATALOG_V2_URL_DEFAULT);
            return {text: cachedText, fetchedAt: 1_700_000_000, revision: 2};
        },
    };
    const store = createModelCatalogStore({backend, getSettings: () => ({}), now: () => 1_700_000_000_000, v2Read: true});
    assert.equal(store.v2Enabled(), true);
    await store.load();
    assert.equal(store.v2().revision, 2);
    const resolved = store.resolve({modelId: 'm1', protocol: 'openai'});
    assert.deepEqual(resolved.control, {effort: ['low', 'high'], off: 'thinking.disabled'});
    assert.equal(resolved.revision, 2);
    const status = store.status();
    assert.equal(status.format, 'v2');
    assert.equal(status.revision, 2);
    assert.equal(status.count, 1);
    assert.equal(status.origin, 'cache');
    assert.equal(status.remote, false);
    assert.equal(status.fetchedAt, 1_700_000_000 * 1000);

    // 损坏缓存（结构不合法 / 摘要不符）退回内置快照
    for (const badText of ['{"schemaVersion":2,"revision":2,"profiles":{},"models":[]}', v2Text(0)]) {
        const broken = createModelCatalogStore({
            backend: {async AIModelCatalogCachedV2() { return {text: badText, fetchedAt: 1_700_000_000, revision: 2}; }},
            getSettings: () => ({}), v2Read: true,
        });
        await broken.load();
        assert.equal(broken.v2().revision, BUILTIN_CATALOG_V2.revision);
        assert.equal(broken.status().origin, 'builtin');
    }
});

test('store：v2 票据同步 = fetch → 校验 → commit，成功后一次替换快照', async () => {
    const calls = [];
    const candidateText = v2Text(3);
    const backend = {
        async AIModelCatalogFetchV2(url) {
            calls.push(['fetch', url]);
            return {ticket: 't1', text: candidateText, sourceKey: catalogSourceKey(url), revision: 3};
        },
        async AIModelCatalogCommitV2(ticket) {
            calls.push(['commit', ticket]);
            return {text: candidateText, fetchedAt: 1_700_000_100, revision: 3};
        },
    };
    const store = createModelCatalogStore({backend, getSettings: () => ({}), now: () => 1_700_000_000_000, v2Read: true});
    const result = await store.sync();
    assert.equal(result.ok, true);
    assert.equal(result.revision, 3);
    assert.equal(result.count, 1);
    assert.deepEqual(calls, [['fetch', CATALOG_V2_URL_DEFAULT], ['commit', 't1']]);
    assert.equal(store.v2().revision, 3);
    assert.equal(store.status().origin, 'remote');
    assert.equal(store.status().remote, true);
    assert.equal(store.status().fetchedAt, 1_700_000_100 * 1000);

    // 非法候选在 commit 前被拒（未知字段）
    const badCalls = [];
    const badStore = createModelCatalogStore({
        backend: {
            async AIModelCatalogFetchV2(url) {
                badCalls.push('fetch');
                return {ticket: 't2', text: v2Text(3, '{"id":"m2","bogus":true}'), sourceKey: catalogSourceKey(url), revision: 3};
            },
            async AIModelCatalogCommitV2() { badCalls.push('commit'); return {text: '', fetchedAt: 1, revision: 4}; },
        },
        getSettings: () => ({}), v2Read: true,
    });
    await assert.rejects(() => badStore.sync(), /校验失败/);
    assert.deepEqual(badCalls, ['fetch'], '非法候选不得提交');
    assert.equal(badStore.v2().revision, BUILTIN_CATALOG_V2.revision);
});

test('store：官方同 revision 篡改原文被拒（commit 不调用）；同版同内容可提交', async () => {
    const officialBytes = readFileSync(SOURCE_V2, 'utf8');
    const tampered = officialBytes.replace('"source": "CaDt-DataLens BUILTIN_CATALOG 2026.12.18"', '"source": "tampered"');
    let commits = 0;
    const store = createModelCatalogStore({
        backend: {
            async AIModelCatalogFetchV2(url) {
                return {ticket: 'bad', text: tampered, sourceKey: catalogSourceKey(url), revision: 1};
            },
            async AIModelCatalogCommitV2() { commits += 1; return {text: tampered, fetchedAt: 1, revision: 1}; },
        },
        getSettings: () => ({}), v2Read: true,
    });
    await assert.rejects(() => store.sync(), /导出字节/);
    assert.equal(commits, 0);
    assert.equal(store.v2().revision, 1);
    assert.equal(store.status().origin, 'builtin');

    // 同 revision 的官方导出字节可提交
    const ok = createModelCatalogStore({
        backend: {
            async AIModelCatalogFetchV2(url) {
                return {ticket: 'ok', text: officialBytes, sourceKey: catalogSourceKey(url), revision: 1};
            },
            async AIModelCatalogCommitV2() { commits += 1; return {text: officialBytes, fetchedAt: 1_700_000_200, revision: 1}; },
        },
        getSettings: () => ({}), now: () => 1_700_000_000_000, v2Read: true,
    });
    const result = await ok.sync();
    assert.equal(result.ok, true);
    assert.equal(commits, 1);
    assert.equal(ok.status().origin, 'remote');
});

test('store：自定义源独立计版本，旧自定义 URL 默认仍走 v1', async () => {
    const customUrl = 'https://example.com/catalog.v2.json';
    const texts = {current: v2Text(1)};
    let commits = 0;
    const backend = {
        async AIModelCatalogFetchV2(url) {
            assert.equal(url, customUrl);
            return {ticket: 't' + commits, text: texts.current, sourceKey: catalogSourceKey(url), revision: JSON.parse(texts.current).revision};
        },
        async AIModelCatalogCommitV2(ticket) {
            commits += 1;
            return {text: texts.current, fetchedAt: 1_700_000_000, revision: JSON.parse(texts.current).revision};
        },
    };
    const settings = {aiCatalogURL: customUrl, aiCatalogFormat: 'v2'};
    const store = createModelCatalogStore({backend, getSettings: () => settings, now: () => 1_700_000_000_000, v2Read: true});
    let result = await store.sync();
    assert.equal(result.ok, true);
    assert.equal(store.v2().revision, 1, '自定义源 revision 1 不被内置修订压住');

    // 同 revision 不同原文拒绝；同原文接受
    texts.current = v2Text(1, '{"id":"extra"}');
    await assert.rejects(() => store.sync(), /不一致/);
    texts.current = v2Text(1);
    assert.equal((await store.sync()).ok, true);
    // 更高 revision 接受
    texts.current = v2Text(2);
    result = await store.sync();
    assert.equal(result.revision, 2);

    // 旧自定义 URL 不加格式 → 维持 v1 同步路径
    const v1Calls = [];
    const v1Store = createModelCatalogStore({
        backend: {
            async AIModelCatalogCached() { return {text: '', fetchedAt: 0}; },
            async AIModelCatalogSync(url) { v1Calls.push(url); return {text: JSON.stringify({version: 'v', models: [{id: 'a'}]}), fetchedAt: 1_700_000_000}; },
            async AIModelCatalogFetchV2() { throw new Error('不应进入 v2'); },
        },
        getSettings: () => ({aiCatalogURL: customUrl}),
        v2Read: true,
    });
    await v1Store.sync();
    assert.deepEqual(v1Calls, [customUrl]);
    assert.equal(v1Store.status().format, 'v1');
});

test('store：票据缺失 / 来源不符 / 提交失败保留旧快照，静默失败不抛错', async () => {
    const goodText = v2Text(3);
    let mode = 'ok';
    const backend = {
        async AIModelCatalogFetchV2(url) {
            if (mode === 'no-ticket') return {text: goodText, sourceKey: catalogSourceKey(url), revision: 3};
            if (mode === 'wrong-source') return {ticket: 't', text: goodText, sourceKey: 'other-key', revision: 3};
            if (mode === 'expired') return {ticket: 'expired', text: goodText, sourceKey: catalogSourceKey(url), revision: 3};
            if (mode === 'net') throw new Error('网络断了');
            return {ticket: 't', text: goodText, sourceKey: catalogSourceKey(url), revision: 3};
        },
        async AIModelCatalogCommitV2(ticket) {
            if (ticket === 'expired') throw new Error('票据无效、已过期或已使用');
            return {text: goodText, fetchedAt: 1_700_000_000, revision: 3};
        },
    };
    const store = createModelCatalogStore({backend, getSettings: () => ({}), now: () => 1_700_000_000_000, v2Read: true});
    await store.sync();
    assert.equal(store.v2().revision, 3);
    const snapshot = store.status().fetchedAt;

    mode = 'no-ticket';
    await assert.rejects(() => store.sync(), /返回内容为空/);
    mode = 'wrong-source';
    await assert.rejects(() => store.sync(), /来源/);
    mode = 'expired';
    await assert.rejects(() => store.sync(), /票据/);
    assert.equal(store.v2().revision, 3, '失败保留旧快照');
    assert.equal(store.status().fetchedAt, snapshot, '失败保留旧时间戳');

    // 静默失败：不抛错，保留旧快照
    mode = 'net';
    const silent = await store.sync({silent: true});
    assert.equal(silent.ok, false);
    assert.ok(silent.error.includes('网络断了'));
    assert.equal(store.v2().revision, 3);
});

test('store：切源立即失效旧任务（fetch 后与 commit 前后各复核）', async () => {
    // 场景 1：fetch 返回前切源 → 不校验、不提交、不采纳
    const fetchGate = deferred();
    const fetchStarted = deferred();
    let commits = 0;
    const settings = {aiCatalogURL: 'https://example.com/a.json', aiCatalogFormat: 'v2'};
    const backend = {
        async AIModelCatalogFetchV2(url) {
            if (url.endsWith('/a.json')) {
                fetchStarted.resolve();
                const fetched = await fetchGate.promise;
                return fetched;
            }
            return {ticket: 'b', text: v2Text(2), sourceKey: catalogSourceKey(url), revision: 2};
        },
        async AIModelCatalogCommitV2() { commits += 1; return {text: v2Text(2), fetchedAt: 1_700_000_000, revision: 2}; },
    };
    const store = createModelCatalogStore({backend, getSettings: () => settings, now: () => 1_700_000_000_000, v2Read: true});
    const pending = store.sync();
    await fetchStarted.promise;
    settings.aiCatalogURL = 'https://example.com/b.json';
    fetchGate.resolve({ticket: 'a', text: v2Text(1), sourceKey: catalogSourceKey('https://example.com/a.json'), revision: 1});
    const stale = await pending;
    assert.equal(stale.ok, false);
    assert.equal(stale.stale, true);
    assert.equal(commits, 0, '切源后旧任务不得提交');
    assert.equal(store.v2().revision, BUILTIN_CATALOG_V2.revision);

    // 场景 2：commit 进行中切源 → 已提交但本次不替换内存快照
    const commitGate = deferred();
    const commitStarted = deferred();
    let commitCalls = 0;
    const settings2 = {aiCatalogURL: 'https://example.com/c.json', aiCatalogFormat: 'v2'};
    const backend2 = {
        async AIModelCatalogFetchV2(url) {
            return {ticket: 'c', text: v2Text(5), sourceKey: catalogSourceKey(url), revision: 5};
        },
        async AIModelCatalogCommitV2() {
            commitCalls += 1;
            commitStarted.resolve();
            return await commitGate.promise;
        },
    };
    const store2 = createModelCatalogStore({backend: backend2, getSettings: () => settings2, now: () => 1_700_000_000_000, v2Read: true});
    const pending2 = store2.sync();
    await commitStarted.promise;
    assert.equal(commitCalls, 1, '应已进入 commit');
    settings2.aiCatalogURL = 'https://example.com/d.json';
    commitGate.resolve({text: v2Text(5), fetchedAt: 1_700_000_000, revision: 5});
    const afterCommit = await pending2;
    assert.equal(afterCommit.ok, false);
    assert.equal(afterCommit.stale, true);
    assert.equal(store2.v2().revision, BUILTIN_CATALOG_V2.revision, '切源后迟到结果不得替换内存快照');
});

test('store：多窗口重新加载复核当前源；resetMemory 清内存态后重读缓存', async () => {
    const cache = {url: '', text: '', fetchedAt: 0, revision: 0};
    let nextRevision = 2;
    const backend = {
        async AIModelCatalogCachedV2(url) {
            if (cache.url !== url) return {text: '', fetchedAt: 0, revision: 0};
            return {text: cache.text, fetchedAt: cache.fetchedAt, revision: cache.revision};
        },
        async AIModelCatalogFetchV2(url) {
            const revision = nextRevision;
            return {ticket: 't' + revision, text: v2Text(revision), sourceKey: catalogSourceKey(url), revision};
        },
        async AIModelCatalogCommitV2() {
            const revision = nextRevision;
            nextRevision += 1;
            cache.url = CATALOG_V2_URL_DEFAULT;
            cache.text = v2Text(revision);
            cache.revision = revision;
            cache.fetchedAt = 1_700_000_000 + revision;
            return {text: cache.text, fetchedAt: cache.fetchedAt, revision};
        },
    };
    const settings: any = {};
    const windowA = createModelCatalogStore({backend, getSettings: () => settings, now: () => 1_700_000_000_000, v2Read: true});
    const windowB = createModelCatalogStore({backend, getSettings: () => settings, now: () => 1_700_000_000_000, v2Read: true});

    await windowA.sync(); // revision 2 落盘
    await windowB.load();
    assert.equal(windowB.v2().revision, 2, '另一个窗口加载读当前源缓存');
    await windowA.sync(); // revision 3 落盘
    await windowB.load(); // 重新加载复核当前源
    assert.equal(windowB.v2().revision, 3, '多窗口重新加载复核到更新的缓存');

    windowA.resetMemory();
    assert.equal(windowA.v2().revision, BUILTIN_CATALOG_V2.revision, 'resetMemory 退回内置');
    await windowA.load();
    assert.equal(windowA.v2().revision, 3, '重读缓存恢复远端快照');

    // 切源后旧来源缓存未命中（Go 只返回匹配来源的槽；这里模拟返回空）
    settings.aiCatalogURL = 'https://example.com/custom.json';
    settings.aiCatalogFormat = 'v2';
    windowA.resetMemory();
    await windowA.load();
    assert.equal(windowA.v2().revision, BUILTIN_CATALOG_V2.revision, '切源未命中退回内置');
});

test('store：自动同步 → 过期才静默拉一次（v2）；v1 关闭态行为不变', async () => {
    let fetches = 0;
    let v1Syncs = 0;
    const backend = {
        async AIModelCatalogFetchV2(url) {
            fetches += 1;
            return {ticket: 'auto' + fetches, text: v2Text(2), sourceKey: catalogSourceKey(url), revision: 2};
        },
        async AIModelCatalogCommitV2() { return {text: v2Text(2), fetchedAt: 1_700_000_000, revision: 2}; },
        async AIModelCatalogCachedV2() { return {text: '', fetchedAt: 0, revision: 0}; },
        async AIModelCatalogCached() { return {text: '', fetchedAt: 0}; },
        async AIModelCatalogSync() {
            v1Syncs += 1;
            return {text: JSON.stringify({version: 'v1', models: [{id: 'a'}]}), fetchedAt: 1_700_000_000};
        },
    };
    const settings = {aiCatalogAutoSync: true};
    const store = createModelCatalogStore({backend, getSettings: () => settings, now: () => 1_700_000_000_000, v2Read: true});
    const first = await store.autoSync();
    assert.equal(first.ok, true);
    assert.equal(fetches, 1);
    const second = await store.autoSync();
    assert.equal(second.skipped, true);
    assert.equal(fetches, 1, '每次启动最多自动同步一次');
    assert.equal(v1Syncs, 0);

    // v1 关闭态（显式覆盖，回退演练）：默认源仍走 catalog.json，不触碰 v2 绑定
    const offStore = createModelCatalogStore({backend, getSettings: () => ({aiCatalogAutoSync: false}), now: () => 1_700_000_000_000, v2Read: false});
    await offStore.load();
    assert.equal(offStore.status().format, 'v1');
    assert.equal(offStore.status().url, CATALOG_URL_DEFAULT);
    await offStore.sync();
    assert.equal(v1Syncs, 1);
    assert.equal(fetches, 1, 'v2 开关关闭时不得调用 v2 绑定');
});
