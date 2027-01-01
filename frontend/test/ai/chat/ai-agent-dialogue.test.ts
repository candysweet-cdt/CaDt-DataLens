// ai-agent-dialogue.test.ts：用真实提问通知验证同轮配对、投递状态和原话。
// 由 npm test 的 test:ai 目录登记自动收集。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {buildAskNotice} from '../../../src/ai/agent/ai-agent-notices.ts';
import {parseAgentReply, projectAgentDialogues} from '../../../src/ai/chat/ai-agent-dialogue.ts';
import {wrapTurnReminder} from '../../../src/ai/chat/ai-turn-reminder.ts';

function question(agentId = 'sub-1', askId = 'call_1', questions = [{text:'用 saveBlock 吗？', options:['确认','其他接口']}]) {
    const {kind, label, content} = buildAskNotice({agentId, askId, name:'代码块编辑', questions});
    return {role:'user', app:{kind, label}, content, notice:true};
}
function answer(agentId = 'sub-1', askId = 'call_1', message = '确认。请保留换行。\n下一行') {
    return {role:'tool', name:'agent_send', status:'done', arguments:JSON.stringify({agentId, askId, message}),
        content:'已回答子代理「代码块编辑」的提问（askId=' + askId + '）：它会把这条当作提问结果继续。'};
}
function project(...messages: any[]) {
    return projectAgentDialogues({startIndex:0, items: messages.map((message, index) => ({message, index}))});
}

test('成功回执只用来核对投递，展示实际 message，原始消息不改写', () => {
    const q = question(), a = answer();
    q.content = wrapTurnReminder('<time_context>test</time_context>') + '\n\n' + q.content;
    const before = JSON.stringify([q,a]);
    const {notices, paired} = project(q, {role:'assistant', content:'先核对接口'}, a, a);
    const entry = notices.get(0).dialogues[0];
    assert.deepEqual(entry.questions, [{text:'用 saveBlock 吗？', options:['确认','其他接口']}]);
    assert.equal(entry.selected,'确认');
    assert.equal(entry.reply.text,'确认。请保留换行。\n下一行');
    assert.equal(entry.reply.receipt, a.content);
    assert.equal(entry.reply.args, a.arguments);
    assert.equal(entry.raw, q.content);
    assert.deepEqual([...paired],[2]);
    assert.equal(JSON.stringify([q,a]), before);
});

test('信箱唤醒的轮首提问、多个问题与未传 askId 的实际成功回执', () => {
    const user = question(undefined, undefined, [{text:'第一行\n第二行', options:[]}, {text:'继续吗？', options:['确认']}]);
    const tool = {...answer(), arguments:JSON.stringify({agentId:'sub-1',message:'确认'})};
    const {notices} = projectAgentDialogues({startIndex:21, user, items:[{message:tool, index:25}]});
    const card = notices.get(21).dialogues[0];
    assert.equal(card.reply.text,'确认');
    assert.equal(card.questions[0].text,'第一行\n第二行');
    assert.deepEqual(card.questions[1].options,['确认']);
    assert.equal(card.selected, undefined);
});

test('同一 askId 多个代理并行，混合批次按分段元数据拆，其他通知保留', () => {
    const parts = [question(), {app:{kind:'timer'},content:'计时器\n\n———\n\n已到期'}, question('sub-2')];
    const batch = {role:'user', app:{kind:'subagent', parts:parts.map(p => ({kind:p.app.kind,length:p.content.length}))},
        content:wrapTurnReminder('<time_context>abc</time_context>') + '\n' + parts.map(p => p.content).join('\n\n———\n\n')};
    const {notices, paired} = project(batch, answer('sub-2', 'call_1','其他接口'), answer('sub-1','call_2'), answer());
    const note = notices.get(0);
    assert.deepEqual(note.remaining,[parts[1].content]);
    assert.deepEqual(note.dialogues.map(c => c.selected),['确认','其他接口']);
    assert.deepEqual([...paired],[1,3]);
    assert.equal(project({...batch,content:batch.content.slice(1,-1)}).notices.size,0);
});

test('错误、排队、不同代理或不同提问不配对，缺少原话时不拿回执代替', () => {
    for (const tool of [
        answer('sub-2'), answer('sub-1','call_2'), answer('sub-1','call_1','   '),
        {...answer(), status:'error'}, {...answer(), status:'running'}, {...answer(), interrupted:true},
        {...answer(), arguments:'{}'}, {...answer(), arguments:'bad'}, {...answer(), name:'session_send'},
        {...answer(), content:'已排队投递给子代理「代码块编辑」：它当前轮结束后可见。'},
        {...answer(), arguments:answer('sub-1','other').arguments},
    ]) {
        const p = project(question(),tool);
        assert.equal(p.notices.get(0).dialogues[0].reply,undefined);
        assert.equal(p.paired.size,0);
    }
    assert.equal(project(answer(),question()).paired.size,0);
    assert.equal(project({...question(), app:null},answer()).notices.size,0);
    assert.equal(project({...question(), content:'格式不完整'},answer()).notices.size,0);
});

test('迟到回复标明普通排队，未明确选择的回复不会高亮选项', () => {
    const late = {...answer(), content:'该提问已超时放行（子代理已自行决定继续），回答已作为普通消息排队，并标注「迟到的回答」。'};
    assert.equal(parseAgentReply(late).late,true);
    assert.equal(project(question(),late).notices.get(0).dialogues[0].selected,undefined);
    const free = answer('sub-1','call_1','暂时不能确认。');
    assert.equal(project(question(),free).notices.get(0).dialogues[0].selected,undefined);
});
