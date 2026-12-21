// frontend/test/ai/ai-qualified-paths.test.ts：多源工作区「限定路径往返」的端到端用例。
//
// 覆盖方案 §4.2–§4.6 的往返契约：
//   · glob 输出的限定名（api::src/config.json）回填给读/写工具时命中**附加目录**的真实文件；
//   · 主目录的同名文件既不被误读也不被误写；
//   · 审批卡 / 写前备份绑定真实目标；
//   · 引用回填、成员移除后的失效、历史恢复不指向别的文件；
//   · 去掉前缀不会把限定引用回退到主目录；群聊没有绑定时明确拒绝。
//
// 测试纪律：不往 stdout 写纯文本（node --test 的结果帧会被打乱）；
// 自动化测试只在系统临时目录里造隔离工作区（Node 的 TestContext 没有 TempDir，
// 沿用本仓既有的 mkdtempSync + t.after 清理写法），绝不碰真实工作区。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {publishWorkspaceProfiles} from '../../src/core/workspace/workspace-profile-registry.ts';
import type {WorkspaceProfile} from '../../src/core/workspace/workspace-profile-path.ts';
import {
    resolveWorkspacePathBinding,
    resolveWorkspacePathBindingInProfile,
    workspaceMemberLabel,
    workspaceMemberOf,
    workspaceScanPrefix,
} from '../../src/ai/core/ai-workspace-paths.ts';
import {resolveWorkspaceSourcePath} from '../../src/ai/core/ai-workspace-sources.ts';
import {resolveWithinRoot} from '../../src/ai/tools/ai-file-tools.ts';
import {toolFileOpenTarget} from '../../src/ai/tools/ai-tool-cards.ts';
import {parseQualifiedFileRef} from '../../src/ai/tools/ai-file-ref-enhance.ts';
import {createAIWriteExec} from '../../src/ai/tools/ai-write-exec.ts';
import {createFileWriteToolHandlers} from '../../src/ai/tools/bundles/file-write-bundle.ts';
import {aiRelPath} from '../../src/ai/panel/pure-imports.ts';

const WEB_CONFIG = '{"where":"web","port":8080}';
const API_CONFIG = '{"where":"api","port":9090}';

/** 隔离临时目录（用完即删，测试不落任何真实工作区）。 */
function makeTempDir(t: any): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cadt-qualified-'));
    if (t && typeof t.after === 'function') {
        t.after(() => {
            try { fs.rmSync(dir, {recursive: true, force: true}); } catch { /* 忽略原因：清理失败不该让用例变红 */ }
        });
    }
    return dir;
}

/** 建一个真实的多源工作区：web（主目录）与 api（附加目录），各有同名 src/config.json。 */
function setupWorkspace(t: any) {
    const base = makeTempDir(t);
    const web = path.join(base, 'web');
    const api = path.join(base, 'api');
    fs.mkdirSync(path.join(web, 'src'), {recursive: true});
    fs.mkdirSync(path.join(api, 'src'), {recursive: true});
    fs.writeFileSync(path.join(web, 'src', 'config.json'), WEB_CONFIG);
    fs.writeFileSync(path.join(web, 'src', 'only-web.json'), '{"where":"web-only"}');
    fs.writeFileSync(path.join(api, 'src', 'config.json'), API_CONFIG);
    fs.writeFileSync(path.join(api, 'src', 'only-api.json'), '{"where":"api-only"}');
    const profile: WorkspaceProfile = {
        id: 'ws-qualified', revision: 1, name: '联调工作区', icon: 'folder', color: 'blue',
        major: 'r1', retiredAliases: [],
        roots: [
            {id: 'r1', alias: 'web', path: web},
            {id: 'r2', alias: 'api', path: api},
        ],
    };
    publishWorkspaceProfiles([profile]);
    return {base, web, api, profile};
}

/** 路径统一成正斜杠（解析层与反查层都用这一套形态）。 */
function slash(value: string): string {
    return String(value).replace(/\\/g, '/');
}

test('glob 输出的限定名回填后命中附加目录的真实文件，主目录同名文件不被误读', (t) => {
    const ws = setupWorkspace(t);
    // Go 侧 FindFiles 返回相对扫描起点的路径；工具层再拼回限定前缀。
    const startAbs = slash(path.join(ws.api, 'src'));
    const prefix = workspaceScanPrefix(ws.web, startAbs);
    assert.equal(prefix, 'api::src/');
    const globLines = ['config.json', 'only-api.json'].map(rel => prefix + rel);
    assert.deepEqual(globLines, ['api::src/config.json', 'api::src/only-api.json']);

    for (const line of globLines) {
        const resolved = resolveWorkspacePathBinding(ws.web, line, 'file');
        assert.equal(resolved.code, 'OK');
        if (resolved.code !== 'OK') return;
        // 真实目标必须落在附加目录，且不是主目录的同名文件
        assert.ok(resolved.binding.absolutePath.startsWith(slash(ws.api) + '/'), '必须落在附加目录：' + resolved.binding.absolutePath);
        assert.ok(!resolved.binding.absolutePath.startsWith(slash(ws.web) + '/'), '不得落在主目录：' + resolved.binding.absolutePath);
        // 真的读到附加目录那份内容（不是主目录的同名文件）
        const text = fs.readFileSync(resolved.binding.absolutePath, 'utf8');
        assert.match(text, /"where":"api/);
    }
    // 主目录的同名文件原封不动
    assert.equal(fs.readFileSync(path.join(ws.web, 'src', 'config.json'), 'utf8'), WEB_CONFIG);
    // 附加目录独有文件主目录没有：限定名不会误指主目录
    const onlyApi = resolveWorkspacePathBinding(ws.web, 'api::src/only-api.json', 'file');
    assert.equal(onlyApi.code, 'OK');
    if (onlyApi.code === 'OK') {
        assert.ok(!fs.existsSync(path.join(ws.web, 'src', 'only-api.json')));
        assert.match(fs.readFileSync(onlyApi.binding.absolutePath, 'utf8'), /"where":"api-only"/);
    }
});

test('绝对路径反查限定名：附加目录带短名，主目录与工作区外保持旧显示', (t) => {
    const ws = setupWorkspace(t);
    const apiAbs = slash(path.join(ws.api, 'src', 'config.json'));
    const webAbs = slash(path.join(ws.web, 'src', 'config.json'));
    assert.equal(workspaceMemberLabel(ws.web, apiAbs), 'api::src/config.json');
    assert.equal(workspaceMemberLabel(ws.web, webAbs), '', '主目录不显示短名前缀（旧显示逐字不变）');
    assert.equal(workspaceMemberLabel(ws.base, apiAbs), '', '工作区外的路径没有限定名');
    const hit = workspaceMemberOf(ws.web, apiAbs);
    assert.equal(hit?.alias, 'api');
    assert.equal(hit?.isMajor, false);
    // 主目录扫描起点 → 工作区相对前缀；附加目录扫描起点 → 限定前缀
    assert.equal(workspaceScanPrefix(ws.web, slash(path.join(ws.web, 'src'))), 'src/');
    assert.equal(workspaceScanPrefix(ws.web, slash(ws.web)), '');
});

test('写侧命中附加目录真实文件：主目录同名文件不变，审批卡来源与写前备份都指向真实目标', async (t) => {
    const ws = setupWorkspace(t);
    const apiAbs = slash(path.join(ws.api, 'src', 'config.json'));
    const changes: any[] = [];

    // 真实写管线（applyWorkspaceWrite）：落盘写到磁盘，审批对象记录显示名与真实路径。
    const writeExec = createAIWriteExec({
        scopeOf: () => 'edit',
        isFileDirty: () => false,
        isAutoWriteRisky: () => false,
        projectRules: async () => ({}),
        toolHalted: () => false,
        relPathOf: (root: string, target: string) => aiRelPath(root, target),
        scopeRootOf: () => ws.web,
        ruleSubject: (rel: string) => rel,
        normalizeWorktree: () => null,
        mainRootWriteVerdict: () => ({verdict: 'pass'}),
        logPermission: () => {},
        refreshTool: () => {},
        evaluateRules: () => ({decision: 'allow', rule: ''}),
        subWriteVerdict: () => ({verdict: 'allow'}),
        decidePermission: () => ({decision: 'allow', source: 'auto', rule: ''}),
        isPathApproved: () => false,
        persistApproval: () => {},
        requestApproval: async () => ({approved: true}),
        orchestration: () => null,
        backend: () => ({
            SaveFileChecked: async (target: string, content: string) => {
                fs.writeFileSync(target, content);
                return {};
            },
        }),
        recordWrite: () => {},
        recordChange: (_session: any, info: any) => { changes.push(info); },
        notifyFileChanged: () => {},
    } as any);

    const toolMessage: any = {status: 'running', content: ''};
    const receipt = await writeExec.applyWorkspaceWrite({id: 's1'} as any, toolMessage, {
        tool: 'edit_file', path: apiAbs, relPath: apiAbs,
        content: '{"where":"api","port":9091}', added: 1, removed: 1, newFile: false,
    } as any);

    // 落盘真的改了附加目录那份文件
    assert.match(fs.readFileSync(path.join(ws.api, 'src', 'config.json'), 'utf8'), /9091/);
    // 主目录的同名文件一个字节都没动
    assert.equal(fs.readFileSync(path.join(ws.web, 'src', 'config.json'), 'utf8'), WEB_CONFIG);
    // 审批对象：显示名是限定名，真实路径是附加目录里的那个
    assert.equal(toolMessage.approval.relPath, 'api::src/config.json');
    assert.equal(toolMessage.approval.path, apiAbs);
    // 回执给模型的也是可回填的限定名
    assert.match(receipt, /api::src\/config\.json/);
    assert.equal(changes.length, 1);
});

test('写前备份绑定实际目标（绝对路径指向附加目录里的真实文件）', async (t) => {
    const ws = setupWorkspace(t);
    const apiAbs = slash(path.join(ws.api, 'src', 'config.json'));
    const backups: any[] = [];
    const handlers = createFileWriteToolHandlers({
        fs: {
            // 解析走真实内核：限定名 → 附加目录真实目标
            resolveWritePath: async (raw: string) => {
                const resolved = resolveWorkspacePathBinding(ws.web, raw, 'file');
                assert.equal(resolved.code, 'OK');
                if (resolved.code !== 'OK') throw new Error('解析失败');
                return {path: resolved.binding.absolutePath, outOfWorkspace: true};
            },
            relPath: (root: string, target: string) => aiRelPath(root, target),
            writeLimit: 256 * 1024,
            readOptional: async (target: string) => {
                const exists = fs.existsSync(target);
                return {
                    exists,
                    text: exists ? fs.readFileSync(target, 'utf8') : '',
                    data: {mtime: '', eol: '\n', hasBom: false, enc: 'utf-8'},
                };
            },
            scopeRoot: () => ws.web,
        },
        wipeguard: () => ({
            backupWrite: async (info: any) => { backups.push(info); },
        }),
        ops: {
            applyWrite: async () => '已应用更改',
            applyDelete: async () => 'ok',
            resolveDeleteEntry: async () => ({}),
            deletePathsLimit: 20,
        },
    } as any);

    const ctx: any = {session: {id: 's1'}, toolMessage: {}};
    await handlers.edit_file({
        path: 'api::src/config.json',
        oldString: '"port":9090',
        newString: '"port":9091',
    }, ctx);

    assert.equal(backups.length, 1);
    assert.equal(backups[0].absPath, apiAbs, '备份必须绑定真实目标');
    assert.ok(fs.existsSync(backups[0].absPath));
    // 主目录的同名文件没有被备份、也没有被改
    assert.equal(fs.readFileSync(path.join(ws.web, 'src', 'config.json'), 'utf8'), WEB_CONFIG);
});

test('引用回填：限定引用在成员移除后明确失效，不静默改指主目录', (t) => {
    const ws = setupWorkspace(t);
    assert.equal(resolveWorkspaceSourcePath(ws.web, 'api::src/config.json', 'file').code, 'OK');

    // 成员被移除（快照修订号变化）
    publishWorkspaceProfiles([{...ws.profile, revision: 2, roots: [ws.profile.roots[0]]}]);
    const gone = resolveWorkspaceSourcePath(ws.web, 'api::src/config.json', 'file');
    assert.equal(gone.code, 'REJECTED');
    assert.match(gone.message || '', /找不到该源文件夹/);
    // 反查也不再给限定名（不指回主目录）
    assert.equal(workspaceMemberLabel(ws.web, slash(path.join(ws.api, 'src', 'config.json'))), '');
    // 未知短名同样明确拒绝，不回落主目录
    const unknown = resolveWorkspaceSourcePath(ws.web, 'missing::src/config.json', 'file');
    assert.equal(unknown.code, 'REJECTED');
});

test('历史恢复：文件链接跳到同一个真实目标，成员移除后不给链接而不是指回主目录', (t) => {
    const ws = setupWorkspace(t);
    const apiAbs = slash(path.join(ws.api, 'src', 'config.json'));
    const message: any = {
        name: 'read_file',
        arguments: JSON.stringify({path: 'api::src/config.json'}),
    };
    const info: any = {primary: 'config.json', dir: 'api::src'};

    // 执行时记录了目标 → 历史恢复指向同一个文件
    const recorded = toolFileOpenTarget({...message, targetPath: apiAbs}, info, ws.web);
    assert.equal(recorded, apiAbs);
    // 没有记录目标时，限定参数也要解析到真实目标（不能拼成主目录路径）
    const resolved = toolFileOpenTarget(message, info, ws.web);
    assert.equal(resolved, apiAbs);
    assert.ok(!resolved.startsWith(slash(ws.web) + '/'));

    // 成员移除后：不给链接，绝不指回主目录的同名文件
    publishWorkspaceProfiles([{...ws.profile, revision: 3, roots: [ws.profile.roots[0]]}]);
    const afterRemoval = toolFileOpenTarget(message, info, ws.web);
    assert.equal(afterRemoval, '');
    // 执行时记录过的目标仍然指向同一个文件（历史不改指）
    assert.equal(toolFileOpenTarget({...message, targetPath: apiAbs}, info, ws.web), apiAbs);
});

test('群聊限定路径：没有明确绑定就拒绝；有绑定且在允许的能力快照内才放行', (t) => {
    const ws = setupWorkspace(t);
    const apiAbs = slash(path.join(ws.api, 'src', 'config.json'));

    // 没有绑定 → 明确拒绝，不回落主目录
    const noBinding = resolveWithinRoot(ws.web, 'api::src/config.json');
    assert.equal(noBinding.ok, false);
    assert.match(noBinding.error || '', /不会改用主目录/);

    // 有绑定但别名不在允许的能力快照内 → 仍拒绝
    const notAllowed = resolveWithinRoot(ws.web, 'api::src/config.json', {
        profile: ws.profile, allowedAliases: ['web'],
    });
    assert.equal(notAllowed.ok, false);
    assert.match(notAllowed.error || '', /能力快照/);

    // 有绑定且允许 → 解析到附加目录的真实目标
    const allowed = resolveWithinRoot(ws.web, 'api::src/config.json', {
        profile: ws.profile, allowedAliases: ['api'],
    });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.path, apiAbs);

    // 绑定自带的快照为准：即便全局索引里是另一份配置，也按绑定的这份解析
    const otherProfile: WorkspaceProfile = {
        ...ws.profile,
        id: 'ws-other', revision: 9,
        roots: [
            {id: 'r1', alias: 'web', path: ws.web},
            {id: 'r9', alias: 'api', path: path.join(ws.base, 'other-api')},
        ],
    };
    const bound = resolveWorkspacePathBindingInProfile(otherProfile, 'api::src/config.json', 'file');
    assert.equal(bound.code, 'OK');
    if (bound.code === 'OK') {
        assert.ok(bound.binding.absolutePath.includes('other-api'));
    }
});

test('限定路径引用能被识别成文件引用（行/列后缀同口径）', () => {
    const ref = parseQualifiedFileRef('api::src/config.json');
    assert.equal(ref?.path, 'api::src/config.json');
    assert.equal(ref?.line, 0);
    const withLine = parseQualifiedFileRef('api::src/config.json:42');
    assert.equal(withLine?.path, 'api::src/config.json');
    assert.equal(withLine?.line, 42);
    const withCol = parseQualifiedFileRef('api::src/config.json:42:8');
    assert.equal(withCol?.col, 8);
    // 不是限定形状 → 不认
    assert.equal(parseQualifiedFileRef('src/config.json'), null);
});

test('单根工作区逐字保持旧行为：没有限定名、没有前缀', (t) => {
    const base = makeTempDir(t);
    const solo = path.join(base, 'solo');
    fs.mkdirSync(solo, {recursive: true});
    publishWorkspaceProfiles([]);
    // 普通相对路径仍旧走原语义
    assert.equal(resolveWorkspaceSourcePath(solo, 'src/x.json', 'file').code, 'LEGACY');
    // 限定路径明确拒绝（当前工作区没有多源配置）
    assert.equal(resolveWorkspaceSourcePath(solo, 'api::src/x.json', 'file').code, 'REJECTED');
    // 显示与前缀一律为空 → 调用方保留旧形态
    assert.equal(workspaceMemberLabel(solo, slash(path.join(solo, 'a.json'))), '');
    assert.equal(workspaceScanPrefix(solo, slash(solo)), '');
});

test('群成员工具端到端：glob 返回 api:: 限定名，回填 read_file 命中附加目录而非主目录', async (t) => {
    const ws = setupWorkspace(t);
    const {createAIGroupMemberTools} = await import('../../src/ai/group/ai-group-member-tools.ts');
    const seen: string[] = [];
    const tools = createAIGroupMemberTools({
        backend: () => ({
            FindFiles: async (root: string, _pattern: string) => {
                seen.push(slash(root));
                return {files: [{path: 'config.json', size: 20}]};
            },
            ReadDir: async () => ({entries: []}),
            ReadDirTree: async () => ({root: {children: []}, depth: 1}),
            SearchWorkspaceAdvanced: async () => ({hits: []}),
        }) as any,
        resolveWithinRoot: (root, rel, binding) => resolveWithinRoot(root, rel, binding),
        appDataAccessVerdict: () => ({verdict: 'pass'}),
        appDataDir: async () => slash(path.join(ws.base, ' app-data')),
        readTextFile: async (target: string) => {
            const text = fs.readFileSync(target, 'utf8');
            return {text, data: {size: text.length}};
        },
        missingFileHint: async () => '',
        readWindowOf: (text: string) => ({text, startLine: 1, endLine: 1, totalLines: 1}),
        normalizeReadWindow: () => ({}),
        dirTreeLines: () => [],
        humanSizeBytes: (n: number) => String(n) + 'B',
        normalizeSearchOptions: () => ({regex: false, wholeWord: false, pattern: '', excludePattern: '', outputMode: 'content', context: 0, offset: 0, limit: 50, includeIgnored: false}),
        filterSearchResult: (result: any) => ({result, note: ''}),
        globMatchPath: () => true,
        formatSearchAnswer: () => '',
        normalizePath: (p: string) => slash(p),
    } as any);

    const globOut = await tools.execMemberTool('glob', JSON.stringify({path: 'api::src', pattern: '**/*.json'}), ws.web);
    assert.equal(seen[0], slash(path.join(ws.api, 'src')), '扫描起点必须在附加目录');
    assert.match(globOut, /api::src\/config\.json/, '返回限定名供回填');
    const qualified = /api::src\/config\.json/.exec(globOut)![0];

    const readOut = await tools.execMemberTool('read_file', JSON.stringify({path: qualified}), ws.web);
    assert.match(readOut, /"where":"api"/, '必须读到附加目录文件');
    assert.doesNotMatch(readOut, /"where":"web"/, '不得误读主目录同名文件');

    // 群聊工作区没有对应多源配置（未明确绑定）→ 限定路径必须拒绝，不回落主目录。
    const unbound = await tools.execMemberTool('glob', JSON.stringify({path: 'api::src', pattern: '**/*.json'}), ws.base);
    assert.match(unbound, /未绑定多源工作区/);
});
