// import-extension-guard.test.mjs：相对 import 后缀一致性守卫。
//
// 背景（2026-12 全量 .js→.ts 迁移审查）：11 处 import 指向已迁到 .ts 的模块却仍写 .js。
// tsc（moduleResolution: bundler）与 Vite 都容忍这种漂移，npm test / build 全绿也发现不了；
// 但任何 Node 原生 ESM 直载（新单测、脚本、node --test 覆盖）都会 ERR_MODULE_NOT_FOUND。
// 这里静态校验：src/ 下每个相对 import 说明符，若以 .js 结尾但目标 .js 不存在、同名 .ts 存在，
// 即判为「后缀漂移」。只匹配 from '...' / import('...')，不碰注释与模板字符串里的路径文本。
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const FRONTEND = resolve(HERE, '..', '..');
const SRC = join(FRONTEND, 'src');

function collect(dir, out = []) {
    for (const e of readdirSync(dir, {withFileTypes: true})) {
        const full = join(dir, e.name);
        if (e.isDirectory()) collect(full, out);
        else if (/\.(js|ts|mjs)$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(full);
    }
    return out;
}

test('src/ 相对 import 后缀与磁盘文件一致（.js 漂移 = 目标已迁 .ts）', () => {
    const drift = [];
    for (const file of collect(SRC)) {
        const src = readFileSync(file, 'utf8');
        // from '...' / import('...') / import '...'（相对路径）
        for (const m of src.matchAll(/(?:\bfrom\s+|\bimport\s*\(|\bimport\s+)['"](\.[^'"]+)['"]/g)) {
            const spec = m[1];
            if (!spec.endsWith('.js')) continue;
            const target = resolve(dirname(file), spec);
            if (existsSync(target)) continue; // 真 .js 存在，合法
            const asTs = target.slice(0, -3) + '.ts';
            if (existsSync(asTs)) {
                const rel = file.slice(FRONTEND.length + 1).replace(/\\/g, '/');
                drift.push(`${rel}: ${spec} → 目标已是 .ts`);
            }
        }
    }
    assert.deepEqual(drift, [],
        `发现 import 后缀漂移（Node ESM 直载会失败，改成 .ts）：\n${drift.join('\n')}`);
});
