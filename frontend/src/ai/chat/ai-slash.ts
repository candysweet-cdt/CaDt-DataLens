// ai-slash.ts：会话指令、桥接投递和技能补全。
// 开头可补全固定指令；正文中选择技能只原位插入，不发起回合。
// slashState 由面板与输入区共享（引用稳定、仅属性级读写），经 ctx 注入。
import {conversationCommandAllowed,conversationKind,sideChatCreationError} from '../../core/conversation-policy.ts';
import {composerQueryAt,composerPrefixRows,composerPathRows,searchObjectRows} from './composer-object-search.ts';
import {composerControl} from '../../core/text/composer-editor.ts';
import {AI_COMMANDS, BRIDGE_REPLY_COMMAND, BRIDGE_SEND_COMMAND, aiClamp, composerCommandOf} from '../core/ai-constants.ts';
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

// 仅消费光标左侧的查询；逻辑串中的胶囊占一个位置。排除协议、路径和连续斜杠。
export function slashCompletionAt(value: string, end: number) {
    const prefix = value.slice(0, end);
    const start = prefix.lastIndexOf('/');
    if (start < 0) return null;
    const query = prefix.slice(start + 1);
    if (/\s|[\\@\uFFFC，。；：()（）【】]/u.test(query)) return null;
    const before = prefix.slice(0, start).split(/[\s\uFFFC，。；：（）【】]/u).at(-1) || '';
    if (/[/:\\]/.test(before) || before === '.' || before === '..' || before === '~') return null;
    return {start, end, query, commands: start === 0 && end === value.length};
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
    inlineRange?: {anchor:number;focus:number};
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
    target?: () => any;
    scopeRoot: () => string;
    sessionId: () => string;
    findFiles: (root: string, pattern: string) => Promise<{
        files?: {name:string; path:string; dir:string}[];
        directories?: string[]; // 尾 / 模式独立返回工作区相对路径
    } | null>;
    joinPath: (root: string, rel: string) => string;
    /** `/worktree`：按标签建隔离工作区（面板直连，不经模型回合）；null = 未创建。 */
    createWorktree: (label: string, opts?: {provider: 'snapshot'}) => Promise<{name?: string; branch?: string; provider?: string} | null>;
};

export type AISlashDeps = {
    workspace: SlashWorkspace;
    /** 宿主界面重绘出口（D 类：散回调收成 1 个契约，见 core/ai-ui-port.ts）。 */
    ui: AIUiPort & {openSide?: (question: string) => boolean | Promise<boolean>};
    /** 把技能挂到输入区附件条；返回是否真的挂上（false = 触上限 / 被拒）。 */
    addAttachment: (item: AISlashAttachment) => boolean;
    el: AIDomRefs;
    /** `/plan`：切换 / 提交计划模式的参数处理。 */
    handlePlanCommand: (arg: string) => unknown;
    /** 技能扫描（force = 强扫，跳过 TTL 缓存）。 */
    listSkills: (force?: boolean) => Promise<AISlashSkill[]>;
    /** 浮层重定位（补全列表展开 / 收起后要重算锚点）。 */
    positionOverlays: () => void;
    /** 输入框随内容重算高度（补齐 / 收起补全后调用）。 */
    resizeInput: () => void;
    /** `/init`：写 AGENTS.md 引导。 */
    runInitAgentsMd: () => Promise<unknown>;
    sendBridgeMessage: (participant: string, content: string, replyTo: string, session?:any) => Promise<void>;
    bridgeEnabled: () => boolean;
    /** 提示条（第二参 true = 错误态）。 */
    showNote: AIFlash;
    /** 斜杠补全的共享状态（与 ai-composer 同一只对象）。 */
    slashState: AISlashStateRef;
    /** `/compact`：手动压缩（可带指令）。 */
    startCompact: (opts?: {instruction?: string}) => unknown;
};

export function createAISlash(ctx: AISlashDeps, allowed?: ReadonlySet<string>) {
    const askOnly=()=>ctx.workspace?.target?.()?.sideChatMode==='ask';
    const canUse = (name:string) => {
        if (askOnly()) return false;
        if ((name === BRIDGE_SEND_COMMAND || name === BRIDGE_REPLY_COMMAND) && !ctx.bridgeEnabled?.()) return false;
        const target = ctx.workspace?.target?.() ?? null;
        return (!allowed || allowed.has(name)) && conversationCommandAllowed(conversationKind(target),name,target);
    };
    const commandsForHost = () => AI_COMMANDS.filter(c => canUse(c.name));
    const el = ctx.el;
    const slashState = ctx.slashState;
    const positionOverlays = ctx.positionOverlays;
    const resizeInput = ctx.resizeInput;
    const startCompact = ctx.startCompact;
    const showNote = ctx.showNote;
    const handlePlanCommand = ctx.handlePlanCommand;
    const runInitAgentsMd = ctx.runInitAgentsMd;
    const listSkills = ctx.listSkills;
    const addAttachment = ctx.addAttachment;

    // 技能列表缓存：面板构造即预热（listSkills 自带 5s 缓存），输入 / 时基本已就位，补全可以全同步渲染、不闪烁；
    // 首载在途时 updateSlash 才走异步补渲染兜底。
    //
    // 缓存定期刷新，以便面板预热后新打开的工作区也能提供技能。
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
                header.textContent = entry.type === 'file' ? '引用路径 · Tab 或 Enter 选择' : '技能';
                el.slash.appendChild(header);
            }
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'ai-slash-item' + (index === slashState.index ? ' selected' : '');
            item.dataset.aiSlashIndex = String(index);
            if (entry.type === 'file' || entry.type==='object') item.classList.add('ai-file-option');
            const name = document.createElement('span');
            name.textContent = entry.name;
            const desc = document.createElement('span');
            desc.className = 'ai-slash-desc';
            desc.textContent = entry.desc;
            item.append(name, desc);
            item.addEventListener('mousedown', e => e.preventDefault());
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

    function suggestFiles(value: string, token: NonNullable<ReturnType<typeof composerQueryAt>>) {
        hideSlash();
        slashState.filePending = true;
        const root = ctx.workspace.scopeRoot();
        const session = ctx.workspace.sessionId();
        if (!root) return fileHint('打开工作区后可用 @ 引用路径');
        const seq = renderSeq;
        const input = composerControl(el.input);
        const revision = input.revision;
        const {start,end,filter,query}=token;
        const current = () => seq === renderSeq && !askOnly() && session === ctx.workspace.sessionId() && root === ctx.workspace.scopeRoot() &&
            composerControl(el.input) === input && input.revision === revision && (input.logicalText ?? input.value) === value &&
            input.selectionStart === end && input.selectionEnd === end;
        if(!filter) {
            slashState.filePending=false;
            return renderSlash(composerPrefixRows(el.input,query).map(row=>({...row,type:'prefix',current,start,end})));
        }
        const path=filter==='file'||filter==='dir';
        const enabled=()=>filter==='file' || !!input.entityEnabled?.(filter==='dir'?'directory':filter);
        if(!enabled()) return hideSlash();
        fileTimer=setTimeout(async()=>{
            if(!current() || !enabled()) return;
            try {
                const rows=path?await composerPathRows(ctx.workspace,root,token):await searchObjectRows(el.input,session,token);
                if(!current()) return;
                if(!enabled()) return hideSlash();
                slashState.filePending=false;
                if(!rows.length) return fileHint(path?'没有匹配的路径':'没有可用的对象');
                renderSlash(rows.map(row=>({...row,type:path?'file':'object',current,start,end})));
            } catch(error) {
                if(!current()) return;
                slashState.filePending=false;
                console.warn('引用搜索失败',error);
                fileHint('引用搜索失败，请检查工作区');
            }
        },120);
    }

    function updateSlash(): void {
        if (!el.slash || !el.input) return;
        const input = composerControl(el.input);
        const value = input.logicalText ?? input.value;
        const end = input.selectionStart;
        const token = composerQueryAt(value, end);
        if (!askOnly() && token && end === input.selectionEnd) return suggestFiles(value, token);
        hideSlash();
        if (end !== input.selectionEnd) return;
        const match = slashCompletionAt(value, end);
        if (!match) return;
        const {start, query} = match;
        const commands = match.commands ? filterSlashCommands(commandsForHost(), query).map(commandEntry) : [];
        const seq = renderSeq, revision = input.revision;
        const session = ctx.workspace.sessionId(), root = ctx.workspace.scopeRoot();
        const current = () => seq === renderSeq && session === ctx.workspace.sessionId() && root === ctx.workspace.scopeRoot() &&
            input.revision === revision && (input.logicalText ?? input.value) === value && input.selectionStart === end && input.selectionEnd === end;
        function show(skills: Dict[]) {
            if (!current()) return;
            const exact = findSkillBySlashToken(skills, query);
            const matches = filterSlashSkills(skills, query);
            const ordered = exact ? [exact, ...matches.filter(s => s !== exact)] : matches;
            const entries = ordered.map(skill => ({...skillEntry(skill),start,end,current}));
            if (exact && !slashState.navigated && !composerCommandOf(value)) slashState.index = commands.length;
            if (commands.length || entries.length) renderSlash(commands.concat(entries));
            else if (slashState.open) hideSlash();
        }
        if(askOnly()) return show([]);
        show(skillsCache || []);
        if (!skillsFresh()) ensureSkills().then(skills => show(skills || []));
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
            if (ctx.workspace?.target) {
                const session=ctx.workspace.target();
                if (!session) return;
                await ctx.sendBridgeMessage(participant, content, replyTo, session);
            } else await ctx.sendBridgeMessage(participant, content, replyTo);
            if ((el.input && composerControl(el.input).value).trim() === typed) {
                composerControl(el.input).value = '';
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
        if(entry.type==='prefix') {
            if(askOnly() || !entry.current?.()) return hideSlash();
            const port=composerControl(el.input);
            hideSlash();el.input.focus();
            port.setRangeText(entry.name,entry.start,entry.end,'end');
            // 结构化编辑器已广播 input；原生 textarea 的 setRangeText 不会触发事件。
            if(port.revision==null) el.input.dispatchEvent(new Event('input',{bubbles:true}));
            return;
        }
        if(entry.type==='object') {
            if(askOnly() || !entry.current?.()) return hideSlash();
            const port=composerControl(el.input);
            hideSlash();el.input.focus();
            if(entry.sessionId && port.entityEnabled?.('session')) {
                port.setSelectionRange(entry.start,entry.end);port.pastePlain?.(entry.sessionId);
            } else if(!entry.target || !port.insertObject?.(entry.target,{anchor:entry.start,focus:entry.end})) showNote('无法引用此对象',true);
            return;
        }
        if (entry.type === 'file' || entry.type === 'skill') {
            if(askOnly()) return hideSlash();
            if (!entry.current?.()) return hideSlash();
            const port = composerControl(el.input);
            const rich = port.revision != null;
            if(entry.directory) {
                if(!port.entityEnabled?.('directory') || !port.pastePlain) return hideSlash();
                hideSlash();el.input.focus();port.setSelectionRange(entry.start,entry.end);
                port.pastePlain(/\s/.test(entry.name)?JSON.stringify(entry.name):entry.name);
                return;
            }
            const attachment = entry.type === 'file'
                ? {kind:'reference', label:entry.name, path:entry.path}
                : {kind:'skill', label:entry.skill.name, path:entry.skill.path, content:entry.skill.content};
            if (!addAttachment({...attachment,
                ...(rich ? {inlineRange:{anchor:entry.start,focus:entry.end}} : {})})) return;
            hideSlash();
            if (!rich) {
                port.setRangeText('', entry.start, entry.end, 'end');
                el.input.dispatchEvent(new Event('input', {bubbles:true}));
            }
            el.input.focus();
            return;
        }
        if (!canUse(entry.name)) {
            const reason = entry.name === '/side' && sideChatCreationError(ctx.workspace?.target?.());
            showNote(reason || '当前会话不支持此命令', true);
            return;
        }
        const command = entry;
        const typed = el.input ? String(composerControl(el.input).value || '').trim() : '';
        const argText = typed.startsWith(command.name) ? typed.slice(command.name.length).trim() : '';
        hideSlash();
        if (command.name === '/side') {
            if (!await ctx.ui.openSide?.(argText)) return;
            if (el.input && composerControl(el.input).value.trim() === typed) {
                composerControl(el.input).value = '';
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
            composerControl(el.input).value = '';
            resizeInput();
        }
        ctx.ui.updateSendState();
        switch (command.name) {
            case '/compact':
                startCompact(argText ? {instruction: argText} : undefined);
                break;
            case '/plan':
                handlePlanCommand(argText);
                break;
            case '/init':
                await runInitAgentsMd();
                break;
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
                showNote('未知命令，输入 / 查看可用命令。', true);
                break;
        }
    }

    async function handleSlashText(text: unknown): Promise<boolean> {
        const command = composerCommandOf(String(text || ''));
        if (!command) return false;
        await runSlashCommand(command);
        return true;
    }

    if(!ctx.workspace?.target || !askOnly()) ensureSkills();
    const actions = {hideSlash, updateSlash, runSlashCommand, handleSlashText, invalidateSkills, moveSlashSelection};
    function forSession(ports: Pick<AISlashDeps, 'el'|'ui'|'slashState'|'resizeInput'|'positionOverlays'|
        'runInitAgentsMd'|'startCompact'|'handlePlanCommand'|'addAttachment'> &
        Pick<SlashWorkspace, 'scopeRoot'|'sessionId'|'createWorktree'|'target'>): typeof actions {
        const {scopeRoot, sessionId, createWorktree, target, ...local} = ports;
        const workspace = {...ctx.workspace, scopeRoot, sessionId, createWorktree, target};
        return createAISlash({...ctx, ...local, workspace},allowed);
    }
    return {...actions, forSession};
}
