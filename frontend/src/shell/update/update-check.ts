// update-check.ts：版本更新域模块（factory + 显式依赖注入）。
//
// 三条链路都在这里：
//   ① 检查：拉 Gitee 最新 Release，与编译版本比较；
//   ② 提示：状态栏左侧（侧栏按钮右边）常驻胶囊——右下角的 toast / 消息徽标用户基本不看；
//      且每个版本「首次发现」时自动弹一次更新对话框（按版本记忆，不重复打断）；
//   ③ 安装：内置下载器把安装包流式下到本地（进度经 app-update-progress 事件推送），
//      下完自动启动安装向导；安装向导会请求本程序 `--quit` 优雅退出（NSIS ensure_app_closed），
//      用户不再需要开浏览器去 Gitee 下载。
//
// 纯判定/文案逻辑（胶囊文案、该不该自动弹、进度文案）导出成函数，便于单测。

import {kvGet, kvSet} from '../../core/kv-store.ts';
import {UPDATE_PROMPT_VERSION_KEY} from '../../core/storage-keys.ts';
import {onAppEvent} from '../../core/app-events.ts';
import {createProgressBar} from '../../core/ui/progress.ts';
import {
    formatUpdateProgress,
    shouldAutoPromptUpdate,
    updatePillLabel,
    type UpdateCheckInfo,
    type UpdateDownloadState,
} from './update-check-model.ts';

// createUpdateCheck 依赖（main.js 组合根传 getter）。
type UpdateCheckDeps = {
    updateStatus?: any; // 宿主实际传入，接口原先漏声明（2026-12 补）
    flash?: any; // 宿主实际传入，接口原先漏声明（2026-12 补）
    backend: import('../../types/backend').Backend;
    elsDialogs: {
        update: HTMLElement; updateStatus: HTMLElement;
        updateProgress: HTMLElement; updateProgressBar: HTMLElement; updateProgressText: HTMLElement;
        updateNotes: HTMLElement; updateDownload: HTMLButtonElement;
        updatePage: HTMLButtonElement; updatePageText: HTMLElement;
    };
    openDialogEl: (dlg: HTMLElement) => void;
    closeDialogs: () => void;
    appReleasesUrl: string;
    openExternalUrl: (url: string) => void;
    renderMarkdownHtml: (md: string) => string;
    settings: { autoCheckUpdate?: boolean; };
    addMessage?: (message: { kind: string; title: string; body: string; actionId?: string; }, opts?: { toast?: boolean; }) => unknown;
    logFrontend: (level: string, message: string) => void;
};

/** @param {UpdateCheckDeps} deps */
export function createUpdateCheck(deps: UpdateCheckDeps) {

let updateChecking = false;
let lastInfo: UpdateCheckInfo | null = null;
let downloading = false;
let installTimer: ReturnType<typeof setTimeout> | 0 = 0;
let installStarted = false;
// 下载期间的兜底轮询：进度主通道是 app-update-progress 事件，但事件桥在少数环境里
// 可能没有 rt（dev 浏览器就是如此），轮询 GetUpdateDownload 保证面板不会卡在 0%。
// 状态写入是幂等的（handleDownloadState 按 state 分支），事件正常时它只是重复同一份快照。
let downloadPoll: ReturnType<typeof setInterval> | 0 = 0;

function startDownloadPoll() {
    if (downloadPoll) return;
    downloadPoll = setInterval(() => { void syncDownloadState(); }, 600);
}

function stopDownloadPoll() {
    if (!downloadPoll) return;
    clearInterval(downloadPoll);
    downloadPoll = 0;
}

function pillEl() {
    return document.getElementById('btn-update-pill');
}

function pillTextEl() {
    return document.getElementById('btn-update-pill-text');
}

// ---- 状态栏胶囊：常驻到更新完 ----
function showUpdatePill(info: UpdateCheckInfo | null) {
    const pill = pillEl();
    const text = pillTextEl();
    const label = updatePillLabel(info);
    if (!pill || !text) return;
    if (!label) {
        pill.classList.add('hidden');
        text.textContent = '';
        return;
    }
    text.textContent = label;
    pill.classList.remove('hidden');
    pill.dataset.tip = '发现 ' + label + '，点击查看并安装';
}

function hideUpdatePill() {
    pillEl()?.classList.add('hidden');
}

// ---- 进展 UI ----
// 进度条句柄：条体只建一次挂进 index.html 的挂载点；后续只改宽度。
// 每次事件重建节点会把 width 的过渡打断（节点换新 = 从 0 开始），也会让 setPercent 的同值跳过失效。
let progressBar: ReturnType<typeof createProgressBar> | null = null;
function ensureProgressBar(host: HTMLElement) {
    if (!progressBar) progressBar = createProgressBar({percent: 0});
    if (host.firstChild !== progressBar.element) {
        host.textContent = '';
        host.appendChild(progressBar.element);
    }
    return progressBar;
}

function resetProgress() {
    const els = deps.elsDialogs;
    els.updateProgress.classList.add('hidden');
    ensureProgressBar(els.updateProgressBar).setPercent(0);
    els.updateProgressText.textContent = '';
}

function renderProgress(state: UpdateDownloadState) {
    const els = deps.elsDialogs;
    els.updateProgress.classList.remove('hidden');
    const received = Math.max(0, Number(state.received) || 0);
    const total = Math.max(0, Number(state.total) || 0);
    const raw = Number(state.percent);
    const pct = state.state === 'done'
        ? 100
        : (total > 0
            ? (Number.isFinite(raw) ? Math.max(0, Math.min(100, raw)) : Math.floor(received * 100 / total))
            : 0);
    ensureProgressBar(els.updateProgressBar).setPercent(pct);
    els.updateProgressText.textContent = formatUpdateProgress(state);
}

// 下载按钮的三种身份：下载并安装 / 取消下载 / 重新下载（下载中靠 disabled 防连点）
function setDownloadButton(label: string, opts: { primary?: boolean; disabled?: boolean; hidden?: boolean; onClick?: () => void } = {}) {
    const btn = deps.elsDialogs.updateDownload;
    btn.textContent = label;
    btn.classList.toggle('primary', opts.primary !== false);
    btn.disabled = !!opts.disabled;
    btn.classList.toggle('hidden', !!opts.hidden);
    btn.onclick = opts.onClick || null;
}

function openUpdateDialog() {
    deps.elsDialogs.updateStatus.className = 'update-status';
    deps.elsDialogs.updateStatus.textContent = '正在检查更新…';
    deps.elsDialogs.updateNotes.classList.add('hidden');
    deps.elsDialogs.updateNotes.textContent = '';
    setDownloadButton('下载并安装', { hidden: true });
    // 「在浏览器中打开」常驻：不只在失败时出现，任何时候都能自己下
    showBrowserFallback();
    resetProgress();
    deps.openDialogEl(deps.elsDialogs.update);
    // 面板可能在下载中途被关掉又打开：对齐后端真实状态
    void syncDownloadState();
}

/** @param {UpdateCheckInfo} info */
function renderUpdateResult(info: UpdateCheckInfo) {
    lastInfo = info;
    showUpdatePill(info);
    showBrowserFallback();
    const status = deps.elsDialogs.updateStatus;
    status.className = 'update-status';
    if (info.status === 'no-release') {
        status.textContent = 'Gitee 仓库尚未发布正式版本。当前版本 ' + info.currentVersion + '。';
        status.classList.add('muted');
        showBrowserFallback();
        return;
    }
    if (!info.hasUpdate) {
        status.textContent = '当前已是最新版本 ' + info.currentVersion + '。';
        status.classList.add('muted');
        return;
    }
    const date = info.publishedAt ? '，发布于 ' + String(info.publishedAt).slice(0, 10) : '';
    status.textContent = '发现新版本 ' + info.latestVersion + '（当前 ' + info.currentVersion + '）' + date + '。';
    if (info.notes) {
        deps.elsDialogs.updateNotes.innerHTML = deps.renderMarkdownHtml(info.notes);
        deps.elsDialogs.updateNotes.classList.remove('hidden');
        deps.elsDialogs.updateNotes.querySelectorAll('a').forEach((a) => {
            a.addEventListener('click', (e) => {
                e.preventDefault();
                deps.openExternalUrl((a.getAttribute('href')) as string);
            });
        });
    }
    if (info.downloadUrl) {
        setDownloadButton('下载并安装 ' + (info.latestVersion || ''), { primary: true, onClick: () => void startDownload() });
    }
    // 「在浏览器中打开」作为次要出口常驻：内置下载不可用（或用户想自己下）时仍能手动更新
    showBrowserFallback();
}

// 失败兜底：任何一步（检查 / 下载 / 启动安装程序）出错时都把「在浏览器中打开」摆出来，
// 优先指向安装包直链（一步就能下），没有直链就退到发布页。
// 内置下载不可用的场景（老版本、域名被拦、磁盘写不进）靠它照常手动更新。
// 它是常驻按钮（不是仅失败时出现）：用户随时可以先在浏览器里下，再回来点安装。
// 只负责按钮，状态文字由调用方按各自的错误写（见各调用点）。
function showBrowserFallback() {
    const btn = deps.elsDialogs.updatePage;
    const info = lastInfo;
    // 指向发布页 / tag 页（不是直链下载）：用户要看的是说明、历史版本与全部附件，
    // 直链只丢一个 exe 过去，反而挡住了上下文。
    const url = String(info?.pageUrl || deps.appReleasesUrl || '');
    // 只改文字节点：按钮里的 ↗ 箭头是静态 svg，写 textContent 会把它一起清掉
    deps.elsDialogs.updatePageText.textContent = '在浏览器中打开';
    btn.classList.remove('hidden');
    btn.onclick = url ? () => deps.openExternalUrl(url) : null;
}

// ---- 内置下载 / 安装 ----
async function startDownload() {
    if (downloading) return;
    if (!deps.backend.DownloadUpdate) {
        deps.elsDialogs.updateStatus.className = 'update-status error';
        deps.elsDialogs.updateStatus.textContent = '当前版本不支持内置下载，可在浏览器中打开下载。';
        showBrowserFallback();
        return;
    }
    downloading = true;
    installStarted = false;
    deps.elsDialogs.updateStatus.className = 'update-status';
    deps.elsDialogs.updateStatus.textContent = '正在准备下载…';
    setDownloadButton('取消下载', { primary: false, onClick: () => void cancelDownload() });
    try {
        const state = (await deps.backend.DownloadUpdate()) as UpdateDownloadState;
        if (state) handleDownloadState(state);
    } catch (e) {
        downloading = false;
        setDownloadButton('重试下载', { primary: true, onClick: () => void startDownload() });
        deps.elsDialogs.updateStatus.className = 'update-status error';
        deps.elsDialogs.updateStatus.textContent = '下载失败：' + e;
        showBrowserFallback();
        deps.logFrontend('error', '更新下载失败：' + e);
    }
}

async function cancelDownload() {
    try {
        if (deps.backend.CancelUpdateDownload) await deps.backend.CancelUpdateDownload();
    } catch (e) {
        deps.logFrontend('error', '取消更新下载失败：' + e);
    }
    downloading = false;
    deps.elsDialogs.updateStatus.className = 'update-status muted';
    deps.elsDialogs.updateStatus.textContent = '下载已取消，可随时重新下载。';
    setDownloadButton('重新下载', { primary: true, onClick: () => void startDownload() });
}

function handleDownloadState(state: UpdateDownloadState) {
    const kind = String(state.state || '');
    if (kind === 'downloading') {
        downloading = true;
        installStarted = false;
        startDownloadPoll();
        renderProgress(state);
        deps.elsDialogs.updateStatus.className = 'update-status';
        deps.elsDialogs.updateStatus.textContent = '正在下载安装包…';
        setDownloadButton('取消下载', { primary: false, onClick: () => void cancelDownload() });
        return;
    }
    if (kind === 'done') {
        downloading = false;
        stopDownloadPoll();
        renderProgress({ ...state, percent: 100 });
        deps.elsDialogs.updateStatus.className = 'update-status';
        deps.elsDialogs.updateStatus.textContent = '下载完成，正在启动安装程序…';
        setDownloadButton('正在启动安装程序…', { primary: true, disabled: true });
        // 自动进入安装向导；安装程序会请求本程序 --quit 优雅退出
        if (!installStarted) {
            installStarted = true;
            if (installTimer) clearTimeout(installTimer);
            installTimer = setTimeout(() => { installTimer = 0; void installNow(); }, 1200);
        }
        return;
    }
    if (kind === 'canceled') {
        downloading = false;
        stopDownloadPoll();
        resetProgress();
        deps.elsDialogs.updateStatus.className = 'update-status muted';
        deps.elsDialogs.updateStatus.textContent = '下载已取消，可随时重新下载。';
        setDownloadButton('重新下载', { primary: true, onClick: () => void startDownload() });
        return;
    }
    if (kind === 'error') {
        downloading = false;
        stopDownloadPoll();
        resetProgress();
        deps.elsDialogs.updateStatus.className = 'update-status error';
        deps.elsDialogs.updateStatus.textContent = '下载失败：' + (state.message || '未知错误');
        setDownloadButton('重试下载', { primary: true, onClick: () => void startDownload() });
        showBrowserFallback();
    }
}

async function installNow() {
    try {
        if (!deps.backend.InstallUpdate) throw new Error('当前版本不支持自动安装');
        await deps.backend.InstallUpdate();
        deps.elsDialogs.updateStatus.className = 'update-status';
        deps.elsDialogs.updateStatus.textContent = '安装程序已启动。安装向导会请本程序退出，按提示完成即可。';
        setDownloadButton('安装程序已启动', { primary: true, disabled: true });
    } catch (e) {
        installStarted = false;
        setDownloadButton('重新启动安装程序', { primary: true, onClick: () => void installNow() });
        deps.elsDialogs.updateStatus.className = 'update-status error';
        deps.elsDialogs.updateStatus.textContent = '启动安装程序失败：' + e;
        showBrowserFallback();
        deps.logFrontend('error', '启动更新安装程序失败：' + e);
    }
}

// 打开面板时对齐后端状态（下载可能是在别的窗口 / 关掉面板时启动的）
async function syncDownloadState() {
    if (!deps.backend.GetUpdateDownload) return;
    try {
        const state = (await deps.backend.GetUpdateDownload()) as UpdateDownloadState;
        if (state && state.state && state.state !== 'idle') handleDownloadState(state);
    } catch (e) {
        deps.logFrontend('error', '读取更新下载状态失败：' + e);
    }
}

// ---- 启动时自动检查更新 ----
// 记录口径：每个版本首次发现 → 自动弹对话框（最显眼）+ 消息中心留一条历史；之后只留胶囊。
async function autoCheckUpdateOnStart() {
    if (!deps.backend.CheckForUpdates || deps.settings.autoCheckUpdate === false) return;
    if (updateChecking) return;
    updateChecking = true;
    try {
        const info = (await deps.backend.CheckForUpdates()) as UpdateCheckInfo;
        if (!info) throw new Error('未返回更新信息');
        lastInfo = info;
        showUpdatePill(info);
        if (shouldAutoPromptUpdate(info, kvGet(UPDATE_PROMPT_VERSION_KEY), deps.settings.autoCheckUpdate)) {
            kvSet(UPDATE_PROMPT_VERSION_KEY, String(info.latestVersion || ''));
            openUpdateDialog();
            renderUpdateResult(info);
            if (typeof deps.addMessage === 'function') {
                deps.addMessage({
                    kind: 'update',
                    title: '发现新版本 ' + info.latestVersion,
                    body: '当前 ' + info.currentVersion
                        + (info.publishedAt ? '，发布于 ' + String(info.publishedAt).slice(0, 10) : '')
                        + '。点状态栏左侧的版本胶囊可直接下载并安装。',
                    actionId: 'open-update-dialog',
                });
            }
        }
        // 已是最新 / 未发布版本 / 检查失败：静默（失败记调试日志）
    } catch (e) {
        // 启动静默：离线 / 弱网 / Gitee 超时都是正常瞬时故障，不该在正式版日志冒 E 级报错。
        // 调试模式下 debug 仍会落日志（见 app_infra.go 的级别门槛），排障可见。
        deps.logFrontend('debug', '自动检查更新失败：' + e);
    } finally {
        updateChecking = false;
    }
}

async function checkForUpdates() {
    if (updateChecking) return;
    updateChecking = true;
    openUpdateDialog();
    try {
        if (!deps.backend.CheckForUpdates) throw new Error('当前版本不支持检查更新');
        const info = (await deps.backend.CheckForUpdates()) as UpdateCheckInfo;
        if (!info) throw new Error('未返回更新信息');
        lastInfo = info;
        showUpdatePill(info);
        // 下载/安装进行中时不要用「发现新版本」覆盖进度 UI（openUpdateDialog 的
        // syncDownloadState 已在恢复真实状态，这里再写一遍会把按钮打回「下载并安装」）
        if (!downloading && !installStarted) renderUpdateResult(info);
    } catch (e) {
        deps.elsDialogs.updateStatus.className = 'update-status error';
        deps.elsDialogs.updateStatus.textContent = '检查更新失败：' + e;
        showBrowserFallback();
        deps.logFrontend('error', '检查更新失败：' + e);
    } finally {
        updateChecking = false;
    }
}

async function checkForUpdatesInline() {
    const btn = (document.getElementById('about-check-update')) as HTMLButtonElement;
    const status = document.getElementById('about-update-status');
    if (!btn || !status) return;
    btn.disabled = true;
    status.className = 'about-update-status';
    status.textContent = '正在检查…';
    try {
        if (!deps.backend.CheckForUpdates) throw new Error('当前版本不支持检查更新');
        const info = (await deps.backend.CheckForUpdates()) as UpdateCheckInfo;
        if (!info) throw new Error('未返回更新信息');
        lastInfo = info;
        showUpdatePill(info);
        status.className = 'about-update-status';
        status.textContent = '';
        if (info.status === 'no-release') {
            status.textContent = '仓库尚未发布版本，当前 ' + info.currentVersion;
            status.classList.add('muted');
        } else if (!info.hasUpdate) {
            status.textContent = '已是最新版本 ' + info.currentVersion;
            status.classList.add('muted');
        } else {
            status.textContent = '发现新版本 ' + info.latestVersion;
            const link = document.createElement('a');
            link.className = 'about-update-link';
            link.textContent = '查看并安装';
            link.addEventListener('click', (e) => {
                e.preventDefault();
                openUpdateDialog();
                renderUpdateResult(info);
            });
            status.appendChild(link);
        }
    } catch (e) {
        status.className = 'about-update-status error';
        status.textContent = '检查失败：' + e;
        deps.logFrontend('error', '检查更新失败：' + e);
    } finally {
        btn.disabled = false;
    }
}

// 进度事件：Go 侧 internal/update 广播，所有窗口都收（应用级事件）。
onAppEvent('app-update-progress', (payload: any) => {
    if (!payload || typeof payload !== 'object') return;
    handleDownloadState(payload as UpdateDownloadState);
});

( (document.getElementById('btn-update-close')) as (HTMLButtonElement)).addEventListener('click', deps.closeDialogs);
( (document.getElementById('about-check-update')) as (HTMLButtonElement)).addEventListener('click', checkForUpdatesInline);
pillEl()?.addEventListener('click', () => { void checkForUpdates(); });


    return {autoCheckUpdateOnStart, checkForUpdates, hideUpdatePill, lastInfo: () => lastInfo};
}
