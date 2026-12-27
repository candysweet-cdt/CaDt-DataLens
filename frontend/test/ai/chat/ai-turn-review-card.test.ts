import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIChangesUI, type AIChangesUIDeps} from '../../../src/ai/chat/ai-changes-ui.ts';

class TestNode {
    type = '';
    className = '';
    textContent = '';
    innerHTML = '';
    dataset: Record<string,string> = {};
    children: TestNode[] = [];
    parentElement: TestNode | null = null;
    listeners = new Map<string, Array<() => void>>();
    appendChild(child: TestNode) { child.parentElement = this; this.children.push(child); return child; }
    append(...children: TestNode[]) { children.forEach(child => this.appendChild(child)); }
    setAttribute(_name: string, _value: string) {}
    addEventListener(name: string, handler: () => void) {
        const list = this.listeners.get(name) ?? [];
        this.listeners.set(name, [...list, handler]);
    }
    click() { this.listeners.get('click')?.forEach(handler => handler()); }
    get all(): TestNode[] { return [this, ...this.children.flatMap(child => child.all)]; }
    querySelector(selector: string) { return this.all.find(child => child.className.split(' ').includes(selector.slice(1))); }
    remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(x => x !== this); }
}
const wait = () => new Promise<void>(resolve => setImmediate(resolve));
test('legacy card labels current Git diff; tracked card never falls back to Git or offers an unsafe write', async () => {
    const prior = globalThis.document;
    const session = {id:'fixture', worktree:null};
    const turn = 'tr-abcdefghijklmnop1';
    const repoCalls: string[] = [], readCalls: string[] = [], docs: Array<{title:string; content:string; fixed:boolean}> = [];
    globalThis.document = {createElement:() => new TestNode()} as unknown as Document;
    try {
        let status = 'ready';
        const api = createAIChangesUI({
            currentSession:()=>session, scopeRootOf:()=> 'C:/synthetic', getScopeRoot:()=> 'C:/wrong',
            backend: {
                GitDiffFor: async (_root:string, file:string) => {repoCalls.push(file);return {diff:'diff --git a/x b/x\n'};},
                AITurnReviewRead: async (sid:string) => {readCalls.push(sid); return {status,turn,records:[{
                    opId:'op-1',relPath:'a.txt',beforeExists:false,afterExists:true,before:'',after:'project content',
                    evidence:'created',
                }]}},
            },
            openVirtualDoc: (title:string,content:string,opts:{readOnlyFixed:boolean}) => docs.push({title,content,fixed:opts.readOnlyFixed}),
        } as unknown as AIChangesUIDeps);
        const files = [{relPath:'a.txt',path:'C:/synthetic/a.txt',added:1,removed:0}];
        const legacy = api.renderChangesSummaryCard({kind:'changes-summary', changes:{files}}, session) as unknown as TestNode;
        assert(!legacy.all.some(n=>n.className.includes('undo') || n.className.includes('rollback')));
        legacy.all.find(n=>n.textContent==='查看当前 Git 差异')?.click();
        await wait();
        assert.deepEqual(repoCalls,['a.txt']);
        assert.match(docs[0].title,/当前 Git 差异/);
        const modern = api.renderChangesSummaryCard({kind:'turn-review-summary', changes:{files,reviewTurn:turn}}, session) as unknown as TestNode;
        modern.all.find(n=>n.textContent==='审阅本轮差异')?.click();
        await wait();
        // 一键打开的合并差异文档（每个文件一段，只读固定）
        assert.equal(docs.length,2);
        assert.match(docs[1].title,/本轮差异/);
        assert.equal(docs[1].fixed,true);
        assert.match(docs[1].content,/project content/);
        modern.all.find(n=>n.textContent==='反向预览')?.click();
        await wait();
        assert.equal(docs.length,3);
        assert.equal(docs[2].fixed,true);
        assert.match(docs[2].content,/不应用/);
        assert.deepEqual(readCalls,['fixture','fixture']);
        const other = api.renderChangesSummaryCard({kind:'turn-review-summary', changes:{files,reviewTurn:turn}}, session) as unknown as TestNode;
        other.all.find(n=>n.textContent==='审阅本轮差异')?.click();
        await wait();
        modern.all.find(n=>n.textContent==='反向预览')?.click();
        await wait();
        assert.equal(docs.length,5,'打开另一张卡片不会使第一张卡片失效');
        status='expired';
        modern.all.find(n=>n.textContent==='反向预览')?.click();
        await wait();
        assert.equal(docs.length,5);
        assert.deepEqual(repoCalls,['a.txt']);
        assert(modern.all.some(n=>n.textContent.includes('不可用')));
    } finally {
        globalThis.document = prior;
    }
});
