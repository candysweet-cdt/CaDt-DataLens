// Explicit local feedback only. Never substitute this for the full gate.
import {execFileSync} from 'node:child_process';
import {readFileSync, readdirSync} from 'node:fs';
import {resolve, posix} from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import {frontend, runtimeGroups, commandFor, runNode, runRuntime, archProject, typeSrc, typeTests} from './test-runtime.mjs';

const SOURCE_SCOPES = new Map([
    ['src/reading/reading-model.ts', 'reading'],
    ['src/editor/nav-history.ts', 'editor'],
    ['src/editor/engine/long-line.ts', 'editor'],
    ['src/editor/engine/editor-smooth-scroll.ts', 'editor'],
]);
const TEST_SCOPES = new Set(['reading', 'editor']);
const RISKY = /(?:security|policy|guard|approval|credential|bind|storage|auth|session|external|clipboard|browser|process|executable|worker|load|drop|file|save|network)/i;
const DYNAMIC_NAMES = new Set(['require', 'eval', 'Function', 'Worker', 'SharedWorker', 'fetch']);
const DYNAMIC = /\b(?:import|require|eval|Function|Worker|SharedWorker|fetch)\s*\(|\bimport\.meta\b/;
const MAX_CHANGED = 12;
const MAX_PARTIAL_FILES = 96;
const root = resolve(frontend, '..');

export function readChanges(diff, untracked) {
    const names = diff.split('\0');
    if (names.pop() !== '' || names.length % 2 || (untracked && !untracked.endsWith('\0'))) {
        throw Error('unexpected diff names');
    }
    const changes = [];
    for (let i = 0; i < names.length; i += 2) changes.push({status: names[i], path: names[i + 1]});
    for (const path of untracked.split('\0').filter(Boolean)) changes.push({status: '?', path});
    return changes;
}

function hasDynamicSyntax(node) {
    if (node.kind === ts.SyntaxKind.ImportKeyword || ts.isImportEqualsDeclaration(node) ||
        (ts.isIdentifier(node) && DYNAMIC_NAMES.has(node.text))) return true;
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) &&
        DYNAMIC_NAMES.has(node.argumentExpression.text)) return true;
    return Boolean(ts.forEachChild(node, child => hasDynamicSyntax(child) || undefined));
}

export function sourceShape(source) {
    if (DYNAMIC.test(source)) return null;
    const ast = ts.createSourceFile('scope.ts', source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
    if (ast.parseDiagnostics.length > 0 || hasDynamicSyntax(ast)) return null;
    const shape = [];
    for (const s of ast.statements) {
        // Changed public signatures/import edges may affect callers beyond the selected domain.
        // Preserve every other top-level statement, including initializer side effects.
        if (ts.isFunctionDeclaration(s) && s.body && s.type) shape.push(source.slice(s.getStart(ast), s.body.getStart(ast)));
        else shape.push(s.getText(ast));
    }
    return JSON.stringify(shape);
}

export function planChanges(changes, {ci = false, registered, current, previous}) {
    const full = reason => ({kind: 'full', reason});
    if (ci) return full('检测到 CI，不能以快测代替全量');
    if (!changes.length) return full('Git 范围没有改动，不把零项测试当通过');
    if (changes.length > MAX_CHANGED) return full('跨文件改动较多');
    const files = new Set(), source = [];
    for (const {path, status} of changes) {
        if (status !== 'M' || !path.startsWith('frontend/') || !/^[a-zA-Z0-9_./-]+$/.test(path) ||
            path.split('/').some(p => !p || p === '..' || p === '.')) {
            return full('仓库范围、文件新增/删除/改名或无法识别：' + path);
        }
        const local = path.slice('frontend/'.length);
        const domain = SOURCE_SCOPES.get(local);
        if (domain) {
            const oldShape = sourceShape(previous(path));
            if (oldShape === null || oldShape !== sourceShape(current(local))) {
                return full('公开签名、动态路径或模块边界有变化：' + path);
            }
            source.push(local);
            for (const f of registered) {
                if (f.startsWith('test/' + domain + '/') ||
                    current(f).includes(posix.basename(local, '.ts'))) files.add(f);
            }
            continue;
        }
        const sector = local.split('/')[1];
        if (local.startsWith('test/') && TEST_SCOPES.has(sector) &&
            local.endsWith('.test.ts') && registered.includes(local) && !RISKY.test(local)) {
            const live = current(local);
            const ast = ts.createSourceFile(local, live, ts.ScriptTarget.ESNext, true);
            if (DYNAMIC.test(live) || ast.parseDiagnostics.length || hasDynamicSyntax(ast) || ast.statements.some(s =>
                ts.isExportDeclaration(s) || ts.isExportAssignment(s) ||
                ts.getModifiers(s)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword))) {
                return full('测试不是独立静态入口：' + path);
            }
            files.add(local);
            continue;
        }
        return full('共享、敏感、动态或未登记的范围：' + path);
    }
    if (!files.size || files.size > MAX_PARTIAL_FILES) return full('无法划出有界的测试集');
    return {kind: 'partial', source, files: [...files].sort()};
}

function allRegistered() {
    function walk(dir) {
        return readdirSync(resolve(frontend, dir), {withFileTypes: true}).flatMap(ent => {
            const path = dir + '/' + ent.name;
            return ent.isDirectory() ? walk(path) : ent.isFile() && path.endsWith('.test.ts') ? [path] : [];
        });
    }
    return [...new Set(runtimeGroups.flatMap(name => {
        const [entry, ...args] = commandFor(name);
        if (entry === 'scripts/test-dir.mjs') return args.flatMap(walk);
        if (entry !== '--test' || args.some(arg => !arg.endsWith('.test.ts'))) throw Error('unknown registration');
        return args;
    }))].sort();
}

function git(...args) {
    return execFileSync('git', args, {cwd: root, stdio: ['ignore','pipe','pipe'], windowsHide: true,
        encoding: 'utf8', maxBuffer: 12 * 1024 * 1024, timeout: 12000});
}

export function main(args) {
    if (args.includes('--help') && args.length === 1) {
        console.log('仅用于本地反馈：npm run test:changed -- [--base <ref>] [--plan]\n' +
            '默认包含相对 HEAD 已暂存、未暂存、未跟踪的改动；不能替代 npm test / tools/check.ps1。');
        return 0;
    }
    let ref = 'HEAD', planOnly = false, explicitRef = false;
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--plan' && !planOnly) planOnly = true;
        else if (args[i] === '--base' && !explicitRef && /^[a-zA-Z0-9][a-zA-Z0-9./_~-]*$/.test(args[i + 1] || '')) {
            ref = args[++i]; explicitRef = true;
        } else {
            console.error('参数无效；用 --help 查看用法。');
            return 2;
        }
    }
    const ci = ['CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'BUILDKITE', 'TF_BUILD', 'JENKINS_URL'].some(key => process.env[key]);
    let plan;
    let snapshotMatches = () => false;
    try {
        if (ci) plan = {kind: 'full', reason: '检测到 CI，不能以快测代替全量'};
        else {
            if (resolve(git('rev-parse','--show-toplevel').trim()) !== root) throw Error('not the DataLens worktree');
            const anchor = git('rev-parse','--verify','--end-of-options', ref + '^{commit}').trim();
            const base = git('merge-base','HEAD',anchor).trim();
            const observed = new Map();
            const readLocal = p => {
                const existing = observed.get(p);
                if (existing !== undefined) return existing;
                const data = readFileSync(resolve(frontend,p),'utf8');
                observed.set(p,data);
                return data;
            };
            const scan = () => {
                const args = ['--name-status','--no-renames','--no-ext-diff','-z'];
                const indexed = readChanges(git('diff', ...args, '--cached',base,'--'), '');
                const working = readChanges(git('diff', ...args, '--'),
                    git('ls-files','--others','--exclude-standard','-z'));
                const staged = new Set(indexed.map(c => c.path));
                return [...indexed, ...working.map(c => staged.has(c.path) ? {...c,status:'overlap'} : c)];
            };
            const changed = scan();
            readLocal('package.json');
            plan = planChanges(changed, {registered: allRegistered(), current: readLocal,
                previous: p => git('show',base + ':' + p)});
            snapshotMatches = () => {
                try {
                    return git('merge-base','HEAD',anchor).trim() === base &&
                        JSON.stringify(scan()) === JSON.stringify(changed) &&
                        [...observed].every(([name,value]) => readFileSync(resolve(frontend,name),'utf8') === value);
                } catch {
                    return false;
                }
            };
            if (plan.kind === 'partial' && !snapshotMatches()) plan = {kind:'full',reason:'检查期间改动范围或内容有变'};
        }
    } catch (err) {
        plan = {kind: 'full', reason: '无法可靠判定改动域（' + err.message.split('\n')[0] + '）'};
    }
    if (plan.kind === 'full') console.log('全量模式：' + plan.reason);
    else {
        console.log('本地快测（不代表全量通过）：' + plan.files.length + ' 个文件' +
            (plan.source.length ? '；加前端分层与两道类型检查' : '；加测试类型检查'));
        for (const p of plan.files) console.log('  ' + p);
    }
    if (planOnly) {
        console.log('仅预览：没有运行测试。');
        return 0;
    }
    if (plan.kind === 'full') return archProject() || runRuntime();
    if (plan.source.length) {
        const check = archProject() || typeSrc();
        if (check) return check;
    }
    const typeCode = typeTests();
    if (typeCode) return typeCode;
    const changedSincePlanning = () => {
        console.log('工作区已变化，局部结果不能代表当前改动；改跑完整前端测试。');
        return archProject() || runRuntime();
    };
    if (!snapshotMatches()) return changedSincePlanning();
    const testsCode = runNode(['--test', ...plan.files]);
    if (testsCode) return testsCode;
    return snapshotMatches() ? 0 : changedSincePlanning();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.exitCode = main(process.argv.slice(2));
}
