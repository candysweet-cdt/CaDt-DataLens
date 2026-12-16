import test from 'node:test';
import assert from 'node:assert/strict';
import {LightState,parsePosition} from '../../src/editor/light/light-edit-model.ts';

test('轻量编辑：只读、确认期和初始页面不接受变更',()=>{
    const doc=new LightState();
    assert.equal(doc.edited(),false);
    doc.mounted(1,true);
    assert.equal(doc.edited(),false);
    doc.mounted(2,false);
    doc.frozen=true;
    assert.equal(doc.edited(),false);
    assert.equal(doc.dirty,false);
    assert.equal(doc.revision,0);
});

test('轻量编辑：延迟保存回执不能清掉新编辑或同窗下一文件',()=>{
    const doc=new LightState();
    doc.mounted(1,false);
    doc.edited();
    doc.edited();
    assert.equal(doc.saved(1,1),false);
    assert.equal(doc.dirty,true);
    doc.conflict=true;
    doc.mounted(2,false);
    assert.equal(doc.conflict,false);
    doc.edited();
    assert.equal(doc.saved(1,1),false);
    assert.equal(doc.dirty,true);
    assert.equal(doc.saved(2,1),true);
    assert.equal(doc.dirty,false);
});

test('轻量编辑：定位按 1 起算，兼容中文分隔符，拒绝异常行列',()=>{
    assert.deepEqual(parsePosition('5'),[5,1]);
    assert.deepEqual(parsePosition(' 2：13 '),[2,13]);
    assert.deepEqual(parsePosition('3,5'),[3,5]);
    for(const s of ['','0','1:0','2:-1','1000000000','3:4:5','9.9','2:1\n4'])
        assert.equal(parsePosition(s),null);
});
