import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIWorktree, mainRootWriteVerdict, normalizeWorktreeState, resolveWorktreeTarget, withRootMergeLock} from '../../../src/ai/tools/ai-worktree.ts';
import {createAgentIsolation, createIsolation} from '../../../src/ai/tools/isolation-provider.ts';
import {encodeAgentRun, normalizeAgentRuns} from '../../../src/ai/agent/ai-agent-resume.ts';
import {emptyPermissionRules} from '../../../src/ai/security/ai-permissions.ts';
import {createAIPatchCard} from '../../../src/ai/chat/ai-patch-card.ts';

const root = 'D:/plain';
const info = (digit: string) => {
    const name = 'snap-' + digit.repeat(32);
    return {provider: 'snapshot' as const, name, path: root + '/.cadt/worktree/' + name, baseRef: name, copied: 2, excluded: 1};
};
const main = info('a');
const child = info('b');
const pending = {
    provider: 'snapshot', root, planId: 'single-use', summary: 'review', added: 1, removed: 1,
    files: [{relPath:'ok', kind:'modify', status:'ok', added:1, removed:1, detail:'-a\n+b'},
        {relPath:'blocked', kind:'modify', status:'conflict', reason:'冲突'}],
};

function harness(scope: string = 'auto') {
    const session: any = {id: 'main', scope, workspace: root, worktree: null};
    const calls: string[] = [];
    const subs: any[] = [];
    const backend: any = new Proxy({
        IsolationMode: async () => 'snapshot',
        IsolationCreate: async (dir: string, id: string) => {
            assert.equal(dir, root);
            calls.push('create:' + id);
            return id === 'main' ? main : child;
        },
        IsolationStatus: async () => ({...pending, planId: ''}),
        IsolationPreview: async () => pending,
        IsolationApply: async (dir: string, id: string, plan: string, paths: string[]) => {
            assert.deepEqual([dir,plan,paths], [root,'single-use',['ok']]);
            calls.push('apply:' + id);
            return {mode:'partial', applied:1, skipped:0, files:[{...pending.files[0], status:'applied'}]};
        },
        IsolationDetail: async () => 'difference',
        IsolationArchive: async () => 'archive',
        IsolationList: async () => [main,child],
    }, {get(o,k) {
        if (/^(Git|Patch)/.test(String(k))) {
            calls.push('unexpected:' + String(k));
            throw new Error('No Git or generic patch transport');
        }
        return Reflect.get(o,k);
    }});
    let entry: any;
    const card = createAIPatchCard({
        ui: {refreshToolWrap() {}, renderSessionList() {}}, persistSessions() {},
        registerPending: (_: string, e: any) => {entry = e;},
    } as any, {updateComposerTakeover() {}});
    const vote: any = {allow:true, after:() => {}, dirty:() => false, rules:async()=>emptyPermissionRules(), expected:['ok']};
    const mod = createAIWorktree({
        snapshotRules: () => vote.rules(), snapshotDirty: (p:string) => vote.dirty(p),
        backend, getScopeRoot: () => session.workspace, currentSession: () => session, currentScopeOf: () => session.scope,
        requestWorktreeApproval: async (_s: any, _m: any, data: any) => {
            calls.push('approval:' + data.provider + ':' + data.action);
            return {approved: vote.allow};
        },
        requestPatchApproval: async (s: any, m: any, p: any) => {
            calls.push('review');
            const decision = card.requestPatchApproval(s,m,p,true);
            assert.deepEqual(entry.approval.selected,vote.expected);
            vote.after(entry.approval);
            entry.resolve({approved: vote.allow});
            return decision;
        },
        getSubWorktrees: () => subs, persistSessions() {}, recordToolEvent() {}, getSessions: () => [session],
        logPermission() {}, toolHalted: () => false, refreshToolWrap() {}, joinPath: (a: string,b: string) => a + '/' + b,
        patchResultText: () => 'reviewed', recordChange() { calls.push('record'); }, notifyFileChanged() {},
    } as any);
    const dispatch = (action: string, name = '') => mod.manageTool({session, toolMessage: {toolCallId:'call'}},
        {action, name, file:'blocked',reason:'test'});
    return {mod,dispatch,backend,session,calls,subs,vote};
}

test('ordinary workspace: session, spawn, restore, approval and archive never dispatch Git', async () => {
    const {mod,dispatch,backend,session,calls,subs}=harness();
    await mod.pruneStartup();
    assert.match(await dispatch('create'), /目录快照/);
    assert.deepEqual(calls, ['approval:snapshot:create','create:main']);
    session.worktree = normalizeWorktreeState(JSON.parse(JSON.stringify(session.worktree)));
    assert.match(await mod.blockFor(session), /无需 Git/);
    assert.match(await dispatch('list'), /目录快照/);
    assert.match(await dispatch('stat'), /待处理 1/);
    assert.equal(await dispatch('conflict_detail'),'difference');
    const wt = await createAgentIsolation(backend,session,() => 'other-root','worker','sub',false);
    const run = encodeAgentRun({id:'sub',parentSessionId:'main',session:{
        messages:[{role:'user',content:'test'}],worktree:wt}});
    const resumed = normalizeAgentRuns([JSON.parse(JSON.stringify(run))])[0].run.worktree;
    assert.equal(resumed.provider,'snapshot');
    assert.equal(resumed.baseRef,child.name);
    subs.push(resumed);
    assert.equal(resolveWorktreeTarget(session.worktree,subs,child.name)?.own,false);
    assert.match(await dispatch('export',child.name), /待处理/);
    assert.match(await dispatch('export'), /reviewed/);
    assert.match(await dispatch('export', info('c').name), /WORKTREE_OWNERSHIP/);
    assert.match(await dispatch('discard',child.name), /归档/);
    assert.equal(session.worktree.name,main.name);
    assert.match(await dispatch('discard'), /归档/);
    assert.equal(session.worktree,null);
    assert.deepEqual(calls.filter(x=>x.startsWith('apply:')),['apply:'+child.name,'apply:'+main.name]);
    assert.equal(calls.includes('approval:snapshot:discard'),true);
    assert.deepEqual(calls.filter(x=>x.startsWith('unexpected:')),[]);
});

test('deny, empty list, stale root, changed scope and missing copy all fail closed', async () => {
    const {mod,dispatch,backend,session,calls,vote}=harness();
    vote.allow=false;
    await dispatch('create');
    assert.equal(session.worktree,null);
    vote.allow=true;
    await mod.createForSession(session,'label',{provider:'snapshot',skipConfirm:true});
    vote.allow=false;
    assert.match(await dispatch('export'), /WORKTREE_DENIED/);
    vote.allow=true;
    vote.after = (a:any)=>{a.selected=[];};
    assert.match(await dispatch('export'), /WORKTREE_DENIED/);
    vote.after = ()=>{session.workspace='other';};
    assert.match(await dispatch('export'), /WORKTREE_DENIED/);
    session.workspace=root;
    vote.after = ()=>{session.scope='read';};
    assert.match(await dispatch('export'), /WORKTREE_DENIED/);
    assert.match(await dispatch('discard'), /WORKTREE_CONTEXT/);
    await assert.rejects(createAgentIsolation(backend,session,()=>root,'n','sub',false), /只读/);
    backend.GetPathInfo=async()=>{throw Error('path-not-found: absent');};
    assert.match(await mod.blockFor(session), /副本缺失/);
    const prefix='.cadt/worktree/'+main.name+'/';
    for(const rel of ['main.txt',prefix+'../outside',prefix+'inner/../../main', 'D:/outside', '.cadt/worktree/'+child.name+'/f']) {
        assert.equal(mainRootWriteVerdict(session.worktree,rel).verdict,'deny');
    }
    assert.equal(mainRootWriteVerdict(session.worktree,prefix+'src/file.ts').verdict,'allow');
    assert.equal(calls.some(x=>x.startsWith('apply:') || x.startsWith('unexpected:')),false);
});

test('preflight excludes dirty and denied targets; the clean file gets just one approval', async () => {
    const {backend,vote,dispatch,calls}=harness();
    await dispatch('create');
    backend.IsolationPreview=async()=>({...pending,files:['ok','dirty','deny'].map(relPath=>({...pending.files[0],relPath}))});
    vote.dirty=(p:string)=>p.endsWith('/dirty');
    vote.rules=async()=>{const rules=emptyPermissionRules();rules.write.deny.push('deny');return rules;};
    assert.match(await dispatch('export'), /未保存/);
    assert.deepEqual(calls.filter(x=>x==='review'||x.startsWith('apply:')), ['review','apply:'+main.name]);
});

test('dirty during approval, editor failure, rule read failure and changed project policy never broaden a vote', async () => {
    for (const change of ['dirty','unknown','failed','denied','mixed']) {
        const {backend,vote,dispatch,calls}=harness();
        await dispatch('create');
        if (change==='mixed') {
            backend.IsolationPreview=async()=>({...pending,files:['ok','late'].map(relPath=>({...pending.files[0],relPath}))});
            vote.expected=['ok','late'];
        }
        vote.after=()=>{
            if(change==='dirty')vote.dirty=()=>true;
            if(change==='mixed')vote.dirty=(p:string)=>p.endsWith('/late');
            if(change==='unknown')vote.dirty=()=>{throw Error('state unavailable');};
            if(change==='failed')vote.rules=async()=>{throw Error('policy unavailable');};
            if(change==='denied')vote.rules=async()=>{const r=emptyPermissionRules();r.write.deny.push('ok');return r;};
        };
        const msg=await dispatch('export');
        assert.equal(calls.filter(x=>x==='review').length,1);
        assert.equal(calls.filter(x=>x.startsWith('apply:')).length,change==='mixed'?1:0);
        if(change==='mixed') assert.match(msg,/late（文件有未保存/);
        else assert.match(msg,/WORKTREE_DENIED|PATCH_APPLY_IO/);
    }
    const {vote,dispatch,calls}=harness();
    await dispatch('create');
    vote.rules=async()=>{throw Error('read failure');};
    assert.match(await dispatch('export'),/WORKTREE_PREVIEW/);
    assert.equal(calls.includes('review'),false);
});

test('Full 档：主隔离区自动创建、干净回灌、可恢复丢弃；有冲突时不静默应用', async () => {
    const {backend,vote,dispatch,calls,session}=harness('full');
    const created=await dispatch('create');
    assert.ok(created);
    assert.equal(calls.includes('approval:snapshot:create'),false);
    assert.ok(calls.includes('create:main'));
    // 有冲突/受保护文件时不自动应用
    const blocked=await dispatch('export');
    assert.match(blocked,/冲突/);
    assert.equal(calls.includes('review'),false);
    assert.equal(calls.some(x=>x.startsWith('apply:')),false);
    // 预检全干净 → 自动应用
    const clean={...pending,files:[pending.files[0]]};
    backend.IsolationPreview=async()=>clean;
    const out=await dispatch('export');
    assert.match(out,/reviewed/);
    assert.equal(calls.includes('review'),false);
    assert.ok(calls.includes('apply:'+main.name));
    // 可恢复存档成功 → 自动丢弃
    const dropped=await dispatch('discard');
    assert.match(dropped,/归档/);
    assert.equal(calls.some(x=>x.startsWith('approval:snapshot:discard')),false);
    assert.equal(session.worktree,null);
    assert.ok(vote.allow);
});

test('provider failures never substitute Git or main; old hosts retain Git', async () => {
    const {backend,session,calls}=harness();
    backend.IsolationCreate=async()=>{throw Error('limit');};
    await assert.rejects(createAgentIsolation(backend,session,()=>root,'n','sub',false), /limit/);
    backend.IsolationMode=async()=>{throw Error('unreachable');};
    await assert.rejects(createIsolation(backend,root,'x','main',true), /unreachable/);
    assert.deepEqual(calls,[]);
    const old:any={GitWorktreeAdd:async (...args:any[])=>({name:'g',args})};
    assert.deepEqual(await createIsolation(old,root,'x','main',true),{name:'g',args:[root,'x','main',true]});
});

test('withRootMergeLock：同一主根串行合并，不同主根互不阻塞', async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    let releaseOther!: () => void;
    const gate = new Promise<void>((r) => { releaseFirst = r; });
    const p1 = withRootMergeLock('D:/main-a', async () => { order.push('a1-start'); await gate; order.push('a1-end'); return 1; });
    const p2 = withRootMergeLock('d:/MAIN-A/', async () => { order.push('a2'); return 2; });
    const p3 = withRootMergeLock('D:/main-b', async () => { order.push('b1-start'); await new Promise<void>((r) => { releaseOther = r; }); order.push('b1-end'); return 3; });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(order, ['a1-start', 'b1-start'], '不同主根并行，同主根第二个必须等待');
    releaseOther();
    assert.equal(await p3, 3);
    assert.equal(order.includes('a2'), false, '前一个合并完成前不得开始第二个');
    releaseFirst();
    assert.equal(await p1, 1);
    assert.equal(await p2, 2);
    assert.deepEqual(order.filter((x) => x.startsWith('a')), ['a1-start', 'a1-end', 'a2']);
});
