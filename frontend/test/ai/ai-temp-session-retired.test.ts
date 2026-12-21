// ai-temp-session-retired.test.ts —— 「临时会话」功能已移除的防回流守卫。
//
// 历史档案（meta.temp）只在读边界隐藏：磁盘 keepMeta、legacy 旧缓存加载、计划索引跳过；
// 生产代码不再出现临时会话入口、判定函数、标题常量或徽标。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, statSync} from 'node:fs';
import {dirname, join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, '../../src');

function walk(dir: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) out.push(...walk(full));
        else if (/\.(ts|css|html)$/.test(name)) out.push(full);
    }
    return out;
}

const files = walk(srcRoot);
const hits = (needle: string): string[] => files
    .filter((file) => readFileSync(file, 'utf8').includes(needle))
    .map((file) => relative(srcRoot, file));

test('生产源码不再出现临时会话入口 / 判定 / 标题常量 / 徽标', () => {
    assert.deepEqual(hits('新建临时会话'), [], '临时会话入口已移除');
    assert.deepEqual(hits('isTransientSession'), [], '临时会话判定已移除');
    assert.deepEqual(hits('AI_TEMP_SESSION_TITLE'), [], '临时会话标题常量已移除');
    assert.deepEqual(hits('isUnboundSession'), [], '统一构件已收敛为 isNoWorkspaceSession');
    assert.deepEqual(hits('ai-session-badge temp'), [], '临时徽标样式与判定已移除');
    assert.deepEqual(hits('<transient_session>'), [], '系统提示词的临时会话定性块已移除');
});

test('历史 meta.temp 档案的读边界隐藏仍在（两处 + 计划索引跳过）', () => {
    const disk = readFileSync(join(srcRoot, 'ai/session/ai-session-disk.ts'), 'utf8');
    assert.match(disk, /!includeTemp && meta\.temp === true/, '磁盘读盘隐藏历史 temp 档案');
    const persistence = readFileSync(join(srcRoot, 'ai/session/ai-session-persistence.ts'), 'utf8');
    assert.match(persistence, /if \(item && typeof item === 'object' && item\.temp === true\) return;/, 'legacy 旧缓存过滤历史 temp 档案');
    const cleanup = readFileSync(join(srcRoot, 'core/settings/plan-cleanup.ts'), 'utf8');
    assert.match(cleanup, /if \(src\.temp === true\) continue;/, '计划索引跳过历史 temp 档案');
});
