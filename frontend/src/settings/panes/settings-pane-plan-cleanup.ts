// settings-pane-plan-cleanup.js：设置 → 存储与清理 → 「计划文件（.cadt/plan）」区。
//
// 只处理本工作区 `.cadt/plan/plan-<会话 slug>.md`（计划模式正文），不碰仓库 `docs/*-plans/`
// 方案文档、不碰 `.cadt/tmp/`。流程固定为「扫描 → 逐项勾选 → 预览 → 确认删除」：
//   ① 扫描只读（Go 侧 StorageScanPlanFiles）+ 全局会话表（AISessionList，含 temp）分类；
//   ② 默认只勾「孤儿」，其余分类要用户自己勾（宁可少删，不可误删还在用的计划）；
//   ③ 删除按**文件名**交给 Go（它自拼路径 + 二次校验 mtime），进系统回收站；
//   ④ 删完让 AI 面板收尾：本窗口会话清 activePlan、全员写墓碑（防跨窗口补写复活）。
// 渲染照 settings-pane-wipeguard.js 的先例 append 到 storage pane，与主面板零耦合；
// 逻辑类全部由 main.js 经 deps 注入（settings 域不 import ai 域），纯函数在
// ai/core/plan-cleanup.js（有独立测试）。
import {createBadge} from '../../core/ui/badge.ts';
import {createCheckbox} from '../../core/ui/form-controls.ts';
import {el} from '../../core/dom.ts';
import {formatBytes} from '../../core/humanize.ts';
import {formatBackupTime, resolveDep} from './settings-pane-wipeguard.ts';
import type {ConfirmDialogFn} from '../../types/dialogs.d';

/** 分类 → 徽标色调。 */
const KIND_TONES: Record<string, 'accent' | 'success' | 'warn' | 'danger' | 'muted'> = {orphan: 'danger', temp: 'muted', pending: 'warn', stale: 'muted', active: 'success', invalid: 'muted'};

type PlanCleanupDeps = {
    planCleanup: unknown;
    backend: unknown;
    root: unknown;
    aiPanel: unknown;
    flash?: (msg: string, error?: boolean) => void;
    confirmAction?: ConfirmDialogFn;
    openVirtualDoc?: (name: string, text: string) => void;
};
export function createSettingsPanePlanCleanup(deps: PlanCleanupDeps) {
    // 四个纯函数经 deps 注入（main.js 组合根 import ai/core/plan-cleanup.js）
    const state = {
        entries:  ([]) as (any[]),
        selected:  (new Set()) as (Set<string>),
        scanned: false,
        busy: false,
        error: '',
        notice: '',
    };

    // deps 的形态约定（与 settings-pane-wipeguard 一致）：main.js 用 `get x() { return x }` 注入。
    // **值类**（backend / root / planCleanup / aiPanel）走 resolveDep；**函数类**
    // （flash / confirmAction / openVirtualDoc）本身就是函数，直接用——对函数类调 resolveDep
    // 会把它「无参调一次」：confirmAction 会变成打开关窗确认框（点确认直接 ForceClose 退出应用），
    // openVirtualDoc 会拿到 undefined 正文抛 length 错。
    function coreMod() { return resolveDep(deps.planCleanup, null); }
    function backendObj() { return resolveDep(deps.backend, null); }
    function rootVal() { return String(resolveDep(deps.root, '') || ''); }
    function depFn(name: keyof PlanCleanupDeps) {
        const value = deps[name];
        return typeof value === 'function' ? value : null;
    }
    function flashMsg(message: any, isError: any) {
        const fn = depFn('flash');
        if (fn) fn(message, isError === true);
    }

    function aiPanelObj() {
        const panel = resolveDep(deps.aiPanel, null);
        return panel && typeof panel === 'object' ? panel : null;
    }

    function paint() {
        const host = document.getElementById('plan-cleanup-section');
        if (!host) return;
        host.textContent = '';
        // 结构与 storage pane 的其它区块一致：set-card 卡片 + set-row 标题行 + 右侧控件 + 行列表
        const head = el('div', 'set-row');
        const main = el('div', 'set-main');
        main.appendChild(el('div', 'set-title', '计划文件（.cadt/plan）'));
        main.appendChild(el('div', 'set-desc',
            '本工作区的计划模式正文（每会话一份）。只处理 .cadt/plan/plan-<会话id>.md，不碰仓库 docs/*-plans/ 与 .cadt/tmp/。'
            + '删除进系统回收站，应用内不可撤销、可从回收站还原。'));
        head.appendChild(main);

        const selected = selectedEntries();
        const control = el('div', 'set-control');
        const selectable = selectableEntries();
        if (selectable.length) {
            const allChecked = selectable.every((entry: any) => state.selected.has(entry.name));
            const all = createCheckbox({
                label: '全选',
                checked: allChecked,
                title: '勾选 / 取消全部可清理的计划文件',
                onChange: (event: any) => {
                    const target =  (event.target) as (HTMLInputElement);
                    state.selected = target.checked
                        ? new Set(selectable.map((entry: any) => entry.name))
                        : new Set();
                    paint();
                },
            });
            control.appendChild(all.element);
        }
        const scanBtn = el('button', 'dlg-btn', state.busy ? '扫描中…' : (state.scanned ? '重新扫描' : '扫描过期计划')) as HTMLButtonElement;
        scanBtn.type = 'button';
        scanBtn.disabled = state.busy;
        scanBtn.addEventListener('click', () => { void scan(); });
        control.appendChild(scanBtn);
        const deleteBtn = el('button', 'dlg-btn' + (selected.length ? ' danger' : ''), deleteLabel(selected)) as HTMLButtonElement;
        deleteBtn.type = 'button';
        deleteBtn.disabled = state.busy || !selected.length;
        deleteBtn.addEventListener('click', () => requestDelete(selected));
        control.appendChild(deleteBtn);
        head.appendChild(control);
        host.appendChild(head);

        const hint = state.error || state.notice
            || (state.busy ? '正在处理…' : (state.scanned ? '' : '尚未扫描：点「扫描过期计划」列出本工作区的计划文件。'));
        if (hint) host.appendChild(el('div', 'set-desc', hint));

        if (!state.scanned) return;
        if (!state.entries.length) {
            host.appendChild(el('div', 'set-desc', '这个工作区没有计划文件。'));
            return;
        }
        const list = el('div', 'stg-rows');
        list.id = 'plan-cleanup-list';
        for (const entry of state.entries) list.appendChild(buildRow(entry));
        host.appendChild(list);
        host.appendChild(el('div', 'set-desc',
            '默认只勾「孤儿」（对应会话已不存在）；临时会话、未批准、在用、残留要自己勾。'
            + '「' + ttlDaysLabel() + ' 天未改」只是按 mtime 的提示，不代表可以删。'));
    }

    // 可勾选的条目：未识别文件名不参与（既不能预览也不能删）
    function selectableEntries() {
        return state.entries.filter((entry: any) => entry.kind !== 'invalid');
    }

    function ttlDaysLabel() {
        const core = coreMod();
        return String((core && core.PLAN_TTL_DAYS_DEFAULT) || 30);
    }

    function selectedEntries() {
        return state.entries.filter((entry: any) => state.selected.has(entry.name) && entry.kind !== 'invalid');
    }

    function deleteLabel(selected: any) {
        if (!selected.length) return '删除选中';
        const core = coreMod();
        if (!core) return '删除选中 ' + selected.length + ' 份';
        const totals = core.planCleanupTotals(state.entries, new Set(selected.map((e: any) => e.name)));
        return '删除选中 ' + totals.selectedCount + ' 份 · ' + formatBytes(totals.selectedBytes);
    }

    function buildRow(entry: any) {
        const row = el('div', 'stg-row' + (entry.kind === 'invalid' ? ' stg-row-empty' : ''));
        const main = el('div', 'stg-row-main');
        const title = el('span', 'stg-row-title', entry.title || entry.name);
        title.dataset.tip = entry.reason || entry.name;
        main.appendChild(title);
        const metaParts = [formatBackupTime(entry.mtimeMs), entry.kind === 'invalid' ? entry.name : '', entry.reason]
            .filter(Boolean);
        main.appendChild(el('span', 'stg-row-meta', metaParts.join(' · ')));
        const core = coreMod();
        const labels = (core && core.PLAN_KIND_LABELS) || {};
        main.appendChild(createBadge({text: labels[entry.kind] || entry.kind, tone: KIND_TONES[entry.kind] || 'muted'}));
        if (entry.expired) main.appendChild(createBadge({text: ttlDaysLabel() + ' 天未改', tone: 'muted'}));
        row.appendChild(main);
        row.appendChild(el('span', 'stg-row-size', formatBytes(entry.size)));

        const holder = el('div', 'stg-row-switch');
        if (entry.kind !== 'invalid') {
            const check = createCheckbox({
                checked: state.selected.has(entry.name),
                title: '勾选后计入「删除选中」',
                onChange: (event: any) => {
                    const target =  (event.target) as (HTMLInputElement);
                    if (target.checked) state.selected.add(entry.name);
                    else state.selected.delete(entry.name);
                    paint();
                },
            });
            holder.appendChild(check.element);
        }
        const previewBtn = el('button', 'stg-tile-open', '预览') as HTMLButtonElement;
        previewBtn.type = 'button';
        previewBtn.disabled = entry.kind === 'invalid';
        previewBtn.addEventListener('click', () => { void preview(entry); });
        holder.appendChild(previewBtn);
        row.appendChild(holder);
        return row;
    }

    async function scan() {
        const backend = backendObj();
        const core = coreMod();
        const root = rootVal();
        if (state.busy) return;
        state.busy = true;
        state.error = '';
        state.notice = '';
        paint();
        try {
            if (!backend || !core || typeof backend.StorageScanPlanFiles !== 'function') {
                throw new Error('当前后端版本不支持计划文件扫描');
            }
            if (!root) throw new Error('未打开工作区');
            const files = await backend.StorageScanPlanFiles(root);
            const metas = typeof backend.AISessionList === 'function' ? await backend.AISessionList() : [];
            const sessions: any[] = [];
            for (const raw of Array.isArray(metas) ? metas : []) {
                try {
                    const meta = JSON.parse(String(raw));
                    if (meta && typeof meta === 'object') sessions.push(meta);
                } catch (e) {
                    // 单条 meta 损坏只影响它的分类（该会话可能被判孤儿）——扫描继续
                }
            }
            state.entries = core.buildPlanCleanupList({files: Array.isArray(files) ? files : [], sessions, now: Date.now()});
            state.selected = new Set(state.entries.filter((entry: any) => entry.defaultChecked).map((entry: any) => entry.name));
            state.scanned = true;
        } catch (e) {
            state.error = '扫描失败：' + ((e as Error)?.message || e);
        } finally {
            state.busy = false;
            paint();
        }
    }

    async function preview(entry: any) {
        const core = coreMod();
        const backend = backendObj();
        const opener = depFn('openVirtualDoc');
        const abs = core && typeof core.planCleanupPath === 'function' ? core.planCleanupPath(rootVal(), entry.name) : '';
        if (!abs || !opener || !backend || typeof backend.OpenFile !== 'function') return;
        try {
            // OpenFile 的正文在 content 字段（FileData），不是 text——读错字段会开出空文档
            const read = await backend.OpenFile(abs, 'auto');
            if (!read) throw new Error('读取失败');
            if (read.isDir) throw new Error('这是目录，不是文件');
            if (read.binary) throw new Error('二进制文件不能预览');
            const text = read.content != null ? String(read.content) : '';
            opener(entry.name, text, {readOnlyFixed: true, viewKind: 'plan'});
        } catch (e) {
            flashMsg('读取计划文件失败：' + ((e as Error)?.message || e), true);
        }
    }

    function requestDelete(selected: any) {
        if (!selected.length) return;
        const core = coreMod();
        const totals = core
            ? core.planCleanupTotals(state.entries, new Set(selected.map((entry: any) => entry.name)))
            : {selectedCount: selected.length, selectedBytes: 0};
        const message = '删除 ' + totals.selectedCount + ' 份计划文件（约 ' + formatBytes(totals.selectedBytes)
            + '）？文件进系统回收站，应用内不可撤销（可从回收站还原）；对应会话不会再把它们补写回来。';
        // 确认框的 action 必须是真实函数：openConfirmDialog 在 action 为空时退化成
        // 「ForceClose」默认动作（点确认会直接关掉应用）。
        const confirm = depFn('confirmAction');
        
        const run: () => Promise<void> = () => doDelete(selected);
        if (confirm) confirm(message, run, '删除', '清除计划文件', 'danger');
        else void run();
    }

    async function doDelete(selected: any) {
        const backend = backendObj();
        const root = rootVal();
        if (!backend || typeof backend.StorageClearPlanFiles !== 'function') {
            flashMsg('当前后端版本不支持计划文件删除', true);
            return;
        }
        state.busy = true;
        state.error = '';
        state.notice = '';
        paint();
        let results: any[] = [];
        try {
            const items = selected.map((entry: any) => ({name: entry.name, mtimeMs: entry.mtimeMs}));
            results = await backend.StorageClearPlanFiles(root, items) || [];
            await applySessionCleanup(results, selected);
        } catch (e) {
            state.error = '删除失败：' + ((e as Error)?.message || e);
        } finally {
            state.busy = false;
        }
        summarize(results);
        await scan();
    }

    function summarize(results: any) {
        const list = Array.isArray(results) ? results : [];
        const deleted = list.filter((item: any) => item && item.status === 'deleted').length;
        const skipped = list.filter((item: any) => item && item.status === 'skipped');
        const failed = list.filter((item: any) => item && item.status === 'failed');
        const parts: any[] = [];
        if (deleted) parts.push('已删除 ' + deleted + ' 份');
        if (skipped.length) parts.push(skipped.length + ' 份跳过（' + shortReason(skipped) + '）');
        if (failed.length) parts.push(failed.length + ' 份失败（' + shortReason(failed) + '）');
        state.notice = parts.join('；') || '没有可删除的文件';
        if (failed.length) state.error = '';
        flashMsg(state.notice, failed.length > 0);
    }

    function shortReason(items: any) {
        const first = items.find((item: any) => item && item.reason);
        return first ? String(first.reason) : '原因未知';
    }

    // 会话侧收尾（防复活）：本窗口会话清 activePlan，全员写墓碑。面板没初始化时只写墓碑。
    async function applySessionCleanup(results: any, selected: any) {
        const deleted = new Set((Array.isArray(results) ? results : [])
            .filter((item: any) => item && item.status === 'deleted')
            .map((item: any) => String(item.name)));
        if (!deleted.size) return;
        const ids: any[] = [];
        for (const entry of selected) {
            if (!deleted.has(String(entry.name))) continue;
            for (const id of entry.sessionIds || []) ids.push(id);
        }
        if (!ids.length) return;
        const panel = aiPanelObj();
        const api = panel && panel.planCleanup;
        if (api && typeof api.applyDeleted === 'function') {
            await api.applyDeleted(ids);
            return;
        }
        const backend = backendObj();
        if (typeof backend.AISessionMarkPlanCleared === 'function') {
            try {
                await backend.AISessionMarkPlanCleared(ids);
            } catch (e) {
                // 墓碑写失败不阻断删除结果汇报：主路径（清 activePlan）已尽力
            }
        }
    }

    async function renderSection() {
        const pane = document.querySelector('.settings-pane[data-pane="storage"]');
        if (!pane) return;
        let host = document.getElementById('plan-cleanup-section');
        if (!host) {
            // 与「自动清理 / 缓存 / 数据」同样的卡片容器（set-card 自带边框与圆角）
            host = el('div', 'set-card');
            host.id = 'plan-cleanup-section';
            pane.appendChild(host);
        }
        paint();
    }

    return {renderSection, scan};
}
