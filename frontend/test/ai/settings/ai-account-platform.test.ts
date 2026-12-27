// ai-account-platform.test.ts：账号「模型平台」（catalogPlatform）在独立设置窗窄端口上的读 / 写 / 来源。
//
// 独立设置窗的账号编辑器只经 AIPageConfigStore 读写配置：视图（accountEditView）要暴露
// catalogPlatform、保存（applyAccountSave）要把白名单字段落进 profile、宿主（ai-settings-pages）
// 要把当前 v2 表的平台键喂给编辑器。这里同时守这三段。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {accountEditView, applyAccountSave, CATALOG_PLATFORM_MAX} from '../../../src/core/ai-settings/page-fields.ts';
import {createAIPageConfigStore} from '../../../src/core/ai-settings/page-config-store.ts';
import {platformKeysFromCatalogText} from '../../../src/settings/runtime/ai-settings-pages.ts';

function seedConfig() {
    return {
        profiles: [
            {id: 'old', name: '旧账号', provider: 'openai', baseURL: 'https://x.test/v1', apiKey: 'sk-synthetic-secret',
                models: [{id: 'm1', model: 'model-a'}], lastModelId: 'm1'},
            {id: 'plat', name: '平台账号', provider: 'openai', baseURL: '', catalogPlatform: ' beta ',
                models: [{id: 'm2', model: 'model-b'}], lastModelId: 'm2'},
        ],
        unknownRoot: 'keep-me',
    };
}

test('视图：旧账号无 catalogPlatform 读出空串（默认通用），有值 trim 后返回', () => {
    const raw = seedConfig();
    assert.equal(accountEditView(raw, 'old')!.catalogPlatform, '', '旧账号无平台字段 → 空串（通用）');
    assert.equal(accountEditView(raw, 'plat')!.catalogPlatform, 'beta', '平台键读出并去首尾空白');
});

test('保存：新账号 / 更新账号都写 catalogPlatform；缺省保留原值；空串清空回通用', () => {
    // 更新：写新平台
    const raw: any = seedConfig();
    const updated = applyAccountSave(raw, {id: 'old', name: '旧账号', provider: 'openai', baseURL: 'https://x.test/v1', catalogPlatform: 'alpha'});
    assert.deepEqual(updated, {ok: true});
    assert.equal(raw.profiles[0].catalogPlatform, 'alpha');
    assert.equal(raw.profiles[0].apiKey, 'sk-synthetic-secret', '既有密钥不受影响');
    assert.equal(raw.unknownRoot, 'keep-me', '根未知字段保留');

    // 更新：缺省 catalogPlatform 保留原值（旧表单不传新字段也不清掉平台）
    applyAccountSave(raw, {id: 'old', name: '旧账号', provider: 'openai', baseURL: 'https://x.test/v1'});
    assert.equal(raw.profiles[0].catalogPlatform, 'alpha', '缺省字段保留原值');

    // 更新：显式空串 = 改回通用
    applyAccountSave(raw, {id: 'old', name: '旧账号', provider: 'openai', baseURL: 'https://x.test/v1', catalogPlatform: ''});
    assert.equal(raw.profiles[0].catalogPlatform, '');

    // 新建：带平台写入，缺省为空串
    const created = applyAccountSave(raw, {
        name: '新账号', provider: 'openai', baseURL: '', catalogPlatform: ' gamma ',
        models: [{model: 'model-c'}],
    });
    assert.deepEqual(created, {ok: true});
    const newProfile = raw.profiles.find((p: any) => p.name === '新账号');
    assert.equal(newProfile.catalogPlatform, 'gamma', '新账号平台键落盘并 trim');

    const createdNoPlatform = applyAccountSave(raw, {name: '新账号二', provider: 'openai', baseURL: '', models: [{model: 'model-d'}]});
    assert.deepEqual(createdNoPlatform, {ok: true});
    const blankProfile = raw.profiles.find((p: any) => p.name === '新账号二');
    assert.equal(blankProfile.catalogPlatform, '', '新账号未填平台默认空串（通用）');
});

test('保存校验：平台键过长 / 含控制字符拒绝，且不改写任何账号字段', () => {
    const raw: any = seedConfig();
    const before = JSON.stringify(raw);
    const tooLong = applyAccountSave(raw, {id: 'old', name: '改名了', provider: 'anthropic', baseURL: '', catalogPlatform: 'p'.repeat(CATALOG_PLATFORM_MAX + 1)});
    assert.equal(tooLong.ok, false);
    assert.match((tooLong as {error: string}).error, /平台键/);
    assert.equal(JSON.stringify(raw), before, '校验失败不得部分改写');

    const control = applyAccountSave(raw, {id: 'old', name: '旧账号', provider: 'openai', baseURL: '', catalogPlatform: 'a\u0001b'});
    assert.equal(control.ok, false);
    assert.equal(JSON.stringify(raw), before);

    const maxed = applyAccountSave(raw, {id: 'old', name: '旧账号', provider: 'openai', baseURL: '', catalogPlatform: 'p'.repeat(CATALOG_PLATFORM_MAX)});
    assert.equal(maxed.ok, true, '长度上限内允许');
});

test('窄端口 store：saveAccount 带 catalogPlatform 落盘并可重读回视图', async () => {
    let disk = JSON.stringify(seedConfig());
    let writes = 0;
    const store = createAIPageConfigStore({
        backend: {
            AIConfigRead: async () => disk,
            AIConfigWrite: async () => { throw new Error('should use CAS'); },
            AIConfigWriteIfUnchanged: async (base: string, data: string) => {
                writes++;
                if (disk !== String(base == null ? '' : base)) return {written: false, current: disk};
                disk = String(data || '');
                return {written: true, current: ''};
            },
            AIConfigBackupSealed: async () => 'bak',
        },
        store: {readKey: () => null, readMirror: () => '', writeMirror: () => {}, redactMirror: (text: string) => text},
        flash: () => {},
        id: (() => { let n = 0; return (prefix: string) => prefix + String(++n); })(),
    });
    assert.equal(await store.load(), true);
    assert.equal(store.accountForEdit('old')!.catalogPlatform, '', '旧账号默认通用');
    assert.equal(await store.saveAccount({id: 'old', name: '旧账号', provider: 'openai', baseURL: 'https://x.test/v1', catalogPlatform: 'alpha'}), true);
    assert.equal(writes, 1);
    assert.equal(JSON.parse(disk).profiles.find((p: any) => p.id === 'old').catalogPlatform, 'alpha', '磁盘写入平台键');
    assert.equal(store.accountForEdit('old')!.catalogPlatform, 'alpha', '重读视图看到新平台键');
    assert.ok(!JSON.stringify(store.getPageConfig()).includes('sk-synthetic-secret'), '页面视图仍不含密钥');
});

test('v2 原文抽平台键：trim + 小写 + 排序去重；非目录 / 无平台返回空', () => {
    assert.deepEqual(platformKeysFromCatalogText(JSON.stringify({
        schemaVersion: 2, revision: 1, source: 'x', profiles: {}, models: [
            {id: 'a', platform: ' Beta '}, {id: 'b', platform: 'alpha'}, {id: 'c', platform: 'alpha'}, {id: 'd'}, {id: 'e', platform: ''},
        ],
    })), ['alpha', 'beta']);
    assert.deepEqual(platformKeysFromCatalogText('{not json'), []);
    assert.deepEqual(platformKeysFromCatalogText(JSON.stringify({models: [{id: 'a'}]})), []);
    assert.deepEqual(platformKeysFromCatalogText(null), []);
    assert.deepEqual(platformKeysFromCatalogText('[]'), []);
});

test('独立设置窗宿主接线：平台键来自 v2 缓存 / 同步原文并传给账号编辑器', () => {
    const pages = readFileSync(new URL('../../../src/settings/runtime/ai-settings-pages.ts', import.meta.url), 'utf8');
    assert.match(pages, /catalogPlatformKeys = platformKeysFromCatalogText\(cached\?\.text\)/, '读 v2 缓存时抽取平台键');
    assert.match(pages, /catalogPlatformKeys = platformKeysFromCatalogText\(outcome\.text\)/, 'v2 同步提交后抽取平台键（经 syncCatalogV2WithValidation 返回的已校验原文）');
    assert.match(pages, /catalogPlatformKeys = \[\];/, '切源 / 重置目录状态时清平台键');
    assert.match(pages, /catalogPlatforms: \(\) => catalogPlatformKeys\.slice\(\)/, '账号编辑器拿到当前表平台键');
    const editor = readFileSync(new URL('../../../src/settings/runtime/ai-account-editor.ts', import.meta.url), 'utf8');
    assert.match(editor, /hasOwnProperty\.call\(view, 'catalogPlatform'\)/, '视图暴露 catalogPlatform 后编辑器才显示平台字段');
});
