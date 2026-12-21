// ai-permission-matrix.test.ts —— 多源工作区的权限矩阵。
//
// 口径（与宿主 ai-panel 的读/写闸同源，判定函数全部用真实实现）：
//   1. 应用数据目录档位裁决：appDataAccessVerdict —— 敏感路径在 read 档硬拒、edit/auto 弹卡、full 放行；
//   2. 工作区自己的数据目录（.cadt）按工作区范围对待（宿主精确豁免：只放行这一个目录，
//      绝不放开整个应用数据目录）；
//   3. 范围根内直接放行；范围外按「用户点名 / 已批准读根 / 档位默认」判定；
//   4. 限定路径（短名::）解析出的真实目标与同一绝对路径走**同一条**授权链——别名不放宽授权。
//
// 这条用例锁的是**策略口径**（矩阵），不是宿主接线：接线由 ai-read-approval.test.ts 覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import {publishWorkspaceProfiles} from '../../../src/core/workspace/workspace-profile-registry.ts';
import {
    protectedWorkspaceDataPath,
    workspaceDataRelativePath,
    type WorkspaceProfile,
} from '../../../src/core/workspace/workspace-profile-path.ts';
import {
    resolveWorkspaceSourcePath,
    workspaceSourceListText,
} from '../../../src/ai/core/ai-workspace-sources.ts';
import {decidePermission, evaluatePermissionRules} from '../../../src/ai/security/ai-permissions.ts';
import {
    appDataAccessVerdict,
    readRootCoversAny,
    userNamedPath,
} from '../../../src/ai/security/ai-read-roots.ts';
import {mainRootWriteVerdict} from '../../../src/ai/tools/ai-worktree.ts';

const MAJOR = 'D:/code/skjy-web';
const API = 'E:/services/skjy-backend';
const APPDIR = 'C:/Users/x/AppData/Roaming/DataLens';
// 外置存储：工作区数据根落在应用数据目录下（<app>/workspaces/<id>/.cadt）。
const DATA_ROOT = APPDIR + '/workspaces/ws-1/.cadt';
const SCOPES = ['read', 'edit', 'auto', 'full'] as const;
type Scope = typeof SCOPES[number];

const profile: WorkspaceProfile = {
    id: 'ws-1', revision: 1, name: '商城联调', icon: 'folder', color: 'blue', major: 'r-web',
    retiredAliases: [],
    roots: [
        {id: 'r-web', alias: 'web', path: MAJOR},
        {id: 'r-api', alias: 'api', path: API},
    ],
};

publishWorkspaceProfiles([profile]);

function inside(root: string, path: string): boolean {
    const base = root.replace(/\/+$/, '').toLowerCase();
    const target = path.replace(/\/+$/, '').toLowerCase();
    return target === base || target.startsWith(base + '/');
}

/** 宿主读闸的等价判定（口径与 ai-panel 的 resolveReadPathWithApproval 一致）。 */
function readOutcome(scope: Scope, abs: string, opts: {named?: boolean; covered?: boolean} = {}): string {
    const own = inside(DATA_ROOT, abs);
    // 工作区自己的数据目录：按工作区范围对待（宿主精确豁免这一个目录，不放开整个应用数据目录）。
    const app = own ? {verdict: 'pass', reason: null} : appDataAccessVerdict(scope, abs, APPDIR, 'read');
    if (app.verdict === 'deny') return 'deny';
    if (own) return 'allow';
    if (inside(MAJOR, abs)) return 'allow';
    if (opts.named || opts.covered) return 'allow';
    if (app.verdict === 'ask') return 'ask';
    return decidePermission({
        scope, kind: 'read', rules: null, subject: abs,
        sessionAllow: false,
    }).decision;
}

/** 写档的最终裁决：工作区外写入任何非 full 档都转人工（读授权不升级为写授权）。 */
function decideWrite(scope: Scope, abs: string, outOfWorkspace: boolean, approved?: boolean): string {
    if (approved) return 'allow';
    return decidePermission({
        scope, kind: 'write', rules: null, subject: abs, sessionAllow: false,
        outOfWorkspace,
    }).decision;
}

/** 宿主写闸的等价判定（写侧没有「读根授权」通道：读授权不升级为写授权）。 */
function writeOutcome(scope: Scope, abs: string, opts: {approved?: boolean} = {}): string {
    const own = inside(DATA_ROOT, abs);
    // 工作区自己的数据目录：按工作区范围对待（宿主精确豁免这一个目录）。
    const app = own ? {verdict: 'pass', reason: null} : appDataAccessVerdict(scope, abs, APPDIR, 'write');
    if (app.verdict === 'deny') return 'deny';
    if (app.verdict === 'ask') return 'ask';
    const inScope = own || inside(MAJOR, abs);
    return decideWrite(scope, abs, !inScope, opts.approved);
}

test('限定路径解析到附加目录的真实目标；同名的主目录文件不被命中', () => {
    const hit = resolveWorkspaceSourcePath(MAJOR, 'api::src/config.json', 'file');
    assert.equal(hit.code, 'OK');
    assert.equal(hit.absolutePath, API + '/src/config.json');
    assert.equal(hit.isMajor, false);
    assert.equal(hit.displayPath, 'api::src/config.json');
    // 主目录下的同名文件是另一个目标。
    const majorHit = resolveWorkspaceSourcePath(MAJOR, 'web::src/config.json', 'file');
    assert.equal(majorHit.absolutePath, MAJOR + '/src/config.json');
    assert.equal(majorHit.isMajor, true);
});

test('矩阵：限定路径与同一绝对路径的授权结论一致（别名不放宽授权）', () => {
    const resolved = resolveWorkspaceSourcePath(MAJOR, 'api::src/config.json', 'file');
    assert.equal(resolved.code, 'OK');
    const abs = resolved.absolutePath as string;
    const majorHit = resolveWorkspaceSourcePath(MAJOR, 'web::src/config.json', 'file');
    assert.equal(majorHit.code, 'OK');
    assert.notEqual(majorHit.absolutePath, abs, '同名文件必须落在各自的根下');
    // 主目录内的那份在范围内（直接放行），附加目录的那份在范围外（要转人工）——
    // 说明判定跟着**真实目标**走，而不是跟着别名一刀切。
    assert.equal(readOutcome('read', majorHit.absolutePath as string), 'allow');
    assert.equal(readOutcome('read', abs), 'ask');
    for (const scope of SCOPES) {
        // 附加目录在范围根之外：授权结论与「工作区外普通目录」完全一致（别名不放宽）。
        assert.equal(readOutcome(scope, abs), readOutcome(scope, 'D:/other/x.ts'), '读 · ' + scope);
        assert.equal(writeOutcome(scope, abs), writeOutcome(scope, 'D:/other/x.ts'), '写 · ' + scope);
    }
});

test('矩阵：主目录 / 附加目录 / 工作区外 / 已批准 / 未批准 / 应用数据 / 外置数据目录', () => {
    const rows: {label: string; path: string; read: Record<Scope, string>; write: Record<Scope, string>}[] = [
        {
            label: '主目录内文件', path: MAJOR + '/src/a.ts',
            read: {read: 'allow', edit: 'allow', auto: 'allow', full: 'allow'},
            write: {read: 'ask', edit: 'ask', auto: 'allow', full: 'allow'},
        },
        {
            label: '附加目录文件', path: API + '/src/a.ts',
            read: {read: 'ask', edit: 'ask', auto: 'allow', full: 'allow'},
            write: {read: 'ask', edit: 'ask', auto: 'ask', full: 'allow'},
        },
        {
            label: '工作区外普通目录', path: 'D:/other/x.ts',
            read: {read: 'ask', edit: 'ask', auto: 'allow', full: 'allow'},
            write: {read: 'ask', edit: 'ask', auto: 'ask', full: 'allow'},
        },
        {
            label: '敏感应用数据目录', path: APPDIR + '/ai-config.json',
            read: {read: 'deny', edit: 'ask', auto: 'ask', full: 'allow'},
            write: {read: 'deny', edit: 'ask', auto: 'ask', full: 'allow'},
        },
        {
            label: '外置工作区数据目录', path: DATA_ROOT + '/memory/MEMORY.md',
            read: {read: 'allow', edit: 'allow', auto: 'allow', full: 'allow'},
            write: {read: 'ask', edit: 'ask', auto: 'allow', full: 'allow'},
        },
    ];
    for (const row of rows) {
        for (const scope of SCOPES) {
            assert.equal(readOutcome(scope, row.path), row.read[scope], row.label + ' · 读 · ' + scope);
            assert.equal(writeOutcome(scope, row.path), row.write[scope], row.label + ' · 写 · ' + scope);
        }
    }
});

test('已批准读根在所有档位放行读，但不升级为写授权', () => {
    const path = 'D:/approved/x.ts';
    for (const scope of SCOPES) {
        assert.equal(readOutcome(scope, path, {covered: true}), 'allow', scope);
    }
    // 写侧没有读根通道：即便读已批准，写仍按档位走（工作区外写入一律转人工）。
    assert.equal(writeOutcome('auto', path), 'ask');
    assert.equal(writeOutcome('edit', path), 'ask');
    // 只有写侧自己的审批记住（approved）才免卡。
    assert.equal(writeOutcome('auto', path, {approved: true}), 'allow');
});

test('会话读根不扩大到别的范围（别的目录、别的工作区数据都不覆盖）', () => {
    const roots = ['D:/approved'];
    assert.equal(readRootCoversAny(roots, 'D:/approved/deep/x.ts'), true);
    assert.equal(readRootCoversAny(roots, 'D:/approved-other/x.ts'), false);
    assert.equal(readRootCoversAny(roots, API + '/src/a.ts'), false);
    assert.equal(readRootCoversAny(roots, DATA_ROOT + '/memory/MEMORY.md'), false);
    // 旧工作区的数据根不覆盖新工作区的数据目录。
    assert.equal(workspaceDataRelativePath(APPDIR + '/workspaces/ws-2/.cadt/memory/MEMORY.md', DATA_ROOT), '');
});

test('系统清单不构成用户点名授权', () => {
    const list = workspaceSourceListText(profile);
    assert.match(list, /api/, '清单里会出现附加目录的短名');
    assert.match(list, /not an authorization/, '清单必须自述「可见不等于授权」');
    // 用户只在消息里写了限定路径，没有点名真实绝对路径 → 不算点名。
    const session: any = {messages: [{role: 'user', content: '帮我看看 api::src/config.json'}]};
    assert.equal(userNamedPath(session, API + '/src/config.json'), false);
    // 用户直接写了绝对路径 → 算点名。
    const named: any = {messages: [{role: 'user', content: '看看 ' + API + '/src/config.json'}]};
    assert.equal(userNamedPath(named, API + '/src/config.json'), true);
});

test('隔离工作树只放行自己的隔离范围与临时产物区', () => {
    const wt = {name: 'wt-1', path: DATA_ROOT + '/worktree/wt-1'};
    const other = {name: 'wt-2', path: DATA_ROOT + '/worktree/wt-2'};
    // 主根只读：改动必须写在自己的隔离前缀下。
    assert.equal(mainRootWriteVerdict(wt, 'src/a.ts').verdict, 'deny');
    assert.equal(mainRootWriteVerdict(wt, '.cadt/worktree/wt-1/src/a.ts').verdict, 'allow');
    // 临时产物区仍然放行（写进工作区数据目录的 tmp/）。
    assert.equal(mainRootWriteVerdict(wt, '.cadt/tmp/log.txt').verdict, 'allow');
    // 另一个隔离区不属于本会话。
    assert.equal(mainRootWriteVerdict(other, '.cadt/worktree/wt-1/src/a.ts').verdict, 'deny');
    // 记忆与权限规则不在豁免范围里（豁免必须精确到 tmp/ 前缀）。
    assert.equal(mainRootWriteVerdict(wt, '.cadt/memory/MEMORY.md').verdict, 'deny');
    assert.equal(mainRootWriteVerdict(wt, '.cadt/permissions.json').verdict, 'deny');
});

test('项目 deny 规则压过所有档位（含完全权限）', () => {
    const rules = {write: {allow: [], ask: [], deny: ['.cadt/permissions.json']}} as any;
    const hit = evaluatePermissionRules(rules, 'write', '.cadt/permissions.json');
    assert.equal(hit.decision, 'deny');
    for (const scope of SCOPES) {
        const decision = decidePermission({
            scope, kind: 'write', rules, subject: '.cadt/permissions.json', sessionAllow: false,
        });
        assert.equal(decision.decision, 'deny', scope + ' 档不得绕过项目 deny 规则');
    }
});
test('工作区数据根豁免不放开专用通道：permissions.json / 认知卷仍拒绝普通写入', () => {
    assert.match(protectedWorkspaceDataPath('.cadt/permissions.json'), /专用权限通道/);
    assert.match(protectedWorkspaceDataPath('.cadt/.permissions.lock'), /专用权限通道/);
    assert.match(protectedWorkspaceDataPath('.cadt/cognition'), /专用认知工具/);
    assert.match(protectedWorkspaceDataPath('.cadt/cognition/code.txt'), /专用认知工具/);
    assert.match(protectedWorkspaceDataPath('.cadt/cognition.lock'), /专用认知工具/);
    // 临时产物、记忆、计划等仍按原数据根规则处理（不被误拦）。
    assert.equal(protectedWorkspaceDataPath('.cadt/tmp/x.log'), '');
    assert.equal(protectedWorkspaceDataPath('.cadt/memory/MEMORY.md'), '');
    assert.equal(protectedWorkspaceDataPath('src/a.ts'), '');
    // 其他工作区的同名文件不在本工作区数据根内，不会被本工作区豁免。
    assert.equal(workspaceDataRelativePath(APPDIR + '/workspaces/ws-2/.cadt/tmp/x', DATA_ROOT), '');
});
