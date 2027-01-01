// 子代理详情的内存预览与旧版缓存兼容。完整历史由 agent-history.ts 负责。
// 这里只保留工具卡所需的定位信息。
import {detectAppMessage} from '../security/ai-app-message.ts';

// 模型协议用 user 传递指令，界面按来源展示。保留原始消息供续跑和审计。
export function agentDisplayMessage(message:any) {
    if(message.role!=='user' || message.app || typeof message.content!=='string') return message;
    const content=message.content;
    if(message.notice) {
        const match=/^［(下级代理回报|上级代理消息)］\s*/.exec(content);
        if(!match) return message;
        const body=content.slice(match[0].length);
        if(match[1]==='上级代理消息') return {...message,app:{kind:'parent-agent',label:match[1]},content:body};
        const job=/^［后台命令 · [^］]+］/.test(body) && detectAppMessage(body);
        if(job) return {...message,app:{...job,agentReport:true},content:body.slice(body.indexOf('］')+1).trimStart()};
        return {...message,app:{kind:'subagent',label:match[1],agentReport:true},content:body};
    }
    if(message.from==='agent') return {...message,app:{kind:'parent-agent',label:'上级代理派单',assignment:true}};
    if(message.systemNote || /^(轮次预算已用尽|上下文消息数已达兜底上限)。不要再探索、不要调用任何工具：/.test(content))
        return {...message,app:{kind:'notice',label:'系统指令'}};
    return message;
}

function displayArguments(name:string,raw:unknown) {
    if(typeof raw!=='string' || !raw) return;
    let args;
    try { args=JSON.parse(raw); } catch { return; }
    if(!args || typeof args!=='object') return;
    const result:Record<string,string|number>={};
    if(['read_file','read_image','list_dir','write_file','edit_file','search_text'].includes(name)
        && typeof args.path==='string' && args.path.length<=1024 && !/^https?:/i.test(args.path)) result.path=args.path;
    if(name==='read_file'){
        for(const key of ['startLine','endLine']) if(Number.isSafeInteger(args[key]) && args[key]>0) result[key]=args[key];
    }
    if(['search_text','web_search'].includes(name) && typeof args.query==='string') result.query=args.query.slice(0,240);
    if(Object.keys(result).length) return JSON.stringify(result);
}

export function agentTranscriptRow(row:any) {
    const role=String(row.role || ''), name=String(row.name || '');
    const args=role==='tool' && displayArguments(name,row.arguments);
    return {role,name,text:String(row.text || ''),
        ...(args?{arguments:args}:{}),
        ...(role==='tool' && row.status==='error'?{status:'error'}:{}),
    };
}

// parseTranscriptLines：磁盘转录（JSONL，一行一条 {role,name,text}）→ 转录条目数组。
// 兼容旧版 ai-artifacts，坏行跳过而不是整份丢弃——重启后
// 能显示多少算多少，总比「一条坏行让整段记录消失」好。
export function parseTranscriptLines(text: any) {
    const entries: any[] = [];
    for (const line of String(text == null ? '' : text).split('\n')) {
        if (!line.trim()) continue;
        try {
            const row = JSON.parse(line);
            if (!row || typeof row !== 'object') continue;
            entries.push(agentTranscriptRow(row));
        } catch { continue; }
    }
    return entries;
}

export async function readLegacyAgentTranscript(backend:any, root:string, agent:string) {
    if (!backend.AIArtifactRead || !root || !agent) return null;
    try {
        const entries = parseTranscriptLines(await backend.AIArtifactRead(root, 'sub-' + agent));
        return entries.length ? entries : null;
    } catch {
        return null; // 旧版缓存可能已经被清理
    }
}
