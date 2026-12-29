// Complete frontend runtime phase: all registered groups, each using Node's file isolation.
// The arch phase is test:arch (tools/check.ps1 runs it as step 2).
import {spawnSync} from 'node:child_process';
import {readFileSync, readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export const frontend = fileURLToPath(new URL('../', import.meta.url));
export const runtimeGroups = Object.freeze([
    'test:ai', 'test:ui-core', 'test:ui-interactions', 'test:ui-shell',
    'test:ui-modal', 'test:devtools', 'test:maven',
]);
const scripts = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts;

function argsOf(name, executable) {
    const argv = scripts[name]?.trim().split(/\s+/);
    // These registrations use direct Node argv. A future shell command must
    // fail visibly, not silently lose flags or coverage.
    if (argv?.[0] !== executable || argv.length < 2 ||
        argv.slice(1).some(arg => !/^(?:--[a-z-]+(?:=\d+)?|[a-zA-Z0-9_./-]+)$/.test(arg))) {
        throw Error('invalid direct test script: ' + name);
    }
    return argv.slice(1);
}

export const commandFor = name => argsOf(name, 'node');

// 完整测试与本地快测使用同一份展开后的登记清单。
export function groupFiles(name) {
    function walk(dir) {
        return readdirSync(resolve(frontend, dir), {withFileTypes: true}).flatMap(ent => {
            const path = dir + '/' + ent.name;
            return ent.isDirectory() ? walk(path) : path.endsWith('.test.ts') ? [path] : [];
        });
    }
    const [entry, ...args] = commandFor(name);
    if (entry === 'scripts/test-dir.mjs') return args.flatMap(walk).sort();
    if (entry !== '--test' || args.some(arg => !arg.endsWith('.test.ts'))) throw Error('unknown registration');
    return args;
}

export function runNode(args) {
    const result = spawnSync(process.execPath, args, {cwd: frontend, stdio: 'inherit', windowsHide: true});
    if (result.error) console.error(result.error.message);
    if (result.signal) console.error('测试子进程被信号终止：' + result.signal);
    return result.status ?? 1;
}

export const typeSrc = () => runNode(['node_modules/typescript/bin/tsc', ...argsOf('typecheck', 'tsc')]);
export const typeTests = () => runNode(commandFor('typecheck:test'));
export const archProject = () => runNode(commandFor('test:arch'));

export function mayReuseTestResults(env) {
    return !['CI','GITHUB_ACTIONS','GITLAB_CI','BUILDKITE','TF_BUILD','JENKINS_URL',
        'NODE_OPTIONS','NODE_V8_COVERAGE','NODE_TEST_CONTEXT','CADT_TEST_NO_CACHE'].some(k => env[k]);
}

export function runRuntime(local = false) {
    let code = typeSrc();
    if (code) return code;
    code = typeTests();
    if (code) return code;
    for (const group of runtimeGroups) {
        console.log('\n› ' + group);
        const args = ['scripts/test-scheduled.mjs', group];
        if (local && mayReuseTestResults(process.env)) args.push('--local-cache');
        code = runNode(args);
        if (code) return code;
    }
    return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === '--ui-low-memory') {
        const [testFlag, ...files] = commandFor('test:ui-interactions');
        if (testFlag !== '--test' || files.some(f => !f.endsWith('.test.ts'))) {
            throw Error('unexpected test:ui-interactions registration');
        }
        console.log('仅 UI 交互分组；至多 2 个 Node 测试文件并行，Chromium 仍逐用例隔离。');
        process.exitCode = runNode(['--test', '--test-concurrency=2', ...files]);
    } else if (args.length === 1 && args[0] === '--local-cache') {
        process.exitCode = runRuntime(true);
    } else if (args.length === 0) {
        process.exitCode = runRuntime();
    } else {
        console.error('用法：node scripts/test-runtime.mjs [--ui-low-memory|--local-cache]');
        process.exitCode = 2;
    }
}
