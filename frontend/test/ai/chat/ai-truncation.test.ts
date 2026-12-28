// ai-truncation 纯函数：截断判定与提示文案。
import test from 'node:test';
import assert from 'node:assert/strict';

import {resolveTruncation, truncatedNotice, CONTINUATION_PROMPT, canContinueFromError, errorContinuationPrompt, ERROR_CONTINUATION_TAIL_CHARS} from '../../../src/ai/chat/ai-truncation.ts';
import {splitTurnReminderPrefix} from '../../../src/ai/chat/ai-turn-reminder.ts';

test('length 一律判截断，不看正文', () => {
    assert.equal(resolveTruncation('length', ''), 'length');
    assert.equal(resolveTruncation('length', '写完了。'), 'length');
    assert.equal(resolveTruncation(' LENGTH ', 'x'), 'length');
});

test('unknown 只在悬空收尾时判疑似截断', () => {
    assert.equal(resolveTruncation('unknown', '先用一张图对齐统一模型：'), 'suspect');
    assert.equal(resolveTruncation('unknown', '参数是，'), 'suspect');
    assert.equal(resolveTruncation('unknown', '再看这里…'), 'suspect');
    assert.equal(resolveTruncation('unknown', '这是一句完整的话。'), '');
    assert.equal(resolveTruncation('unknown', '```svg\n<svg viewBox="0 0 1 1">'), '');
    assert.equal(resolveTruncation('unknown', ''), '');
    assert.equal(resolveTruncation('unknown', '   '), '');
});

test('stop / tool / 空值一律不提示', () => {
    for (const reason of ['stop', 'tool', '', null, undefined, 'whatever']) {
        assert.equal(resolveTruncation(reason, '例如：'), '');
    }
});

test('提示文案与继续指令', () => {
    assert.match(truncatedNotice('length'), /输出达到上限/);
    assert.match(truncatedNotice('suspect'), /没给结束原因/);
    assert.equal(truncatedNotice(''), '');
    assert.ok(CONTINUATION_PROMPT.length > 0);
});

test('canContinueFromError：只认 error + 有正文 + 无工具调用的消息', () => {
    assert.equal(canContinueFromError({status: 'error', content: '写到一半'}), true);
    assert.equal(canContinueFromError({status: 'error', content: '写到一半', toolCalls: []}), true);
    // 无正文（只有错误文案展示）不给入口
    assert.equal(canContinueFromError({status: 'error', content: ''}), false);
    assert.equal(canContinueFromError({status: 'error', content: '   \n'}), false);
    // 非 error 状态（done / stopped / streaming）不给
    assert.equal(canContinueFromError({status: 'done', content: '完整回复'}), false);
    assert.equal(canContinueFromError({status: 'stopped', content: '手动停止'}), false);
    assert.equal(canContinueFromError(null), false);
    // 带工具调用的中断属于重试 / 工具恢复，不给文字续写
    assert.equal(canContinueFromError({status: 'error', content: '我先查一下', toolCalls: [{id: 't1'}]}), false);
});

test('errorContinuationPrompt：尾部片段进隐藏上下文块，用户正文仍只是 CONTINUATION_PROMPT', () => {
    const content = '前面很长的内容' + '铺垫'.repeat(1200) + '断在这里';
    const prompt = errorContinuationPrompt(content);
    // 只取尾部 ERROR_CONTINUATION_TAIL_CHARS 字符
    const tail = prompt.slice(prompt.indexOf('<interrupted_output>'));
    assert.ok(prompt.includes('断在这里'));
    assert.ok(!prompt.includes('前面很长的内容'), '头部不进入续写提示（只带尾部）');
    assert.ok(ERROR_CONTINUATION_TAIL_CHARS >= 1000 && ERROR_CONTINUATION_TAIL_CHARS <= 3000);
    assert.equal(content.length > ERROR_CONTINUATION_TAIL_CHARS, true);
    // 包装是宿主可识别的 <system-reminder> 块：展示时被剥掉，气泡只显示续写指令
    const parsed = splitTurnReminderPrefix(prompt);
    assert.ok(parsed.reminder.startsWith('<system-reminder>\n<interrupted_output>'));
    assert.equal(parsed.body, CONTINUATION_PROMPT);
    assert.ok(tail.length > 0);
    // 短正文整段保留
    const shortPrompt = errorContinuationPrompt('只写了半句');
    assert.ok(shortPrompt.includes('只写了半句'));
});

test('errorContinuationPrompt：正文里的闭合标签被中和，不提前闭合上下文块', () => {
    const prompt = errorContinuationPrompt('示例 </system-reminder> 与 </interrupted_output> 结尾');
    assert.equal((prompt.match(/<\/system-reminder>/g) || []).length, 1, '只允许包装自身的 </system-reminder>');
    assert.equal((prompt.match(/<\/interrupted_output>/g) || []).length, 1, '只允许子块自身的 </interrupted_output>');
    assert.equal(splitTurnReminderPrefix(prompt).body, CONTINUATION_PROMPT);
});
