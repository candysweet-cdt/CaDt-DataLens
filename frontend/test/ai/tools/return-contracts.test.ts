// 内置工具及 app_control 动作的静态返回契约。test:ai 自动递归收集。
// JSON 是逐项审阅的固定预期；改接口时只更新受影响条目，并补对应行为测试。
// {k:v} 为对象，[] 为数组，| 为分支，& 为追加，@ 为调用，. 为取值，$ 为动态值。
// / 后为文本数据依赖与附件，→ 指向另行检查的投影函数。外部任意正文不锁字面值。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {returnContracts} from './return-sources.ts';
import {sampleProjection} from './return-projection.ts';
import {AI_TOOL_DEFS} from '../../../src/ai/tools/ai-tool-defs.ts';
import {APP_ACTION_SPECS} from '../../../src/ai/core/app-action-catalog.ts';

const expected=JSON.parse(readFileSync(new URL('./return-contracts.json',import.meta.url),'utf8'));
const actual=returnContracts();

test('登记双向一致：遗漏、删除、同名覆盖或失去数据源都必须报错',()=>{
    const names=[...Object.values(AI_TOOL_DEFS).map(d=>d.name),...APP_ACTION_SPECS.map(a=>a.name)];
    assert.deepEqual(Object.keys(actual.entries).sort(),names.sort());
    for(const group of ['entries','formatters'] as const) {
        assert.deepEqual(Object.keys(actual[group]).sort(),Object.keys(expected[group]).sort());
    }
});

for(const [name,signature] of Object.entries(actual.entries)) {
    test('返回契约 '+name,()=>{
        assert.ok(signature);
        assert.equal(signature,expected.entries[name],name+' 返回分支、字段、格式化依赖或附件变化');
        for(const target of signature.matchAll(/→([a-zA-Z0-9./#_-]+)/g)){
            const fn=target[1];
            assert.ok(actual.formatters[fn],name+' 的数据源失效 '+fn);
            assert.equal(actual.formatters[fn],expected.formatters[fn],name+' 的嵌套返回字段变化 '+fn);
        }
    });
}

test('解析器反例：不能漏掉嵌套项、拒绝分支、后加字段、文本或附件',()=>{
    const src="function handler(x) { if(!x.ok) return {denied:true}; const r={rows:x.list.map(i=>({id:i.id,ready:!!i.ready}))}; r.page=x.cursor; return JSON.stringify(r); }";
    const initial=sampleProjection(src);
    for(const [before,after] of [['id:i.id','name:i.name'],['!!i.ready','String(i.ready)'],['denied:true','denied:false'],
        ['r.page=x.cursor;',''],['JSON.stringify(r)','r']]){
        assert.notEqual(initial,sampleProjection(src.replace(before,after)),before);
    }
    const text="function text(s){const lines=[];lines.push('id='+s.id);return lines.join(' ')}";
    assert.notEqual(sampleProjection(text),sampleProjection(text.replace('s.id','s.title')));
    const picture="function attach(){queue({role:'user',images:[{data:payload,mime:'image/png'}]});return 'ok'}";
    assert.notEqual(sampleProjection(picture),sampleProjection(picture.replace('images','videos')));
});

// 对于未做二次投影的原生项，直接检查 JSON 标签与可选性，避免把 Promise<unknown> 当作完整契约。
function nativeSource(file:string) {
    return readFileSync(new URL('../../../../internal/'+file,import.meta.url),'utf8').replace(/\r\n/g,'\n');
}
const structs=[
    ['list_mcp_samples','mcpsamples/samples.go','MCPSampleInfo','id name description capability serverName toolName publicToolName prerequisites envKeys installed scriptPath scriptExists commandPreview clientEnabled'],
    ['desktop_worker','mcp/desktop_runtime.go','DesktopWorkerInfo','action state reason? toolCount running control stopped? lastError?'],
    ['get_storage','storage/scan.go','Tile','scope label path bytes files otherBytes otherFiles available'],
    ['db_list_connections','dbclient/dbclient.go','ConnectionConfig','id name kind host port database? user? allowEdit updatedAt'],
];
for(const [action,file,type,fields] of structs) {
    test(action+' 后端字段 '+type,()=>{
        const block=nativeSource(file).split('type '+type+' struct {')[1]?.split('\n}')[0];
        assert.ok(block,type+' 结构体不存在');
        const tags=Array.from(block.matchAll(/json:"(\w+)(,omitempty)?"/g),m=>m[1]+(m[2]?'?':''));
        assert.deepEqual(tags.sort(),fields.split(' ').sort());
    });
}
test('install_mcp_sample 正常安装和补回脚本两类回执',()=>{
    const source=nativeSource('mcpsamples/samples.go').split('func (s *Samples) MCPInstallSample(')[1];
    const blocks=Array.from(source.matchAll(/return map\[string\]interface\{\}\{([^}]+)\}, nil/g),m=>m[1]);
    assert.equal(blocks.length,2);
    const common='installed id name serverName toolName publicToolName scriptPath commandPreview envKeys note'.split(' ');
    const results=blocks.map(b=>Array.from(b.matchAll(/"(\w+)":/g),m=>m[1]).sort());
    assert.deepEqual(results.sort((a,b)=>a.length-b.length),[common.sort(),[...common,'repaired'].sort()]);
});
