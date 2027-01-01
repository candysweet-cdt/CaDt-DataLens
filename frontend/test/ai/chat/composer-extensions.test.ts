// composer-extensions.test.ts：真插件加载链 + 宿主侧静态声明、绘制与交互边界。
// 无需真实剪贴板、WebView、文件或网络。
import test from 'node:test';
import assert from 'node:assert/strict';
import {getPluginContainer,loadPlugins} from '../../../src/plugin/plugins.ts';
import {matchComposerPlugin,registerComposerPlugin} from '../../../src/core/ai-settings/composer-plugins.ts';
import {ComposerHighlight,composerHighlightRanges} from '../../../src/ai/chat/composer-highlight.ts';

const raw='plugin:tracker:issue:ABC-123';
const declaration={id:'issue',label:'工单'};
const code='cadt.registerComposerToken({id:"issue",label:"工单"});';
const backend=(...sources:{id:string;code:string}[])=>({GetPluginSources:async()=>sources});

test('插件仅声明短标记；不读取 getter，不接受执行、改写、目标、任意前缀或对象转换',()=>{
    let invoked=0;
    const run=()=>++invoked;
    for(const spec of [null,run,[],{...declaration,run},{...declaration,match:run},{...declaration,rewrite:run},
        {...declaration,target:'https://example.org'},{...declaration,prefix:'http:'},{...declaration,id:'../path'},
        {...declaration,id:{toString:run}},{...declaration,label:'<b>'},{...declaration,label:'a\nb'},
        {id:'issue',get label(){invoked++;return '插件';}},Object.create(declaration)]) {
        assert.throws(()=>registerComposerPlugin('tracker',spec));
    }
    assert.throws(()=>registerComposerPlugin('evil:tracker',declaration));
    assert.equal(invoked,0);
    assert.equal(matchComposerPlugin(raw),undefined);
});

test('匹配仅限完整命名空间；快照、冲突、过期 disposer 不会改变新注册',()=>{
    const spec={...declaration};
    const off=registerComposerPlugin('tracker',spec);
    spec.label='变化';
    assert.deepEqual(matchComposerPlugin(raw),{label:'工单 · ABC-123'});
    for(const text of [raw+'\n',raw+' extra',' '+raw,raw+'/file.txt',raw+':foo','https://example.org',
        'plugin:tracker:issue:','plugin:other:issue:X','plugin:tracker:issue2:X',raw+'a'.repeat(64)]) {
        assert.equal(matchComposerPlugin(text),undefined);
    }
    assert.throws(()=>registerComposerPlugin('tracker',spec),/已注册/);
    off();
    const again=registerComposerPlugin('tracker',spec);
    off();
    assert.deepEqual(matchComposerPlugin(raw),{label:'变化 · ABC-123'});
    again();
    assert.equal(matchComposerPlugin(raw),undefined);
});

test('真实 cadt 接线：冲突按 owner 回收、禁用重放清空、显式注销和迟到注册',async()=>{
    const other='plugin:other:issue:A';
    const errors=await loadPlugins(backend({id:'tracker',code:code+code},{id:'other',code}));
    assert.equal(errors.length,1);
    assert.match(errors[0],/tracker.*已注册/);
    assert.equal(matchComposerPlugin(raw),undefined);
    assert.deepEqual(matchComposerPlugin(other),{label:'工单 · A'});
    getPluginContainer().disposeOwner('other');
    assert.equal(matchComposerPlugin(other),undefined);
    assert.deepEqual(await loadPlugins(backend({id:'tracker',code:'const off='+code+'off();'})),[]);
    assert.equal(matchComposerPlugin(raw),undefined);
    assert.deepEqual(await loadPlugins(backend({id:'tracker',code:code+'cadt.provide("plugin.tracker.late",cadt.registerComposerToken);'})),[]);
    const late=getPluginContainer().get('plugin.tracker.late');
    assert.deepEqual(matchComposerPlugin(raw),{label:'工单 · ABC-123'});
    await loadPlugins(backend());
    assert.throws(()=>late(declaration),/本轮/);
    assert.equal(matchComposerPlugin(raw),undefined);
});

test('颜色、时间和正则仅给提示；不编译表达式，不拆网址、路径或 Markdown',()=>{
    const text='`#fff` **#fff** https://example.org/#fff /src/main.ts:9 #abc #12345680 1700000000 1700000000123 /([/gi /a\\/b/g';
    const ranges=composerHighlightRanges(text);
    assert.deepEqual(ranges.map(s=>s.kind),['code','markup','link','path','color','color','timestamp','timestamp','regexp','regexp']);
    assert.equal(ranges[4].hint,'rgb(170, 187, 204)');
    assert.equal(ranges[5].hint,'rgba(18, 52, 86, 0.502)');
    assert.equal(ranges[6].hint,'2023-11-14T22:13:20.000Z');
    assert.equal(ranges[7].hint,'2023-11-14T22:13:20.123Z');
    assert.match(ranges[8].hint!,/全局.*忽略大小写/);
    assert.equal(text.slice(ranges[9].start,ranges[9].end),'/a\\/b/g');
    assert.ok(ranges.slice(4).every(s=>!s.target));
    assert.deepEqual(composerHighlightRanges('#abcde #abcxyz 12345678901 /x/gg /x/uv /tmp/app/bin'),[]);
    assert.equal(composerHighlightRanges('#abc '.repeat(500)).length,400);
});

test('绘制按七项独立策略；提示与导航互斥，clear 撤销 range 和监听，不插入编辑节点',()=>{
    const text='`#fff` #abc 1700000000 /a/i https://example.org src/file.ts src/file.ts:2:3';
    const node={nodeType:3,data:text};
    const highlights=new Map();
    const ownerDocument={defaultView:{CSS:{highlights},Highlight:Set},
        createRange:()=>({setStart(n,i){this.startContainer=n;this.startOffset=i;},setEnd(n,i){this.endOffset=i;},
            getClientRects(){return [{left:this.startOffset,right:this.endOffset,top:0,bottom:10}];}}),
        caretRangeFromPoint:x=>({startContainer:node,startOffset:x}),documentElement:{clientWidth:800},
        createElement:()=>({style:{setProperty(){},removeProperty(){}},classList:{toggle(){}},setAttribute(){},remove(){tip=null;}})};
    const handlers=new Map();
    let tip:any=null;
    const host={ownerDocument,childNodes:[node],after:el=>tip=el,
        addEventListener:(name,fn)=>handlers.set(name,fn),removeEventListener:(name,fn)=>{if(handlers.get(name)===fn) handlers.delete(name);}};
    const painter=new ComposerHighlight(host as unknown as HTMLElement);
    const seen:string[]=[];
    painter.paint(kind=>{seen.push(kind);return kind!=='location';});
    assert.deepEqual(seen,['markdown','color','timestamp','regexp','url','path','location']);
    assert.equal(painter.hit(text.indexOf('#abc'),2),null);
    assert.deepEqual(painter.hit(text.indexOf('https:'),2),{url:'https://example.org'});
    assert.equal(painter.hit(text.lastIndexOf('src'),2),null);
    handlers.get('pointermove')({target:host,clientX:text.indexOf('#abc'),clientY:2});
    assert.equal(tip.textContent,'rgb(170, 187, 204)');
    painter.paint(kind=>kind==='location');
    assert.equal(tip,null);
    assert.equal(handlers.size,0);
    assert.deepEqual(painter.hit(text.lastIndexOf('src'),2),{path:'src/file.ts',line:2,column:3});
    assert.equal(painter.hit(text.indexOf('src'),2),null);
    painter.clear();
    assert.ok([...highlights.values()].every(layer=>!layer.size));
    assert.deepEqual(host.childNodes,[node]);
});
