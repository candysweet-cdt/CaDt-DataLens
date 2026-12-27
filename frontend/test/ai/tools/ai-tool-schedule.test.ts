// ai-tool-schedule.test.ts：一轮内工具调用的并行批次划分。
// 锁住：只读/无路径网络工具可并发、写工具按路径不相交才同批、barrier 一律独占、批次连续且保序、
// 各并发等级（轻量读/重扫描/网络/写/派单）按各自上限切批且配置可覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    clampToolParallelLimit,
    classifyToolCall,
    footprintsConflict,
    groupToolCalls,
    isParallelToolCall,
    isParallelSpawnCall,
    PARALLEL_MAX_BATCH,
    PARALLEL_READ_TOOLS,
    PARALLEL_TIER_LIMITS,
    PARALLEL_WRITE_TOOLS,
    pathsOverlap,
    planToolBatches,
    resolveToolParallelLimits,
    TOOL_PARALLEL_LIMIT_CONFIG_KEYS,
    TOOL_PARALLEL_LIMIT_MAX,
} from '../../../src/ai/tools/ai-tool-schedule.ts';
import type {ToolCallFootprint} from '../../../src/ai/tools/ai-tool-schedule.ts';

const call = (name, path) => ({id: name + '-' + (path || ''), name, arguments: JSON.stringify(path ? {path} : {})});
const callWith = (name, args) => ({id: name + '-' + JSON.stringify(args), name, arguments: JSON.stringify(args)});

// 测试用路径解析器：模拟宿主把相对路径绝对化、保持大小写（归一化交给 ai-tool-schedule）。
const resolver = (raw) => {
    const text = String(raw || '').trim().replace(/\\/g, '/');
    if (!text || text === '.') return 'D:/ws';
    if (/^[a-zA-Z]:\//.test(text)) return text;
    return 'D:/ws/' + text.replace(/^\.\//, '');
};

const footprint = (name, args, resolve = resolver) => classifyToolCall({
    name,
    arguments: typeof args === 'string' ? args : JSON.stringify(args || {}),
}, resolve);

test('isParallelToolCall：只读名单可并发，写/命令/未知工具不在此列', () => {
    for (const name of PARALLEL_READ_TOOLS) assert.equal(isParallelToolCall(name), true, name);
    for (const name of ['code_outline', 'read_image', 'web_search', 'web_fetch']) {
        assert.ok(PARALLEL_READ_TOOLS.includes(name), '新并行只读工具应入名单：' + name);
    }
    for (const name of ['write_file', 'edit_file', 'delete_path', 'run_command', 'background_command',
        'spawn_agent', 'mcp__aoci__aoci_update_entry', '', null]) {
        assert.equal(isParallelToolCall(name), false, String(name));
    }
    for (const name of PARALLEL_WRITE_TOOLS) assert.equal(isParallelToolCall(name), false, name);
});

test('groupToolCalls：相邻只读合成一批，写操作打断批次', () => {
    const calls = [call('read_file', 'a'), call('list_dir', 'b'), call('write_file', 'c'), call('read_file', 'd')];
    const groups = groupToolCalls(calls);
    assert.equal(groups.length, 3);
    assert.deepEqual(groups[0].map((c) => c.name), ['read_file', 'list_dir']);
    assert.deepEqual(groups[1].map((c) => c.name), ['write_file']);
    assert.deepEqual(groups[2].map((c) => c.name), ['read_file']);
});

test('groupToolCalls：并发上限生效，超出的另起一批', () => {
    const total = PARALLEL_MAX_BATCH + 2;
    const calls = Array.from({length: total}, (_, i) => call('read_file', 'f' + i));
    const groups = groupToolCalls(calls);
    assert.equal(groups[0].length, PARALLEL_MAX_BATCH);
    assert.equal(groups.length, 2);
    assert.equal(groups[1].length, total - PARALLEL_MAX_BATCH);
    assert.deepEqual(groups.flat().map((c: any) => c.id), calls.map((c) => c.id));
});

test('groupToolCalls：eligible 谓词决定资格（不合格的调用不能跨过合并）', () => {
    const calls = [call('read_file', 'in1'), call('read_file', 'out'), call('read_file', 'in2')];
    const eligible = (c) => isParallelToolCall(c.name) && !c.arguments.includes('out');
    const groups = groupToolCalls(calls, eligible);
    assert.equal(groups.length, 3, '中间那个不合格，两侧不能跨过它合并');
    assert.deepEqual(groups.map((g) => g.length), [1, 1, 1]);
});

const spawnCall = (name, mode, preset = undefined) => ({
    id: 'spawn-' + name,
    name: 'spawn_agent',
    arguments: JSON.stringify({name, task: 'x', mode, ...(preset ? {preset} : {})}),
});

test('isParallelSpawnCall：仅 background + host preset 可并发，blocking / 插件 preset 串行', () => {
    assert.equal(isParallelSpawnCall(spawnCall('a', 'background', undefined)), true, '默认 preset 的后台派单可并发');
    assert.equal(isParallelSpawnCall(spawnCall('a', 'background', 'host.read-only')), true);
    assert.equal(isParallelSpawnCall(spawnCall('a', 'background', 'host.full-write')), true);
    assert.equal(isParallelSpawnCall(spawnCall('a', 'background', 'host.verify')), true);
    for (const role of ['host.editor', 'host.workspace-write']) assert.equal(isParallelSpawnCall(spawnCall('a', 'background', role)), false);
    assert.equal(isParallelSpawnCall(spawnCall('a', 'background', '  host.default  ')), true, 'preset 去空白');
    assert.equal(isParallelSpawnCall(spawnCall('a', 'blocking', undefined)), false, 'blocking 必须串行');
    assert.equal(isParallelSpawnCall(spawnCall('a', undefined, undefined)), false, '未指定 mode 默认 blocking，串行');
    assert.equal(isParallelSpawnCall(spawnCall('a', 'background', 'webnovel.drafting')), false, '插件 preset 弹确认卡，串行');
    assert.equal(isParallelSpawnCall(call('read_file', 'a')), false, '非 spawn_agent 不适用');
    assert.equal(isParallelSpawnCall(null), false);
    assert.equal(isParallelSpawnCall({name: 'spawn_agent', arguments: '{bad json'}), false, '坏参数退回串行');
});

test('groupToolCalls：后台派单合成一批并发，blocking 派单打断批次', () => {
    const bg1 = spawnCall('a', 'background', undefined);
    const bg2 = spawnCall('b', 'background', undefined);
    const blocking = spawnCall('c', 'blocking', undefined);
    const groups = groupToolCalls([bg1, bg2, blocking], isParallelSpawnCall);
    assert.equal(groups.length, 2);
    assert.deepEqual(groups[0].map((c: any) => c.id), ['spawn-a', 'spawn-b'], '两个后台派单同批并发');
    assert.deepEqual(groups[1].map((c: any) => c.id), ['spawn-c'], 'blocking 派单自成一批串行');
});

test('groupToolCalls：边界输入不炸', () => {
    assert.deepEqual(groupToolCalls([]), []);
    assert.deepEqual(groupToolCalls(null), []);
    assert.deepEqual(groupToolCalls([null, undefined]), []);
    const calls = Array.from({length: 3}, (_, i) => call('read_file', 'x' + i));
    assert.equal(groupToolCalls(calls, null, 0).length, 1);
    assert.equal(groupToolCalls(calls, null, 0)[0].length, 3);
});

// ---------- 资源/冲突模型 ----------

test('classifyToolCall：只读工具 / code_outline maintain / 网络工具 / 写工具与 barrier', () => {
    assert.equal(footprint('code_outline', {path: 'a.ts'}).kind, 'read');
    assert.deepEqual(footprint('code_outline', {path: 'a.ts'}).paths, ['d:/ws/a.ts']);
    assert.equal(footprint('code_outline', {path: 'a.ts', action: 'read'}).kind, 'read');
    assert.equal(footprint('code_outline', {path: 'a.ts', action: 'maintain', sections: []}).kind, 'barrier',
        'code_outline maintain 是写分支，保持串行');

    for (const name of ['web_search', 'web_fetch']) {
        const fp = footprint(name, name === 'web_fetch' ? {url: 'https://a.test'} : {query: 'q'});
        assert.equal(fp.kind, 'read', name);
        assert.deepEqual(fp.paths, [], name + ' 无文件资源');
    }

    // read_image：本地图按路径判冲突（轻量本地读）、网图直链无文件资源（网络等级）、缺 path/解析不出退回串行
    assert.equal(footprint('read_image', {path: 'img/a.png'}).kind, 'read');
    assert.deepEqual(footprint('read_image', {path: 'img/a.png'}).paths, ['d:/ws/img/a.png']);
    assert.equal(footprint('read_image', {path: 'img/a.png'}).tier, 'lite-read');
    for (const url of ['https://a.test/x.png', 'http://a.test/x.png']) {
        const fp = footprint('read_image', {path: url});
        assert.equal(fp.kind, 'read', url);
        assert.equal(fp.tier, 'web', url + ' 是网络读取');
        assert.deepEqual(fp.paths, [], url + ' 无文件资源');
    }
    assert.equal(footprint('read_image', {}).kind, 'barrier', 'read_image 缺 path 串行');
    assert.equal(footprint('read_image', {path: '   '}).kind, 'barrier', 'read_image 空白 path 串行');
    assert.equal(classifyToolCall({name: 'read_image', arguments: JSON.stringify({path: 'img/a.png'})}, () => null).kind,
        'barrier', 'read_image 路径解析失败退回串行');

    assert.equal(footprint('write_file', {path: 'a.ts', content: 'x'}).kind, 'write');
    assert.deepEqual(footprint('edit_file', {path: 'b.ts', oldString: 'x', newString: 'y'}).paths, ['d:/ws/b.ts']);
    assert.deepEqual(footprint('delete_path', {path: 'c.ts'}).paths, ['d:/ws/c.ts']);
    assert.deepEqual(footprint('delete_path', {paths: ['c.ts', 'd/e.ts']}).paths, ['d:/ws/c.ts', 'd:/ws/d/e.ts']);
    assert.equal(footprint('delete_path', {paths: ['*.ts']}).kind, 'barrier', '通配符清单属于非法参数，按 barrier');
    assert.equal(footprint('write_file', {content: 'x'}).kind, 'barrier', '缺路径的写调用不猜，串行');
    assert.equal(footprint('read_file', {}).kind, 'barrier', 'read_file 缺 path 串行');
    assert.equal(footprint('list_dir', {}).paths[0], 'd:/ws', 'list_dir 缺省路径 = 工作区根');
    assert.equal(footprint('glob', {}).paths[0], 'd:/ws', 'glob 缺省路径 = 工作区根');
    assert.equal(footprint('search_text', {}).paths[0], 'd:/ws');

    assert.equal(classifyToolCall({name: 'read_file', arguments: '{bad json'}, resolver).kind, 'barrier');
    assert.equal(footprint('run_command', {command: 'ls'}).kind, 'barrier');
    assert.equal(footprint('app_control', {action: 'get_state'}).kind, 'barrier');
    assert.equal(footprint('mcp__server__tool', {}).kind, 'barrier');
    assert.equal(classifyToolCall(spawnCall('a', 'background'), resolver).kind, 'free');
    assert.equal(classifyToolCall(spawnCall('a', 'blocking'), resolver).kind, 'barrier');

    assert.equal(classifyToolCall({name: 'read_file', arguments: JSON.stringify({path: 'x'})}, () => null).kind, 'barrier',
        '路径解析失败退回串行');
    assert.equal(classifyToolCall({name: 'write_file', arguments: JSON.stringify({path: 'x', content: 'c'})}, () => {
        throw new Error('boom');
    }).kind, 'barrier', '解析抛错退回串行');
});

test('classifyToolCall：并发等级按资源消耗分层', () => {
    assert.equal(footprint('read_file', {path: 'a'}).tier, 'lite-read');
    assert.equal(footprint('list_dir', {}).tier, 'lite-read');
    assert.equal(footprint('code_outline', {path: 'a'}).tier, 'lite-read');
    assert.equal(footprint('search_text', {query: 'x'}).tier, 'scan');
    assert.equal(footprint('glob', {pattern: '*'}).tier, 'scan');
    assert.equal(footprint('read_image', {path: 'a.png'}).tier, 'lite-read');
    assert.equal(footprint('read_image', {path: 'https://a.test/a.png'}).tier, 'web');
    assert.equal(footprint('web_search', {query: 'q'}).tier, 'web');
    assert.equal(footprint('web_fetch', {url: 'https://a.test'}).tier, 'web');
    assert.equal(footprint('write_file', {path: 'a', content: 'x'}).tier, 'write');
    assert.equal(footprint('edit_file', {path: 'a', oldString: 'x', newString: 'y'}).tier, 'write');
    assert.equal(footprint('delete_path', {path: 'a'}).tier, 'write');
    assert.equal(classifyToolCall(spawnCall('a', 'background'), resolver).tier, 'spawn');
    assert.equal(footprint('run_command', {command: 'ls'}).tier, undefined, 'barrier 没有并发等级');
    assert.ok(PARALLEL_TIER_LIMITS['lite-read'] >= 10, '轻量本地读等级应允许 10 以上并发');
    assert.ok(PARALLEL_TIER_LIMITS.scan <= 2, '重扫描等级应压低并发');
    assert.ok(PARALLEL_TIER_LIMITS['lite-read'] > PARALLEL_TIER_LIMITS.web, '轻量读上限高于网络读');
});

test('pathsOverlap：相等 / 大小写 / 斜杠 / 父子目录判重叠，兄弟前缀不误判', () => {
    assert.equal(pathsOverlap('D:/ws/Src/A.ts', 'd:/ws/src/a.ts'), true, 'Windows 路径大小写不敏感');
    assert.equal(pathsOverlap('D:\\ws\\src\\a.ts', 'd:/ws/src/a.ts'), true, '反斜杠归一');
    assert.equal(pathsOverlap('D:/ws/src', 'd:/ws/src/a.ts'), true, '父子目录重叠');
    assert.equal(pathsOverlap('d:/ws/src/a.ts', 'd:/ws/src'), true);
    assert.equal(pathsOverlap('d:/ws/src/a.ts', 'd:/ws/src/ab.ts'), false, '路径边界匹配，不按裸字符串前缀');
    assert.equal(pathsOverlap('', 'd:/ws/a.ts'), true, '空路径按冲突处理');
});

test('footprintsConflict：读读不冲突、写同路径冲突、写不同路径不冲突、free 与写不冲突', () => {
    const r1: ToolCallFootprint = {kind: 'read', paths: ['d:/ws/a.ts']};
    const r2: ToolCallFootprint = {kind: 'read', paths: ['d:/ws/a.ts']};
    const w1: ToolCallFootprint = {kind: 'write', paths: ['d:/ws/a.ts']};
    const w2: ToolCallFootprint = {kind: 'write', paths: ['d:/ws/b.ts']};
    const web: ToolCallFootprint = {kind: 'read', paths: []};
    const free: ToolCallFootprint = {kind: 'free', paths: []};
    const barrier: ToolCallFootprint = {kind: 'barrier', paths: []};
    assert.equal(footprintsConflict(r1, r2), false, '读读同路径不冲突');
    assert.equal(footprintsConflict(r1, w1), true, '读写同路径冲突');
    assert.equal(footprintsConflict(w1, w2), false, '写不同路径不冲突');
    assert.equal(footprintsConflict(w1, web), false, '无路径只读不与写冲突');
    assert.equal(footprintsConflict(free, w1), false, 'free 与写不冲突');
    assert.equal(footprintsConflict(r1, free), false);
    assert.equal(footprintsConflict(w1, barrier), true, 'barrier 与任何调用冲突');
    assert.equal(footprintsConflict({kind: 'write', paths: []}, {kind: 'read', paths: ['d:/ws/a']}), true,
        '写调用无路径时按冲突处理');
});

test('planToolBatches：不同路径的写工具同批并发，同路径/父子路径拆批', () => {
    const distinct = [
        callWith('write_file', {path: 'a.ts', content: '1'}),
        callWith('edit_file', {path: 'b.ts', oldString: 'x', newString: 'y'}),
        callWith('delete_path', {path: 'c.ts'}),
        callWith('write_file', {path: 'd.ts', content: '2'}),
    ];
    const groups = planToolBatches(distinct, resolver);
    assert.equal(groups.length, 1, '四个不同路径的写调用同批');
    assert.equal(groups[0].length, 4);
    assert.deepEqual(groups.flat().map((c: any) => c.id), distinct.map((c) => c.id), '顺序保持');

    const same = [
        callWith('write_file', {path: 'a.ts', content: '1'}),
        callWith('edit_file', {path: 'a.ts', oldString: 'x', newString: 'y'}),
        callWith('delete_path', {path: 'A.TS'}),
    ];
    const split = planToolBatches(same, resolver);
    assert.equal(split.length, 3, '同路径（含大小写差异）的写调用必须串行');
    assert.deepEqual(split.map((g) => g.length), [1, 1, 1]);

    const prefix = [
        callWith('write_file', {path: 'src/a.ts', content: '1'}),
        callWith('delete_path', {path: 'src'}),
        callWith('write_file', {path: 'lib/b.ts', content: '2'}),
    ];
    const prefixGroups = planToolBatches(prefix, resolver);
    assert.equal(prefixGroups.length, 2, '删除目录与子文件写冲突，拆批');
    assert.deepEqual(prefixGroups[0].map((c: any) => c.name), ['write_file']);
    assert.deepEqual(prefixGroups[1].map((c: any) => c.name), ['delete_path', 'write_file'],
        '删除 src 与写 lib/b.ts 不冲突，可同批');
});

test('planToolBatches：读写按路径判冲突，无路径网络只读可与任意调用同批', () => {
    const mixed = [
        call('read_file', 'a.ts'),
        callWith('edit_file', {path: 'b.ts', oldString: 'x', newString: 'y'}),
        call('read_file', 'a.ts'),
        call('list_dir', 'sub'),
    ];
    assert.equal(planToolBatches(mixed, resolver).length, 1, '读不同路径 + 读读同路径 可与不同路径写并发');
    assert.equal(planToolBatches(mixed, resolver)[0].length, 4);

    const conflict = [call('read_file', 'a.ts'), callWith('write_file', {path: 'a.ts', content: '1'})];
    const split = planToolBatches(conflict, resolver);
    assert.equal(split.length, 2, '同路径的读与写不能并发');
    assert.deepEqual(split.map((g) => g.length), [1, 1]);

    const web = [
        callWith('web_fetch', {url: 'https://a.test'}),
        callWith('web_search', {query: 'q'}),
        callWith('write_file', {path: 'a.ts', content: '1'}),
        call('read_file', 'b.ts'),
    ];
    const webGroups = planToolBatches(web, resolver);
    assert.equal(webGroups.length, 1, '网络只读无文件资源，可与写/读同批');
    assert.equal(webGroups[0].length, 4);

    const bg = [
        call('read_file', 'a.ts'),
        spawnCall('x', 'background', undefined),
        callWith('write_file', {path: 'b.ts', content: '1'}),
    ];
    assert.equal(planToolBatches(bg, resolver).length, 1, '后台派单 free 与读/写均可同批');
});

test('planToolBatches：read_image 纳入并行批次（多张本地图同批、网图可混批、同路径写拆批）', () => {
    const batch = [
        callWith('read_image', {path: 'img/a.png'}),
        callWith('read_image', {path: 'img/b.png'}),
        call('read_file', 'img/c.md'),
        callWith('read_image', {path: 'https://a.test/x.png'}),
    ];
    const groups = planToolBatches(batch, resolver);
    assert.equal(groups.length, 1, '多张本地图 + 读文件 + 网图同批并发（不再逐张独占批次）');
    assert.equal(groups[0].length, 4);
    assert.deepEqual(groups[0].map((c: any) => c.id), batch.map((c) => c.id), '顺序保持');

    const samePathWrite = [
        callWith('read_image', {path: 'img/a.png'}),
        callWith('write_file', {path: 'img/a.png', content: 'x'}),
    ];
    assert.equal(planToolBatches(samePathWrite, resolver).length, 2, '同路径的读图与写调用按资源冲突串行');

    const webLimit = PARALLEL_TIER_LIMITS.web;
    const urls = Array.from({length: webLimit + 1}, (_, i) =>
        callWith('read_image', {path: 'https://a.test/' + i + '.png'}));
    assert.deepEqual(planToolBatches(urls, resolver).map((g) => g.length), [webLimit, 1], '网图按网络等级上限切批');

    const missing = [call('read_image', undefined), callWith('read_image', {path: 'img/a.png'})];
    assert.deepEqual(planToolBatches(missing, resolver).map((g) => g.length), [1, 1],
        '缺 path 的 read_image 退回串行并断开相邻调用');
});

test('planToolBatches：barrier 独占批次并切开相邻调用，解析失败的调用退回串行', () => {
    const barrier = [call('read_file', 'a'), callWith('run_command', {command: 'ls'}), call('read_file', 'b')];
    const groups = planToolBatches(barrier, resolver);
    assert.equal(groups.length, 3);
    assert.deepEqual(groups.map((g) => g.length), [1, 1, 1]);
    assert.equal(groups[1][0].name, 'run_command');

    const unresolved = [call('read_file', 'a'), call('read_file', 'secret'), call('read_file', 'b')];
    const groups2 = planToolBatches(unresolved, (p) => (p === 'secret' ? null : resolver(p)));
    assert.equal(groups2.length, 3, '解析不出的中间调用不能跨过合并');
    assert.deepEqual(groups2.map((g) => g.length), [1, 1, 1]);

    const badJson = [
        call('read_file', 'a'),
        {id: 'bad', name: 'write_file', arguments: '{bad json'},
        call('read_file', 'b'),
    ];
    assert.equal(planToolBatches(badJson, resolver).length, 3, '坏参数的写调用按 barrier 串行');
});

test('planToolBatches：不同并发等级有各自的单批上限', () => {
    const liteLimit = PARALLEL_TIER_LIMITS['lite-read'];
    const reads = Array.from({length: liteLimit + 2}, (_, i) => call('read_file', 'f' + i + '.ts'));
    const readGroups = planToolBatches(reads, resolver);
    assert.deepEqual(readGroups.map((g) => g.length), [liteLimit, 2], '轻量读按自身高上限切批');

    const scanLimit = PARALLEL_TIER_LIMITS.scan;
    const scans = Array.from({length: scanLimit + 1}, (_, i) => callWith('search_text', {query: 'q', path: 'src' + i}));
    assert.deepEqual(planToolBatches(scans, resolver).map((g) => g.length), [scanLimit, 1], '重扫描按低上限切批');

    const interspersed = [
        callWith('search_text', {query: 'q', path: 's1'}),
        call('read_file', 'r1.ts'),
        callWith('search_text', {query: 'q', path: 's2'}),
        call('read_file', 'r2.ts'),
        callWith('search_text', {query: 'q', path: 's3'}),
    ];
    assert.deepEqual(planToolBatches(interspersed, resolver).map((g) => g.length), [4, 1],
        '扫描等级计数跨穿插调用累计，满额后不跨过中间调用合并');

    const webLimit = PARALLEL_TIER_LIMITS.web;
    const webs = Array.from({length: webLimit + 2}, (_, i) => callWith('web_fetch', {url: 'https://a.test/' + i}));
    assert.deepEqual(planToolBatches(webs, resolver).map((g) => g.length), [webLimit, 2], '网络读按中等上限');

    const spawnLimit = PARALLEL_TIER_LIMITS.spawn;
    const spawns = Array.from({length: spawnLimit + 2}, (_, i) => spawnCall('a' + i, 'background', undefined));
    assert.deepEqual(planToolBatches(spawns, resolver).map((g) => g.length), [spawnLimit, 2], '后台派单按自身上限');

    const custom = planToolBatches(Array.from({length: 5}, (_, i) => call('read_file', 'c' + i + '.ts')),
        resolver, {'lite-read': 3});
    assert.deepEqual(custom.map((g) => g.length), [3, 2], 'tierLimits 可覆盖单个等级上限');

    const narrow = planToolBatches(Array.from({length: 3}, (_, i) => callWith('web_fetch', {url: 'https://a.test/' + i})),
        resolver, {web: 1});
    assert.deepEqual(narrow.map((g) => g.length), [1, 1, 1], '网络只读上限同样可被配置压低');
});

test('planToolBatches：不同等级可混排同批，无全局总上限，边界输入不炸', () => {
    const mixed = [
        call('read_file', 'a.ts'),
        callWith('search_text', {query: 'q', path: 's1'}),
        callWith('web_fetch', {url: 'https://a.test'}),
        callWith('write_file', {path: 'w1.ts', content: 'x'}),
        call('list_dir', 'dir'),
        callWith('search_text', {query: 'q', path: 's2'}),
        callWith('web_search', {query: 'q'}),
        callWith('edit_file', {path: 'w2.ts', oldString: 'a', newString: 'b'}),
    ];
    const mixedGroups = planToolBatches(mixed, resolver);
    assert.equal(mixedGroups.length, 1, '各等级都未超各自上限 → 同一批');
    assert.equal(mixedGroups[0].length, 8, '等级计数互不挤占');

    // 各等级分别按各自上限放行：12 个轻量读 + 2 个扫描 = 14 个同批（不再有写死的总硬顶 12）
    const many = [
        ...Array.from({length: PARALLEL_TIER_LIMITS['lite-read']}, (_, i) => call('read_file', 'x' + i + '.ts')),
        ...Array.from({length: PARALLEL_TIER_LIMITS.scan}, (_, i) => callWith('search_text', {query: 'q', path: 'dir' + i})),
    ];
    const manyGroups = planToolBatches(many, resolver);
    assert.equal(manyGroups.length, 1, '等级都未满额即可混排，不设总硬顶');
    assert.equal(manyGroups[0].length, many.length);

    const total = PARALLEL_TIER_LIMITS.write + 2;
    const writes = Array.from({length: total}, (_, i) => callWith('write_file', {path: 'f' + i + '.ts', content: 'x'}));
    const writeGroups = planToolBatches(writes, resolver);
    assert.equal(writeGroups.length, 2);
    assert.equal(writeGroups[0].length, PARALLEL_TIER_LIMITS.write);
    assert.equal(writeGroups[1].length, total - PARALLEL_TIER_LIMITS.write);
    assert.deepEqual(writeGroups.flat().map((c: any) => c.id), writes.map((c) => c.id));

    assert.deepEqual(planToolBatches([], resolver), []);
    assert.deepEqual(planToolBatches(null, resolver), []);
    const three = Array.from({length: 3}, (_, i) => call('read_file', 'x' + i));
    assert.equal(planToolBatches(three, resolver, {scan: 0}).length, 1, '非法覆盖值回落默认上限');
});

test('resolveToolParallelLimits / clampToolParallelLimit：配置字段解析、默认回落与钳位', () => {
    assert.deepEqual(resolveToolParallelLimits({}), PARALLEL_TIER_LIMITS, '缺字段时全用默认值');
    const resolved = resolveToolParallelLimits({
        toolParallelLiteRead: 20,
        toolParallelScan: 0,
        toolParallelWeb: 99,
        toolParallelWrite: '7',
        toolParallelSpawn: 'bad',
    });
    assert.equal(resolved['lite-read'], 20);
    assert.equal(resolved.scan, 1, '低于下限钳到 1');
    assert.equal(resolved.web, TOOL_PARALLEL_LIMIT_MAX, '高于上限钳到最大值');
    assert.equal(resolved.write, 7, '数字字符串可用');
    assert.equal(resolved.spawn, PARALLEL_TIER_LIMITS.spawn, '非法值回落默认');
    assert.equal(clampToolParallelLimit('', 'scan'), PARALLEL_TIER_LIMITS.scan, '空串回落默认');
    assert.equal(clampToolParallelLimit(undefined, 'web'), PARALLEL_TIER_LIMITS.web);
    assert.equal(TOOL_PARALLEL_LIMIT_CONFIG_KEYS['lite-read'], 'toolParallelLiteRead');
    assert.equal(TOOL_PARALLEL_LIMIT_CONFIG_KEYS.spawn, 'toolParallelSpawn');
});
