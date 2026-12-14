import test from 'node:test';
import assert from 'node:assert/strict';
import {audience, memberLabel, merge, projection, wantsSend, type API, type Snapshot} from '../../../src/ai/peerchat/client.ts';

const room = {id:'r',title:'room',members:[{id:'a',name:'同名'},{id:'b',name:'同名'}]};
function snap(revision:number, id='r'): Snapshot {
    return {room:{...room,id},revision,usage:{input:80,output:10,held:0,calls:1,limit:200000},
        messages:[{id:'reply',seq:2,mode:'answer',text:'@全体成员 '+revision,status:'done',memberId:'b',
            replyTo:'first',targets:[],reason:'',held:0,input:80,output:10}]};
}

test('stable recipients instead of generated text, duplicates, labels or stale chips',()=>{
    assert.equal(memberLabel(room,'b'),'同名 · 2');
    assert.deepEqual(audience('selected',['b','b']),{mode:'selected',mentions:['b']});
    assert.deepEqual(audience('share',['b']),{mode:'share',mentions:[]});
    assert.deepEqual(audience('all',['b']),{mode:'all',mentions:[]});
    assert.deepEqual(audience('auto',[]),{mode:'auto',mentions:[]});
});
test('IME and Shift + Enter never submit',()=>{
    const key={key:'Enter',isComposing:false,shiftKey:false,keyCode:13};
    assert.ok(wantsSend(key));
    assert.ok(!wantsSend({...key,isComposing:true}));
    assert.ok(!wantsSend({...key,keyCode:229}));
    assert.ok(!wantsSend({...key,shiftKey:true}));
});
test('incremental projection never regresses or duplicates streamed replies',()=>{
    const current=snap(5);
    assert.equal(merge(current,snap(4)),current);
    assert.deepEqual(merge(current,snap(9)),snap(9));
});
test('two notifications when disconnected, switch and late read',async()=>{
    let release!:()=>void;
    const wait=new Promise<void>(r=>{release=r;});
    const calls:string[]=[],renders:string[]=[];
    const api={async PeerSnapshot(id:string,after:number){
        calls.push(id+':'+after);
        if(id==='r') await wait;
        return snap(after+1,id);
    }} as API;
    const client=projection(api,s=>renders.push(s.room.id+':'+s.revision),assert.fail);
    const first=client.open('r');
    client.notify('r');client.notify('r');
    void client.open('other');
    release();await first;await client.refresh();
    client.dispose();await client.refresh();
    assert.deepEqual(calls,['r:0','other:0','other:1']);
    assert.deepEqual(renders,['other:1','other:2']);
});
