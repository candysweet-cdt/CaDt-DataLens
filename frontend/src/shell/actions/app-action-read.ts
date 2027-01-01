// shell/app-action-read.ts：app_control 只读快照动作（main.js 拆分 MB7a）。
// get_state / get_settings / get_editor / get_content / get_storage 五个 case 的执行体，
// 从 runAppAction 的 switch 迁入（tool-action-registry 模式：查表直达，case 热区停止生长）。
// deps 一律传函数（不是 getter 属性）：bundle 内部写 deps.aiPanel()，传对象会「对象当函数调」。
type AnyFn = (...args: any[]) => any;
type AppReadDeps = {
    aiPanel: () => any;
    backend: () => any;
    docs: () => any[];
    file: () => any;
    settings: () => Record<string, any>;
    workspaceFolder: () => string | null;
    closedTabs: () => any[];
    editorGroupsMod: () => any;
    terminalUI: () => any;
    currentSidebarView: () => string;
    getDockView: () => string;
    rtFullscreen: () => boolean;
    CODE_STYLE_AUTO: string;
    APP_SETTING_RULES: Record<string, any>;
    appActionDocInfo: AnyFn;
    appActionDocCaret: AnyFn;
    appActionResolveDoc: AnyFn;
    appActionDocText: AnyFn;
    isDocReadOnly: AnyFn;
    isTabReadOnlyLocked: AnyFn;
    isTabReadOnlyFixed: AnyFn;
};

export function createAppReadActions(deps: AppReadDeps): Record<string, (p: any, ctx: any) => any> {
    return {
        get_state: (p, ctx) => {
            const callerSessionId = ctx.callerSessionId;
            const aiPanel = deps.aiPanel();
            const settings = deps.settings();
            const aiOpen = !!(aiPanel && aiPanel.isOpen && aiPanel.isOpen());
            return {
                workspace: deps.workspaceFolder() || null,
                activeFile: deps.appActionDocInfo(deps.file()),
                tabs: deps.docs().map((doc, index) => ({index, ...deps.appActionDocInfo(doc), active: doc === deps.file()})),
                editorGroups: deps.editorGroupsMod().groupSnapshot(),
                closedTabsCount: deps.closedTabs().length,
                sidebar: {visible: !!settings.showSidebar, view: deps.currentSidebarView()},
                terminal: {open: !!(deps.terminalUI() && deps.terminalUI().open), view: deps.getDockView()},
                aiPanel: {
                    open: aiOpen,
                    mode: aiPanel && aiPanel.getMode ? aiPanel.getMode() : '',
                    sessions: aiPanel && aiPanel.bridgeListSessionsBrief ? aiPanel.bridgeListSessionsBrief(callerSessionId) : [],
                    workspaces: aiPanel && aiPanel.bridgeListWorkspaces ? aiPanel.bridgeListWorkspaces() : [],
                },
                theme: settings.theme,
                codeStyle: settings.codeStyle || deps.CODE_STYLE_AUTO,
                iconTheme: settings.iconTheme || 'opensource',
                fullscreen: !!deps.rtFullscreen(),
                alwaysOnTop: !!settings.alwaysOnTop,
                readOnlyMode: !!settings.readOnlyMode,
                // click 坐标口径：可视区是 CSS 像素，截图是物理像素（÷ dpr）
                viewport: {width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1},
            };
        },
        get_settings: (p) => {
            const all = JSON.parse(JSON.stringify(deps.settings()));
            const keys = Array.isArray(p.keys) ? p.keys.map((key: any) => String(key)) : null;
            if (!keys) return {values: all, writableKeys: Object.keys(deps.APP_SETTING_RULES)};
            const values: Record<string, any> = {};
            const missing: string[] = [];
            for (const key of keys) {
                if (Object.prototype.hasOwnProperty.call(all, key)) values[key] = all[key];
                else missing.push(key);
            }
            return {values, missing, writableKeys: Object.keys(deps.APP_SETTING_RULES)};
        },
        get_editor: (p) => {
            const doc = deps.appActionResolveDoc(p.target);
            if (!doc) throw new Error('找不到文档：' + (p.target == null ? 'active' : p.target));
            const text = deps.appActionDocText(doc);
            const detail: Record<string, any> = {
                ...deps.appActionDocInfo(doc),
                path: doc.path || '',
                active: doc === deps.file(),
                enc: doc.enc || '',
                eol: doc.eol || '',
                hasBom: !!doc.hasBom,
                size: Number(doc.size) || 0,
                large: !!doc.large,
                binary: !!doc.binary,
                image: !!doc.image,
                untitled: !!doc.untitled,
                treeAvailable: !!doc.treeAvailable,
                parseError: doc.parseError ? String((doc.parseError && doc.parseError.message) || doc.parseError) : '',
                readOnly: deps.isDocReadOnly(doc, deps.settings()),
                tabReadOnly: deps.isTabReadOnlyLocked(doc),
                tabReadOnlyFixed: deps.isTabReadOnlyFixed(doc),
                lines: doc.binary ? 0 : (text ? text.split('\n').length : 0),
                chars: doc.binary ? 0 : text.length,
                cursor: null,
                selection: null,
            };
            const caret = deps.appActionDocCaret(doc);
            detail.cursor = caret.cursor;
            detail.selection = caret.selection;
            detail.viewport = caret.viewport || null;
            return detail;
        },
        get_content: (p) => {
            const doc = deps.appActionResolveDoc(p.target);
            if (!doc) throw new Error('找不到文档：' + (p.target == null ? 'active' : p.target));
            if (doc.binary) throw new Error('二进制/图片文档没有文本内容；可改用 read_file 读取磁盘文件');
            const text = deps.appActionDocText(doc);
            const allLines = text.split('\n');
            const startLine = Math.max(1, Math.round(Number(p.startLine) || 1));
            const endLine = p.endLine != null && p.endLine !== '' ? Math.max(startLine, Math.round(Number(p.endLine))) : 0;
            const maxChars = Math.max(1000, Math.min(60000, Math.round(Number(p.maxChars) || 20000)));
            const last = Math.min(endLine || allLines.length, allLines.length);
            const selected = allLines.slice(startLine - 1, last).join('\n');
            const content = selected.slice(0, maxChars);
            const truncated = last < allLines.length || selected.length > maxChars;
            const actualEnd = startLine > last ? null : startLine + content.split('\n').length - 1;
            return {
                name: doc.name,
                path: doc.path || '',
                dirty: !!doc.dirty,
                totalLines: allLines.length,
                totalChars: text.length,
                startLine,
                endLine: actualEnd,
                requestedEndLine: endLine || undefined,
                truncated,
                content,
            };
        },
        get_storage: async () => {
            // 只读占用统计（设置 → 存储与清理 同一份 StorageScan）；清理仍由用户操作
            const backend = deps.backend();
            if (typeof backend.StorageScan !== 'function') throw new Error('当前版本不支持存储扫描');
            const report = (await backend.StorageScan(deps.workspaceFolder() || '')) || {};
            const items = (report.items || [])
                .filter((item: any) => item && item.exists)
                .map((item: any) => ({
                    id: item.id,
                    label: item.label,
                    kind: item.kind,
                    scope: item.scope,
                    bytes: Number(item.bytes) || 0,
                    files: Number(item.files) || 0,
                    entries: Number(item.entries) || 0,
                    approx: !!item.approx,
                    note: item.note || '',
                }))
                .sort((a: any, b: any) => b.bytes - a.bytes);
            return {
                tiles: report.tiles || [],
                cacheBytes: Number(report.cacheBytes) || 0,
                dataBytes: Number(report.dataBytes) || 0,
                truncated: !!report.truncated || items.length > 120,
                totalItems: items.length,
                pending: report.pending || [],
                scannedAt: Number(report.scannedAt) || 0,
                items: items.slice(0, 120),
                note: '只读统计；清除缓存 / 送回收站 / 自动清理参数仍由用户在 设置 → 存储与清理 操作',
            };
        },
    };
}
