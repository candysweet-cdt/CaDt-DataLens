// 验证原始消息的独立持久化、跨进程续跑与浏览器只读回放。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../../_helpers/ui-browser.ts';
import {commitAgentHistory,createAgentHistoryWriter} from '../../../src/ai/agent/agent-history.ts';
import {createAISubagents} from '../../../src/ai/agent/ai-subagents.ts';
import {agentDisplayMessage} from '../../../src/ai/agent/agent-transcript.ts';

test('子代理回报按来源展示，用户正文和模型上下文不被改写',()=>{
    const job={role:'user',notice:true,content:'［下级代理回报］ ［后台命令 · bg-72］已结束'};
    const display=agentDisplayMessage(job);
    assert.equal(display.app.kind,'bgjob');
    assert.equal(display.app.agentReport,true);
    assert.equal(display.app.label,'后台命令 · bg-72');
    assert.equal(display.content,'已结束');
    assert.equal(job.content,'［下级代理回报］ ［后台命令 · bg-72］已结束');
    for(const label of ['下级代理回报','上级代理消息'])
        assert.equal(agentDisplayMessage({...job,content:'［'+label+'］ 内容'}).app.label,label);
    for(const user of [{...job,notice:false},{...job,content:'［用户插话］ 继续'}])
        assert.equal(agentDisplayMessage(user),user);
});

function makeSub():any {
    return {id:'sub-child',key:'key',toolCallId:'call',rootSessionId:'s1',parentSessionId:'sub-parent',
        task:'派单',state:'running',profile:{apiKey:'SECRET'},session:{messages:[],changes:[],systemPrompt:'SYSTEM'}};
}

test('完整记录跨越内存上限和多次压缩，冷唤醒和重启续跑只追加新消息', async()=>{
    const rows:any[]=[];
    const backend={async AISessionAppendAgentHistory(root:string,id:string,payload:string) {
        assert.equal(root,'s1');
        assert.equal(id,'sub-child');
        assert.doesNotMatch(payload,/SECRET|SYSTEM|_transient/);
        rows.push(JSON.parse(payload));
    }};
    const sub=makeSub();
    const writer=createAgentHistoryWriter(backend,assert.fail);
    const tool={role:'tool',arguments:'{"path":"x"}',status:'running',content:'',_transient:'SECRET'};
    sub.session.messages.push({role:'user',content:sub.task},tool);
    await writer.capture(sub);
    assert.equal(rows[0].events.length,1);
    const full='长文本'.repeat(500000)+'最后一字';
    tool.content=full;
    tool.status='done';
    sub.session._agentHistoryChanges.push({path:'a',added:2},{path:'b',removed:3});
    const saved=writer.capture(sub);
    tool.content='压缩后';
    await saved;
    await writer.capture(sub);
    assert.equal(rows[1].events[0].content,full);
    assert.deepEqual(rows[1].events.slice(1).map((m:any)=>m.path),['a','b']);
    for (let n=0;n<221;n++) {
        sub.session.messages.push({role:'assistant',content:'回'.repeat(2100)+n,status:'done'});
        await writer.capture(sub);
        if (n===80 || n===160) {
            await writer.capture(sub,[{role:'compact',content:'摘要'}]);
            sub.session.messages.splice(0,65);
        }
    }
    sub.state='done';
    await writer.capture(sub,[{role:'finish'}]);
    sub.state='running';
    await writer.capture({...sub,flow:{roundNo:2}});
    const resumed=createAgentHistoryWriter(backend,assert.fail);
    sub.session=structuredClone(sub.session);
    resumed.restore(sub.session,rows.at(-1).info);
    sub.session.messages.push({role:'user',content:'续跑'});
    await resumed.capture(sub);
    const events=rows.flatMap(row=>row.events);
    assert.equal(events.filter(row=>row.role==='assistant').length,221);
    assert.equal(events.filter(row=>row.role==='compact').length,2);
    assert.deepEqual(events.filter(row=>row.role==='user').map(row=>row.content),['派单','续跑']);
    assert.equal(events.at(-3).content,'回'.repeat(2100)+'220');
});

test('写盘失败保留快照并按原批次重试，确认后只移除本次完成的任务',async()=>{
    const sub=makeSub(), failures:string[]=[], keys:string[]=[];
    const owner:any={agentRuns:[{id:sub.id,state:'done'},{id:'sub-other',state:'running'}]};
    const writer=createAgentHistoryWriter({async AISessionAppendAgentHistory(_root,_id,data){
        keys.push(JSON.parse(data).key);
        if (keys.length<3) throw Error('disk full');
    }},e=>failures.push(e));
    sub.state='done';
    await writer.capture(sub,[{role:'finish'}],info=>commitAgentHistory(owner,info));
    assert.equal(failures.length,1);
    assert.equal(owner.agentRuns.length,2);
    assert.equal(owner._agentHistory,undefined);
    await writer.capture(sub);
    assert.equal(new Set(keys).size,1);
    assert.equal(keys.length,3);
    assert.deepEqual(owner.agentRuns,[{id:'sub-other',state:'running'}]);
    assert.equal(owner._agentHistory[0].id,sub.id);
    commitAgentHistory(owner,{id:'sub-other',state:'done'});
    assert.equal(owner.agentRuns.length,1,'旧结算回执不得删除已经唤醒的任务');
});

for(const limited of [false,true]) test('重试、工具调用和最终答复经过真实子代理事件链 · '+(limited?'预算收尾':'普通续轮'),async()=>{
    const noop=()=>undefined, rows:any[]=[], saves:any[]=[], sent:string[]=[];
    const deps:any={
        panel:{addEventListener:noop,querySelector:()=>null},ui:{refreshToolWrap:noop,renderSessionList:noop},
        getConfig:()=>({retryMax:2}),getSessions:()=>[],agentViews:[],saveAgentRun:(s:any)=>saves.push(s),
        backend:{
            AISendChat:(id:string)=>sent.push(id),
            AISessionAppendAgentHistory:async(_r:string,_id:string,data:string)=>rows.push(JSON.parse(data)),
            AIArtifactWrite:()=>rows.push('legacy'),
        },
        executeTool:async(_name:string,_args:any,ctx:any)=>{
            ctx.session.changes.push({relPath:'code.ts',added:4});
            return '工具'.repeat(3000);
        },
        newAssistantMessage:()=>({role:'assistant',status:'streaming',content:''}),
        buildApiMessages:(s:any,i:number)=>s.messages.slice(0,i),
    };
    const runtime=createAISubagents(new Proxy(deps,{get:(obj,key)=>obj[key]??noop}));
    const sub=makeSub(), id='sub-child#1-1', assistant=deps.newAssistantMessage();
    Object.assign(sub,{maxRounds:limited?2:0,depth:1,startedAt:Date.now(),inbox:{step:[],turn:[]},capabilities:{tools:{allow:['read_file']}},
        flow:{assistant,roundId:id,roundNo:1,baseRound:1,profileCfg:{},toolCalls:new Map()}});
    sub.session.messages.push({role:'user',content:sub.task},assistant);
    assistant.content='断线前';
    runtime.handleSubEvent('ai-error',{id,retryable:true,message:'重试'},sub);
    const argsDelta='{"path":"code.ts"}';
    runtime.handleSubEvent('ai-toolcall',{id:sent[0],index:0,callId:'c',name:'read_file',argsDelta},sub);
    runtime.handleSubEvent('ai-done',{id:sent[0],finishReason:'tool'},sub);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(!!sub.flow.wrapUp,limited);
    assert.deepEqual(sub.session.messages.filter((m:any)=>m.status==='streaming'),[sub.flow.assistant]);
    if(limited) assert.match(sub.session.messages.at(-2).content,/轮次预算已用尽/);
    sub.flow.assistant.content='回复'.repeat(3000);
    runtime.handleSubEvent('ai-done',{id:sent[1],finishReason:'stop'},sub);
    await new Promise(resolve=>setImmediate(resolve));
    assert.ok(!rows.includes('legacy'));
    const events=rows.flatMap(row=>row.events);
    assert.ok(!sub.session.messages.some((m:any)=>m.status==='streaming'));
    assert.deepEqual(events.map(e=>e.role),['user','assistant','retry','assistant','tool','change',...(limited?['user']:[]),'assistant','finish']);
    assert.equal(events[1].content,'断线前');
    assert.equal(events[4].arguments,argsDelta);
    assert.equal(events[4].content,'工具'.repeat(3000));
    assert.equal(events.at(-2).content,'回复'.repeat(3000));
    assert.equal(saves.at(-1).historySaved,true);
});

test('历史直接进入对话，工具结果和差异只读，分页与续跑不重复',t=>{
    const css=readFileSync(new URL('../../../src/styles/ai/summary.css',import.meta.url),'utf8');
    inBrowser(t,['./src/ai/agent/agent-history-view.ts','./src/ai/chat/ai-message-render.ts'],async(api,check)=>{
        const root=document.createElement('div'),header=document.createElement('div'),body=document.createElement('div');
        root.className='conversation-view';
        body.className='conversation-body';
        body.textContent='原会话';
        root.append(header,body);
        document.body.append(root);
        const args='<img src=x onerror=alert(1)>', result='输出'.repeat(5000)+'最后';
        const reads:any[]=[];
        const backend={async AISessionReadAgentHistory(session:string,id:string,before:number){
            reads.push([session,id,before]);
            return JSON.stringify(before?{before:0,batches:[[{role:'user',from:'agent',content:'早期派单'},
                {role:'user',notice:true,content:'［下级代理回报］ 测试通过'}]]}:
                {before:500,batches:[[{role:'tool',name:'write_file',arguments:args,content:result,approval:{diff:'修改细节'}}],
                    [{role:'finish',status:'done'}]]});
        }};
        const renderer=api.createAIMessageRender({msgHost:()=>body});
        const redraw=()=>{
            const messages:any[]=[];
            view.project(null,messages);
            body.replaceChildren();
            messages.forEach((m,i)=>renderer.renderMessage(m,i,{messages},body));
        };
        const view=api.mountAgentHistory({root,ui:{body},subId:'sub-child',sessionId:'root'},backend,redraw);
        view.sync({rootSessionId:'root'},null);
        await Promise.resolve();
        check(reads.length===1 && !header.children.length && body.querySelector('.ai-msg.tool'),'自动加载到消息区');
        const panel=body;
        for (const details of panel.querySelectorAll('details')) {
            details.open=true;
            details.dispatchEvent(new Event('toggle'));
        }
        check(!panel.querySelector('img') && panel.textContent.includes(args),'参数严格按文本呈现');
        check(panel.textContent.includes(result) && panel.textContent.includes('修改细节'),'长结果与差异');
        const older=root.querySelector('button')!;
        older.click();
        await Promise.resolve();
        check(older.hidden && panel.textContent.includes('早期派单'),'向前分页');
        check(panel.querySelector('.ai-parent-instruction .ai-dialogue-text')?.textContent==='早期派单','回放沿用派单展示');
        check(panel.querySelector('.ai-agent-report .ai-dialogue-text')?.textContent==='测试通过','回放独立展示下级回报');
        check(reads[1].join('/')==='root/sub-child/500','分页归属');
        const current=[{role:'tool',name:'write_file',content:result},{role:'assistant',status:'streaming',content:'继续'}];
        const merged=current.slice();
        view.project({messages:current},merged);
        check(merged.length===4 && merged[2]===current[0] && merged[3]===current[1],'保留压缩前的派单和回报，重叠处使用实时对象');
        check(current.length===2,'历史不写回模型上下文');
        view.dispose();
    },css,'',{strict:true});
});

test('历史加载可重试，保留同文不同轮消息，过期回调不能覆盖当前对话',t=>{
    inBrowser(t,['./src/ai/agent/agent-history-view.ts'],async(api,check)=>{
        const root=document.createElement('div'),body=document.createElement('div');
        root.append(body);
        document.body.append(root);
        let reads=0,draws=0,resolveLate:any;
        const repeated={role:'user',content:'继续'};
        const page=JSON.stringify({before:0,batches:[[{...repeated,ts:1},
            {role:'assistant',content:'**收到** <img src=x> <script>alert(1)</script>'},{...repeated,ts:2}]]});
        const history=api.mountAgentHistory({ui:{body},sessionId:'root',subId:'sub-a'},{
            AISessionReadAgentHistory(){
                reads++;
                if(reads===1) return Promise.reject(Error('临时失败'));
                if(reads===2) return Promise.resolve(page);
                return new Promise(resolve=>{resolveLate=resolve;});
            },
        },()=>draws++);
        const session={messages:[{...repeated,ts:2}]};
        history.sync({rootSessionId:'root'},session);
        await Promise.resolve();
        const retry=root.querySelector('button')!;
        check(retry.textContent==='重试' && !retry.hidden,'读失败可以重试');
        retry.click();
        await Promise.resolve();
        const messages=session.messages.slice();
        history.project(session,messages);
        check(messages.length===3 && messages[0].ts===1 && messages[2].ts===2,'同文多轮按时间对齐');
        const wrap=document.createElement('div');
        api.renderSavedAgentMessage(wrap,messages[1]);
        check(wrap.querySelector('strong')?.textContent==='收到' && !wrap.querySelector('img,script,iframe'),'历史 Markdown 无活动内容');
        history.sync({rootSessionId:'root'},null);
        const count=draws;
        history.dispose();
        resolveLate(page);
        await Promise.resolve();
        check(draws===count,'关闭后丢弃迟到页');
    });
});

test('重启后无内存记录与派单卡，详情自动打开指定根会话下的嵌套历史',t=>{
    const html=readFileSync(new URL('../../../index.html',import.meta.url),'utf8');
    const fixture=html.match(/<button type="button" id="ai-scroll-btn"[\s\S]*?(?=<div id="ai-session-pop")/)![0]+'</div></div>';
    const css=readFileSync(new URL('../../../src/styles/ai/summary.css',import.meta.url),'utf8');
    inBrowser(t,['./src/ai/agent/agent-conversation.ts','./src/ai/chat/ai-input-stack.ts'],async(api,check)=>{
        const root=document.createElement('section');
        document.body.append(root);
        const noop=()=>{};
        const saved={id:'sub-child',key:'reg',name:'执行',rootSessionId:'root',parentSessionId:'sub-parent',
            toolCallId:'call',depth:2,state:'done',rounds:82};
        const owner={id:'root',messages:[],_agentHistory:[saved,{id:'sub-parent',name:'上级',rootSessionId:'root'}]};
        const reads:string[]=[];
        const stack=api.createAIInputStack({
            view:{ui:{updateContextCount:noop,updateSendState:noop},settings:{},el:{input:document.querySelector('#ai-input')},
                flash:noop,showNote:noop,showContextMenu:noop},
            files:{backend:{},nextAttachSeq:()=>1,listSkills:async()=>[]},menu:{canExpand:()=>true},
            turn:{streams:new Map(),currentSession:()=>owner,sessionById:noop,compactOf:noop,isSessionBusy:()=>false},
            commands:{},pending:{},mailbox:{},expand:{},
        });
        const records=new Map();
        let projected:any,activity:any;
        const adapter=api.createAgentConversation({el:{},agentRegistry:new Map(),getSessions:()=>[owner],sessionById:id=>id===owner.id?owner:null,
            backend:{async AISessionReadAgentHistory(id,sub,before){
                reads.push([id,sub,before].join('/'));
                return JSON.stringify({before:0,batches:[[{role:'assistant',content:'执行完成'},
                    {role:'change',path:'D:/w/a.ts',added:3}]]});
            }},
            conversation:{build:stack.sessionPorts.buildComposer,transcript:{render:(_body,data)=>{projected=data;return true;}},
                mountActivity:()=>({refresh:data=>{activity=data;},dispose:noop})}},
            {subAgents:new Map(),subAgentRecords:records,subAgentTranscripts:new Map(),canReviveRecord:r=>({ok:r.continuable}),
                agentStateBadge:()=>document.createElement('span')});
        const spec={sessionId:'root',subId:'sub-child',toolCallId:'call'};
        const view=adapter.mountAgentView(root,spec);
        await Promise.resolve();
        check(reads.join(',')==='root/sub-child/0','只读取当前根会话指定的子代理');
        check(projected.messages[0].content==='执行完成' && !root.querySelector('.agent-history-toggle'),'直接渲染历史对话');
        check(activity.changes.length===1 && activity.changes[0].added===3,'历史变更进入摘要');
        check(root.querySelector('.ai-agent-view-parent')?.textContent==='上级','保留层级');
        check(getComputedStyle(view.ui.root).display==='none','只读历史隐藏输入');
        adapter.unmountAgentView(root);
        adapter.mountAgentView(root,{...spec,sessionId:'other'});
        await Promise.resolve();
        check(reads.length===1 && !root.querySelector('article'),'其他会话不得读取原记录');
        adapter.unmountAgentView(root);
        const placeholder={role:'assistant',status:'streaming',content:''};
        const record={...saved,continuable:false,resumeReason:'已完成，无需续跑',session:{messages:[
            placeholder,{role:'user',notice:true,content:'［下级代理回报］ 总结'},{role:'assistant',content:'结果',status:'done'},
        ]}};
        records.set(saved.id,record);
        const done=adapter.mountAgentView(root,spec);
        check(done.ui.root.hidden && !done.ui.stats.classList.contains('hidden'),'只读完成态收起输入并保留轮次');
        check(!done.head.textContent.includes('上下文已回收'),'正常完成不误报回收');
        check(projected.messages.length===2 && projected.messages[1].content==='结果','回放跳过过期加载占位');
        check(projected.messages[0].app.label==='下级代理回报','回报投影成应用消息');
        check(record.session.messages[0]===placeholder && placeholder.status==='streaming','不改写原记录');
        adapter.unmountAgentView(root);
        record.continuable=true;
        check(!adapter.mountAgentView(root,spec).ui.root.hidden,'可唤醒时保留输入');
        adapter.unmountAgentView(root);
    },css,fixture,{strict:true});
});
