// read-bundle.test.ts：只读工具七件的执行体（AP-15a 从 executeToolInner switch 抽出的
// tools/bundles/read-bundle.ts）。之前它们在 switch 里只能靠 ai-tool-wiring 的源码切片兜着，
// 现在能直接构造执行：这里锁「读授权链被调用（工具名/越界指令原样透传）→ 输出脱敏 → 卡片跳转
// 目标写回」这条主链，以及 code_outline 维护模式的写闸四件套（计划模式 / 只读档 / 子代理隔离）。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sealCompactObservation} from '../../../src/ai/chat/ai-compact-evidence.ts';
import {createReadToolHandlers} from '../../../src/ai/tools/bundles/read-bundle.ts';

const TOOLS = ['list_dir', 'read_file', 'code_outline', 'read_image', 'read_video', 'search_text', 'glob'];

// over 是各用例按需给的部分桩字段（dirError / listing / backend / denied / scope ...），
// 没有统一形状，故用 any 承接；用例断言读的仍是这些键。
function setup(over: any = {}) {
    const calls = {approve: [], write: [], records: [], redact: [], scanned: [], outlineArgs: []};
    const handlers = createReadToolHandlers({
        aiRelPath: (root, path) => 'rel:' + path,
        applyWorkspaceWrite: async (session, toolMessage, info) => {
            calls.write.push(info);
            return '已应用更改：' + info.relPath;
        },
        assertNotCognitionPath: () => {},
        backend: {
            ReadDir: async (path, limit) => {
                if (over.dirError) throw new Error('dir fail');
                return over.listing || {entries: [], truncated: false};
            },
            ReadDirTree: async () => ({depth: 2, root: {children: []}, truncated: false, total: 0}),
            FindFiles: async () => ({files: [{path: 'a.md', size: 12}], truncated: false}),
            SearchWorkspace: async () => ({matches: [], truncated: false}),
            ...(over.backend || {}),
        },
        currentScopeOf: () => over.scope || 'read',
        entryOf: () => ({modalities: {image: true, video: true}}),
        formatOutlineText: (...args) => {
            calls.outlineArgs.push(args);
            return 'OUTLINE for ' + String(args[0]);
        },
        gateWebTarget: () => null,
        // deps 声明是「返回 ImageLimits 的工厂」，这里只是占位（本文件不测 read_image），
        // 形状对不上故显式 any；不会被调用，运行期行为不变。
        imageLimits: {maxPixels: 1000, maxDim: 1000, maxBase64: 1000} as any,
        queueSessionImage: () => {},
        // 桩只读 path 一个实参（真实实现还有 maxChars / allowLarge），返回的 data 也是最小形状；
        // 对不上 ReadTextResult 故显式 any。调用处传的多余实参被忽略，行为不变。
        readTextFile: (async (path) => {
            if (over.missing) throw new Error('ENOENT');
            return {text: 'line1\nline2', data: {size: 11, mtime: 1, eol: '\n', enc: 'utf8', hasBom: false}};
        }) as any,
        redactToolText: (text, session) => {
            calls.redact.push(text);
            return String(text);
        },
        resolveReadPathWithApproval: async (ctx, tool, path, options) => {
            calls.approve.push([tool, path, options]);
            if (over.denied) return {ok: false, message: '越界：' + path};
            return {ok: true, path: '/ws/' + path};
        },
        // 桩是同步实现（真实实现返回 Promise<ScanRootApproval>），形状对不上故显式 any；
        // 模块内以 await 使用，同步返回值同样可用。
        resolveScanRoot: ((...args) => {
            // 记录全部实参：丢了第 4 个 {allowFile} 会让「搜单个文件」整条死掉
            calls.scanned.push(args);
            const [ctx, tool, path] = args;
            return {ok: true, path: '/ws/' + path, rel: path, fileOnly: false};
        }) as any,
        resolveWritePath: async (path, session) => {
            if (over.writeDenied) throw new Error('越界写');
            return {path: '/ws/' + path, relPath: path, outOfWorkspace: false, appDataSensitive: false};
        },
        sessionScopeRoot: () => '/ws',
        videoCapableOf: () => true,
        wipeguardRef: () => null,
    });
    return {handlers, calls};
}

test('七个只读工具都注册成了执行体（防漏名）', () => {
    const {handlers} = setup();
    for (const name of TOOLS) {
        assert.equal(typeof handlers[name], 'function', name + ' 没有执行体');
    }
});

test('list_dir：空目录给明确文案，且走的是读授权链', async () => {
    const {handlers, calls} = setup();
    const text = await handlers.list_dir({path: 'src'}, {session: {}});
    assert.match(text, /目录：src/);
    assert.match(text, /（空目录）/);
    assert.deepEqual(calls.approve[0].slice(0, 2), ['list_dir', 'src']);
});

test('list_dir：条目带类型前缀与体积；截断有说明', async () => {
    const {handlers} = setup({listing: {entries: [{name: 'a.ts', size: 2048}, {name: 'dir', isDir: true}], truncated: true, total: 9}});
    const text = await handlers.list_dir({path: '.'}, {session: {}});
    assert.match(text, /\[F\] a\.ts/);
    assert.match(text, /\[D\] dir/);
    assert.match(text, /共 9 项，只列前 2 项/);
});

test('可见层采集目录和实际行区间，不改工具正文',async()=>{
    const {handlers}=setup({listing:{entries:[{name:'a（B）.ts',size:9}],truncated:true,total:900}});
    const dir:any={status:'done',name:'list_dir',toolCallId:'d'};
    dir.content=await handlers.list_dir({path:'.'},{session:{},toolMessage:dir});
    sealCompactObservation(dir);
    assert.deepEqual(dir.compactEvidence.value.items,['a（B）.ts']);
    assert.equal(dir.compactEvidence.value.partial,true);
    const m:any={status:'done',name:'read_file',toolCallId:'r'};
    m.content=await handlers.read_file({path:'a.ts',startLine:2,endLine:40},{session:{},toolMessage:m});
    sealCompactObservation(m);
    assert.equal(m.compactEvidence.value.first,2);
    assert.equal(m.compactEvidence.value.last,2);
    assert.equal(m.compactEvidence.value.total,2);
    assert.doesNotMatch(m.content,/compactEvidence/);
});

test('glob：走作用域根解析（不带 allowFile，glob 只认目录）', async () => {
    const {handlers, calls} = setup({listing: {entries: []}});
    await handlers.glob({pattern: '*.md', path: 'src'}, {session: {}});
    const [, tool, path, opts] = calls.scanned[0];
    assert.equal(tool, 'glob');
    assert.equal(path, 'src');
    assert.equal(opts, undefined, 'glob 不该传 allowFile');
});

test('list_dir 递归：授权按目录本身记（scanRoot），并用树形输出', async () => {
    const {handlers, calls} = setup();
    const text = await handlers.list_dir({path: 'src', depth: 3}, {session: {}});
    assert.deepEqual(calls.approve[0][2], {scanRoot: true}, '递归时整棵子树都要在授权范围内');
    assert.match(text, /递归 2 层/);
});

test('读授权被拒：拒绝理由原文照搬 + DENY 前缀（否则会被当成成功清零）', async () => {
    const {handlers} = setup({denied: true});
    const text = await handlers.read_file({path: '../x'}, {session: {}});
    assert.match(text, /^【tool:error】code=DENY /, '拒绝类失败必须有前缀，熔断才看得见');
    assert.ok(text.endsWith('越界：../x'), '拒绝理由原文不能被改写');
});

test('read_file：非法窗口在授权和读取前拒绝，返回结构化错误与占位示例', async () => {
    const {handlers, calls} = setup();
    const text = await handlers.read_file({path: '../secret.ts', startLine: 1, offset: 5, limit: 40}, {session: {}});
    assert.match(text, /^【tool:error】code=READ_WINDOW_CONFLICT /);
    assert.match(text, /path\/to\/file/);
    assert.doesNotMatch(text, /secret\.ts/);
    assert.deepEqual(calls.approve, [], '非法窗口不应弹出授权或读取文件');
});

test('read_file：缺文件走 missingFileHint；成功时记录指纹并写回卡片跳转目标', async () => {
    // 缺文件：missingFileHint 给不出替代路径时，原错误必须往外抛（上层据此报给模型），不能吞
    const missing = setup({missing: true});
    await assert.rejects(() => missing.handlers.read_file({path: 'gone.ts'}, {session: {}, toolMessage: {}}), /ENOENT/);

    const {handlers, calls} = setup();
    // 工具消息桩：读文件会挂上 targetPath / targetLine 等跳转字段，故用 any
    const toolMessage: any = {};
    const text = await handlers.read_file({path: 'a.ts'}, {session: {}, toolMessage});
    assert.match(text, /文件：a\.ts/);
    assert.equal(toolMessage.targetPath, '/ws/a.ts', '卡片要能跳到读的文件');
    assert.ok('targetLine' in toolMessage);
    assert.equal(calls.redact.length > 0, true, '给模型的路径必须过脱敏');
});

test('code_outline 维护模式：计划模式直接拒绝，且不触达写链路', async () => {
    const {handlers, calls} = setup();
    await assert.rejects(
        () => handlers.code_outline({action: 'maintain', path: 'a.ts'}, {session: {planMode: true}, toolMessage: {}}),
        /计划模式下不能写入文件/,
    );
    assert.equal(calls.write.length, 0);
});

test('code_outline 维护模式：只读档拒绝（写权限提示）', async () => {
    const {handlers} = setup({scope: 'read'});
    await assert.rejects(
        () => handlers.code_outline({action: 'maintain', path: 'a.ts'}, {session: {}, toolMessage: {}}),
        /写权限/,
    );
});

test('code_outline 维护模式：无隔离区的子代理不许写主工作区', async () => {
    const {handlers} = setup({scope: 'edit'});
    await assert.rejects(
        () => handlers.code_outline({action: 'maintain', path: 'a.ts'}, {session: {parentSessionId: 'p1'}, toolMessage: {}}),
        /子代理没有隔离区/,
    );
});

test('code_outline 读模式：走读授权链，并把 section/sectionsOnly/offset/limit 透传给格式化器', async () => {
    const {handlers, calls} = setup();
    const text = await handlers.code_outline(
        {path: 'a.ts', section: 'render', sectionsOnly: true, offset: 5, limit: 3},
        {session: {}},
    );
    assert.match(String(text), /OUTLINE/, '读模式要把大纲文本交回模型');
    assert.deepEqual(calls.approve[0].slice(0, 2), ['code_outline', 'a.ts']);
    assert.equal(calls.write.length, 0);
    // 回归网（审查 P0）：接线曾把第 3 个实参（opts）丢掉，
    // 分页/过滤静默失效 → 模型按 offset 续取永远拿同一页
    const args = calls.outlineArgs[0];
    assert.equal(args.length, 3, 'formatOutlineText 必须收到 (srcPath, outline, opts) 三个实参');
    assert.equal(args[2].limit, 3, 'limit 必须原样透传');
    assert.equal(args[2].offset, 5, 'offset 必须原样透传');
    assert.equal(args[2].sectionsOnly, true);
    assert.equal(args[2].section, 'render');
});

test('search_text：搜单个文件时必须带 {allowFile:true}（丢了就只能搜目录）', async () => {
    const {handlers, calls} = setup();
    await handlers.search_text({query: 'foo', path: 'src/a.ts'}, {session: {}});
    const [ctx, tool, path, opts] = calls.scanned[0];
    assert.equal(tool, 'search_text');
    assert.equal(path, 'src/a.ts');
    // 回归网（审查 P0）：接线曾只转发 3 个实参，allowFile 丢失 →
    // 走 resolveScanRoot 的目录校验直接报「path 必须是目录」
    assert.deepEqual(opts, {allowFile: true});
});

test('read_file：二进制文档走 ExtractDocumentText，窗口作用于提取文本', async () => {
    const extractCalls: string[] = [];
    const {handlers} = setup({backend: {
        ExtractDocumentText: async (path: string) => {
            extractCalls.push(path);
            return {kind: 'xlsx', title: '季度数据', text: 'line1\nline2\nline3', truncated: false};
        },
    }});
    const toolMessage: any = {};
    const text = await handlers.read_file({path: 'book.xlsx', startLine: 2, endLine: 2}, {session: {}, toolMessage});
    assert.deepEqual(extractCalls, ['/ws/book.xlsx'], '应走提取通道而不是文本读取');
    assert.match(text, /文档：book\.xlsx/);
    assert.match(text, /Excel 工作簿/);
    assert.match(text, /标题：季度数据/);
    assert.match(text, /2\tline2/, '行窗口必须作用于提取文本');
    assert.equal(toolMessage.targetPath, '/ws/book.xlsx');
});

test('read_file：压缩包同样走提取通道；普通文本不碰提取', async () => {
    const extractCalls: string[] = [];
    const {handlers} = setup({backend: {
        ExtractDocumentText: async (path: string) => {
            extractCalls.push(path);
            return {kind: 'zip', text: 'ZIP 压缩包（1 项）\n[F] a.txt（10 B）', truncated: false};
        },
    }});
    const zipText = await handlers.read_file({path: 'bundle.zip'}, {session: {}});
    assert.match(zipText, /ZIP 压缩包/);
    assert.deepEqual(extractCalls, ['/ws/bundle.zip']);

    const txtText = await handlers.read_file({path: 'a.txt'}, {session: {}});
    assert.match(txtText, /文件：a\.txt/);
    assert.equal(extractCalls.length, 1, '文本文件不应调用提取通道');
});

test('read_file：提取失败给可读错误，不走 hex 视图', async () => {
    const {handlers} = setup({backend: {
        ExtractDocumentText: async () => {
            throw new Error('无法读取压缩包：zip: not a valid zip file');
        },
    }});
    const text = await handlers.read_file({path: 'broken.xlsx'}, {session: {}});
    assert.match(text, /^【tool:error】/);
    assert.match(text, /文档文本提取失败/);
    assert.match(text, /not a valid zip file/);
});
