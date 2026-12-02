// test-dir.mjs —— 目录版测试 runner。
//
// 为什么不用 `node --test <dir>`：Node 22 在 Windows 上把目录实参当模块加载
// （Cannot find module ...\test\ai）。为什么不用 package.json 里列文件：229 个文件
// 已经两次把 npm script 顶过 cmd.exe 的 8191 字符上限（docs/finished-plans/editor-completion.md）。
//
// 这里用 spawnSync 直接传参数数组：参数不经 cmd.exe 解析，只受 CreateProcess 的
// 32767 字符总长约束——约是当前规模的 3 倍余量，且不再随 npm 包装再缩水。
//
// 用法：node scripts/test-dir.mjs test/ai [test/xxx ...]
// 退出码透传子进程状态（npm test 的「失败即停」语义不变）。

import {readdirSync} from 'node:fs';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

const dirs = process.argv.slice(2);
if (!dirs.length) {
    console.error('用法：node scripts/test-dir.mjs <test 目录> [...]');
    process.exit(2);
}

const files = [];
for (const dir of dirs) {
    (function walk(d) {
        for (const entry of readdirSync(d, {withFileTypes: true})) {
            const full = join(d, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.name.endsWith('.test.mjs')) files.push(full);
        }
    })(dir);
}
files.sort();

const result = spawnSync(process.execPath, ['--test', ...files], {stdio: 'inherit'});
process.exit(result.status ?? 1);
