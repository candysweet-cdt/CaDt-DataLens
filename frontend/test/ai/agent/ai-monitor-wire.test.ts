import test from 'node:test';
import assert from 'node:assert/strict';
import {createMonitorPublisher, subscribeMonitor, collectMonitorRows, type MonitorRow, type Wire} from '../../../src/ai/agent/ai-monitor-wire.ts';

const fakeBus = () => {
    const ports = new Map<string,Set<Wire>>();
    function open(name:string):Wire {
        const group=ports.get(name) || new Set<Wire>(); ports.set(name,group);
        const w:Wire={onmessage:null,postMessage(data) { for(const peer of [...group]) if(peer!==w) peer.onmessage?.({data}); },close(){group.delete(w);}};
        group.add(w);return w;
    }
    return {open, count:()=>[...ports.values()].reduce((n,v)=>n+v.size,0)};
};
test('真形状的请求 ID 只由 owner 精确认领；两会话与并发群成员分别替换快照，重开可追及',()=>{
    const bus=fakeBus(); const target={id:'g',kind:'group' as const};
    const frames:MonitorRow[]=[];const on=(row:MonitorRow)=>frames.push(row);
    const off=subscribeMonitor(target,on,bus.open)!;
    const state=(key:string,text:string)=>({key,text,name:key,ts:1,mid:'',note:''});
    let one='甲', two='乙';
    const a=createMonitorPublisher(target,()=>state('g#agent-a-1',one),bus.open)!;
    const b=createMonitorPublisher(target,()=>state('g#agent-b-2',two),bus.open)!;
    const c=createMonitorPublisher({id:'g2',kind:'group'},()=>state('g2#agent-a-1','不应出现'),bus.open)!;
    one+='甲';a.finish();b.finish(); c.finish();
    const result=collectMonitorRows([],[...frames,...frames],true);
    assert.deepEqual(result.map(x=>x.text),['甲甲','乙']); assert.equal(result.some(x=>x.live),false);
    off();const d=createMonitorPublisher(target,()=>state('g#agent-c-3','打开前即有的全文'),bus.open)!;
    const latest:MonitorRow[]=[]; const reopen=subscribeMonitor(target,r=>latest.push(r),bus.open)!;
    assert.equal(latest.at(-1)?.text,'打开前即有的全文');d.finish();reopen();assert.equal(bus.count(),0);
});
test('发布和订阅共用旧版频道名，转义 ID 且区分普通会话和群聊',()=>{
    const bus = fakeBus();
    const opened: string[] = [];
    const open = (name: string) => { opened.push(name); return bus.open(name); };
    const id = 's:/%';
    for (const kind of ['session','group'] as const) {
        const publisher = createMonitorPublisher({kind,id},()=>null,open);
        const unsubscribe = subscribeMonitor({kind,id},()=>{},open);
        assert.ok(publisher && unsubscribe);
        publisher.finish();
        unsubscribe();
    }
    assert.deepEqual(opened, [
        'cadt-monitor-v1:session:s%3A%2F%25', 'cadt-monitor-v1:session:s%3A%2F%25',
        'cadt-monitor-v1:group:s%3A%2F%25', 'cadt-monitor-v1:group:s%3A%2F%25',
    ]);
    assert.equal(bus.count(),0);
});
test('历史和尾随的交界用持久身份匹配，同文不同条不折叠；完成前旧快照不得覆盖磁盘',()=>{
    const disk=[{role:'assistant',_mid:'m1',ts:10,content:'同一句'},{role:'assistant',_mid:'m2',ts:11,content:'同一句'}];
    const row:MonitorRow={key:'s#1-1',ts:11,mid:'m2',text:'同一句！',name:'',note:'',rev:2,epoch:'e',ended:false};
    const result=collectMonitorRows(disk,[row,{...row,rev:1,text:'同'}],false);
    assert.deepEqual(result.map(x=>x.text),['同一句','同一句！']);assert.ok(result[1].live);
});
test('同目标并发订阅互不覆盖、只解绑自己，投影仅有公开字段',()=>{
    const bus=fakeBus(),a:MonitorRow[]=[],b:MonitorRow[]=[];
    const t={id:'test',kind:'session' as const};let text='开始';
    const pub=createMonitorPublisher(t,()=>({text,key:'r',ts:1,mid:'m',name:'',note:'',reasoning:'NOT_PUBLIC'}),bus.open)!;
    const offA=subscribeMonitor(t,r=>a.push(r),bus.open)!;
    const offB=subscribeMonitor(t,r=>b.push(r),bus.open)!;
    pub.flush();assert.equal(a.at(-1)?.text,'开始');assert.equal(b.at(-1)?.text,'开始');
    offB();text='完成';pub.finish();assert.ok(a.at(-1)?.ended);assert.equal(b.at(-1)?.text,'开始');
    assert.ok(!JSON.stringify(a).includes('NOT_PUBLIC'));offA();assert.equal(bus.count(),0);
});

test('同长度的过时磁盘正文不能回盖已结束的实时投影',()=>{
    const r:MonitorRow={key:'x',mid:'m',epoch:'e',ts:4,name:'',note:'',text:'新文',rev:2,ended:true};
    assert.equal(collectMonitorRows([{role:'assistant',_mid:'m',content:'旧文'}],[r],false)[0].text,'新文');
});

test('WebView 缺少随机 UUID 时只关闭监控功能，不建通道、不影响 owner',()=>{
    const desc=Object.getOwnPropertyDescriptor(globalThis,'crypto');
    Object.defineProperty(globalThis,'crypto',{configurable:true,value:{randomUUID(){throw Error('unsupported context');}}});
    try{
        const bus=fakeBus(),t={id:'s',kind:'session' as const};
        assert.equal(createMonitorPublisher(t,()=>null,bus.open),null);assert.equal(subscribeMonitor(t,()=>{},bus.open),null);assert.equal(bus.count(),0);
    }finally{if(desc)Object.defineProperty(globalThis,'crypto',desc);else Reflect.deleteProperty(globalThis,'crypto');}
});

test('原窗 pagehide 通知指定来源离线并解绑；缓存暂停不当成退出',()=>{
    const desc=Object.getOwnPropertyDescriptor(globalThis,'window'),host=new EventTarget();
    Object.defineProperty(globalThis,'window',{configurable:true,value:host});
    try{
        const bus=fakeBus(),t={id:'s',kind:'session' as const},events:string[]=[];
        const off=subscribeMonitor(t,()=>{},bus.open,e=>events.push(e))!;
        const pub=createMonitorPublisher(t,()=>({key:'r',text:'正文',name:'',mid:'',ts:2,note:''}),bus.open)!;
        host.dispatchEvent(Object.assign(new Event('pagehide'),{persisted:true}));assert.equal(bus.count(),2);
        host.dispatchEvent(Object.assign(new Event('pagehide'),{persisted:false}));assert.equal(bus.count(),1);
        assert.equal(events.filter(x=>x==='owner-away').length,1);pub.finish();off();assert.equal(bus.count(),0);
    }finally{if(desc)Object.defineProperty(globalThis,'window',desc);else Reflect.deleteProperty(globalThis,'window');}
});
