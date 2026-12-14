import test from 'node:test';
import assert from 'node:assert/strict';
import {summarizeStewardUsage} from '../../src/settings/panes/steward-usage.ts';
test('steward totals separate parent and child, do not bill unreported reservations',()=>{
    const root={rootTaskId:'t',model:'a',ts:1700000000000,callKind:'dispatch',known:true,charged:3,requestState:'finished'};
    const child={...root,agentId:'s',callKind:'subagent',model:'b',charged:4};
    const failed={...child,known:false,charged:999,requestState:'failed',ts:root.ts+86400000};
    const all=summarizeStewardUsage([root,child,failed]);
    assert.deepEqual([all.requests,all.total,all.own,all.children,all.unknown,all.failed,all.days.length],[3,7,3,4,1,1,2]);
    const selection=summarizeStewardUsage([root,child,failed],{agentId:'s',model:'b',rootTaskId:'t',callKind:'subagent'});
    assert.deepEqual([selection.requests,selection.total,selection.own],[2,4,0]);
});
