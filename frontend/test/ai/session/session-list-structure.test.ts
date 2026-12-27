// 会话列表结构键（增量更新的判据）：结构变了必须重建，内容变了必须不重建。
//
// 这份测试是「改渲染必须同步 session-list-structure.ts」的护栏：
// 新增分区 / 分组层 / 折叠层时，如果没加结构节点，下面「敏感性」用例会红。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    AI_SESSION_GROUP_PAGE,
    captureSessionListStructure,
    itemStructureToken,
    resolveListClickTarget,
    structureKeyOf,
    tagSectionStructureNodes,
} from '../../../src/ai/session/session-list-structure.ts';

type Session = {
    id: string; title: string; pinned: boolean; archived: boolean;
    wsKey: string; wsPath: string; group: string; activity: number; runAt?: number; token: string;
};

const session = (id: string, over: Partial<Session> = {}): Session => ({
    id, title: id, pinned: false, archived: false,
    wsKey: 'ws1', wsPath: 'D:/ws1', group: '', activity: 0, token: '',
    ...over,
});

const base = (ordered: Session[], over: Record<string, unknown> = {}) => ({
    pending: false,
    filterText: '',
    archivedOpen: false,
    currentId: '',
    multiWorkspace: false,
    windowWorkspaceKey: 'ws1',
    focusedKey: 'ws1',
    sortMode: 'recent',
    workspaceOrder: [],
    ordered,
    groupOverrideOf: () => undefined,
    pageCountOf: () => undefined,
    subgroupFoldedOf: () => false,
    orchParentOf: () => '',
    isOrchChild: () => false,
    orchGroupExpanded: () => true,
    ...over,
});

const keyOf = (src: any) => captureSessionListStructure(src).key;
const kinds = (src: any) => captureSessionListStructure(src).nodes.map((n) => n.kind);

test('结构键：同一输入稳定，节点顺序敏感', () => {
    const a = captureSessionListStructure(base([session('a'), session('b')]));
    const b = captureSessionListStructure(base([session('a'), session('b')]));
    assert.equal(a.key, b.key);
    const swapped = captureSessionListStructure(base([session('b'), session('a')]));
    assert.notEqual(a.key, swapped.key, '顺序变化必须换键（否则重建也不会发生）');
});

test('结构键：空态三态（占位 / 无会话 / 无匹配）互不相同', () => {
    const loading = base([], {pending: true});
    const empty = base([]);
    const noMatch = base([session('a')], {filterText: 'zzz'});
    assert.deepEqual(kinds(loading), ['loading']);
    assert.deepEqual(kinds(empty), ['empty']);
    assert.deepEqual(kinds(noMatch), ['empty']);
    assert.equal((captureSessionListStructure(empty).nodes[0] as any).variant, 'sessions');
    assert.equal((captureSessionListStructure(noMatch).nodes[0] as any).variant, 'filter');
    assert.equal(new Set([keyOf(loading), keyOf(empty), keyOf(noMatch)]).size, 3);
});

test('结构键：置顶区在前，分区变化换键', () => {
    const plain = base([session('a'), session('b')]);
    const pinned = base([session('a', {pinned: true}), session('b')]);
    // 单工作区有路径 → 先出「工作区」分区头，再出分组头
    assert.deepEqual(kinds(plain).slice(0, 3), ['wsHead', 'groupHead', 'item']);
    assert.deepEqual(kinds(pinned).slice(0, 4), ['pinHead', 'item', 'wsHead', 'groupHead']);
    assert.notEqual(keyOf(plain), keyOf(pinned), '置顶会搬动节点，必须换键');
    // 置顶徽标（条目标题行的针）也计入条目 token
    assert.notEqual(
        itemStructureToken({pinned: true, archived: false, sideBadge: false, overLimit: false, schedIds: [], orchParent: null, orchChild: null}),
        itemStructureToken({pinned: false, archived: false, sideBadge: false, overLimit: false, schedIds: [], orchParent: null, orchChild: null}),
    );
});

test('结构键：工作区分组折叠后不产出条目，折叠态计入键', () => {
    const list = [session('a', {wsKey: 'ws1', wsPath: 'D:/ws1'}), session('b', {wsKey: 'ws2', wsPath: 'D:/ws2'})];
    // 两个组都显式展开 → 两条条目
    const open = base(list, {groupOverrideOf: (key: string) => (key === 'ws2' ? true : undefined)});
    // 只折叠 ws2（ws1 是当前工作区默认展开）→ 只剩一条条目，但两个组头都在
    const folded = base(list, {groupOverrideOf: (key: string) => (key === 'ws2' ? false : undefined)});
    assert.equal(kinds(open).filter((k) => k === 'item').length, 2);
    assert.equal(kinds(folded).filter((k) => k === 'item').length, 1);
    assert.equal(kinds(folded).filter((k) => k === 'groupHead').length, 2, '收起的分组仍要有组头');
    assert.notEqual(keyOf(open), keyOf(folded), '折叠必须换键，否则收起不生效');
});

test('结构键：过滤时命中分组强制展开（折叠态被忽略）', () => {
    const list = [session('a', {wsKey: 'ws1', wsPath: 'D:/ws1'}), session('b', {wsKey: 'ws2', wsPath: 'D:/ws2'})];
    const src = base(list, {groupOverrideOf: (key: string) => (key === 'ws2' ? false : undefined), filterText: 'b'});
    const items = captureSessionListStructure(src).nodes.filter((n) => n.kind === 'item');
    assert.deepEqual(items.map((n: any) => n.id), ['b'], '命中项必须展开可见');
});

test('结构键：子分组折叠后不产出条目，折叠态计入键', () => {
    const list = [
        session('a', {group: '前端'}),
        session('b', {group: '后端'}),
    ];
    const open = base(list);
    const folded = base(list, {subgroupFoldedOf: (key: string) => key === 'active:ws1:后端'});
    assert.equal(kinds(open).filter((k) => k === 'subHead').length, 2);
    assert.equal(kinds(folded).filter((k) => k === 'item').length, 1);
    assert.notEqual(keyOf(open), keyOf(folded));
});

test('结构键：分页只渲染一页，点更多后多一条并换键', () => {
    const list = Array.from({length: AI_SESSION_GROUP_PAGE + 2}, (_, i) => session('s' + i, {activity: i}));
    const first = captureSessionListStructure(base(list));
    assert.equal(first.nodes.filter((n) => n.kind === 'item').length, AI_SESSION_GROUP_PAGE);
    assert.ok(first.nodes.some((n) => n.kind === 'pageMore'), '还有剩余时应有「更多」');
    const more = base(list, {pageCountOf: () => AI_SESSION_GROUP_PAGE * 2});
    const second = captureSessionListStructure(more);
    assert.equal(second.nodes.filter((n) => n.kind === 'item').length, AI_SESSION_GROUP_PAGE + 2);
    assert.ok(!second.nodes.some((n) => n.kind === 'pageMore'));
    assert.notEqual(first.key, second.key, '展开下一页必须换键');
});

test('结构键：当前会话即使排在分页之外也保持可见（含批次父行）', () => {
    const list = Array.from({length: AI_SESSION_GROUP_PAGE + 3}, (_, i) => session('s' + i, {activity: i}));
    const last = 's' + (AI_SESSION_GROUP_PAGE + 2);
    const nodes = captureSessionListStructure(base(list, {currentId: last})).nodes;
    assert.ok(nodes.some((n: any) => n.kind === 'item' && n.id === last), '当前会话不能被分页藏掉');
    assert.notEqual(keyOf(base(list)), keyOf(base(list, {currentId: last})), 'current 参与结构，必须换键');
});

test('结构键：编排批次子项跟随父会话折叠，当前批次会话不被藏', () => {
    const list = [
        session('parent'),
        session('child', {wsKey: 'ws1'}),
    ];
    const collapsed = base(list, {
        isOrchChild: (id: string) => id === 'child',
        orchParentOf: (id: string) => (id === 'child' ? 'parent' : ''),
        orchGroupExpanded: () => false,
    });
    assert.deepEqual(captureSessionListStructure(collapsed).nodes.filter((n) => n.kind === 'item').map((n: any) => n.id), ['parent']);
    const viewing = base(list, {
        currentId: 'child',
        isOrchChild: (id: string) => id === 'child',
        orchParentOf: (id: string) => (id === 'child' ? 'parent' : ''),
        orchGroupExpanded: () => false,
    });
    assert.ok(captureSessionListStructure(viewing).nodes.some((n: any) => n.id === 'child'), '正在看的批次会话不能被藏');
    assert.notEqual(keyOf(collapsed), keyOf(viewing));
});

test('结构键：归档区开合与条数计入键', () => {
    const list = [session('a'), session('b', {archived: true})];
    const closed = base(list);
    const opened = base(list, {archivedOpen: true});
    assert.deepEqual(kinds(closed).slice(-1), ['archHead']);
    assert.ok(kinds(opened).filter((k) => k === 'item').length === 2);
    assert.notEqual(keyOf(closed), keyOf(opened));
    const two = base([session('a'), session('b', {archived: true}), session('c', {archived: true})], {archivedOpen: true});
    assert.notEqual(keyOf(opened), keyOf(two), '归档条数变化换键（「已归档 N」文案）');
});

test('结构键：排序模式与工作区模式换键', () => {
    const list = [
        session('a', {wsKey: 'beta', wsPath: 'D:/beta', activity: 9}),
        session('b', {wsKey: 'alpha', wsPath: 'D:/alpha', activity: 1}),
    ];
    // name：alpha 在前；recent：latest 大的 beta 在前 → 两种模式的组头顺序相反
    const byName = keyOf(base(list, {sortMode: 'name'}));
    const byRecent = keyOf(base(list, {sortMode: 'recent'}));
    assert.notEqual(byName, byRecent);
    // 多工作区开关 / 窗口工作区变化会改写「当前工作区」高亮与默认展开，必须换键
    assert.notEqual(
        keyOf(base(list, {windowWorkspaceKey: 'beta', multiWorkspace: false})),
        keyOf(base(list, {windowWorkspaceKey: 'beta', multiWorkspace: true})),
        '窗口隶属工作区时，多工作区模式让 current 高亮消失',
    );
    assert.notEqual(
        keyOf(base(list, {windowWorkspaceKey: 'beta'})),
        keyOf(base(list, {windowWorkspaceKey: 'alpha'})),
        '切换窗口绑定工作区要换键',
    );
});

test('结构键：自定义顺序表变化换键，自动排序下顺序表不参与', () => {
    const list = [
        session('a', {wsKey: 'ws1', wsPath: 'D:/ws1'}),
        session('b', {wsKey: 'ws2', wsPath: 'D:/ws2'}),
        session('c', {wsKey: 'ws3', wsPath: 'D:/ws3'}),
    ];
    const heads = (src: any) => captureSessionListStructure(src).nodes
        .flatMap((n) => (n.kind === 'groupHead' ? [n.key] : []));
    const abc = base(list, {sortMode: 'custom', workspaceOrder: ['ws1', 'ws2', 'ws3']});
    const bac = base(list, {sortMode: 'custom', workspaceOrder: ['ws2', 'ws1', 'ws3']});
    assert.notEqual(keyOf(abc), keyOf(bac), '顺序表变化必须换键（否则拖完列表不重排）');
    assert.deepEqual(heads(abc), ['ws1', 'ws2', 'ws3']);
    assert.deepEqual(heads(bac), ['ws2', 'ws1', 'ws3']);
    // 自动排序下顺序表不参与：同一份会话换顺序表不换键
    assert.equal(
        keyOf(base(list, {sortMode: 'name', workspaceOrder: ['ws1']})),
        keyOf(base(list, {sortMode: 'name', workspaceOrder: ['ws3', 'ws2']})),
    );
});

test('结构键：条目内容（标题）不进键——标题变化走快路径更新', () => {
    const a = base([session('a', {title: '旧标题'})]);
    const b = base([session('a', {title: '新标题'})]);
    assert.equal(keyOf(a), keyOf(b), '无过滤时标题只改文本，不该触发重建');
    // 但过滤中标题会影响命中集 → 换键
    const hit = base([session('a', {title: '旧标题'})], {filterText: '新'});
    const miss = base([session('a', {title: '旧标题'})], {filterText: '旧'});
    assert.notEqual(keyOf(hit), keyOf(miss));
});

test('itemStructureToken：每类徽标都计入，无徽标为空串', () => {
    const none = {pinned: false, archived: false, sideBadge: false, overLimit: false, schedIds: [] as string[], orchParent: null, orchChild: null};
    assert.equal(itemStructureToken(none), '');
    const once = (patch: Record<string, unknown>) => itemStructureToken({...none, ...patch});
    assert.notEqual(once({pinned: true}), '');
    assert.notEqual(once({archived: true}), '');
    assert.notEqual(once({sideBadge: true}), '');
    assert.notEqual(once({overLimit: true}), '');
    assert.notEqual(once({schedIds: ['t1']}), once({schedIds: ['t1', 't2']}), '定时任务数量影响「定时 N」文案');
    assert.notEqual(
        once({orchParent: {done: 1, total: 3, failed: false, attention: false, openable: true}}),
        once({orchParent: {done: 2, total: 3, failed: false, attention: false, openable: true}}),
    );
    assert.notEqual(
        once({orchChild: {batchId: 'B1', status: 'running'}}),
        once({orchChild: {batchId: 'B1', status: 'done'}}),
    );
});

test('resolveListClickTarget：状态 / 定时 / 编排 / 更多 / 条目 / 背景归属', () => {
    const chain = (hit: string[]) => (selector: string) => (hit.includes(selector) ? ({} as Element) : null);
    assert.equal(resolveListClickTarget(chain(['.ai-session-stop', '.ai-session-item'])), 'stop');
    assert.equal(resolveListClickTarget(chain(['.ai-session-badge.sched', '.ai-session-item'])), 'sched');
    assert.equal(resolveListClickTarget(chain(['.ai-session-orch-open', '.ai-session-item'])), 'orch-open');
    assert.equal(resolveListClickTarget(chain(['.ai-session-orch-toggle', '.ai-session-item'])), 'orch-toggle');
    assert.equal(resolveListClickTarget(chain(['.ai-session-more', '.ai-session-item'])), 'more');
    assert.equal(resolveListClickTarget(chain(['.ai-session-tag-badge', '.ai-session-item'])), 'tag');
    assert.equal(resolveListClickTarget(chain(['.ai-session-tag-edit', '.ai-session-item'])), 'tag-edit');
    assert.equal(resolveListClickTarget(chain(['.ai-session-stop', '.ai-session-tag-edit', '.ai-session-item'])), 'stop');
    assert.equal(resolveListClickTarget(chain(['.ai-session-item'])), 'item');
    assert.equal(resolveListClickTarget(chain([])), 'none');
    // 停止按钮优先于「更多」：两者都是条目内的按钮，点停止不能被当成打开菜单
    assert.equal(resolveListClickTarget(chain(['.ai-session-stop', '.ai-session-more', '.ai-session-item'])), 'stop');
    // 编排折叠箭头不能被当成「点整条切会话」
    assert.equal(resolveListClickTarget(chain(['.ai-session-orch-toggle', '.ai-session-item'])), 'orch-toggle');
});

test('structureKeyOf：序列化可区分各类节点', () => {
    assert.equal(structureKeyOf([]), '');
    assert.equal(structureKeyOf([{kind: 'loading'}]), 'loading');
    assert.equal(structureKeyOf([{kind: 'item', id: 'a', token: 'pin'}]), 'item:a:pin');
    assert.equal(structureKeyOf([{kind: 'tagHead', folded: true}]), 'tagHead:closed');
    assert.equal(structureKeyOf([{kind: 'tagBar', filterKey: 'k1'}]), 'tagBar:k1');
    assert.equal(structureKeyOf([{kind: 'tagEmpty'}]), 'tagEmpty');
    assert.equal(structureKeyOf([{kind: 'tagItem', id: 'a', token: 't1', origin: 'w'}]), 'tagItem:a:t1:w');
    assert.equal(structureKeyOf([{kind: 'archHead', open: true, count: 2}]), 'arch:o:2');
    assert.notEqual(
        structureKeyOf([{kind: 'groupHead', key: 'k', collapsed: true, current: false}]),
        structureKeyOf([{kind: 'groupHead', key: 'k', collapsed: false, current: false}]),
    );
    // 当前工作区高亮（.current 类）也是节点形状的一部分
    assert.notEqual(
        structureKeyOf([{kind: 'groupHead', key: 'k', collapsed: false, current: true}]),
        structureKeyOf([{kind: 'groupHead', key: 'k', collapsed: false, current: false}]),
    );
});

test('最近按运行排序；编辑过的空会话及已归档不会挤进来', () => {
    const rows = [session('new', {activity: 999}), session('old', {pinned: true, runAt: 3}),
        session('fresh', {runAt: 6}), session('arch', {archived: true, runAt: 12})];
    const nodes = captureSessionListStructure(base(rows)).nodes;
    assert.deepEqual(nodes.filter(n => n.kind === 'recentItem').map(n => 'id' in n && n.id), ['fresh', 'old']);
    assert.deepEqual(nodes.filter(n => ['pinHead','wsHead','recentHead','archHead'].includes(n.kind)).map(n => n.kind),
        ['pinHead','wsHead','recentHead','archHead']);
    for (const section of ['recent','pinned','workspace']) {
        const folded = captureSessionListStructure(base(rows, {sectionFolded: (key: string) => key === section}));
        assert.notEqual(folded.key, structureKeyOf(nodes));
        if (section === 'recent') assert.ok(!folded.nodes.some(n => n.kind === 'recentItem'));
        if (section === 'workspace') assert.ok(!folded.nodes.some(n => n.kind === 'groupHead'));
    }
    const search = captureSessionListStructure(base(rows, {filterText: 'old', sectionFolded: () => true})).nodes;
    assert.deepEqual(search.filter(n => 'id' in n).map(n => 'id' in n && n.id), ['old']);
});

test('最近按页展开，不丢条目；未关联会话同样有工作区总标题', () => {
    const many = Array.from({length: 21}, (_, i) => session('s' + i, {runAt: i + 1, wsKey: '', wsPath: ''}));
    const page = (n: number) => captureSessionListStructure(base(many, {pageCountOf: () => n})).nodes;
    assert.equal(page(0).filter(n => n.kind === 'recentItem').length, AI_SESSION_GROUP_PAGE);
    assert.equal(page(30).filter(n => n.kind === 'recentItem').length, 21);
    assert.ok(page(0).some(n => n.kind === 'wsHead'));
});

test('「标签 ›」分区与条目 tagsToken：骨架节点、折叠、筛选条、分页与来源变化全部计入结构键', () => {
    const baseRow = {id: 's1', token: 't1', origin: '工作区甲'};
    const input = (patch: Record<string, any> = {}) => ({
        visible: true, folded: false, filterKey: 'sel:[]', hasFilterBar: false,
        items: [baseRow], hasMore: false, ...patch,
    });
    const key = (patch = {}) => structureKeyOf(tagSectionStructureNodes(input(patch)));
    assert.deepEqual(tagSectionStructureNodes(input({visible: false})), [], '无带标签会话时分区骨架为空');
    assert.notEqual(key({visible: false}), key(), '分区出现/消失改变骨架键');
    assert.notEqual(key({folded: true}), key(), '折叠切换改变骨架键');
    assert.notEqual(key({filterKey: 'sel:[设计]'}), key(), 'chip 选中变化改变骨架键');
    assert.notEqual(key({hasFilterBar: true}), key(), '筛选说明条增减改变骨架键');
    assert.notEqual(key({items: [baseRow, {id: 's2', token: 't2', origin: '工作区乙'}]}), key(), '标签区条目增加改变骨架键');
    assert.notEqual(key({items: [{...baseRow, token: 't2'}]}), key(), '条目 tagsToken 变化改变骨架键');
    assert.notEqual(key({hasMore: true}), key(), '显示更多分页行计入骨架键');

    const noTags = itemStructureToken({pinned: false, archived: false, sideBadge: false, overLimit: false, schedIds: [], orchParent: null, orchChild: null});
    const tagA = itemStructureToken({pinned: false, archived: false, sideBadge: false, overLimit: false, schedIds: [], orchParent: null, orchChild: null, tagsToken: 'inline:1:A'});
    assert.notEqual(tagA, noTags, 'tagsToken 计入条目结构 token');
});
