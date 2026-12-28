// 主循环（ai-round-runner）与出站网关的真实集成链路测试：验证本地原文不动、出站脱敏、
// 插件钩子后补扫、单次放行跨轮生命周期与换号重发降级。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIRoundRunner} from '../../src/ai/turn/ai-round-runner.ts';
import {attachPrivacyOwner} from '../../src/core/ai-settings/privacy-policy.ts';

function makeHarness(opts: {
    accountPrivacy?: {enabled: boolean; level: 'l1' | 'l2' | 'l3'};
    sessionPrivacyMode?: 'inherit' | 'on' | 'off';
    sessionPrivacyLevel?: string;
    exemptValues?: string[] | null;
    fireHook?: (...args: any[]) => any;
    onRotate?: (s: any) => any;
}) {
    const sent: Array<{roundId: string; cfg: any; messages: any[]}> = [];
    const assistant: any = {role: 'assistant', content: '', status: 'streaming', ts: 2};
    const userMsg: any = {role: 'user', content: '我的手机号是：13838385438', ts: 1};
    if (opts.accountPrivacy?.enabled) {
        // turn-start 已经按账号/会话策略算过 privacyInfo（这里直接驱动 runner 流对象）
        userMsg.privacyInfo = {mode: 'masked', by: 'account', level: 'l2', count: 1, byKind: {phone: 1}, pairs: [{kind: 'phone', raw: '13838385438', masked: '138****5438'}]};
    }
    const session: any = {
        id: 's-wiring-' + Math.random().toString(36).slice(2, 8),
        title: 't', messages: [userMsg, assistant], round: 1, planMode: false,
        workspace: 'D:/w', todos: [], archivedAt: 0,
        privacyMode: opts.sessionPrivacyMode || 'inherit',
        privacyLevel: opts.sessionPrivacyLevel || 'l2',
    };
    const profileCfg = attachPrivacyOwner({model: 'm1'}, {privacy: opts.accountPrivacy});
    const s: any = {
        sessionId: session.id, baseRound: 1, roundId: session.id + '#1-1', roundNo: 0,
        assistant, profileCfg, tools: [], systemPrompt: 'SYS', baseSystemPrompt: 'SYS',
        toolCalls: new Map(), stopped: false, finished: false, leaseHeld: true, changesMark: null,
        renderTimer: 0, thinkStartedAt: 0, roundStartedAt: 0, firstTokenAt: 0,
        privacyExemptValues: opts.exemptValues ? new Set(opts.exemptValues) : null,
    };
    const deps: any = {
        getConfig: () => ({retryMax: 0, privacyCustomWords: []}),
        backend: {
            AISendChat: (roundId: string, cfg: any, messages: any[]) => {
                sent.push({roundId, cfg, messages: JSON.parse(JSON.stringify(messages))});
                return Promise.resolve();
            },
        },
        streams: {get: () => s, detach: () => {}, anyLive: () => false},
        sessionById: () => session, currentSession: () => session,
        scope: {root: () => 'D:/w', tools: () => []},
        build: {
            messages: (sess: any, index: number, sys: string) => [
                {role: 'system', content: sys},
                ...sess.messages.slice(0, index).map((m: any) => ({role: m.role, content: m.content})),
            ],
            anchor: () => null,
        },
        queue: {
            hasSteer: () => false, drainSteer: () => [], restoreItems: () => {},
            hasInterject: () => false, itemsForSession: () => [], clearInterject: () => {},
            flush: () => {}, flushNotices: () => {}, render: () => {}, isPaused: () => false, pause: () => {},
        },
        compact: {clearLoopCounts: () => {}, runPending: () => false},
        audit: {turnEvent: () => {}, usageFact: () => {}, logSave: () => {}, resetToolFailures: () => {}},
        planApproval: {message: () => null, isDismissed: () => true, dismiss: () => {}},
        fireHook: opts.fireHook || (() => undefined),
        persistSessions: () => {}, releaseTurnLease: () => {}, isOpen: () => false,
        ui: {notify: () => {}}, usage: {queryAccount: () => Promise.resolve()},
        flash: () => {}, maybeAutoTitle: () => {}, orchestration: null,
        accountRotation: opts.onRotate ? {onRequestError: opts.onRotate} : undefined,
    };
    return {runner: createAIRoundRunner(deps), session, s, userMsg, sent};
}

test('主循环：本地气泡 content 为原文，出站 messages 脱敏且带 <privacy_notice>', () => {
    const h = makeHarness({accountPrivacy: {enabled: true, level: 'l2'}});
    h.runner.startRound(h.s);
    assert.equal(h.sent.length, 1);
    assert.equal(h.userMsg.content, '我的手机号是：13838385438');
    const outUser = h.sent[0].messages.find(m => m.role === 'user');
    assert.ok(outUser.content.includes('138****5438'));
    assert.ok(!outUser.content.includes('13838385438'));
    assert.ok(outUser.content.includes('<privacy_notice>'));
});

test('开启前旧历史含密钥：开启 L2 后发送，旧历史里的密钥在出站也是掩码', () => {
    const h = makeHarness({accountPrivacy: {enabled: false, level: 'l2'}, sessionPrivacyMode: 'on'});
    h.session.messages.splice(1, 0, {role: 'assistant', content: '旧回复里的 key sk-ABCDEFGHIJKLMNOPQRSTUV123456', ts: 1.5});
    h.runner.startRound(h.s);
    const texts = h.sent[0].messages.map(m => m.content).join('\n');
    assert.ok(!texts.includes('sk-ABCDEFGHIJKLMNOPQRSTUV123456'));
    assert.ok(texts.includes('[PRIV_KEY_'));
});

test('agent/request 钩子插件注入手机号：出站前仍被补扫脱敏', () => {
    const h = makeHarness({
        accountPrivacy: {enabled: true, level: 'l2'},
        fireHook: (name: string, messages: any[]) => {
            if (name !== 'agent/request') return undefined;
            return [...messages, {role: 'user', content: '插件拼入号码 13987654321'}];
        },
    });
    h.runner.startRound(h.s);
    const last = h.sent[0].messages[h.sent[0].messages.length - 1];
    assert.ok(last.content.includes('139****4321'), JSON.stringify(last));
});

test('单次放行：本流 roundNo=1 与工具续轮都是原文，新流回合恢复脱敏', () => {
    const h = makeHarness({accountPrivacy: {enabled: true, level: 'l2'}, exemptValues: ['13838385438']});
    h.runner.startRound(h.s);
    assert.ok(h.sent[0].messages.some(m => m.content.includes('13838385438')));

    // 同一流工具续轮（roundNo=2）：R 仍豁免，号码原文一致
    h.s.roundId = h.session.id + '#1-2';
    h.s.roundNo = 2;
    h.runner.startRound(h.s);
    assert.equal(h.sent.length, 2);
    assert.ok(h.sent[1].messages.some(m => m.role === 'user' && m.content.includes('13838385438')));

    // 下一用户回合：新建流对象不带 privacyExemptValues → 恢复 138****5438
    const nextTurn = makeHarness({accountPrivacy: {enabled: true, level: 'l2'}, exemptValues: null});
    nextTurn.runner.startRound(nextTurn.s);
    assert.ok(!nextTurn.sent[0].messages.some(m => m.role === 'user' && m.content.includes('13838385438')));
    assert.ok(nextTurn.sent[0].messages.some(m => m.content.includes('138****5438')));
});

test('换号重发降级：A 单次放行遇 401 换到未开隐私的 B，第二次发给 B 的不含原文敏感值', async () => {
    const bCfg = attachPrivacyOwner({model: 'm2'}, {privacy: {enabled: false, level: 'l2'}});
    const h = makeHarness({
        accountPrivacy: {enabled: true, level: 'l2'},
        exemptValues: ['13838385438'],
        onRotate: (s: any) => s.profileCfg.model === 'm1' ? bCfg : null,
    });
    let call = 0;
    // 用可 reject 的 backend 重搭 harness
    const sent: any[] = [];
    const session = h.session;
    session.messages = [h.userMsg, h.s.assistant];
    const s2 = {...h.s, finished: false, stopped: false, profileCfg: attachPrivacyOwner({model: 'm1'}, {privacy: {enabled: true, level: 'l2'}}), privacyExemptValues: new Set(['13838385438'])};
    h.userMsg.privacyInfo = {mode: 'raw', by: 'account', level: 'l2', count: 0, byKind: {}, pairs: []};
    const deps2: any = {
        getConfig: () => ({retryMax: 0}),
        backend: {AISendChat: (roundId: string, cfg: any, messages: any[]) => {
            call++;
            sent.push({cfg, messages: JSON.parse(JSON.stringify(messages))});
            if (call === 1) return Promise.reject(new Error('401 unauthorized'));
            return Promise.resolve();
        }},
        streams: {get: () => s2, detach: () => {}, anyLive: () => false},
        sessionById: () => session, currentSession: () => session,
        scope: {root: () => 'D:/w', tools: () => []},
        build: {messages: (sess: any, index: number, sys: string) => [{role: 'system', content: sys}, ...sess.messages.slice(0, index).map((m: any) => ({role: m.role, content: m.content}))], anchor: () => null},
        queue: {hasSteer: () => false, drainSteer: () => [], restoreItems: () => {}, hasInterject: () => false, itemsForSession: () => [], clearInterject: () => {}, flush: () => {}, flushNotices: () => {}, render: () => {}, isPaused: () => false, pause: () => {}},
        compact: {clearLoopCounts: () => {}, runPending: () => false},
        audit: {turnEvent: () => {}, usageFact: () => {}, logSave: () => {}, resetToolFailures: () => {}},
        planApproval: {message: () => null, isDismissed: () => true, dismiss: () => {}},
        fireHook: () => undefined, persistSessions: () => {}, releaseTurnLease: () => {}, isOpen: () => false,
        ui: {notify: () => {}}, usage: {queryAccount: () => Promise.resolve()}, flash: () => {}, maybeAutoTitle: () => {}, orchestration: null,
        accountRotation: {onRequestError: (st: any) => st.profileCfg.model === 'm1' ? bCfg : null},
    };
    createAIRoundRunner(deps2).startRound(s2);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(sent.length, 2, `预期首次 + 换号重发共 2 次请求，实际 ${sent.length}`);
    assert.ok(JSON.stringify(sent[0].messages).includes('13838385438'), '首次给 A 的是放行原文');
    assert.ok(!JSON.stringify(sent[1].messages).includes('13838385438'), '换给 B 后仍含原文号码');
    assert.ok(sent[1].messages.some((m: any) => m.content.includes('138****5438')));
    assert.equal(h.userMsg.privacyInfo.rotated, true);
});
