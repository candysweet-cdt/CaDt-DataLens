// ai-manage-dialogs.js：提示词 / 记忆 / 技能三个管理对话框与 createAppSkill。
// 从 ai-panel.js 拆出（docs/unfinished-plans/structure-cleanup.md 阶段 3），函数体逐字搬移。
// config 为重赋值 let（经 getConfig() 读）；
// 对话框基建（openAIDialog/closeAIDialog/dialogNode/dialogButton）也归本模块（方案 M4 搬入）；浮动窗折叠状态经 ctx 访问器读写。
import {compactRunOf} from '../session/ai-compact-run.ts';
import {aiCtxBannerShow, aiCtxBannerState, aiEstimateTokens, aiTextOf} from '../core/ai-constants.ts';
import {estimateComposerDraft} from '../chat/composer-projection.ts';
import {estimateApiMessagesContext, estimateApiMessagesTokens, estimateMessageTokens} from '../chat/ai-token-estimate.ts';
import {Button, createInput, createModal, createSelect, createSwitch, createTextarea} from '../../core/ui/public.ts';
// 纯函数改 import（依赖倒置 R1）。
import {aiJoinPath, aiPathDir} from '../core/ai-path.ts';
import {el as domEl} from '../../core/dom.ts';
import {skillSourceLabel} from '../skills/ai-skill-scan.ts';
// 纯函数改 import（依赖倒置 R1）。
import {archivedTotalOf} from '../panel/pure-metrics.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';
import type {AIAppConfig, AIAppPrompt, AIFlash, AIPathFn, SessionLike} from '../core/ai-contract-types.ts';
import type {AIDomRefs} from '../panel/ai-dom-refs.ts';
import type {Backend} from '../../types/backend.d.ts';

/**
 * backend.ReadDir / backend.OpenFile 的返回结构。
 *
 * backend.d.ts 里这两个方法标着「待补: DirListing / FileData」，生成器只给了 `unknown`
 * ——收窄 deps 的 backend 到 Backend 之后，`listing.entries` / `info.size` 就必须显式投影。
 * 只声明本模块读到的字段；Go 侧结构补全后应改为直接引用自动生成的类型。
 */
interface AIDirEntry {name?: string; path?: string; size?: number; isDir?: boolean}

interface AIDirListing {entries?: AIDirEntry[]}

interface AIFileData {size?: number; isDir?: boolean; binary?: boolean; large?: boolean; content?: unknown}

/**
 * createAIManageDialogs 的依赖。
 *
 * **类型由本模块内实际的 `ctx.xxx` 用法反推**（依赖倒置第 1 步：
 * 先让 deps-shape 守卫能看见这个工厂，再做契约收口）。值类型一律暂标 any ——
 * 这一步只求「零行为变化地把盲区变成可检查面」，精确签名留给后续按 A/B/D/E 归类时补。
 */
export type AIManageDialogsDeps = {
    /** 宿主界面重绘出口（D 类：散回调收成 1 个契约，见 core/ai-ui-port.ts）。 */
    ui: AIUiPort;
    /** 记忆文件名规则（`名字.md`，1–64 字符）；宿主在工厂顶层定义后注入。 */
    MEMORY_NAME_RULE: RegExp;
    /** 归一化分隔符 / 去尾斜杠（session/ai-session-scope.ts 的 normalizePath）。 */
    aiNormalizePath: AIPathFn<'aiNormalizePath'>;
    /** 通用确认框：action 只在用户确认后执行。 */
    askConfirm: (message: string, action: () => void, okLabel?: string, title?: string) => void;
    /** 组装系统上下文（记忆 / 工作区 / 认知索引）；回执里 `meta` 给 injectionStatusText 渲染状态行。 */
    assembleSystemContext: (session: unknown, attachments: Array<{kind?: string; content?: unknown} & Record<string, unknown>>) => Promise<{meta?: unknown} & Record<string, unknown>>;
    /** Wails 绑定面：本模块用 OpenFile / ShowInFolder / AIReadTextFile 一类。 */
    backend: Backend;
    /** 组装请求消息（endIndex 为 null = 到末尾），返回消息数组。 */
    buildApiMessages: (session: unknown, endIndex: number | null, systemText: string) => unknown;
    /** 会话的上下文窗口（token）。 */
    contextWindowOf: (session: unknown) => number;
    /** 当前会话（无会话时 null）。 */
    currentSession: () => SessionLike | null;
    /** 生效的系统提示词（会话自带 > 模板 > 内置默认）。 */
    effectiveSystemPrompt: (session: unknown) => string;
    /** 面板 DOM 引用表（对话框三件套与提示词/记忆/技能列表都挂在上面）。 */
    el: AIDomRefs;
    /** 状态条 / 提示出口（第二参 true = 错误态）。 */
    flash: AIFlash;
    /** 应用数据目录（记忆与归档侧车的落点）；定位失败会 reject。 */
    getAIAppDir: () => Promise<string>;
    /** 当前会话的附件清单（拼进系统上下文前先取它）：kind 决定用图片/视频/token 估算。 */
    getAttachments: () => Array<{kind?: string; content?: unknown} & Record<string, unknown>>;
    /** 实测 usage 锚点（buildApiMessages 的侧信道）；拿不到返回 null/undefined，调用方退回纯估算。 */
    getBuildAnchor: () => unknown;
    /** 全量 AI 配置（本模块读写 prompts / activePromptId / approvedPaths 等键）。 */
    getConfig: () => AIAppConfig;
    /** 浮动窗是否已折叠（打开对话框前先展开，否则对话框被藏在折叠壳里）。 */
    getFloatCollapsed: () => boolean;
    /** 把注入 meta 渲染成一行人话（「已注入 N 条记忆」）。 */
    injectionStatusText: (meta: unknown) => string;
    /** 丢掉所有会话根的技能缓存（技能清单改动后）。 */
    invalidateSkillsCache: () => void;
    /** 扫技能清单（force = 强扫，跳过缓存）。 */
    listSkillsRaw: (force?: boolean, sessionOverride?: unknown) => Promise<unknown[]>;
    /** 归档侧车按页读回（vacuum 后归档正文只在 sidecar）：返回本页消息与总量。 */
    loadArchivedSidecarPage: (session: unknown) => Promise<{messages?: unknown[]; total?: number; complete?: boolean; error?: string} | null>;
    /** 在系统文件管理器里打开路径。 */
    openPath: (path: string) => void;
    /** 跳设置页指定标签。 */
    openSettings: (page?: string) => void;
    /** 落盘会话（归档 / 记忆改动后）。 */
    persistSessions: () => void;
    /** 弹窗开合后重定位浮层（自绘下拉等）。 */
    positionOverlays: () => void;
    /** 提示词模板按 id 查（找不到返回 null）。 */
    promptById: (id: string) => AIAppPrompt | null;
    /** 会话当前生效的提示词正文（buildApiMessages 的 systemText）。 */
    promptTextOf: (sessionId: string) => string;
    /** 记忆目录解析（无根时返回 `{dir: '', mode: 'none'}`，不 reject）。 */
    resolveMemoryDir: (sessionOverride?: unknown) => Promise<{dir: string; mode: string; project: string}>;
    /** 落盘 AI 配置。 */
    saveAIConfig: () => void;
    /** 上下文门禁回写（宿主 updateSendState / submitText 读同一份状态）。 */
    setCtxGate: (next: {blocked?: boolean; compactBlocked?: boolean; percent?: number} & Record<string, unknown>) => void;
    /** 浮动窗折叠状态写入（打开对话框前展开）。 */
    setFloatCollapsed: (next: boolean) => void;
    /** 面板角标提示（与 flash 不同：不带错误色，用于「已复制」这类轻提示）。 */
    showNote: (text: string, isError?: boolean) => void;
    /** 工具定义占的 token 数（上下文估算的一部分）。 */
    toolsTokenEstimate: (session: unknown) => number;
};

export function createAIManageDialogs(ctx: AIManageDialogsDeps) {
    const el = ctx.el;
    const flash = ctx.flash;
    const askConfirm = ctx.askConfirm;
    const backend = ctx.backend;
    const openPath = ctx.openPath;
    const openSettings = ctx.openSettings;
    const showNote = ctx.showNote;
    const currentSession = ctx.currentSession;
    const persistSessions = ctx.persistSessions;
    const saveAIConfig = ctx.saveAIConfig;
    const positionOverlays = ctx.positionOverlays;
    const buildApiMessages = ctx.buildApiMessages;
    const assembleSystemContext = ctx.assembleSystemContext;
    const effectiveSystemPrompt = ctx.effectiveSystemPrompt;
    const contextWindowOf = ctx.contextWindowOf;
    const toolsTokenEstimate = ctx.toolsTokenEstimate;
    const promptById = ctx.promptById;
    const promptTextOf = ctx.promptTextOf;
    const injectionStatusText = ctx.injectionStatusText;
    const resolveMemoryDir = ctx.resolveMemoryDir;
    const getAIAppDir = ctx.getAIAppDir;
    const listSkillsRaw = ctx.listSkillsRaw;
    const invalidateSkillsCache = ctx.invalidateSkillsCache;
    const aiNormalizePath = ctx.aiNormalizePath;
    const MEMORY_NAME_RULE = ctx.MEMORY_NAME_RULE;
    const getConfig = ctx.getConfig;
    const getAttachments = ctx.getAttachments;
    // 实测 usage 锚点由面板的 buildApiMessages 侧信道提供（拿不到就退回纯估算）
    const getBuildAnchor = ctx.getBuildAnchor;
    // 发送门禁回写宿主（ai-panel 的 updateSendState / submitText 读同一份状态）
    const setCtxGate = ctx.setCtxGate;

    // ---------- 对话框基建（方案 M4 从 ai-panel.js 搬入） ----------
    // 从设置窗打开记忆 / 技能管理时，把对话框临时挂到 body 顶层（盖在设置窗之上），
    // 不再为了显示对话框而关闭设置窗；关闭后放回 AI 面板原位。
    const getFloatCollapsed = ctx.getFloatCollapsed;
    const setFloatCollapsed = ctx.setFloatCollapsed;
    let dialogOnTop = false;
    let dialogHome: any = null;

    function attachDialogTop() {
        if (!el.dialog || dialogOnTop) return;
        if (!dialogHome) dialogHome = el.dialog.parentElement;
        dialogOnTop = true;
        el.dialog.classList.add('ai-dialog-top');
        document.body.appendChild(el.dialog);
    }

    function detachDialogTop() {
        if (!el.dialog || !dialogOnTop) return;
        dialogOnTop = false;
        el.dialog.classList.remove('ai-dialog-top');
        if (dialogHome) dialogHome.appendChild(el.dialog);
    }

    // 静态单例（#ai-dialog 是「容器即遮罩」，卡片 .ai-dialog-card 在内）交给 core/ui/modal-shell。
    // 复用外壳不重建 head：.ai-dialog-head / #ai-dialog-title / .ai-icon-btn 一律原样保留，
    // 所以这里不传 icon / showClose（否则会命中 createDialogDrag 的 .dialog-head 规则，把面板内
    // absolute 卡片改成 fixed 拖出 #ai-panel）。body / foot 每轮由调用方重填，交给 open() 清空。
    let aiDialogShell: any = null;
    function ensureAIDialogShell() {
        if (aiDialogShell || !el.dialog || !el.dialogCard) return aiDialogShell;
        aiDialogShell = createModal({
            id: 'ai-dialog', mask: 'auto', closeOnOutsideClick: false, restoreFocus: true,
            reuseEl: {
                root: el.dialog as HTMLElement,
                card: el.dialogCard as HTMLElement,
                head: (el.dialog.querySelector('.ai-dialog-head') as HTMLElement | null) || undefined,
                title: el.dialogTitle || undefined,
                body: el.dialogBody as HTMLElement,
                foot: el.dialogFoot || undefined,
            },
            beforeOpen: () => { if (getFloatCollapsed && getFloatCollapsed()) setFloatCollapsed(false); },
            onClose: () => { closeAIDialog(); return true; },
        });
        // 静态复用外壳不会重建 head，X 按钮的 click 必须由外壳自持：设置窗走 bootSettings()
        // 而不跑 bindPanelInteractions()，早先把 X 挂在那里导致设置窗内的 AI 弹窗（用量查询 /
        // 记忆 / 技能管理等）点击关闭无反应。按外壳单例绑一次，与 onClose 同收口到 closeAIDialog。
        const closeBtn = el.dialog.querySelector<HTMLButtonElement>('#ai-dialog-close');
        if (closeBtn) closeBtn.addEventListener('click', () => closeAIDialog());
        return aiDialogShell;
    }
    let activeDialogCardClass = '';
    function clearDialogExtras(): void {
        if (activeDialogCardClass && el.dialogCard) {
            el.dialogCard.classList.remove(activeDialogCardClass);
        }
        activeDialogCardClass = '';
        if (el.dialog) {
            el.dialog.querySelectorAll('[data-ai-dialog-extra]').forEach((node: Element) => node.remove());
        }
    }

    function openAIDialog(title: any, bodyNodes: any, footerNodes?: any, options?: any) {
        if (!el.dialog) return;
        clearDialogExtras();
        if (options && options.top) attachDialogTop();
        else if (dialogOnTop) detachDialogTop();
        el.dialog.classList.remove('ai-permission-dialog');
        // 宽弹窗：内容密集的编辑器（生成条目等）在 560px 里太挤，调用方传 options.wide 加宽
        if (el.dialogCard) {
            el.dialogCard.classList.toggle('ai-dialog-card-wide', !!(options && options.wide));
            if (options && options.cardClass) {
                activeDialogCardClass = String(options.cardClass);
                el.dialogCard.classList.add(activeDialogCardClass);
            }
        }
        const shell = ensureAIDialogShell();
        if (!shell) return;
        shell.open({title: title || '', body: (bodyNodes || []).filter(Boolean), footer: footerNodes || []});
    }

    function closeAIDialog() {
        if (!el.dialog) return;
        // 摘 hidden / 出栈 / 清 body·foot 由外壳的 close() 负责（下一轮 open 会再清一次）
        if (aiDialogShell) aiDialogShell.close();
        el.dialog.classList.remove('ai-permission-dialog');
        if (el.dialogCard) el.dialogCard.classList.remove('ai-dialog-card-wide');
        clearDialogExtras();
        detachDialogTop();
    }

    function dialogNode(tag: any, className?: any, text?: any) {
        return domEl(tag, className, text == null ? undefined : String(text));
    }

    function dialogButton(label: any, className?: any, onClick?: any) {
        // Existing consumers supply a class string. The public factory owns the base class.
        const classes = String(className || '').split(/\s+/).filter(cls => cls && cls !== 'dlg-btn');
        return Button({label, className: classes.join(' '), onClick});
    }

    async function showPromptDialog(target?: SessionLike,valid?:()=>boolean,items?:any[]) {
        const session = target || currentSession();
        const stale=()=>{if (!valid || valid()) return false; closeAIDialog(); showNote('会话已变化，请重新打开提示词设置'); return true;};
        if (!session) return;
        const status = dialogNode('div', 'ai-dialog-hint', '注入状态：统计中…');
        const {element: templateDropdown, control: select} = createSelect({attrs: {'aria-label': '模板'}});
        const currentOption = document.createElement('option');
        currentOption.value = '';
        currentOption.textContent = '（当前生效值）';
        select.appendChild(currentOption);
        for (const prompt of getConfig().prompts) {
            const option = document.createElement('option');
            option.value = prompt.id;
            option.textContent = prompt.name + (prompt.id === getConfig().activePromptId ? '（默认）' : '');
            select.appendChild(option);
        }
        select.value = promptById(session.promptTemplateId) ? session.promptTemplateId : '';
        const {control: textarea} = createTextarea({
            spellcheck: false,
            value: effectiveSystemPrompt(session),
        });
        select.addEventListener('change', () => {
            const prompt = promptById(select.value);
            textarea.value = prompt ? prompt.content : effectiveSystemPrompt(session);
        });
        const selectRow = dialogNode('div', 'ai-dialog-field');
        selectRow.append(dialogNode('span', '', '模板'), templateDropdown);
        const textRow = dialogNode('div', 'ai-dialog-field');
        textRow.append(dialogNode('span', '', '系统提示词'), textarea);
        const footer = [
            dialogButton('清除会话覆盖', 'dlg-btn', () => {
                if(stale()) return;
                session.systemPrompt = '';
                session.promptTemplateId = '';
                persistSessions();
                closeAIDialog();
                showNote('已清除本会话的提示词覆盖，恢复默认模板。');
            }),
            dialogButton('取消', 'dlg-btn', closeAIDialog),
            dialogButton('保存到本会话', 'dlg-btn primary', () => {
                if(stale()) return;
                const value = String(textarea.value || '').trim();
                const prompt = promptById(select.value);
                if (!value) {
                    session.systemPrompt = '';
                    session.promptTemplateId = '';
                } else if (prompt && value === prompt.content.trim()) {
                    session.systemPrompt = '';
                    session.promptTemplateId = prompt.id;
                } else {
                    session.systemPrompt = value;
                    session.promptTemplateId = '';
                }
                persistSessions();
                closeAIDialog();
                showNote('已保存本会话提示词（下一轮生效）。');
                ctx.ui.updateContextCount();
            }),
        ];
        openAIDialog('会话提示词', [selectRow, textRow, status], footer);
        try {
            const bundle = await assembleSystemContext(session, items || getAttachments());
            status.textContent = injectionStatusText(bundle.meta);
        } catch (e) {
            status.textContent = '注入状态统计失败：' + ((e as Error)?.message || e);
        }
    }

    function showArchivedDialog() {
        const session = currentSession();
        if (!session) return;
        // 归档 = 内存（vacuum 后新增的压缩）+ 侧车（vacuum 移入的历史，按页读回）。
        const archived = Array.isArray(session.archived) ? session.archived : [];
        const sidecarTotal = typeof archivedTotalOf === 'function'
            ? Math.max(0, Number(archivedTotalOf(session)) || 0) - archived.length
            : 0;
        const body = dialogNode('div', 'ai-mgr-list');
        if (session.summary && session.summary.text) {
            body.appendChild(dialogNode('div', 'ai-dialog-hint', '当前摘要：\n' + session.summary.text));
        }
        if (!archived.length && !sidecarTotal) {
            body.appendChild(dialogNode('div', 'ai-mgr-empty', '没有已归档消息。执行 /compact 后，压缩前的消息会保存在这里（不随请求发送）。'));
        } else {
            if (sidecarTotal) {
                body.appendChild(dialogNode('div', 'ai-mgr-empty', '侧车历史 ' + sidecarTotal + ' 条（已整理入 archive.v1.jsonl）。'));
            }
            const renderRow = (message: any, target = body) => {
                if (!message || !message.role) return;
                const row = dialogNode('div', 'ai-mgr-row');
                const main = dialogNode('div', 'ai-mgr-main');
                const label = message.kind === 'changes-summary'
                    ? '文件改动汇总'
                    : (message.role === 'user'
                        ? (message.app && message.app.label ? '应用 · ' + message.app.label : '用户')
                        : (message.role === 'tool' ? ('工具：' + (message.name || '')) : 'AI'));
                const text = message.kind === 'changes-summary'
                    ? '已编辑 ' + ((message.changes && message.changes.files || []).length) + ' 个文件（详见对话流汇总卡）'
                    : String(message.content || '（无内容）').slice(0, 200);
                main.appendChild(dialogNode('div', 'ai-mgr-name', label));
                main.appendChild(dialogNode('div', 'ai-mgr-meta', text));
                row.appendChild(main);
                target.appendChild(row);
            };
            archived.forEach(message => renderRow(message));
            const sidecarRows = dialogNode('div', 'ai-mgr-sidecar');
            body.appendChild(sidecarRows);
            // 侧车按页读回（100 条/页），「更多」按钮就地追加。
            let sidecarLoaded = 0;
            let lastArchive: unknown = null;
            const moreBtn: any = sidecarTotal
                ? dialogButton('读取侧车历史（剩 ' + sidecarTotal + ' 条）', 'dlg-btn', async () => {
                    if (typeof ctx.loadArchivedSidecarPage !== 'function') return;
                    moreBtn.disabled = true;
                    try {
                        const state = await ctx.loadArchivedSidecarPage(session);
                        const messages = (state && state.messages) || [];
                        if (!state || state.error) {
                            moreBtn.disabled = false;
                            moreBtn.textContent = '重试读取侧车历史';
                            if (state?.error) flash('侧车读取失败：' + state.error, true);
                            return;
                        }
                        if (lastArchive !== messages) {
                            sidecarRows.replaceChildren();
                            sidecarLoaded = 0;
                            lastArchive = messages;
                        }
                        for (const message of messages.slice(sidecarLoaded)) renderRow(message, sidecarRows);
                        sidecarLoaded = messages.length;
                        const remaining = Math.max(0, ((state && state.total) || sidecarTotal) - sidecarLoaded);
                        if (!(state.complete ?? remaining === 0)) {
                            moreBtn.disabled = false;
                            moreBtn.textContent = '读取更多侧车历史';
                        } else {
                            moreBtn.parentElement && moreBtn.remove();
                        }
                    } catch (e) {
                        moreBtn.disabled = false;
                        flash('侧车读取失败：' + String((e as Error)?.message || e), true);
                    }
                })
                : null;
            if (moreBtn) body.appendChild(moreBtn);
        }
        openAIDialog('已归档消息（不发送）', [body], [dialogButton('关闭', 'dlg-btn primary', closeAIDialog)]);
    }

    async function showMemoryDialog(options: any) {
        const top = !!(options && options.top);
        let mem: any;
        try {
            mem = await resolveMemoryDir();
            // workspace 模式下没有会话根（harness 未绑定会话 / 会话沙盒未就绪）时 dir 为空：
            // 再往下 AIEnsureDir('') 会落到盘符根、aiJoinPath('', name) 会拼出 /MEMORY.md
            // （独立审查 🟡）。这里直接按「不可用」收口，不进入后续流程。
            if (!mem || !mem.dir) {
                showNote('当前会话未绑定工作区，记忆不可用：请先绑定工作区，或把记忆模式改为「应用数据」', true);
                return false;
            }
            if (backend.AIEnsureDir) await backend.AIEnsureDir(mem.dir);
        } catch (e) {
            showNote('读取记忆目录失败：' + ((e as Error)?.message || e), true);
            return false;
        }
        const pathBox = dialogNode('div', 'ai-mgr-path', '模式：' + mem.mode + '\n目录：' + mem.dir);
        pathBox.style.whiteSpace = 'pre-wrap';
        const list = dialogNode('div', 'ai-mgr-list');
        const newRow = dialogNode('div', 'ai-dialog-field');
        const {control: nameInput} = createInput({
            className: 'dlg-input ai-settings-input',
            placeholder: '新文件名，如 user-preferences.md',
            spellcheck: false,
        });
        newRow.append(dialogNode('span', '', '新建文件'), nameInput,
            dialogButton('创建', 'dlg-btn', async () => {
                const name = String(nameInput.value || '').trim();
                if (!MEMORY_NAME_RULE.test(name) || name.includes('..')) {
                    flash('记忆文件名无效（安全字符，且以 .md 结尾）', true);
                    return;
                }
                try {
                    await backend.SaveFile(aiJoinPath(mem.dir, name), '', 'lf', false, 'utf-8');
                    nameInput.value = '';
                    await reload();
                } catch (e) {
                    flash('创建失败：' + ((e as Error)?.message || e), true);
                }
            }));

        async function reload() {
            list.innerHTML = '';
            let entries: any[] = [];
            try {
                const listing = await backend.ReadDir(mem.dir, 200) as AIDirListing | null;
                entries = ((listing && listing.entries) || []).filter((entry) => !entry.isDir);
            } catch (e) {
                entries = [];
            }
            if (!entries.length) {
                list.appendChild(dialogNode('div', 'ai-mgr-empty', '记忆目录为空。AI 在任意权限下都可通过 memory_write 写入。'));
                return;
            }
            entries.sort((a: any, b: any) => String(a.name).localeCompare(String(b.name)));
            for (const entry of entries) {
                const row = dialogNode('div', 'ai-mgr-row');
                const main = dialogNode('div', 'ai-mgr-main');
                main.appendChild(dialogNode('div', 'ai-mgr-name', entry.name));
                let size = Number(entry.size);
                if (!Number.isFinite(size)) {
                    try {
                        const info = await backend.OpenFile(entry.path, 'auto') as AIFileData | null;
                        size = Number(info && info.size);
                    } catch (e) {
                        size = NaN;
                    }
                }
                const meta: any[] = [];
                if (Number.isFinite(size)) meta.push(size + ' 字节');
                main.appendChild(dialogNode('div', 'ai-mgr-meta', meta.join(' · ')));
                const actions = dialogNode('div', 'ai-mgr-actions');
                actions.appendChild(dialogButton('打开', 'dlg-btn', () => openPath(entry.path)));
                actions.appendChild(dialogButton('删除', 'dlg-btn', () => {
                    askConfirm('删除记忆文件「' + entry.name + '」？（移入回收站）', async () => {
                        try {
                            if (!backend.DeleteEntry) throw new Error('当前版本不支持删除');
                            await backend.DeleteEntry(entry.path);
                            await reload();
                        } catch (e) {
                            flash('删除失败：' + ((e as Error)?.message || e), true);
                        }
                    }, '删除', '删除记忆文件');
                }));
                row.append(main, actions);
                list.appendChild(row);
            }
        }

        const modeButton = dialogButton(getConfig().memoryMode === 'app' ? '切换到工作区模式' : '切换到应用数据模式', 'dlg-btn', () => {
            getConfig().memoryMode = getConfig().memoryMode === 'app' ? 'workspace' : 'app';
            saveAIConfig();
            closeAIDialog();
            showMemoryDialog({top});
        });
        const footer = [
            dialogButton('在设置中打开', 'dlg-btn', () => { closeAIDialog(); openSettings('context'); }),
            modeButton,
            dialogButton('刷新', 'dlg-btn', reload),
            dialogButton('关闭', 'dlg-btn primary', closeAIDialog),
        ];
        openAIDialog('记忆管理', [pathBox, list, newRow], footer, {top});
        await reload();
        // Confirm this request's newly allocated body, never an older dialog.
        return pathBox.isConnected && !!el.dialog?.contains(pathBox) && pathBox.getClientRects().length > 0;
    }


    async function createAppSkill(name: any, description: any) {
        const app = aiNormalizePath(await getAIAppDir());
        if (!app) throw new Error('无法定位应用数据目录');
        const dirName = String(name || '').replace(/[\\/:*?"<>|]/g, '-').trim();
        if (!dirName) throw new Error('技能名称不能为空');
        const skillDir = aiJoinPath(aiJoinPath(app, 'ai-skills'), dirName);
        const file = aiJoinPath(skillDir, 'SKILL.md');
        if (backend.AIEnsureDir) await backend.AIEnsureDir(skillDir);
        const content = [
            '---',
            'name: ' + JSON.stringify(String(name)),
            'description: ' + JSON.stringify(String(description || '（待补充）')),
            '---',
            '',
            '# ' + name,
            '',
            '（在此编写技能指令：说明何时使用、步骤、注意事项。）',
        ].join('\n');
        await backend.SaveFile(file, content, 'lf', false, 'utf-8');
        invalidateSkillsCache();
        return file;
    }

    // 分组折叠状态在 AI 面板生命周期内保留：刷新 / 重开对话框不重置，内置组默认收起。
    const skillGroupCollapsed: Record<string, boolean> = {custom: false, builtin: true};

    async function showSkillsDialog(options: any) {
        const top = !!(options && options.top);
        const list = dialogNode('div', 'ai-mgr-list ai-skills-list');
        const status = dialogNode('div', 'ai-dialog-hint', '同名技能按以下顺序优先使用。工作区 .cadt/skills > 工作区 .agents/skills > 插件 > 应用数据 ai-skills > 用户 ~/.agents/skills > 内置。自动索引只列短摘要，使用时再加载正文。');
        const newRow = dialogNode('div', 'ai-dialog-field');
        const {control: nameInput} = createInput({
            className: 'dlg-input ai-settings-input',
            placeholder: '技能名称',
            spellcheck: false,
        });
        const {control: descInput} = createInput({
            className: 'dlg-input ai-settings-input',
            placeholder: '描述（一句话）',
            spellcheck: false,
        });
        newRow.append(dialogNode('span', '', '新建技能'), nameInput, descInput,
            dialogButton('创建', 'dlg-btn', async () => {
                const name = String(nameInput.value || '').trim();
                if (!name) {
                    flash('技能名称不能为空', true);
                    return;
                }
                try {
                    const file = await createAppSkill(name, String(descInput.value || '').trim());
                    nameInput.value = '';
                    descInput.value = '';
                    flash('已创建技能：' + file);
                    await reload();
                } catch (e) {
                    flash('创建技能失败：' + ((e as Error)?.message || e), true);
                }
            }));

        function toggleSkill(skill: any, enabled: any) {
            const disabled = new Set((getConfig().disabledSkills || []).map((value: any) => String(value).toLowerCase()));
            if (enabled) disabled.delete(skill.name.toLowerCase());
            else disabled.add(skill.name.toLowerCase());
            getConfig().disabledSkills = [...disabled];
            saveAIConfig();
            invalidateSkillsCache();
            ctx.ui.updateContextCount();
        }

        // 「不在 AI 索引」开关：只隐藏系统提示词里的索引行；技能仍可被输入框附加与 skill_use 加载
        function toggleHidden(skill: any, inIndex: any) {
            const hidden = new Set((getConfig().hiddenSkills || []).map((value: any) => String(value).toLowerCase()));
            if (inIndex) hidden.delete(skill.name.toLowerCase());
            else hidden.add(skill.name.toLowerCase());
            getConfig().hiddenSkills = [...hidden];
            saveAIConfig();
            invalidateSkillsCache();
            ctx.ui.updateContextCount();
        }

        async function reload() {
            list.innerHTML = '';
            list.classList.remove('ai-skills-list');
            let skills: any[] = [];
            try {
                skills = await listSkillsRaw(true);
            } catch (e) {
                list.appendChild(dialogNode('div', 'ai-mgr-empty', '读取技能失败：' + ((e as Error)?.message || e)));
                return;
            }
            if (!skills.length) {
                list.appendChild(dialogNode('div', 'ai-mgr-empty', '还没有技能。把 SKILL.md 放进技能目录即可。'));
                return;
            }
            list.classList.add('ai-skills-list');
            function appendRow(skill: any, host: any) {
                const row = dialogNode('div', 'ai-mgr-row');
                const check = document.createElement('input');
                check.type = 'checkbox';
                check.checked = !skill.disabled;
                check.dataset.tip = '启用 / 禁用该技能';
                check.addEventListener('change', () => {
                    toggleSkill(skill, check.checked);
                    status.textContent = '已' + (check.checked ? '启用' : '禁用') + '技能：' + skill.name + '（下一轮生效）';
                });
                const hiddenWrap = document.createElement('span');
                hiddenWrap.className = 'ai-mgr-hidden-toggle';
                hiddenWrap.appendChild(document.createTextNode('索引'));
                const hiddenSwitch = createSwitch({
                    checked: !skill.hidden,
                    title: '开 = 出现在 AI 系统提示词的技能索引；关 = 只隐藏索引，仍可手动附加或用 skill_use 加载',
                });
                hiddenSwitch.control.addEventListener('change', () => {
                    toggleHidden(skill, hiddenSwitch.control.checked);
                    status.textContent = '已' + (hiddenSwitch.control.checked ? '列入' : '移出') + 'AI 索引：' + skill.name + '（下一轮生效）';
                });
                hiddenWrap.appendChild(hiddenSwitch.element);
                const main = dialogNode('div', 'ai-mgr-main');
                const isBuiltin = skill.source === 'builtin';
                const sourceLabel = skillSourceLabel(skill.source);
                const nameRow = dialogNode('div', 'ai-mgr-name');
                nameRow.appendChild(document.createTextNode(skill.name));
                if (skill.category) nameRow.appendChild(dialogNode('span', 'ai-mgr-tag', skill.category));
                nameRow.appendChild(dialogNode('span', 'ai-mgr-tag' + (isBuiltin ? ' ai-mgr-tag-builtin' : ''), sourceLabel));
                main.appendChild(nameRow);
                main.appendChild(dialogNode('div', 'ai-mgr-meta', skill.description));
                if (skill.dependencies) main.appendChild(dialogNode('div', 'ai-mgr-meta', '可选环境 · ' + skill.dependencies));
                const actions = dialogNode('div', 'ai-mgr-actions');
                if (skill.path) {
                    actions.appendChild(dialogButton('打开', 'dlg-btn', () => openPath(skill.path)));
                    actions.appendChild(dialogButton('目录', 'dlg-btn', () => {
                        const dir = aiPathDir(skill.path);
                        if (backend.ShowInFolder) backend.ShowInFolder(dir);
                        else openPath(dir);
                    }));
                }
                row.append(check, hiddenWrap, main, actions);
                host.appendChild(row);
            }

            function appendGroup(key: any, title: any, note: any, items: any, builtinGroup?: any) {
                if (!items.length) return;
                const collapsed = !!skillGroupCollapsed[key];
                const head = document.createElement('button');
                head.type = 'button';
                head.className = 'ai-mgr-group' + (builtinGroup ? ' ai-mgr-group-builtin' : '');
                head.setAttribute('aria-expanded', String(!collapsed));
                                head.appendChild(dialogNode('span', 'ai-mgr-group-arrow', ''));
                head.appendChild(dialogNode('span', 'ai-mgr-group-title', title));
                head.appendChild(dialogNode('span', 'ai-mgr-group-count', items.length + ' 个'));
                if (note) head.appendChild(dialogNode('span', 'ai-mgr-group-note', note));
                const body = dialogNode('div', 'ai-mgr-group-items' + (collapsed ? ' ai-mgr-group-collapsed' : ''));
                head.addEventListener('click', () => {
                    const next = !skillGroupCollapsed[key];
                    skillGroupCollapsed[key] = next;
                    head.setAttribute('aria-expanded', String(!next));
                    body.classList.toggle('ai-mgr-group-collapsed', next);
                });
                list.appendChild(head);
                for (const skill of items) appendRow(skill, body);
                list.appendChild(body);
            }

            // 内置（随应用分发）与用户 / 自定义（工作区、应用数据、用户目录）分开列：
            // 用户自己的技能放前面且带来源徽标，内置组默认折叠；列表固定高度内部滚动、组头吸顶。
            appendGroup('custom', '用户 / 自定义技能', '工作区 · 应用 · 用户目录，可打开编辑', skills.filter((skill: any) => skill.source !== 'builtin'));
            appendGroup('builtin', '内置技能', '随应用分发，版本更新自动刷新', skills.filter((skill: any) => skill.source === 'builtin'), true);
        }

        const footer = [
            dialogButton('刷新', 'dlg-btn', async () => { await reload(); }),
            dialogButton('关闭', 'dlg-btn primary', closeAIDialog),
        ];
        openAIDialog('技能管理', [status, list, newRow], footer, {top});
        await reload();
    }

    // ---------- 上下文压缩 / 超限提示 / init ----------

    // 请求体积估算（estimateMessageTokens / estimateApiMessagesTokens / usageContextTokens /
    // estimateApiMessagesContext）下沉到 chat/ai-token-estimate.ts：回合执行器也要用，
    // 而它本来就是纯函数。四个名字仍从本工厂返回，调用点零改动。

    // 只有持有输入视图的调用方才计入草稿，后台会话不借用面板输入。
    // 无参调用 = 面板当前会话，行为不变。
    function estimateCurrentTokens(sessionOverride?: any,draft?:{input:HTMLElement;items:any[]}) {
        const session = sessionOverride || currentSession();
        const messages = buildApiMessages(session, null, promptTextOf(session && session.id));
        // 有实测锚点就用锚点 + 增量，否则退回全量字符估算（与旧行为一致）
        const built = estimateApiMessagesContext(messages, getBuildAnchor ? getBuildAnchor() : null);
        let tokens = built.tokens;
        if(draft) tokens+=estimateComposerDraft(draft.input,draft.items);
        else if(!sessionOverride) tokens+=estimateComposerDraft(el.input,getAttachments());
        if (!built.measured) tokens += toolsTokenEstimate(session);
        const windowSize = contextWindowOf(session);
        return {tokens, windowSize, percent: windowSize > 0 ? tokens / windowSize : 0};
    }

    // 上下文提醒条的会话内关闭态：session → 关闭时的整数百分比；再涨 5% 才重新提醒。
    // WeakMap 挂会话对象，会话删除即回收；压缩后百分比回落自然隐藏，不受关闭态影响。
    const ctxBannerDismissed = new WeakMap();

    function updateCtxBanner(viewHost?:{session:any;refs:any;estimate:ReturnType<typeof estimateCurrentTokens>;gate:any}) {
        return paintBanner(viewHost?.refs || el,viewHost);
    }
    function paintBanner(el:any,host?:Parameters<typeof updateCtxBanner>[0]):ReturnType<typeof estimateCurrentTokens>|undefined {
        if (!el.ctxBanner) return;
        const estimate = host?.estimate || estimateCurrentTokens();
        const {tokens, windowSize, percent} = estimate;
        const session = host?.session || currentSession();
        const dismissedAt = session ? ctxBannerDismissed.get(session) : null;
        const show = aiCtxBannerShow(percent, dismissedAt);
        // 状态与文案单一来源 aiCtxBannerState；blocked 与显隐无关（× 关闭后发送门禁仍在）
        const view = aiCtxBannerState(percent, tokens, windowSize);
        if(host) Object.assign(host.gate,{blocked:view.blocked,compactBlocked:view.compactBlocked,percent});
        else if (setCtxGate) setCtxGate({blocked: view.blocked, compactBlocked: view.compactBlocked, percent});
        // 超过 100% 时整体压缩请求发不出去，但 startCompact 有超窗兜底（按窗口比例截断转录），
        // 压缩仍可用、只是摘要略粗。按钮保持「压缩上下文」可点，仅补一句预期说明。
        // 已排队优先：生成中点过压缩后，banner 与弹层按钮保持同一个可见态（再点 = 取消）。
        if (el.ctxCompact) {
            const running = compactRunOf(session?.id);
            const queued = !!(session && session.pendingCompact && !running);
            el.ctxCompact.disabled = !!running?.committing;
            el.ctxCompact.classList.toggle('is-queued', queued);
            el.ctxCompact.removeAttribute('aria-disabled');
            if (running) {
                el.ctxCompact.textContent = running.committing ? '正在保存压缩结果' : '取消本次压缩';
                el.ctxCompact.dataset.tip = '只取消摘要，不停止主任务';
            } else if (queued) {
                el.ctxCompact.textContent = '已排队 · 点击取消';
                el.ctxCompact.dataset.tip = '当前回复或工具组结束后尝试压缩，点击取消';
            } else {
                el.ctxCompact.textContent = '压缩上下文';
                if (view.compactBlocked) {
                    el.ctxCompact.dataset.tip = '已超过模型上限：本次压缩只喂入最近的转录，摘要会略粗';
                } else {
                    delete el.ctxCompact.dataset.tip;
                }
            }
        }
        const wasHidden = el.ctxBanner.classList.contains('hidden');
        el.ctxBanner.classList.toggle('hidden', !show);
        el.ctxBanner.classList.toggle('is-over', show && view.state === 'over');
        if (!host && wasHidden !== !show) positionOverlays();
        if (show && el.ctxBannerText) el.ctxBannerText.textContent = view.text;
        return estimate;
    }

    // 点 × 关闭提醒：记下当前百分比（会话内），上下文再涨 5% 才重新出现
    function dismissCtxBanner(host?:Parameters<typeof updateCtxBanner>[0]) {
        if(host){
            ctxBannerDismissed.set(host.session,Math.round(host.estimate.percent*100));
            host.refs.ctxBanner.classList.add('hidden');
            return;
        }
        const session = currentSession();
        if (session) ctxBannerDismissed.set(session, Math.round(estimateCurrentTokens().percent * 100));
        if (!el.ctxBanner) return;
        el.ctxBanner.classList.add('hidden');
        positionOverlays();
    }
    return {showPromptDialog, showMemoryDialog, createAppSkill, showSkillsDialog, updateCtxBanner, dismissCtxBanner,
        openAIDialog, closeAIDialog, dialogNode, dialogButton,
        showArchivedDialog, estimateMessageTokens, estimateApiMessagesTokens, estimateApiMessagesContext, estimateCurrentTokens};
}
