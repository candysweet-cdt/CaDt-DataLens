// ai/core/ai-workspace-sources.ts：工作区多源路径解析与源清单的用例。
// 覆盖方案 §4.2.1 的路径语义：前缀识别、越界拒绝、未知短名拒绝、普通路径不受影响。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    resolveWorkspaceSourcePath, workspaceProfileForScope, workspaceSourceListText, workspaceSourceSignature,
} from '../../src/ai/core/ai-workspace-sources.ts';
import {publishWorkspaceProfiles} from '../../src/core/workspace/workspace-profile-registry.ts';
import {invalidateWorkspaceDataRoots} from '../../src/core/workspace/workspace-profile-path.ts';
import type {WorkspaceProfile} from '../../src/core/workspace/workspace-profile-path.ts';

const profile: WorkspaceProfile = {
    id: 'ws-72', revision: 3, name: '商城联调', icon: 'folder', color: 'blue',
    major: 'r1', retiredAliases: ['old'],
    roots: [
        {id: 'r1', alias: 'web', path: 'D:/code/skjy-web'},
        {id: 'r2', alias: 'api', path: 'E:/services/skjy-backend'},
    ],
};

publishWorkspaceProfiles([profile]);
invalidateWorkspaceDataRoots();

test('工作区配置快照按主目录索引，附加目录不成为索引键', () => {
    assert.equal(workspaceProfileForScope('D:/code/skjy-web')?.id, 'ws-72');
    assert.equal(workspaceProfileForScope('E:/services/skjy-backend'), undefined);
    assert.equal(workspaceProfileForScope(''), undefined);
});

test('普通相对路径不受多源影响（走原语义）', () => {
    assert.equal(resolveWorkspaceSourcePath('D:/code/skjy-web', 'src/config.json', 'file').code, 'LEGACY');
    assert.equal(resolveWorkspaceSourcePath('D:/code/skjy-web', '.', 'file').code, 'LEGACY');
    assert.equal(resolveWorkspaceSourcePath('D:/code/skjy-web', 'D:/other/x.json', 'file').code, 'LEGACY');
    // 自由文本（搜索词、命令正文）根本不进本解析器；进了路径字段就按未知短名拒绝。
    const cpp = resolveWorkspaceSourcePath('D:/code/skjy-web', 'std::string', 'file');
    assert.equal(cpp.code, 'REJECTED');
    assert.match(cpp.message || '', /找不到该源文件夹/);
});

test('限定路径解析到真实目标，并给出可回显的限定名', () => {
    const major = resolveWorkspaceSourcePath('D:/code/skjy-web', 'web::src/config.json', 'file');
    assert.equal(major.code, 'OK');
    assert.equal(major.absolutePath, 'D:/code/skjy-web/src/config.json');
    assert.equal(major.displayPath, 'web::src/config.json');
    assert.equal(major.isMajor, true);

    const extra = resolveWorkspaceSourcePath('D:/code/skjy-web', 'api::src/config.json', 'file');
    assert.equal(extra.code, 'OK');
    assert.equal(extra.absolutePath, 'E:/services/skjy-backend/src/config.json');
    assert.equal(extra.displayPath, 'api::src/config.json');
    assert.equal(extra.isMajor, false);

    const root = resolveWorkspaceSourcePath('D:/code/skjy-web', 'api::', 'directory');
    assert.equal(root.code, 'OK');
    assert.equal(root.absolutePath, 'E:/services/skjy-backend');
});

test('未知短名 / 越界 / 无效路径必须明确拒绝，不回落主目录', () => {
    const unknown = resolveWorkspaceSourcePath('D:/code/skjy-web', 'missing::x', 'file');
    assert.equal(unknown.code, 'REJECTED');
    assert.match(unknown.message || '', /找不到该源文件夹/);

    const escape = resolveWorkspaceSourcePath('D:/code/skjy-web', 'api::src/../../main.go', 'file');
    assert.equal(escape.code, 'REJECTED');
    assert.match(escape.message || '', /超出了该源文件夹/);

    const invalid = resolveWorkspaceSourcePath('D:/code/skjy-web', 'api::C:/x', 'file');
    assert.equal(invalid.code, 'REJECTED');

    const rootProtected = resolveWorkspaceSourcePath('D:/code/skjy-web', 'api::', 'file');
    assert.equal(rootProtected.code, 'REJECTED');
    assert.match(rootProtected.message || '', /不能把源文件夹根本身/);

    const nested = resolveWorkspaceSourcePath('D:/code/skjy-web', 'api::web::x', 'file');
    assert.equal(nested.code, 'REJECTED');
});

test('没有多源配置的工作区拒绝限定路径', () => {
    const legacy = resolveWorkspaceSourcePath('D:/other/legacy', 'api::x', 'file');
    assert.equal(legacy.code, 'REJECTED');
    assert.match(legacy.message || '', /没有多源配置/);
});

test('源清单只在多源工作区出现，且不带盘符与父路径', () => {
    const text = workspaceSourceListText(profile);
    assert.match(text, /web → skjy-web/);
    assert.match(text, /api → skjy-backend/);
    assert.match(text, /primary/);
    assert.ok(!text.includes('D:'), '清单不得注入盘符');
    assert.ok(!text.includes('E:'), '清单不得注入盘符');
    assert.ok(!text.includes('services'), '清单不得注入父路径');
    assert.match(text, /api::src\/config\.json/);

    const single: WorkspaceProfile = {...profile, roots: [profile.roots[0]]};
    assert.equal(workspaceSourceListText(single), '');
    assert.equal(workspaceSourceListText(undefined), '');
});

test('源清单签名随成员与修订号变化', () => {
    const a = workspaceSourceSignature(profile);
    assert.notEqual(a, workspaceSourceSignature({...profile, revision: 4}));
    assert.notEqual(a, workspaceSourceSignature({...profile, roots: [profile.roots[0]]}));
    assert.equal(a, workspaceSourceSignature({...profile}));
});
