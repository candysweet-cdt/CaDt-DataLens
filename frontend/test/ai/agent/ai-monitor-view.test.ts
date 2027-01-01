// 实际 Go 形状 ({id,delta}) 走 owner 的真实分派。监控不注册裸流或写操作。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../../_helpers/ui-browser.ts';
import {createAITurnRuntime} from '../../../src/ai/turn/ai-turn-runtime.ts';
import {subscribeMonitor,normalizeReplayRow,collectMonitorRows,type MonitorRow} from '../../../src/ai/agent/ai-monitor-wire.ts';
import {publishMember} from '../../../src/ai/agent/ai-monitor-owned.ts';

test('会话监控和群聊监控仅排版助手公式，长记录不会挤掉公式', t => {
    const css = ['node_modules/katex/dist/katex.min.css', 'src/styles/windows/aux-window.css', 'src/styles/windows/monitor.css']
        .map(path => readFileSync(new URL('../../../' + path, import.meta.url), 'utf8')).join('\n');
    inBrowser(t, ['./src/ai/agent/ai-monitor-view.ts'], async (api, check) => {
        const host = document.createElement('div');
        host.style.cssText = 'height:220px;width:240px';
        document.body.append(host);
        const content = '变量 \\(x\\)\n\\[\\frac{1}{x}\\]';
        const messages = ['user', 'assistant', 'assistant', 'assistant'].map(role => ({role, content}));
        const backend = {
            AISessionRead: async () => messages.map(m => JSON.stringify({t: 'msg', m})).join('\n') + '\n',
            AIGroupRead: async () => messages.map(m => JSON.stringify({kind: 'msg', ...m})).join('\n') + '\n',
        };
        for (const kind of ['session', 'group']) {
            const view = api.createAIMonitorView({kind, sessionId: 'test-math', backend});
            view.mount(host);
            await view.reloadForTest();
            check(host.querySelector('.monitor-row-user .monitor-row-text')?.textContent === content, '用户原文');
            check(host.querySelectorAll('.monitor-row-assistant .katex').length === 6, '助手公式');
            const row = host.querySelector<HTMLElement>('.monitor-row-assistant')!;
            check(row.clientHeight >= row.scrollHeight, '滚动查看完整记录，不能把消息压扁');
            view.dispose();
        }
    }, css);
});

const channels=new Map<string,Set<LocalPort>>();
class LocalPort{
    name:string;onmessage:((e:{data:unknown})=>void)|null=null;
    constructor(name:string){this.name=name;const p=channels.get(name)||new Set();p.add(this);channels.set(name,p);}
    postMessage(data:unknown){for(const other of channels.get(this.name)||[])if(other!==this)other.onmessage?.({data});}
    close(){channels.get(this.name)?.delete(this);}
}
function windowMock(t:{after:(fn:()=>void)=>unknown}){
    const original=Object.getOwnPropertyDescriptor(globalThis,'window');
    Object.defineProperty(globalThis,'window',{value:{BroadcastChannel:LocalPort},configurable:true});
    t.after(()=>{if(original)Object.defineProperty(globalThis,'window',original);else Reflect.deleteProperty(globalThis,'window');channels.clear();});
}
test('来自 Go 批处理器的 id 匹配当前普通流；投影幂等、保留连字、别窗/压缩/标题/子代理不进入普通会话',t=>{
    windowMock(t);
    const rows:MonitorRow[]=[];const stop=subscribeMonitor({id:'s1',kind:'session'},r=>rows.push(r))!;
    const runtime=createAITurnRuntime({current:()=>null,view:{visible:()=>false,sync(){}},clearUnread(){},onTurnState(){},inner:async()=>{},flushNotices(){}});
    const make=(sid:string)=>({sessionId:sid,roundId:sid+'#4-1',assistant:{ts:42,content:'',status:'streaming',reasoning:''},finished:false,toolCalls:new Map()});
    const a=make('s1'),b=make('s10');a.assistant.reasoning='NOT_PUBLIC';a.toolCalls.set(0,{name:'File',arguments:'NOT_PUBLIC'});runtime.attachStream(a);runtime.attachStream(b);
    const handlers={'ai-chunk':(s:typeof a,p:{delta:string})=>s.assistant.content+=p.delta,'ai-done':()=>{}};
    for(const id of ['s10#4-1','s1#compact-12','title-xx','sub-1#4-1'])runtime.deliver('ai-chunk',{id,delta:'旁路'},handlers);
    runtime.deliver('ai-chunk',{id:'s1#4-1',delta:'哈'},handlers);runtime.deliver('ai-chunk',{id:'s1#4-1',delta:'哈'},handlers);
    runtime.deliver('ai-done',{id:'s1#4-1',finishReason:'stop'},handlers);
    assert.equal(JSON.stringify(rows).includes('NOT_PUBLIC'),false);assert.equal(rows.at(-1)?.text,'哈哈');assert.ok(rows.every(r=>r.key==='s1#4-1'));assert.equal(rows.at(-1)?.ended,true);
    assert.equal(runtime.owns(a),true);stop();assert.equal(runtime.owns(a),true);runtime.detachStream(a);runtime.detachStream(b);
});
test('群成员公开流不外泄私有推理、工具参数和群协议块；工具续轮同 id 仍替换而非拼接',t=>{
    windowMock(t);const rows:MonitorRow[]=[];const off=subscribeMonitor({kind:'group',id:'g'},r=>rows.push(r))!;
    const s={groupId:'g',roundId:'g#agent-a-1',agentName:'成员 A',startedAt:8,content:'给全群的',thinking:'不应展示',toolSteps:['不应展示']};
    const pub=publishMember(s)!;
    s.content='新回复\n```group\n{"private":"不应展示"}';pub.flush();pub.finish();
    assert.equal(collectMonitorRows([],rows,true).at(-1)?.text,'新回复\n');
    assert.equal(JSON.stringify(rows).includes('不应展示'),false);off();
});
test('日志公共投影：不同角色不串，空非用户行忽略',()=>{
    assert.deepEqual(normalizeReplayRow({role:'assistant',agentName:'甲',content:'你好'}),{role:'assistant',name:'甲',text:'你好'});
    assert.deepEqual(normalizeReplayRow({kind:'user',text:''}),{role:'user',name:'',text:''});
    assert.equal(normalizeReplayRow({role:'tool',content:''}),null);assert.equal(normalizeReplayRow(null),null);
});
