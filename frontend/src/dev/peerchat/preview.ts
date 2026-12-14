// 浏览器开发模式只展示合成数据。生产版和端到端测试走同一 Go Hub。
import {peerExample, type API, type Message, type Room, type Send, type Snapshot} from '../../types/peerchat/protocol.ts';

export function peerPreview(notify: (id: string)=>void): API {
    const rooms = new Map<string, Snapshot>();
    const replies = new Map<string,{id:string;targets:string[]}>();
    const turn = new Map<string,number>();
    function find(id: string) {
        const s=rooms.get(id);
        if(!s) throw new Error('房间不存在');
        return s;
    }
    function changed(s: Snapshot) { s.revision++; notify(s.room.id); }
    function finish(s: Snapshot,m: Message,stop=false) {
        if(m.status!=='streaming')return;
        m.status=stop?'cancelled':'done';
        const examples = ["想看销售需求，按下单日归到 3 月。","想看资金回笼，按到账日归到 4 月。","订单号只算一次，别把跨月当成两笔交易。","并排列出下单月和到账月，再单独看跨月差异。","组内先约定日期使用的时区，避免月末边界偏差。","退款不要直接冲掉下单数，另列退款金额。","我会为每笔订单保留两个日期，方便核查。","图标题标清是下单趋势还是到账趋势。"];
        const example = s.messages.find(msg=>msg.id===m.replyTo)?.text===peerExample;
        const index=s.room.members.findIndex(member=>member.id===m.memberId);
        m.text=stop?'已停止':example?examples[index]:'浏览器演示已收到消息，未调用真实模型。';
        m.input=stop?0:680;
        m.output=stop?0:40;
        s.usage.input+=m.input;s.usage.output+=m.output;
        s.usage.held-=m.held;m.held=0;
        changed(s);
    }
    return {
        async PeerRooms(){return [...rooms.values()].map(s=>s.room).reverse();},
        async PeerRoomCreate(title: string,names: string[]){
            if(!title.trim()||names.length<2||names.length>8||names.some(n=>!n.trim()))throw new Error('请输入群名和 2–8 位成员');
            const room: Room={id:crypto.randomUUID(),title,members:names.map(name=>({id:crypto.randomUUID(),name}))};
            rooms.set(room.id,{room,revision:0,messages:[],usage:{calls:0,input:0,output:0,held:0,limit:200000}});
            return room;
        },
        async PeerSend(c: Send){
            const s=find(c.room);
            const key=c.room+':'+c.clientId;
            const prev=replies.get(key);if(prev)return prev;
            const i=turn.get(c.room)??0;
            const members=s.room.members.map(m=>m.id);
            const quoted=s.messages.find(m=>m.id===c.replyTo)?.memberId;
            const targets=c.mode==='all'?members:c.mode==='share'?[]:
                c.mode==='selected'?members.filter(id=>c.mentions.includes(id)):[quoted||members[i%members.length]];
            if(c.mode==='auto'&&!quoted)turn.set(c.room,i+1);
            const id=crypto.randomUUID();
            const user: Message={id,seq:s.messages.length+1,memberId:'',text:c.text,replyTo:c.replyTo,mode:c.mode,targets,
                reason:'浏览器演示',status:'done',held:0,input:0,output:0};
            s.messages.push(user);
            for(const memberId of targets){
                const m: Message={...user,id:crypto.randomUUID(),seq:s.messages.length+1,memberId,replyTo:id,
                    text:'正在模拟…',mode:'answer',targets:[],status:'streaming',held:1080};
                s.messages.push(m);s.usage.calls++;s.usage.held+=m.held;
                setTimeout(()=>finish(s,m),900);
            }
            changed(s);
            replies.set(key,{id,targets});
            return {id,targets};
        },
        async PeerSnapshot(room: string,after: number){
            const s=find(room);
            return structuredClone(after===s.revision?{...s,messages:[]}:s);
        },
        async PeerStop(room:string,id:string) {
            const s=find(room);const m=s.messages.find(m=>m.id===id);if(m)finish(s,m,true);
        },
    };
}
