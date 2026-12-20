import test from 'node:test';
import assert from 'node:assert/strict';
import {groupConfirmedReview, formatTurnReviewFile} from '../../../src/ai/chat/ai-turn-review-view.ts';
import type {ReviewRecord} from '../../../src/ai/chat/ai-turn-review.ts';

function rec(id: string, a: string, b: string, oldVersion: string, newVersion: string): ReviewRecord {
    return {opId:id, relPath:'same.txt', kind:'edit', evidence:'created', before:a, after:b, beforeVersion:oldVersion, afterVersion:newVersion, beforeExists:true, afterExists:true};
}
test('confirmed chain presents net edits, and a round back to the same bytes is net zero', () => {
    const records=[rec('1','preserved','working','v1','v2'),rec('2','working','next','v2','v3')];
    const got=groupConfirmedReview({turn:'1',status:'ready',records});
    assert.equal(got.diffs.length,1);
    assert.equal(got.diffs[0].before,'preserved');
    assert.equal(got.diffs[0].after,'next');
    assert.match(formatTurnReviewFile(got.diffs[0],true),/-next\n\+preserved/);
    records.push(rec('3','next','preserved','v3','v4'));
    assert.deepEqual(groupConfirmedReview({turn:'1',status:'ready',records}).diffs,[]);
});
test('interleaved version or omitted evidence never becomes a synthetic net change', () => {
    const records=[{...rec('1','A','B','1','2'),evidence:'observed'},rec('2','C','D','3','4'),{...rec('3','D','E','4','5'),reason:'external'}];
    const got=groupConfirmedReview({turn:'1',status:'partial',records});
    assert.equal(got.unmerged,true);
    assert.match(formatTurnReviewFile(got.diffs[0],false), /写入观测/);
    assert.equal(got.unavailable,1);
    assert.deepEqual(got.diffs.map(x=>[x.before,x.after]),[['A','B'],['C','D']]);
});
