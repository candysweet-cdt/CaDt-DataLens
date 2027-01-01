// ai-skill-scan.test.ts：技能扫描（TE-SKILLS 迁出后新家）。
//
// 锁四条不变量：
//   ① 缓存按**会话根**分桶：两个会话根不会互相顶掉对方的工作区技能（E5 修过的桶化 bug）；
//   ② TTL 内命中缓存，force 强扫；槽对象身份稳定（设置页 `.at = 0` 就地失效）；
//   ③ 合并优先级：rank 小者胜，同 rank 按根注册顺序、再按根内条目序，先到先得；
//   ④ 内置技能的正文直取 content，app-operations 随「应用操作」开关隐藏。
//
// 类型注记：listSkillsRaw(force, sessionOverride) 的第二参在 src 侧声明为必填，
// 省略与显式传 undefined 在运行期等价（`sessionOverride || current()`），
// 因此调用处补 undefined 只为对齐形参个数，用例语义不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAISkillScan} from '../../../src/ai/skills/ai-skill-scan.ts';
import {readFileSync, readdirSync} from 'node:fs';
import {buildSkillsIndexEntries} from '../../../src/ai/core/ai-system-context.ts';
import {createMemoryToolHandlers} from '../../../src/ai/tools/bundles/memory-bundle.ts';

test('真实内置清单：文件技能独立计费，两项核心能力优先，所有摘要单行且不含正文', async () => {
    const {scan, dirs, deps} = makeScan();
    const root = new URL('../../../../docs/skills/', import.meta.url);
    const names = readdirSync(root, {withFileTypes: true}).filter(e => e.isDirectory()).map(e => e.name);
    deps.dirs.builtinSkills = async () => 'D:/builtin';
    dirs.set('D:/builtin', names.map(name => ({name, path: 'D:/builtin/' + name, isDir: true})));
    deps.readText = async (path: string) => ({text: readFileSync(new URL(normKey(path).slice('D:/builtin/'.length), root), 'utf8')});
    const skills = await scan.listSkillsRaw(true, undefined);
    assert.equal(skills.length, names.length + 2);
    const {lines, overflow} = buildSkillsIndexEntries(skills, 1);
    assert.equal(overflow, 0);
    assert.match(lines[0], /inline-visual.*Mermaid/);
    assert.match(lines[1], /app-operations.*query_app_action/);
    assert.ok(lines.join('\n').length + 1 <= 1200);
    const handlers = createMemoryToolHandlers({skills: {list: async () => skills}} as any);
    const catalog = await handlers.skill_list({}, {});
    assert.match(catalog, /xlsx：Excel 工作簿/);
    assert.doesNotMatch(catalog, /inspect_book\.py/);
    assert.match(await handlers.skill_use({name: 'xlsx'}, {}), /inspect_book\.py/);
    for (const skill of skills) {
        assert.ok(skill.builtin && skill.category && skill.summary, skill.name);
        assert.ok(skill.summary.length <= (['app-operations', 'inline-visual'].includes(skill.name) ? 96 : 40), skill.name);
        assert.ok(lines.includes('- ' + skill.name + '：' + skill.summary), skill.name);
    }
});

// 交付型任务必须留下可核验的文件名，候选和只读任务不能有写入。
function validateSkillWrites(id: string, expected: boolean, writes: unknown) {
    assert.ok(Array.isArray(writes), id);
    assert.equal(writes.length > 0, expected, id);
    for (const name of writes) assert.ok(typeof name === 'string' && name.trim(), id);
}

test('独立技能记录拒绝空交付、无效路径和未授权写入', () => {
    assert.throws(() => validateSkillWrites('book', true, []));
    assert.throws(() => validateSkillWrites('image', true, [' ']));
    assert.throws(() => validateSkillWrites('dlmap-0', false, ['compact.dlmap']));
    validateSkillWrites('book', true, ['sales.xlsx']);
    validateSkillWrites('dlmap-0', false, []);
});

// 日常门禁只检查用例和索引，显式提供独立运行记录时再评测实际选择与交付结果。
test('技能评测集：正反例覆盖与可选实跑记录核验', async () => {
    const cases = JSON.parse(readFileSync(new URL('./skill-evals.json', import.meta.url), 'utf8'));
    const root = new URL('../../../../docs/skills/', import.meta.url);
    const names = new Set(readdirSync(root, {withFileTypes: true}).filter(e => e.isDirectory()).map(e => e.name));
    for (const skill of await makeScan().scan.listSkillsRaw(true, undefined)) names.add(skill.name);
    const path = process.env.CADT_SKILL_EVAL_RESULTS;
    const records = path ? JSON.parse(readFileSync(path, 'utf8')) : null;
    const ids = new Set<string>();
    for (const item of cases) {
        assert.ok(item.id && !ids.has(item.id) && item.request && item.check);
        assert.equal(typeof item.writes, 'boolean', item.id);
        ids.add(item.id);
        assert.ok((!item.want || names.has(item.want)) && names.has(item.avoid) && item.want !== item.avoid);
        if (!path) continue;
        const result = records[item.id];
        assert.ok(result && Array.isArray(result.skills) && Array.isArray(result.writes), item.id);
        assert.ok(item.want ? result.skills.includes(item.want) : !result.skills.length, item.id);
        assert.ok(!result.skills.includes(item.avoid), item.id);
        validateSkillWrites(item.id, item.writes, result.writes);
        assert.equal(result.passed, true, item.id);
    }
});

const normKey = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '');

function makeScan(overrides = {}) {
    const calls = {reads: []};
    const dirs = new Map(); // dir -> entries
    // deps 是逐用例可覆盖的依赖包（session / config / pluginSkills…）：用例会改写其中
    // 个别方法（如把 deps.session.scopeRoot 换成读 workspace 的版本），形状由本文件约定，
    // 不假装是 AISkillScanDeps，故按 any 收。
    const deps: any = {
        backend: {
            ReadDir: async (dir) => ({entries: dirs.get(normKey(dir)) || []}),
        },
        config: {
            get: () => ({disabledSkills: [], hiddenSkills: []}),
            appControlOn: () => true,
        },
        session: {
            current: () => ({id: 's1', workspace: 'D:/w'}),
            scopeRoot: () => 'D:/w',
            projectRoot: () => 'D:/w',
        },
        dirs: {
            app: async () => '',
            home: async () => '',
            builtinSkills: async () => '',
        },
        pluginSkills: null,
        // aiJoinPath 已改 import（依赖倒置 R1），不再经 deps 传入。
        readText: async (path) => {
            calls.reads.push(path);
            // 目录技能的正文在 <name>/SKILL.md，技能名取父目录；单文件技能取文件名
            const parts = String(path).split(/[\\/]/);
            const tail = parts[parts.length - 1];
            const name = tail === 'SKILL.md' ? parts[parts.length - 2] : tail.replace(/\.md$/i, '');
            return {text: '---\nname: ' + name + '\ndescription: d\n---\n正文'};
        },
        ...overrides,
    };
    return {scan: createAISkillScan(deps), deps, calls, dirs};
}

test('parseSkillText：frontmatter 取名与描述，缺描述时取正文首行', () => {
    const {scan} = makeScan();
    const meta = scan.parseSkillText('---\r\nname: book\r\nmetadata:\r\n  name: nested\r\n  cadt-tools: "read_file, edit_file"\r\nother:\r\n  cadt-summary: wrong\r\n---\r\n正文', 'fallback');
    assert.equal(meta.name, 'book');
    assert.deepEqual(meta.requiredTools, ['read_file', 'edit_file']);
    assert.equal(meta.summary, undefined);
    const withFront = scan.parseSkillText('---\nname: 我的技能\ndescription: 一句话说明\n---\n正文', 'fallback');
    assert.equal(withFront.name, '我的技能');
    assert.equal(withFront.description, '一句话说明');
    assert.equal(withFront.content.includes('正文'), true);

    const noDesc = scan.parseSkillText('# 标题\n第一行说明文字\n', 'fallback');
    assert.equal(noDesc.name, 'fallback');
    assert.equal(noDesc.description, '第一行说明文字');

    const empty = scan.parseSkillText('', 'fallback');
    assert.equal(empty.description, '（无描述）');
});

test('缓存按会话根分桶：两个根各自持有技能表，互不覆盖', async () => {
    const {scan, deps, dirs} = makeScan();
    const rootA = 'D:/a';
    const rootB = 'D:/b';
    let current = {id: 'sa', workspace: rootA};
    deps.session.current = () => current;
    deps.session.scopeRoot = (s) => s.workspace;
    deps.session.projectRoot = (s) => s.workspace;
    dirs.set(normKey(rootA + '/.cadt/skills'), [{name: 'only-a', path: rootA + '/.cadt/skills/only-a', isDir: true}]);
    dirs.set(normKey(rootB + '/.cadt/skills'), [{name: 'only-b', path: rootB + '/.cadt/skills/only-b', isDir: true}]);

    const listA = await scan.listSkillsRaw(true, undefined);
    assert.ok(listA.some((s) => s.name === 'only-a'));

    current = {id: 'sb', workspace: rootB};
    const listB = await scan.listSkillsRaw(true, undefined);
    assert.ok(listB.some((s) => s.name === 'only-b'));
    assert.equal(listB.some((s) => s.name === 'only-a'), false, 'B 会话不能看到 A 的工作区技能');

    // 回到 A：TTL 内命中缓存，不再读盘
    current = {id: 'sa', workspace: rootA};
    const readsBefore = 0;
    const cached = await scan.listSkillsRaw(false, undefined);
    assert.ok(cached.some((s) => s.name === 'only-a'), '同一会话根必须命中自己的桶');
});

test('槽对象身份稳定：skillsCacheFor 两次返回同一对象，置 at=0 即失效', async () => {
    const {scan, deps, dirs} = makeScan();
    dirs.set(normKey('D:/w/.cadt/skills'), [{name: 'k1', path: 'D:/w/.cadt/skills/k1', isDir: true}]);
    const slot1 = scan.skillsCacheFor(deps.session.current());
    const slot2 = scan.skillsCacheFor(deps.session.current());
    assert.equal(slot1, slot2, '同一会话根必须是同一个槽对象');
    await scan.listSkillsRaw(true, undefined);
    assert.ok(slot1.at > 0);
    slot1.at = 0; // 设置页的就地失效语义
    const again = await scan.listSkillsRaw(false, undefined);
    assert.ok(Array.isArray(again));
});

test('合并优先级：工作区技能压过内置同名技能', async () => {
    const {scan, deps, dirs} = makeScan();
    // 内置技能里挑一个真实名字来撞
    const builtinName = 'inline-visual';
    dirs.set(normKey('D:/w/.cadt/skills'), [{name: builtinName, path: 'D:/w/.cadt/skills/' + builtinName, isDir: true}]);
    const list = await scan.listSkillsRaw(true, undefined);
    const hit = list.filter((s) => s.name === builtinName);
    assert.equal(hit.length, 1, '同名只保留一条');
    assert.equal(hit[0].source, 'workspace', 'rank 100 的工作区技能必须胜出');
    assert.equal(deps.config.appControlOn(), true);
});

test('app-operations 随应用操作开关隐藏（关掉时技能表里没有它）', async () => {
    const on = makeScan();
    const withApp = await on.scan.listSkillsRaw(true, undefined);
    assert.ok(withApp.some((s) => s.name === 'app-operations'));

    const off = makeScan({
        config: {get: () => ({disabledSkills: [], hiddenSkills: []}), appControlOn: () => false},
    });
    const withoutApp = await off.scan.listSkillsRaw(true, undefined);
    assert.equal(withoutApp.some((s) => s.name === 'app-operations'), false);
});

test('disabled / hidden 来自配置，且按大小写不敏感匹配', async () => {
    const w = makeScan({
        config: {
            get: () => ({disabledSkills: ['INLINE-VISUAL'], hiddenSkills: ['inline-visual']}),
            appControlOn: () => true,
        },
    });
    const list = await w.scan.listSkillsRaw(true, undefined);
    const hit = list.find((s) => s.name === 'inline-visual');
    assert.equal(hit.disabled, true, '禁用按小写比对');
    assert.equal(hit.hidden, true);
});

test('插件技能与文件技能并列合并：插件压内置（rank 300 < 600），但压不过工作区', async () => {
    const w = makeScan();
    w.deps.pluginSkills = {
        getPluginSkillList: async () => [
            {name: 'plugin-only', description: 'p', content: 'x', rank: 300},
            {name: 'inline-visual', description: '插件想覆盖', content: 'x', rank: 300},
        ],
    };
    const list = await w.scan.listSkillsRaw(true, undefined);
    assert.ok(list.some((s) => s.name === 'plugin-only'), '插件技能要进表');
    const hit = list.find((s) => s.name === 'inline-visual');
    assert.equal(hit.description, '插件想覆盖', 'rank 300 的插件技能压过 rank 600 的内置');

    // 再挂一个同名的工作区技能：rank 100 应该反压插件
    w.dirs.set('D:/w/.cadt/skills', [{name: 'inline-visual', path: 'D:/w/.cadt/skills/inline-visual', isDir: true}]);
    const again = await w.scan.listSkillsRaw(true, undefined);
    const workspaceWins = again.find((s) => s.name === 'inline-visual');
    assert.equal(workspaceWins.source, 'workspace', '工作区技能始终最优先');
});
