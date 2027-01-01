// 窗口装配守卫的正负例。实际源文件和分块由生产构建复核。
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {build} from 'vite';
import {checkWindowGraph,checkWindowHtml,checkWindowSource,guardWindowEntries} from '../../scripts/window-entries.mjs';
import {violationOf} from '../../scripts/arch-check.mjs';
import {createDetachedConsoleMode} from '../../src/shell/windows/dev-window-modes.ts';

test('只读入口各自只装配一份页面和可重试的启动提示',()=>{
    for (const name of ['light-view','preview','diff','debug-console']) {
        const html=readFileSync(new URL('../../'+name+'.html',import.meta.url),'utf8');
        checkWindowHtml(html,'/src/shell/windows/entries/'+name+'-window.ts');
        assert.ok(html.includes('<!-- shared-theme -->'));
        assert.ok(html.includes('id="view-start"') && html.includes('href="./'+name+'.html"'));
    }
});

test('独立便签入口只装配一个模块脚本并保留主题与启动提示',()=>{
    const html=readFileSync(new URL('../../memo.html',import.meta.url),'utf8');
    checkWindowHtml(html,'/src/bridge/memo/memo-window.ts');
    assert.ok(html.includes('<!-- shared-theme -->'));
    assert.ok(html.includes('id="view-start"') && html.includes('href="./memo.html"'));
});

test('独立 Markdown 窗口引入 KaTeX 样式，避免公式的 MathML 与排版文本重叠', () => {
    for (const path of ['monitor-window.ts', 'bridge/memo/memo-window.ts', 'shell/windows/entries/preview-window.ts']) {
        const entry = readFileSync(new URL('../../src/' + path, import.meta.url), 'utf8');
        assert.match(entry, /import ['"]katex\/dist\/katex\.min\.css['"]/, path);
    }
});

test('独立调试台只开一个远程读者，透传偏移、导出、菜单和本窗关闭',async t=>{
    const calls: unknown[]=[];
    const win: Record<string, unknown>={};
    const classes:string[]=[];
    const doc={documentElement:{classList:{remove() {}}},body:{classList:{add:(s:string)=>classes.push(s)}}};
    for (const [key,value] of Object.entries({window:win,document:doc})) {
        const old=Object.getOwnPropertyDescriptor(globalThis,key);
        Object.defineProperty(globalThis,key,{value,configurable:true});
        t.after(()=>{
            if (old) Object.defineProperty(globalThis,key,old);
            else Reflect.deleteProperty(globalThis,key);
        });
    }
    const dc={open:()=>calls.push('open')};
    let options:any;
    const mode=createDetachedConsoleMode({
        backend:{
            DebugConsoleRead:(n:number)=>({offset:n+1}),
            ExportDebugConsoleLog:(...args:string[])=>{ calls.push(args); return ''; },
            ForceClose:()=>calls.push('close'),
        },
        createContextMenu:()=>({open:(...args:unknown[])=>calls.push(args)}),
        createDebugConsole:opts=>{options=opts;return dc;},
    });
    assert.equal(mode.startConsoleWindowMode(),dc);
    assert.equal(win.__debugConsole,dc);
    assert.deepEqual(classes,['console-only']);
    assert.equal(options.detached,true);
    assert.equal(options.relay,undefined);
    assert.deepEqual(await options.remote(7),{offset:8});
    options.showContextMenu(['item'],1,2);
    options.showContextMenu(['log'],3,4,{variant:'compact'});
    await options.onExport('log','text');
    await options.onClose();
    assert.deepEqual(calls,['open',[['item'],1,2],[['log'],3,4,{variant:'compact'}],['log','text'],'close']);
});

test('入口脚本唯一，内联 import 和额外脚本被拒绝',()=>{
    const tag='<script type="module" src="/src/view.ts"></script>';
    checkWindowHtml(tag,'/src/view.ts');
    for (const extra of ['<script src="/src/main.ts"></script>',"<script>import('./src/main.ts')</script>"]) {
        assert.throws(()=>checkWindowHtml(tag+extra,'/src/view.ts'),/唯一/);
    }
    checkWindowSource('entry.ts',"import('./view.ts')");
    assert.throws(()=>checkWindowSource('entry.ts','import(route)'),/静态解析/);
});
test('只检查已迁根的传递边，循环终止，禁止间接装回全页',()=>{
    const edges=new Map([['view',['shared']],['shared',['view']],['settings',['/src/main.ts']]]);
    const walk=()=>checkWindowGraph('view',id=>edges.get(id)||[]);
    assert.equal(walk().size,2);
    for(const path of ['main','bridge/bridge-ui','shell/windows/dom-refs','settings/settings-ui','ai/ai-panel']){
        edges.set('shared',['view','D:/src/'+path+'.ts?x']);
        assert.throws(walk,/主窗口模块/);
    }
    for(const to of ['editor','terminal','settings','core','dev']) assert.equal(violationOf({from:'shell',to}),null);
    for(const to of ['ai','bridge']) assert.equal(violationOf({from:'shell',to}),'R2');
});

test('Vite 实图覆盖别名、无扩展名重导出与动态导入，未迁 HTML 仍能用主窗', async t => {
    const root = mkdtempSync(join(tmpdir(), 'cadt-window-graph-'));
    t.after(() => rmSync(root, {recursive:true, force:true}));
    mkdirSync(join(root, 'src'));
    const html = join(root, 'view.html');
    const entry = '/src/view.ts';
    const settings = join(root, 'settings.html');
    writeFileSync(html, '<script type="module" src="/src/view.ts"></script>');
    writeFileSync(settings, '<script type="module" src="/src/main.ts"></script>');
    writeFileSync(join(root, 'src/main.ts'), 'export const value = 1;');
    writeFileSync(join(root, 'src/shared.ts'), "export {value} from '@app/main';");
    const compile = () => build({
        root, configFile:false, logLevel:'silent',
        resolve:{alias:{'@app':join(root,'src').replaceAll('\\','/')}},
        plugins:[guardWindowEntries([{html, entry}])],
        build:{write:false, rollupOptions:{input:{view:html,settings}}},
    });
    const view = join(root, 'src/view.ts');
    writeFileSync(view, 'document.title = "查看";');
    await compile();
    writeFileSync(view, "import('./shared').then(m=>document.title=String(m.value));");
    await assert.rejects(compile, /独立窗口引入主窗口模块/);
});
