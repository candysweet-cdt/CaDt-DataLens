// ai-settings-v2-sync.test.ts：独立设置窗 v2 同步必须走与主 store 同一套候选校验
// （全量校验 / 2MiB / 官方最低 revision + 导出字节摘要 / 当前快照比对 / 提交后一致性），
// 浅校验通过但全量校验不过或官方字节被篡改的候选不得 commit 进 model-catalog.v2.json 缓存。
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

import {
    CATALOG_V2_BUILTIN_EXPORT_SHA256,
    CATALOG_V2_BUILTIN_REVISION,
    catalogSourceKey,
    syncCatalogV2WithValidation,
} from '../../../src/core/ai-settings/model-catalog-sync.ts';
import {CATALOG_V2_URL_DEFAULT} from '../../../src/core/ai-settings/model-catalog-summary.ts';

function v2Text(revision = 2) {
    return JSON.stringify({
        schemaVersion: 2,
        revision,
        source: 'settings sync test',
        profiles: {
            chat: {openai: {effort: ['low', 'high'], off: 'thinking.disabled'}},
        },
        models: [
            {id: 'm1', profile: 'chat', limits: {context: 8192, output: 1024}, input: {text: true}},
        ],
    }, null, 2) + '\n';
}

function officialPlan() {
    return {url: CATALOG_V2_URL_DEFAULT, official: true, sourceKey: catalogSourceKey(CATALOG_V2_URL_DEFAULT)};
}

function makeBackend(overrides: any = {}) {
    const calls = {cached: [], fetch: [], commit: []};
    const text = overrides.text ?? v2Text(2);
    const backend = {
        async AIModelCatalogCachedV2(url) {
            calls.cached.push(url);
            return overrides.cached ?? {text: '', fetchedAt: 0, revision: 0};
        },
        async AIModelCatalogFetchV2(url) {
            calls.fetch.push(url);
            if (overrides.fetchError) throw overrides.fetchError;
            return overrides.fetched ?? {ticket: 'ticket-1', text, sourceKey: officialPlan().sourceKey, revision: 2};
        },
        async AIModelCatalogCommitV2(ticket) {
            calls.commit.push(ticket);
            return overrides.committed ?? {text, fetchedAt: 1_700_000_100, revision: 2};
        },
        ...(overrides.backendFields || {}),
    };
    return {backend, calls, text};
}

test('合法候选：全量校验通过后才 commit，返回 revision / 模型数 / 原文', async () => {
    const {backend, calls} = makeBackend();
    const outcome = await syncCatalogV2WithValidation(backend, officialPlan());
    assert.deepEqual(calls.fetch, [CATALOG_V2_URL_DEFAULT]);
    assert.deepEqual(calls.commit, ['ticket-1']);
    assert.equal(outcome.revision, 2);
    assert.equal(outcome.count, 1);
    assert.equal(outcome.fetchedAt, 1_700_000_100);
    assert.equal(outcome.text, v2Text(2));
});

test('官方低 revision：拒绝且不 commit（内置 revision 为最低可用版本）', async () => {
    const text = v2Text(2);
    const {backend, calls} = makeBackend({
        text,
        fetched: {ticket: 'ticket-1', text, sourceKey: officialPlan().sourceKey, revision: 2},
        committed: {text, fetchedAt: 1, revision: 2},
    });
    await assert.rejects(
        () => syncCatalogV2WithValidation(backend, officialPlan(), {builtinRevision: 5, builtinDigest: CATALOG_V2_BUILTIN_EXPORT_SHA256}),
        /低于内置版本/,
    );
    assert.deepEqual(calls.commit, [], '低 revision 候选不得提交');
    assert.equal(CATALOG_V2_BUILTIN_REVISION, 1, '内置 revision 常量与真源一致（校验默认值）');
});

test('官方同 revision 篡改字节：拒绝且不 commit（必须与官方导出字节一致）', async () => {
    const text = v2Text(CATALOG_V2_BUILTIN_REVISION);
    const {backend, calls} = makeBackend({
        text,
        fetched: {ticket: 'ticket-1', text, sourceKey: officialPlan().sourceKey, revision: CATALOG_V2_BUILTIN_REVISION},
        committed: {text, fetchedAt: 1, revision: CATALOG_V2_BUILTIN_REVISION},
    });
    await assert.rejects(() => syncCatalogV2WithValidation(backend, officialPlan()), /官方导出字节/);
    assert.deepEqual(calls.commit, []);
});

test('非法枚举 / 悬空 profile / 重复 JSON 键：全量校验拒绝且不 commit', async () => {
    const badEnum = JSON.stringify({
        schemaVersion: 2, revision: 2, source: 'bad',
        profiles: {p: {openai: {off: 'bogus-off'}}},
        models: [{id: 'm1', profile: 'p'}],
    });
    const dangling = JSON.stringify({
        schemaVersion: 2, revision: 2, source: 'bad',
        profiles: {p: {openai: {effort: ['low']}}},
        models: [{id: 'm1', profile: 'missing-profile'}],
    });
    const duplicateKey = '{"schemaVersion":2,"revision":2,"source":"bad","profiles":{},"models":[{"id":"m1","id":"m2"}]}';
    for (const text of [badEnum, dangling, duplicateKey]) {
        const {backend, calls} = makeBackend({
            text,
            fetched: {ticket: 'ticket-1', text, sourceKey: officialPlan().sourceKey, revision: 2},
            committed: {text, fetchedAt: 1, revision: 2},
        });
        await assert.rejects(() => syncCatalogV2WithValidation(backend, officialPlan()), /目录校验失败|重复/);
        assert.deepEqual(calls.commit, [], '校验失败不得提交');
    }
});

test('同源当前快照比对：revision 回退 / 同 revision 异文 / 票据来源不符都拒绝且不 commit', async () => {
    // revision 回退（当前缓存 3，候选 2）
    const text2 = v2Text(2);
    const back = makeBackend({
        text: text2,
        cached: {text: v2Text(3), fetchedAt: 1, revision: 3},
        fetched: {ticket: 'ticket-1', text: text2, sourceKey: officialPlan().sourceKey, revision: 2},
        committed: {text: text2, fetchedAt: 1, revision: 2},
    });
    await assert.rejects(() => syncCatalogV2WithValidation(back.backend, officialPlan()), /revision 回退/);
    assert.deepEqual(back.calls.commit, []);

    // 同 revision 但原文不同（当前缓存 2 的另一份原文）
    const other = v2Text(2).replace('settings sync test', 'other source');
    const same = makeBackend({
        text: text2,
        cached: {text: other, fetchedAt: 1, revision: 2},
        fetched: {ticket: 'ticket-1', text: text2, sourceKey: officialPlan().sourceKey, revision: 2},
        committed: {text: text2, fetchedAt: 1, revision: 2},
    });
    await assert.rejects(() => syncCatalogV2WithValidation(same.backend, officialPlan()), /相同 revision/);
    assert.deepEqual(same.calls.commit, []);

    // 票据来源与当前同步源不一致
    const mismatch = makeBackend({
        text: text2,
        fetched: {ticket: 'ticket-1', text: text2, sourceKey: catalogSourceKey('https://other.example/catalog.v2.json'), revision: 2},
        committed: {text: text2, fetchedAt: 1, revision: 2},
    });
    await assert.rejects(() => syncCatalogV2WithValidation(mismatch.backend, officialPlan()), /票据来源/);
    assert.deepEqual(mismatch.calls.commit, []);
});

test('提交结果与候选不一致（同 revision 异文 / revision 不符）：抛错', async () => {
    const text = v2Text(2);
    const tampered = makeBackend({
        text,
        committed: {text: text.replace('settings sync test', 'tampered'), fetchedAt: 1, revision: 2},
    });
    await assert.rejects(() => syncCatalogV2WithValidation(tampered.backend, officialPlan()), /提交结果内容与候选不一致/);
    const wrongRev = makeBackend({text, committed: {text, fetchedAt: 1, revision: 3}});
    await assert.rejects(() => syncCatalogV2WithValidation(wrongRev.backend, officialPlan()), /提交结果 revision 与候选不一致/);
});

test('自定义源（非官方）按来源单独计版本，不套内置 revision 下限；仍须全量校验', async () => {
    const custom = {url: 'https://example.com/catalog.v2.json', official: false, sourceKey: catalogSourceKey('https://example.com/catalog.v2.json')};
    const text = v2Text(1);
    const {backend, calls} = makeBackend({
        text,
        fetched: {ticket: 'ticket-c', text, sourceKey: custom.sourceKey, revision: 1},
        committed: {text, fetchedAt: 1_700_000_200, revision: 1},
    });
    const outcome = await syncCatalogV2WithValidation(backend, custom);
    assert.equal(outcome.revision, 1);
    assert.equal(outcome.count, 1);
    assert.deepEqual(calls.commit, ['ticket-c']);
});

test('接线护栏：独立设置页 syncCatalogV2 只走 syncCatalogV2WithValidation，不自行浅校验后 commit', () => {
    const pageSrc = readFileSync(fileURLToPath(new URL('../../../src/settings/runtime/ai-settings-pages.ts', import.meta.url)), 'utf8');
    assert.match(pageSrc, /syncCatalogV2WithValidation\(deps\.backend, plan\)/);
    assert.doesNotMatch(pageSrc, /deps\.backend\.AIModelCatalogCommitV2\(/);
});
