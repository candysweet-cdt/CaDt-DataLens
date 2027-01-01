// 对实际执行结果做 JSON 往返，再与模型查询到的动作说明对账。
// 仅使用内存桩，不读用户文档、Git 仓库或外部服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAppReadActions} from '../../src/shell/actions/app-action-read.ts';
import {createAppStateActions} from '../../src/shell/actions/app-action-context.ts';
import {queryAppActions} from '../../src/ai/core/app-action-catalog.ts';
import {createMcpConfigRunner} from '../../src/ai/compose/tools-functions-factory.ts';

function contract(action: string, result: any, keys: string[]) {
    const detail = queryAppActions(action)[0].detail;
    const payload = JSON.parse(JSON.stringify(result));
    for (const key of keys) {
        assert.ok(Object.hasOwn(payload, key), action + ' 缺少返回字段 ' + key);
        assert.match(detail, new RegExp('\\b' + key + '\\b'), action + ' 未说明 ' + key);
    }
}

function content(text: string, params: any) {
    return createAppReadActions({
        appActionResolveDoc: () => ({name:'doc'}), appActionDocText: () => text,
    } as any).get_content(params, {});
}

test('get_content 单传起点、末行越界、字符裁剪和空文本', () => {
    const text = 'one\ntwo\nthree';
    const result = content(text, {startLine:2});
    contract('get_content', result, ['startLine','endLine','truncated']);
    assert.equal(result.content, 'two\nthree');
    assert.equal(result.endLine, 3);
    assert.equal(result.truncated, false);
    const beyond = content(text, {startLine:2, endLine:99});
    contract('get_content', beyond, ['requestedEndLine']);
    assert.equal(beyond.requestedEndLine, 99);
    assert.equal(beyond.endLine, 3);
    assert.equal(content(text, {startLine:4}).endLine, null);
    assert.equal(content('', {}).content, '');
    assert.equal(content(text, {endLine:1}).truncated, true);
    const cut = content('a\n' + 'b'.repeat(1200) + '\nc', {startLine:2, maxChars:1000});
    assert.equal(cut.endLine, 2);
    assert.equal(cut.content.length, 1000);
    assert.equal(cut.truncated, true);
});

test('get_git 保留完整计数、子目录根和过期信号，区分缓存与展示上限', () => {
    const cache = {dir:'repo/sub', repoRoot:'repo', head:'abc', stale:true, available:true,
        changesTotal:2501, untrackedTotal:1, truncated:true,
        map:new Map(Array.from({length:2000}, (_,i) => ['f'+i,'modified'] as const)) as Map<string,string>};
    cache.map.set('new','untracked');
    const actions = createAppStateActions({gitStateCache:()=>cache,file:()=>({path:'new'})} as any);
    const info = actions.get_git();
    contract('get_git', info, ['repoRoot','dir','head','stale','changesTotal','untrackedTotal','loaded','total','countsPartial','truncated','changes','activeFileState']);
    assert.deepEqual([info.repoRoot,info.dir,info.head,info.stale,info.activeFileState], ['repo','repo/sub','abc',true,'untracked']);
    assert.deepEqual([info.total,info.loaded,info.changes.length,info.countsPartial,info.truncated], [2502,2001,300,true,true]);
    Object.assign(cache,{truncated:false,changesTotal:2000});
    const local = actions.get_git();
    assert.equal(local.countsPartial,false);
    assert.equal(local.truncated,true);
});

test('get_storage 后端和本地任一截断都必须标明', async () => {
    for (const [n, upstream] of [[120,false],[121,false],[1,true]] as const) {
        const report = {items:Array.from({length:n},()=>({exists:true})),truncated:upstream};
        const actions = createAppReadActions({workspaceFolder:()=>'', backend:()=>({StorageScan:async()=>report})} as any);
        const result = await actions.get_storage({}, {});
        contract('get_storage', result, ['items','totalItems','truncated']);
        assert.equal(result.totalItems,n);
        assert.equal(result.items.length,Math.min(n,120));
        assert.equal(result.truncated, upstream || n>120);
    }
});

test('get_state 顶层字段均在说明内，不能承诺全量会话列表', t => {
    const before = Object.getOwnPropertyDescriptor(globalThis,'window');
    Object.defineProperty(globalThis,'window',{configurable:true,value:{innerWidth:900,innerHeight:500,devicePixelRatio:2}});
    t.after(()=>{if (before) Object.defineProperty(globalThis,'window',before); else Reflect.deleteProperty(globalThis,'window');});
    const actions = createAppReadActions({
        aiPanel:()=>null,settings:()=>({theme:'dark'}),workspaceFolder:()=>null,file:()=>null,
        appActionDocInfo:()=>null,docs:()=>[],editorGroupsMod:()=>({groupSnapshot:()=>[]}),
        closedTabs:()=>[],currentSidebarView:()=>'',terminalUI:()=>null,getDockView:()=>'',
        rtFullscreen:()=>false,CODE_STYLE_AUTO:'auto',
    } as any);
    const state = actions.get_state({}, {});
    contract('get_state', state, Object.keys(state));
    assert.deepEqual(Object.keys(state).sort(), 'workspace activeFile tabs editorGroups closedTabsCount sidebar terminal aiPanel theme codeStyle iconTheme fullscreen alwaysOnTop readOnlyMode viewport'.split(' ').sort());
    assert.doesNotMatch(queryAppActions('get_state')[0].detail,/完整列表用|全量会话表用/);
    assert.match(queryAppActions('get_editor')[0].detail,/target = \{id\}/);
});

test('旧 MCP 动作走同一读取或参数校验路径，不在公开目录重复发布', async () => {
    const {runMcpConfigAction: run} = createMcpConfigRunner({
        backend:{MCPWriteConfig:()=>assert.fail('禁止写配置'),MCPGetConfig:async()=>({servers:[]})},mcp:()=>({getState:()=>({})}),externalToolsConfig:()=>({}),
    } as any);
    for (const name of ['get_mcp_servers','set_mcp_server','delete_mcp_server']) {
        assert.ok(!queryAppActions(name).some(item=>item.name===name));
    }
    assert.deepEqual(await run('get_mcp_servers',{},{}),await run('get_external_tools',{},{}));
    for (const action of ['set_mcp_server','delete_mcp_server','set_external_source','delete_external_source']) {
        await assert.rejects(run(action,{},{}),/缺少会话上下文/);
    }
});
