// p5-settings-ai-config.test.ts：P5 Batch 3 独立设置 AI 配置窄端口与偏好页闭环。
// 合成数据 + 真 DOM 夹具 + 定向守卫：读写复用唯一 CAS writer、失败保留/不改值可重试、
// 迟到成功不能清掉新失败、密钥不进提示/镜像/夹具、未接页面保留显式提示与旧入口。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../_helpers/ui-browser.ts';
import {createAIPageConfigStore} from '../../src/core/ai-settings/page-config-store.ts';
import {createAttemptGuard} from '../../src/core/ai-settings/attempt-guard.ts';
import {settleSettingsForClose} from '../../src/core/settings/close-settlement.ts';

const MODULES = ['./test/_helpers/p5-settings-ai-fixture.ts'];
const STRICT = {strict: true};
const read = (rel: string) => readFileSync(new URL('../../src/' + rel, import.meta.url), 'utf8');

function memoryStore() {
    let mode: string | null = null;
    let mirror = '';
    return {
        readKey: () => mode,
        readMirror: () => mirror,
        writeMirror: (text: string) => { mirror = text; },
        redactMirror: (text: string) => text.replace(/"apiKey":"[^"]*"/g, '"apiKey":""'),
        mirror: () => mirror,
        setMode: (value: string | null) => { mode = value; },
    };
}

test('AttemptGuard：迟到成功不能清掉新失败；更新的成功才清除', () => {
    const guard = createAttemptGuard();
    const first = guard.begin();
    const second = guard.begin();
    guard.settleFailure(second);
    assert.equal(guard.failed(), true);
    guard.settleSuccess(first);
    assert.equal(guard.failed(), true, '旧尝试迟到的成功不得清除新失败');
    const third = guard.begin();
    guard.settleSuccess(third);
    assert.equal(guard.failed(), false);
    assert.equal(guard.pending(), 0);
    // 对照：新成功之后迟到的旧失败也不覆盖新结果。
    const fourth = guard.begin();
    const fifth = guard.begin();
    guard.settleSuccess(fifth);
    guard.settleFailure(fourth);
    assert.equal(guard.failed(), false);
});

test('页级窄端口：CAS 写盘、失败保留内存、不改值可重试、镜像去密钥', async () => {
    const storeDeps = memoryStore();
    let disk = JSON.stringify({
        profiles: [{id: 'a', name: '合成账号', apiKey: 'sk-synthetic-secret-1001'}],
        preferences: [{id: 'seed', text: '旧偏好', source: 'user', createdAt: 1, updatedAt: 1}],
        untouched: 'keep-me',
    });
    let writes = 0;
    let fail = false;
    const backend = {
        AIConfigRead: async () => disk,
        AIConfigWrite: async () => { throw Error('should use CAS'); },
        AIConfigWriteIfUnchanged: async (base: string, data: string) => {
            writes++;
            if (fail) throw Error('synthetic disk denied');
            if (disk !== String(base || '')) return {written: false, current: disk};
            disk = data;
            return {written: true, current: ''};
        },
        AIConfigBackupSealed: async () => 'bak',
    };
    const store = createAIPageConfigStore({
        backend,
        store: storeDeps,
        flash: () => {},
        now: () => 2000,
        id: (() => { let n = 0; return (prefix: string) => prefix + String(++n); })(),
    });
    assert.equal(await store.load(), true, '首次读取应成功');
    const keys = Object.keys(store.getPageConfig());
    assert.ok(keys.includes('preferences') && keys.includes('persona') && keys.includes('prompts'), '页面视图暴露白名单字段');
    assert.ok(!keys.includes('profiles') && !keys.includes('apiKey'), '页面视图不得暴露 profiles / apiKey');
    assert.ok(!JSON.stringify(store.getPageConfig()).includes('sk-synthetic-secret-1001'), '视图 JSON 不得包含合成密钥');
    const view = store.getPageConfig();
    view.preferences.push({id: 'new-1', text: '新偏好', source: 'user', createdAt: 1, updatedAt: 1});

    fail = true;
    assert.equal(await store.save(), false, '拒写必须返回失败而不是假成功');
    assert.equal(await settleSettingsForClose(), false, '失败时退出预检不得放行');
    assert.deepEqual(JSON.parse(disk).preferences.map((p: any) => p.text), ['旧偏好'], '失败不得假装已落盘');
    assert.equal(JSON.parse(disk).untouched, 'keep-me', '失败不得破坏磁盘其他字段');
    assert.equal(view.preferences.some(p => p.text === '新偏好'), true, '失败后内存保留用户修改');
    assert.ok(storeDeps.mirror().includes('"apiKey":""'), '镜像必须去密钥');
    assert.ok(!storeDeps.mirror().includes('sk-synthetic-secret-1001'), '镜像不得出现合成密钥明文');

    fail = false;
    assert.equal(await store.retry(), true, '不改值直接重试应落盘用户最后修改');
    const saved = JSON.parse(disk);
    assert.deepEqual(saved.preferences.map((p: any) => p.text), ['旧偏好', '新偏好']);
    assert.equal(saved.untouched, 'keep-me', '重试写回应保留未知字段');
    assert.equal(saved.profiles[0].apiKey, 'sk-synthetic-secret-1001', '写回应保留原有账号字段（磁盘原文不外泄）');
    assert.equal(await settleSettingsForClose(), true, '重试成功后退出预检放行');
    const idleWrites = writes;
    await store.retry();
    assert.equal(writes, idleWrites, '成功后的空闲重试不得重复写盘');

    // 读取失败：显式报告、不写盘；修复后 retry 恢复。
    const badBackend = {
        AIConfigRead: async () => '{not-json',
        AIConfigWrite: async () => ({}) as unknown,
        AIConfigWriteIfUnchanged: async () => ({written: true, current: ''}),
    };
    const badStoreDeps = memoryStore();
    const badStore = createAIPageConfigStore({
        backend: badBackend,
        store: badStoreDeps,
        flash: () => {},
    });
    assert.equal(await badStore.load(), false, '损坏配置读取失败');
    assert.equal(badStore.loadError() !== '', true, '读取失败要可诊断');
    assert.equal(await badStore.save(), false, '未加载成功时保存失败且不写盘');
    badBackend.AIConfigRead = async () => JSON.stringify({preferences: [{id: 'p1', text: '修复后偏好'}]});
    assert.equal(await badStore.retry(), true, '修复读取源后重试应成功');
    assert.equal(badStore.getPageConfig().preferences[0].text, '修复后偏好');
});

test('源码守卫：唯一 writer 下沉 core、偏好页共用同一实现、候选未接页面保留提示', () => {
    // 单一写入逻辑：ai 侧旧路径只做转发，实现在 core/ai-settings。
    const compat = read('ai/config/ai-config-writer.ts');
    assert.match(compat, /export \{createAIConfigWriter\} from '\.\.\/\.\.\/core\/ai-settings\/config-writer\.ts'/,
        'ai/config/ai-config-writer.ts 必须只转发 core 实现');
    const core = read('core/ai-settings/config-writer.ts');
    assert.match(core, /registerSettingsCloseCheck\('ai-config-writer', settleForClose\)/,
        '唯一 writer 必须登记退出预检参与者');
    assert.match(core, /createAttemptGuard\(\)/, '写尝试用 AttemptGuard 记账（迟到成功不能清掉新失败）');
    assert.ok(!/from '\.\.\/\.\.\/\.\.\/ai\//.test(core), 'core writer 不得反向依赖 ai 域');
    // 偏好页共享实现放 core/ai-settings（避免 ai→settings 分区边成环），不 import 业务域。
    const pane = read('core/ai-settings/preference-pane.ts');
    assert.ok(!/from '[^']*\/(ai|settings|shell)\//.test(pane), '偏好页只依赖 core，不得 import 业务域');
    assert.match(pane, /AI_PREF_LIMIT/, '偏好页读 core 唯一常量');
    const normalize = read('ai/config/ai-config-normalize.ts');
    assert.match(normalize, /normalizePreferenceList\(stored\.preferences\)/, '主域归一与页级端口共用同一实现');
    // 候选接线：preferences 走窄端口宿主；其余 AI 页保持 UNWIRED 提示。
    const entry = read('shell/windows/entries/settings-window.ts');
    assert.match(entry, /createStandaloneAIPreferencesHost/, '候选必须装配 AI 偏好页宿主');
    assert.match(entry, /pane === 'preferences'\) void aiPreferencesHost\.open\(\)/, '偏好页切页时进入窄端口宿主');
    assert.match(entry, /createStandaloneAIPagesHost/, '候选必须装配 AI 通用配置/个性化/上下文/模型/权限页宿主');
    assert.match(entry, /pane === 'ai' \|\| pane === 'persona' \|\| pane === 'context' \|\| pane === 'models' \|\| pane === 'permissions'/, 'AI 各页切页时进入窄端口宿主');
    assert.match(entry, /flash\(UNWIRED_PAGES, true\)/, '未接通的 AI 页（含兜底）显式提示并保留旧入口');
    assert.match(entry, /createSettingsPaneWipeguard/, '候选必须装配工作区防护（复用 trackDestructiveOperation 的既有实现）');
    assert.match(entry, /createSettingsPanePlanCleanup/, '候选必须装配计划清理（复用既有实现）');
    assert.ok(!entry.includes('createSettingsPaneExternalTools'), '候选不得装配外部工具面板（DOM 不在独立设置候选）');
    assert.match(entry, /pluginSettingsPane: \(pane: string\) => \{[\s\S]{0,400}openOwnerDestination\('plugins'\)/, '插件设置面板经来源窗插件中心打开（保留代次校验与留窗语义）');
    assert.match(entry, /pane === 'gen-models'[\s\S]{0,400}openOwnerDestination\('external-tools-gen-models'\)/, 'gen-models 经来源窗外部工具页的生成能力子项打开');
    assert.match(entry, /storage-standalone-unavailable/, '存储页对外部工具/插件应用页面不在候选给出明确提示');
    assert.match(entry, /storage-open-external-tools/, '存储页提供打开来源窗外部工具页的真实动作');
    assert.match(entry, /storage-open-plugins/, '存储页提供打开来源窗插件中心的真实动作');
    assert.match(entry, /storage-open-agents/, '存储页提供打开来源窗智能体页的真实动作');
    const pagesHost = read('settings/runtime/ai-settings-pages.ts');
    assert.match(pagesHost, /ai-opt-clear-sessions/, '清空全部 AI 会话必须保持禁用（页面禁用）');
    // 窄端口不开通用能力。
    const portSrc = read('core/ai-settings/page-config-store.ts');
    for (const banned of ['readTextFile', 'WriteFile', 'run_command', 'ensureAiPanel', 'ai-panel']) {
        assert.ok(!portSrc.includes(banned), '窄端口不得开放 ' + banned);
    }
});

test('AI 偏好页（真 DOM）：读改存重开闭环、失败重试、读取失败恢复与密钥不外泄', t => {
    inBrowser(t, MODULES, async ({verifyAIPreferencesReadModifySaveReopen, verifyAIPreferencesFailureRetryAndOrder,
        verifyAIPreferencesLoadFailureAndSecretRedaction, verifyAttemptGuardLateSuccess}, check) => {
        await verifyAIPreferencesReadModifySaveReopen(check);
        await verifyAIPreferencesFailureRetryAndOrder(check);
        await verifyAIPreferencesLoadFailureAndSecretRedaction(check);
        await verifyAttemptGuardLateSuccess(check);
    }, '', '', STRICT);
});

test('账号分组 CRUD：唯一 CAS、成员调整/组内模型/未知字段/密钥保留、删除回退、失败重试', async () => {
    const storeDeps = memoryStore();
    let disk = JSON.stringify({
        profiles: [
            {id: 'acc-1', name: '账号一', apiKey: 'sk-synthetic-secret-1001', models: [{id: 'm1', model: 'model-a'}], lastModelId: 'm1', extraField: 'keep-1'},
            {id: 'acc-2', name: '账号二', models: [], extraField: 'keep-2'},
        ],
        profileGroups: [],
        activeGroupId: '',
        activeProfileId: 'acc-1',
        activeModelId: 'm1',
        unknownRoot: 'keep-root',
        preferences: [],
    });
    let writes = 0;
    let fail = false;
    let conflict = false;
    const backend = {
        AIConfigRead: async () => disk,
        AIConfigWrite: async () => { throw Error('should use CAS'); },
        AIConfigWriteIfUnchanged: async (base: string, data: string) => {
            writes++;
            if (fail) throw Error('synthetic disk denied');
            if (conflict) {
                conflict = false;
                const external = JSON.parse(disk);
                external.theirsField = 'external';
                disk = JSON.stringify(external);
                return {written: false, current: disk};
            }
            if (disk !== String(base || '')) return {written: false, current: disk};
            disk = data;
            return {written: true, current: ''};
        },
        AIConfigBackupSealed: async () => 'bak',
    };
    const flashes: Array<[string, boolean]> = [];
    const store = createAIPageConfigStore({
        backend,
        store: storeDeps,
        flash: (m: string, e?: boolean) => flashes.push([m, !!e]),
        now: () => 3000,
        id: (() => { let n = 0; return (prefix: string) => prefix + String(++n); })(),
    });
    assert.equal(await store.load(), true);
    assert.deepEqual(store.accountGroups(), [], '初始无分组');

    // 新建分组：成员为独立账号，模型归分组，密钥与未知字段保留。
    assert.equal(await store.saveGroup({name: '轮换组', rotation: true, memberIds: ['acc-1']}), true, '新建分组应落盘');
    const created = store.accountGroups()[0];
    assert.equal(created.memberCount, 1);
    assert.deepEqual(store.groupForEdit(created.id)?.models, ['model-a'], '首个成员模型应提升为分组清单');
    const groupedDisk = JSON.parse(disk);
    const member = groupedDisk.profiles.find((p: any) => p.id === 'acc-1');
    assert.equal(member.groupId, created.id);
    assert.deepEqual(member.models, [], '组内成员模型清单应清空（归分组）');
    assert.equal(member.apiKey, 'sk-synthetic-secret-1001', '成员密钥不得被分组写入改动');
    assert.equal(member.extraField, 'keep-1', '成员未知字段保留');
    assert.equal(groupedDisk.unknownRoot, 'keep-root', '根未知字段保留');
    assert.ok(!storeDeps.mirror().includes('sk-synthetic-secret-1001'), '镜像不得包含密钥');

    // 编辑分组：改名/关闭轮换/调整模型与成员；默认引用随当前成员对齐。
    assert.equal(await store.saveGroup({id: created.id, name: '轮换组B', rotation: false, modelIds: ['model-b', 'model-a'], memberIds: ['acc-1', 'acc-2'], currentMemberId: 'acc-2'}), true);
    const edited = store.groupForEdit(created.id);
    assert.equal(edited?.name, '轮换组B');
    assert.equal(edited?.rotation, false);
    assert.deepEqual(edited?.models, ['model-b', 'model-a']);
    assert.deepEqual(edited?.members.map(m => m.id), ['acc-1', 'acc-2']);
    const afterEdit = JSON.parse(disk);
    assert.equal(afterEdit.profiles.find((p: any) => p.id === 'acc-2').groupId, created.id, '第二个成员加入分组');

    // CAS 冲突合并后保存仍成功（同一写入口，不改值重试）。
    conflict = true;
    assert.equal(await store.saveGroup({id: created.id, name: '轮换组C'}), true, '冲突后应重试保存成功');
    const afterConflict = JSON.parse(disk);
    assert.equal(afterConflict.theirsField, 'external', '外部字段保留');
    assert.equal(afterConflict.profileGroups[0].name, '轮换组C');

    // 保存失败：内存保留修改、磁盘保持旧值，可重试。
    fail = true;
    assert.equal(await store.saveGroup({id: created.id, name: '轮换组D'}), false, '写盘失败应返回 false');
    fail = false;
    assert.equal(JSON.parse(disk).profileGroups[0].name, '轮换组C', '失败期间磁盘保持旧值');
    assert.equal(await store.retry(), true, '不改值重试应成功');
    assert.equal(JSON.parse(disk).profileGroups[0].name, '轮换组D');

    // 删除分组：成员变回独立账号并继承模型，账号与密钥保留。
    assert.equal(await store.deleteGroup(created.id), true);
    const afterDelete = JSON.parse(disk);
    assert.deepEqual(afterDelete.profileGroups, []);
    const released = afterDelete.profiles.find((p: any) => p.id === 'acc-1');
    assert.equal(released.groupId, '');
    assert.deepEqual(released.models.map((m: any) => m.model), ['model-b', 'model-a'], '成员继承分组模型');
    assert.equal(released.apiKey, 'sk-synthetic-secret-1001');
    assert.deepEqual(store.accountGroups(), [], '删除后分组清空');
});
