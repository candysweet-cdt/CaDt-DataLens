// 仅供本地 npm test 使用。沿静态相对导入递归核对纯单测的输入。
// 无法确认的模块、外部状态、动态加载和不完整结果一律实跑。
import {createHash} from 'node:crypto';
import {readFileSync, realpathSync, existsSync} from 'node:fs';
import {resolve, dirname, posix} from 'node:path';
import ts from 'typescript';

const builtins = new Set(['node:test', 'node:assert', 'node:assert/strict']);
// 新用例默认实跑。这里只列同步、内存内运算的候选，仍须逐次核对传递依赖。
const candidates = new Set([
    'ai/ai-plugin-context-merge', 'ai/approval/pending-requests', 'ai/chat/ai-inline-edit-state',
    'ai/chat/ai-scroll-runtime', 'ai/chat/ai-think-scroll', 'ai/core/ai-persona',
    'ai/core/ai-plan-approval', 'ai/core/ai-throttle', 'ai/security/ai-patch-error',
    'ai/session/ai-compact-run', 'ai/session/ai-lifecycle-started', 'ai/session/ai-session-registry',
    'ai/tools/ai-file-refs', 'ai/tools/ai-plan-mode-guard', 'terminal/term-keys',
    'core/md-preview-width', 'core/readonly', 'editor/doc-comments', 'editor/doc-create',
    'core/escape', 'editor/line-ops', 'shell/plugin-settings-panels', 'shell/plugin-dependencies',
    'shell/plugin-ctx', 'shell/plugin-viewers', 'shell/workspace-crumbs', 'shell/plugin-db-drivers',
    'capture/capture-geometry',
].map(name => 'test/' + name + '.test.ts'));
const external = new Set((
    'global globalThis window document navigator location history self process require module exports __dirname __filename ' +
    'Date performance Intl Temporal random crypto fetch WebSocket Worker SharedWorker XMLHttpRequest ' +
    'setTimeout setInterval setImmediate queueMicrotask requestAnimationFrame localStorage sessionStorage ' +
    'eval Function constructor WebAssembly Atomics WeakRef FinalizationRegistry Deno Bun importScripts ' +
    'toLocaleString toLocaleLowerCase toLocaleUpperCase localeCompare'
).split(' '));
const digest = value => createHash('sha256').update(value).digest('hex');

function importsOf(name, text) {
    const ast = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, false);
    const imports = [];
    function unsafe(n) {
        if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
            if (n.moduleSpecifier) {
                if (!ts.isStringLiteral(n.moduleSpecifier) || n.attributes) return true;
                imports.push(n.moduleSpecifier.text);
            }
        }
        if (ts.isIdentifier(n) && external.has(n.text)) return true;
        if (ts.isElementAccessExpression(n) && !ts.isNumericLiteral(n.argumentExpression)) return true;
        if (ts.isMetaProperty(n) || ts.isImportEqualsDeclaration(n) || n.kind === ts.SyntaxKind.ImportKeyword ||
            n.kind === ts.SyntaxKind.AsyncKeyword || ts.isAwaitExpression(n) || ts.isComputedPropertyName(n)) return true;
        return ts.forEachChild(n, unsafe);
    }
    return ast.parseDiagnostics.length || unsafe(ast) ? null : imports;
}

export function createLocalTestCache(root) {
    root = resolve(root);
    const read = name => readFileSync(resolve(root, name));
    const settings = ['package.json', 'package-lock.json', 'scripts/test-runtime.mjs',
        'scripts/test-scheduled.mjs', 'scripts/test-result-cache.mjs'];
    const environment = JSON.stringify([process.versions, process.platform, process.arch, ts.version,
        ...settings.map(f => digest(read(f)))]);
    const known = new Map();
    const directories = new Map();

    function fingerprint(name) {
        if (known.has(name)) return known.get(name);
        known.set(name, null); // 遇到循环时保守实跑
        const absolute = resolve(root, name);
        if (realpathSync(absolute) !== absolute) return null;
        for (let dir = dirname(absolute); dir !== root; dir = dirname(dir)) {
            if (dirname(dir) === dir) return null;
            if (!directories.has(dir)) directories.set(dir, existsSync(resolve(dir, 'package.json')));
            if (directories.get(dir)) return null;
        }
        const bytes = read(name);
        const text = bytes.toString('utf8');
        if (/node:(?!test\b|assert\b)|\b(?:import\s*\(|readFileSync|async|await|setTimeout|document|window|Date|process)\b/.test(text)) return null;
        const imports = importsOf(name, text);
        if (!imports) return null;
        const inputs = [name, digest(bytes)];
        for (const spec of imports) {
            if (builtins.has(spec)) continue;
            if (!/^\.{1,2}\/[\w./-]+\.ts$/.test(spec)) return null;
            const local = posix.join(posix.dirname(name), spec);
            if (!/^(src|test)\//.test(local) || local.endsWith('.test.ts')) return null;
            const child = fingerprint(local);
            if (!child) return null;
            inputs.push(child);
        }
        const key = digest(JSON.stringify(inputs));
        known.set(name, key);
        return key;
    }

    return name => {
        try {
            if (!candidates.has(name)) return null;
            const key = fingerprint(name);
            return key && digest(environment + key);
        } catch (error) {
            console.warn('无法核对依赖，实跑', name, error.message);
            return null;
        }
    };
}
