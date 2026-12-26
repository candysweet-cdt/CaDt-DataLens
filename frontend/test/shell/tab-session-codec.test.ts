// tab-session-codec 纯函数护栏：虚拟标签按 TAB_KINDS 编码为最小重建参数、未知类型返回 null、
// dock 终端排除、文本型截断、快照校验/归一化/字节估算、向前兼容（注册表删类型跳过）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
    NAMED_SESSION_VERSION,
    VIRTUAL_TEXT_MAX,
    estimateBytes,
    isVirtualRestorable,
    normalizeSnapshots,
    serializeTextVirtual,
    serializeVirtual,
    sessionPathKey,
    validateSnapshot,
} from '../../src/shell/sessions/tab-session-codec.ts';
import {TAB_KINDS} from '../../src/core/tab-kinds.ts';

function baseVirtualDoc(kind, marker, extra = {}) {
    return {id: 'x-' + kind, path: null, name: kind, [marker]: 'key-' + kind, ...(extra || {})};
}

test('serializeVirtual：覆盖 TAB_KINDS 每一项，未知类型返回 null 且记 warn', () => {
    const warns = [];
    const warn = (m) => warns.push(m);
    // 每类给一个能走通的最小 doc
    const docs = {
        browser: baseVirtualDoc('browser', 'browser', {browserUrl: 'https://x', browserProfile: 'p', browserPersist: true}),
        memo: baseVirtualDoc('memo', 'memo'),
        terminal: baseVirtualDoc('terminal', 'bgTerm', {bgTermCommand: 'git status'}),
        agent: baseVirtualDoc('agent', 'agentView', {agentViewSpec: {subId: 'sub-1', toolCallId: 'tc-1', sessionId: 's-1', name: '代理', parentSessionId: 'ps-1', agentArtifactDir: 'D:/x/.cadt/artifacts', parentLabel: '父', depth: 2, task: '做点事'}}),
        team: baseVirtualDoc('team', 'agentTeam', {agentTeamSpec: {sessionId: 's-2', title: '团队'}}),
        sidechat: baseVirtualDoc('sidechat', 'sideChat', {sideChatMeta: {ownerTitle: '主对话', snapAt: 12345}, sideChat: 's-3'}),
        // 真实形状：doc.composerExpand 就是 sessionId（去重键即身份），正文不进快照（草稿层自带文本兜底）
        composerExpand: baseVirtualDoc('composerExpand', 'composerExpand', {composerExpand: 's-4'}),
        // 真实形状：doc.groupMember 是复合键，agentId 在 groupMemberSpec 里
        groupmember: baseVirtualDoc('groupmember', 'groupMember', {groupMemberSpec: {groupId: 'g-1', agentId: 'a-1', name: '小明', groupTitle: '讨论组'}, groupMember: 'g-1:a-1'}),
        orchestration: baseVirtualDoc('orchestration', 'orchestration', {orchestrationSpec: {id: 'b-1', title: '编排', workspace: 'D:/x'}}),
        apppage: baseVirtualDoc('apppage', 'appPage', {appPage: 'usage', appPageWorkspace: 'D:/x'}),
        dbTable: baseVirtualDoc('dbTable', 'dbTable', {dbTableSpec: {entryId: 'e-1', db: 'main', table: 'users'}}),
        dbConsole: baseVirtualDoc('dbConsole', 'dbConsole', {dbConsoleSpec: {entryId: 'e-2'}}),
        dbRedisKey: baseVirtualDoc('dbRedisKey', 'dbRedisKey', {dbRedisKeySpec: {entryId: 'e-3', db: '0', key: 'k'}}),
        // 真实形状：围栏文本本身就是待渲染数据（≤200 KB 纯值），随快照保存
        modelPreview: baseVirtualDoc('modelPreview', 'modelPreview', {modelText: 'solid s\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid s'}),
        // 真实形状：doc.desktopOps 就是 sessionId（流水由会话消息派生，不存快照）
        desktopOps: baseVirtualDoc('desktopOps', 'desktopOps', {desktopOpsSpec: {sessionId: 's-9', title: '桌面控制'}}),
        // 截图标签：图只在内存仓里，重启后恢复不出来——刻意不进快照（见下方 excluded）
        captureImage: baseVirtualDoc('captureImage', 'captureImage', {captureImageSpec: {token: 'imgabc', name: '截图.png', url: '/__capture/imgabc.png', width: 10, height: 10}}),
    };
    // 刻意不进命名快照的类型：恢复不出来，存了只会多一个空标签页。
    const excluded = new Set(['captureImage']);
    for (const spec of TAB_KINDS) {
        const doc = docs[spec.kind];
        assert.ok(doc, '测试缺 ' + spec.kind + ' 的样例 doc');
        const out = serializeVirtual(doc, warn);
        if (excluded.has(spec.kind)) {
            assert.equal(out, null, spec.kind + ' 刻意不进快照，应返回 null');
            continue;
        }
        assert.ok(out, spec.kind + ' 应能编码');
        assert.equal(out.kind, spec.kind);
        assert.equal(out.marker, spec.marker);
        assert.equal(out.id, doc.id);
        // 不写运行时对象
        for (const banned of ['pane', 'editor', 'tabUnmount', 'onChange', 'mounted']) {
            assert.ok(!(banned in out), spec.kind + ' 不应含 ' + banned);
        }
    }
    assert.equal(serializeVirtual({id: 'z', name: '未知', weird: true}, warn), null);
    assert.equal(serializeVirtual({id: 'old', steward: true}, warn), null, '退役虚拟标签不能再创建可恢复的入口');
    assert.ok(warns.length >= 1, '未知类型应记 warn');
});

test('serializeVirtual：dock 只读终端标签被排除；browser 个人登录降级为普通实例', () => {
    const dock = baseVirtualDoc('terminal', 'bgTerm', {bgTermSource: 'dock', bgTermCommand: 'x'});
    assert.equal(serializeVirtual(dock, () => {}), null, 'dock 终端不进快照');
    // 截图标签：图只在内存仓里（不落盘），不进快照，并说明缘由。
    const warns = [];
    const shot = serializeVirtual(baseVirtualDoc('captureImage', 'captureImage', {captureImageSpec: {token: 'imgabc'}}), (m) => warns.push(m));
    assert.equal(shot, null, '截图标签不进快照');
    assert.equal(warns.length, 1, '跳过时记一条 warn');
    const browser = baseVirtualDoc('browser', 'browser', {browserUrl: 'https://x', browserPersist: true});
    const out = serializeVirtual(browser, () => {});
    assert.equal(out.personal, false, '个人浏览器降级为未登录新实例，不污染自动槽');
});

test('serializeTextVirtual：文本型虚拟标签编码，超限内容只存名字', () => {
    assert.equal(serializeTextVirtual({path: 'a.txt', viewKind: 'document'}), null, '文件标签不是文本型虚拟');
    const doc = {path: null, name: '计划', content: 'hello', viewKind: 'plan', readOnlyFixed: true};
    const out = serializeTextVirtual(doc);
    assert.equal(out.kind, 'text');
    assert.equal(out.content, 'hello');
    assert.equal(out.readOnlyFixed, true);
    const huge = serializeTextVirtual({path: null, name: '大文档', content: 'x'.repeat(VIRTUAL_TEXT_MAX + 1), viewKind: 'document'});
    assert.equal(huge.truncated, true);
    assert.equal(huge.content, '');
    assert.equal(huge.name, '大文档');
});

test('validateSnapshot / normalizeSnapshots：结构校验与坏数据兜底', () => {
    const good = {
        version: NAMED_SESSION_VERSION, id: 's-1', name: '上午', createdAt: 1, updatedAt: 2,
        workspace: 'D:/x', groups: [{paths: ['a.txt'], virtuals: [], active: 'a.txt'}],
        split: null, modes: {}, views: {}, virtuals: [{kind: 'memo', marker: 'memo', id: 'm', name: '便签'}],
    };
    assert.equal(validateSnapshot(good), true);
    assert.equal(validateSnapshot({...good, version: 99}), false);
    assert.equal(validateSnapshot({...good, groups: 'bad'}), false);
    assert.equal(validateSnapshot(null), false);
    const normalized = normalizeSnapshots([good, {bad: true}]);
    assert.equal(normalized.length, 1, '坏条目丢弃');
    assert.deepEqual(normalized[0].groups[0].paths, ['a.txt']);
    assert.deepEqual(normalizeSnapshots('not-array'), []);
});

test('isVirtualRestorable：注册表里删掉的类型跳过（向前兼容）', () => {
    assert.equal(isVirtualRestorable({kind: 'text'}), true);
    assert.equal(isVirtualRestorable({kind: 'memo'}), true);
    assert.equal(isVirtualRestorable({kind: 'no-such-kind'}), false);
    assert.equal(isVirtualRestorable(null), false);
});

test('sessionPathKey / estimateBytes：口径与自动恢复一致，字节估算不抛', () => {
    assert.equal(sessionPathKey('D:\\Proj\\A\\'), 'd:/proj/a');
    assert.equal(sessionPathKey('d:/proj/a'), 'd:/proj/a');
    assert.ok(estimateBytes([{a: 'x'}]) > 0);
    assert.ok(Number.isFinite(estimateBytes([])));
});

test('codec 覆盖守卫：serializeVirtual 的 switch 列出 TAB_KINDS 全部 kind', () => {
    const src = readFileSync(new URL('../../src/shell/sessions/tab-session-codec.ts', import.meta.url), 'utf8');
    for (const spec of TAB_KINDS) {
        assert.ok(src.includes("case '" + spec.kind + "':"), 'codec switch 缺 ' + spec.kind);
    }
});

test('serializeVirtual 字段形状对账：用真实创建点形状逐字段断言（防存错字段）', () => {
    // groupmember：agentId 必须来自 groupMemberSpec，不是 doc.groupMember 复合键
    const gm = serializeVirtual(baseVirtualDoc('groupmember', 'groupMember', {
        groupMemberSpec: {groupId: 'g-1', agentId: 'a-1', name: '小明', groupTitle: '讨论组'},
        groupMember: 'g-1:a-1',
    }));
    assert.equal(gm.agentId, 'a-1', 'agentId 必须是纯成员 id，不是复合键 g-1:a-1');
    assert.equal(gm.groupId, 'g-1');
    assert.equal(gm.name, '小明');
    assert.equal(gm.groupTitle, '讨论组');

    // agent：磁盘转录补读所需的父级 id 必须带上
    const ag = serializeVirtual(baseVirtualDoc('agent', 'agentView', {agentViewSpec: {
        subId: 'sub-1', sessionId: 's-1', parentSessionId: 'ps-1', agentArtifactDir: 'D:/a', depth: 3, task: '写码', parentLabel: '父',
    }}));
    assert.equal(ag.parentSessionId, 'ps-1');
    assert.equal(ag.agentArtifactDir, 'D:/a');
    assert.equal(ag.depth, 3);
    assert.equal(ag.task, '写码');

    // sidechat：真实字段是 sideChatMeta + doc.sideChat
    const sc = serializeVirtual(baseVirtualDoc('sidechat', 'sideChat', {
        sideChatMeta: {ownerTitle: '主对话', snapAt: 999}, sideChat: 'sid-1',
    }));
    assert.equal(sc.sessionId, 'sid-1');
    assert.equal(sc.ownerTitle, '主对话');
    assert.equal(sc.snapAt, 999);

    // dbTable：table/view 存进独立字段 tableKind，不覆盖虚拟类型 kind
    const db = serializeVirtual(baseVirtualDoc('dbTable', 'dbTable', {
        dbTableSpec: {entryId: 'e-1', db: 'main', table: 'v_users', kind: 'view'},
    }));
    assert.equal(db.kind, 'dbTable', 'kind 必须保持虚拟类型');
    assert.equal(db.tableKind, 'view');
    assert.equal(db.table, 'v_users');

    // desktopOps：流水是会话消息的派生视图，只存会话 id（marker 值即身份）
    const ops = serializeVirtual(baseVirtualDoc('desktopOps', 'desktopOps', {desktopOps: 's-9'}));
    assert.equal(ops.sessionId, 's-9');
});

test('normalizeSnapshots 往返：重建后的快照仍通过 validateSnapshot（二次读取不失效）', () => {
    const good = {
        version: 1, id: 's-1', name: '上午', createdAt: 1, updatedAt: 2, workspace: 'D:/x',
        groups: [{paths: ['a.txt'], virtuals: [], active: 'a.txt'}], split: null, modes: {}, views: {},
        virtuals: [{kind: 'memo', marker: 'memo', id: 'm', name: '便签'}],
    };
    const normalized = normalizeSnapshots([good]);
    assert.equal(normalized.length, 1);
    assert.equal(validateSnapshot(normalized[0]), true, '归一化后必须仍是合法快照，否则第二次读取就被丢弃');
    assert.equal(normalizeSnapshots(normalized)[0].id, 's-1', '连续两次归一化仍保留');
});

test('serializeVirtual 输出可 JSON 化且不含运行时对象（喂含 pane/函数的真实形状 doc）', () => {
    const doc = baseVirtualDoc('browser', 'browser', {
        browserUrl: 'https://x', pane: {remove() {}}, editor: {}, tabUnmount() {}, onChange: () => {},
    });
    const out = serializeVirtual(doc);
    assert.doesNotThrow(() => JSON.stringify(out), '快照必须可 JSON 化');
    const text = JSON.stringify(out);
    for (const banned of ['pane', 'editor', 'tabUnmount', 'onChange']) {
        assert.ok(!text.includes('"' + banned + '"'), '快照不应含运行时字段 ' + banned);
    }
});
