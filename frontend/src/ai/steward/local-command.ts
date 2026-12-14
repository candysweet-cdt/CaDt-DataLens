// Deliberately narrow local grammar. Never parsed from model output, reports,
// imported messages or web content. A typo in a local command stays local.
type Command={section:'任务'|'跟进'|'记忆'|'设置';op?:'note'|'name'|'watch';fields?:Record<string,unknown>};
export const localPrefix=(text:string)=>/^\/(?:任务|跟进|记忆|设置|记住|称呼|提醒)(?:\s|$)/.test(text)||/^记住[：:]/.test(text);
export function localCommand(text:string):Command|undefined{
    if(!localPrefix(text))return;
    const section=text.match(/^\/(任务|跟进|记忆|设置)$/)?.[1];
    if(section)return {section:section as Command['section']};
    const note=text.match(/^(?:\/记住\s+|记住[：:]\s*)(?:(偏好|事实)\s+)?([\s\S]+)$/);
    if(note)return {section:'记忆',op:'note',fields:{scope:note[1]==='事实'?'fact':'preference',value:note[2].trim()}};
    const name=text.match(/^\/称呼\s+(.+)$/);
    if(name)return {section:'设置',op:'name',fields:{value:name[1].trim()}};
    const when=text.match(/^\/提醒\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\s+(.+)$/);
    if(when){
        const clock=when[1]+'T'+when[2];
        const at=new Date(clock);
        if(Number.isFinite(at.valueOf())&&new Date(at.valueOf()-at.getTimezoneOffset()*60000).toISOString().slice(0,16)===clock)
            return {section:'跟进',op:'watch',fields:{scope:'reminder',value:when[3],at:at.valueOf()}};
    }
    throw new Error('本地指令格式：/记住 内容、/提醒 YYYY-MM-DD HH:mm 内容、/称呼 名字。未发给模型。');
}
