// AI 输入区「一次 Enter 发出两条消息」修复的接线护栏。
//
// 现象（实测）：一次轻按 Enter 偶尔发出两条相同的用户消息，第一条 assistant 显示
// 「已停止生成」、第二条正常处理。根因是提交链路没有防重入——一次按键派发两次 keydown
// （键盘重复 / 中文输入法确认候选词的双事件）时，submitText → startSessionTurn 从入口忙检查
// 到 attachStream 注册流之间有一串 await（whenIdle / 回合租约 / 上下文组装），窗口内流还没
// 注册；两个 startSessionTurn 抢注册流，落败方的占位 assistant 被守卫标成 stopped。
// 后续修订（输入区"发送即消失"）：正文与附件改为提交瞬间同步清空，onStarted 不再承担正文清理。
//
// composer 是闭包 + DOM，node 里派发不了按键，按项目惯例（见 ai-composer-esc.test.ts）用
// 源码断言钉住三处接线：submitInFlight 锁覆盖异步全程 / 直发分支交回 submitText 的 Promise / Enter 挡 repeat。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {stripTypes} from '../_helpers/source-normalize.ts';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const read = (rel) => readFileSync(join(SRC, rel), 'utf8');

test('ai-composer.js：submitFromComposer 有 submitInFlight 防重入锁，且在取文本前就拦下', () => {
    const src = read('ai/chat/ai-composer.ts');
    assert.match(src, /let submitInFlight = false;/,
        '必须有 submitInFlight 锁——只靠忙检查挡不住 await 窗口内的第二次提交');
    const fn = src.match(/function submitFromComposer\(ev\?: any\) \{[\s\S]*?\n    \}/);
    assert.ok(fn, 'submitFromComposer 应存在');
    const guardAt = fn[0].indexOf('if (submitInFlight) {');
    const sendAt = fn[0].indexOf('sendComposerMessage(text');
    assert.ok(guardAt > 0, '入口必须检查 submitInFlight');
    assert.ok(sendAt > 0, '直发分支应调用 sendComposerMessage');
    assert.ok(guardAt < sendAt, '锁检查必须先于提交调用');
    // 早清之后输入区看起来随时可用：锁在飞期间的新内容不能被静默吞掉，要记一笔等收尾补发。
    assert.match(fn[0], /if \(submitInFlight\) \{[\s\S]{0,220}submitQueued = \{current:draftGuard\(\),event:[\s\S]{0,220}return;/,
        '锁在飞时若输入区已有新内容，补发必须绑定当时的会话、草稿及提交方式');
    assert.match(fn[0], /finally \{[\s\S]{0,320}if \(submitQueued\) \{[\s\S]{0,220}if \(queued.current\(\)\) submitFromComposer\(queued.event\);/,
        '补发发生在锁释放之后，且仅限未变的草稿');
});

test('ai-composer.js：锁在 finally 里释放，同步抛错也不能把输入区永久卡死', () => {
    const src = read('ai/chat/ai-composer.ts');
    const fn = src.match(/function submitFromComposer\(ev\?: any\) \{[\s\S]*?\n    \}/);
    assert.ok(fn, 'submitFromComposer 应存在');
    // 锁必须包在 try/finally 里：await 抛错也要走 finally 置回 false，否则下一次提交永远进不来。
    assert.match(fn[0], /try \{[\s\S]*?await sendComposerMessage\(text, ev\);[\s\S]*?\} finally \{[\s\S]*?submitInFlight = false;/,
        '锁释放要在 finally 中，覆盖正常与异常两条路径');
    assert.match(fn[0], /submitInFlight = true;/, '提交前上锁');
});

test('ai-composer.js：直发分支交回 submitText 的 Promise，锁才能持有到起轮清空输入区', () => {
    const src = read('ai/chat/ai-composer.ts');
    const fn = src.match(/async function sendComposerMessage\(text: any, ev\?: any\) \{[\s\S]*?\n    \}/);
    assert.ok(fn, 'sendComposerMessage 应为 async 函数');
    // 关键不变量：submitText 的 Promise 必须被 await 或 return，submitFromComposer 的防重入锁
    // 才能持有到起轮落定、清空输入区。既不 await 也不 return 的话 Promise 立刻 resolve，
    // 锁在 startSessionTurn 的 await 窗口里就放了，双发照样能发生——这是修复的关键一半。
    // 不写死 `return submitText(text)`：粘贴胶囊改动后直发分支演进成
    // `const ok = await submitText(expanded.text); …; return ok;`，语义等价（await 交回 Promise）。
    assert.match(fn[0], /(?:return|await)\s+submitText\(/,
        '直发分支必须 await 或 return submitText 的 Promise，把锁持有到异步提交落定');
});

test('ai-composer.js：Enter 处理挡掉键盘重复（e.repeat），先于发送判定', () => {
    const src = read('ai/chat/ai-composer.ts');
    const fn = src.match(/function handleComposerKey\(e: any\) \{[\s\S]*?\n    \}/);
    assert.ok(fn, 'handleComposerKey 应存在');
    const repeatAt = fn[0].indexOf('if (e.repeat) return;');
    const enterAt = fn[0].indexOf("if (e.key !== 'Enter') return;");
    const sendAt = fn[0].indexOf('submitFromComposer();');
    assert.ok(repeatAt > 0, '必须挡 e.repeat——按住 Enter 的重复事件不是新的发送意图');
    assert.ok(enterAt > 0, 'Enter 分支应存在');
    assert.ok(sendAt > 0, '发送调用应存在');
    assert.ok(enterAt < repeatAt, 'repeat 判定应在确认是 Enter 之后');
    assert.ok(repeatAt < sendAt, 'repeat 判定必须先于发送');
});

test('ai-composer.js：异步附件准备与提交带会话亲和性，切会话后不落到新会话', () => {
    const src = read('ai/chat/ai-composer.ts');
    assert.match(src, /function composerSessionId\(\)/);
    assert.match(src, /function sameComposerSession\(sessionId: any\)/);
    assert.match(src, /async function sendComposerMessage\(text: any, ev\?: any\) \{\s*if \(!el\.input\) return false;\s*const sessionId = composerSessionId\(\);[\s\S]{0,700}if \(!sameComposerSession\(sessionId\)\) return false;/);
    assert.match(src, /async function attachPastedText\(text: any, opts\?: any\) \{\s*const sessionId = composerSessionId\(\);[\s\S]{0,900}if \(!sameComposerSession\(sessionId\)\) return false;/);
    assert.match(src, /async function attachFilesDialog\(\) \{\s*const sessionId = composerSessionId\(\);[\s\S]{0,900}!sameComposerSession\(sessionId\)/);
    assert.match(src, /async function attachPaths\(paths: any, opts\?: any\) \{\s*const sessionId = composerSessionId\(\);[\s\S]{0,1200}await processAttachmentBatch\(batch,sessionId,/);
    assert.match(src, /async function processAttachmentBatch\([\s\S]{0,700}for \(const path of batch\.paths\) \{\s*if \(!sameComposerSession\(sessionId\)\) break;/);
    assert.match(src, /const item = await attachmentFromPath\(path, opts\);\s*if \(!sameComposerSession\(sessionId\)\) break;/);
    // 原生与富文本文件对话框现在共用上面验证过的批处理器，不能绕过源预算。
    assert.match(src,/if \(!paths \|\| !paths\.length \|\| !sameComposerSession\(sessionId\)\) return;\s*await attachPaths\(paths\);/);
    assert.match(src,/const bounded=boundedPaths\(batch\.paths\);[\s\S]{0,180}sourceBatch:\[\]/);
});

test('ai-panel.ts：异步提交只清理提交时的输入与附件快照', () => {
    // B17：submitText 函数体迁进 compose/turn-factory.ts，断言跟着实现走
    const src = read('ai/compose/turn-factory.ts');
    assert.match(src, /const inputSnapshot = el\.input[\s\S]{0,500}const canClearComposer =/);
    assert.match(src, /if \(!canClearComposer\(\)\) return;/);
    assert.match(src, /String\(\(currentSession\(\) \|\| \{\}\)\.id \|\| ''\) === String\(sessionId \|\| ''\) && ports\.editState\.attachSeq\(\) === attachmentSeq/);
});

test('ai-panel.ts：输入框 keydown 只绑定一处，不做重复接线', () => {
    const src = stripTypes(read('ai/ai-panel.ts') + read('ai/chat/ai-input-bindings.ts'));
    const hits = [...src.matchAll(/el\.input\.addEventListener\('keydown'/g)];
    assert.equal(hits.length, 1, '输入框 keydown 只能挂一处——重复绑定本身就是双发来源');
    assert.match(src, /el\.input\.addEventListener\('keydown', handleComposerKey\)/,
        'keydown 直接交给 composer（胶囊删除包装层已随胶囊移除）');
});

// 发送后输入区迟迟不清空（且正文 / 附件消失时间不一致、偶发已发出但不消失）的接线护栏：
// 清空原先挂在 onStarted（排在整段起轮前置 + 一次全量消息区重绘之后），附件还要再等第二次
// 上下文组装；守卫又是「整段比对 + 失败不重试」。现在改成输入区提交在起轮**之前**同步清空。
test('输入区提交：正文与附件在起轮前同步清空（Enter 即消失）', () => {
    const src = read('ai/compose/turn-factory.ts') + read('ai/chat/ai-composer.ts');
    const fn = src.match(/async function submitText\(text: any[\s\S]*?\n    \}/);
    assert.ok(fn, 'submitText 应存在');
    const clearAt = fn[0].indexOf('clearComposerOnSubmit(sessionId, attachedSnapshot)');
    const startAt = fn[0].indexOf('await startSessionTurn(');
    assert.ok(clearAt > 0, '输入区提交必须先调用 clearComposerOnSubmit');
    assert.ok(startAt > 0, '起轮调用应存在');
    assert.ok(clearAt < startAt, '清空必须发生在 startSessionTurn 之前（onStarted 太晚）');
    // 附件按 id 摘除，不整表清空：起轮窗口里用户新加的附件不能被吞。
    assert.match(src, /function clearComposerOnSubmit\(sessionId: any, snapshot: any\[\]\)[\s\S]{0,700}new Set\(snapshot\.map/,
        '附件按本次快照的 id 摘除');
    // 草稿在提交瞬间作废（防切会话时草稿复活）。
    assert.match(src, /function clearComposerOnSubmit\([\s\S]{0,400}dropComposerDraft\(sessionId\)/);
});

test('输入区提交：起轮失败/抛错把正文与附件按快照还回去', () => {
    const src = read('ai/compose/turn-factory.ts') + read('ai/chat/ai-composer.ts');
    const fn = src.match(/async function submitText\(text: any[\s\S]*?\n    \}/);
    assert.ok(fn, 'submitText 应存在');
    assert.match(fn[0], /\} catch \(e\) \{[\s\S]{0,200}restoreComposerAfterFailure\(/,
        '起轮抛错路径必须回填输入区，否则正文白丢');
    assert.match(fn[0], /if \(!result\.ok\) \{[\s\S]{0,200}restoreComposerAfterFailure\(/,
        '返回失败路径必须回填输入区');
    // 回填不覆盖用户新写的内容 / 新加的附件。
    assert.match(src, /function restoreComposerAfterFailure\(sessionId: any, text: string, snapshot: any\[\]\)[\s\S]{0,500}String\(composerControl\(el\.input\)\.value \|\| ''\) !== ''\) return;/,
        '输入区已有新内容时不回填');
    assert.match(src, /function restoreComposerAfterFailure\([\s\S]{0,700}\(getAttachments\(\) \|\| \[\]\)\.length\) return;/,
        '已有新附件时不回填');
});

test('composer：直发分支标记 composerSubmit（非输入区来源不动输入区）', () => {
    const src = read('ai/chat/ai-composer.ts');
    assert.match(src, /await submitText\(text, null, \{composerSubmit: true,\.\.\.messageLayout\(\)\}\)/,
        '输入区提交必须打 composerSubmit 标记并带上定位信息');
});

test('起轮预算预检不再完整组装系统提示词（曾每次发送跑两遍 assemble）', () => {
    const src = read('ai/turn/ai-turn-start.ts');
    assert.match(src, /cachedText: \(sessionId: any\) => string;/, '提示词端口要有同步缓存读取口');
    assert.match(src, /deps\.prompt\.cachedText\(session\.id\)/, '预检用缓存正文估算');
    assert.ok(!/previewBundle/.test(src), '预检不得再调 assemble 组装上下文');
    assert.match(src, /const turnBlock = deps\.prompt\.turnBundle\(session, textAttachments\)\.text;/,
        '动态块用同步 turnBundle 估算');
});
