import assert from 'node:assert/strict';
import test from 'node:test';
import {memoWorkspaceChange} from '../../src/bridge/memo/memo-workspace-watch-event.ts';

const event = {window:'memo',epoch:'50',document:true,images:false};

test('accepts only the live memo window plus registration epoch',() => {
    assert.deepEqual(memoWorkspaceChange(event,'memo','50'), {document:true,images:false});
    assert.equal(memoWorkspaceChange(event,'memo-2','50'),null);
    assert.equal(memoWorkspaceChange(event,'memo','49'),null);
    assert.equal(memoWorkspaceChange(event,'memo',''),null);
    assert.equal(memoWorkspaceChange({...event,document:'true'},'memo','50'),null);
    assert.equal(memoWorkspaceChange({...event,document:false},'memo','50'),null);
});
