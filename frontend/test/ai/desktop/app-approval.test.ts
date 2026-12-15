import test from 'node:test';
import {normalizeApproval} from '../../../src/ai/chat/ai-message-normalize.ts';
import {messageFingerprint} from '../../../src/ai/session/ai-session-store.ts';
import assert from 'node:assert/strict';
import {createExternalToolExec} from '../../../src/ai/tools/ai-external-tool-exec.ts';
import {createAIMcp} from '../../../src/ai/tools/ai-mcp.ts';
import {createAIPendingRegistry} from '../../../src/ai/approval/pending-registry.ts';
import {normalizePermissionRules} from '../../../src/ai/security/ai-permissions.ts';
import {buildDesktopApproval, desktopAppCard} from '../../../src/ai/desktop/app-approval.ts';

const tool = 'mcp__windows__Type';
const token = 'a'.repeat(48);
const review = {name:'Notes.exe', id:'C:\\Mock\\Notes.exe', icon:'data:image/png;base64,AAAA', token, canAdd:true};
const blocked = {text:'blocked\n[state=blocked code=app_blocked sent=false]', isError:true};
const session = {id:'s1'};

async function simulate(outcome: string, viaCapability = false) {
    const calls: any[] = [], notices: any[] = [];
    const message: any = {toolCallId:'test1'};
    let owner = 'go:one', scope = 'auto';
    const registry = createAIPendingRegistry(new Proxy({
        config: () => ({}), toolHalted: () => message.interrupted === true,
    } as any, {get(target, prop) {return target[prop] ?? (() => {});}}));
    const mod = createAIMcp({backend: {MCPCallTool: async (_: string, raw: string) => {
        const payload = JSON.parse(raw);
        calls.push(payload);
        if (outcome === 'blocked') return blocked;
        if (outcome === 'allowlisted') return {text:'ok'};
        if (!payload.__cadtDesktopReview.token) return {...blocked, desktopReview: review};
        if (outcome === 'changed') return blocked;
        if (outcome === 'emergency') return {text:'stopped\n[state=blocked code=stopped sent=false]',isError:true};
        if (outcome.startsWith('input-')) return {text:'stopped\n[state=blocked code=input_changed sent=false]',isError:true};
        if (outcome === 'sent-unknown') return {text:'stopped\n[state=result_unknown code=input_changed sent=true]',isError:true};
        if (outcome === 'failed-save') return {text:'ok', appStatus:'保存失败', appSaved:false};
        return {text:'ok', appStatus:'已保存', appSaved:true};
    }}});
    const exec = createExternalToolExec({
        permissions: {
            commandRulesFor: () => [], scopeOf: () => scope, projectRules: async () => normalizePermissionRules({}),
            log: () => {}, requestCommandApproval: () => {throw new Error('must use action approval');},
        }, mcp: {mod, logActivity: () => {}, toolNames: () => [tool]},
        desktop: {mod: {enabledOn: () => true, activeOn: () => true, ownerFor: () => owner, activeInfo: () => ({reason:'填写测试表格'})},
            flash: (...args: unknown[]) => notices.push(args), hold: registry.hold},
    } as any);
    const input = {text:'hidden-fixture', __cadtDesktopReview:{token:'from-model',add:true}, __cadtDesktopScope:'full'};
    const ctx = {session, toolMessage:message};
    const run = viaCapability ? exec.invokeBackend({source:'windows',tool:'Type',publicName:tool},input,ctx)
        : exec.invokeMcpToolWithApproval(tool,input,ctx);
    await new Promise(resolve => setTimeout(resolve,0));
    assert.equal(calls.length,1);
    assert.deepEqual(calls[0].__cadtDesktopReview,{action:'test1'});
    assert.equal(calls[0].__cadtDesktopScope,'auto');
    if (!['allowlisted','blocked'].includes(outcome)) {
        assert.equal(message.status,'pending');
        const card = desktopAppCard(message.approval)!;
        assert.equal(card.name,review.name);
        assert.equal(card.icon,review.icon);
        assert.equal(card.reason,'填写测试表格');
        assert.equal(message.approval.rememberLabel,'同时加入白名单');
        assert.doesNotMatch(JSON.stringify(message.approval), /hidden-fixture|data:image|Mock|aaaaaa/);
        if (outcome === 'owner') owner = 'go:next';
        if (outcome === 'scope') scope = 'full';
        if (outcome === 'stop') message.interrupted = true;
        if (outcome === 'cancel') registry.cancel('cancel', session.id);
        else registry.decide(message,outcome !== 'reject',['once','input-once'].includes(outcome) ? '' : 'desktop-app');
        registry.decide(message,true,'desktop-app'); // stale duplicate clicks are inert
    } else assert.equal(message.approval,undefined);
    const result = await run;
    return {result,calls,notices,approval:message.approval};
}

for (const outcome of ['once','add','reject','stop','cancel','owner','scope','changed','failed-save','allowlisted','blocked']) {
    test('桌面应用审批 → ' + outcome, async () => {
        const {result,calls,notices} = await simulate(outcome);
        const retried = ['once','add','changed','failed-save'].includes(outcome);
        assert.equal(calls.length,retried ? 2 : 1);
        if (retried) assert.deepEqual(calls[1].__cadtDesktopReview,{action:'test1',token,add:outcome!=='once'});
        assert.equal(result.ok,['once','add','failed-save','allowlisted'].includes(outcome));
        if (outcome==='failed-save') assert.deepEqual(notices,[['保存失败',true]]);
        if (outcome==='add') assert.deepEqual(notices,[['已保存',false]]);
        if (outcome==='once') assert.deepEqual(notices,[]);
        assert.doesNotMatch(JSON.stringify(result), /aaaaaa|hidden-fixture|data:image/);
    });
}
test('选择只作意图记录，结果与授权分开；停控不重试，重开会话不丢信息',async () => {
    for(const outcome of ['add','failed-save','input-add','input-once','sent-unknown']) {
        const {result,calls,notices,approval}=await simulate(outcome);
        const saved=normalizeApproval(JSON.parse(JSON.stringify(approval))) as any;
        assert.equal(saved.actionName,'desktop_application');
        assert.equal(saved.remember,outcome==='input-once'?'':'desktop-app');
        assert.equal(saved.desktopStatus,({add:'saved','failed-save':'not-saved','input-add':'paused','input-once':'paused','sent-unknown':'uncertain'} as Record<string,string>)[outcome]);
        assert.equal(calls.length,2);
        if (outcome.startsWith('input-') || outcome==='sent-unknown') {
            assert.match(JSON.stringify(result),/DESKTOP_INPUT_CHANGED.*retryable=no/);
            assert.match(notices[0][0],/暂停/);
            assert.match(notices[0][0],outcome==='sent-unknown'?/可能已执行/:/未发送/);
            if (outcome!=='input-once') assert.match(notices[0][0],/未加入白名单/);
        }
        assert.notEqual(messageFingerprint({approval:saved}),messageFingerprint({approval:{...saved,desktopStatus:''}}));
    }
    const other={kind:'action',actionName:'browser_act',remember:'desktop-app',state:'approved',actor:'user'};
    assert.equal(normalizeApproval(other)?.remember,'');
    assert.equal(normalizeApproval({...other,actionName:'desktop_application',state:'denied'})?.remember,'');
    const emergency=await simulate('emergency');
    assert.equal(emergency.calls.length,2);
    assert.equal(emergency.approval.desktopStatus,'stopped');
    assert.match(emergency.notices[0][0],/已停止.*未加入白名单/);
    const blocked=await simulate('input-add',true);
    assert.equal(blocked.result.denied,true,'must not fall back to a different backend');
    assert.equal(blocked.calls.length,2);
});
test('能力来源路径也等待审批，拒绝不自动回退',async () => {
    const {result,calls} = await simulate('reject',true);
    assert.equal(result.ok,false);
    assert.equal(result.denied,true);
    assert.equal(calls.length,1);
});
test('不展示输入值、远程图标或不可用的持久授权',() => {
    const approval = buildDesktopApproval({...review,canAdd:false,icon:'https://invalid.example/icon'}, tool,
        {reason:'填写 hidden-fixture',text:'hidden-fixture'},session,'',()=>true)!;
    const card = desktopAppCard(approval)!;
    assert.equal(card.icon,'');
    assert.equal(approval.rememberLabel,'');
    assert.doesNotMatch(card.reason,/hidden-fixture/);
    assert.match(card.reason,/输入文本/);
});
