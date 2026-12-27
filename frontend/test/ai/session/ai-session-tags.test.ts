// 会话自定义标签（ai-session-tags.ts / ai-session-tags-view.ts / meta 持久化链路）测试。
// 运行：node --test test/ai/session/ai-session-tags.test.ts（已纳入 test:ai 目录参数覆盖）
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {
    SESSION_TAG_MAX_LEN, SESSION_TAGS_MAX_COUNT,
    normalizeTag, tagKey, normalizeSessionTags, validateSessionTagInput, toggleSessionTag,
    estimateTextPx, tagBadgeLayout, tagBadgePlan, tagBadgeToken, tagRowContentWidth,
    tagMatchesFilter, collectUsedTags, filterTaggedSessions, hasTaggedSessions, pruneTagFilterSelection,
    renameTagEverywhere, removeTagEverywhere,
    resolveTagColorIndex, normalizeTagColorMap, withTagColor, renameTagColorEntry, removeTagColorEntry,
} from '../../../src/ai/session/ai-session-tags.ts';
import {
    buildSessionMeta, metaSignature,
} from '../../../src/ai/session/ai-session-store.ts';
import {normalizeSession} from '../../../src/ai/session/ai-session-normalize.ts';
import {createSessionDiskStore} from '../../../src/ai/session/ai-session-disk.ts';
import {encodeSessionHeader, encodeMessageEvent, encodeSessionLines} from '../../../src/ai/session/ai-session-store.ts';
import {mergeLoadedSessions, metasDiffer, overlayHydrated} from '../../../src/ai/session/ai-session-merge.ts';
import {forkSettings} from '../../../src/ai/session/ai-session-fork.ts';
import {SESSION_TAG_COLORS_KEY} from '../../../src/core/storage-keys.ts';
import {sessionMetaMatches} from '../../../src/ai/panel/pure-imports.ts';
import {
    itemStructureToken, structureKeyOf, tagSectionStructureNodes,
} from '../../../src/ai/session/session-list-structure.ts';
import {buildSessionTagBadges, createSessionTagsView} from '../../../src/ai/session/ai-session-tags-view.ts';

// ---------- D3 归一与上限 ----------

test('标签归一：trim、剥 #、去控制字符、折叠内部空白、去重保留先现大小写', () => {
    assert.equal(normalizeTag('  ## 工作   汇报  '), '工作 汇报');
    assert.equal(normalizeTag('#项目\n\t甲'), '项目 甲');
    assert.equal(normalizeTag('\u0000  \u007F'), '');
    assert.equal(normalizeTag(123 as unknown as string), '');
    assert.equal(tagKey('  Work '), 'work');
    assert.equal(tagKey('##Work\u0000'), 'work', '比较键同样剥 # 与控制字符');
    assert.deepEqual(normalizeSessionTags(['Work', 'work', ' #设计 ', '设计']), ['Work', '设计']);
    assert.deepEqual(normalizeSessionTags('not-array'), []);
    assert.deepEqual(normalizeSessionTags([1, null, {}, ' 有效 ', '']), ['有效']);
});

test('D3 字数上限：按 Unicode 码点计 20（emoji 不算 2 字），写入口拒绝、读入口截断', () => {
    const twentyEmoji = '😀'.repeat(20);
    assert.equal(Array.from(twentyEmoji).length, 20);
    assert.equal(twentyEmoji.length, 40, 'UTF-16 码元是 40');
    assert.equal(normalizeTag(twentyEmoji), twentyEmoji);

    const mix20 = '工作'.repeat(9) + '😀🎉'; // 18 + 2 = 20 码点
    assert.equal(Array.from(mix20).length, 20);
    assert.equal(normalizeTag(mix20), mix20);

    const twentyOne = '😀'.repeat(21);
    const ok20 = validateSessionTagInput([], twentyEmoji);
    assert.equal(ok20.ok, true);
    const no21 = validateSessionTagInput([], twentyOne);
    assert.equal(no21.ok, false);
    if (!no21.ok) assert.match(no21.error, /20/);

    // 读盘归一兜底截断到 20 码点，不报错
    const truncated = normalizeSessionTags([twentyOne]);
    assert.equal(Array.from(truncated[0]).length, 20);
});

test('D3 数量上限：每会话最多 8 个，写入口拒绝第 9 个并提示重名，读入口截前 8', () => {
    assert.equal(SESSION_TAG_MAX_LEN, 20);
    assert.equal(SESSION_TAGS_MAX_COUNT, 8);
    const eight = Array.from({length: 8}, (_, i) => '标签' + (i + 1));
    assert.deepEqual(normalizeSessionTags(eight), eight);
    const over = normalizeSessionTags([...eight, '第九', '第十']);
    assert.equal(over.length, 8);
    assert.deepEqual(over, eight);

    const tooMany = validateSessionTagInput(eight, '第九');
    assert.equal(tooMany.ok, false);
    if (!tooMany.ok) assert.match(tooMany.error, /8/);
    const dup = validateSessionTagInput(['Work'], ' work ');
    assert.equal(dup.ok, false);
    if (!dup.ok) assert.match(dup.error, /相同/);
    assert.equal(validateSessionTagInput(['a'], '  ').ok, false);

    assert.deepEqual(toggleSessionTag(['A', 'B'], 'b'), ['A']);
    assert.deepEqual(toggleSessionTag(['A'], 'C'), ['A', 'C']);
    assert.deepEqual(toggleSessionTag(eight, '第九'), eight, '写入口超限时 toggleSessionTag 不静默截断');
    assert.deepEqual(toggleSessionTag(['#work'], 'WORK'), [], '比较键清洗后识别重名');
});

// ---------- D1 自适应 badge 布局 ----------

test('D1 tagBadgeLayout：0 none / 1 恒 inline / 2 看剩余宽度 / ≥3 below', () => {
    assert.equal(tagBadgeLayout([], 400), 'none');
    assert.equal(tagBadgeLayout(undefined, 400), 'none');
    assert.equal(tagBadgeLayout(['这是一个非常非常非常非常非常长的标签'], 130), 'inline', '1 个再长也同行');

    // 2 个短标签：宽预算同行、窄预算（剩余给标题不足）换下一行
    assert.equal(tagBadgeLayout(['a', 'b'], 420), 'inline');
    assert.equal(tagBadgeLayout(['中文标签甲', '中文标签乙'], 210), 'below');

    // 窄侧栏下 minRemainPx 放宽到行宽一半：a/b 总宽约 54.3px，110px 时剩余 55.7 ≥ 55（一半）→ inline；100px 时 45.7 < 50 → below
    assert.equal(tagBadgeLayout(['a', 'b'], 110), 'inline', '窄预算下剩余标题宽 ≥ 行宽一半时同行');
    assert.equal(tagBadgeLayout(['a', 'b'], 100), 'below');

    assert.equal(tagBadgeLayout(['a', 'b', 'c'], 1200), 'below');
    assert.ok(Math.abs(estimateTextPx('中a', 10) - 15.6) < 1e-6);
});

test('tagBadgeToken：编码布局与 tags 内容，不含颜色序号概念', () => {
    const planA = tagBadgePlan(['设计', '前端'], 600);
    assert.equal(planA.layout, 'inline');
    assert.equal(planA.token, tagBadgeToken(['设计', '前端'], planA.layout));
    assert.notEqual(planA.token, tagBadgePlan(['前端', '设计'], 600).token, '顺序变化改变指纹');
    assert.notEqual(planA.token, tagBadgePlan(['设计'], 600).token, '数量变化改变指纹');
    assert.equal(tagBadgeToken(['A'], 'inline'), tagBadgeToken(['A'], 'inline'));
    assert.notEqual(tagBadgeToken(['A'], 'inline'), tagBadgeToken(['A'], 'below'), '仅布局变化也改变指纹');
    // 行宽预算扣分组缩进 + 右侧操作区；标志位变化会改变预算从而可能改变布局
    assert.equal(tagRowContentWidth(0), 236, '未测到行宽时回落 236');
    assert.equal(tagRowContentWidth(400), 400 - 113);
    assert.ok(tagRowContentWidth(400, {pinned: true}) < tagRowContentWidth(400));
    assert.ok(tagRowContentWidth(400, {schedCount: 2}) < tagRowContentWidth(400, {schedCount: 0}));
    assert.equal(tagRowContentWidth(100), 120, '窄容器保底 120');
});

// ---------- 筛选、聚合与生命周期清洗 ----------

test('标签筛选 OR / AND、去重、排除归档、按活动排序与 chips 计数排序', () => {
    const s1 = {id: 's1', tags: ['工作', '设计'], updatedAt: 20};
    const s2 = {id: 's2', tags: ['工作'], updatedAt: 30};
    const s3 = {id: 's3', tags: ['设计'], archivedAt: 99, updatedAt: 40};
    const s4 = {id: 's4', tags: [], updatedAt: 50};
    const all = [s1, s2, s3, s4, s1];

    assert.equal(tagMatchesFilter(['A', 'B'], ['a', 'c'], 'any'), true);
    assert.equal(tagMatchesFilter(['A', 'B'], ['a', 'c'], 'all'), false);
    assert.equal(tagMatchesFilter(['A', 'B'], ['a', 'b'], 'all'), true);
    assert.equal(tagMatchesFilter([], [], 'all'), true);

    const orRows = filterTaggedSessions(all, ['设计', '工作'], 'any', {activityOf: (s) => Number(s.updatedAt)});
    assert.deepEqual(orRows.map((s) => s.id), ['s2', 's1'], '按 activity 倒序且按 id 去重');
    const andRows = filterTaggedSessions(all, ['设计', '工作'], 'all');
    assert.deepEqual(andRows.map((s) => s.id), ['s1']);
    const archivedRows = filterTaggedSessions(all, ['设计'], 'any', {includeArchived: true});
    assert.deepEqual(archivedRows.map((s) => s.id), ['s3', 's1'], '显式含归档时按活动排序');

    assert.deepEqual(collectUsedTags(all, {includeArchived: false}), [
        {name: '工作', count: 2}, {name: '设计', count: 1},
    ]);
    // 同计数按 zh-Hans-CN 名称排
    const sameCount = collectUsedTags([
        {id: 'x', tags: ['设计', '工作']},
    ]);
    assert.deepEqual(sameCount.map((u) => u.name), ['工作', '设计']);
    // 全部统计含归档时 设计 也变成 2（与 工作 同计数，按名称序）
    const withArchived = collectUsedTags(all, {includeArchived: true});
    assert.deepEqual(withArchived, [{name: '工作', count: 2}, {name: '设计', count: 2}]);
    // 计数不同则计数优先（即使名称排序靠后）
    assert.deepEqual(collectUsedTags([
        {id: 'p', tags: ['乙']}, {id: 'q', tags: ['乙']}, {id: 'r', tags: ['甲']},
    ]).map((u) => [u.name, u.count]), [['乙', 2], ['甲', 1]]);
});

test('显隐判据与选中集清洗：删光标签后分区不可见且残留选中集被清空', () => {
    const sessions = [
        {id: 'a', tags: ['工作'], archivedAt: null},
        {id: 'b', tags: ['工作'], archivedAt: 123}, // 只有归档还挂着同名标签
    ];
    assert.equal(hasTaggedSessions(sessions), true);
    assert.equal(hasTaggedSessions([{id: 'z', tags: ['  ', '#', 12 as unknown as string]}]), false, '归一后为空的脏标签不撑起分区');
    assert.deepEqual(pruneTagFilterSelection(['#工作', '已消失'], ['工作'], true), ['#工作'], '清洗后同名选中项保留');

    sessions[0].tags = []; // 未归档全删光、只剩归档带标签
    assert.equal(hasTaggedSessions(sessions), false, '未归档无有效标签时分区不出现');
    assert.equal(hasTaggedSessions(sessions, {includeArchived: true}), true);
    assert.equal(removeTagEverywhere(sessions, '#工作').length, 1, '全局删除按清洗后的比较键命中归档 # 前缀');
    assert.equal(hasTaggedSessions(sessions, {includeArchived: true}), false, '全局删除后归档也干净');
    assert.deepEqual(pruneTagFilterSelection(['工作'], [], false), [], '分区隐藏时清空整个选中集');

    // 重命名 / 删除后清洗归零标签的选中项
    assert.deepEqual(pruneTagFilterSelection(['旧名', '保留'], ['新名', '保留'], true), ['保留']);
});

// ---------- 全局重命名（含自动合并）与删除 ----------

test('全局重命名：批量替换、目标重名合并去重、不突破 8 上限、支持仅改大小写', () => {
    const sessions = [
        {id: '1', tags: ['前端', 'React']},
        {id: '2', tags: ['前端']},
        {id: '3', tags: ['React', '工具']},
        {id: '4', tags: [], archivedAt: 10}, // 归档会话若带旧标签也应被覆盖（这里加一个）
    ];
    sessions[3].tags = ['前端'];

    const res = renameTagEverywhere(sessions, '前端', 'Web前端');
    assert.equal(res.changed.length, 3);
    assert.deepEqual(sessions[0].tags, ['Web前端', 'React']);
    assert.deepEqual(sessions[1].tags, ['Web前端']);
    assert.deepEqual(sessions[3].tags, ['Web前端'], '归档会话上的标签一并迁移');

    // 重名合并：会话同时有「前端」与「React」，把 React 改名为 前端 后只剩一个 前端
    const merged = renameTagEverywhere([{id: 'm', tags: ['React', '前端', '其他']}], 'React', '前端');
    assert.equal(merged.changed.length, 1);
    assert.deepEqual(merged.changed[0].tags, ['前端', '其他'], '合并后不重复追加');

    // 满 8 个标签的会话合并不超 8
    const full = {id: 'f', tags: Array.from({length: 8}, (_, i) => (i === 3 ? '旧' : 't' + i))};
    renameTagEverywhere([full], '旧', 't0');
    assert.ok(full.tags.length <= 8);
    assert.deepEqual(full.tags, ['t0', 't1', 't2', 't4', 't5', 't6', 't7']);

    // 仅改大小写也生效
    const casing = renameTagEverywhere([{id: 'c', tags: ['work']}], 'work', 'Work');
    assert.deepEqual(casing.changed[0].tags, ['Work']);

    // 无效新名不动数据
    const untouched = [{id: 'u', tags: ['keep']}];
    assert.equal(renameTagEverywhere(untouched, 'keep', '   ').changed.length, 0);
    assert.deepEqual(untouched[0].tags, ['keep']);
});

// ---------- 颜色偏好字典（纯运算） ----------

test('颜色字典：默认哈希稳定 0..7、显式改色覆盖、大小写命中、改名迁移与删除清理', () => {
    const h1 = resolveTagColorIndex('工作', {});
    assert.ok(h1 >= 0 && h1 < 8 && Number.isInteger(h1));
    assert.equal(h1, resolveTagColorIndex('工作', {}), '同名哈希稳定');

    let map = withTagColor({}, '工作', 3);
    assert.equal(resolveTagColorIndex('工作', map), 3);
    assert.equal(resolveTagColorIndex('work', withTagColor({}, 'Work', 5)), 5, '大小写不敏感查颜色');
    assert.equal(withTagColor(map, '工作', 99)['工作'], 7, '越界色序号收敛到 7 而非落脏色');

    map = withTagColor(map, 'Web前端', 6);
    const renamed = renameTagColorEntry(withTagColor({}, '工作', 3), '工作', '事务');
    assert.equal(renamed['事务'], 3);
    assert.equal('工作' in renamed, false);
    // 目标已有颜色时保留目标已有色
    const keepTarget = renameTagColorEntry({A: 1, B: 2}, 'A', 'B');
    assert.equal(keepTarget.B, 2);
    assert.equal('A' in keepTarget, false);
    // 仅改大小写：颜色键跟随新显示名，旧键清除
    const cased = renameTagColorEntry({work: 4}, 'work', 'Work');
    assert.deepEqual(cased, {Work: 4});

    // 历史脏字典（大小写 / # 前缀别名）归一经 tagKey 去重，查询不再按大小写分裂
    const dirty = normalizeTagColorMap({'#work': 3, Work: 5, ok: 0, bad1: -1, bad2: 8, bad3: 1.5, bad4: '2', '': 3});
    assert.deepEqual(dirty, {Work: 5, ok: 0}, '同比较键别名合并、非法值剔除');
    assert.equal(resolveTagColorIndex('WORK', dirty), 5, '查询不再按大小写分裂');
    assert.deepEqual(withTagColor({'#work': 3, Work: 5}, 'WORK', 1), {WORK: 1}, '写入新色清掉全部别名');
    assert.deepEqual(removeTagColorEntry({Work: 4, '#work': 4, keep: 1}, 'work'), {keep: 1}, '删除清掉全部别名');
});

// ---------- meta.json 写盘 / 读回归一 / 合并保护 / 占位会话落盘往返 ----------

test('meta 往返：tags 归一落盘再读回一致，空标签不写 tags 键且变化改变签名', () => {
    const s = normalizeSession({id: 's1', title: 'T', tags: [' #工作 ', '工作', '#设计'], messages: []});
    assert.ok(s);
    assert.deepEqual(s!.tags, ['工作', '设计']);
    const meta = buildSessionMeta(s);
    assert.deepEqual(meta.tags, ['工作', '设计']);
    const back = normalizeSession(JSON.parse(JSON.stringify(meta)));
    assert.deepEqual(back!.tags, ['工作', '设计']);

    const emptyMeta = buildSessionMeta({id: 's2', title: 'T2', tags: []});
    assert.equal('tags' in emptyMeta, false, '空标签不往 meta.json 塞空数组');
    assert.equal('tags' in buildSessionMeta({id: 's3'}), false);
    assert.equal('tags' in buildSessionMeta({id: 's4', tags: ['  ', 12, '#']}), false, '归一后为空的脏标签也不落键');
    assert.notEqual(metaSignature(buildSessionMeta({id: 's1', tags: []})), metaSignature(buildSessionMeta({id: 's1', tags: ['工作']})), '改标签必须触发 meta 重写');

    // 脏 meta 兜底：非数组、非字符串、30 字、12 个标签
    const dirty = normalizeSession({id: 'd', tags: [null, 'x'.repeat(30), ...Array.from({length: 12}, (_, i) => 't' + i)]});
    assert.equal(dirty!.tags.length, 8);
    assert.equal(dirty!.tags[0].length, 20);
});

test('重读合并保护：本轮刚把标签清空不被旧磁盘 tags 覆盖；跨窗比较 tags 差异', () => {
    const memory = [{id: 's1', title: 'T', tags: [], _metaWrittenAt: 2000}];
    const disk = [{id: 's1', title: 'T', tags: ['旧标签'], updatedAt: 1000}];
    mergeLoadedSessions(memory, disk, {readStartedAt: 1500, metaOf: (s) => buildSessionMeta(s)});
    assert.deepEqual(disk[0].tags, [], '空 tags 不落 meta 键时也要显式清掉 disk.tags');

    const metaWithTag = buildSessionMeta({id: 's1', tags: ['A'], updatedAt: 10});
    assert.equal(sessionMetaMatches(metaWithTag, {id: 's1', title: '', tags: ['A'], updatedAt: 10, messages: []}), true);
    assert.equal(sessionMetaMatches(metaWithTag, {id: 's1', title: '', tags: [], updatedAt: 10, messages: []}), false, '标签不同触发重读合并');
});

test('占位 _stub 会话打标签：只写 meta 不动正文，重读 meta 与已水合合并后标签仍在', async () => {
    const id = 'stub-tag-1';
    const message = {role: 'user', content: 'hello', ts: 2000};
    const logText = encodeSessionLines([
        encodeSessionHeader({id, title: '占位会话', workspace: 'D:/w', createdAt: 1000}),
        encodeMessageEvent(message, 'm-1', false),
    ]);
    const metaStore = new Map<string, string>();
    metaStore.set(id, JSON.stringify(buildSessionMeta({
        id, title: '占位会话', workspace: 'D:/w', createdAt: 1000, updatedAt: 2000,
        messages: [message], tags: ['原始'],
    })));
    const calls = {append: 0, rewrite: 0, read: 0};
    const backend = {
        AISessionList: async () => [...metaStore.values()],
        AISessionRead: async () => { calls.read++; return logText; },
        AISessionWriteMeta: async (sid: string, text: string) => { metaStore.set(sid, text); },
        AISessionAppend: async () => { calls.append++; },
        AISessionRewrite: async () => { calls.rewrite++; },
        AISessionDelete: async () => {},
        AISessionStat: async () => ({size: logText.length, exists: true}),
    };
    const store: any = (createSessionDiskStore as any)({
        backend, normalizeMessage: (m: any) => m,
    });

    const stubs = store.toStubs(await store.loadMetas(), normalizeSession);
    assert.equal(stubs.length, 1);
    assert.equal(stubs[0]._stub, true);
    assert.deepEqual(stubs[0].tags, ['原始']);
    const initialCount = stubs[0]._msgCount;

    // 未水合占位直接改标签 → 持久化 → 队列排空
    stubs[0].tags = normalizeSessionTags(['原始', '新标签', '设计']);
    await store.persistSession(stubs[0]);
    const idle = await store.whenIdle(id);
    assert.ok(!idle.error, 'meta 写盘无错误：' + (idle.error || ''));
    assert.equal(calls.read, 0, '占位打标签完全不读正文');
    assert.equal(calls.append, 0, '占位打标签不 append 日志');
    assert.equal(calls.rewrite, 0, '占位打标签不 rewrite 日志');

    const savedMeta = JSON.parse(metaStore.get(id)!);
    assert.deepEqual(savedMeta.tags, ['原始', '新标签', '设计']);
    assert.equal(savedMeta.messageCount, initialCount, '占位条数缓存不被清成 0');

    // 模拟重读 meta → toStubs → overlayHydrated 到已水合内存对象
    const freshStubs = store.toStubs(await store.loadMetas(), normalizeSession);
    assert.deepEqual(freshStubs[0].tags, ['原始', '新标签', '设计']);
    const hydratedLive: any = {
        ...normalizeSession({...savedMeta, messages: [message]}), messages: [{role: 'user', content: 'in-memory'}],
        tags: ['原始'], // 旧的内存标签
    };
    const merged = overlayHydrated([hydratedLive], freshStubs, {readStartedAt: Date.now() + 60_000});
    assert.equal(merged[0], hydratedLive, '已水合保留内存对象引用');
    assert.deepEqual(hydratedLive.tags, ['原始', '新标签', '设计'], '磁盘最新 tags 同步进已水合对象');
    assert.deepEqual(hydratedLive.messages, [{role: 'user', content: 'in-memory'}], '正文不被覆盖');

    // 清空全部标签后 meta.json 不写 tags 键，重读回来是干净的 []
    hydratedLive.tags = [];
    await store.persistSession(hydratedLive);
    await store.whenIdle(id);
    const clearedMeta = JSON.parse(metaStore.get(id)!);
    assert.equal('tags' in clearedMeta, false);
    assert.deepEqual(normalizeSession(clearedMeta)!.tags, []);
});

// ---------- 结构键与 token 敏感性 ----------

test('结构键：tagsToken 计入 itemStructureToken；tagSectionStructureNodes 各输入敏感', () => {
    const baseToken = itemStructureToken({
        pinned: false, archived: false, sideBadge: false, overLimit: false, schedIds: [],
        orchParent: null, orchChild: null,
    });
    const withTagA = itemStructureToken({
        pinned: false, archived: false, sideBadge: false, overLimit: false, schedIds: [],
        orchParent: null, orchChild: null, tagsToken: tagBadgePlan(['A'], 600).token,
    });
    assert.notEqual(withTagA, baseToken);
    assert.equal(withTagA, itemStructureToken({
        pinned: false, archived: false, sideBadge: false, overLimit: false, schedIds: [],
        orchParent: null, orchChild: null, tagsToken: tagBadgePlan(['A'], 600).token,
    }), '同 tags 与 layout 的 token 稳定（与颜色序号无关）');
    assert.notEqual(tagBadgeToken(['A'], 'inline'), tagBadgeToken(['A'], 'below'), '仅 inline ↔ below 改变 token（隔离 tags 变量）');
    const belowToken = itemStructureToken({
        pinned: false, archived: false, sideBadge: false, overLimit: false, schedIds: [],
        orchParent: null, orchChild: null, tagsToken: tagBadgePlan(['A', 'B', 'C'], 600).token,
    });
    assert.equal(tagBadgePlan(['A', 'B', 'C'], 600).layout, 'below', '≥3 个标签布局为 below');
    assert.notEqual(withTagA, belowToken, '数量变化也改变 token');

    const mk = (patch: Record<string, any> = {}) => tagSectionStructureNodes({
        visible: true, folded: false, filterKey: 'k1', hasFilterBar: false,
        items: [{id: 's1', token: 't1', origin: '工作区甲'}], hasMore: false, ...patch,
    });
    const key = (patch = {}) => structureKeyOf(mk(patch));
    assert.equal(mk({visible: false}).length, 0, '无标签会话时标签分区节点为空');
    assert.notEqual(structureKeyOf(mk({visible: false})), key(), '分区出现/消失改变骨架键');
    assert.notEqual(key({folded: true}), key(), '标签区折叠切换改变骨架键');
    assert.equal(mk({folded: true}).length, 1, '折叠时只出分区头');
    assert.notEqual(key({filterKey: 'k2'}), key(), 'chip 选中 / 匹配模式变化改变骨架键');
    assert.notEqual(key({hasFilterBar: true}), key(), '筛选说明条出现改变骨架键');
    assert.notEqual(key({items: []}), key(), '条目清空出现空态节点');
    assert.notEqual(key({items: [{id: 's2', token: 't1', origin: '工作区甲'}]}), key(), '标签区条目增减改变骨架键');
    assert.notEqual(key({items: [{id: 's1', token: 't2', origin: '工作区甲'}]}), key(), '标签区条目 tagsToken 变化改变骨架键');
    assert.notEqual(key({items: [{id: 's1', token: 't1', origin: '工作区乙'}]}), key(), '工作区来源变化改变骨架键');
    assert.notEqual(key({hasMore: true}), key(), '分页「显示更多」节点计入骨架键');
});

// ---------- 视图层节点测试（轻量 DOM 桩）：badge 截断、分区显隐、chips 筛选交互 ----------

function camelOf(key: string): string {
    return key.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
}

/** 极简选择器匹配：tag / .class / [data-x="v"] / [attr] 组合，足够覆盖 DOM 桩里的查询。 */
function matchesSingle(node: any, selector: string): boolean {
    if (!node || typeof node.tagName !== 'string' || !selector) return false;
    const parts = selector.trim().match(/^[a-zA-Z0-9-]+|\.[a-zA-Z0-9_-]+|\[[^\]]+\]/g) || [];
    for (const part of parts) {
        if (part.startsWith('.')) {
            if (!node.classList?.contains(part.slice(1))) return false;
        } else if (part.startsWith('[')) {
            const m = /^\[([^\]=]+)(?:=["']?([^"'\]]+)["']?)?\]$/.exec(part);
            if (!m) return false;
            const key = m[1], want = m[2];
            const got = key.startsWith('data-') ? node.dataset?.[camelOf(key.slice(5))] : node.getAttribute?.(key);
            if (got == null || (want != null && String(got) !== want)) return false;
        } else if (node.tagName !== part.toUpperCase()) {
            return false;
        }
    }
    return true;
}

function fakeNode(tag: string): any {
    const node: any = {
        tagName: tag.toUpperCase(), tag, children: [], parentNode: null, rootNode: null,
        className: '', textContent: '', innerHTML: '', title: '',
        value: '', hidden: false, disabled: false, dataset: {}, attrs: {}, listeners: {},
        isConnected: true, offsetWidth: 288, offsetHeight: 300, type: '',
        style: {
            props: {} as Record<string, string>,
            setProperty(k: string, v: string) { this.props[k] = String(v); },
            removeProperty(k: string) { delete this.props[k]; },
            getPropertyValue(k: string) { return this.props[k] || ''; },
        },
    };
    const syncClasses = () => (node.className || '').split(/\s+/).filter(Boolean);
    node.classList = {
        add: (...cls: string[]) => { node.className = [...new Set([...syncClasses(), ...cls])].join(' '); },
        remove: (...cls: string[]) => { node.className = syncClasses().filter((c: string) => !cls.includes(c)).join(' '); },
        contains: (c: string) => syncClasses().includes(c),
        toggle: (c: string, force?: boolean) => {
            const has = syncClasses().includes(c);
            const next = force == null ? !has : force;
            if (next && !has) node.className += (node.className ? ' ' : '') + c;
            if (!next && has) node.className = syncClasses().filter((x: string) => x !== c).join(' ');
            return next;
        },
    };
    node.setAttribute = (k: string, v: any) => { node.attrs[k] = String(v); if (k === 'class') node.className = String(v); };
    node.getAttribute = (k: string) => (k in node.attrs ? node.attrs[k] : null);
    const attach = (n: any) => { if (n && typeof n === 'object' && typeof n.tagName === 'string') n.parentNode = node; };
    node.append = (...nodes: any[]) => { for (const n of nodes) if (n != null) { attach(n); node.children.push(n); } };
    node.appendChild = (n: any) => { node.append(n); return n; };
    node.prepend = (...nodes: any[]) => { for (const n of nodes.reverse()) if (n != null) { attach(n); node.children.unshift(n); } };
    node.replaceChildren = (...nodes: any[]) => { node.children = []; node.append(...nodes); };
    node.removeChild = (n: any) => {
        node.children = node.children.filter((c: any) => c !== n);
        if (n && typeof n === 'object') n.parentNode = null;
        return n;
    };
    node.remove = () => { node.parentNode?.removeChild?.(node); };
    node.contains = (other: any): boolean => {
        if (!other) return false;
        let cur = other;
        while (cur) { if (cur === node) return true; cur = cur.parentNode; }
        return false;
    };
    node.matches = (sel: string) => selectorList(sel).some((s) => matchesSingle(node, s));
    node.closest = (sel: string) => {
        let cur: any = node;
        while (cur) { if (cur.matches?.(sel)) return cur; cur = cur.parentNode; }
        return null;
    };
    node.querySelectorAll = (sel: string) => {
        const list = selectorList(sel);
        return walkNodes(node, (n) => typeof n.tagName === 'string' && list.some((s) => matchesSingle(n, s)));
    };
    node.querySelector = (sel: string) => node.querySelectorAll(sel)[0] || null;
    node.getBoundingClientRect = () => ({left: 100, top: 100, right: 200, bottom: 120, width: 100, height: 20});
    node.addEventListener = (type: string, fn: any) => { (node.listeners[type] ||= []).push(fn); };
    node.removeEventListener = (type: string, fn: any) => {
        node.listeners[type] = (node.listeners[type] || []).filter((f: any) => f !== fn);
    };
    node.dispatch = (type: string, patch: Record<string, any> = {}) => {
        for (const fn of [...(node.listeners[type] || [])]) {
            fn({target: node, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...patch});
        }
    };
    node.focus = () => {};
    node.select = () => {};
    return node;
}

function selectorList(sel: string): string[] {
    return String(sel || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function walkNodes(root: any, pred: (n: any) => boolean, out: any[] = []): any[] {
    for (const child of root?.children || []) {
        if (pred(child)) out.push(child);
        walkNodes(child, pred, out);
    }
    return out;
}

function withFakeDocument(fn: (env: {body: any; doc: any; win: any; storage: Map<string, string>; storageEvents: any[]}) => void): void {
    const g = globalThis as any;
    const prev = {
        document: g.document, window: g.window, localStorage: g.localStorage, HTMLElement: g.HTMLElement,
    };
    const body = fakeNode('body');
    const storage = new Map<string, string>();
    const storageEvents: any[] = [];
    const localStorage = {
        getItem: (k: string) => storage.has(k) ? storage.get(k)! : null,
        setItem: (k: string, v: string) => { storage.set(k, String(v)); },
        removeItem: (k: string) => { storage.delete(k); },
        clear: () => storage.clear(),
    };
    const doc = {
        createElement: (tag: string) => fakeNode(tag),
        createTextNode: (text: string) => ({textContent: String(text), nodeType: 3}),
        body, activeElement: body, documentElement: fakeNode('html'),
        querySelector: (sel: string) => body.querySelector(sel),
        querySelectorAll: (sel: string) => body.querySelectorAll(sel),
        getElementById: () => null,
        addEventListener() {}, removeEventListener() {},
    };
    const winListeners: Record<string, any[]> = {};
    const win = {
        innerWidth: 1024, innerHeight: 768, localStorage, document: doc,
        addEventListener(type: string, fn: any) { (winListeners[type] ||= []).push(fn); },
        removeEventListener(type: string, fn: any) {
            winListeners[type] = (winListeners[type] || []).filter((f) => f !== fn);
        },
        dispatch(type: string, patch: Record<string, any> = {}) {
            for (const fn of [...(winListeners[type] || [])]) fn({preventDefault() {}, ...patch});
        },
    };
    g.document = doc;
    g.window = win;
    g.localStorage = localStorage;
    g.HTMLElement = class FakeHTMLElement {};
    try { fn({body, doc, win, storage, storageEvents}); } finally {
        for (const [k, v] of Object.entries(prev)) {
            if (v === undefined) delete g[k]; else g[k] = v;
        }
    }
}

test('buildSessionTagBadges：inline 最多 2 个、below 最多 3 个 + +N、none 不产节点', () => {
    withFakeDocument(() => {
        assert.equal(buildSessionTagBadges('none', ['a'], {colorIndexOf: () => 0, clickable: true}), null);
        const inline: any = buildSessionTagBadges('inline', ['一', '二', '三'], {
            colorIndexOf: () => 2, clickable: true, selectedOf: (t) => t === '二',
        });
        const inlineBtns = inline.children.filter((c: any) => c.className.includes('ai-session-tag-badge'));
        assert.equal(inlineBtns.length, 2);
        assert.ok(inlineBtns[0].className.includes('ai-tag-c2'));
        assert.equal(inlineBtns[0].getAttribute('aria-pressed'), 'false');
        assert.equal(inlineBtns[1].getAttribute('aria-pressed'), 'true');
        assert.ok(inlineBtns[1].className.includes('is-filtered'));
        assert.match(inlineBtns[1].getAttribute('aria-label') || '', /点击筛选标签/);

        const below: any = buildSessionTagBadges('below', ['一', '二', '三', '四', '五'], {colorIndexOf: () => 5, clickable: false});
        const badges = below.children.filter((c: any) => c.className.includes('ai-session-tag-badge'));
        assert.equal(badges.length, 3);
        const more = below.children.find((c: any) => c.className.includes('ai-session-tag-more'));
        assert.ok(more);
        assert.equal(more.textContent, '+2');
        assert.match(more.title, /四、五/);
    });
});

test('标签分区视图：D2 空态整区不出现、折叠/搜索/分页/来源与 chips OR/AND 筛选', () => {
    withFakeDocument(() => {
        const sessions: any[] = [
            {id: 's1', title: '前端联调', tags: ['工作', '设计'], group: '', workspace: 'D:/a'},
            {id: 's2', title: '后端复盘', tags: ['工作'], group: '后端', workspace: 'D:/b'},
            {id: 's3', title: '已归档', tags: ['工作'], archivedAt: 123, workspace: 'D:/a'},
            {id: 's4', title: '聊天会话', tags: ['闲聊'], mode: 'chat'},
        ];
        let redraws = 0, searchText = '', folded = false;
        const headLog: string[] = [];
        let container: any;
        const query = {
            get folded() { return folded; },
            matchesSearch: (s: any) => !searchText || String(s.title).includes(searchText),
            activityOf: (s: any) => (s.id === 's1' ? 200 : 100),
            planTokenOf: () => 'tok',
        };
        const redraw = () => {
            redraws++;
            container = fakeNode('div');
            view.renderTagSection({
                container,
                openSection: () => {
                    headLog.push('open');
                    const head = fakeNode('div'), body = fakeNode('div');
                    body.hidden = !!query.folded;
                    container.append(head, body);
                    return {head, body};
                },
                renderRow: (host: any, s: any) => {
                    const row = fakeNode('div');
                    row.className = 'ai-session-item';
                    row.dataset.aiSessionId = s.id;
                    row.dataset.aiTagOrigin = view.originOf(s);
                    host.appendChild(row);
                },
                query,
            });
            return container;
        };
        const view = createSessionTagsView({
            sessions: () => sessions, current: () => sessions[0],
            wsPathOf: (s: any) => s.workspace || '', wsNameOf: (p: any) => String(p || '').split('/').pop() || '未关联',
            persistAll() {}, redrawList: redraw, flash() {}, listEl: () => null,
        });

        // 1. 无未归档带标签会话（含只有脏标签）：openSection 一次都不调（分区头也不出现）
        sessions.forEach((s: any) => { if (!s.archivedAt) s.tags = []; });
        const hiddenKey = view.structureSuffix(query);
        redraw();
        assert.equal(headLog.length, 0, '没有未归档带标签会话时不渲染分区头');
        assert.equal(container.children.length, 0);

        // 2. 只有归档会话带标签、或只有聊天会话带标签：仍不出现；搜索 / 筛选不引起显隐抖动
        sessions[2].tags = ['归档专属'];
        sessions[3].tags = ['闲聊'];
        searchText = '前端联调';
        redraw();
        assert.equal(headLog.length, 0, '只有归档与聊天会话带标签时标签区不出现');
        assert.equal(view.structureSuffix(query), hiddenKey, '搜索词不改变分区显隐骨架');
        searchText = '';

        // 3. 恢复工作区标签：出现分区，chips 只统计未归档非聊天会话（此刻只有「工作」）
        sessions[0].tags = ['工作'];
        sessions[1].tags = ['工作'];
        redraw();
        assert.equal(headLog.length, 1, '出现带标签会话时分区出现');
        let chips = walkNodes(container, (n) => n.className?.includes('ai-tag-chip-btn'));
        assert.equal(chips.length, 1, '只有「工作」一个 chip（归档专属与闲聊不计入）');
        assert.ok(walkNodes(container, (n) => n.dataset.aiListFocus === 'tags:add').length === 1);
        assert.ok(walkNodes(container, (n) => n.dataset.aiListFocus === 'tags:manage').length === 1);
        const rowsWithOrigin = walkNodes(container, (n) => n.className === 'ai-session-item');
        assert.equal(rowsWithOrigin.find((n) => n.dataset.aiSessionId === 's2')?.dataset.aiTagOrigin, 'b · 后端', '来源小字带子分组');

        // 给 s1 加「设计」标签使两个 chip 出现，测 OR → AND → 清除
        sessions[0].tags = ['工作', '设计'];
        sessions[2].tags = [];
        sessions[3].tags = [];
        redraw();
        chips = walkNodes(container, (n) => n.className?.includes('ai-tag-chip-btn'));
        assert.equal(chips.length, 2, '有 2 个使用中的标签时渲染 2 个 chip');

        const designChip = chips.find((c) => String(c.dataset.aiTagChip) === '设计')!;
        const beforeChipClick = redraws;
        designChip.dispatch('click', {stopPropagation() {}});
        assert.equal(redraws, beforeChipClick + 1, '点 chip 恰好触发一次重绘');
        let rows = walkNodes(container, (n) => n.className === 'ai-session-item').map((n) => n.dataset.aiSessionId);
        assert.deepEqual(rows, ['s1'], '选中「设计」后只剩 s1（s2 无设计标签）');

        // 再选「工作」：OR 模式命中 s1 + s2；切到 AND 后只命中 s1
        const workChip = walkNodes(container, (n) => n.className?.includes('ai-tag-chip-btn'))
            .find((c) => String(c.dataset.aiTagChip) === '工作')!;
        workChip.dispatch('click', {stopPropagation() {}});
        rows = walkNodes(container, (n) => n.className === 'ai-session-item').map((n) => n.dataset.aiSessionId);
        assert.deepEqual(rows.sort(), ['s1', 's2'], 'OR 任一命中');

        const modeBtn = walkNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '任一命中')[0];
        assert.ok(modeBtn, '选中 ≥2 个标签时出现 OR/AND 切换按钮');
        modeBtn.dispatch('click', {stopPropagation() {}});
        rows = walkNodes(container, (n) => n.className === 'ai-session-item').map((n) => n.dataset.aiSessionId);
        assert.deepEqual(rows, ['s1'], 'AND 全部包含');

        // 搜索叠加：AND 条件不变但搜索词只命中 s2 时显示「没有符合当前标签筛选的会话」
        searchText = '后端复盘';
        redraw();
        assert.equal(walkNodes(container, (n) => n.className === 'ai-session-item').length, 0);
        assert.equal(walkNodes(container, (n) => n.textContent === '没有符合当前标签筛选的会话').length, 1);
        searchText = '';

        // 清除筛选恢复全部带标签会话；结构键在 chip 变化时确实变化
        const clearBtn = walkNodes(container, (n) => n.tagName === 'BUTTON' && n.textContent === '清除')[0];
        assert.ok(clearBtn);
        const keyBeforeClear = view.structureSuffix(query);
        clearBtn.dispatch('click', {stopPropagation() {}});
        assert.notEqual(view.structureSuffix(query), keyBeforeClear);
        rows = walkNodes(container, (n) => n.className === 'ai-session-item').map((n) => n.dataset.aiSessionId);
        assert.deepEqual(rows.sort(), ['s1', 's2'], '清除后恢复全部未归档带标签会话');
        assert.ok(!rows.includes('s3'), '归档会话不进标签区');

        // 折叠时只出分区头，不渲染 chips 与条目
        folded = true;
        redraw();
        assert.equal(walkNodes(container, (n) => n.className?.includes('ai-tag-chip-btn')).length, 0);
        assert.equal(walkNodes(container, (n) => n.className === 'ai-session-item').length, 0);
        folded = false;

        // 删光最后一个标签：分区头消失，结构键回到隐藏态，残留筛选选中集被清空
        sessions.forEach((s: any) => { s.tags = []; });
        const headsBefore = headLog.length;
        redraw();
        assert.equal(headLog.length, headsBefore, '最后一个标签删光后连分区头都不再出现');
        assert.equal(view.structureSuffix(query), hiddenKey, '结构键回到无标签分区状态');
        view.dispose();
    });
});

test('D2 挂载顺序：标签区位于工作区分组之下、最近之上（静态顺序守卫）', () => {
    const src = readFileSync(new URL('../../../src/ai/session/ai-session-list.ts', import.meta.url), 'utf8');
    const ws = src.indexOf('renderWorkspaceGroups(restActive');
    const tag = src.indexOf('tagsView.renderTagSection({');
    const recent = src.indexOf("renderSection(sessionListEl, 'recent', '最近')");
    assert.ok(ws > 0 && tag > ws && recent > tag, '侧栏分区顺序必须为 工作区 → 标签 → 最近');
});

test('标签区分页：默认 10 条 + 显示更多逐步展开', () => {
    withFakeDocument(() => {
        const sessions = Array.from({length: 23}, (_, i) => ({
            id: 'p' + i, title: '会话' + i, tags: ['工作'], updatedAt: 100 + i,
        }));
        let container: any;
        const query = {folded: false, matchesSearch: () => true, activityOf: (s: any) => s.updatedAt, planTokenOf: () => 'tok'};
        const redraw = () => {
            container = fakeNode('div');
            view.renderTagSection({
                container,
                openSection: () => {
                    const head = fakeNode('div'), body = fakeNode('div');
                    body.hidden = !!query.folded;
                    container.append(head, body);
                    return {head, body};
                },
                renderRow: (host: any, s: any) => {
                    const row = fakeNode('div');
                    row.className = 'ai-session-item';
                    row.dataset.aiSessionId = s.id;
                    host.appendChild(row);
                },
                query,
            });
        };
        const view = createSessionTagsView({
            sessions: () => sessions, current: () => sessions[0],
            wsPathOf: () => '', wsNameOf: () => '未关联',
            persistAll() {}, redrawList: redraw, flash() {}, listEl: () => null,
        });
        redraw();
        assert.equal(walkNodes(container, (n) => n.className === 'ai-session-item').length, 10);
        const more = walkNodes(container, (n) => n.dataset.aiListFocus === 'page:section:tags')[0];
        assert.ok(more, '还有 13 条时出现显示更多');
        more.dispatch('click');
        assert.equal(walkNodes(container, (n) => n.className === 'ai-session-item').length, 20);
        walkNodes(container, (n) => n.dataset.aiListFocus === 'page:section:tags')[0].dispatch('click');
        assert.equal(walkNodes(container, (n) => n.className === 'ai-session-item').length, 23);
        assert.equal(walkNodes(container, (n) => n.dataset.aiListFocus === 'page:section:tags').length, 0);
        // chips 名录/计数进结构键：分页外的会话标签变化也能触发骨架重建
        const suffixAll = view.structureSuffix(query);
        sessions[22].tags = ['另一个'];
        assert.notEqual(view.structureSuffix(query), suffixAll, '分页外标签删改改变结构键');
        view.dispose();
    });
});

test('编辑浮层：聊天行/菜单锚点不秒关、联想键盘、已有标签复用原色、两段 Esc 与 liveSession', () => {
    withFakeDocument(({body, storage}) => {
        storage.set(SESSION_TAG_COLORS_KEY, JSON.stringify({前端: 2, 工作: 3}));
        const mainList = fakeNode('div'), chatHost = fakeNode('div');
        body.append(mainList, chatHost);
        const mkRow = (host: any, s: any) => {
            const row = fakeNode('div');
            row.className = 'ai-session-item';
            row.dataset.aiSessionId = s.id;
            const title = fakeNode('span');
            title.className = 'ai-session-title';
            row.append(title);
            host.appendChild(row);
            return row;
        };
        const sessions: any[] = [
            {id: 'c1', title: '聊天', tags: ['工作'], mode: 'chat'},
            {id: 's1', title: '主会话', tags: ['前端', '前台', '前置']},
        ];
        mkRow(mainList, sessions[1]);
        mkRow(chatHost, sessions[0]); // 聊天行在独立容器，不在 deps.listEl() 里（P0 场景）
        let persists = 0, redraws = 0;
        const view = createSessionTagsView({
            sessions: () => sessions, current: () => sessions[0],
            wsPathOf: () => '', wsNameOf: () => '未关联',
            persistAll() { persists++; }, redrawList() { redraws++; },
            flash() {}, listEl: () => mainList,
        });

        view.openEditor(sessions[0], null);
        let pop = body.querySelector('.ai-tag-pop');
        assert.ok(pop, '聊天会话浮层不会因主列表找不到锚点而秒关');
        assert.equal(pop.querySelector('.ai-tag-pop-sub').textContent, '聊天');
        let input = pop.querySelector('.ai-tag-input');
        const suggest = pop.querySelector('.ai-tag-suggest');

        // 联想 ↑ 高亮最后一项（3 个候选时 index 应为 2 而非 1）
        input.value = '前';
        input.dispatch('input');
        assert.equal(suggest.hidden, false, '输入时弹出联想');
        assert.equal(pop.querySelectorAll('.ai-tag-suggest-item').length, 3);
        input.dispatch('keydown', {key: 'ArrowUp'});
        assert.equal(pop.querySelectorAll('.ai-tag-suggest-item')[2].getAttribute('aria-selected'), 'true');
        input.dispatch('keydown', {key: 'Enter'});
        assert.deepEqual(sessions[0].tags, ['工作', '前置'], '回车提交联想高亮项');
        assert.equal(persists, 1);
        assert.equal(redraws, 1);

        // 已有标签复用原色：手选色块 5 后提交别处已有但本会话未用的「前端」，仍保持色 2
        assert.equal(pop.querySelectorAll('.ai-tag-swatch').length, 8, '浮层渲染 8 个色块');
        pop.querySelectorAll('.ai-tag-swatch')[5].dispatch('click');
        input.value = '前端';
        input.dispatch('input');
        input.dispatch('keydown', {key: 'Enter'});
        assert.deepEqual(sessions[0].tags, ['工作', '前置', '前端']);
        assert.equal(JSON.parse(storage.get(SESSION_TAG_COLORS_KEY)!).前端, 2, '已有标签不因新标签色被覆盖');
        assert.equal(JSON.parse(storage.get(SESSION_TAG_COLORS_KEY)!).前置 >= 0, true, '新标签落颜色偏好');

        // 两段 Esc：第一次收联想下拉（焦点不在输入框时同样生效），第二次关浮层
        input.value = '前';
        input.dispatch('input');
        assert.equal(suggest.hidden, false);
        pop.dispatch('keydown', {key: 'Escape', target: fakeNode('button')});
        assert.equal(suggest.hidden, true, '焦点不在输入框时第一个 Esc 先收下拉');
        assert.ok(body.querySelector('.ai-tag-pop'), '下拉收起后浮层仍打开');
        input.dispatch('keydown', {key: 'Escape'});
        assert.equal(body.querySelector('.ai-tag-pop'), null, '第二个 Esc 关闭浮层');

        // liveSession：读盘替换占位对象后，浮层写入新对象而非旧闭包引用
        const oldRef = sessions[0];
        sessions[0] = {id: 'c1', title: '聊天(重读)', tags: ['工作'], mode: 'chat'};
        mkRow(chatHost, sessions[0]);
        view.openEditor(sessions[0], null);
        pop = body.querySelector('.ai-tag-pop');
        input = pop.querySelector('.ai-tag-input');
        input.value = '重读新标签';
        input.dispatch('keydown', {key: 'Enter'});
        assert.deepEqual(sessions[0].tags, ['工作', '重读新标签']);
        assert.deepEqual(oldRef.tags, ['工作', '前置', '前端'], '旧对象不再被写入');
        view.dispose();
    });
});

test('管理弹窗：改色同步 chips/徽章、重命名校验提示与合并、确认后删除', () => {
    withFakeDocument(({body, storage}) => {
        storage.set(SESSION_TAG_COLORS_KEY, JSON.stringify({工作: 3}));
        const sessions: any[] = [
            {id: 'a', tags: ['工作', '设计']},
            {id: 'b', tags: ['工作']},
            {id: 'arch', tags: ['设计'], archivedAt: 1},
        ];
        const list = fakeNode('div');
        body.append(list);
        let persists = 0;
        const view = createSessionTagsView({
            sessions: () => sessions, current: () => sessions[0],
            wsPathOf: () => '', wsNameOf: () => '未关联',
            persistAll() { persists++; }, redrawList() { view.syncBadgeColors(list); },
            flash() {}, listEl: () => list,
        });
        const chip = fakeNode('button');
        chip.className = 'ai-tag-chip-btn ai-tag-c3';
        chip.dataset.aiTagChip = '工作';
        const badges: any = view.buildItemBadges('inline', ['工作'], true);
        const row = fakeNode('div');
        row.className = 'ai-session-item';
        row.append(badges.children[0]);
        list.append(chip, row);
        view.attachHost({confirm: (_msg: string, onOk: () => void) => onOk()});

        view.openManager();
        const mgr = body.querySelector('.ai-tag-mgr');
        assert.ok(mgr, '管理弹窗打开');
        const rowsOf = (name: string) => mgr.querySelectorAll('.ai-tag-mgr-row')
            .find((r: any) => r.querySelector('.ai-tag-mgr-preview-text')?.textContent === name);
        const workRow = rowsOf('工作');
        assert.equal(workRow.querySelector('.ai-tag-mgr-count').textContent, '2 个会话');

        // 改色实时同步 chips 与徽章（快路径不重建 DOM）
        workRow.querySelectorAll('.ai-tag-swatch')[6].dispatch('click');
        assert.equal(JSON.parse(storage.get(SESSION_TAG_COLORS_KEY)!).工作, 6);
        assert.ok(chip.className.includes('ai-tag-c6'), 'chips 同步改色');
        assert.ok(badges.children[0].className.includes('ai-tag-c6'), '徽章同步改色');

        // 重命名校验：空名可见错误提示
        workRow.querySelectorAll('.ai-tag-mgr-btn')[0].dispatch('click');
        const rename = workRow.querySelector('.ai-tag-mgr-rename');
        const input = rename.querySelector('.ai-tag-rename-input');
        input.value = '   ';
        rename.querySelectorAll('button').find((b: any) => b.textContent === '确定').dispatch('click');
        const err = rename.querySelector('.ai-tag-hint.error');
        assert.equal(err.hidden, false, '非法重命名错误提示可见');

        // 重名合并：把「工作」改为「设计」→ 所有会话合并去重
        input.value = '设计';
        rename.querySelectorAll('button').find((b: any) => b.textContent === '确定').dispatch('click');
        assert.deepEqual(sessions[0].tags, ['设计']);
        assert.deepEqual(sessions[1].tags, ['设计']);
        assert.equal(persists, 1, '批量重命名只触发一次全量写盘');
        assert.equal('工作' in JSON.parse(storage.get(SESSION_TAG_COLORS_KEY)!), false, '旧颜色键清理');

        // 确认删除：只摘标签不删会话，归档会话一并清理
        const targetRow = body.querySelector('.ai-tag-mgr').querySelectorAll('.ai-tag-mgr-row')
            .find((r: any) => r.querySelector('.ai-tag-mgr-preview-text')?.textContent === '设计');
        targetRow.querySelectorAll('.ai-tag-mgr-btn')[1].dispatch('click');
        assert.deepEqual(sessions.map((s) => s.tags), [[], [], []], '所有会话（含归档）摘除标签');
        assert.equal(sessions.length, 3, '会话本身不被删除');
        view.dispose();
    });
});

test('跨窗口颜色同步：storage 事件刷新内存字典并触发重绘', () => {
    withFakeDocument(({win, storage, body}) => {
        storage.set(SESSION_TAG_COLORS_KEY, JSON.stringify({工作: 1}));
        let redraws = 0;
        const view = createSessionTagsView({
            sessions: () => [{id: 'a', tags: ['工作']}], current: () => null,
            wsPathOf: () => '', wsNameOf: () => '未关联',
            persistAll() {}, redrawList() { redraws++; }, flash() {}, listEl: () => body,
        });
        assert.equal(view.colorIndexOf('工作'), 1);
        storage.set(SESSION_TAG_COLORS_KEY, JSON.stringify({工作: 7}));
        win.dispatch('storage', {key: SESSION_TAG_COLORS_KEY});
        assert.equal(view.colorIndexOf('工作'), 7, '内存颜色字典已更新');
        assert.equal(redraws, 1);
        win.dispatch('storage', {key: 'other.key'});
        assert.equal(redraws, 1, '无关键不触发重绘');
        view.dispose();
        const listenersBefore = (win as any).dispatch;
        assert.ok(listenersBefore, 'dispose 后桩环境仍可用');
    });
});

test('分支继承与重读差异：forkSettings 归一 tags、metasDiffer / overlayHydrated 同步空 tags', () => {
    const forked = forkSettings({tags: [' #前端 ', '前端', 123, 'x'.repeat(30)]});
    assert.deepEqual(forked.tags, ['前端', 'x'.repeat(20)], '支线继承走 D3 归一，不夹带脏值');
    const meta = buildSessionMeta({id: 's', tags: ['A']});
    assert.equal(metasDiffer([meta], [{id: 's', tags: ['A']}]), false);
    assert.equal(metasDiffer([meta], [{id: 's', tags: []}]), true, 'tags 清空触发 meta 差异');

    // keepMemoryMeta=true（本轮刚写磁盘）时，旧磁盘 tags 不回盖刚清空的内存
    const memory = [{id: 's', tags: [], _metaWrittenAt: 2000}];
    const stubs = [{id: 's', tags: ['旧'], _metaWrittenAt: 1000}];
    overlayHydrated(memory, stubs, {readStartedAt: 1500});
    assert.deepEqual(memory[0].tags, [], '本轮写过的元信息优先于旧磁盘快照');
});
