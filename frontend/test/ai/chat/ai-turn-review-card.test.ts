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
    const notices: string[] = [];
    const repoCalls: string[] = [], readCalls: string[] = [], docs: Array<{title:string; content:string; fixed:boolean;patch:boolean}> = [];
    globalThis.document = {createElement:() => new TestNode()} as unknown as Document;
    try {
        let status = 'ready';
        const api = createAIChangesUI({
            flash:(message:string)=>notices.push(message), currentSession:()=>session, scopeRootOf:()=> 'C:/synthetic', getScopeRoot:()=> 'C:/wrong',
            backend: {
                AITurnReviewPin: async () => true,
                GitDiffFor: async (_root:string, file:string) => {repoCalls.push(file);return {diff:'diff --git a/x b/x\n'};},
                AITurnReviewRead: async (sid:string) => {readCalls.push(sid); return {status,turn,history:true,records:[{
                    opId:'op-1',relPath:'a.txt',beforeExists:false,afterExists:true,before:'',after:'project content',
                    evidence:'created',
                }]}},
            },
            openVirtualDoc: (title:string,content:string,opts:{readOnlyFixed:boolean;patchReview:boolean}) => docs.push({title,content,fixed:opts.readOnlyFixed,patch:opts.patchReview}),
        } as unknown as AIChangesUIDeps);
        const files = [{relPath:'a.txt',path:'C:/synthetic/a.txt',added:1,removed:0}];
        const legacy = api.renderChangesSummaryCard({kind:'changes-summary', changes:{files}}, session) as unknown as TestNode;
        assert(!legacy.all.some(n=>n.className.includes('undo') || n.className.includes('rollback')));
        legacy.all.find(n=>n.textContent==='查看当前 Git 差异')?.click();
        await wait();
        assert.deepEqual(repoCalls,['a.txt']);
        assert.match(docs[0].title,/当前 Git 差异/);
        const modern = api.renderChangesSummaryCard({kind:'turn-review-summary', changes:{files,reviewTurn:turn}}, session) as unknown as TestNode;
        const review = modern.all.find(n=>n.textContent==='审阅本轮差异')!;
        const nodes = modern.all.length;
        review.click();
        review.click();
        await wait();
        assert.equal(docs.length,2);
        assert.match(docs[1].title,/本轮差异.*\.diff$/);
        assert.equal(docs[1].fixed,true);
        assert.equal(docs[1].patch,true);
        assert.match(docs[1].content,/--- \/dev\/null\n\+\+\+ b\/a.txt\n@@ -0,0 \+1,1 @@\n\+project content/);
        assert.equal(modern.all.length,nodes);
        assert.deepEqual(readCalls,['fixture']);
        status='expired';
        review.click();
        await wait();
        assert.equal(docs.length,2);
        assert.deepEqual(repoCalls,['a.txt']);
        assert.deepEqual(notices,['本轮差异已过期']);
        assert.equal(review.textContent,'本轮差异已过期');
        review.click();
        await wait();
        assert.equal(readCalls.length,2,'过期卡片不能反复发起读取');
        assert.equal(modern.all.length,nodes);
    } finally {
        globalThis.document = prior;
    }
});
