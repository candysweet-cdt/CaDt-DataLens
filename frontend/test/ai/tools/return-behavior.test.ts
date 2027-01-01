// 在模型可见边界核对返回值。文件打开、授权及后端写入均用内存桩。
// 针对空态、异步完成、同步关闭和拒绝分支，字段集合相等才能通过。
import test from 'node:test';
import {createAppStateActions} from '../../../src/shell/actions/app-action-context.ts';
import assert from 'node:assert/strict';
import {createDbAppActions} from '../../../src/db/views/db-app-actions.ts';
import {createAppTabActions} from '../../../src/shell/actions/app-action-tabs.ts';
import {createEditorUtil} from '../../../src/editor/engine/editor-util.ts';
import {createMcpConfigRunner} from '../../../src/ai/compose/tools-functions-factory.ts';
import {queryAppActions} from '../../../src/ai/core/app-action-catalog.ts';

function verify(action:string,actual:unknown,expected:Record<string,unknown>) {
    assert.deepEqual(JSON.parse(JSON.stringify(actual)),expected);
    const detail=queryAppActions(action)[0].detail;
    for(const k of Object.keys(expected)) assert.ok(detail.includes(k), action+' 描述缺 '+k);
}

test('关闭标签：同步关闭使用请求前数量，弹框和空白草稿按真实状态回报',()=>{
    const docs=[{id:1,dirty:true},{id:2,dirty:false}];
    let pending=true;
    const actions=createAppTabActions({
        docs:()=>docs, appActionResolveDoc:()=>docs[0], appActionDocInfo:(doc:any)=>({...doc}),
        closeDocsWithConfirm:(rows:any[])=>{if(!rows.some(d=>d.dirty)) docs.splice(0,docs.length);},
        requestCloseDoc:()=>{if(!pending) docs.shift();},
    } as any);
    const close=(target:string)=>actions.close_tab({target},{});
    assert.deepEqual(close('all'),{closing:'all',count:2,pendingConfirmation:true});
    assert.equal(close('active').pendingConfirmation,true);
    pending=false;
    assert.deepEqual(close('active'),{closing:{id:1,dirty:true},pendingConfirmation:false,note:'已关闭'});
    assert.deepEqual(close('all'),{closing:'all',count:1,pendingConfirmation:false});
    assert.equal(docs.length,0);
    assert.deepEqual(close('unmodified'),{closing:'unmodified',count:0,pendingConfirmation:false});
});

test('恢复标签：等待实际打开完成；历史为空时不把当前页当作恢复结果',async()=>{
    let active={path:'first'};
    const util=createEditorUtil({closedTabs:[{path:'second',name:'second'}],activityLog:{log:()=>undefined},
        openPath:async(path:string)=>{await Promise.resolve(); active={path};}} as any);
    const actions=createAppTabActions({file:()=>active,reopenClosedTab:util.reopenClosedTab,
        findDocByPath:(p:string)=>active.path===p?active:null,appActionDocInfo:(d:any)=>d} as any);
    verify('reopen_closed_tab',await actions.reopen_closed_tab({},{}),{active:{path:'second'},requestedPath:'second',reopened:{path:'second'}});
    verify('reopen_closed_tab',await actions.reopen_closed_tab({},{}),{active:{path:'second'},requestedPath:null,reopened:null});
});

test('连接读写回执共用字段，未批准不写，后端扩展字段不会透传',async()=>{
    const summary={id:'db',name:'N',kind:'mysql',host:'local',port:3306,database:'demo',user:'u',allowEdit:false,updatedAt:12};
    const row={...summary,password:'private',extra:'private'};
    let saves=0;
    const run=createDbAppActions({backend:{DBListConnections:async()=>[row],DBSaveConnection:async()=>{saves++;return row;}}} as any);
    verify('db_list_connections',await run('db_list_connections',{},null),{connections:[summary]});
    const params={...summary,addToWorkspace:false};
    const denied:any=await run('db_save_connection',params,async()=>({approved:false}));
    assert.deepEqual(denied,{saved:false,denied:true,note:'用户拒绝了本次连接配置'});
    assert.equal(saves,0);
    verify('db_save_connection',await run('db_save_connection',params,async()=>({approved:true})),{saved:summary,workspace:'not-added'});
    assert.equal(saves,1);
});

test('三种外部配置回执仅返回本次操作信息，拒绝时后端不写',async()=>{
    let approved=false, writes=0;
    const receipt=async()=>{writes++;return {config:{other:'private'},keyRef:'private',sourceId:'s',bridgePath:'p',tools:['one'],migrated:true};};
    const {runMcpConfigAction:run}=createMcpConfigRunner({
        requestCommandApproval:async()=>({approved}),flash:()=>undefined,mcp:()=>({refresh:()=>undefined}),
        externalToolsConfig:()=>({}),mcpSettings:()=>null,
        backend:{ToolsConfigSaveBridge:receipt,ToolsConfigAddPreset:receipt,ToolsConfigPatchV2:receipt},
    });
    const ctx={session:{},toolMessage:{}};
    const cases=[
        ['set_capability_backends',{capability:'search',backends:[]},{saved:true,capability:'search',migrated:true}],
        ['add_external_preset',{preset:'demo'},{saved:true,sourceId:'s',bridgePath:'p'}],
        ['set_bridge_config',{sourceId:'s',content:'{}'},{saved:true,sourceId:'s',tools:['one']}],
    ] as const;
    for(const [action,params] of cases) assert.match(await run(action,params,ctx),/未允许/);
    assert.equal(writes,0);
    approved=true;
    for(const [action,params,expected] of cases) verify(action,await run(action,params,ctx),expected);
    assert.equal(writes,3);
});

test('新旧外部工具查询仅返回公开字段，动态键下的设置页数据也不透传',async()=>{
    const config={mcpServers:{sample:{env:{TOKEN:'private'},command:'demo',args:['private']}}};
    const view={
        config:{capabilities:{ocr:{autoFallback:true,timeoutMs:500,backends:[{name:'OCR',source:'demo',tool:'read',extra:{key:'private'}}]}}},
        bridges:{demo:{path:'sample',content:'private',tools:['read']},broken:{path:'missing',error:'private'}},
        presets:[{id:'example',tools:['read'],slots:['ocr'],raw:'private'}],
        presetCatalog:{version:'1',count:1,other:'private'},
    };
    const {runMcpConfigAction:run}=createMcpConfigRunner({
        backend:{MCPGetConfig:async()=>config,MCPWriteConfig:()=>assert.fail(),ToolsConfigGetV2:async()=>view},
        flash:()=>undefined,mcp:()=>({getState:()=>({})}),mcpSettings:()=>null,
        requestCommandApproval:()=>assert.fail(),externalToolsConfig:()=>({}),
    });
    for(const action of ['get_external_tools','get_mcp_servers']){
        const value=JSON.parse(JSON.stringify(await run(action,{},{})));
        assert.deepEqual(value,{
            enabled:true, bindings:{},servers:[{name:'sample',command:'demo',argCount:1,enabled:true,cwd:'',
                envKeys:['TOKEN'],enabledTools:[],state:'closed',toolCount:0}],
            capabilities:{ocr:{autoFallback:true,timeoutMs:500,backends:[{name:'OCR',source:'demo',tool:'read'}]}},
            bridges:{demo:{path:'sample',tools:['read'],unavailable:false},broken:{path:'missing',unavailable:true}},
            presets:[{id:'example',tools:['read'],slots:['ocr']}],presetCatalog:{version:'1',count:1},
        });
    }
});

test('终端不存在、空缓冲区、历史超过行数上限三种状态可分辨',()=>{
    const session={id:'s',shell:'pwsh',defaultLabel:'PowerShell',term:{buffer:{active:{
        length:3,getLine:(i:number)=>({translateToString:()=>String(i)})}}}};
    const ui={activeId:'s',open:true,sessions:new Map([['s',session]])};
    let ready=false;
    const actions=createAppStateActions({terminalUI:()=>ready?ui:null} as any);
    const empty={open:false,activeId:'',sessions:[],tailAvailable:false,tailSessionId:'',tail:'',truncated:false};
    assert.deepEqual(actions.get_terminal({}),empty);
    ready=true;
    const current={...empty,open:true,activeId:'s',sessions:[{id:'s',shell:'pwsh',label:'PowerShell',active:true}]};
    assert.deepEqual(actions.get_terminal({id:'unknown'}),current);
    assert.deepEqual(actions.get_terminal({lines:2}),{...current,tailAvailable:true,tailSessionId:'s',tail:'1\n2',truncated:true});
    session.term.buffer.active.length=0;
    assert.deepEqual(actions.get_terminal({}),{...current,tailAvailable:true,tailSessionId:'s'});
});

test('资源管理器选区总数保留，超过 50 行才标记截断',()=>{
    const selection=Array.from({length:51},(_,i)=>({name:String(i),path:'root/'+i,isDir:false}));
    const actions=createAppStateActions({settings:()=>({showSidebar:true}),currentSidebarView:()=>'files',
        explorer:()=>({getSelection:()=>selection,getRoot:()=>'root',getMode:()=>'tree'})} as any);
    for(const count of [51,50]){
        assert.deepEqual(actions.get_explorer(),{visible:true,view:'files',mode:'tree',root:'root',
            selectionCount:count,selection:selection.slice(0,50),truncated:count>50});
        selection.pop();
    }
});
