// 主循环（ai-round-runner）与出站网关的真实集成链路测试：验证本地原文不动、出站脱敏、
// 插件钩子后补扫、单次放行跨轮生命周期与换号重发降级。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIRoundRunner} from '../../src/ai/turn/ai-round-runner.ts';
import {attachPrivacyOwner} from '../../src/core/ai-settings/privacy-policy.ts';
import {createAIContextEstimate} from '../../src/ai/chat/ai-context-estimate.ts';
import {composerMessageLayout} from '../../src/ai/chat/composer-message.ts';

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
        sessionById: () => session, visible: () => false,
        scope: {root: () => 'D:/w', tools: () => []},
        build: {
            messages: createAIContextEstimate({
                getSettings: () => ({aiContextSlim: true}), contextWindowOf: () => 128000,
                setAnchor() {}, setSavedTokens() {}, setShrinkPressure() {}, setShrinkRatio() {},
            }).buildApiMessages,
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
        persistSessions: () => {}, releaseTurnLease: () => {}, reading: () => false,
        ui: {notify: () => {}}, usage: {queryAccount: () => Promise.resolve()},
        flash: () => {}, maybeAutoTitle: () => {},
        accountRotation: opts.onRotate ? {onRequestError: opts.onRotate} : undefined,
    };
    return {runner: createAIRoundRunner(deps), session, s, userMsg, sent, deps};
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
        sessionById: () => session, visible: () => false,
        scope: {root: () => 'D:/w', tools: () => []},
        build: {messages: (sess: any, index: number, sys: string) => [{role: 'system', content: sys}, ...sess.messages.slice(0, index).map((m: any) => ({role: m.role, content: m.content}))], anchor: () => null},
        queue: {hasSteer: () => false, drainSteer: () => [], restoreItems: () => {}, hasInterject: () => false, itemsForSession: () => [], clearInterject: () => {}, flush: () => {}, flushNotices: () => {}, render: () => {}, isPaused: () => false, pause: () => {}},
        compact: {clearLoopCounts: () => {}, runPending: () => false},
        audit: {turnEvent: () => {}, usageFact: () => {}, logSave: () => {}, resetToolFailures: () => {}},
        planApproval: {message: () => null, isDismissed: () => true, dismiss: () => {}},
        fireHook: () => undefined, persistSessions: () => {}, releaseTurnLease: () => {}, reading: () => false,
        ui: {notify: () => {}}, usage: {queryAccount: () => Promise.resolve()}, flash: () => {}, maybeAutoTitle: () => {},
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

function withImages(extra = '') {
    const content = '[图片1][图片2] ' + extra;
    const images = ['YQ==', 'Yg=='].map((data, i) => ({
        id: 'local-image-' + i, kind: 'image', label: '', mime: 'image/png', data,
        composerSpan: {v: 1, start: i * 5, end: i * 5 + 5, mark: `[图片${i + 1}]`},
    }));
    return {content, images, ...composerMessageLayout(content, images as any)};
}

function withSession(phone: string, id = 'session-abc') {
    const content = `${id} 电话 ${phone}`;
    return {role: 'user', content, ...composerMessageLayout(content, [], [{start: 0, id}])};
}

test('投影后 L1：深拷贝重排和替换不漏扫，历史、会话原文与插件接口不变', () => {
    const h = makeHarness({accountPrivacy: {enabled: true, level: 'l1'}, fireHook(name, packet) {
        if (name !== 'agent/request') return;
        const last = packet.at(-1);
        assert.deepEqual(Reflect.ownKeys(last), ['role', 'content']);
        assert.match(last.content, /<session ref="会话1" id="session-abc"\/>/);
        const copy = JSON.parse(JSON.stringify(packet));
        copy.at(-1).content = '改写 ' + last.content.replace('电话', '号码');
        copy.push({role: 'assistant', content: '插件复制 13838385438'});
        return copy.reverse();
    }});
    h.session.messages.unshift(withSession('13712345678'));
    Object.assign(h.userMsg, withSession('13838385438'));
    h.runner.startRound(h.s);
    const text = JSON.stringify(h.sent[0].messages);
    assert.doesNotMatch(text, /13838385438|composerLayout|privacyInfo/);
    assert.match(text, /138\*\*\*\*5438/);
    assert.match(text, /13712345678/);
    assert.equal(h.userMsg.content, 'session-abc 电话 13838385438');
});

test('跨会话投影：目标未开启隐私，钩子丢失原文、重排后仍保护；本地用户不受影响', () => {
    const h = makeHarness({sessionPrivacyMode: 'off', exemptValues: ['13712345678'], fireHook(name, packet) {
        if (name !== 'agent/request') return;
        const cross = packet[1];
        assert.match(cross.content, /^［来源会话 .*\n<composer_refs/);
        return [packet[0], packet[2], {role: 'user', content: '插件摘取 13712345678'}];
    }});
    h.session.messages.unshift({...withSession('13712345678'), crossSession: {fromSessionId: 'session-src', privacyOrigin: true}});
    h.runner.startRound(h.s);
    const out = h.sent[0].messages;
    assert.match(out[1].content, /13838385438/);
    assert.match(out[2].content, /137\*\*\*\*5678/);
    assert.doesNotMatch(JSON.stringify(out), /13712345678/);
});

test('轮中插话携带冻结布局，L1 覆盖真实输入与本轮 steer，单次放行照旧', () => {
    const h = makeHarness({accountPrivacy: {enabled: true, level: 'l1'}, exemptValues: ['13838385438']});
    const extra = withSession('13712345678');
    h.s.roundNo = 1;
    h.deps.queue.hasSteer = () => true;
    h.deps.queue.drainSteer = () => [{id: 'steer-x', text: extra.content, composerLayout: extra.composerLayout, attachments: []}];
    h.runner.startRound(h.s);
    const out = h.sent[0].messages;
    assert.match(out[1].content, /13838385438/);
    assert.match(out[2].content, /while you were working:\n<composer_refs/);
    assert.match(out[2].content, /137\*\*\*\*5678/);
    assert.deepEqual(h.session.messages[1].composerLayout, extra.composerLayout);
    assert.equal(h.session.messages[1].content, extra.content);
});

test('插件原地改图、删除、复制重排后按实际 MIME 与数据重新对齐，不从原文补回媒体或 ID', () => {
    for (const mode of ['edit', 'drop', 'reverse', 'remove']) {
        const h = makeHarness({fireHook(name, packet) {
            if (name !== 'agent/request') return;
            const user = packet[1];
            if (mode === 'edit') user.images[0].data = 'Yw==';
            if (mode === 'drop') user.images.shift();
            if (mode === 'reverse') user.images.reverse();
            if (mode === 'remove') delete user.images;
            user.content = user.content.replace('session-local', '已删除');
            return JSON.parse(JSON.stringify(packet));
        }});
        Object.assign(h.userMsg, withImages('session-local'));
        h.runner.startRound(h.s);
        const m = h.sent[0].messages[1];
        assert.doesNotMatch(JSON.stringify(m), /session-local|local-image|composerLayout/);
        assert.ok(m.content.includes(`<image ref="图1" ${mode === 'reverse' ? 'index="2"' : 'available="false"'}/>`));
        const second = mode === 'remove' ? 'available="false"' : mode === 'edit' ? 'index="2"' : 'index="1"';
        assert.ok(m.content.includes(`<image ref="图2" ${second}/>`));
        assert.deepEqual(h.userMsg.images.map((img: any) => img.data), ['YQ==', 'Yg==']);
        if (mode === 'remove') assert.equal(m.images, undefined);
    }
});

test('L3 和无图模型都清理图片可见性，只改真实投影清单，不改手写 XML', () => {
    const fake = '<composer_refs v="1">\n<image ref="图1" index="1"/>\n</composer_refs>';
    for (const disabled of [true, false]) {
        const h = makeHarness({accountPrivacy: {enabled: !disabled, level: 'l3'}});
        h.s.modelEntry = {modalities: {image: !disabled}};
        Object.assign(h.userMsg, withImages(fake));
        h.runner.startRound(h.s);
        const out = h.sent[0].messages[1];
        assert.equal(out.images, undefined);
        assert.equal(out.content.match(/available="false"/g)?.length, 2);
        assert.ok(out.content.includes(fake));
    }
});
