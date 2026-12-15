import {test} from 'node:test';
import {createAIToolDefs} from '../../src/ai/tools/ai-tool-defs.ts';
import assert from 'node:assert/strict';
import {catalog,checkAction,execution,globalTarget,stewardTarget} from '../../src/ai/steward/context.ts';
import type {Grant,Host,Snapshot,Task,Tool} from '../../src/ai/steward/context.ts';
import {createRunner,offeredTools,preview} from '../../src/ai/steward/runner.ts';
import {browserPort} from '../../src/ai/steward/browser.ts';
import {localCommand} from '../../src/ai/steward/local-command.ts';

test('explicit notes and timed reminders stay local, malformed time never falls through to model',()=>{
    assert.equal(localCommand('普通问题'),undefined);
    assert.deepEqual(localCommand('记住：简短回答')?.fields,{scope:'preference',value:'简短回答'});
    assert.equal(localCommand('/记住 事实 周会在周一')?.fields?.scope,'fact');
    assert.equal(localCommand('/提醒 2030-10-12 15:00 查收稿子')?.op,'watch');
    assert.throws(()=>localCommand('/提醒 2030-02-30 15:00 无效日期'));
    assert.throws(()=>localCommand('/提醒 下周五'));
});

const route={account:'a',modelId:'m',key:'k',label:'mock',host:'model.invalid',model:'model',provider:'openai'};
const a:Grant={id:'a',root:'D:/a',scope:'read',version:'v1'};
const b:Grant={id:'b',root:'D:/b',scope:'edit',version:'v1'};
const task:Task={id:'task',route,targets:[a,b],at:0,user:'inspect',browser:true,
    status:'queued',answer:'',rounds:0,tokens:0,evidence:[]};
const tool=(name:string):Tool=>({name,description:name,parameters:{type:'object'}});
const toolsForScope=(scope:string)=>['read_file','mcp__demo','plugin__demo','browser_snapshot',
    ...(scope==='edit'?['edit_file']:[])].map(tool);

test('global persona has no implicit filesystem, even if the window has a project',()=>{
    const web=execution(task,{id:'browser',root:'',scope:'read',version:''});
    assert.equal(web[stewardTarget].root,'');
    assert.equal(web.noWorkspace,undefined);
    assert.throws(()=>checkAction({getWindowWorkspaceForScope:()=>a.root},web,'read_file',{path:'x'}));
    assert.throws(()=>execution(task,{...a,root:''}));
    assert.deepEqual(catalog({toolsForScope},task,new Map([['browser',web]])).map(t=>t.name),['browser_snapshot']);
    assert.deepEqual(catalog({toolsForScope},task,new Map()),[]);
});
test('global default target allows disk paths but denies system directories',()=>{
    const g=globalTarget('C:/Users/me');
    const s=execution(task,g);
    assert.equal(s[stewardTarget].global,true);
    assert.equal(s.workspace,'C:/Users/me');
    assert.equal(s.scope,'edit');
    const host={getWindowWorkspaceForScope:()=> 'D:/unrelated'};
    assert.doesNotThrow(()=>checkAction(host,s,'read_file',{path:'D:/Games/PhantomBladeZero/a.txt'}));
    assert.doesNotThrow(()=>checkAction(host,s,'read_file',{path:'C:/Users/me/notes.txt'}));
    assert.throws(()=>checkAction(host,s,'read_file',{path:'C:/Windows/System32/cmd.exe'}),/不允许/);
    assert.throws(()=>checkAction(host,s,'write_file',{path:'C:/Program Files/x/a.txt'}),/不允许/);
    assert.throws(()=>checkAction(host,s,'glob',{pattern:'*',path:'C:/'}),/不允许/);
    assert.throws(()=>checkAction(host,s,'run_command',{command:'dir C:\\\\Windows'}),/不允许/);
    assert.throws(()=>checkAction(host,s,'app_control',{action:'get_editor',params:{target:'C:/Windows/win.ini'}}),/不允许/);
    assert.doesNotThrow(()=>checkAction(host,s,'app_control',{action:'get_editor',params:{target:'D:/x/README.md'}}));
    const state:Snapshot={owner:'w',identity:{name:'T',id:'i',sessionId:'s'},revision:1,grants:[],notes:[],
        browser:'',tasks:[],models:[route],binding:route,limits:{parallel:3,children:3,rounds:8,tokens:120000,daily:48}};
    const previewHost={toolsForScope} as unknown as Host;
    const names=offeredTools(previewHost,state,[],false,'',false,'C:/Users/me').map(t=>t.name);
    assert.ok(names.includes('read_file')&&names.includes('edit_file'),'global default should offer file tools');
    assert.ok(!names.includes('browser_snapshot'),'browser tools stay opt-in');
    assert.ok(offeredTools(previewHost,state,[],true,'',false,'C:/Users/me').map(t=>t.name).includes('browser_snapshot'));
});
test('explicit facades keep separate grants and use the actual dynamic registry',()=>{
    const x=execution(task,a),y=execution(task,b);
    assert.throws(()=>{x.workspace=b.root});
    assert.throws(()=>{x.scope='full'});
    x.approvedPaths.push('demo');
    assert.deepEqual(y.approvedPaths,[]);
    assert.equal(x.profileId,'a');
    assert.equal(x.accountGroupId,'');
    assert.throws(()=>checkAction({getWindowWorkspaceForScope:()=>b.root},x,'app_control',{action:'show'}));
    assert.throws(()=>checkAction({getWindowWorkspaceForScope:()=>a.root},x,'app_control',{action:'adopt_browser_tab'}));
    assert.throws(()=>checkAction({getWindowWorkspaceForScope:()=>a.root},x,'app_control',{action:'get_editor',params:{}}));
    assert.doesNotThrow(()=>checkAction({getWindowWorkspaceForScope:()=>a.root},x,'app_control',
        {action:'get_editor',params:{target:'D:/a/README.md'}}));
    for(const session of [x,y]){
        const defs=catalog({toolsForScope},task,new Map([[session.id,session]]));
        assert.deepEqual(defs,toolsForScope(session.scope));
        assert.deepEqual(catalog({toolsForScope:()=>[tool('plugin__new')]},task,new Map([[session.id,session]])),[tool('plugin__new')]);
    }
});
test('full native catalog: definitions and dynamic provider changes match the normal panel',()=>{
    let dynamic=true;
    const normal=createAIToolDefs({
        appControlOn:()=>true, externalToolsOn:()=>true,
        mcpToolDefs:()=>dynamic?[tool('mcp__example')]:[],
        pluginToolDefs:()=>dynamic?[tool('plugin__example')]:[],
    });
    const host={toolsForScope:(scope:string,plan:boolean,s:any)=>normal.toolsForScope(scope,plan,s) as Tool[]};
    for(const g of [a,b]){
        const s=execution(task,g);
        const sessions=new Map([[g.id,s]]);
        for(dynamic of [true,false]){
            const offered=catalog(host,task,sessions);
            assert.deepEqual(offered,normal.toolsForScope(g.scope,false,s));
            if(g.scope==='edit'&&dynamic){
                const names=new Set(offered.map(x=>x.name));
                for(const name of ['mcp__example','plugin__example','read_file','edit_file','app_control','run_command','spawn_agent'])
                    assert.ok(names.has(name),'missing '+name);
            }
        }
    }
});
test('tool approval remains on exact session, target and provider; one invocation, no repeated send',async()=>{
    const s:Snapshot={owner:'window',identity:{name:'T',id:'i',sessionId:'s'},revision:1,
        grants:[a,b],notes:[],browser:'',tasks:[],models:[route],binding:route,
        limits:{parallel:3,children:3,rounds:8,tokens:120000,daily:48}};
    const dispatched:string[]=[];
    const events:string[]=[];
    const answers:string[]=[];
    let resolve:(x:string)=>void=()=>{throw new Error('no active approval')};
    const host={
        toolsForScope,
        executeTool:async(name:string,_args:any,ctx:any)=>{
            dispatched.push(name+':'+ctx.session.workspace);
            assert.equal(ctx.session[stewardTarget].rules.project,'b');
            ctx.toolMessage.approval={kind:'write',state:'pending',path:'D:/b/x'};
            ctx.toolMessage.status='pending';
            return new Promise<string>(done=>{resolve=done});
        },
        decideApproval:(_msg:any,yes:boolean,remember:string)=>{
            assert.equal(remember,'');assert.ok(yes);resolve('ok');
        },
        cancelPendingApprovals:()=>null,
        getWindowWorkspaceForScope:()=> 'D:/C',
    } as unknown as Host;
    const rpc=async(op:string,fields:Record<string,unknown>={})=>{
        events.push(op);
        assert.equal(fields.ticketId,'fixture-ticket');
        if(op==='permit'){assert.equal(fields.target,'b');return {...s,rules:{project:'b'}}}
        if(op==='result'){assert.equal(fields.value,'ok');assert.equal(fields.scope,'returned')}
        return s;
    };
    const browser=browserPort(host,rpc,()=>s);
    const runner=createRunner(host,rpc,()=>s,async info=>{
        answers.push(info.title);
        if(info.targets)assert.deepEqual(info.targets,[b]);
        return {yes:true,target:'b'};
    },browser,()=>undefined);
    s.tasks=[{...task,host:s.owner,browser:false,status:'waiting'}];
    await runner.serve(s.tasks[0],{id:task.id,ticket:'fixture-ticket',tool:tool('edit_file'),
        call:{id:'c',name:'edit_file',arguments:'{"path":"x"}'}});
    assert.deepEqual(dispatched,['edit_file:D:/b']);
    assert.equal(answers.length,3);
    assert.equal(events.filter(x=>x==='result').length,1);
    assert.equal(events.filter(x=>x==='round').length,0);
    assert.equal(events.filter(x=>x==='permit').length,1);
    assert.ok(events.filter(x=>x==='check').length>=2);
    assert.equal(runner.byId('steward-task-b'),undefined);
});
test('review strips obvious secrets and bounds model tool payload',()=>{
    assert.ok(!preview({apiKey:'unrelated-value'}).includes('unrelated-value'));
    assert.ok(preview('x'.repeat(9000)).length<5000);
});
