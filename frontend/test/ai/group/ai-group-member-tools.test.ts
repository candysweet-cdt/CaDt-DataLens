// ai-group-member-tools.test.ts —— 群聊成员只读工具的执行体。
//
// 第二阶段切口：这 130 行原来与主代理的 executeToolInner 同处一个文件，
// 改成员工具时很容易误碰主链。搬出来之后四道边界可以各自跑：
//   ① 白名单只有四个只读工具，其余明确拒绝并说「不要重试」；
//   ② 路径一律限制在群工作区（resolveWithinRoot 拒绝就原样返回它的文案）；
//   ③ 应用数据目录额外拦截（扫描类工具多一层 scanRoot）；
//   ④ 任何异常都转成文案（成员工具失败不能让整轮讨论崩掉）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {GROUP_MEMBER_TOOLS, createAIGroupMemberTools} from '../../../src/ai/group/ai-group-member-tools.ts';

function makeEnv(over: any = {}) {
    const calls = [];
    const backend = {
        ReadDir: async (path, max) => { calls.push('ReadDir:' + path); return {entries: [{name: 'a.txt', isDir: false, size: 12}, {name: 'sub', isDir: true}], truncated: false}; },
        ReadDirTree: async (path, depth) => { calls.push('ReadDirTree:' + path + ':' + depth); return {depth, root: {children: [{name: 'a.txt'}]}, truncated: false}; },
        FindFiles: async (path, pattern, max) => { calls.push('FindFiles:' + pattern + ':' + max); return {files: [{path: 'a.txt', size: 12}], truncated: false}; },
        SearchWorkspaceAdvanced: async (root, query, opts) => { calls.push('Adv:' + query); return {hits: []}; },
        ...(over.backendExtra || {}),
    };
    const deps = {
        backend: () => backend,
        resolveWithinRoot: (root, rel) => {
            if (rel.includes('..')) return {ok: false, error: '路径越出工作区：' + rel};
            // 模仿真实实现：'.' 归一到根本身（真实的那份会做路径规范化）
            const clean = String(rel == null ? '' : rel).replace(/^\.\/?/, '');
            return {ok: true, path: clean ? root + '/' + clean : root};
        },
        appDataAccessVerdict: (kind, path, appDir, scope, opts) => {
            calls.push('deny:' + path + (opts && opts.scanRoot ? ':scan' : ''));
            return {verdict: String(path).includes('appdata') ? 'deny' : 'pass'};
        },
        appDataDir: async () => 'D:/appdata',
        readTextFile: async (path) => {
            calls.push('read:' + path);
            if (path.includes('missing')) { const e = new Error('ENOENT'); throw e; }
            return {text: 'line1\nline2\nline3', data: {size: 18}};
        },
        missingFileHint: async () => '',
        readWindowOf: (text, win) => ({
            text,
            startLine: win.mode === 'chars' ? 1 : win.startLine,
            endLine: win.mode === 'chars' ? 3 : (win.endLine ?? 3),
            totalLines: 3,
            hint: '',
        }),
        normalizeReadWindow: (input) => ({startLine: input.startLine || 1}),
        dirTreeLines: (children) => (children || []).map((c) => '└ ' + c.name),
        humanSizeBytes: (size) => size + ' B',
        normalizeSearchOptions: (input) => ({regex: false, wholeWord: false, pattern: input.pattern || '', excludePattern: '', outputMode: 'content', context: 0, offset: 0, limit: 50}),
        filterSearchResult: (result) => ({result, note: 'note'}),
        globMatchPath: () => true,
        formatSearchAnswer: (result, opts, ctx) => 'search:' + ctx.query + ':' + ctx.rootNorm,
        normalizePath: (p) => String(p).replace(/\\/g, '/'),
        ...over,
    };
    return {deps, calls, backend};
}

const WS = 'D:/ws';

test('白名单常量与实际拒绝文案同源', async () => {
    assert.deepEqual(GROUP_MEMBER_TOOLS, ['read_file', 'list_dir', 'search_text', 'glob']);
    const {deps} = makeEnv();
    const mod = createAIGroupMemberTools(deps);
    const out = await mod.execMemberTool('write_file', '{}', WS);
    assert.match(out, /不在群成员只读工具清单内（read_file \/ list_dir \/ search_text \/ glob）；不要重试。/);
});

test('非法 JSON：原样告知且不调任何后端', async () => {
    const {deps, calls} = makeEnv();
    const mod = createAIGroupMemberTools(deps);
    const out = await mod.execMemberTool('read_file', '{bad json', WS);
    assert.match(out, /工具参数不是合法 JSON/);
    assert.deepEqual(calls, []);
});

test('路径越界：原样返回 resolveWithinRoot 的文案，不碰后端', async () => {
    const {deps, calls} = makeEnv();
    const mod = createAIGroupMemberTools(deps);
    for (const name of ['read_file', 'list_dir', 'search_text', 'glob']) {
        const args = name === 'search_text' ? '{"query":"x","path":"../etc"}'
            : name === 'glob' ? '{"pattern":"*.md","path":"../etc"}'
                : '{"path":"../etc"}';
        const out = await mod.execMemberTool(name, args, WS);
        assert.match(out, /路径越出工作区/, name + ' 要拦越界');
    }
    assert.equal(calls.some((c) => c.startsWith('read:') || c.startsWith('ReadDir')), false, '越界不触达文件系统');
});

test('read_file：读窗口 + 文件头（字节数 / 行范围）', async () => {
    const {deps, calls} = makeEnv();
    const mod = createAIGroupMemberTools(deps);
    const out = await mod.execMemberTool('read_file', '{"path":"a.txt"}', WS);
    assert.ok(calls.includes('read:D:/ws/a.txt'));
    assert.match(out, /^文件：a\.txt（18 字节，行 1-3，共 3 行）/);
    assert.match(out, /line1\nline2\nline3/);
});

test('read_file：非法读窗口在磁盘读取前拒绝，合法窗口共用同一解析结果', async () => {
    const {deps, calls} = makeEnv();
    const mod = createAIGroupMemberTools(deps);
    const out = await mod.execMemberTool('read_file',
        '{"path":"a.txt","startLine":1,"offset":5,"limit":40}', WS);
    assert.match(out, /code=READ_WINDOW_CONFLICT/);
    assert.match(out, /path\/to\/file/);
    assert.equal(calls.some((c) => c.startsWith('read:')), false, '非法窗口不能触发文件读取');
});

test('read_file：文件不存在时给可行动提示；没有提示则回原始错误', async () => {
    const env = makeEnv({missingFileHint: async () => '同名文件在 src/a.txt'});
    const mod = createAIGroupMemberTools(env.deps);
    const out = await mod.execMemberTool('read_file', '{"path":"missing.txt"}', WS);
    assert.equal(out, '同名文件在 src/a.txt');

    const env2 = makeEnv({missingFileHint: async () => ''});
    const out2 = await createAIGroupMemberTools(env2.deps).execMemberTool('read_file', '{"path":"missing.txt"}', WS);
    assert.match(out2, /文件读取失败：ENOENT/);
});

test('应用数据目录：单层与递归扫描各自拦截', async () => {
    const {deps, calls} = makeEnv({
        resolveWithinRoot: (root, rel) => ({ok: true, path: rel}),
    });
    const mod = createAIGroupMemberTools(deps);
    assert.match(await mod.execMemberTool('read_file', '{"path":"appdata/x"}', WS), /路径位于应用数据目录/);
    assert.match(await mod.execMemberTool('list_dir', '{"path":"appdata","depth":2}', WS), /路径位于应用数据目录/);
    assert.ok(calls.includes('deny:appdata:scan'), '递归列表要带 scanRoot');
    assert.match(await mod.execMemberTool('glob', '{"pattern":"*.md","path":"appdata"}', WS), /路径位于应用数据目录/);
});

test('list_dir：单层带 [D]/[F] 与体积；递归走 ReadDirTree', async () => {
    const {deps, calls} = makeEnv();
    const mod = createAIGroupMemberTools(deps);
    const flat = await mod.execMemberTool('list_dir', '{"path":"."}', WS);
    assert.match(flat, /\[F\] a\.txt（12 B）/);
    assert.match(flat, /\[D\] sub/);

    const deep = await mod.execMemberTool('list_dir', '{"path":".","depth":3}', WS);
    assert.ok(calls.includes('ReadDirTree:D:/ws:3'));
    assert.match(deep, /目录：\.（递归 3 层）/);
    assert.match(deep, /└ a\.txt/);
});

test('list_dir：depth 越界被夹到 1–8', async () => {
    const {deps, calls} = makeEnv();
    const mod = createAIGroupMemberTools(deps);
    await mod.execMemberTool('list_dir', '{"path":".","depth":99}', WS);
    assert.ok(calls.includes('ReadDirTree:D:/ws:8'));
});

test('search_text：空 query 直接拒绝；有 query 走高级接口并拼范围说明', async () => {
    const {deps, calls} = makeEnv();
    const mod = createAIGroupMemberTools(deps);
    assert.equal(await mod.execMemberTool('search_text', '{"query":"  "}', WS), '搜索内容为空');

    const out = await mod.execMemberTool('search_text', '{"query":"foo"}', WS);
    assert.ok(calls.includes('Adv:foo'));
    assert.equal(out, 'search:foo:D:/ws');
});

test('search_text：旧后端无 Advanced 时回落普通搜索', async () => {
    const plainCalls = [];
    const {deps} = makeEnv({
        backendExtra: {
            SearchWorkspaceAdvanced: undefined,   // 覆盖掉默认的高级实现
            SearchWorkspace: async (root, query, cs, cap) => { plainCalls.push('plain:' + query + ':' + cap); return {hits: []}; },
        },
    });
    const mod = createAIGroupMemberTools(deps);
    await mod.execMemberTool('search_text', '{"query":"bar"}', WS);
    assert.equal(plainCalls.some((c) => c.startsWith('plain:bar')), true, '回落到普通搜索');
});

test('glob：空 pattern / 后端不支持 / 无命中 / 有命中四态', async () => {
    const {deps} = makeEnv();
    const mod = createAIGroupMemberTools(deps);
    assert.match(await mod.execMemberTool('glob', '{}', WS), /pattern 不能为空/);

    const noBackend = makeEnv({backendExtra: {FindFiles: undefined}});
    assert.match(await createAIGroupMemberTools(noBackend.deps).execMemberTool('glob', '{"pattern":"*.md"}', WS),
        /当前版本不支持文件发现/);

    const empty = makeEnv({backendExtra: {FindFiles: async () => ({files: []})}});
    assert.match(await createAIGroupMemberTools(empty.deps).execMemberTool('glob', '{"pattern":"*.md"}', WS),
        /没有匹配的文件：\*\.md；可放宽 pattern/);

    const out = await mod.execMemberTool('glob', '{"pattern":"*.md"}', WS);
    assert.match(out, /匹配 1 个文件（pattern: \*\.md；以下路径相对该起点：\na\.txt  12 B/);
});

test('maxResults 越界被夹到 1–1000', async () => {
    const {deps, calls} = makeEnv();
    const mod = createAIGroupMemberTools(deps);
    await mod.execMemberTool('glob', '{"pattern":"*.md","maxResults":99999}', WS);
    assert.ok(calls.includes('FindFiles:*.md:1000'));
});

test('任何异常都转成文案（成员工具失败不能让整轮讨论崩掉）', async () => {
    const {deps} = makeEnv({
        readTextFile: async () => { throw new Error('磁盘炸了'); },
        missingFileHint: async () => '',
    });
    const mod = createAIGroupMemberTools(deps);
    const out = await mod.execMemberTool('read_file', '{"path":"a.txt"}', WS);
    assert.match(out, /文件读取失败：磁盘炸了/);

    const boom = makeEnv({backendExtra: {ReadDir: async () => { throw new Error('后端炸了'); }}});
    const out2 = await createAIGroupMemberTools(boom.deps).execMemberTool('list_dir', '{"path":"."}', WS);
    assert.match(out2, /工具执行失败：后端炸了/);
});
