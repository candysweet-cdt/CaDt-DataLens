// settings/settings-bindings.ts：设置页 41 个控件的 change/input 监听。
//
// 从 main.ts 的两段（原 2687–2785、3001–3098）合并搬出。原先两段之间夹着别的
// 工厂，搬动时最容易漏掉其中一段——控件点了没反应，且不报错。合并成单一工厂后
// 可以断言「注册数量」与「写回字段」。
//
// 约定：
// - 所有依赖用函数/getter 注入，工厂内不缓存 settings 对象（跨窗合并是原地
//   Object.assign，引用稳定但仍以每次读取为准）。
// - 每个 handler 只做三件事：读控件 → 写 settings 字段 → applySettings()；
//   非必需的副作用（预览重绘、文件树刷新、后端落盘）由 deps 显式执行，
//   不在这里偷偷补逻辑。
import { bindAutoStart } from './autostart-control.ts';
import {createSelect} from '../../core/ui/public.ts';
import {registerSettingsCloseCheck, noteSettingsWrite} from '../../core/settings/close-settlement.ts';

export interface SettingsBindingsDeps {
    els: any;
    getSettings: () => any;
    applySettings: () => void;
    renderMarkdownPreview: (file: any) => void;
    mdSyncScrollFromAce: (file: any) => void;
    updateStatus: () => void;
    showBanner: (file: any, err: any) => void;
    hideBanner: () => void;
    humanizeCounts: () => void;
    renderTabs: () => void;
    flash: (msg: string, isErr?: boolean) => void;
    syncDevConsoleVisibility: () => void;
    logFrontend: (level: string, msg: string) => void;
    setDeveloperMode: (value: boolean) => void;
    backend: any;
    getExplorer: () => any;
    getFile: () => any;
    getCurrentMode: () => string;
}

export function bindSettingsControls(deps: SettingsBindingsDeps): void {
    const els = deps.els;

    // ── 第一段：基础开关与编辑器/补全/标签/预览 ──────────────────────────
    els.fixed.addEventListener('change', () => {
        deps.getSettings().fixedKeys = els.fixed.checked;
        deps.applySettings();
    });
    els.autoSave.addEventListener('change', () => {
        deps.getSettings().autoSave = els.autoSave.checked;
        deps.applySettings();
    });
    els.codeGuides.addEventListener('change', () => {
        deps.getSettings().codeGuides = els.codeGuides.checked;
        deps.applySettings();
    });
    els.alwaysOnTop.addEventListener('change', () => {
        deps.getSettings().alwaysOnTop = els.alwaysOnTop.checked;
        deps.applySettings();
    });
    els.codeWrap.addEventListener('change', () => {
        deps.getSettings().codeWrap = els.codeWrap.checked;
        deps.applySettings();
    });
    els.completionFiles.addEventListener('change', () => {
        const s = deps.getSettings();
        s.completion = s.completion || {};
        s.completion.files = els.completionFiles.checked;
        deps.applySettings();
    });
    els.completionSql.addEventListener('change', () => {
        const s = deps.getSettings();
        s.completion = s.completion || {};
        s.completion.sql = els.completionSql.checked;
        deps.applySettings();
    });
    els.completionLive.addEventListener('change', () => {
        const s = deps.getSettings();
        s.completion = s.completion || {};
        s.completion.live = els.completionLive.checked;
        deps.applySettings();
    });
    els.tabClose.addEventListener('change', () => {
        deps.getSettings().tabCloseMode = els.tabClose.value;
        deps.applySettings();
    });
    els.dblClickClose.addEventListener('change', () => {
        deps.getSettings().dblClickClose = els.dblClickClose.checked;
        deps.applySettings();
    });
    els.shiftClickClose.addEventListener('change', () => {
        deps.getSettings().shiftClickClose = els.shiftClickClose.checked;
        deps.applySettings();
    });
    els.treeExpand.addEventListener('change', () => {
        deps.getSettings().treeExpandDefault = els.treeExpand.value;
        deps.applySettings();
    });
    els.mdImageLocation.addEventListener('change', () => {
        deps.getSettings().mdImageLocation = els.mdImageLocation.value === 'appdata' ? 'appdata' : 'doc';
        deps.applySettings();
    });
    els.mdImagePath.addEventListener('change', () => {
        deps.getSettings().mdImagePath = els.mdImagePath.value === 'absolute' ? 'absolute' : 'relative';
        deps.applySettings();
    });
    els.mdImageDir.addEventListener('input', () => {
        deps.getSettings().mdImageDir = els.mdImageDir.value;
        deps.applySettings();
    });
    els.mdLineNumbers.addEventListener('change', () => {
        deps.getSettings().mdLineNumbers = els.mdLineNumbers.checked;
        deps.applySettings();
        const file = deps.getFile();
        if (deps.getCurrentMode() === 'preview' && file) deps.renderMarkdownPreview(file);
    });
    els.mdScrollSync.addEventListener('change', () => {
        const s = deps.getSettings();
        s.mdScrollSync = els.mdScrollSync.checked;
        deps.applySettings();
        // 关闭后如果预览已经滚偏，立即按当前设置拉回/不再跟随
        const file = deps.getFile();
        if (s.mdScrollSync && file) deps.mdSyncScrollFromAce(file);
    });
    els.mdPreviewWidth.addEventListener('change', () => {
        deps.getSettings().mdPreviewWidth = els.mdPreviewWidth.value;
        deps.applySettings();
        deps.updateStatus();
    });
    els.autoCheckUpdate.addEventListener('change', () => {
        deps.getSettings().autoCheckUpdate = els.autoCheckUpdate.checked;
        deps.applySettings();
    });
    els.showBanners.addEventListener('change', () => {
        deps.getSettings().showBanners = els.showBanners.checked;
        deps.applySettings();
        const file = deps.getFile();
        if (file) deps.showBanner(file, file.parseError);
        else deps.hideBanner();
    });
    if (els.developerMode) {
        // 开发者模式是真实异步后端写：在途要等，失败不能静默放行退出；再次切换成功即清除失败态。
        let developerWrite: Promise<void> | null = null;
        let developerWriteFailed = false;
        const unregisterDeveloperClose = registerSettingsCloseCheck('settings-developer-mode', async () => {
            const running = developerWrite;
            if (running) await running;
            return !developerWrite && !developerWriteFailed;
        });
        void unregisterDeveloperClose;
        els.developerMode.addEventListener('change', async () => {
            const value = els.developerMode.checked;
            deps.setDeveloperMode(value);
            deps.syncDevConsoleVisibility();
            const write = (async () => {
                noteSettingsWrite();
                try {
                    if (deps.backend.SetDeveloperMode) await deps.backend.SetDeveloperMode(value);
                    developerWriteFailed = false;
                    deps.logFrontend('info', '开发者模式已' + (value ? '开启' : '关闭'));
                } catch (e) {
                    developerWriteFailed = true;
                    deps.flash('保存开发者模式失败：' + e, true);
                }
            })();
            developerWrite = write;
            try { await write; }
            finally { if (developerWrite === write) developerWrite = null; }
        });
    }
    if (els.openLogs) {
        els.openLogs.addEventListener('click', async () => {
            if (!deps.backend.OpenLogDir) return deps.flash('当前版本不支持打开日志目录', true);
            try {
                await deps.backend.OpenLogDir();
            } catch (e) {
                deps.flash('打开日志目录失败：' + e, true);
            }
        });
    }

    // ── 第二段：窗口/字体/文件树/写作 ──────────────────────────────────
    bindSingleFileLaunch(deps);
    bindAutoStart(deps.els.openMode?.ownerDocument,deps.backend,deps.flash);
    els.openMode.addEventListener('change', () => {
        deps.getSettings().openMode = els.openMode.value;
        deps.applySettings();
        deps.renderTabs();
    });
    // 关闭窗口时：每次询问 / 直接退出 / 最小化到托盘（applySettings 里的 syncCloseAction 推给后端落盘）
    els.closeAction.addEventListener('change', () => {
        const v = els.closeAction.value;
        const s = deps.getSettings();
        s.closeAction = v === 'tray' || v === 'ask' ? v : 'exit';
        deps.applySettings();
        if (s.closeAction === 'tray') deps.flash('点 X 将最小化到托盘，右键托盘图标可退出');
    });
    els.width.addEventListener('input', () => {
        deps.getSettings().keyWidth = Number(els.width.value);
        deps.applySettings();
    });
    els.font.addEventListener('input', () => {
        deps.getSettings().editorFont = Number(els.font.value);
        deps.applySettings();
    });
    els.editorLineHeight.addEventListener('input', () => {
        deps.getSettings().editorLineHeight = Number(els.editorLineHeight.value);
        deps.applySettings();
    });
    els.sidebarFont.addEventListener('input', () => {
        deps.getSettings().sidebarFont = Number(els.sidebarFont.value);
        deps.applySettings();
    });
    els.treeGuides.addEventListener('change', () => {
        deps.getSettings().treeGuides = els.treeGuides.checked;
        deps.applySettings();
    });
    els.treeCounts.addEventListener('change', () => {
        deps.getSettings().treeCounts = els.treeCounts.checked;
        deps.applySettings();
        deps.humanizeCounts();
    });
    els.treeRefresh.addEventListener('change', () => {
        deps.getSettings().treeRefreshInterval = Number(els.treeRefresh.value) || 0;
        deps.applySettings();
    });
    els.showCadDir.addEventListener('change', () => {
        const s = deps.getSettings();
        s.showCadDir = els.showCadDir.checked;
        deps.applySettings();
        const explorer = deps.getExplorer();
        if (explorer) {
            explorer.setShowCadDir(s.showCadDir);
            explorer.refresh();
        }
    });
    els.uiFont.addEventListener('change', () => {
        deps.getSettings().uiFont = els.uiFont.value;
        deps.applySettings();
    });
    els.uiCjkFont.addEventListener('change', () => {
        deps.getSettings().uiCjkFont = els.uiCjkFont.value;
        deps.applySettings();
    });
    els.editorFontFamily.addEventListener('change', () => {
        deps.getSettings().editorFontFamily = els.editorFontFamily.value;
        deps.applySettings();
    });
    els.editorCjkFont.addEventListener('change', () => {
        deps.getSettings().editorCjkFont = els.editorCjkFont.value;
        deps.applySettings();
    });
    els.writingMode.addEventListener('change', () => {
        const s = deps.getSettings();
        s.writingMode = els.writingMode.checked;
        deps.applySettings();
        deps.flash(s.writingMode ? '写作模式已开启' : '写作模式已关闭');
    });
    els.writingFont.addEventListener('change', () => {
        deps.getSettings().writingFont = els.writingFont.value;
        deps.applySettings();
    });
    els.writingFontSize.addEventListener('input', () => {
        deps.getSettings().writingFontSize = Number(els.writingFontSize.value);
        deps.applySettings();
    });
    els.writingPaper.addEventListener('change', () => {
        deps.getSettings().writingPaper = els.writingPaper.value;
        deps.applySettings();
    });
    els.writingLineNumbers.addEventListener('change', () => {
        deps.getSettings().writingLineNumbers = els.writingLineNumbers.checked;
        deps.applySettings();
    });
    els.writingTypewriter.addEventListener('change', () => {
        deps.getSettings().writingTypewriter = els.writingTypewriter.checked;
        deps.applySettings();
    });
    els.writingFocus.addEventListener('change', () => {
        deps.getSettings().writingFocus = els.writingFocus.checked;
        deps.applySettings();
    });
    els.writingDailyGoal.addEventListener('change', () => {
        deps.getSettings().writingDailyGoal = Math.max(0, Number(els.writingDailyGoal.value) || 0);
        deps.applySettings();
    });
}

// Stored in Go config.json, not in the WebView's local settings. Refresh on
// activation so different main windows cannot replay a stale value on startup.
function bindSingleFileLaunch({els, backend, flash}: SettingsBindingsDeps) {
    const host=els.openMode?.ownerDocument?.getElementById('single-file-launch-control');
    if (!host || !backend?.GetSingleFileLaunchMode || !backend.SetSingleFileLaunchMode) return;
    const {element,control,setValue}=createSelect({
        id:'opt-single-file-launch', title:'外部单文件打开方式',
        options:[{value:'full',label:'完整界面'},{value:'light',label:'轻量编辑窗口'}],
    });
    host.replaceChildren(element);
    let revision=0, writing=false, saved='full';
    let activeWrite: Promise<void> | null = null;
    let writeFailed = false;
    // 退出预检：真实异步后端写（Go config.json，不是本窗设置快照）在途要等，失败未重试成功不放行。
    const unregisterLaunchClose = registerSettingsCloseCheck('settings-single-file-launch', async () => {
        const running = activeWrite;
        if (running) await running;
        return !activeWrite && !writeFailed;
    });
    void unregisterLaunchClose;
    async function refresh() {
        if (writing || !host.isConnected) return;
        const id=++revision;
        try {
            const mode=await backend.GetSingleFileLaunchMode();
            if (id!==revision) return;
            saved=mode==='light' ? 'light' : 'full';
            setValue(saved);
        } catch (e) {
            if(id===revision) flash('未能读取单文件打开方式：'+e,true);
        }
    }
    control.addEventListener('change',async()=>{
        if(writing) return;
        ++revision;
        const mode=control.value==='light' ? 'light':'full';
        writing=true;
        control.disabled=true;
        const write=(async()=>{
            noteSettingsWrite();
            try {
                await backend.SetSingleFileLaunchMode(mode);
                saved=mode;
                writeFailed=false;
            } catch(e) {
                writeFailed=true;
                flash('单文件打开方式未保存：'+e,true);
            } finally {
                writing=false;
                control.disabled=false;
                setValue(saved);
            }
        })();
        activeWrite=write;
        try { await write; }
        finally { if (activeWrite === write) activeWrite = null; }
    });
    window.addEventListener('focus',refresh);
    void refresh();
}
