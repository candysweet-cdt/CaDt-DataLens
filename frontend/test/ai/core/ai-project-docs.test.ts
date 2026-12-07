// ai-project-docs.test.ts：项目约定文件的仓库根钳制发现、逐层取一、预算截断与缺口回显。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    AGENT_DOC_NAMES,
    assembleDocBudget,
    budgetNote,
    clampBudgetKb,
    collectAgentsDocs,
    docDirChain,
} from '../../../src/ai/core/ai-project-docs.ts';

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

test('预算归一：默认 64 KiB，越界钳制，非法回落默认', () => {
    assert.equal(clampBudgetKb(undefined), 64);
    assert.equal(clampBudgetKb(0), 64);
    assert.equal(clampBudgetKb(-5), 64);
    assert.equal(clampBudgetKb('abc'), 64);
    assert.equal(clampBudgetKb('32'), 32);
    assert.equal(clampBudgetKb(1), 8, '小于下限钳到 8');
    assert.equal(clampBudgetKb(9999), 512, '大于上限钳到 512');
});

test('目录链：仓库根在前、作用域根在后', () => {
    assert.deepEqual(docDirChain('/repo', '/repo/pkg/sub', same), ['/repo', '/repo/pkg', '/repo/pkg/sub']);
    assert.deepEqual(docDirChain('/repo', '/repo', same), ['/repo']);
});

test('目录链：仓库根不是祖先时不跨层（防父目录约定渗漏）', () => {
    assert.deepEqual(docDirChain('/other', '/repo/pkg', same), ['/repo/pkg']);
    assert.deepEqual(docDirChain('', '/repo/pkg', same), ['/repo/pkg']);
    assert.deepEqual(docDirChain('/repo', '', same), [], '没有作用域根就没有候选');
});

test('目录链：尾部分隔符与大小写等价', () => {
    assert.deepEqual(docDirChain('/REPO/', '/repo/pkg/', same), ['/repo', '/repo/pkg']);
});

test('预算装配：填满预算，尾部截断；预算用尽后的整份丢弃', () => {
    const items = [
        {path: '/r/AGENTS.md', file: 'AGENTS.md', text: 'A'.repeat(100)},
        {path: '/r/a/AGENTS.md', file: 'AGENTS.md', text: 'B'.repeat(100)},
        {path: '/r/a/b/AGENTS.md', file: 'AGENTS.md', text: 'C'.repeat(100)},
    ];
    const out = assembleDocBudget(items, 250);
    // 预算是「填满」而不是「整份优先」：前两份全进，第三份塞进剩下的 50 字符后截尾。
    assert.deepEqual(out.kept.map((k) => k.path), ['/r/AGENTS.md', '/r/a/AGENTS.md', '/r/a/b/AGENTS.md']);
    assert.deepEqual(out.kept.map((k) => k.text.length), [100, 100, 50]);
    assert.equal(out.kept[2].clipped, 50);
    assert.deepEqual(out.dropped, []);
    assert.equal(out.clipped, 50);
});

test('预算装配：空白文件不占额度', () => {
    const out = assembleDocBudget([
        {path: '/r/AGENTS.md', file: 'AGENTS.md', text: '   \n '},
        {path: '/r/x/AGENTS.md', file: 'AGENTS.md', text: 'X'},
    ], 10);
    assert.deepEqual(out.kept.map((k) => k.path), ['/r/x/AGENTS.md']);
});

test('缺口提示：没有裁剪就不该出现', () => {
    assert.equal(budgetNote([], 0, 100, '设置 → AI'), '');
    const text = budgetNote(['/r/a/b/AGENTS.md'], 120, 100, '设置 → AI → 项目与记忆');
    assert.match(text, /120 字符未注入/);
    assert.match(text, /另有 1 个约定文件整份未注入/);
    assert.match(text, /\/r\/a\/b\/AGENTS\.md/);
    assert.match(text, /read_file/, '要给出可执行的下一步（自己读文件），而不是只报缺');
    assert.match(text, /设置 → AI → 项目与记忆/);
});

test('collect：一个目录只取一份，AGENTS.md 存在时不读 CLAUDE.md', async () => {
    const reads: string[] = [];
    const {blocks, meta} = await collectAgentsDocs({
        projectRoot: '/repo',
        budgetChars: 1000,
        repoRootOf: () => '/repo',
        readText: async (path) => {
            reads.push(path);
            if (path === '/repo/AGENTS.md') return {text: 'ROOT-RULES'};
            throw new Error('ENOENT ' + path);
        },
    });
    assert.deepEqual(reads, ['/repo/AGENTS.md'], '命中即止，不该再试同目录的下一个候选');
    assert.equal(blocks.length, 1);
    assert.match(blocks[0], /<agents_md path="\/repo\/AGENTS\.md" file="AGENTS\.md">\nROOT-RULES/);
    assert.equal(meta.loaded, true);
    assert.equal(meta.file, 'AGENTS.md');
    assert.equal(meta.chars, 10);
});

test('collect：两份都在时只看 AGENTS.md（既有优先级不变）', async () => {
    const reads: string[] = [];
    await collectAgentsDocs({
        projectRoot: '/repo',
        budgetChars: 1000,
        readText: async (path) => {
            reads.push(path);
            return {text: 'X'};
        },
    });
    assert.deepEqual(reads, ['/repo/AGENTS.md']);
    assert.deepEqual(AGENT_DOC_NAMES, ['AGENTS.md', 'CLAUDE.md']);
});

test('collect：只有 CLAUDE.md 时回退读它并标明来源', async () => {
    const {blocks, meta} = await collectAgentsDocs({
        projectRoot: '/repo',
        budgetChars: 1000,
        readText: async (path) => {
            if (path.endsWith('AGENTS.md')) throw new Error('ENOENT');
            return {text: 'CLAUDE-RULES'};
        },
    });
    assert.match(blocks[0], /file="CLAUDE\.md"/);
    assert.equal(meta.file, 'CLAUDE.md');
});

test('collect：逐层收集并由外到内注入（嵌套仓库的子项目规则不再丢失）', async () => {
    const files: Record<string, string> = {
        '/repo/AGENTS.md': 'ROOT',
        '/repo/pkg/AGENTS.md': 'PKG',
        '/repo/pkg/sub/CLAUDE.md': 'SUB',
    };
    const {blocks, meta} = await collectAgentsDocs({
        projectRoot: '/repo/pkg/sub',
        budgetChars: 1000,
        repoRootOf: () => '/repo',
        readText: async (path) => {
            if (files[path]) return {text: files[path]};
            throw new Error('ENOENT ' + path);
        },
    });
    assert.deepEqual(blocks.map((b) => /path="([^"]+)"/.exec(b)?.[1]), [
        '/repo/AGENTS.md', '/repo/pkg/AGENTS.md', '/repo/pkg/sub/CLAUDE.md',
    ]);
    assert.equal(meta.files.length, 3);
    assert.equal(meta.dirsScanned, 3);
    assert.equal(meta.chars, 10, 'ROOT(4)+PKG(3)+SUB(3) = 10 字符');
});

test('collect：预算不足时尾部截断，并在提示里说清缺口', async () => {
    const files: Record<string, string> = {
        '/repo/AGENTS.md': 'A'.repeat(60),
        '/repo/pkg/AGENTS.md': 'B'.repeat(60),
    };
    const {blocks, meta} = await collectAgentsDocs({
        projectRoot: '/repo/pkg',
        budgetChars: 100,
        repoRootOf: () => '/repo',
        readText: async (path) => {
            if (files[path]) return {text: files[path]};
            throw new Error('ENOENT');
        },
    });
    assert.equal(blocks.length, 3, '两份注入（第二份被截尾）+ 一条缺口提示');
    assert.equal(/B{40}/.test(blocks[1]), true, '第二份只留下填满预算的 40 字符');
    assert.match(blocks[2], /^<agents_md_note>/);
    assert.match(blocks[2], /尾部 20 字符未注入/);
    assert.equal(meta.clipped, 20);
    assert.deepEqual(meta.dropped, [], '100 预算装下 60 + 40，没有整份被丢弃');
    assert.equal(meta.chars, 100, '预算应被填满');
    assert.equal(meta.files[1].clipped, 20);
    assert.equal(meta.loaded, true);
});

test('collect：预算在第一份就用尽时，后面的整份丢弃并列出文件名', async () => {
    const {blocks, meta} = await collectAgentsDocs({
        projectRoot: '/repo/pkg',
        budgetChars: 30,
        repoRootOf: () => '/repo',
        readText: async (path) => {
            if (path === '/repo/AGENTS.md') return {text: 'A'.repeat(60)};
            if (path === '/repo/pkg/AGENTS.md') return {text: 'B'.repeat(60)};
            throw new Error('ENOENT');
        },
    });
    assert.deepEqual(meta.dropped, ['/repo/pkg/AGENTS.md']);
    assert.match(blocks[blocks.length - 1], /另有 1 个约定文件整份未注入（\/repo\/pkg\/AGENTS\.md）/);
    assert.equal(meta.chars, 30);
});

test('collect：仓库根探测失败只降级为「不跨层」，项目规则照旧注入', async () => {
    const {blocks, meta} = await collectAgentsDocs({
        projectRoot: '/repo',
        budgetChars: 1000,
        repoRootOf: () => {
            throw new Error('git 不可用');
        },
        readText: async (path) => {
            if (path === '/repo/AGENTS.md') return {text: 'STILL-HERE'};
            throw new Error('ENOENT');
        },
    });
    assert.equal(blocks.length, 1);
    assert.match(blocks[0], /STILL-HERE/);
    assert.equal(meta.loaded, true);
});

test('collect：一份都没有时诚实报 loaded=false 并留最后候选', async () => {
    const {blocks, meta} = await collectAgentsDocs({
        projectRoot: '/repo',
        budgetChars: 1000,
        readText: async () => {
            throw new Error('ENOENT');
        },
    });
    assert.deepEqual(blocks, []);
    assert.equal(meta.loaded, false);
    assert.equal(meta.chars, 0);
    assert.equal(meta.file, '');
    assert.equal(meta.path, '/repo/CLAUDE.md');
});

test('collect：displayPath 生效且引号被转义（属性串不许破坏标签）', async () => {
    const {blocks} = await collectAgentsDocs({
        projectRoot: '/repo',
        budgetChars: 1000,
        displayPath: (p) => p.replace('/repo', 'repo'),
        readText: async () => ({text: 'X'}),
    });
    assert.match(blocks[0], /path="repo\/AGENTS\.md"/);
    assert.equal(blocks[0].includes('"/'), false);
});

test('collect：宿主没给 repoRootOf 时行为与搬家前逐字一致（只读作用域根一份）', async () => {
    const reads: string[] = [];
    const {blocks} = await collectAgentsDocs({
        projectRoot: '/repo',
        budgetChars: 5000,
        readText: async (path) => {
            reads.push(path);
            return {text: 'ONLY-ONE'};
        },
    });
    assert.deepEqual(reads, ['/repo/AGENTS.md']);
    assert.equal(blocks.length, 1);
});
