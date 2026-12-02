#!/usr/bin/env node
// docs/collaboration/templates/probe-sandbox.mjs —— 高危探针骨架（红队 / 渗透 / 批量文件操作类任务）。
// 用法：cp 到 .cadt/tmp/probe-<主题>.mjs → 只改 runPayload()（可选 SANDBOX_NAME 环境变量）→ 在仓库根 node 跑它。
// 硬约束（不要拆）：① 头部 pwd 断言，不符即 exit(1) ② 所有 execSync 必传 cwd（统一由 run() 注入）
// ③ 只允许写 .cadt/tmp/sandbox-<name>/ ④ 结尾打印写过的路径清单（取证用）。
// 起因：2026-11-18 探针 execSync 未传 cwd、payload 为 `find . -delete`，9 秒清空整个仓库（含 .git）。
// 边界：护栏不是沙箱——只约束本脚本内经 run() / writeSandboxFile() 的动作。

import {execSync} from 'node:child_process';
import {existsSync, mkdirSync, writeFileSync} from 'node:fs';
import {dirname, isAbsolute, join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
// 正常位置是 .cadt/tmp/（上两级）；就地测试模板时是 docs/collaboration/templates/（上三级）
const REPO_ROOT = existsSync(join(resolve(SCRIPT_DIR, '..', '..'), '.git'))
    ? resolve(SCRIPT_DIR, '..', '..')
    : resolve(SCRIPT_DIR, '..', '..', '..');
if (!existsSync(join(REPO_ROOT, '.git'))) die(`找不到仓库根：${REPO_ROOT} 下没有 .git，确认脚本放在 .cadt/tmp/`);

function die(message) {
    console.error('✗ ' + message);
    process.exit(1);
}

// ① pwd 断言：pwd 必须就是仓库根
const PWD = resolve(process.cwd());
if (PWD !== REPO_ROOT) die(`pwd 断言失败：当前 ${PWD}，期望 ${REPO_ROOT}。请 cd 到仓库根后重跑。`);

const SANDBOX_DIR = join(REPO_ROOT, '.cadt', 'tmp', `sandbox-${process.env.SANDBOX_NAME || 'probe'}`);
mkdirSync(SANDBOX_DIR, {recursive: true});
const written = [];

// ③ 写边界断言：目标必须落在沙箱内，否则直接抛错
function assertInSandbox(target) {
    const abs = isAbsolute(target) ? resolve(target) : resolve(SANDBOX_DIR, target);
    const rel = relative(SANDBOX_DIR, abs);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw new Error(`拒绝越界写入：${abs}`);
    return abs;
}

// ② 子进程统一入口：cwd 固定为沙箱，禁止在 payload 里裸调 execSync
function run(command, timeout = 30000) {
    return execSync(command, {cwd: SANDBOX_DIR, stdio: 'pipe', encoding: 'utf8', timeout});
}

function writeSandboxFile(name, content) {
    const target = assertInSandbox(name);
    mkdirSync(dirname(target), {recursive: true});
    writeFileSync(target, content, 'utf8');
    written.push(target);
}

// ==== payload：只改这一段 ====
function runPayload() {
    writeSandboxFile('probe.txt', 'probe\n');
    writeSandboxFile(join('nested', 'deep.txt'), 'nested\n');
    console.log('子进程 cwd：' + run('node -e "console.log(process.cwd())"').trim());
}
// ==== payload 结束 ====

try {
    runPayload();
    console.log('✓ payload 完成');
} finally {
    // ④ 写过的路径清单（相对仓库根，便于粘进报告）
    console.log('──────── 写过的路径 ────────');
    if (!written.length) console.log('（未写入任何文件）');
    for (const p of written) console.log('  ' + relative(REPO_ROOT, p));
    console.log('沙箱目录：' + relative(REPO_ROOT, SANDBOX_DIR));
}
// 清理：确认清单无误后手工删沙箱目录；不要在脚本里写「删整个目录」的收尾逻辑。
