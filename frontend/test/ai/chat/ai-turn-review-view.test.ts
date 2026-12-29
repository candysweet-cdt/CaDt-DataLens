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
    assert.match(formatTurnReviewFile(got.diffs[0],[]),/-preserved\n\+next/);
    records.push(rec('3','next','preserved','v3','v4'));
    assert.deepEqual(groupConfirmedReview({turn:'1',status:'ready',records}).diffs,[]);
});
test('continuous observed overwrites merge into one observed net diff; a version break still splits by operation', () => {
    const obs = (id: string, a: string, b: string, oldVersion: string, newVersion: string): ReviewRecord => ({
        opId:id, relPath:'notes.md', kind:'modify', evidence:'observed', before:a, after:b,
        beforeVersion:oldVersion, afterVersion:newVersion, beforeExists:true, afterExists:true,
    });
    const merged = groupConfirmedReview({turn:'1', status:'partial', records:[
        obs('1','A','B','v1','v2'), obs('2','B','C','v2','v3'), obs('3','C','D','v3','v4'),
    ]});
    assert.equal(merged.unmerged, false);
    assert.equal(merged.diffs.length, 1);
    assert.equal(merged.diffs[0].before, 'A');
    assert.equal(merged.diffs[0].after, 'D');
    assert.equal(merged.diffs[0].observed, true);
    assert.equal(merged.diffs[0].ops, 3);
    assert.match(formatTurnReviewFile(merged.diffs[0], []), /-A\n\+D/);
    // 新建后再连续覆盖：链首是已确认新建，但链里含观测写入 ⇒ 整条仍标观测、不合成确证净差异
    const created = groupConfirmedReview({turn:'1', status:'partial', records:[
        {opId:'1', relPath:'new.txt', kind:'create', evidence:'created', before:'', after:'one\n', beforeExists:false, afterExists:true, afterVersion:'v1'},
        {opId:'2', relPath:'new.txt', kind:'modify', evidence:'observed', before:'one\n', after:'two\n', beforeVersion:'v1', afterVersion:'v2', beforeExists:true, afterExists:true},
    ]});
    assert.equal(created.unmerged, false);
    assert.equal(created.diffs.length, 1);
    assert.equal(created.diffs[0].beforeExists, false);
    assert.equal(created.diffs[0].after, 'two\n');
    assert.equal(created.diffs[0].observed, true);
    // 版本对不上（外部夹写）→ 不合成净值，按操作分开并带序号
    const split = groupConfirmedReview({turn:'1', status:'partial', records:[
        obs('1','A','B','v1','v2'), obs('2','X','D','v9','v10'),
    ]});
    assert.equal(split.unmerged, true);
    assert.deepEqual(split.diffs.map(d => [d.before, d.after, d.opIndex, d.opTotal]), [['A','B',1,2],['X','D',2,2]]);
});
test('interleaved version or omitted evidence never becomes a synthetic net change', () => {
    const records=[{...rec('1','A','B','1','2'),evidence:'observed'},rec('2','C','D','3','4'),{...rec('3','D','E','4','5'),reason:'external'}];
    const got=groupConfirmedReview({turn:'1',status:'partial',records});
    assert.equal(got.unmerged,true);
    assert.equal(got.diffs[0].observed, true);
    assert.equal(got.unavailable,1);
    assert.deepEqual(got.diffs.map(x=>[x.before,x.after]),[['A','B'],['C','D']]);
});

test('审阅按三行上下文拆分，第二段行号计入前一段新增行', () => {
    const mid = Array.from({length:10},(_,i)=>String(i)).join('\n');
    const records = [rec('1',mid+'\nold','first\n'+mid+'\nnew','1','2')];
    const {diffs} = groupConfirmedReview({turn:'1',status:'ready',records});
    assert.equal(formatTurnReviewFile(diffs[0], []),
        '--- a/same.txt\n+++ b/same.txt\n@@ -1,3 +1,4 @@\n+first\n 0\n 1\n 2\n@@ -8,4 +9,4 @@\n 7\n 8\n 9\n-old\n+new');
    const notes: string[] = [];
    assert.equal(formatTurnReviewFile({...diffs[0],before:'',after:'',beforeExists:false},notes),'');
    assert.deepEqual(notes,['same.txt：新建空文件']);
});
