// shell/ai-panel-host.ts：组合根对 AI 面板的宿主桥。
//
// 从 main.js 搬出（P2）。这 7 个函数是「宿主 UI 事件 → AI 面板」的转发层：
// 资源管理器/标签页/编辑器右键的「引用该文件」、外部拖放附加、运行面板「发给 AI 分析」、
// 面板开关与形态切换。
//
// 它们**不持有面板引用**——aiPanel 的所有权留在组合根（242 处引用），本模块只经
// ensurePanel / getPanel 取。这样两边都能用同一份实例，不会出现两个 aiPanel。
//
// 一条贯穿规则：任何入口都要先确保面板存在（惰性初始化，幂等），再判断能力是否具备；
// 缺能力时给一句人话而不是静默失败。

export type AiPanelHostDeps = {
    /** 确保面板已创建并返回（内部调 initAIPanel，幂等）。 */
    ensurePanel: () => any;
    /** 只读当前面板，不初始化。 */
    getPanel: () => any;
    flash: (message: string, isError?: boolean) => void;
    /** 当前活动文档（编辑器右键的引用目标）。 */
    getFile: () => any;
    /** 当前选区文本（判断是「引用选取」还是「引用该文件」）。 */
    getSelectedText: () => string;
    /** 文档光标位置（判断选区是否真的有范围）。 */
    docCaret: (doc: any) => any;
    /** 页面元素拾取结果 → composer 附件（归一化在组合根注入，shell 不 import ai 域）。 */
    toAttachment: (payload: any) => any;
};

export function createAiPanelHost(deps: AiPanelHostDeps) {
    function ensure() {
        let panel = deps.getPanel();
        if (!panel) panel = deps.ensurePanel();
        return panel;
    }

    function toggleAIPanel(force?: boolean) {
        const panel = ensure();
        if (panel) panel.toggle(force);
    }

    // AI 引用统一入口：打开面板（若关着）→ 只挂路径引用（<file_reference>，内容由模型自己 read_file）
    // → 聚焦输入框。资源管理器 / 标签页 / 编辑器右键的「引用该文件」都走这里；
    // 不读内容，大文件与二进制也能引用。
    function aiReferencePath(path: string, name?: string) {
        if (!path) return;
        const panel = ensure();
        if (!panel || !panel.referencePath) {
            deps.flash('AI 面板不可用', true);
            return;
        }
        panel.open(true);
        panel.referencePath(path, name || '');
    }

    // 外部拖放（整块 AI 面板是落点，见 shell/file-drop-router.ts）：把一批文件附加进输入区。
    // 图片走降采样图片通道、视频走 base64 视频通道、其余按文本读（读不了正文自动降级为路径引用）。
    // 群聊视图没有附件能力——明确说一句，而不是静默把附件塞进看不见的会话输入区。
    function attachPathsToAI(paths: any, view?:string,dropPoint?:{x:number;y:number}) {
        const list = Array.isArray(paths) ? paths.filter(Boolean) : [];
        if (!list.length) return Promise.resolve();
        const panel = ensure();
        if (!panel || typeof panel.attachPaths !== 'function') {
            deps.flash('AI 面板不可用', true);
            return Promise.resolve();
        }
        if (view) return panel.attachSidePaths(view,list,dropPoint);
        const panelEl = document.getElementById('ai-panel');
        if (panelEl && panelEl.classList.contains('ai-group-mode')) {
            deps.flash('群聊视图暂不支持附件：切回普通会话后再把文件拖进来', true);
            return Promise.resolve();
        }
        panel.open(true);
        return Promise.resolve(panel.attachPaths(list,{dropPoint})).catch((e: any) => {
            deps.flash('附加失败：' + ((e && e.message) || e), true);
        });
    }

    // 运行面板「发给 AI 分析」：只预填输入框，发送与否由用户决定（不自动触发模型调用）
    function openAIPanelWithDraft(text: string) {
        const panel = ensure();
        if (!panel || !panel.bridgeSetDraft) {
            deps.flash('AI 面板不可用', true);
            return;
        }
        panel.bridgeSetDraft(text);
    }

    // 右键菜单的 AI 引用入口（引用该文件 / 引用选取）：不再要求面板已打开——
    // 点击时自动开面板；同一文件（标签页 / 资源管理器 / 编辑器右键）只有一个入口，
    // 不再并排两个 AI 项。图标统一走注册表的 sparkles。
    function aiReferenceFileMenuItems(doc: any) {
        if (!doc || !doc.path) return [];
        return [{
            label: '引用该文件',
            icon: 'sparkles',
            action: () => aiReferencePath(doc.path, doc.name || ''),
        }];
    }

    function aiEditorReferenceMenuItems() {
        const file = deps.getFile();
        if (!file || !file.path) return [];
        const selected = deps.getSelectedText();
        if (selected && selected.trim()) {
            const caret = deps.docCaret(file);
            if (caret.selection) {
                return [{
                    label: '引用选区',
                    icon: 'sparkles',
                    action: () => {
                        const panel = ensure();
                        if (!panel || !panel.referenceSelection) {
                            deps.flash('AI 面板不可用', true);
                            return;
                        }
                        panel.open(true);
                        panel.referenceSelection();
                    },
                }];
            }
        }
        return [{
            label: '引用该文件',
            icon: 'sparkles',
            action: () => aiReferencePath(file.path, file.name || ''),
        }];
    }

    function setAIPanelMode(mode: string) {
        const panel = ensure();
        if (panel) panel.setMode(mode);
    }

    function harnessPreferencesPort() {
        const panel = ensure();
        if (!panel) throw new Error('AI 设置尚未就绪');
        return panel.harnessPreferences;
    }

    // 内置浏览器元素拾取结果 → AI 输入区：附件（选择器/尺寸/样式/组件源文件）+ 带高亮框的截图，
    // 输入区为空时预填一句。浮窗态不跨窗口投递（主文档取不到 #ai-panel 时直接提示停靠）。
    function attachBrowserElement(payload: any, shot: string | null, name?: string): boolean {
        const panel = ensure();
        const inThisWindow = typeof document !== 'undefined' && !!document.getElementById('ai-panel');
        if (!panel || !inThisWindow || typeof panel.attachElement !== 'function') {
            deps.flash('AI 面板不可用（悬浮窗口模式请先把面板停靠回主窗口）', true);
            return false;
        }
        const item = deps.toAttachment(payload);
        if (!item) {
            deps.flash('没有识别到可附加的元素', true);
            return false;
        }
        panel.open(true);
        if (panel.attachElement(item) === false) return false;
        if (shot) {
            try {
                if (typeof panel.attachImageDataUrl === 'function') {
                    // 只有元素拾取才把截图并进刚拾取的元素卡（elementShot）；宿主单独发来的截图一律是独立图片附件。
                    void panel.attachImageDataUrl(name || '元素截图', shot, {elementShot: true});
                }
            } catch (e) {
                // 忽略原因：截图附加失败不影响元素文本上下文（画像预算 / 模型未开图像输入都会走到这里）
                console.warn('[pick] 附加元素截图失败', e);
            }
        }
        return true;
    }

    // 屏幕截图 → AI 输入区：作为一张图片附件进输入区，不自动发送（发不发由用户决定）。
    // 成功返回 null，否则返回给用户看的原因（提示由调用方统一发）。浮窗态不跨窗口投递（主文档取不到 #ai-panel），
    // 同 attachBrowserElement；群聊视图没有附件能力，同 attachPathsToAI。
    function attachCaptureToAI(name: string, dataUrl: string): string | null {
        const panel = ensure();
        const panelEl = typeof document !== 'undefined' ? document.getElementById('ai-panel') : null;
        if (!panel || !panelEl) return 'AI 面板不可用（悬浮窗口模式请先把面板停靠回主窗口）';
        if (typeof panel.attachImageDataUrl !== 'function') return '当前版本不支持把截图附加到 AI 输入区';
        if (panelEl.classList.contains('ai-group-mode')) return '群聊视图暂不支持图片附件：切回普通会话后再发';
        panel.open(true);
        void panel.attachImageDataUrl(name, dataUrl);
        return null;
    }

    return {
        aiEditorReferenceMenuItems,
        aiReferenceFileMenuItems,
        aiReferencePath,
        attachPathsToAI,
        attachCaptureToAI,
        openAIPanelWithDraft,
        setAIPanelMode,
        toggleAIPanel,
        attachBrowserElement,
        harnessPreferences: {
            // 权限档（defaultScope）是字符串档位，其余是布尔开关——与 ai-harness-preferences 的口径一致。
            read: async (): Promise<Record<string, string | number | boolean>> => harnessPreferencesPort().read(),
            write: async (changes: Record<string, string | number | boolean>): Promise<void> => harnessPreferencesPort().write(changes),
        },
    };
}
