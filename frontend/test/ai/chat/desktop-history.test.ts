// 桌面请求裁剪与分组，不改变磁盘消息和工具授权。
import test from 'node:test';
import assert from 'node:assert/strict';
import {desktopHistoryPlan} from '../../../src/ai/chat/desktop-history.ts';
import {createAIDesktopControl} from '../../../src/ai/tools/ai-desktop-control.ts';

test('仅压缩旧观察和桌面自动附图，保留真实附件和正文', () => {
    const shot = {role:'user',content:'[桌面截图画面（mcp__windows__Screenshot 自动附加）]',app:{kind:'read-image'}, images:[{data:'image'}]};
    const obs = {role:'tool', name:'mcp__windows__Observe', status:'done', content:'node\n'+'x'.repeat(2200)};
    const rows = [shot, {...shot, app:null}, obs, obs, {...obs,name:'mcp__windows__Scrape'}, shot, obs];
    const plan = desktopHistoryPlan(rows, rows.length);
    assert.deepEqual([...plan.images], [0]);
    assert.deepEqual([...plan.summaries.keys()], [2]);
    assert.equal(obs.content.length, 2205);
});
test('工具组只从已授权工具中选择，可在同一会话切回全部', () => {
    const all = ['Type','Scrape','Snapshot'].map(name=>({name:'mcp__windows__'+name,mcpServer:'windows'}));
    const ctl = createAIDesktopControl({mcpToolDefs:()=>all,onControlChange:()=>undefined});
    const s={id:'a',desktopEnabled:true};
    ctl.enter(s,'','web');
    assert.deepEqual(ctl.defsForSession(s),all.slice(0,2));
    ctl.enter(s,'','all');
    assert.deepEqual(ctl.defsForSession(s),all);
    ctl.exit(s);
    assert.deepEqual(ctl.defsForSession(s),[]);
});
