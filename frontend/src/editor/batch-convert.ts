// @ts-check
// batch-convert.js：批量转换队列（docs/unfinished-plans/batch-convert-queue.md）。
//
// 结构：上半部是**队列纯函数**（planBatchItems 预检 / createBatchJob / advanceJob / retryItems /
// jobStats / outputNameFor，表驱动测试锁「编排 + 命名 + 护栏」；转换正确性由 formats.test.mjs 锁）；
// 下半部是 createBatchConvert(deps) 工厂——队列对话框（overlay-stack modal）。
//
// 关键口径（方案 §1.1 / §3.3）：
//   · 转换引擎复用 formats.js 的 parse / stringify（convertTargetDriver 与 CLI --convert 同源）；
//     不碰 CLI 隐藏窗口链路、不进 Worker（Papa / JSON.stringify 级同步 CPU 活，串行 + 让出）；
//   · 永远写副本（与 CLI --convert 语义一致），不回写原文件；
//   · 大小护栏对齐 Go 侧 app_core.go 的 largeFileBytes / maxFileBytes（10MB / 100MB）；
//   · 同名冲突默认跳过（批量误覆盖不可逆）、「覆盖」需显式勾选——比 CLI --force 更保守。
//
// deps 全部 getter 惰性：backend / flash / baseNameOf。

import {formats, pluginFormats, detectFormat, convertTargetDriver} from '../core/formats.js';
import {overlayStack} from '../core/overlay-stack.ts';
import {createSelect, createSwitch} from '../core/form-controls.js';
import {iconSvg} from '../core/icons.ts';

/** 大文件预检阈值（>此值默认跳过，可勾选强制）——对齐 Go largeFileBytes。 */
export const LARGE_FILE_BYTES = 10 * 1024 * 1024;
/** 硬上限（>此值直接排除）——对齐 Go maxFileBytes，也是 OpenFile 的红线。 */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;

/** 批量目标格式清单（顺序即下拉顺序）。 */
export const BATCH_TARGETS = ['json', 'yaml', 'toml', 'jsonl', 'csv', 'xml'];

const TARGET_LABELS: Record<string, string> = {json: 'JSON', yaml: 'YAML', toml: 'TOML', jsonl: 'JSONL', csv: 'CSV', xml: 'XML'};

const TARGET_EXT: Record<string, string> = {json: '.json', yaml: '.yaml', toml: '.toml', jsonl: '.jsonl', csv: '.csv', xml: '.xml'};

type BatchItem = { path: string; dest: string; status: 'pending' | 'ok' | 'error' | 'skipped'; reason?: string; error?: string | null; output?: string | null; };
type BatchJob = { items: BatchItem[]; running: boolean; };

/** @param {unknown} e */
function errorMessage(e: unknown) {
    return e instanceof Error ? e.message : String(e);
}

/**
 * 输出路径：同目录同名换扩展名；outDir 给定时落到 outDir（--out 语义，方案 §3.1）。
 * @param {string} path
 * @param {string} targetExt 目标扩展名（含点）
 * @param {string} [outDir] 可选输出目录
 * @returns {string}
 */
export function outputNameFor(path: string, targetExt: string, outDir?: string): string {
    const norm = String(path || '').replace(/\\/g, '/');
    const slash = norm.lastIndexOf('/');
    const base = (slash >= 0 ? norm.slice(slash + 1) : norm).replace(/\.[^.]+$/, '') || 'converted';
    if (outDir) {
        return String(outDir).replace(/[\\/]+$/, '') + '/' + base + targetExt;
    }
    return (slash >= 0 ? norm.slice(0, slash + 1) : '') + base + targetExt;
}

/**
 * 单文件源格式判定：扩展名 → 格式 id（未知扩展返回 null）。
 * @param {string} path
 * @returns {string|null}
 */
export function sourceFormatIdOf(path: string): string | null {
    const name = String(path || '').split(/[\\/]/).pop() || '';
    const detected = detectFormat(name, '') as any;
    return detected && typeof detected.parse === 'function' ? detected.id : null;
}

/**
 * 队列预检：目标格式支持性 + 大小护栏 + 冲突标记（方案 §3.1 / §3.3）。
 * @param {Array<{path: string, size?: number}>} entries 文件清单（不含目录）
 * @param {string} targetId 目标格式 id
 * @param {{forceLarge?: boolean, overwrite?: boolean, outDir?: string,
 *          exists?: (path: string) => boolean}} [opts]
 * @returns {{items: BatchItem[], excluded: number}}
 *          excluded = 因超过 MAX_FILE_BYTES 直接排除的数量（不进清单）
 */
export function planBatchItems(entries: Array<{ path: string; size?: number; }>, targetId: string, opts: { forceLarge?: boolean; overwrite?: boolean; outDir?: string; exists?: (path: string) => boolean; } = {}): { items: BatchItem[]; excluded: number; } {
    const targetExt = TARGET_EXT[targetId] || ('.' + targetId);
    const exists = typeof opts.exists === 'function' ? opts.exists : null;
    
    const items: Array<{ path: string; dest: string; status: 'pending' | 'skipped'; reason?: string; error?: null; output?: null; }> = [];
    let excluded = 0;
    for (const entry of entries || []) {
        const path = String(entry && entry.path || '');
        if (!path) continue;
        const size = Number(entry.size) || 0;
        if (size > MAX_FILE_BYTES) {
            excluded++;
            continue;
        }
        const sourceId = sourceFormatIdOf(path);
        const dest = outputNameFor(path, targetExt, opts.outDir);
        if (!sourceId) {
            items.push({path, dest, status: 'skipped', reason: '不支持的源格式', error: null, output: null});
            continue;
        }
        // 源即目标且同路径：dest === 源文件，转换会覆盖源本身（格式重排不可逆）——跳过
        if (sourceId === targetId && dest === String(path).replace(/\\/g, '/')) {
            items.push({path, dest, status: 'skipped', reason: '源即目标格式且同路径（会覆盖源文件）', error: null, output: null});
            continue;
        }
        try {
            convertTargetDriver(targetId); // 目标格式有效性（与运行期同一解析入口）
        } catch (e) {
            items.push({path, dest, status: 'skipped', reason: errorMessage(e) || '目标格式无效', error: null, output: null});
            continue;
        }
        // 目标支持性按「源能 parse（detectFormat 已保证）+ 目标能 stringify（convertTargetDriver 已保证）」判定；
        // 单文件转换矩阵的细分限制（如 xml→csv）不在批量层复制——运行期单条报错、不中断队列。
        if (size > LARGE_FILE_BYTES && !opts.forceLarge) {
            items.push({path, dest, status: 'skipped', reason: '大文件（默认跳过，可勾选强制）', error: null, output: null});
            continue;
        }
        if (exists && exists(dest) && !opts.overwrite) {
            items.push({path, dest, status: 'skipped', reason: '输出已存在（跳过，可勾选覆盖）', error: null, output: null});
            continue;
        }
        items.push({path, dest, status: 'pending', reason: '', error: null, output: null});
    }
    return {items, excluded};
}

/**
 * 建队列（不可变拷贝入列）。
 * @param {BatchItem[]} items
 * @returns {BatchJob}
 */
export function createBatchJob(items: BatchItem[]): BatchJob {
    return {
        items: (items || []).map((item) => ({...item})),
        running: false,
    };
}

/**
 * 单条结果落账（不可变更新）。result: {ok: true, output} | {ok: false, error}。
 * @param {BatchJob} job
 * @param {string} path
 * @param {{ok: boolean, output?: string, error?: string}} result
 * @returns {BatchJob}
 */
export function advanceJob(job: BatchJob, path: string, result: { ok: boolean; output?: string; error?: string; }): BatchJob {
    return {
        ...job,
        items: job.items.map((item) => item.path === path
            ? (result.ok
                ? {...item, status: 'ok', output: result.output || '', error: null}
                : {...item, status: 'error', error: result.error || '转换失败'})
            : item),
    };
}

/**
 * 失败重试：仅把 error 项重置回 pending（skipped 不动）。
 * @param {BatchJob} job
 * @returns {BatchJob}
 */
export function retryItems(job: BatchJob): BatchJob {
    return {
        ...job,
        items: job.items.map((item) => item.status === 'error'
            ? {...item, status: 'pending', error: null}
            : item),
    };
}

/**
 * 运行期跳过落账（写盘前的存在检查发现输出已存在且未勾覆盖，审查 P1）。
 * @param {BatchJob} job
 * @param {string} path
 * @param {string} reason
 * @returns {BatchJob}
 */
export function skipJob(job: BatchJob, path: string, reason: string): BatchJob {
    return {
        ...job,
        items: job.items.map((item) => item.path === path
            ? {...item, status: 'skipped', reason}
            : item),
    };
}

/**
 * 计数汇总（进度条与「成功 / 失败 / 跳过」角标共用）。
 * @param {BatchJob} job
 * @returns {{ok: number, error: number, skipped: number, pending: number}}
 */
export function jobStats(job: BatchJob): { ok: number; error: number; skipped: number; pending: number; } {
    const stats = {ok: 0, error: 0, skipped: 0, pending: 0};
    for (const item of job.items) {
        const key =  (item.status) as (keyof typeof stats);
        if (stats[key] !== undefined) stats[key]++;
    }
    return stats;
}

/**
 * 批量转换对话框工厂。
 * @param {{
 *   get backend(): any,
 *   get flash(): function,
 *   get baseNameOf(): function,
 * }} deps
 */
export function createBatchConvert(deps: { get backend(): any; get flash(): Function; get baseNameOf(): Function; }) {

    function openBatchConvertDialog() {
        const state =  ({
            files: [],            // [{path, size}]
            recursive: false,
            targetId: 'json',
            outDir: '',
            overwrite: false,
            forceLarge: false,
            job: null,            // createBatchJob 产物
            running: false,
        }) as ({ files: Array<{ path: string; size: number; }>; recursive: boolean; targetId: string; outDir: string; overwrite: boolean; forceLarge: boolean; job: BatchJob | null; running: boolean; });

        let disposed = false;
        const root = document.createElement('div');
        root.className = 'dialog batch-convert-dlg';
        root.setAttribute('role', 'dialog');
        root.setAttribute('aria-label', '批量转换');
        // 标准 .dialog 外壳：头部命中 createDialogDrag 的 .dialog-head 规则（可拖动）
        const head = document.createElement('div');
        head.className = 'dialog-head';
        const headMain = document.createElement('div');
        headMain.className = 'dialog-head-main';
        const headIcon = document.createElement('span');
        headIcon.className = 'dialog-icon';
        headIcon.innerHTML = iconSvg('swap-side', 16);
        headMain.append(headIcon, Object.assign(document.createElement('span'), {
            className: 'dialog-title', textContent: '批量转换（输出为副本）',
        }));
        const headClose = document.createElement('button');
        headClose.type = 'button';
        headClose.className = 'dialog-close';
        headClose.setAttribute('aria-label', '关闭');
        headClose.innerHTML = iconSvg('close', 10);
        headClose.addEventListener('click', () => closeDialog());
        head.append(headMain, headClose);
        root.appendChild(head);

        const body = document.createElement('div');
        body.className = 'dialog-body';

        // —— 来源 ——
        body.appendChild(Object.assign(document.createElement('div'), {
            className: 'batch-convert-sec', textContent: '来源',
        }));
        const sourceRow = document.createElement('div');
        sourceRow.className = 'batch-convert-row';
        const dirBtn = document.createElement('button');
        dirBtn.className = 'dlg-btn';
        dirBtn.type = 'button';
        dirBtn.textContent = '选择目录…';
        const filesBtn = document.createElement('button');
        filesBtn.className = 'dlg-btn';
        filesBtn.type = 'button';
        filesBtn.textContent = '选择文件…';
        const recursiveSwitch = createSwitch({label: '含子目录', checked: false});
        const sourceCount = document.createElement('span');
        sourceCount.className = 'batch-convert-count';
        sourceCount.textContent = '未选择来源';
        sourceRow.append(dirBtn, filesBtn, recursiveSwitch.element, sourceCount);
        body.appendChild(sourceRow);

        // —— 目标 ——
        body.appendChild(Object.assign(document.createElement('div'), {
            className: 'batch-convert-sec', textContent: '目标',
        }));
        const targetRow = document.createElement('div');
        targetRow.className = 'batch-convert-row';
        targetRow.appendChild(Object.assign(document.createElement('span'), {
            className: 'batch-convert-label', textContent: '目标格式',
        }));
        const targetSelect = createSelect({options: BATCH_TARGETS.map((id) => ({value: id, label: TARGET_LABELS[id] || id}))});
        const outDirBtn = document.createElement('button');
        outDirBtn.className = 'dlg-btn';
        outDirBtn.type = 'button';
        outDirBtn.textContent = '输出到各文件同目录';
        const overwriteSwitch = createSwitch({label: '覆盖已存在', checked: false});
        const largeSwitch = createSwitch({label: '含 >10MB 大文件', checked: false});
        targetRow.append(targetSelect.element, outDirBtn, overwriteSwitch.element, largeSwitch.element);
        body.appendChild(targetRow);

        // —— 进度（总览在明细之上）——
        const progressRow = document.createElement('div');
        progressRow.className = 'batch-convert-progress-row';
        const progressOuter = document.createElement('div');
        progressOuter.className = 'batch-convert-progress';
        const progressInner = document.createElement('div');
        progressInner.className = 'batch-convert-progress-inner';
        progressInner.style.width = '0%';
        progressOuter.appendChild(progressInner);
        const statsEl = document.createElement('span');
        statsEl.className = 'batch-convert-count';
        progressRow.append(progressOuter, statsEl);
        body.appendChild(progressRow);

        // —— 队列清单 ——
        body.appendChild(Object.assign(document.createElement('div'), {
            className: 'batch-convert-sec', textContent: '队列',
        }));
        const list = document.createElement('div');
        list.className = 'batch-convert-list';
        list.textContent = '先选择目录或文件。';
        body.appendChild(list);
        root.appendChild(body);

        const foot = document.createElement('div');
        foot.className = 'dialog-footer batch-convert-foot';
        const startBtn = document.createElement('button');
        startBtn.className = 'dlg-btn primary';
        startBtn.type = 'button';
        startBtn.textContent = '开始转换';
        startBtn.disabled = true;
        const retryBtn = document.createElement('button');
        retryBtn.className = 'dlg-btn';
        retryBtn.type = 'button';
        retryBtn.textContent = '重试失败';
        retryBtn.disabled = true;
        const closeBtn = document.createElement('button');
        closeBtn.className = 'dlg-btn';
        closeBtn.type = 'button';
        closeBtn.textContent = '关闭';
        closeBtn.addEventListener('click', () => {
            if (state.running) {
                deps.flash('转换进行中，等当前文件结束后再关闭', true);
                return;
            }
            closeDialog();
        });
        foot.append(closeBtn, retryBtn, startBtn);
        root.appendChild(foot);

        // 弹层硬规范：进 overlay-stack + 自挂 DOM。overlay-stack 只管 z-index 与栈序，
        // el 的挂载 / 拆除是调用方职责（照 http-page openPageDialog 先例：
        // 先 root.remove() 自拆 DOM，再 handle.dispose() 出栈；Esc 路径经 onClose 同收口）
        const handle = overlayStack.open({
            id: 'batch-convert-dialog',
            kind: 'modal',
            el: root,
            onClose: () => {
                if (state.running) {
                    // 运行期不关：false = 本层让路（Esc 透传下层），但对话框保持打开；
                    // 这里没有下层浮层，实际效果是 Esc 无操作
                    return false;
                }
                closeDialog();
                return true;
            },
        });
        document.body.appendChild(root);

        function closeDialog() {
            disposed = true;
            root.remove();
            handle.dispose();
        }

        const backend = () => deps.backend;
        /** @param {string} name */
        const has = (name: string) => !!(deps.backend && deps.backend[name]);

        // ---- 文件收集 ----
        async function chooseFiles() {
            if (!has('OpenFilesDialog')) return;
            try {
                const paths = await backend().OpenFilesDialog();
                
                const list: Array<{ path: string; size: number; }> = (Array.isArray(paths) ? paths : [])
                    .filter((p) => p && !String(p).endsWith('/') && !String(p).endsWith('\\'))
                    .map((p) => ({path: String(p), size: 0}));
                // 文件对话框不回大小：逐个 stat 回填，否则 10MB/100MB 两道预检形同虚设（审查 P2）
                if (has('GetFileStat')) {
                    await Promise.all(list.map(async (item) => {
                        try {
                            const stat = await backend().GetFileStat(item.path);
                            if (stat && !stat.isDir) item.size = Number(stat.size) || 0;
                        } catch (e) {
                            // 单个 stat 失败按 size=0 处理：护栏缺口由运行期 OpenFile 报错兜底
                        }
                    }));
                }
                setFiles(list);
            } catch (e) {
                deps.flash('选择文件失败：' + errorMessage(e), true);
            }
        }

        async function chooseDirectory() {
            if (!has('OpenFolderDialog')) return;
            
            let dir: string = '';
            try {
                dir = await backend().OpenFolderDialog();
            } catch (e) {
                return;
            }
            if (!dir) return;
            try {
                
                const files: Array<{ path: string; size: number; }> = [];
                if (state.recursive && has('ReadDirTree')) {
                    const tree = await backend().ReadDirTree(dir, 8);
                    walkTree(tree && tree.root, '', files);
                } else if (has('ReadDir')) {
                    const listing = await backend().ReadDir(dir, 10000);
                    for (const entry of ((listing && listing.entries) || [])) {
                        if (!entry.isDir) files.push({path: entry.path || (dir + '/' + entry.name), size: Number(entry.size) || 0});
                    }
                }
                setFiles(files);
            } catch (e) {
                deps.flash('读取目录失败：' + errorMessage(e), true);
            }
        }

        // ReadDirTree 节点不带 path：按父链拼出相对路径（root 本身不进清单）
        /**
         * @param {any} node
         * @param {string} parentPath
         * @param {Array<{path: string, size: number}>} out
         */
        function walkTree(node: any, parentPath: string, out: Array<{ path: string; size: number; }>) {
            for (const child of ((node && node.children) || [])) {
                const childPath = parentPath ? parentPath + '/' + child.name : child.name;
                if (child.isDir) walkTree(child, childPath, out);
                else out.push({path: childPath, size: Number(child.size) || 0});
            }
        }

        /**
         * @param {Array<{path: string, size: number}>} files
         */
        function setFiles(files: Array<{ path: string; size: number; }>) {
            state.files = files;
            sourceCount.textContent = files.length ? '已选 ' + files.length + ' 个文件' : '未选择来源';
            replan();
        }

        // ---- 计划与渲染 ----
        function replan() {
            if (state.running) return;
            if (!state.files.length) {
                state.job = null;
                renderList();
                updateControls();
                return;
            }
            const {items, excluded} = planBatchItems(state.files, state.targetId, {
                forceLarge: state.forceLarge,
                overwrite: state.overwrite,
                outDir: state.outDir,
            });
            state.job = createBatchJob(items);
            if (excluded) deps.flash(excluded + ' 个文件超过 100 MB 上限，已排除');
            renderList();
            updateControls();
        }

        function renderList() {
            list.textContent = '';
            if (!state.job || !state.job.items.length) {
                list.textContent = state.files.length ? '（没有可转换的文件）' : '先选择目录或文件。';
                return;
            }
            for (const item of state.job.items) {
                const row = document.createElement('div');
                row.className = 'batch-convert-item status-' + item.status;
                const name = document.createElement('span');
                name.className = 'batch-convert-item-name';
                name.textContent = item.path;
                name.title = item.path;
                const status = document.createElement('span');
                status.className = 'batch-convert-item-status';
                status.textContent = item.status === 'ok'
                    ? '✓ ' + (item.output ? '已写出' : '')
                    : (item.status === 'error' ? '✗ ' + (item.error || '失败')
                        : (item.status === 'skipped' ? '— ' + (item.reason || '跳过') : '待转换'));
                row.append(name, status);
                list.appendChild(row);
            }
        }

        function updateControls() {
            const stats = state.job ? jobStats(state.job) : {ok: 0, error: 0, skipped: 0, pending: 0};
            statsEl.textContent = state.job
                ? `成功 ${stats.ok} / 失败 ${stats.error} / 跳过 ${stats.skipped}`
                : '';
            const total = state.job ? state.job.items.length : 0;
            progressInner.style.width = total ? Math.round(((stats.ok + stats.error + stats.skipped) / total) * 100) + '%' : '0%';
            startBtn.disabled = state.running || !state.job || !stats.pending;
            startBtn.textContent = state.running ? '转换中…' : '开始转换';
            retryBtn.disabled = state.running || !state.job || !stats.error;
        }

        // ---- 执行 ----
        async function runQueue() {
            if (!state.job || state.running) return;
            let target;
            try {
                target = convertTargetDriver(state.targetId);
            } catch (e) {
                deps.flash(errorMessage(e) || '目标格式无效', true);
                return;
            }
            state.running = true;
            state.job = {...state.job, running: true};
            updateControls();
            try {
                for (const item of state.job.items) {
                    if (item.status !== 'pending' || disposed) break;
                    let result;
                    try {
                        result = await convertOne(item, target);
                    } catch (e) {
                        result = {ok: false, error: errorMessage(e)};
                    }
                    if (result.skip) {
                        state.job = skipJob(state.job, item.path, result.reason || '已跳过');
                    } else {
                        state.job = advanceJob(state.job, item.path, result);
                    }
                    renderList();
                    updateControls();
                    // 逐条让出渲染（方案 §3.3：同步 CPU 活，串行 + yield）
                    await new Promise((resolve) => setTimeout(resolve, 0));
                }
            } finally {
                state.running = false;
                if (state.job) state.job = {...state.job, running: false};
                updateControls();
                const stats = jobStats(state.job);
                if (!disposed) {
                    deps.flash(`批量转换完成：成功 ${stats.ok}，失败 ${stats.error}，跳过 ${stats.skipped}` +
                        (stats.error ? '（可「重试失败」）' : ''));
                }
            }
        }

        /**
         * @param {BatchItem} item
         * @param {any} target convertTargetDriver 产物（parse / stringify 双全）
         * @returns {Promise<{ok: boolean, output?: string, error?: string, skip?: boolean, reason?: string}>}
         */
        async function convertOne(item: BatchItem, target: any): Promise<{ ok: boolean; output?: string; error?: string; skip?: boolean; reason?: string; }> {
            if (!has('OpenFile') || !has('SaveFile')) throw new Error('当前后端不支持批量转换');
            // 写盘前的存在检查（审查 P1：SaveFile 无条件覆盖，预检的「同名跳过」承诺必须在这里兑现）
            if (!state.overwrite && has('GetFileStat')) {
                let stat = null;
                try {
                    stat = await backend().GetFileStat(item.dest);
                } catch (e) {
                    stat = null; // 目标不存在（Go 报错路径）→ 视为可写
                }
                if (stat && !stat.isDir) {
                    return {ok: false, skip: true, reason: '输出已存在（未勾覆盖）'};
                }
            }
            const file = await backend().OpenFile(item.path, 'auto');
            if (!file || file.isDir || file.binary) throw new Error('无法读取文件'); // binary 对齐 CLI 同链路检查
            const source = detectFormat(String(file.name || item.path), '') as any;
            if (!source || typeof source.parse !== 'function') throw new Error('不支持的源格式');
            const value = source.parse(String(file.content ?? ''));
            const out = target.stringify(value);
            await backend().SaveFile(item.dest, out, '', false, 'utf-8');
            return {ok: true, output: item.dest};
        }

        dirBtn.addEventListener('click', chooseDirectory);
        filesBtn.addEventListener('click', chooseFiles);
        recursiveSwitch.control.addEventListener('change', () => {
            state.recursive = recursiveSwitch.control.checked;
        });
        targetSelect.control.addEventListener('change', () => {
            state.targetId = targetSelect.control.value;
            replan();
        });
        overwriteSwitch.control.addEventListener('change', () => {
            state.overwrite = overwriteSwitch.control.checked;
            replan();
        });
        largeSwitch.control.addEventListener('change', () => {
            state.forceLarge = largeSwitch.control.checked;
            replan();
        });
        outDirBtn.addEventListener('click', async () => {
            if (!has('OpenFolderDialog')) return;
            let dir = '';
            try {
                dir = await backend().OpenFolderDialog();
            } catch (e) {
                return;
            }
            if (!dir) {
                state.outDir = '';
                outDirBtn.textContent = '输出到各文件同目录';
            } else {
                state.outDir = dir;
                outDirBtn.textContent = '输出：' + deps.baseNameOf(dir);
            }
            replan();
        });
        startBtn.addEventListener('click', runQueue);
        retryBtn.addEventListener('click', () => {
            if (!state.job) return;
            state.job = retryItems(state.job);
            renderList();
            updateControls();
            runQueue();
        });

        renderList();
        updateControls();
    }

    return {openBatchConvertDialog};
}
