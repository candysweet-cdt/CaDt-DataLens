// ai-config-writer：配置落盘路径（S1 从 ai-panel 闭包迁出的数据丢失高发段）。
// 四条不变量：内容没变不写、别人改过先合并再重试一次、sealed 必须先留档、
// 镜像永远去密钥；外加「没加载完不写」与写世代让在飞读取失效。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIConfigWriter} from '../../../src/ai/config/ai-config-writer.ts';
import {settleSettingsForClose} from '../../../src/core/settings/close-settlement.ts';

function makeWriter(overrides: any = {}) {
    const opts = overrides || {};
    const log = {writes: [], backups: 0, mirrors: [], merged: 0, replaced: [], notes: [], flashes: [], saved: 0};
    let config = opts.config || {activeProfileId: 'a', profiles: [{id: 'a', pluginAI: false}]};
    // 依赖倒置后 deps 是嵌套端口（store / config / ui / hooks）。测试仍按搬家前的平铺键书写，
    // 这里翻译一次，避免逐个改断言里的调用点。
    const flat = {
        backend: Object.assign({
            AIConfigRead: async () => '',
            AIConfigWrite: async (text) => { log.writes.push({text, cas: false}); },
            AIConfigWriteIfUnchanged: async (base, text) => { log.writes.push({base, text, cas: true}); return {written: true}; },
            AIConfigBackupSealed: async () => { log.backups += 1; return 'bak'; },
        }, opts.backend || {}),
        readModeKey: () => opts.mode === undefined ? 'disk' : opts.mode,
        writeMirror: (text) => log.mirrors.push(text),
        redactMirror: opts.redactMirror || ((text) => 'REDACTED(' + text + ')'),
        normalize: (raw) => raw,
        merge: (base, ours, theirs) => { log.merged += 1; return {config: Object.assign({}, ours, theirs, {merged: true}), conflicts: ['activeProfileId']}; },
        clone: (v) => JSON.parse(JSON.stringify(v)),
        notifyFailure: (title, detail, meta) => log.notes.push({title, meta}),
        flash: (text, isError) => log.flashes.push({text, isError}),
        getConfig: () => config,
        replaceConfig: (next) => { config = next; log.replaced.push(next); },
        snapshotForSave: () => config,
        syncPluginAccounts: () => {},
        onReplaced: () => {},
        workspaceKey: () => 'w',
        cooldownMs: 30000,
        legacyModeKey: 'k',
    };
    // 桩：merge 已下沉为纯函数（core/ai-config-merge.ts），端口类型上没有这个键；
    // 这里保留旧键只为对照搬家前的平铺形状，故用宽松对象绕过多余属性检查。
    const configPort: any = {
        get: flat.getConfig,
        normalize: flat.normalize,
        replace: flat.replaceConfig,
        snapshotForSave: flat.snapshotForSave,
        cooldownMs: flat.cooldownMs,
        legacyModeKey: flat.legacyModeKey,
        // 模块现在直接 import mergeAIConfig（纯函数，已下沉 core/ai-config-merge.ts）；
        // 测试的 merge 桩不再被调用，冲突分支改断「合并结果进了内存 + 告知用户」。
        merge: flat.merge,
    };
    const writer = createAIConfigWriter({
        backend: flat.backend,
        store: {
            readKey: flat.readModeKey,
            writeMirror: flat.writeMirror,
            redactMirror: flat.redactMirror,
        },
        config: configPort,
        ui: {
            notifyFailure: flat.notifyFailure,
            flash: flat.flash,
        },
        hooks: {
            syncPluginAccounts: flat.syncPluginAccounts,
            onReplaced: flat.onReplaced,
            onSaved: () => { log.saved += 1; },
        },
        workspaceKey: flat.workspaceKey,
    });
    return {writer, log, getConfig: () => config};
}

test('未加载完不写盘：避免用启动瞬间的旧值覆盖文件', async () => {
    const {writer, log} = makeWriter();
    writer.save();
    await writer.waitForWrites();
    assert.equal(log.writes.length, 0, 'loaded=false 时绝不写盘');
});

test('内容没变不重复写盘；镜像每次都写且已去密钥', async () => {
    const {writer, log} = makeWriter();
    writer.markLoaded();
    const cfg = {activeProfileId: 'a', profiles: []};
    writer.noteLoaded(cfg, '{}');
    cfg.activeProfileId = 'b'; // 内容变了才需要写第一次
    writer.save();
    await writer.waitForWrites();
    // 去重只在「上一次写已完成」后生效：并发两次 save 会各排一次（原实现同样如此）
    writer.save();
    await writer.waitForWrites();
    assert.equal(log.writes.length, 1, '同内容只写一次');
    assert.equal(log.mirrors.length, 2, '镜像每次保存都刷新（回退路径要最新的）');
    assert.ok(log.mirrors.every((m) => m.startsWith('REDACTED(')), '镜像必须去密钥');
});

test('写盘成功后回调 hooks.onSaved（跨窗口配置同步广播点）：未加载未变不回调', async () => {
    const {writer, log, getConfig} = makeWriter();
    writer.save();
    await writer.waitForWrites();
    assert.equal(log.saved, 0, '未加载完不写盘，也就不广播');
    writer.markLoaded();
    const cfg = getConfig();
    writer.noteLoaded(cfg, '{}');
    writer.save();
    await writer.waitForWrites();
    assert.equal(log.saved, 0, '内容没变不写盘，不广播');
    cfg.activeProfileId = 'b';
    writer.save();
    await writer.waitForWrites();
    assert.equal(log.saved, 1, '写盘成功广播一次');
});

test('比较-交换冲突：合并后按磁盘最新值重试一次', async () => {
    let attempt = 0;
    const {writer, log, getConfig} = makeWriter({
        backend: {
            AIConfigWriteIfUnchanged: async (base, text) => {
                attempt += 1;
                log.writes.push({base, text, cas: true});
                if (attempt === 1) return {written: false, current: '{"activeProfileId":"other"}'};
                return {written: true};
            },
        },
        config: {activeProfileId: 'old', profiles: []},
    });
    writer.markLoaded();
    // 冲突要「两边都改过同一个键」：noteLoaded 的首参只进 lastText（去重基线），
    // snapshot 由 snapshotForSave() 克隆——所以必须让内存值在 noteLoaded **之后**变，
    // 才构成「本窗口也改过 activeProfileId」的真冲突。
    writer.noteLoaded({activeProfileId: 'old', profiles: []}, '{"activeProfileId":"old"}');
    getConfig().activeProfileId = 'mine';
    writer.save();
    await writer.waitForWrites();
    assert.equal(log.merged, 0, '合并算法已下沉 core/ai-config-merge.ts，writer 不再经 deps 转发');
    assert.equal(log.replaced.length, 1, '合并结果要替换内存配置');
    assert.equal(log.writes.length, 2, '合并后重试一次');
    assert.equal(log.writes[1].base, '{"activeProfileId":"other"}', '重试的 base 必须是磁盘最新原文');
    assert.equal(log.notes.length, 1, '合并冲突要告知用户');
});

test('磁盘内容损坏：只对齐基线、不猜内容（不合并、不重试）', async () => {
    let log = null;
    const made = makeWriter({
        backend: {
            AIConfigWriteIfUnchanged: async (base, text) => {
                log.writes.push({base, text, cas: true});
                return {written: false, current: 'not json'};
            },
        },
    });
    log = made.log;
    const {writer} = made;
    const cfg = {activeProfileId: 'a', profiles: []};
    writer.markLoaded();
    writer.noteLoaded(cfg, 'old');
    cfg.activeProfileId = 'b';
    writer.save();
    await writer.waitForWrites();
    assert.equal(log.merged, 0, '非法内容不参与合并');
    assert.equal(log.writes.length, 1, '不重试');
});

test('sealed 且后端不支持留档：宁可不写，也不能覆盖解不开的原文件', async () => {
    const {writer, log} = makeWriter({backend: {AIConfigBackupSealed: undefined}});
    writer.markLoaded();
    writer.noteLoaded({activeProfileId: 'a', profiles: []}, '');
    writer.setSealedBroken(true);
    writer.save();
    await writer.waitForWrites();
    assert.equal(log.writes.length, 0, '没有备份能力时绝不落盘');
    assert.equal(log.backups, 0);
    assert.equal(log.flashes.length, 1, '要提示用户升级');
    assert.equal(writer.isSealedBroken(), true, '标记要保持，等下次动作再试');
});

test('sealed 且支持留档：先备份再写，成功后解除标记', async () => {
    const {writer, log} = makeWriter();
    writer.markLoaded();
    writer.noteLoaded({activeProfileId: 'a', profiles: []}, '');
    writer.setSealedBroken(true);
    writer.save();
    await writer.waitForWrites();
    assert.equal(log.backups, 1, '必须先留档');
    assert.equal(log.writes.length, 1);
    assert.equal(log.writes[0].cas, false, 'sealed 分支走整份覆盖（原实现如此）');
    assert.equal(writer.isSealedBroken(), false);
});

test('写世代：保存推进版本，迟到的读世代自动失效', async () => {
    const {writer} = makeWriter();
    writer.markLoaded();
    writer.noteLoaded({activeProfileId: 'a', profiles: []}, '');
    const seq = writer.beginRead();
    assert.equal(writer.isReadCurrent(seq), true);
    const before = writer.mutationVersion();
    writer.save();
    assert.equal(writer.mutationVersion() > before, true, '保存要推进写世代');
    assert.equal(writer.isReadCurrent(seq), true, '读世代只被新的读推进');
    const newer = writer.beginRead();
    assert.equal(writer.isReadCurrent(seq), false, '新读发起后旧读必须作废');
    assert.equal(writer.isReadCurrent(newer), true);
});

test('legacy 模式：只写镜像不碰磁盘', async () => {
    const {writer, log} = makeWriter({mode: 'legacy'});
    writer.markLoaded();
    writer.noteLoaded({activeProfileId: 'a', profiles: []}, '');
    writer.save();
    await writer.waitForWrites();
    assert.equal(writer.useDisk(), false);
    assert.equal(log.writes.length, 0);
    assert.equal(log.mirrors.length, 1);
});

test('写盘失败：清空去重基线，下次 save 会重试并提示一次', async () => {
    let fail = true;
    const {writer, log} = makeWriter({
        backend: {
            AIConfigWriteIfUnchanged: async () => {
                if (fail) throw new Error('disk full');
                log.writes.push({cas: true});
                return {written: true};
            },
        },
    });
    writer.markLoaded();
    writer.noteLoaded({activeProfileId: 'a', profiles: []}, '');
    writer.save();
    await writer.waitForWrites();
    assert.equal(log.flashes.length, 1, '失败要提示');
    writer.setSealedBroken(false);
    fail = false;
    writer.save();
    await writer.waitForWrites();
    assert.equal(log.writes.length, 1, '基线被清掉后同内容会再试（不会因去重被跳过）');
});

// ===== 退出预检（P5 Batch 2）：Promise resolve 不等于已落盘 =====
const tick = (ms = 0) => new Promise<void>(resolve => setTimeout(resolve, ms));

test('慢写：退出预检等待写盘排空，成功后放行且只写一次', async () => {
    let resolveWrite: (() => void) | null = null;
    let writes = 0;
    const made = makeWriter({
        backend: {
            AIConfigWriteIfUnchanged: async () => {
                writes++;
                await new Promise<void>(resolve => { resolveWrite = resolve; });
                return {written: true};
            },
        },
    });
    const {writer} = made;
    writer.markLoaded();
    const cfg = {activeProfileId: 'a', profiles: []};
    writer.noteLoaded(cfg, '{}');
    cfg.activeProfileId = 'b';
    writer.save();
    let settled = false;
    const closing = Promise.resolve(writer.settleForClose()).then(v => { settled = true; return v; });
    await tick(10);
    assert.equal(settled, false, '在途 AI 配置写必须被退出预检等待');
    resolveWrite!();
    assert.equal(await closing, true, '写盘成功后放行');
    assert.equal(writes, 1, '一次修改只写一次');
    assert.equal(await writer.settleForClose(), true, '空闲预检不得重复写');
    assert.equal(writes, 1);
});

test('拒写：预检 false、可见失败、草稿保留；下一次 save 重试成功清失败态', async () => {
    let fail = true;
    let writes = 0;
    const made = makeWriter({
        backend: {
            AIConfigWriteIfUnchanged: async () => {
                writes++;
                if (fail) throw new Error('disk denied');
                return {written: true};
            },
        },
    });
    const {writer, log, getConfig} = made;
    writer.markLoaded();
    writer.noteLoaded(getConfig(), '{"activeProfileId":"old"}');
    getConfig().activeProfileId = 'mine';
    writer.save();
    assert.equal(await writer.settleForClose(), false, '拒写必须阻止退出静默放行');
    assert.equal(writes, 1, '退出预检只等待在途写，不自动重试 AI 配置写');
    assert.equal(getConfig().activeProfileId, 'mine', '失败不得清掉用户修改');
    assert.ok(log.flashes.some((f: any) => f.isError && String(f.text).includes('AI 配置保存失败')), '拒写应可见提示');
    fail = false;
    writer.save();
    assert.equal(await writer.settleForClose(), true, '重试成功后放行');
    assert.equal(getConfig().activeProfileId, 'mine', '重试写入的是用户最后的修改');
    assert.equal(writes, 2, '重试恰好再写一次');
    assert.equal(await writer.settleForClose(), true);
    assert.equal(writes, 2, '成功后的空闲预检不得重复写');
});

test('CAS 冲突且磁盘内容损坏：不合并不重试、预检 false、草稿保留（不假成功）', async () => {
    let corrupt = true;
    let writes = 0;
    const made = makeWriter({
        backend: {
            AIConfigWriteIfUnchanged: async () => {
                writes++;
                if (corrupt) return {written: false, current: 'not json'};
                return {written: true};
            },
        },
    });
    const {writer, log, getConfig} = made;
    writer.markLoaded();
    writer.noteLoaded(getConfig(), '{"activeProfileId":"old"}');
    getConfig().activeProfileId = 'mine';
    writer.save();
    await writer.waitForWrites();
    assert.equal(await writer.settleForClose(), false, 'CAS 未落盘且无法合并时不得报成功');
    assert.equal(writes, 1, '磁盘内容损坏时不做合并重试');
    assert.ok(log.flashes.some((f: any) => f.isError), '真实失败应可见');
    assert.equal(getConfig().activeProfileId, 'mine', '冲突失败不得丢稿');
    // 基线已对齐磁盘原文：下一次 save 用新 base 重试即可成功（lastText 已清空，不会被去重跳过）。
    corrupt = false;
    writer.save();
    await writer.waitForWrites();
    assert.equal(await writer.settleForClose(), true, '重试成功后放行');
    assert.equal(writes, 2, '重试恰好再写一次');
    assert.equal(getConfig().activeProfileId, 'mine', '重试写入用户最后的修改');
});

test('CAS 冲突合并后二次冲突：预检 false、合并结果保留在内存', async () => {
    let attempt = 0;
    const made = makeWriter({
        backend: {
            AIConfigWriteIfUnchanged: async (base: string) => {
                attempt++;
                return {written: false, current: '{"activeProfileId":"other"}'};
            },
        },
        config: {activeProfileId: 'old', profiles: []},
    });
    const {writer, log, getConfig} = made;
    writer.markLoaded();
    writer.noteLoaded({activeProfileId: 'old', profiles: []}, '{"activeProfileId":"old"}');
    getConfig().activeProfileId = 'mine';
    writer.save();
    await writer.waitForWrites();
    assert.equal(attempt, 2, '合并后按磁盘最新值重试一次');
    assert.equal(await writer.settleForClose(), false, '二次冲突仍未落盘，不得报成功');
    assert.ok(getConfig().activeProfileId !== undefined, '合并结果保留在内存，不丢稿');
    assert.ok(log.replaced.length >= 1, '冲突合并结果进入内存');
});

test('CAS 合并重试成功：预检 true，冲突通知保留', async () => {
    let attempt = 0;
    const made = makeWriter({
        backend: {
            AIConfigWriteIfUnchanged: async () => {
                attempt++;
                if (attempt === 1) return {written: false, current: '{"activeProfileId":"other"}'};
                return {written: true};
            },
        },
        config: {activeProfileId: 'old', profiles: []},
    });
    const {writer, log, getConfig} = made;
    writer.markLoaded();
    writer.noteLoaded({activeProfileId: 'old', profiles: []}, '{"activeProfileId":"old"}');
    getConfig().activeProfileId = 'mine';
    writer.save();
    await writer.waitForWrites();
    assert.equal(attempt, 2, '冲突后重试一次');
    assert.equal(await writer.settleForClose(), true, '重试落盘后放行');
    assert.ok(log.notes.length >= 1, '合并冲突要告知用户');
});

test('legacy 模式：镜像即落盘形态，退出预检放行', async () => {
    const {writer, log} = makeWriter({mode: 'legacy'});
    writer.markLoaded();
    const cfg = {activeProfileId: 'a', profiles: []};
    writer.noteLoaded(cfg, '{}');
    cfg.activeProfileId = 'b';
    writer.save();
    assert.equal(await writer.settleForClose(), true, 'legacy 只写镜像，镜像成功即成功');
    assert.equal(log.writes.length, 0);
});

test('密钥不外泄：失败提示与镜像都不含 API Key 明文', async () => {
    let fail = true;
    const made = makeWriter({
        backend: {
            AIConfigWriteIfUnchanged: async () => {
                if (fail) throw new Error('disk denied');
                return {written: true};
            },
        },
        config: {activeProfileId: 'a', apiKey: 'sk-secret-123', profiles: []},
        // 与生产 redactAIConfigMirror 同语义：镜像里的 apiKey 一律抹掉。
        redactMirror: (text: string) => text.replace(/"apiKey":"[^"]*"/g, '"apiKey":"[REDACTED]"'),
    });
    const {writer, log, getConfig} = made;
    writer.markLoaded();
    writer.noteLoaded(getConfig(), '{}');
    getConfig().activeProfileId = 'b';
    writer.save();
    await writer.settleForClose();
    const allText = JSON.stringify({flashes: log.flashes, mirrors: log.mirrors, notes: log.notes});
    assert.ok(!allText.includes('sk-secret-123'), '失败提示 / 镜像 / 通知不得包含密钥明文');
    assert.ok(!allText.includes('"apiKey":"sk'), '镜像必须去密钥');
});

test('退出预检聚合：登记的 ai-config-writer 参与者能被共享结算表等待', async () => {
    let resolveWrite: (() => void) | null = null;
    const made = makeWriter({
        backend: {
            AIConfigWriteIfUnchanged: async () => {
                await new Promise<void>(resolve => { resolveWrite = resolve; });
                return {written: true};
            },
        },
    });
    const {writer} = made;
    writer.markLoaded();
    const cfg = {activeProfileId: 'a', profiles: []};
    writer.noteLoaded(cfg, '{}');
    cfg.activeProfileId = 'b';
    writer.save();
    const closing = settleSettingsForClose();
    await tick(10);
    resolveWrite!();
    assert.equal(await closing, true, '共享退出结算应等待 AI 配置写排空');
});
