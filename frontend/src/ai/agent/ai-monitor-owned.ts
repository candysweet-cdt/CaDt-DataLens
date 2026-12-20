// 仅对已被原窗认领的普通回合及公开群成员发言启用。忽略私有日志、群主控/压缩任务、工具参数与模型配置。
import {createMonitorPublisher,type Projection} from './ai-monitor-wire.ts';

type Message={_mid?:string;ts?:number;content?:string;reasoning?:string;status?:string;error?:string};
type Ordinary={roundId:string;sessionId:string;assistant:Message;toolCalls?:Map<number,{name?:string;arguments?:string}>;queueNote?:unknown;retryNote?:unknown};
export function publishSession(s:Ordinary,msg:Message,key:string){
    return createMonitorPublisher({kind:'session',id:s.sessionId},()=>{
        if(!msg)return null;
        const calls=s.assistant===msg?[...(s.toolCalls?.values()||[])].filter(c=>c.name):[];
        const note=msg.error?'本轮失败':(s.retryNote?'请求重试中…':s.queueNote?'请求排队中…':'');
        return {key,ts:msg.ts||0,mid:msg._mid||'',name:'',text:msg.content||'',
            note:note||calls.map(t=>'调用 '+t.name).join('；')||(msg.reasoning?'思考中…':'')};
    });
}
export type GroupMember={roundId:string;groupId:string;agentName:string;content:string;statusNote?:string;error?:string;startedAt:number};
export function publishMember(s:GroupMember){
    return createMonitorPublisher({kind:'group',id:s.groupId},():Projection=>({
        key:s.roundId,ts:s.startedAt,mid:'',name:s.agentName,
        // 未闭合的 group 协议块也不能在群聊镜像中闪出来；整个原始工具与思考流不在投影中。
        text:s.content.replace(/```group\b[\s\S]*?(?:```|$)/g,''),note:s.error?'本轮失败':s.statusNote?'处理中…':'',
    }));
}
