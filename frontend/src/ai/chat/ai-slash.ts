// ai-slash.ts：斜杠命令（/context /compact /clear /help /model /export /memory /schedule /skill /plan /init /patch /diff /worktree）
// 与技能补全：指令固定在前、技能在后分区显示；/技能名 立即发送（只发 skill），/技能名 参数 连原文一起发（生成中由 sendComposerMessage 排队）。
// slashState 由面板与输入区共享（引用稳定、仅属性级读写），经 ctx 注入。
import {AI_COMMANDS, BRIDGE_REPLY_COMMAND, BRIDGE_SEND_COMMAND, aiClamp} from '../core/ai-constants.ts';
// 纯函数改 import（依赖倒置 R1）。
import {skillSourceLabel} from '../skills/ai-skill-scan.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';
import type {AIDomRefs} from '../panel/ai-dom-refs.ts';
import type {AIFlash} from '../core/ai-contract-types.ts';

// 面板注入的宽 ctx 与命令/技能动态对象，统一用 Dict 承载，逐字段收窄。
type Dict = Record<string, any>;

// ---------- 纯函数（测试见 frontend/test/ai/ai-slash.test.ts） ----------

// 指令按前缀过滤（历史口径）；技能名用 includes（/err 也能命中 app-error-log）；均大小写不敏感
export function filterSlashCommands(commands: Dict[], query: unknown): Dict[] {
    const q = String(query || '').toLowerCase();
    return commands.filter((cmd: Dict) => cmd.name.slice(1).toLowerCase().startsWith(q));
}

export function filterSlashSkills(skills: Dict[], query: unknown): Dict[] {
    const q = String(query || '').toLowerCase();
    return skills.filter((skill: Dict) => String(skill.name || '').toLowerCase().includes(q));
}

// 提取「/技能名」之后的参数文本；首 token 与技能名大小写不敏感比对，不匹配返回空串
export function extractSlashArgs(text: unknown, skillName: unknown): string {
    const trimmed = String(text || '').trim();
    const firstToken = trimmed.split(/\s+/)[0] || '';
    if (firstToken.toLowerCase() !== '/' + String(skillName || '').toLowerCase()) return '';
    return trimmed.slice(firstToken.length).trim();
}

// 斜杠技能调用的发送决策（纯函数，可单测）：两种都立即发起一轮，区别只在文案——
// 无参数 → textToSend 为空串，只发 skill（正文随附件 <skill_manual> 注入，空文案由 startSessionTurn 补占位）；
// 带参数 → textToSend 为原文（/技能名 参数），连同 skill 附件一起发。
// 对齐主流 harness（dsh / opencode / cline / codex / pi / ZCode）「选中即作为本轮请求」的语义，
// 不再让用户「继续输入需求 / 等下一轮」。
export function slashSkillInvocation(text: unknown, skillName: unknown): {args: string, textToSend: string} {
    const args = extractSlashArgs(text, skillName);
    return {args, textToSend: args ? String(text || '').trim() : ''};
}

// 选中项滚动跟随的增量（纯函数，可单测）：row 完全在 box 内返回 0；
// 露在可视区上方返回负增量（贴顶对齐）、露在下方返回正增量（贴底对齐）。
// 口径同 explorer.js 的「nearest」——不用 scrollIntoView，避免连带滚动祖先容器。
export function slashScrollDelta(box: DOMRect | null | undefined, row: DOMRect | null | undefined): number {
    if (!box || !row) return 0;
    if (row.top < box.top) return row.top - box.top;
    if (row.bottom > box.bottom) return row.bottom - box.bottom;
    return 0;
}

// 「/技能名」按首 token 精确命中（去掉前导 /，大小写不敏感）；不命中返回 null
export function findSkillBySlashToken(skills: Dict[] | null | undefined, token: unknown): Dict | null {
    const name = String(token || '').trim().replace(/^\/+/, '').toLowerCase();
    if (!name) return null;
    for (const skill of skills || []) {
        if (String((skill && skill.name) || '').toLowerCase() === name) return skill;
    }
    return null;
}

/**
 * createAISlash 的依赖（由模块内实际用法反推，值类型暂标 any）。
 *
 * 依赖倒置第 1 步：先让 deps-shape 守卫能看见这个工厂，再做契约收口。
 */
/** 技能条目里斜杠补全读的字段（其余字段由插件定义，本模块不看）。 */
export type AISlashSkill = {
    name: string;
    description?: string;
    /** 来源标签（工作区 / 应用 / 用户 / 内置），由宿主的 skillSourceLabel 渲染。 */
    source?: string;
    path?: string;
    content?: string;
};

/** 斜杠补全挂到输入区附件条的载荷（`/技能名` 与技能菜单同一个 addAttachment）。 */
export type AISlashAttachment = {
    kind: string;
    label: string;
    path?: string;
    content?: string;
};

/**
 * 斜杠补全的共享状态（与 `ai-composer.ts` 是**同一只可变对象**：本模块写 open / index / items，
 * 输入区读它做 Tab 补齐与方向键兜底）。`items` 的元素形状是建项方（补全表）的事，
 * 这里只声明「可下标 + 有长度」。
 */
type AISlashStateRef = {
    filePending?: boolean;
    navigated?: boolean;
    open: boolean;
    /** 当前高亮下标。 */
    index: number;
    /** 补全项（斜杠命令 / 技能 / @ 引用…）。 */
    items: Array<Record<string, unknown>>;
};

/**
 * createAISlash 的依赖。
 *
 * 值类型按**本模块内实际的 `ctx.xxx` 用法**写（依赖倒置第 1 步起的形式是「一律 any」，
 * deps 契约类型化 S5 把它收窄到真实签名）。三条口径：
 * - 横切概念取 S0 类型（`el` → `AIDomRefs`、`showNote` → `AIFlash`）；
 * - 可缺省的能力显式写 `X | null`（`openSchedulesPage` 在悬浮窗 / 测试桩里可能不注入，
 *   代码里有 `typeof … === 'function'` 的降级分支）；
 * - 参数是宿主的任意内建对象（会话、命令参数）时写 `string` / `unknown`，不写 `any`。
 */
type SlashWorkspace = {
    scopeRoot: () => string;
    sessionId: () => string;
    findFiles: (root: string, pattern: string) => Promise<{files?: {name:string; path:string; dir:string}[]} | null>;
    joinPath: (root: string, rel: string) => string;
    /** `/worktree`：按标签建隔离工作区（面板直连，不经模型回合）；null = 未创建。 */
    createWorktree: (label: string, opts?: {provider: 'snapshot'}) => Promise<{name?: string; branch?: string; provider?: string} | null>;
};

export type AISlashDeps = {
    workspace: SlashWorkspace;
    /** 宿主界面重绘出口（D 类：散回调收成 1 个契约，见 core/ai-ui-port.ts）。 */
    ui: AIUiPort & {openSide?: (question: string) => boolean};
    /** 把技能挂到输入区附件条；返回是否真的挂上（false = 触上限 / 被拒）。 */
    addAttachment: (item: AISlashAttachment) => boolean;
    /** 按名字挂技能（`/技能名` 与技能菜单同一条路）。 */
    attachSkillByName: (name: string) => Promise<unknown>;
    /** `/clear`：清空当前会话。 */
    clearCurrentSession: () => void;
    /** `/context`：上下文占用摘要文案。 */
    contextSummaryText: () => Promise<string>;
    el: AIDomRefs;
    /** `/export`：导出当前会话。 */
    exportSession: () => unknown;
    /** `/plan`：切换 / 提交计划模式的参数处理。 */
    handlePlanCommand: (arg: string) => unknown;
    /** 技能扫描（force = 强扫，跳过 TTL 缓存）。 */
    listSkills: (force?: boolean) => Promise<AISlashSkill[]>;
    /** `/schedule`：打开定时任务应用页面（未注入时降级为 openSettings('schedules')）。 */
    openSchedulesPage: (() => void) | null;
    /** 打开设置页（可指定 pane）。 */
    openSettings: (pane?: string) => void;
    /** 浮层重定位（补全列表展开 / 收起后要重算锚点）。 */
    positionOverlays: () => void;
    /** 输入框随内容重算高度（补齐 / 收起补全后调用）。 */
    resizeInput: () => void;
    /** `/init`：写 AGENTS.md 引导。 */
    runInitAgentsMd: () => Promise<unknown>;
    /** 直接发一条消息（技能直发）。 */
    sendComposerMessage: (text: string) => unknown;
    sendBridgeMessage: (participant: string, content: string, replyTo: string) => Promise<void>;
    /** `/memory`：记忆弹层。 */
    showMemoryDialog: () => Promise<unknown>;
    /** `/model`：模型选择器。 */
    showModelPicker: () => void;
    /** 提示条（第二参 true = 错误态）。 */
    showNote: AIFlash;
    /** `/skills`：技能管理弹层。 */
    showSkillsDialog: () => Promise<unknown>;
    /** 斜杠补全的共享状态（与 ai-composer 同一只对象）。 */
    slashState: AISlashStateRef;
    /** `/compact`：手动压缩（可带指令）。 */
    startCompact: (opts?: {instruction?: string}) => unknown;
};

export function createAISlash(ctx: AISlashDeps, allowed?: ReadonlySet<string>) {
    const commandsForHost = allowed ? AI_COMMANDS.filter(c => allowed.has(c.name)) : AI_COMMANDS;
    const el = ctx.el;
    const slashState = ctx.slashState;
    const positionOverlays = ctx.positionOverlays;
    const resizeInput = ctx.resizeInput;
    const contextSummaryText = ctx.contextSummaryText;
    const startCompact = ctx.startCompact;
    const clearCurrentSession = ctx.clearCurrentSession;
    const showNote = ctx.showNote;
    const showModelPicker = ctx.showModelPicker;
    const exportSession = ctx.exportSession;
    const showMemoryDialog = ctx.showMemoryDialog;
    const openSettings = ctx.openSettings;
    // /schedule 走定时任务应用页面标签页（悬浮窗降级回对话框）
    const openSchedulesPage = typeof ctx.openSchedulesPage === 'function' ? ctx.openSchedulesPage : null;
    const attachSkillByName = ctx.attachSkillByName;
    const showSkillsDialog = ctx.showSkillsDialog;
    const handlePlanCommand = ctx.handlePlanCommand;
    const runInitAgentsMd = ctx.runInitAgentsMd;
    const listSkills = ctx.listSkills;
    const addAttachment = ctx.addAttachment;
    const sendComposerMessage = ctx.sendComposerMessage;

    // 技能列表缓存：面板构造即预热（listSkills 自带 5s 缓存），输入 / 时基本已就位，补全可以全同步渲染、不闪烁；
    // 首载在途时 updateSlash 才走异步补渲染兜底。
    //
    // 缓存必须能过期：早先这里「命中一次就永不刷新」，面板若在打开工作区之前预热（启动时 AI 面板本就是开着的），
    // 工作区里的技能（.cadt/skills、.agents/skills）就被永久漏掉——补全与 /技能名 判未知命令，而 skill_use / /skill /
    // 技能菜单走 listSkills(true) 强扫又能加载。TTL 与面板缓存同口径，另给显式 invalidateSkills。
    const SKILLS_TTL_MS = 5000;
    let skillsCache: Dict[] | null = null;
    let skillsAt = 0;
    let skillsPromise: Promise<Dict[]> | null = null;
    let renderSeq = 0;

    // 尽力而为：技能列表读不到就不显示技能区，指令补全不受影响
    function refreshSkills(force?: boolean): Promise<Dict[]> {
        if (skillsPromise) return skillsPromise;
        skillsPromise = Promise.resolve()
            .then(() => listSkills(force === true))
            .then((skills: Dict[]) => { skillsCache = skills; skillsAt = Date.now(); return skills; })
            .catch(() => { skillsCache = skillsCache || []; skillsAt = Date.now(); return skillsCache; })
            .then((skills: Dict[]) => { skillsPromise = null; return skills; });
        return skillsPromise;
    }

    function skillsFresh() {
        return !!skillsCache && Date.now() - skillsAt < SKILLS_TTL_MS;
    }

    function ensureSkills(): Promise<Dict[] | null> {
        if (skillsFresh()) return Promise.resolve(skillsCache);
        return refreshSkills(false);
    }

    // 技能管理里新建 / 启停 / 改名后由面板调用：清空缓存立即重扫
    function invalidateSkills(): Promise<Dict[] | null> {
        skillsCache = null;
        skillsAt = 0;
        return ensureSkills();
    }

    // ---------- 斜杠命令 ----------

    let fileTimer: ReturnType<typeof setTimeout> | undefined;
    function hideSlash() {
        ++renderSeq;
        clearTimeout(fileTimer);
        slashState.filePending = false;
        slashState.navigated = false;
        slashState.open = false;
        slashState.index = 0;
        slashState.items = [];
        if (el.slash) {
            el.slash.classList.add('hidden');
            el.slash.innerHTML = '';
        }
    }

    function commandEntry(cmd: Dict): Dict {
        return {type: 'command', name: cmd.name, desc: cmd.desc};
    }

    function skillEntry(skill: Dict): Dict {
        return {
            type: 'skill',
            name: '/' + skill.name,
            desc: (skillSourceLabel(skill.source) || '') + (skill.description ? ' · ' + skill.description : ''),
            skill,
        };
    }

    // 只换 selected 高亮，不动 DOM 结构（方向键 / 鼠标悬停共用）
    function syncSelectedClass(): void {
        if (!el.slash) return;
        el.slash.querySelectorAll('.ai-slash-item').forEach((row: Element) => {
            row.classList.toggle('selected', Number((row as HTMLElement).dataset.aiSlashIndex) === slashState.index);
        });
    }

    // 让选中项留在可视区：容器自己滚（.ai-slash 是 max-height + overflow:auto 的滚动容器）
    function scrollSelectedIntoView(): void {
        const list = el.slash;
        if (!list) return;
        const selected = list.querySelector('.ai-slash-item.selected');
        if (!selected) return;
        const delta = slashScrollDelta(list.getBoundingClientRect(), selected.getBoundingClientRect());
        if (delta) list.scrollTop += delta;
    }

    // 方向键移动选中：只切高亮 + 滚动跟随，**不重建列表**。
    // 重建（updateSlash → renderSlash 的 innerHTML=''）会把 scrollTop 归零，
    // 选中项一离开首屏就跑到可视区外——这正是「方向键选中了但滚轮不跟」的根因。
    // 列表内容只由输入框文本决定，value 没变时切高亮与重建等价。
    function moveSlashSelection(delta: number): boolean {
        if (!slashState.open || !slashState.items.length) return false;
        slashState.navigated = true;
        slashState.index = aiClamp(slashState.index + delta, 0, slashState.items.length - 1);
        syncSelectedClass();
        scrollSelectedIntoView();
        return true;
    }

    function renderSlash(items: Dict[]): void {
        if (!items.length) {
            hideSlash();
            return;
        }
        slashState.items = items;
        slashState.index = aiClamp(slashState.index, 0, items.length - 1);
        slashState.open = true;
        el.slash.innerHTML = '';
        let headerPlaced = false;
        items.forEach((entry: Dict, index: number) => {
            // 分区标题放在第一个技能条目前：指令固定在前、技能在后
            if ((entry.type === 'skill' || entry.type === 'file') && !headerPlaced) {
                headerPlaced = true;
                const header = document.createElement('div');
                header.className = 'ai-slash-header';
                header.textContent = entry.type === 'file' ? '引用文件 · Tab 或 Enter 选择' : '技能';
                el.slash.appendChild(header);
            }
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'ai-slash-item' + (index === slashState.index ? ' selected' : '');
            item.dataset.aiSlashIndex = String(index);
            if (entry.type === 'file') item.classList.add('ai-file-option');
            const name = document.createElement('span');
            name.textContent = entry.name;
            const desc = document.createElement('span');
            desc.className = 'ai-slash-desc';
            desc.textContent = entry.desc;
            item.append(name, desc);
            item.addEventListener('click', () => {
                slashState.index = index;
                runSlashCommand(items[index]);
            });
            item.addEventListener('mousemove', () => {
                if (slashState.index === index) return;
                slashState.index = index;
                syncSelectedClass();
            });
            el.slash.appendChild(item);
        });
        el.slash.classList.remove('hidden');
        // 重建后把选中项重新纳入视野：过滤条件变化会收缩列表、index 被 clamp，
        // 用户也可能刚用滚轮停在半途（innerHTML 重建会重置 scrollTop）。
        scrollSelectedIntoView();
        positionOverlays();
    }

    function fileHint(message: string) {
        const hint = document.createElement('div');
        hint.className = 'ai-slash-header';
        hint.textContent = message;
        el.slash.replaceChildren(hint);
        el.slash.classList.remove('hidden');
        positionOverlays();
    }

    function suggestFiles(value: string, end: number, token: string) {
        hideSlash();
        slashState.filePending = true;
        const root = ctx.workspace.scopeRoot();
        const session = ctx.workspace.sessionId();
        if (!root) return fileHint('打开工作区后可用 @ 引用文件');
        const seq = renderSeq;
        const current = () => seq === renderSeq && session === ctx.workspace.sessionId() && root === ctx.workspace.scopeRoot() &&
            el.input.value === value && el.input.selectionStart === end && el.input.selectionEnd === end;
        const query = token.slice(1).replaceAll('\\', '/');
        const pattern = (query.includes('/') ? '**' : '*') + query + '*';
        fileTimer = setTimeout(async () => {
            if (!current()) return;
            try {
                const result = await ctx.workspace.findFiles(root, pattern);
                if (!current()) return;
                const files = result?.files || [];
                if (!files.length) return fileHint('没有匹配的文件');
                slashState.filePending = false;
                renderSlash(files.map(file => ({
                    type: 'file', name: file.name, desc: file.dir || '根目录',
                    path: ctx.workspace.joinPath(root, file.path), current, start: end - token.length, end,
                })));
            } catch (error) {
                if (current()) fileHint('文件搜索失败，请检查工作区');
                console.warn('文件引用搜索失败', error);
            }
        }, 120);
    }

    function updateSlash(): void {
        if (!el.slash || !el.input) return;
        const value = el.input.value;
        const end = el.input.selectionStart;
        const token = value.slice(0, end).match(/(?:^|[\s，。；：（(【]|[\p{Script=Han}])(@[^\s@，。；：()（）【】*?]*)$/u)?.[1];
        if (token && end === el.input.selectionEnd) return suggestFiles(value, end, token);
        hideSlash();
        if (!value.startsWith('/') || /\s/.test(value)) return;
        const query = value.slice(1).toLowerCase();
        const commands = filterSlashCommands(commandsForHost, query).map(commandEntry);
        const matched = skillsCache ? filterSlashSkills(skillsCache, query).map(skillEntry) : [];
        const entries = commands.concat(matched);
        const rendered = entries.length > 0;
        if (rendered) renderSlash(entries);
        else hideSlash();
        if (skillsFresh()) return;
        // 首载 / 缓存过期：旧列表先顶上补全（不闪烁），刷新到达后本次输入仍有效就再渲染一遍
        // hideSlash 递增序号，Esc 后不再重开。
        const seq = ++renderSeq;
        ensureSkills().then((skills) => {
            if (seq !== renderSeq || !el.input || el.input.value !== value) return;
            const all = commands.concat(filterSlashSkills(skills || [], query).map(skillEntry));
            if (all.length) renderSlash(all);
            else if (!rendered) hideSlash();
        });
    }

    // 技能调用核心：附加技能附件后立即发起一轮（生成中由 sendComposerMessage 排队）——
    // 有参数发原文（/技能名 参数），无参数只发 skill（空文案由 startSessionTurn 补占位、正文随附件注入）。
    // 对齐主流 harness「选中即作为本轮请求」的语义，不再让用户「继续输入需求 / 等下一轮」。
    async function invokeSkillItem(skill: Dict | null, typedText: unknown): Promise<void> {
        if (!skill) return;
        hideSlash();
        const {args, textToSend} = slashSkillInvocation(typedText, skill.name);
        if (!addAttachment({kind: 'skill', label: skill.name, path: skill.path, content: skill.content})) return;
        sendComposerMessage(textToSend);
        showNote(args ? ('已附加技能：' + skill.name) : ('已发送技能：' + skill.name));
    }

    let bridgeSendInFlight = false;

    async function sendBridgeDraft(typed: string, args: string, reply: boolean): Promise<void> {
        if (bridgeSendInFlight) return;
        const pattern = reply ? /^(?<participant>[A-Za-z0-9_-]{1,128})\s+(?<replyTo>[A-Za-z0-9_-]{1,128})\s+(?<content>[\s\S]+)$/
            : /^(?<participant>[A-Za-z0-9_-]{1,128})\s+(?<content>[\s\S]+)$/;
        const {participant, content, replyTo = ''} = pattern.exec(args)?.groups ?? {};
        if (!participant || participant.toLowerCase() === 'cadt' || !content) {
            showNote(reply ? '用法：/bridge-reply 参与者 消息ID 回复正文' : '用法：/bridge-send 参与者 消息', true);
            return;
        }
        bridgeSendInFlight = true;
        try {
            await ctx.sendBridgeMessage(participant, content, replyTo);
            if (el.input?.value.trim() === typed) {
                el.input.value = '';
                resizeInput();
                ctx.ui.updateSendState();
            }
            showNote('已写入外部信箱，等待 ' + participant + ' 接收。');
        } catch (error) {
            showNote('外部消息发送失败：' + String((error as Error)?.message || error), true);
        } finally {
            bridgeSendInFlight = false;
        }
    }

    async function runSlashCommand(entry: Dict | null | undefined): Promise<void> {
        if (!entry) return;
        if (entry.type === 'file') {
            if (!entry.current()) return hideSlash();
            if (!addAttachment({kind:'reference', label:entry.name, path:entry.path})) return;
            hideSlash();
            el.input.setRangeText('', entry.start, entry.end, 'end');
            el.input.dispatchEvent(new Event('input', {bubbles:true}));
            el.input.focus();
            return;
        }
        if (entry.type === 'skill') {
            await invokeSkillItem(entry.skill, el.input ? String(el.input.value || '') : '');
            return;
        }
        if (allowed && !allowed.has(entry.name)) {
            showNote('请在主会话中使用此命令', true);
            return;
        }
        const command = entry;
        const typed = el.input ? String(el.input.value || '').trim() : '';
        const argText = typed.startsWith(command.name) ? typed.slice(command.name.length).trim() : '';
        hideSlash();
        if (command.name === '/side') {
            if (!ctx.ui.openSide?.(argText)) return;
            if (el.input && el.input.value.trim() === typed) {
                el.input.value = '';
                resizeInput();
                el.input.dispatchEvent(new Event('input', {bubbles:true}));
            }
            ctx.ui.updateSendState();
            return;
        }
        if (command.name === BRIDGE_SEND_COMMAND || command.name === BRIDGE_REPLY_COMMAND) {
            await sendBridgeDraft(typed, argText, command.name === BRIDGE_REPLY_COMMAND);
            return;
        }
        if (el.input) {
            el.input.value = '';
            resizeInput();
        }
        ctx.ui.updateSendState();
        switch (command.name) {
            case '/context':
                try {
                    showNote(await contextSummaryText());
                } catch (e) {
                    showNote('上下文统计失败：' + String((e as Error | null)?.message || e), true);
                }
                break;
            case '/compact':
                startCompact(argText ? {instruction: argText} : undefined);
                break;
            case '/clear':
                clearCurrentSession();
                break;
            case '/help':
                showNote('可用命令：\n' + commandsForHost.map((cmd: Dict) => cmd.name + '  —  ' + cmd.desc).join('\n')
                    + '\n\n技能输入 /技能名 立即发送（只发 skill），也可带参数如 /技能名 参数；输入 / 从补全列表选择。');
                break;
            case '/model':
                showModelPicker();
                break;
            case '/export':
                exportSession();
                break;
            case '/memory':
                await showMemoryDialog();
                break;
            case '/schedule':
                if (openSchedulesPage) openSchedulesPage();
                else openSettings('schedules');
                break;
            case '/skill':
                if (argText) await attachSkillByName(argText);
                else await showSkillsDialog();
                break;
            case '/persona':
                openSettings('persona');
                break;
            case '/plan':
                handlePlanCommand(argText);
                break;
            case '/init':
                await runInitAgentsMd();
                break;
            case '/patch': {
                // 直接注入提示词到输入框，用户可改再发；不在命令里替用户做决定
                const ask = argText.trim();
                const prompt = ask
                    ? '把「' + ask + '」的改动做成 patch 补丁给我审批（不要直接改文件）。'
                    : '把这次改动做成 patch 补丁给我审批（不要直接改文件）。';
                if (el.input) {
                    el.input.value = prompt;
                    el.input.focus();
                    try { el.input.setSelectionRange(prompt.length, prompt.length); } catch (e) {}
                    ctx.ui.updateSendState();
                }
                showNote('已填入提示词。');
                break;
            }
            case '/diff': {
                const ask = argText.trim();
                const prompt = ask
                    ? '先给我看「' + ask + '」改动的 diff，不要写入文件。'
                    : '先给我看这次改动的 diff，不要写入文件。';
                if (el.input) {
                    el.input.value = prompt;
                    el.input.focus();
                    try { el.input.setSelectionRange(prompt.length, prompt.length); } catch (e) {}
                    ctx.ui.updateSendState();
                }
                showNote('已填入提示词。');
                break;
            }
            case '/worktree': {
                // 隔离 worktree：面板直接创建（不经过模型回合，确定性入口）。
                // 确认卡在 createWorktree 内部按当前档位出（full 免）；成功后会出胶囊。
                const args = argText.trim();
                const added = /^--snapshot(?:\s|$)/.test(args)
                    ? await ctx.workspace.createWorktree(args.slice('--snapshot'.length).trim(), {provider: 'snapshot'})
                    : await ctx.workspace.createWorktree(args);
                showNote(added
                    ? '隔离区已创建：' + added.name + (added.provider === 'snapshot' ? '（目录快照）' : '（分支 ' + added.branch + '）') + '。之后让 AI 在 .cadt/worktree/' + added.name + '/ 下改代码，完成后 export 审阅回灌。'
                    : '未创建隔离区（已有隔离区、用户取消或失败，详见提示）。');
                break;
            }
            default:
                showNote('未知命令，输入 /help 查看可用命令。', true);
                break;
        }
    }

    async function handleSlashText(text: unknown): Promise<boolean> {
        const name = String(text || '').trim().split(/\s+/)[0];
        const command = AI_COMMANDS.find((cmd: Dict) => cmd.name === name);
        if (command) {
            await runSlashCommand(command);
            return true;
        }
        // 非固定指令：尝试按技能名调用（/技能名 参数）。缓存没命中先强扫一次再判未知——
        // skill_use / /skill / 技能菜单都是 listSkills(true) 强扫，只有这里读缓存；
        // 不补这一趟就会出现「模型能加载、斜杠说不认识」的口径分裂。
        if (!/^\/[^/\\]+$/.test(name)) return false;
        const original = el.input?.value;
        const session = ctx.workspace.sessionId();
        let skill = findSkillBySlashToken(await ensureSkills(), name);
        if (!skill) skill = findSkillBySlashToken(await refreshSkills(true), name);
        if (session !== ctx.workspace.sessionId() || el.input?.value !== original) return true;
        if (skill) {
            await invokeSkillItem(skill, text);
            return true;
        }
        return false;
    }

    ensureSkills();
    const actions = {hideSlash, updateSlash, runSlashCommand, handleSlashText, invalidateSkills, moveSlashSelection};
    function forSession(ports: Pick<AISlashDeps, 'el'|'ui'|'slashState'|'resizeInput'|'positionOverlays'|
        'exportSession'|'runInitAgentsMd'|'contextSummaryText'|'startCompact'|'clearCurrentSession'|'showModelPicker'|'handlePlanCommand'|
        'addAttachment'|'attachSkillByName'|'sendComposerMessage'> & Pick<SlashWorkspace, 'scopeRoot'|'sessionId'|'createWorktree'>): typeof actions {
        const {scopeRoot, sessionId, createWorktree, ...local} = ports;
        const workspace = {...ctx.workspace, scopeRoot, sessionId, createWorktree};
        return createAISlash({...ctx, ...local, workspace});
    }
    return {...actions, forSession};
}
