// ai-file-ref-enhance.test.ts：文件引用升级（AP-17g 拆出的 tools/ai-file-ref-enhance.ts）。
// 这段的契约是「宁可不动，也不能误伤」：形状不认识就保持普通 code，stat 失败也保持普通 code；
// 反过来，缓存必须真的省掉重复 stat（流式期间每帧都重建节点，没缓存会把后端打满）。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAIFileRefEnhance} from '../../../src/ai/tools/ai-file-ref-enhance.ts';

/** 造一个 code/容器节点桩。 */
function codeNode(text, {inPre = false, refState = ''} = {}) {
    return {
        tag: 'CODE',
        textContent: text,
        className: '',
        dataset: refState ? {aiRefState: refState} : {},
        classList: {
            add(n) { this.owner.className = (this.owner.className + ' ' + n).trim(); },
        },
        closest(sel) { return inPre && sel === 'pre' ? {tag: 'PRE'} : null; },
        owner: null,
    };
}

// 作用域桩只实现 querySelectorAll（被测函数也只用这一个入口），
// 对不上完整 HTMLElement，故返回值按 any。
function scopeWith(nodes): any {
    return {querySelectorAll: (sel) => (sel === 'code' ? nodes : [])};
}

// over 是 duck-typed 开关袋（context / resolveThrows / noBackend / statThrows / isDir）
function setup(over: any = {}) {
    const statCalls = [];
    const resolveCalls = [];
    const deps = {
        getWorkspaceContext: () => over.context || {openFiles: []},
        aiResolveScopePath: (path, session) => {
            resolveCalls.push([path, session]);
            if (over.resolveThrows) throw new Error('out of scope');
            if (over.resolveOutside) {
                const err: any = new Error('路径超出工作区范围：' + path);
                err.outOfWorkspace = true;
                err.absPath = over.resolveOutside === true ? '/other/' + path : over.resolveOutside;
                throw err;
            }
            return '/ws/' + path;
        },
        currentSession: () => ({id: 's1'}),
        backend: () => (over.noBackend ? {} : {
            GetPathInfo: async (path) => {
                statCalls.push(path);
                if (over.statThrows) throw new Error('gone');
                return over.isDir === true ? {isDir: true} : {isDir: false};
            },
        }),
    };
    const mod = createAIFileRefEnhance(deps);
    // classList.add 需要回指节点
    const wrap = (node) => { node.classList.owner = node; return node; };
    return {mod, statCalls, resolveCalls, wrap};
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('作用域为空直接返回', () => {
    const {mod} = setup();
    assert.doesNotThrow(() => mod.enhanceAIFileRefs(null));
    assert.doesNotThrow(() => mod.enhanceAIFileRefs(undefined));
});

test('围栏代码块与已处理过的节点跳过', () => {
    const {mod, statCalls} = setup();
    const inPre = codeNode('src/a.ts:12', {inPre: true});
    const done = codeNode('src/b.ts', {refState: 'file'});
    mod.enhanceAIFileRefs(scopeWith([inPre, done]));
    assert.equal(statCalls.length, 0, '围栏块与已处理节点都不该再去 stat');
    assert.equal(inPre.dataset.aiRefState, undefined);
});

test('不认识的形状保持普通 code（零误伤）', () => {
    const {mod, statCalls} = setup();
    const plain = codeNode('const x = 1');
    mod.enhanceAIFileRefs(scopeWith([plain]));
    assert.equal(statCalls.length, 0);
    assert.equal(plain.dataset.aiRefState, undefined, '形状不认识时连标记都不该写');
});

test('裸文件名先按已开标签页匹配，命中就不走作用域解析', async () => {
    const {mod, statCalls, resolveCalls, wrap} = setup({
        context: {openFiles: ['/ws/opened/main.ts']},
    });
    const node = wrap(codeNode('main.ts'));
    mod.enhanceAIFileRefs(scopeWith([node]));
    assert.equal(resolveCalls.length, 0, '已开文件命中时不必再解析');
    await tick();
    assert.deepEqual(statCalls, ['/ws/opened/main.ts']);
    assert.equal(node.dataset.aiRefState, 'file');
    assert.equal(node.dataset.aiRefPath, '/ws/opened/main.ts');
    assert.ok(node.className.includes('ai-file-ref'));
});

test('解析越界 / 无后端 → 保持普通 code', () => {
    const outOfScope = setup({resolveThrows: true});
    const node1 = outOfScope.wrap(codeNode('outside/file.ts:3'));
    outOfScope.mod.enhanceAIFileRefs(scopeWith([node1]));
    assert.equal(node1.dataset.aiRefState, 'none');
    assert.equal(outOfScope.statCalls.length, 0);

    const noBackend = setup({noBackend: true});
    const node2 = noBackend.wrap(codeNode('src/b.ts'));
    noBackend.mod.enhanceAIFileRefs(scopeWith([node2]));
    assert.equal(node2.dataset.aiRefState, 'none', '后端缺 GetPathInfo 时不能假装成功');
});

test('stat 失败（文件已不在）保持普通 code，且不抛', async () => {
    const {mod, wrap} = setup({statThrows: true});
    const node = wrap(codeNode('src/gone.ts'));
    mod.enhanceAIFileRefs(scopeWith([node]));
    await tick();
    assert.equal(node.dataset.aiRefState, 'none');
    assert.equal(node.className.includes('ai-file-ref'), false, '失败不该上 chip 样式');
});

test('目录不算文件引用', async () => {
    const {mod, wrap} = setup({isDir: true});
    const node = wrap(codeNode('src/dir.md'));
    mod.enhanceAIFileRefs(scopeWith([node]));
    await tick();
    assert.equal(node.dataset.aiRefState, 'none');
});

test('同一路径第二次直接命中缓存，不再 stat（流式每帧重建节点也扛得住）', async () => {
    const {mod, statCalls, wrap} = setup();
    const first = wrap(codeNode('src/a.ts'));
    mod.enhanceAIFileRefs(scopeWith([first]));
    await tick();
    assert.equal(statCalls.length, 1);

    const second = wrap(codeNode('src/a.ts'));
    mod.enhanceAIFileRefs(scopeWith([second]));
    assert.equal(statCalls.length, 1, '缓存命中不该重复打后端');
    assert.equal(second.dataset.aiRefState, 'file', '缓存命中也要立刻上 chip（同步）');
    assert.equal(second.dataset.aiRefPath, '/ws/src/a.ts');
});

test('带行号的引用把行列写进 dataset 供跳转用', async () => {
    const {mod, wrap} = setup();
    const node = wrap(codeNode('src/a.ts:12:5'));
    mod.enhanceAIFileRefs(scopeWith([node]));
    await tick();
    assert.equal(node.dataset.aiRefState, 'file');
    assert.equal(node.dataset.aiRefLine, '12');
    assert.equal(node.dataset.aiRefCol, '5');
});


test('附加目录限定路径越界但带 absPath → 仍升级为可点击引用芯片', async () => {
    const {mod, statCalls, wrap} = setup({resolveOutside: true});
    const node = wrap(codeNode('api::src/config.json'));
    mod.enhanceAIFileRefs(scopeWith([node]));
    await tick();
    assert.deepEqual(statCalls, ['/other/api::src/config.json']);
    assert.equal(node.dataset.aiRefState, 'file');
    assert.ok(node.className.includes('ai-file-ref'));
    assert.equal(node.dataset.aiRefPath, '/other/api::src/config.json');
});
