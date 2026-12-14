// No editable snapshot: both versions are parsed by the same scanner. Changed
// files are sufficient because keys include the path; renames are additions.
import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {regressions, scanUi, type Finding, type NativePermit} from '../test/_helpers/ui-scan.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
function git(...args: string[]) {
    return execFileSync('git', args, {cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true});
}

export function baseRef(env = process.env) {
    if (env.CI && env.UI_BASE_REF === 'HEAD') throw Error('UI_BASE_REF cannot be HEAD in CI');
    if (env.UI_BASE_REF) return env.UI_BASE_REF;
    if (env.CI_MERGE_REQUEST_DIFF_BASE_SHA) return env.CI_MERGE_REQUEST_DIFF_BASE_SHA;
    if (env.GITHUB_BASE_REF) return 'origin/' + env.GITHUB_BASE_REF;
    if (env.CI_COMMIT_BEFORE_SHA && !/^0+$/.test(env.CI_COMMIT_BEFORE_SHA)) return env.CI_COMMIT_BEFORE_SHA;
    if (env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_EVENT_PATH) {
        const previous = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).before;
        if (previous && !/^0+$/.test(previous)) return previous;
    }
    if (env.CI) throw Error('UI guard: supply UI_BASE_REF and fetch the merge base (no CI fallback to HEAD)');
    return 'HEAD';
}

export function checkUi(all = false, ref = baseRef()) {
    if (!ref || ref.startsWith('-')) throw Error('invalid UI_BASE_REF');
    const hash = git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim();
    const base = git('merge-base', 'HEAD', hash).trim();
    const prefix = git('rev-parse', '--show-prefix').trim();
    const paths = ['src', 'index.html'];
    const old = new Set(git('ls-tree', '-rz', '--name-only', base, '--', ...paths).split('\0'));
    const changed = new Set([
        ...git('diff', '--relative', '--no-renames', '--name-only', '-z', base, '--', ...paths).split('\0'),
        ...git('ls-files', '--others', '--exclude-standard', '-z', '--', ...paths).split('\0'),
    ]);
    const files = all ? new Set([...old, ...changed]) : changed;
    const fresh: Finding[] = [];
    let scanned = 0, before = 0, after = 0;
    const permitsFile = 'scripts/ui-native-permits.json';
    const permits: NativePermit[] = git('ls-tree', '--name-only', base, '--', permitsFile).trim()
        ? JSON.parse(git('show', base + ':' + prefix + permitsFile)) : [];
    // Editing the exceptions in the same PR cannot authorize its own additions.
    // Deletions take effect immediately. New permits require separate review.
    const live: NativePermit[] = existsSync(join(root, permitsFile))
        ? JSON.parse(readFileSync(join(root, permitsFile), 'utf8')) : [];
    const reviewed = permits.filter(p => live.some(item => JSON.stringify(p) === JSON.stringify(item)));
    for (const file of files) {
        if (!/\.(?:[cm]?[jt]sx?|html)$/.test(file) || file.endsWith('.d.ts')) continue;
        const previous = old.has(file) ? scanUi(file, git('show', base + ':' + prefix + file)) : [];
        const current = existsSync(join(root, file)) ? scanUi(file, readFileSync(join(root, file), 'utf8')) : [];
        scanned++;
        before += previous.length; after += current.length;
        fresh.push(...regressions(previous, current, reviewed.filter(p => p.file === file)));
    }
    const summary = 'UI 基点 ' + base.slice(0, 10) + ' · 扫描 ' + scanned + ' 个文件 · 旧债 ' +
        before + ' → ' + after + ' · 新增 ' + fresh.length;
    return {base, scanned, fresh, before, after, summary};
}

export function enforceUi() {
    const {summary, fresh} = checkUi(process.argv.includes('--all'));
    console.log(summary);
    if (fresh.length) throw Error('请改用 core/ui/public.ts：\n' + fresh.slice(0, 35)
        .map(f => f.file + ':' + f.line + ' ' + f.owner + ' [' + f.rule + '] ' + f.digest).join('\n'));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) enforceUi();
