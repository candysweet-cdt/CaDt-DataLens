// ai-worktree-paths.ts：AI 隔离工作区（worktree）的路径解析——隔离区真实位置、
// 模型可见前缀与归属判定。纯函数为主，末尾一个宿主确认用的异步解析器。
//
// 为什么要这一层（工作区数据外置，方案 docs/finished-plans/multi-root-workspace.md §2.5）：
// 隔离区原本固定建在 <主根>/.cadt/worktree/<slug>。工作区数据改存应用数据目录后，
// 同一份子目录布局搬到了 <数据根>/worktree/<slug>（数据根 = <应用数据>/workspaces/ws-<id>/.cadt），
// 隔离区因此落在主根之外——「相对范围根=主根」这条老约定不再成立。
//
// 三条硬约束（都在本模块里落成判定，不靠调用方自觉）：
//   ① 存放位置由宿主签发（workspaceDataRoot / workspaceDataRootForWrite），前端不猜、
//      不回落项目目录——解析失败即抛错（fail-closed）。
//   ② 归属判定同时认可能的位置：宿主登记的真实位置、数据根下的位置、旧的项目内位置
//      （历史隔离区——旧会话要能恢复）。
//   ③ 任何拼接都要防越界：隔离区名只认 slug 白名单，拼出来的路径必须落在数据根之下。
//
// 依赖方向：ai（域）→ core（纯基础），不 import main.ts、不读宿主状态、不碰 DOM。

import {fsPathContains, relativeToFsRoot, toPosixPath} from '../../core/path-key.ts';
import {
    workspaceDataRoot,
    workspaceDataRootForWrite,
    workspaceDataRootState,
} from '../../core/workspace/workspace-profile-path.ts';

/** 数据根下的隔离区目录名：两种存放位置共用同一子目录布局（<数据根>/worktree/<slug>）。 */
export const WORKTREE_DATA_DIR_NAME = 'worktree';

/** 项目模式（历史位置）隔离区在主根下的相对目录。旧登记仍按它识别。 */
export const WORKTREE_PROJECT_REL_DIR = '.cadt/worktree';

/** 隔离区存放位置：project = 数据根在主根内（<主根>/.cadt）；app = 数据根在应用数据目录。 */
export type IsolationLocation = 'project' | 'app';

/** 一次隔离区布局解析的结果。ok=false 表示没有可用的数据根（调用方按受限处理）。 */
export type IsolationLayout = {
    location: IsolationLocation;
    /** 工作区数据根（<主根>/.cadt 或 <应用数据>/workspaces/ws-<id>/.cadt）。 */
    dataRoot: string;
    /** 隔离区父目录（<数据根>/worktree）。 */
    dir: string;
    ok: boolean;
};

/**
 * 隔离区名（slug）白名单：与 Go 侧 gitinfo.worktreeSlugRe 同口径。
 * 它同时是路径名与分支段的安全边界——非法名一律拒绝拼路径（防越界 / 防路径穿越）。
 */
export function worktreeSlugValid(name: any): boolean {
    const text = String(name == null ? '' : name).trim();
    return /^[a-z0-9][a-z0-9-]{0,63}$/.test(text);
}

/** 路径归一：转正斜杠、去尾分隔符（比较口径与 core/path-key 的 legacyPathKey 一致）。 */
export function normalizeIsolationPath(value: any): string {
    return toPosixPath(value == null ? '' : value).replace(/\/+$/, '');
}

/** 隔离区在数据根下的父目录（<数据根>/worktree）；数据根为空时返回空串。 */
export function worktreeDirUnderDataRoot(dataRoot: any): string {
    const dir = normalizeIsolationPath(dataRoot);
    return dir ? dir + '/' + WORKTREE_DATA_DIR_NAME : '';
}

/** 隔离区在数据根下的绝对路径（<数据根>/worktree/<slug>）；slug 非法时返回空串。 */
export function worktreePathUnderDataRoot(dataRoot: any, name: any): string {
    if (!worktreeSlugValid(name)) return '';
    const dir = worktreeDirUnderDataRoot(dataRoot);
    return dir ? dir + '/' + String(name).trim() : '';
}

/** 隔离区在主根下的绝对路径（<主根>/.cadt/worktree/<slug>，历史位置）；slug 非法时返回空串。 */
export function worktreePathUnderProject(root: any, name: any): string {
    if (!worktreeSlugValid(name)) return '';
    const base = normalizeIsolationPath(root);
    return base ? base + '/' + WORKTREE_PROJECT_REL_DIR + '/' + String(name).trim() : '';
}

/**
 * 隔离区的候选绝对路径（去重、保序）：
 *   ① 宿主登记的真实位置（wt.path，权威——Git 登记的 worktree 路径必须指向它）；
 *   ② 数据根下的位置（外置模式的真实位置）；
 *   ③ 旧的项目内位置（历史隔离区——旧会话要能恢复，否则恢复不到）。
 */
export function isolationPathCandidates(input: {root?: any; dataRoot?: any; name?: any; path?: any}): string[] {
    const out: string[] = [];
    const push = (value: any) => {
        const p = normalizeIsolationPath(value);
        if (!p) return;
        if (out.some((item) => item.toLowerCase() === p.toLowerCase())) return;
        out.push(p);
    };
    push(input?.path);
    push(worktreePathUnderDataRoot(input?.dataRoot, input?.name));
    push(worktreePathUnderProject(input?.root, input?.name));
    return out;
}

/** path 是否落在任一候选隔离区之内（目录树语义：目录本身与子树都算）。 */
export function isIsolationPath(candidates: readonly string[], path: any): boolean {
    const target = normalizeIsolationPath(path);
    if (!target) return false;
    return (candidates || []).some((dir) => fsPathContains(dir, target));
}

/**
 * 模型可见的隔离区前缀（写文件、跑命令都用它）。
 * 隔离区在范围根内 → 相对路径（.cadt/worktree/<slug>，与旧行为逐字一致）；
 * 隔离区在范围根外（外置模式）→ 绝对路径——相对范围根的写法会落到主根，那就白隔离了。
 */
export function isolationWritePrefix(input: {
    root?: any; name?: any; path?: any; dataRoot?: any; location?: IsolationLocation | string;
}): string {
    const name = String(input?.name == null ? '' : input.name).trim();
    const logical = WORKTREE_PROJECT_REL_DIR + '/' + name;
    const root = normalizeIsolationPath(input?.root);
    // 宿主登记的真实位置优先；没有登记时按存放位置推（外置 → 数据根；项目 → 主根内）。
    let target = normalizeIsolationPath(input?.path);
    if (!target) {
        target = input?.location === 'app'
            ? worktreePathUnderDataRoot(input?.dataRoot, name)
            : worktreePathUnderProject(root, name);
    }
    if (!target) return logical;
    if (root) {
        const inside = relativeToFsRoot(root, target);
        if (inside) return inside;
    }
    return target;
}

/**
 * 隔离区的预期绝对路径（宿主签发的数据根为准）：
 *   · 外置模式（app）：<数据根>/worktree/<slug>
 *   · 项目模式（project）：<主根>/.cadt/worktree/<slug>（同一子目录布局，只是数据根在主根内）
 * strict=true 时只认当前存放位置该在的地方（**新建**用：外置模式绝不允许再在主根里长出 .cadt）；
 * 宽松模式两种位置都认（**丢弃 / 恢复**用：历史隔离区要能收尾）。
 */
export function expectedIsolationPaths(layout: any, root: any, name: any, opts?: {strict?: boolean}): string[] {
    const out: string[] = [];
    const push = (value: any) => {
        const p = normalizeIsolationPath(value);
        if (!p) return;
        if (out.some((item) => item.toLowerCase() === p.toLowerCase())) return;
        out.push(p);
    };
    push(worktreePathUnderDataRoot(layout && layout.dataRoot, name));
    if (!(opts && opts.strict) || !layout || layout.location !== 'app') {
        push(worktreePathUnderProject(root, name));
    }
    return out;
}

/** 宿主返回的隔离区路径是否落在预期位置内（位置校验的判据；strict 见 expectedIsolationPaths）。 */
export function isolationLocationOk(layout: any, root: any, name: any, path: any, opts?: {strict?: boolean}): boolean {
    const actual = normalizeIsolationPath(path);
    if (!actual) return false;
    const expected = expectedIsolationPaths(layout, root, name, opts);
    if (!expected.length) return false;
    const key = actual.toLowerCase();
    return expected.some((item) => item.toLowerCase() === key);
}

/**
 * 隔离区路径解析：把「指向隔离区的写法」归到**真实位置**。
 * 认两种写法：
 *   ① 逻辑前缀 .cadt/worktree/<slug>[/…]（旧写法；外置模式下它不再落在主根里，
 *      但作为逻辑名继续可用——工具据此知道该落到数据根下的哪个目录）；
 *   ② 宿主登记的真实绝对路径（外置模式下模型拿到的那串）。
 * 不属于隔离区的路径返回空串（调用方继续走常规解析）。
 */
export function isolationPathOf(wt: {name?: string; path?: string} | null | undefined, input: any): string {
    if (!wt || !wt.name || !wt.path) return '';
    const real = normalizeIsolationPath(wt.path);
    if (!real) return '';
    const text = String(input == null ? '' : input).trim();
    if (!text) return '';
    const posix = text.replace(/\\/g, '/');
    const logical = (WORKTREE_PROJECT_REL_DIR + '/' + String(wt.name).trim()).toLowerCase();
    const lower = posix.toLowerCase();
    if (lower === logical || lower.startsWith(logical + '/')) {
        const rest = posix.slice(logical.length).replace(/^\/+/, '');
        return rest ? real + '/' + rest : real;
    }
    const abs = normalizeIsolationPath(text);
    const realKey = real.toLowerCase();
    const absKey = abs.toLowerCase();
    if (absKey && (absKey === realKey || absKey.startsWith(realKey + '/'))) return abs;
    return '';
}

/**
 * 解析工作区的隔离区布局。数据根必须由宿主签发：
 *   · forWrite=true（写路径：建隔离区、丢弃）走 workspaceDataRootForWrite——确认不了就抛错，
 *     绝不回落项目目录（那会在主根里重新长出 .cadt）。
 *   · 读路径走 workspaceDataRoot（同样会抛错，只是允许 30 秒内的缓存命中）。
 * 宿主没有 WorkspaceDataRoots 绑定时（老宿主）只会是项目模式，位置仍按主根内算。
 */
export async function resolveIsolationLayout(
    backend: any,
    root: any,
    opts?: {forWrite?: boolean},
): Promise<IsolationLayout> {
    const workspace = normalizeIsolationPath(root);
    if (!workspace) return {location: 'project', dataRoot: '', dir: '', ok: false};
    const dataRoot = opts?.forWrite
        ? await workspaceDataRootForWrite(backend, workspace)
        : await workspaceDataRoot(backend, workspace);
    const state = workspaceDataRootState(workspace);
    const location: IsolationLocation = state === 'app' ? 'app' : 'project';
    const normalized = normalizeIsolationPath(dataRoot);
    return {location, dataRoot: normalized, dir: worktreeDirUnderDataRoot(normalized), ok: !!normalized};
}
