// ai-composer.js：AI 面板输入区与附件域（附件条 / 图片准备 / 引用与技能附加 / 输入框交互 / 排队草稿捕获）。
// 从 ai-panel.js 拆出（docs/unfinished-plans/structure-cleanup.md 阶段 3），函数体逐字搬移。
// attachments 为本域私有 let（经 getAttachments/setAttachments 供面板与消息队列访问）；
// 排队 item 的 id 由队列模型生成（ai-message-queue.js）；attachSeq 留在面板（executeTool /clear 会重置），
// 经 nextAttachSeq() 取号。
import {newId} from '../../core/id.ts';
import {composerControl} from '../../core/text/composer-editor.ts';
import {showPredictionMenu} from './ai-prediction-menu.ts';
import {ComposerEditable} from './composer-editable.ts';
import {navigateComposerTarget,openComposerEntity,openComposerReference} from './composer-entity-open.ts';
import {detectComposerEntity,type ComposerFileTarget} from './composer-entities.ts';
import type {ComposerDisplaySettings} from '../../core/ai-settings/composer-display.ts';
import {resolveSourceLink,type AISourceLinkDeps} from './ai-source-session-link.ts';
import type {ComposerAtom} from './composer-document.ts';
import {composerImageEqual,numberComposerImages,reuseComposerImage,uniqueComposerImages} from './composer-resources.ts';
import {composerEntitySpans,composerMessageLayout,type ComposerMessageLayout} from './composer-message.ts';
import {composerTokenKind,trimComposerPayload} from './composer-serialization.ts';
import {composerCommandOf, aiTextOf, aiImageSrc, AI_IMAGE_MAX_BASE64, AI_IMAGE_MAX_INPUT_BYTES, isBridgeSendCommand,
    AI_VIDEO_LIMIT, AI_VIDEO_MAX_INPUT_BYTES, AI_VIDEO_MAX_BASE64, AI_VIDEO_MIMES, aiVideoFromSrc, bufferToBase64, isReadableVideoPath} from '../core/ai-constants.ts';
import {prepareImagePayload, isReadableImagePath} from '../tools/ai-image-encode.ts';
import {attachmentPathHint} from '../tools/ai-file-tools.ts';
import {checkRequestBudget, checkSourceBatch, DEFAULT_IMAGE_LIMITS, normalizeImageLimits} from '../tools/ai-image-policy.ts';
import {AI_QUOTE_KIND, quoteChipLabel, quoteCardExcerpt, quoteFullDoc, quoteTipText} from './ai-quote.ts';
import {dedupeAttachPaths, attachSummary, clipboardAttachPaths} from './ai-attach-batch.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';
import type {AIDomRefs} from '../panel/ai-dom-refs.ts';
import type {AIFlash, SessionLike} from '../core/ai-contract-types.ts';
import type {Backend} from '../../types/backend.d.ts';
import {normalizePasteMode, decidePasteAction, pasteFileAttachmentText,
    pasteOverflowPlaceholder, countPasteLines,
    PASTE_ATTACH_MAX_CHARS, PASTE_INLINE_MAX_CHARS} from './ai-paste.ts';
import {iconSvg} from '../../core/icons.ts';
import {dataUrlToFile} from '../../core/image-clipboard.ts';
import {snapshotPasteFiles, isPastedFiles} from '../../core/clipboard.ts';
import {createShiftDoubleTap} from '../../core/ui/shift-double-tap.ts';
import {openEditMenu} from '../../core/ui/edit-menu.ts';
import {createSessionBusyProbe} from '../session/ai-session-scope.ts';
import {workspaceDataRootForWrite} from '../../core/workspace/workspace-profile-path.ts';
// 纯函数改 import（依赖倒置 R1）。
import {sessionImageBytes} from '../panel/pure-metrics.ts';
import {ELEMENT_MAX_ATTACHMENTS, elementDedupKeys} from './ai-element-attachment.ts';
import {comboFromEvent} from '../../core/keymap.ts';
import {
    createComposerHistoryNavigator, matchComposerHistoryCombo,
    DEFAULT_HISTORY_PREV_KEY, DEFAULT_HISTORY_NEXT_KEY,
} from './ai-composer-history.ts';

function appendFileDetails(chip: HTMLElement, item: any) {
    const kinds: Record<string,string> = {
        skill:'技能', selection:'选中内容', selection_reference:'选区引用', reference:'路径引用', video:'视频',
    };
    const kind = kinds[item.kind] || (item.source === 'paste' ? '粘贴文本' : '文件');
    const name = item.label || item.name || kind;
    const badge = document.createElement('span');
    badge.className = 'ai-file-badge';
    badge.textContent = name.match(/\.([a-z0-9]{1,4})$/i)?.[1].toUpperCase() ||
        (item.kind === 'skill' ? '/' : item.kind === 'reference' ? '@' : '文');
    const body = document.createElement('span');
    body.className = 'ai-file-body';
    const title = document.createElement('span');
    title.className = 'ai-chip-label';
    title.textContent = name;
    const meta = document.createElement('span');
    meta.className = 'ai-file-meta';
    const dir = item.path?.split(/[\\/]/).at(-2);
    const line = (item.range?.start || item.start)?.line;
    const detail = line ? '第 ' + line + ' 行' : dir || (item.content ? item.content.length + ' 字' : '');
    meta.textContent = detail ? kind + ' · ' + detail : kind;
    body.append(title, meta);
    chip.append(badge, body);
}

// 附件 chip 的悬浮文案（data-tip）：让用户在发送前核对「这条附件到底带了什么」。
// 文本类给首行摘要 + 总长；路径引用给 path:行列；元素给 preview（用户口径摘要——
// content 是给模型的上下文，带指令与整段 HTML，不能直接倒给用户看）。
function attachmentTipText(item: any): string {
    if (!item || typeof item !== 'object') return '';
    const kind = item.kind;
    if (kind === 'element') {
        const preview = aiTextOf(item.preview);
        if (preview) return preview.length > 1200 ? preview.slice(0, 1200) + '\n…' : preview;
    }
    if (kind === 'reference' || kind === 'selection_reference') {
        const range = item.range && item.range.start && item.range.end
            ? item.range.start.line + ':' + (item.range.start.column || 1) + '-' + item.range.end.line + ':' + (item.range.end.column || 1)
            : (item.start && item.end
                ? item.start.line + ':' + (item.start.column || 1) + '-' + item.end.line + ':' + (item.end.column || 1)
                : '');
        return (item.path || item.label || '引用') + (range ? '\n' + range : '');
    }
    const content = aiTextOf(item.content);
    if (content) {
        const head = content.split('\n').find((line: string) => line.trim()) || '';
        const first = head.trim().slice(0, 120);
        return content.length > 2000
            ? first + '\n…（共 ' + content.length + ' 字）'
            : content.slice(0, 2000);
    }
    if (item.kind === 'video') return (item.label || item.name || '视频') + (item.mime ? '\n' + item.mime : '');
    return aiTextOf(item.path || item.label || '');
}

// 附件 chip 渲染的唯一实现：输入区附件条与消息原地编辑区共用，避免两套视觉漂移。
// handlers（都可选，传了才接线）：
//   onRemove(item)      给 × 按钮（历史附件只读时只画 chip）；
//   onImageClick(item)  图片灯箱；
//   onQuoteClick(item)  引用卡整卡可点开全文（未传时只展示摘要）；
//   onFileClick(item)   文本类附件（file / selection / skill / element）开只读预览；
//   onRefClick(item)    路径引用（reference / selection_reference）跳源文件行列。
// 悬浮（data-tip）由本函数统一挂：引用走 quoteTipText 结构化截断，其余走 attachmentTipText。
export function renderAttachmentChips(container: any, items: any, handlers: any) {
    if (!container) return;
    const opts = handlers || {};
    const list = Array.isArray(items) ? items : [];
    container.innerHTML = '';
    container.classList.toggle('hidden', !list.length);
    const makeRemove = (item: any, ariaLabel: string) => {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'ai-chip-remove';
        remove.textContent = '×';
        remove.setAttribute('aria-label', ariaLabel);
        remove.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            opts.onRemove(item);
        });
        return remove;
    };
    const makeClickable = (el: any, handler: () => void) => {
        el.classList.add('clickable');
        el.setAttribute('tabindex', '0');
        el.setAttribute('role', 'button');
        el.addEventListener('click', (event: any) => {
            event.preventDefault();
            event.stopPropagation();
            handler();
        });
        el.addEventListener('keydown', (event: any) => {
            // 只认卡片自身获焦时的按键：× 按钮在卡片内，按 Enter/Space 会冒泡到这里，
            // 不校验 target 会同时触发开预览（按钮自身的 click 另有处理）。
            if (event.target !== el) return;
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                event.stopPropagation();
                handler();
            }
        });
    };
    const numbers=numberComposerImages(opts.allItems || list);
    const drawn=new Set<number>();
    for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const chip = document.createElement('span');
        if(item.kind==='missing-media') {
            chip.className='ai-chip ai-file-card';
            chip.textContent=item.label;
            if(opts.onRemove) chip.appendChild(makeRemove(item,'移除缺失图片提示'));
            container.appendChild(chip);continue;
        }
        if (item.kind === 'pending-image') {
            chip.className = 'ai-chip ai-chip-image ai-image-pending';
            chip.setAttribute('role','status');
            chip.setAttribute('aria-label','正在处理图片：' + item.label);
            chip.dataset.tip = item.label;
            const spinner = document.createElement('span');
            spinner.className = 'ai-tool-spinner';
            chip.appendChild(spinner);
            container.appendChild(chip);
            continue;
        }
        if (item.kind === 'image') {
            const info=numbers.get(item) || numberComposerImages(list).get(item)!;
            if(drawn.has(info.number)) continue;
            drawn.add(info.number);
            chip.className = 'ai-chip ai-chip-image';
            chip.tabIndex=0;chip.dataset.imageNumber=String(info.number);
            chip.dataset.tip=`图 ${info.number} · ${item.name || item.label || '图片'}${item.width && item.height?' · '+item.width+'×'+item.height:''}`;
            chip.setAttribute('aria-label',chip.dataset.tip);
            const badge=document.createElement('span');badge.className='composer-image-number';badge.textContent='图 '+info.number;
            chip.appendChild(badge);
            const img = document.createElement('img');
            img.className = 'ai-chip-img';
            img.src = aiImageSrc(item);
            img.alt = item.name || item.label || '图片';
            img.draggable = false;
            if (opts.onImageClick) makeClickable(chip,()=>opts.onImageClick(item));
            chip.appendChild(img);
        } else if (item.kind === AI_QUOTE_KIND) {
            // 对话引用卡：只展示正文摘要（保留换行，两行 clamp）——「引用 · 助手回复 #N」
            // 是内部下标噪声，胶囊与悬浮气泡都不显示，只留在点开的全文标题里。
            chip.className = 'ai-chip ai-chip-quote';
            const excerpt = document.createElement('span');
            excerpt.className = 'ai-chip-quote-excerpt';
            excerpt.textContent = quoteCardExcerpt(item.content, 48);
            chip.appendChild(excerpt);
            if (opts.onRemove) chip.appendChild(makeRemove(item, '移除引用附件'));
            chip.dataset.tip = quoteTipText(item);
            chip.dataset.tipDelay = '300';
            if (opts.onQuoteClick) makeClickable(chip, () => opts.onQuoteClick(item));
            container.appendChild(chip);
            continue;
        } else if (item.kind === 'element') {
            // 元素卡：标题行（元素 · li.xxx）+ 副行（文本首行 / 选择器截断）；整卡可点开拾取详情。
            // 截图由宿主附加时并入 item.shot（见 attachElement 链路），缩略图内嵌卡片左侧。
            chip.className = 'ai-chip ai-chip-element';
            // 脏 shot（缺 data/mime）不渲染缩略图，避免 data:undefined 破图
            const shot = item.shot && typeof item.shot === 'object' && item.shot.data && item.shot.mime ? item.shot : null;
            if (shot) {
                const thumb = document.createElement('img');
                thumb.className = 'ai-chip-element-thumb';
                thumb.src = aiImageSrc(shot);
                thumb.alt = shot.name || shot.label || '元素截图';
                thumb.draggable = false;
                if (opts.onImageClick) {
                    // 缩略图单独可点开大图（与图片 chip 同一条灯箱链路）；stopPropagation
                    // 防止同时触发整卡的「开拾取详情」
                    thumb.classList.add('zoomable');
                    thumb.addEventListener('click', (event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        opts.onImageClick(shot);
                    });
                }
                chip.appendChild(thumb);
            }
            const body = document.createElement('span');
            body.className = 'ai-chip-element-body';
            const title = document.createElement('span');
            title.className = 'ai-chip-element-title';
            title.textContent = item.label || '页面元素';
            body.appendChild(title);
            const firstPick = Array.isArray(item.picks) && item.picks.length ? item.picks[0] : null;
            const subText = firstPick && firstPick.text
                ? firstPick.text
                : (firstPick && firstPick.selector) || item.url || '';
            if (subText) {
                const sub = document.createElement('span');
                sub.className = 'ai-chip-element-sub';
                sub.textContent = subText;
                body.appendChild(sub);
            }
            chip.appendChild(body);
            if (opts.onRemove) chip.appendChild(makeRemove(item, '移除元素附件'));
            chip.dataset.tip = attachmentTipText(item);
            chip.dataset.tipDelay = '300';
            if (opts.onFileClick) makeClickable(chip, () => opts.onFileClick(item));
            container.appendChild(chip);
            continue;
        } else {
            chip.className = 'ai-chip ai-file-card';
            appendFileDetails(chip, item);
            const tip = attachmentTipText(item);
            if (tip) {
                chip.dataset.tip = tip;
                chip.dataset.tipDelay = '300';
            }
            // 点击分派：文本类（file / selection / skill）开只读预览；路径引用跳源文件行列。
            // reference 的 content 只是路径说明，点开预览无意义——出口在宿主的 onRefClick。
            if (item.kind === 'reference' || item.kind === 'selection_reference') {
                if (opts.onRefClick) makeClickable(chip, () => opts.onRefClick(item));
            } else if (opts.onFileClick) {
                const previewable = item.kind === 'file' || item.kind === 'selection' || item.kind === 'skill'
                    || (item.previewKind === 'text' && item.content);
                if (previewable) makeClickable(chip, () => opts.onFileClick(item));
            }
        }
        if (opts.onRemove) chip.appendChild(makeRemove(item, '移除附件 ' + (item.label || item.name || '')));
        container.appendChild(chip);
    }
}

/**
 * 输入区读的会话选区（`getSelection` 的返回；没有选区 / 没有文件时调用方得 null）。
 *
 * 形状按本模块的读点写：`text` / `name` / `path` + 行列范围 `selection`。
 */
export type ComposerSelectionRef = {
    /** 选中正文。 */
    text?: string;
    /** 文件名 / 标题（附件 chip 的标签兜底）。 */
    name?: string;
    /** 选区所在的绝对路径（引用用）。 */
    path?: string;
    /** 行列范围（引用附件要带）。 */
    selection?: {start?: unknown; end?: unknown};
};

/** 工作区上下文里本模块读的一项：当前打开的编辑器文件。 */
type ComposerWorkspaceContextRef = {
    activeFile?: {path?: string};
};

/** 排队消息的读写口（实参是 `ai-message-queue` 的四个函数；id / ts / delivery 由队列模型生成）。 */
type ComposerQueuePort = {
    /** 排到该会话队列尾；输入区内容已被取走，故只传 payload。 */
    enqueue: (item: {sessionId: string; text: string; attachments: unknown[];composerLayout?:ComposerMessageLayout}) => unknown;
    /** 该会话的排队项（队列顺序）。 */
    itemsForSession: (sessionId: string) => unknown[];
    /** 某项在队列里的下标；不在队列时 -1。 */
    indexOfItem: (item: unknown) => number;
    /** 从队列摘掉一项。 */
    removeItem: (item: unknown) => unknown;
};

/**
 * 斜杠补全的共享状态（与 `ai/chat/ai-slash.ts` 是**同一只可变对象**：补全域写、输入区读，
 * 用 Tab / 方向键在补全列表里走位）。只有命令按 name 补齐，其余候选交回补全域原位插入。
 */
type ComposerSlashStateRef = {
    filePending?: boolean;
    navigated?: boolean;
    open: boolean;
    /** 当前高亮下标（补全域维护，输入区在方向键兜底分支里也改它）。 */
    index: number;
    /** 补全项（斜杠命令 / 技能 / @ 引用…）。 */
    items: Array<{name: string; type?: string}>;
};

/** 输入区只读的两项设置（写侧与其他键归设置域；脏值在各自消费处归一）。 */
type ComposerSettingsRef = ComposerDisplaySettings & {
    /** 长文本粘贴策略（`normalizePasteMode` 把脏值归成 attachment）。 */
    aiLongPaste?: unknown;
    /** 发送键：`'ctrl-enter'` 时 Ctrl/Cmd+Enter 才发送。 */
    aiSendKey?: string;
    /** 历史输入召回开关（默认开；只召回文本到输入框，不删消息）。 */
    aiComposerHistory?: unknown;
    aiComposerHistoryPrevKey?: unknown;
    aiComposerHistoryNextKey?: unknown;
};

/** 模型条目里本模块读的两个字段（未勾选图像/视频输入时拒绝附加）。 */
type ComposerModelEntryRef = {
    /** 条目名（拒绝提示里带出来，让人知道是哪个模型）。 */
    model?: string;
    modalities?: {image?: boolean; video?: boolean};
};

/** 图片三层限制的投影形状（源头是 `tools/ai-image-policy` 的 normalizeImageLimits，不另写一份）。 */
type ComposerImageLimits = ReturnType<typeof normalizeImageLimits>;

/** 技能条目里本模块读的四项（附加要 content，菜单要 name / description）。 */
type ComposerSkillRef = {
    name: string;
    description?: string;
    path?: string;
    content?: string;
};

const FALLBACK_IMAGE_LIMITS: ComposerImageLimits = DEFAULT_IMAGE_LIMITS;

/**
 * createAIComposer 的依赖。
 *
 * 值类型按**本模块内实际的 `ctx.xxx` 用法**写（依赖倒置第 1 步起的形式是「一律 any」，
 * deps 契约类型化 S5 把它收窄到真实签名）：
 * - 横切概念取 S0 类型：`el` → `AIDomRefs`、`flash` / `showNote` → `AIFlash`（两者同为
 *   `(text, isError?)`）、`currentSession` → `SessionLike`、`backend` → `Backend`；
 * - 参数确实是宿主的任意内建对象（附件 item、键盘事件、技能条目）时写 `unknown`，
 *   由消费处自己收窄——`any` 会让拼错字段名一路静默到运行时。
 */
export type AIComposerDeps = {
    /** 宿主界面重绘出口（D 类：散回调收成 1 个契约，见 core/ai-ui-port.ts）。 */
    ui: AIUiPort;
    /** Wails 绑定面（本模块只用 SaveFile / SaveFileAtomic / AIEnsureDir 三个口）。 */
    backend: Backend;
    /** 会话 id → 压缩中的 oneShot（null = 没在压缩）；只喂忙探针。 */
    compactOf: (sessionId: unknown) => unknown;
    /** 面板当前会话；无当前会话时为 null。 */
    currentSession: () => SessionLike | null;
    /** 排队/插话/抢占消费掉输入内容后作废会话草稿（防止切回会话复活已排队文本）。 */
    dropComposerDraft: (sessionId: string) => void;
    el: AIDomRefs;
    /** 排队（生成中按 Enter）：把输入区内容排到队列尾。 */
    enqueueComposerMessage: (opts?: {plain?: boolean; text?:string}) => unknown;
    /** 会话 → 模型条目（读 modalities 判能不能附加图片 / 视频）。 */
    entryOf: (session: SessionLike | null) => ComposerModelEntryRef | null;
    flash: AIFlash;
    /** 当前会话根（超长粘贴落盘用）；空串 = 没有工作区（退化为截断附件）。 */
    getScopeRoot: () => string;
    /** 编辑器选区（「引用选区」入口）；没有选区得 null。 */
    getSelection: () => ComposerSelectionRef | null;
    /** 工作区上下文（「引用当前文件」入口读 activeFile.path）。 */
    getWorkspaceContext: () => ComposerWorkspaceContextRef | null;
    /** 输入框内容交给斜杠命令域处理；返回是否被当成命令吃掉。 */
    handleSlashText: (text: string) => unknown;
    /** 收起斜杠补全列表。 */
    hideSlash: () => void;
    /** 图片三层限制的当前投影（未注入时回落内置快照，dev mock 也能跑）。 */
    imageLimits: () => ComposerImageLimits;
    /** 插话（生成中 Ctrl+Enter）：不打断当前轮，把这段并进去。 */
    interjectComposerMessage: (opts?: {plain?: boolean; text?:string}) => unknown;
    /** 技能扫描（force = 强扫，跳过 TTL 缓存）。 */
    listSkills: (force?: boolean) => Promise<ComposerSkillRef[]>;
    /** 补全列表里移动高亮（不重建列表，避免 scrollTop 归零）；返回是否真的动了。 */
    moveSlashSelection: (delta: number) => boolean;
    /** 附件 id 取号（attachSeq 留宿主：executeTool / clear 会重置它）。 */
    nextAttachSeq: () => number;
    /** 附件 chip 的只读预览（与已发送卡片共用同一实现）。 */
    openAttachmentDoc: (item: unknown) => void;
    /** 开只读虚拟文档标签（引用卡片点开全文）。 */
    openVirtualDoc: (name: string, content: string, opts: {readOnlyFixed?: boolean; viewKind?: string}) => void;
    /** 打开文件并跳行（主窗 openTargets；路径引用 chip 点击用，浮窗未注入时降级为只显示悬浮信息）。 */
    openTargets?: (targets: ComposerFileTarget[]) => void;
    sessionLinks?: AISourceLinkDeps;
    textOnly?:boolean;
    submitInstruction?:()=>void;
    navigation?: {
        jumpQuote?: (index:number)=>boolean;
        openComposerLink?: (url:string)=>void;
        openComposerObject?: {memo?:(locator:string)=>unknown;page?:(page:string)=>unknown;message?:(id:string,index:number)=>Promise<boolean>};
        resolveComposerPath?: (path:string,session:unknown)=>string;
    };
    /** 弹系统文件对话框，返回选中的路径（取消时 null / 空）。 */
    pickFiles: () => Promise<string[] | null | undefined>;
    /** 抢占（生成中 Ctrl+Shift+Enter）：停掉当前轮重来。 */
    preemptComposerMessage: (opts?: {plain?: boolean; text?:string}) => unknown;
    /** 排队消息读写（所有权在 ai-message-queue，宿主只转发四个口）。 */
    queue: ComposerQueuePort;
    /** 读文本文件（maxChars 截断；返回 text + 后端 OpenFile 的元数据）。 */
    readTextFile: (path: string, maxChars?: number, allowLarge?: boolean) => Promise<{text: string; data?: {name?: string} | null}>;
    /** 读 mp4 为 data URL（白名单与大小门禁在 Go 侧）。 */
    readVideoFile: (path: string) => Promise<string>;
    /** 执行一条斜杠命令 / 补全项。 */
    runSlashCommand: (item: unknown) => unknown;
    settings: ComposerSettingsRef;
    /** 上下文菜单出口（右键编辑菜单由 core/edit-menu 统一构造 items）。 */
    showContextMenu: (items: unknown[], x: number, y: number, options?: {variant: 'command'}) => void;
    /** 附件图片的只读预览。 */
    showImagePreview: (item: unknown) => void;
    /** 输入区上方的提示条（第二参 true = 错误态）。 */
    showNote: AIFlash;
    /** 斜杠补全的共享状态（与 ai-slash 域同一只对象）。 */
    slashState: ComposerSlashStateRef;
    /** 停当前流的生成（byUser = 用户手动停，压缩中则取消一次性压缩）。 */
    stopGeneration: (stream?: unknown, byUser?: boolean, options?:{keepBackground?:boolean;compactAfterStop?:boolean}) => unknown;
    /** 把输入区正文提交成一轮（拼 quote / 附件后走 host 的发送链）；extra.composerSubmit 标记输入区来源。 */
    submitText: (text: string, truncateAt?: number | null, extra?: unknown) => Promise<unknown>;
    /**
     * 与起轮内核同源的「此刻不能直接起轮」判定：忙 / 压缩准备中 / 正文重读中。
     * 缺省回落本地忙探针（只看流与压缩任务）。**少判一维就会出现「composer 以为可直发 →
     * 内核判 busy → 消息被顶回输入区并提示该会话正忙」**，所以前台提交一律先用它分流。
     */
    isTurnBlocked?: (sessionId: string) => boolean;
    /** 直发成功起轮后解除暂停（否则该会话排队消息一直停着，等不到自动冲刷）。 */
    clearPause: (sessionId: string) => void;
    /** 当前查看会话的流镜像（忙探针按 sessionId 比对，避免误判别的会话）。 */
    syncStreamView: () => {sessionId?: string} | null;
    /**
     * 预测下一句（可选）：adopt 是 Tab 采纳的终检入口（返回 null = 不采纳、走正常 Tab 导航）；
     * invalidate 在输入 / 附件 / 发送等变化时作废预览与在途请求。未注入时整条链路不生效。
     */
    suggestion?: {
        adopt: () => string | null;
        dismiss?: () => boolean;
        review?: () => Parameters<typeof showPredictionMenu>[1];
        prepareSend?: (text: string) => (() => void) | undefined;
        invalidate: (reason?: string) => void;
    } | null;
    /**
     * 展开编辑标签页出口（可选）：在内容区打开当前会话的大编辑面，与输入区双向同步。
     * 未注入（浮窗 / dev mock）时右上角入口与 + 菜单项不生效。
     */
    openComposerExpandTab?: (spec: {sessionId: string; title?: string}) => unknown;
    /**
     * 展开编辑页对账通知（可选）：输入区正文变化后把 sessionId 交给宿主，
     * 宿主转发给该会话的展开页对账（正文未变时是空操作）。未注入时同步退化为
     * 「切回标签页时对账一次」。
     */
    notifyComposerExpandPage?: (sessionId: string) => void;
};

export function createComposerSubmission(ports:{
    el:{input?:HTMLElement|null}; currentSession:()=>{id?:string}|null;
    getAttachments:()=>unknown[];setAttachments:(items:unknown[])=>void;
    renderAttachments:()=>void;resizeInput:()=>void;hideSlash:()=>void;dropComposerDraft:(id:string)=>void;
}) {
    const {el,currentSession,getAttachments,setAttachments,renderAttachments,resizeInput,hideSlash,dropComposerDraft}=ports;
    // 提交瞬间清空输入区正文与本次要发的那批附件（Enter 即消失）。
    // 附件按 id 摘除而不是整表清空：起轮是异步的，这段窗口里用户新加的附件不能被吞。
    const submittedLinks=new WeakMap<any[],{start:number;id:string}[]>();
    function clearComposerOnSubmit(sessionId: any, snapshot: any[]): void {
        if (el.input) {
            const links=composerControl(el.input).sessionSpans?.();
            if(links?.length) submittedLinks.set(snapshot,links);
            composerControl(el.input).value = '';
            resizeInput();
        }
        hideSlash();
        // 草稿立刻作废：否则起轮窗口里切走再切回，会把已发出的原文从草稿复活回输入区。
        if (sessionId) dropComposerDraft(sessionId);
        if (snapshot.length) {
            const sentIds = new Set(snapshot.map((item: any) => item && item.id).filter(Boolean));
            setAttachments((getAttachments() || []).filter((item: any) => !item || !sentIds.has(item.id)));
        }
        // 无条件重画：没有附件时也要刷新发送按钮 / 上下文占用（输入区已空）。
        renderAttachments();
    }

    // 起轮没成：把提交时摘走的正文与附件还回输入区（旧实现是「成功才清」，失败本来就不动输入区）。
    // 只在用户没动过输入区时还原——仍空、没有新附件、还在同一会话；绝不覆盖新写的内容。
    function restoreComposerAfterFailure(sessionId: any, text: string, snapshot: any[]): void {
        if (!sessionId || String((currentSession() || {}).id || '') !== String(sessionId)) return;
        if (el.input && String(composerControl(el.input).value || '') !== '') return;
        if ((getAttachments() || []).length) return;
        if (snapshot.length) setAttachments(snapshot.slice());
        if (el.input && text) {
            const port=composerControl(el.input);
            if(port.resetDocument) port.resetDocument(text,submittedLinks.get(snapshot));
            else port.value=text;
            resizeInput();
        }
        renderAttachments();
    }

    return {clearComposerOnSubmit,restoreComposerAfterFailure};
}

export function createAIComposer(ctx: AIComposerDeps) {
    const el = ctx.el;
    // `el.attachSkill` 是从未存在的 DOM 引用：ai-dom-refs 里没有这个键，index.html 里也没有
    // 对应节点（附件按钮是 `#ai-attach`）。所以技能菜单的锚点一直走 200/200 兜底。
    // 收窄 `el` 时用显式断言保留原样——把锚点改到 `el.attach` 属 UI 行为变化，另开一批。
    const attachSkillEl = (el as AIDomRefs & {attachSkill?: HTMLElement | null}).attachSkill;
    const backend = ctx.backend || {};
    const compactOf = ctx.compactOf;
    // 会话「忙」判定：与面板同一套构件（ai-session-scope.js）。composer 只服务当前查看会话，
    // 所以流镜像 syncStreamView() 就是「当前会话的流」——按传入 id 比对，避免误判别的会话。
    const isSessionBusy = createSessionBusyProbe({
        streamOf: (id: any) => {
            const live = syncStreamView();
            return live && live.sessionId === id ? live : null;
        },
        compactOf,
    });
    // 直发前的同源门禁（见 deps.isTurnBlocked）：优先宿主注入，未注入时退回本地忙探针。
    const isTurnBlocked = typeof ctx.isTurnBlocked === 'function'
        ? ctx.isTurnBlocked
        : (sessionId: string) => isSessionBusy(sessionId);
    const currentSession = ctx.currentSession;
    const flash = ctx.flash;
    const getSelection = ctx.getSelection;
    const getWorkspaceContext = ctx.getWorkspaceContext;
    const listSkills = ctx.listSkills;
    const pickFiles = ctx.pickFiles;
    const readTextFile = ctx.readTextFile;
    const settings = ctx.settings;
    // 工作区根：超长粘贴落盘时用（未注入时不得静默发送残缺附件）。
    const getScopeRoot = typeof ctx.getScopeRoot === 'function' ? ctx.getScopeRoot : () => '';
    // 附件只读预览：面板注入，输入区 chip 与已发送卡片共用同一实现（ai-panel.js 的 openAttachmentDoc）。
    const openAttachmentDoc = typeof ctx.openAttachmentDoc === 'function' ? ctx.openAttachmentDoc : null;
    const showContextMenu = ctx.showContextMenu;
    const showImagePreview = ctx.showImagePreview;
    const showNote = ctx.showNote;
    const syncStreamView = ctx.syncStreamView;
    const hideSlash = ctx.hideSlash;
    const moveSlashSelection = ctx.moveSlashSelection;
    const runSlashCommand = ctx.runSlashCommand;
    const handleSlashText = ctx.handleSlashText;
    const enqueueComposerMessage = ctx.enqueueComposerMessage;
    const interjectComposerMessage = ctx.interjectComposerMessage;
    const preemptComposerMessage = ctx.preemptComposerMessage;
    const entryOf = ctx.entryOf;
    const readVideoFile = ctx.readVideoFile;
    // 图片三层限制：经 ctx 取当前投影（未注入时回落内置快照，dev mock 也能跑）。
    const imageLimits = typeof ctx.imageLimits === 'function' ? ctx.imageLimits : () => FALLBACK_IMAGE_LIMITS;
    // 排队消息的读写经队列模块 API（所有权在 ai-message-queue.js，阶段 A 迁移）
    const queue = ctx.queue;
    const slashState = ctx.slashState;
    const submitText = ctx.submitText;
    const clearPause = typeof ctx.clearPause === 'function' ? ctx.clearPause : () => {};
    const nextAttachSeq = ctx.nextAttachSeq;
    // 引用卡片点击开全文：复用主窗的只读虚拟文档标签（未注入时卡片只展示摘要、不可点）。
    const openVirtualDoc = ctx.openVirtualDoc;
    // 路径引用点击跳行列：主窗 openTargets 出口（浮窗未注入时 chip 只显示悬浮信息）。
    const openTargets = typeof ctx.openTargets === 'function' ? ctx.openTargets : null;
    // 双击 Esc 停止生成：判定与全局搜索「双击 Shift」同一状态机（core/shift-double-tap.js，
    // key 换成 Escape）。监听在输入框上（面板侧挂 keydown/keyup）——只有 composer 聚焦时才接收事件。
    const stopGeneration = ctx.stopGeneration;
    // 排队/插话/抢占消费输入内容后作废会话草稿（草稿槽在 ai-panel.js）：不drop的话，切走再
    // 切回会从草稿复活出已排队的文本（排队消息回流输入框实测）。未注入时跳过。
    const dropComposerDraft = typeof ctx.dropComposerDraft === 'function' ? ctx.dropComposerDraft : null;
    const suggestion = ctx.suggestion || null;
    // 展开编辑出口（未注入时右上角入口与 + 菜单项不生效）
    const openComposerExpandTab = typeof ctx.openComposerExpandTab === 'function' ? ctx.openComposerExpandTab : null;
    // 展开编辑页对账通知（未注入时同步退化为「切回标签页时对账一次」）
    const notifyExpandPage = typeof ctx.notifyComposerExpandPage === 'function' ? ctx.notifyComposerExpandPage : null;
    const escDoubleTap = createShiftDoubleTap({key: 'Escape'});

    // —— 随域迁入的输入区状态（原 ai-panel.js 闭包级）——
    let attachments: any[] = [];
    const navigate=(target:ComposerFileTarget|{url:string},session:unknown)=>navigateComposerTarget(ctx,target,session);
    const entityActions=showContextMenu?{
        menu:showContextMenu,flash,jump:ctx.navigation?.jumpQuote,
        file:openTargets?(path:string)=>openTargets([{path,line:0,column:0}]):undefined,
        read:async (path:string)=>(await readTextFile(path,10<<20,true)).text,
        openPath:openTargets?(path:string)=>navigate({path,line:0,column:0},currentSession()):undefined,
        fetchPage:backend.WebFetch?async(url:string)=>{
            const result=await backend.WebFetch(url,32768,12000);
            return [result.title,result.finalUrl,result.text].filter(x=>typeof x==='string').join('\n\n');
        }:undefined,
    }:undefined;
    const openEntity=(item:ComposerAtom,session?:unknown)=>openComposerEntity(ctx,item,session);
    const rich = el.input?.classList?.contains?.('composer-editable') ? new ComposerEditable(el.input, {
        root: () => ctx.getScopeRoot?.() || '', session: composerSessionId, items: () => attachments,
        settings,layout:items=>{attachments=items;},
        sessionLinks:ctx.sessionLinks,
        tip: item => item.kind==='session' ? `${item.label}\n${item.sessionId}` : item.kind === AI_QUOTE_KIND ? quoteTipText(item) : attachmentTipText(item),
        open: item => {
            if(item.kind==='session') {
                const target=resolveSourceLink(ctx.sessionLinks,item.sessionId);
                if(target?.state!=='open') return flash(target?.state==='archived'?'该会话已归档':'未找到该会话',true);
                if(target.id===composerSessionId()) return flash('已在当前会话');
                return ctx.sessionLinks?.openSession?.(target.id);
            }
            if(item.raw || item.kind==='video') return openEntity(item);
            if (item.kind === 'image') return showImagePreview(item);
            if (item.kind === 'file' || item.kind === 'skill' || item.kind==='element') return openAttachmentDoc?.(item);
            if (item.kind === AI_QUOTE_KIND) {
                const doc = quoteFullDoc(item);
                openVirtualDoc?.(doc.name, doc.content, {readOnlyFixed:true,viewKind:'document'});
            } else if (item.path) openComposerReference(openTargets,item);
        },
        navigate:target=>navigate(target,currentSession()),
        actions:entityActions,
        sync: (items, removed) => {
            const next = new Set(items.map(i=>i.id));
            const rest = attachments.filter(i=>!removed.has(i.id) && !next.has(i.id));
            const reordered=rest.some(i=>i.kind==='image') && items.some((i,n)=>attachments[n]?.id!==i.id);
            attachments = [...items, ...rest];
            if (reordered || removed.size!==next.size || items.some(i=>!removed.has(i.id))) renderAttachments();
        },
    }) : null;
    function applyDisplay() {
        if(!rich?.applyDisplay()) return false;
        renderAttachments();resizeInput();
        return true;
    }
    // 加载项只存在于视图，绝不进入草稿、排队消息或模型载荷。不同会话和并发拖入独立计数。
    const pendingImages = new Map<string, Set<string>>();
    function tray() {
        const visible = rich ? attachments.filter(i=>!rich.isInline(i)) : attachments;
        if (rich?.inline({kind:'image'}) || !pendingImages.size) return visible;
        const paths = pendingImages.get(composerSessionId());
        if (!paths?.size) return visible;
        const max = (imageLimits() || FALLBACK_IMAGE_LIMITS).maxImagesPerMessage;
        const slots = Math.max(1, max - attachments.filter(i=>i.kind==='image').length);
        return visible.concat(Array.from(paths).slice(0,slots).map(path=>({kind:'pending-image',label:path.split(/[\\/]/).pop()})));
    }
    function waitingForImages() {
        const id=composerSessionId();
        if(attachments.some(i=>i.kind==='missing-media')) {
            flash('图片未恢复，请移除缺失项并重新附加',true);return true;
        }
        if (!rich?.pending && !pendingImages.get(id)?.size && !pendingPastes.has(id)) return false;
        flash('附件处理中，请稍后发送');
        return true;
    }
    function reservePaths(paths:string[],point?:{x:number;y:number},pasted:ComposerAtom[]=[]) {
        const slots=new Map<string,ComposerAtom>();
        if(!rich) return slots;
        const fresh:ComposerAtom[]=[];
        let imageIndex=0;
        let available=(imageLimits()||FALLBACK_IMAGE_LIMITS).maxImagesPerMessage;
        for(const path of paths) {
            if(isReadableVideoPath(path)) continue;
            const image=isReadableImagePath(path);
            if(!rich.inline({kind:image?'image':'file'})) continue;
            if(image && --available<0) continue;
            const existing=image?pasted[imageIndex++]:undefined;
            const slot=existing || {id:newId('loading-'),kind:image?'pending-image':'pending-file',label:path.split(/[\\/]/).pop()||path};
            if(!existing) fresh.push(slot);
            slots.set(path,slot);
        }
        if(fresh.length && !rich.reserve(fresh,point)) slots.clear();
        return slots;
    }
    function attachValidated(item:any,keepFocus=true) {
        item.id = 'att-' + nextAttachSeq();
        if (attachments.some(i=>i.id===item.id)) item.id = newId('att-');
        const {inlineRange,inlineSlot,...clean} = item;
        if (rich && composerTokenKind(item.kind) && rich.inline(clean)) {
            if (inlineSlot ? !rich.settle(inlineSlot,clean) : !rich.insert(clean,inlineRange)) {
                flash(inlineSlot?'附件插入位置已失效，请重新添加':'输入框暂不可编辑，请结束组字后重试',true);
                return false;
            }
        } else {
            if(inlineSlot) rich?.settle(inlineSlot);
            if(rich && inlineRange && el.input) composerControl(el.input).setRangeText('',inlineRange.anchor,inlineRange.focus,'end');
            attachments.push(clean);
            renderAttachments();
        }
        if (keepFocus) el.input?.focus();
        return true;
    }

    function composerSessionId() {
        const session = typeof currentSession === 'function' ? currentSession() : null;
        return session && session.id ? String(session.id) : '';
    }

    function sameComposerSession(sessionId: any) {
        return !sessionId || composerSessionId() === sessionId;
    }

    // 当前粘贴模式（每次读，设置改了下次粘贴即生效）。未注入 settings 时默认转附件。
    function pasteMode() {
        return normalizePasteMode(settings && settings.aiLongPaste);
    }

    // ---------- 超长粘贴：转附件（超过正文上限 / 超过附件单件上限） ----------

    // 落盘目录：工作区**数据根**下的 tmp/paste（不是项目根下的 .cadt）。
    // 外置存储的工作区必须落应用数据目录——按项目根拼会在主目录里长出一个 .cadt。
    const PASTE_TMP_REL = 'tmp/paste';
    let pasteFileSeq = 0;

    // 工作区根 + 相对路径拼接（Windows 根用 \ 时沿用，mock:// 前缀保持 /）。
    function scopePath(root: any, rel: any) {
        const base = String(root || '').replace(/[\\/]+$/, '');
        if (!base) return '';
        const sep = base.includes('\\') && !base.startsWith('mock://') ? '\\' : '/';
        const tail = String(rel || '').replace(/^[\\/]+/, '').split('/').join(sep);
        return base + sep + tail;
    }

    // 把超长文本写成工作区临时文件，返回路径（无工作区或写盘失败返回空串）。
    // 落盘走原子写：这是 .cadt/tmp 下的应用内务文件，不留半截（进程被杀时正常写会留下
    // 截断的 paste-N.txt，附件路径指向残缺内容比写失败更难发现）。旧宿主没有该绑定则回落 SaveFile。
    async function writePasteTempFile(text: any) {
        const root = aiTextOf(getScopeRoot());
        const atomic = typeof backend.SaveFileAtomic === 'function';
        if (!root || !backend.AIEnsureDir || (!atomic && typeof backend.SaveFile !== 'function')) return '';
        // 数据目录必须由宿主确认：宿主拒绝 / 缓存失效 / 迁移中 / 配置损坏时一律不落盘，
        // 绝不回落到项目根（那会在主目录里长出一个 .cadt）。
        let dataRoot = '';
        try {
            dataRoot = await workspaceDataRootForWrite(backend, root);
        } catch (e) {
            throw new Error('无法确认工作区数据目录（宿主拒绝或配置正在变更），长文本未落盘。请稍后重试。');
        }
        if (!dataRoot) throw new Error('无法确认工作区数据目录，长文本未落盘。请稍后重试。');
        const now = new Date();
        const pad = (n: any) => String(n).padStart(2, '0');
        const stamp = '' + now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '-' +
            pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds()) + '-' + now.getMilliseconds();
        const dir = scopePath(dataRoot, PASTE_TMP_REL);
        const path = scopePath(dir, 'paste-' + stamp + '-' + (++pasteFileSeq) + '.txt');
        try {
            await backend.AIEnsureDir(dir);
            // 绑定必须带 backend 前缀调用：mock / 服务化绑定是对象方法（SaveFileAtomic 内部转调 this.SaveFile）
            if (atomic) await backend.SaveFileAtomic(path, text, 'lf', false, 'utf-8');
            else await backend.SaveFile(path, text, 'lf', false, 'utf-8');
            return path;
        } catch (e: any) {
            // 交由调用方提示失败，保留已有草稿与剪贴板
            throw new Error('长文本未能保存为附件（' + ((e && e.message) || e) + '）。');
        }
    }

    // 超长文本转附件：≤ 单件上限走 content（随消息走），超过则落盘 + 路径引用。
    async function attachPastedText(text: any, opts?: any) {
        const sessionId = composerSessionId();
        const value = String(text == null ? '' : text);
        if (!value) return false;
        const label = (opts && opts.label) || '粘贴文本.txt';
        const textStats={lines:countPasteLines(value),chars:value.length,bytes:new Blob([value]).size};
        if (value.length <= PASTE_ATTACH_MAX_CHARS) {
            return sameComposerSession(sessionId) && addAttachment({
                kind: 'file', label, content: value, source: 'paste', previewKind: 'text',textStats,
            }, opts);
        }
        let path = '';
        try {
            path = await writePasteTempFile(value);
        } catch (e: any) {
            if (!sameComposerSession(sessionId)) return false;
            flash('长文本未能保存为附件，未截断或发送。' + String((e && e.message) || e), true);
            return false;
        }
        if (!sameComposerSession(sessionId)) return false;
        if (opts?.isCurrent && !opts.isCurrent()) return false;
        if (path) {
            const name = path.split(/[\\/]/).pop() || label;
            return addAttachment({
                kind: 'file',
                label: name,
                path,
                textStats,inlineSlot:opts?.inlineSlot,content: pasteFileAttachmentText(path, value.length, textStats.lines),
                source: 'paste',
                previewKind: 'text',
                // 真实正文在 path 指向的文件里，content 只是给模型的说明文本；
                // openAttachmentDoc 见 source='paste' 且有 path 时按 path 读全文。
            }, opts);
        }
        flash('长文本未能保存为附件，未截断或发送。请打开可写工作区后重试，或分段粘贴。', true);
        return false;
    }

    // 同步返回 null = 原生插入（保留选区、撤销和输入法）；Promise = 必须在 paste 同步阶段
    // 阻止浏览器插入。主输入、右键菜单和展开编辑共享此口，附件不回填 textarea 或抢焦点。
    const pendingPastes = new Map<string, number>();
    function routePastedText(text: string, target: HTMLElement, isCurrent?: () => boolean): Promise<boolean> | null {
        if (!text) return null;
        const control = composerControl(target);
        const selected = control.selectedLength ?? Math.max(0, (control.selectionEnd || 0) - (control.selectionStart || 0));
        const retainedChars = (control.value?.length ?? 0) - selected;
        const action = decidePasteAction(text, {mode: pasteMode(), retainedChars});
        if (action === 'inline') return null;
        const id = composerSessionId();
        const slot=action==='file' && rich?.inline({kind:'file',source:'paste'})?{kind:'pending-file',id:newId('loading-'),label:'粘贴文本'}:undefined;
        const inlineSlot=slot && rich?.reserve([slot])?slot:undefined;
        const pending = attachPastedText(text, {keepFocus: false, isCurrent,inlineSlot});
        if (action !== 'file') return pending;
        pendingPastes.set(id, (pendingPastes.get(id) || 0) + 1);
        return pending.finally(() => {
            if(inlineSlot) rich?.settle(inlineSlot);
            const remaining = (pendingPastes.get(id) || 1) - 1;
            if (remaining) pendingPastes.set(id, remaining);
            else pendingPastes.delete(id);
        });
    }

    // 发送前兜底：正文超过单条消息上限（手打过长等）时整段转附件，
    // 正文换成一句占位——比内核直接「消息过长」拒发更能保住内容。
    // 返回替换后的正文；无需处理时返回 null（调用方零成本）。
    async function absorbOverflowText(rawText: any,isCurrent:()=>boolean) {
        const value = String(rawText == null ? '' : rawText);
        if (value.length <= PASTE_INLINE_MAX_CHARS) return null;
        if(ctx.textOnly){
            flash('当前输入区仅支持文本，请分段发送。',true);
            return null;
        }
        const ok = await attachPastedText(value, {label: '长文本.txt',isCurrent});
        if (!ok) return null;
        return pasteOverflowPlaceholder(value.length);
    }

    function removeAttachmentById(id:unknown) {
        const item=attachments.find(i=>i.id===id);
        attachments=attachments.filter(i=>i.id!==id && !(item?.resourceId && i.resourceId===item.resourceId && !rich?.isInline(i)));
        renderAttachments();
        ctx.ui.updateContextCount();
    }
    function renderAttachments() {
        if (!el.attach) return;
        renderAttachmentChips(el.attach, tray(), {
            allItems:attachments,
            onRemove: (item: any) => {
                removeAttachmentById(item.id);
            },
            onImageClick: (item: any) => showImagePreview(item),
            onQuoteClick: (item: any) => {
                if (!openVirtualDoc) return;
                const doc = quoteFullDoc(item);
                openVirtualDoc(doc.name, doc.content, {readOnlyFixed: true, viewKind: 'document'});
            },
            // 文件 chip 点击开只读预览：粘贴文本直接看 content，落盘附件按 path 读全文。
            onFileClick: (item: any) => openAttachmentDoc && openAttachmentDoc(item),
            // 路径引用点击跳源文件行列（宿主 openTargets 出口；浮窗未注入时不传，
            // chip 只显示悬浮信息、不做成可聚焦的假按钮——与气泡卡同一降级口径）
            ...(typeof openTargets === 'function' ? {
                onRefClick: (item: ComposerAtom) => openComposerReference(openTargets,item),
            } : {}),
        });
        ctx.ui.updateContextCount();
        ctx.ui.updateSendState();
        if (notifyExpandPage) notifyExpandPage(composerSessionId());
        // 附件增删都在这里收口：预测建议按「输入框空且无附件」显示，必须等 attachments 真正
        // 改完再重画。以前在 addAttachment 开头就 invalidate，那时数组还是空的——同步判定
        // 反而把建议显示了，随后 push 进去没人再算一遍，于是引用 / 附件和覆盖层叠在一起。
        if (suggestion) suggestion.invalidate('attachment');
    }

    // keepFocus:false = 加完不抢输入区焦点（展开编辑标签页路径：焦点留在展开页编辑区）
    function addAttachment(item: any, opts?: { keepFocus?: boolean }) {
        // 预测建议的重画在 renderAttachments 末尾（那时数组已改完）；这里不能提前 invalidate。
        if (!item) return false;
        if (item.kind==='directory' && item.raw) {
            const {inlineSlot,...dir}=item;
            if(!rich?.inline(dir)) return false;
            return inlineSlot?rich.settle(inlineSlot,dir):rich.insert(dir);
        }
        if (item.kind === 'element') {
            // 内置浏览器拾取到的元素：正文自解释（选择器/尺寸/样式/组件），没有本地源码 path。
            const picks = Array.isArray(item.picks) ? item.picks : [];
            if (!picks.length) return false;
            const existing = attachments
                .filter((current: any) => current.kind === 'element')
                .reduce((keys: string[], current: any) => keys.concat(elementDedupKeys(current)), [] as string[]);
            const keys = elementDedupKeys(item);
            if (keys.length && keys.every((key: string) => existing.includes(key))) {
                flash('该元素已在输入区');
                return false;
            }
            if (attachments.filter((current: any) => current.kind === 'element').length >= ELEMENT_MAX_ATTACHMENTS) {
                flash('每条消息最多附加 ' + ELEMENT_MAX_ATTACHMENTS + ' 组页面元素，请先移除一些', true);
                return false;
            }
            return attachValidated(item, opts?.keepFocus !== false);
        }
        if (item.kind === 'image') {
            // 模型条目未勾选图像输入时拒绝附加（粘贴 / 拖拽 / 文件对话框统一走这里）
            const entry = entryOf(currentSession());
            if (entry && entry.modalities && entry.modalities.image === false) {
                flash('当前模型（' + (entry.model || '未命名') + '）未勾选图像输入，可在模型设置中开启', true);
                return false;
            }
            if (!item.data) {flash('图片编码结果为空，请重新添加',true);return false;}
            // 张数 + 请求预算走 ai-image-policy（单一真源经 ctx 投影，未注入时回落内置快照）。
            const limits = imageLimits() || FALLBACK_IMAGE_LIMITS;
            const existing=uniqueComposerImages(attachments,false);
            const prior=existing.find(p=>composerImageEqual(p,item));
            if(prior) {
                if(rich?.inline(item)) return attachValidated(reuseComposerImage(item,[prior]),opts?.keepFocus!==false);
                const n=existing.indexOf(prior)+1;
                el.attach?.querySelector<HTMLElement>(`[data-image-number="${n}"]`)?.focus();
                return true;
            }
            const currentImages=existing.concat(attachments.flatMap(a=>a.kind==='element' && a.shot?.data?[a.shot]:[]));
            if (currentImages.length >= limits.maxImagesPerMessage) {
                flash('每条消息最多附加 ' + limits.maxImagesPerMessage + ' 张图片', true);
                return false;
            }
            const budget = checkRequestBudget(limits, currentImages.concat([{data: item.data}]));
            if (!budget.ok) {
                flash(budget.reason!, true);
                return false;
            }
            return attachValidated({...reuseComposerImage(item,[]),trayOwner:!rich?.inline(item)}, opts?.keepFocus !== false);
        }
        if (item.kind === 'video') {
            // 模型条目未勾选视频输入时拒绝附加（粘贴 / 文件对话框统一走这里）
            const entry = entryOf(currentSession());
            if (entry && entry.modalities && entry.modalities.video === false) {
                flash('当前模型（' + (entry.model || '未命名') + '）未勾选视频输入，可在模型设置中开启', true);
                return false;
            }
            if (!item.data) return false;
            if (attachments.some((current: any) => current.kind === 'video')) {
                flash('每条消息最多附加 ' + AI_VIDEO_LIMIT + ' 个视频', true);
                return false;
            }
            return attachValidated(item, opts?.keepFocus !== false);
        }
        const isReference = item.kind === 'reference' || item.kind === 'selection_reference';
        if (isReference) {
            if (!item.path) return false;
            const duplicate = attachments.some((current: any) => {
                if (current.kind !== item.kind || current.path !== item.path) return false;
                if (item.kind !== 'selection_reference') return true;
                const a = item.start || {};
                const b = item.end || {};
                const x = current.start || {};
                const y = current.end || {};
                return a.line === x.line && a.column === x.column && b.line === y.line && b.column === y.column;
            });
            if (duplicate) {
                flash('该引用已在输入区');
                return false;
            }
            return attachValidated(item, opts?.keepFocus !== false);
        }
        if (!item.content) return false;
        if (item.content.length > 64 << 10) {
            if(item.kind==='file') item.delivery='truncated';
            item.content = item.content.slice(0, 64 << 10) + '\n…（已截断到 64KB）';
        }
        const total = attachments.reduce((sum: any, current: any) => sum + aiTextOf(current.content).length, 0);
        if (total + item.content.length > 256 << 10) {
            flash('附加内容总量超过 256KB，请减少文件或选区', true);
            return false;
        }
        const duplicate = attachments.some((current: any) => {
            if (item.kind === 'skill' && current.kind === 'skill') {
                return current.label === item.label;
            }
            if (item.kind === 'selection' && current.kind === 'selection') {
                return current.content === item.content;
            }
            if (item.kind === 'file' && current.kind === 'file') {
                return !!item.path && current.path === item.path;
            }
            if (item.kind === AI_QUOTE_KIND && current.kind === AI_QUOTE_KIND) {
                return current.source === item.source && current.index === item.index &&
                    current.scope === item.scope && current.content === item.content;
            }
            return false;
        });
        if (duplicate) {
            flash('该内容已经附加');
            return false;
        }
        return attachValidated(item, opts?.keepFocus !== false);
    }

    // 降采样 / 压缩链在 ai-image-encode.js（与 read_image 工具共用单一实现），这里只补「输入框口径」：体积上限、尺寸上限、
    // 像素门禁与默认名。归一化长边 / 像素 / 边长走投影值（改 Go 的 aiimagepolicy 即可生效），编码后体积仍用常量兜底
    // ——它与 ai-image-encode.js 的默认预算同源。
    function prepareImageAttachment(file: any): any {
        const limits = imageLimits() || FALLBACK_IMAGE_LIMITS;
        return prepareImagePayload(file, {
            maxInputBytes: AI_IMAGE_MAX_INPUT_BYTES,
            maxDim: limits.maxNormalizedDimension,
            maxPixels: limits.maxImagePixels,
            maxDimension: limits.maxImageDimension,
            maxBase64: AI_IMAGE_MAX_BASE64,
            name: (file && file.name && file.name !== 'image.png') ? file.name : '粘贴的图片',
        });
    }

    // 视频：不降质不截帧（浏览器无法解任意容器），原样 base64；体积门禁在这里与传输层双保险。
    async function prepareVideoAttachment(file: any): Promise<any> {
        if (!file) throw new Error('没有视频数据');
        if (file.size > AI_VIDEO_MAX_INPUT_BYTES) throw new Error('视频超过 16 MB（请先压缩）');
        let mime = String(file.type || '').toLowerCase();
        if (!AI_VIDEO_MIMES.includes(mime)) {
            if (!isReadableVideoPath(file.name)) throw new Error('不支持的视频格式（当前仅支持 mp4）');
            mime = 'video/mp4';
        }
        const data = bufferToBase64(await file.arrayBuffer());
        if (data.length > AI_VIDEO_MAX_BASE64) throw new Error('视频超过 base64 上限');
        return {mime, data, bytes: file.size, name: String(file.name || '').trim() || '视频'};
    }

    // 按路径构造附件对象（不写进输入区）：消息原地编辑区的「＋ 添加」与输入区共用同一条链路。
    async function attachmentVideoFromPath(path: any) {
        if (!path) return null;
        if (!readVideoFile) throw new Error('当前版本不支持读取视频');
        const dataURL = await readVideoFile(path);
        const payload = aiVideoFromSrc(dataURL, String(path).split(/[\\/]/).pop());
        if (!payload) throw new Error('不是支持的 mp4 视频');
        // path 只用于「同一次拖放里别重复附加同一个文件」的去重，不进模型载荷
        return {kind: 'video', label: payload.name, path, ...payload};
    }

    async function attachVideoPath(path: any) {
        const sessionId = composerSessionId();
        try {
            const item = await attachmentVideoFromPath(path);
            return sameComposerSession(sessionId) && item ? addAttachment(item) : false;
        } catch (e: any) {
            flash('附加视频失败：' + ((e && e.message) || e), true);
            return false;
        }
    }

    // 从粘贴 / 拖放的 DataTransfer 构造附件数组（不写输入区）：输入区 Ctrl+V、消息原地编辑区
    // 与展开编辑页共用同一份解析（图片降采样 / 视频校验 / 整批源准入）。
    // data 可以是活的 DataTransfer，也可以是 snapshotPasteFiles 的快照——**调用方必须同步快照**：
    // DataTransfer 只在 paste 事件的同步阶段有效，await 过之后 items 就空了（贴图内容会整批丢）。
    // opts.currentImages：调用方已有的图片（编辑区没有 composer 的 attachments，预算要按它算）。
    async function attachmentsFromDataTransfer(data: any, opts?: any) {
        const snap = isPastedFiles(data) ? data : snapshotPasteFiles(data);
        return attachmentsFromFiles(snap, opts);
    }

    async function attachmentsFromFiles(snap: any, opts?: any) {
        const files: any[] = (snap && Array.isArray(snap.images)) ? snap.images : [];
        const videoFiles: any[] = (snap && Array.isArray(snap.videos)) ? snap.videos : [];
        const out: any[] = [];
        if (files.length) {
            const limits = imageLimits() || FALLBACK_IMAGE_LIMITS;
            const currentImages = (opts && Array.isArray(opts.currentImages))
                ? opts.currentImages
                : attachments.filter((item: any) => item.kind === 'image');
            // 源准入层（对齐 dsh 语义）：整批不合规就整批拒收，不留到提交时回滚。
            // 注意只跳过图片循环——同一次粘贴里的视频不该被图片的问题连累。
            const sourceCheck = checkSourceBatch(limits, currentImages, files,true);
            if (!sourceCheck.ok) {
                flash(sourceCheck.reason!, true);
            } else {
                for (const file of files) {
                    try {
                        const prepared = await prepareImageAttachment(file);
                        prepared.kind = 'image';
                        prepared.label = prepared.name;
                        out.push(prepared);
                    } catch (err: any) {
                        flash('图片处理失败：' + ((err && err.message) || err), true);
                    }
                }
            }
        }
        for (const file of videoFiles) {
            try {
                const prepared = await prepareVideoAttachment(file);
                prepared.kind = 'video';
                prepared.label = prepared.name;
                out.push(prepared);
            } catch (err: any) {
                flash('视频处理失败：' + ((err && err.message) || err), true);
            }
        }
        return out;
    }

    // 读系统剪贴板里的文件列表（资源管理器复制 / 剪切过来的）→ 可附加的路径。
    // 为什么要绕这一圈：paste 事件里的 DataTransfer 只有 File 对象，浏览器不暴露本地路径，
    // 于是非图片 / 非视频文件在 attachmentsFromDataTransfer 里被整批静默丢掉（只能拖进来）；
    // 右键菜单的「粘贴」更拿不到 paste 事件，而 GetClipboardImage 只认位图（CF_DIB / PNG），
    // 复制一个图片文件时它读到空串 —— 三条入口（输入区 / 展开编辑 / 消息原地编辑）都只能
    // 请后端回读 CF_HDROP 的文件列表。目录只产生路径引用，不读取目录内容。
    async function clipboardFilePaths(): Promise<string[]> {
        if (!backend.ReadClipboardFiles) return [];
        let files: any = null;
        try {
            files = await backend.ReadClipboardFiles();
        } catch (e: any) {
            // 读系统剪贴板失败按「没有文件」处理：调用方接着走贴图 / DataTransfer 通道
            return [];
        }
        const picked = clipboardAttachPaths(files);
        if(picked.dirs && rich?.inline({kind:'directory'})) {
            return files.entries.flatMap((entry:any)=>{
                const path=String(entry?.path || '').trim();
                return path?[entry.isDir?path.replace(/[\\/]*$/,'/'):path]:[];
            });
        }
        if (!picked.paths.length) {
            if (picked.dirs) flash('文件夹不能作为附件', true);
            else if (picked.missing) flash('剪贴板里的文件已不存在', true);
        }
        return picked.paths;
    }

    // 剪贴板文件列表 → 附件数组但**不写输入区**（图片预算按 opts.currentImages）：
    // 消息原地编辑区与「展开编辑」标签页把附件放进自己的容器，不能走 attachPaths。
    // 构造口径与 pickAttachmentFiles 完全一致（图片降采样 / 视频校验 / 文本读取降级）。
    async function attachmentItemsFromClipboard(opts?: any): Promise<unknown[]> {
        const paths = await clipboardFilePaths();
        const out: unknown[] = [];
        opts={...opts,sourceBatch:[]};
        for (const path of boundedPaths(paths)) {
            try {
                const item = await attachmentFromPath(path, opts);
                if (item) out.push(item);
            } catch (e: any) {
                flash(e && e.sourceCheck ? e.message : '附加失败：' + ((e && e.message) || e), true);
            }
        }
        return out;
    }

    // 剪贴板里的文件直接附加进输入区（Ctrl+V / 右键「粘贴」）：拿到真实路径后走与拖放 /
    // 文件对话框同一条 attachPaths——图片降采样、文本读正文、视频原样通道、张数与体积预算
    // 全部一致（长文本粘贴的两档设置只管文本，不涉及文件附件）。
    // 返回 true = 剪贴板里的文件已被本函数接管（调用方不要再走 DataTransfer 分支）。
    async function attachClipboardFiles(pastedSlots?:ComposerAtom[]): Promise<boolean> {
        const sessionId = composerSessionId();
        const paths = await clipboardFilePaths();
        if (!sameComposerSession(sessionId)) return true;
        if (!paths.length) return false;
        await attachPaths(paths,{pastedSlots});
        return true;
    }

    async function handleInputPaste(e: any) {
        const data = e.clipboardData;
        if (!data || !el.input) return;
        const sessionId = composerSessionId();
        const text = data.getData('text/plain');
        if(ctx.textOnly){
            e.preventDefault();
            if(text && !rich?.composing) composerControl(el.input).pastePlain?.(text);
            return;
        }
        const hasFile = Array.from(data.items || []).some((item: any) => item && item.kind === 'file');
        const pasted = hasFile ? snapshotPasteFiles(data) : null;
        if (e.clipboardData && rich) e.preventDefault();
        if (rich?.composing) return;
        const pending = routePastedText(text, el.input);
        if (!pending && rich && text) composerControl(el.input).pastePlain?.(text,data.getData('application/x-cadt-composer-cut'));
        if (pending || (hasFile && !text)) e.preventDefault();
        // 图文混贴分别处理；短文本仍走原生插入，长文本不能因为还带文件就绕过上限。
        if (pasted) {
            // 先同步取快照，再回读文件列表。纯贴图没有文件路径，需要保留 DataTransfer 的 File。
            const slots:ComposerAtom[]=rich?.inline({kind:'image'})?pasted.images.slice(0,(imageLimits()||FALLBACK_IMAGE_LIMITS).maxImagesPerMessage)
                .map(file=>({kind:'pending-image',id:newId('loading-'),label:file.name||'图片'})):[];
            if(!rich?.reserve(slots)) slots.length=0;
            try {
                if (await attachClipboardFiles(slots)) return;
                const added = await attachmentsFromFiles(pasted);
                if (!sameComposerSession(sessionId)) return;
                let n=0;
                for (const item of added) {
                    const slot=item.kind==='image'?slots[n++]:undefined;
                    addAttachment(slot?{...item,inlineSlot:slot}:item,{keepFocus:false});
                }
            } finally {
                for (const slot of slots) rich?.settle(slot);
            }
        }
        if (pending) await pending;
    }

    async function attachmentTextFromPath(path: any) {
        if (!path) return null;
        const name = String(path).split(/[\\/]/).pop() || String(path);
        try {
            const read = await readTextFile(path, 64 << 10);
            const label = (read.data && read.data.name) || name;
            return {kind: 'file', label, path, content: read.text,
                textStats:{chars:read.text.length,lines:countPasteLines(read.text),bytes:new Blob([read.text]).size}};
        } catch (e: any) {
            // 二进制 / 超过文本读取上限：路径本身是有效的，降级为「路径引用」——
            // 不读正文（会炸上下文），也不静默丢弃（用户以为发过去了）。
            // 对齐 ZCode 的 resolvedPathReferenceAttachment；模型拿路径用对应工具自己读。
            const code = e && e.code;
            const reason = code === 'large' || code === 'binary' ? code : '';
            if (!reason) throw e;
            return {kind: 'file', label: name, path, delivery:'path', content: attachmentPathHint(path, reason)};
        }
    }

    async function attachPath(path: any, opts?: any) {
        if (!path) return false;
        const sessionId = composerSessionId();
        try {
            const item = await attachmentTextFromPath(path);
            return sameComposerSession(sessionId) && item ? addAttachment(item) : false;
        } catch (e: any) {
            flash('附加文件失败：' + ((e && e.message) || e), true);
            return false;
        }
    }

    // 图片文件走图片通道（降采样 + 三层准入），不要当文本读——
    // 文件对话框选 png 曾经会被 readTextFile 当文本处理而失败。
    async function attachmentImageFromPath(path: any, opts?: any) {
        if (!path) return null;
        if (!backend.ReadImageAsDataURL) throw new Error('当前版本不支持读取图片');
        const name = String(path).split(/[\\/]/).pop() || '图片';
        const dataURL = await backend.ReadImageAsDataURL(path);
        const file = dataUrlToFile(dataURL, name);
        if (!file) throw new Error('读到的图片数据无法解析');
        // 与粘贴同一条源准入：整批拒收 + 点名上限。
        // 编辑区没有 composer 的 attachments，调用方可传 currentImages 走同一份预算。
        const limits = imageLimits() || FALLBACK_IMAGE_LIMITS;
        const current = (opts && Array.isArray(opts.currentImages))
            ? opts.currentImages
            : attachments.filter((item: any) => item.kind === 'image');
        // 各入口共享同一批的源字节上限，逐个读取时只保留大小，不保留原始文件。
        const batch=opts?.sourceBatch;
        if(batch && batch.length>=limits.maxImagesPerMessage) throw Object.assign(new Error('一次最多处理 '+limits.maxImagesPerMessage+' 张图片'),{sourceCheck:true});
        const sourceCheck = checkSourceBatch(limits, current, batch?[...batch,file]:[file],true);
        if(batch) batch.push({size:file.size});
        if (!sourceCheck.ok) {
            const err: any = new Error(sourceCheck.reason!);
            err.sourceCheck = true;
            throw err;
        }
        const prepared = await prepareImageAttachment(file);
        prepared.kind = 'image';
        prepared.label = prepared.name;
        // path 只用于批内去重（图片附件按 dataURL 走，模型侧与粘贴的图片同构）
        prepared.path = path;
        return prepared;
    }

    async function attachImagePath(path: any) {
        const sessionId = composerSessionId();
        try {
            const item = await attachmentImageFromPath(path);
            return sameComposerSession(sessionId) && item ? addAttachment(item) : false;
        } catch (e: any) {
            flash(e && e.sourceCheck ? e.message : '附加图片失败：' + ((e && e.message) || e), true);
            return false;
        }
    }

    // 内置浏览器元素拾取：附件对象由 ai-element-attachment.ts 构造（picks + 自解释正文）。
    function attachElement(item: any) {
        return addAttachment(item);
    }

    // 元素截图：后端/注入通道给的是 dataURL（mock 与新路径）或纯 base64（旧路径），
    // 统一成 dataURL 后走与粘贴图片同一条降采样 + 预算链。opts.elementShot（内置浏览器的元素拾取）时
    // 截图并入元素卡（item.shot），不再单独占一张图片 chip——发送时由 groupAttachmentsForTurn 拆进 images 组。
    // 目标绑定：调用瞬间捕获最近一张无截图的元素卡对象引用，解码完成后按引用认领——
    // 连续拾取不会错挂（后截图先到也挂回自己的卡），目标已被删/已发送则丢弃并提示，
    // 不换宿主、不变成凭空出现的独立图片。
    // 不带 elementShot 的调用（宿主单独发来的截图，如屏幕截图「发给 AI」）一律是独立图片附件、不去认领元素卡：
    // 否则输入区里恰好留着一张没截图的旧元素卡时，无关的屏幕截图会被并进去。
    async function attachImageDataUrl(name: any, dataUrl: any, opts?: any) {
        const sessionId = composerSessionId();
        const elementShot = !!(opts && opts.elementShot);
        // 目标在解码前捕获（对象引用）：解码期间的元素增删不影响认领归属
        let target: any = null;
        if (elementShot) {
            for (let i = attachments.length - 1; i >= 0; i--) {
                const host = attachments[i];
                if (host && host.kind === 'element' && !host.shot) { target = host; break; }
            }
        }
        try {
            let text = String(dataUrl == null ? '' : dataUrl);
            if (!text) return false;
            if (!text.startsWith('data:')) text = 'data:image/png;base64,' + text;
            if (!text.startsWith('data:image/')) throw new Error('不是图片数据');
            // 模型未勾选图像输入时拒绝（与独立图片同一道门禁；元素卡本身是文本附件不受影响）
            const entry = entryOf(currentSession());
            if (entry && entry.modalities && entry.modalities.image === false) {
                flash('当前模型（' + (entry.model || '未命名') + '）未勾选图像输入，可在模型设置中开启', true);
                return false;
            }
            // 截图名加唯一后缀：同名截图在快照认领（shotName 按名对齐）时会互相冒认
            const shotName = String(name || '元素截图.png') + '#' + nextAttachSeq();
            const file = dataUrlToFile(text, shotName);
            if (!file) throw new Error('图片数据无法解析');
            const limits = imageLimits() || FALLBACK_IMAGE_LIMITS;
            // 已并入元素卡的截图同样占图片预算（张数 + 请求体积），不能只数独立图片项
            const current = uniqueComposerImages(attachments,false)
                .concat(attachments.filter((item: any) => item.kind === 'element' && item.shot && item.shot.data)
                    .map((item: any) => item.shot));
            const sourceCheck = checkSourceBatch(limits, current, [file],!target);
            if (!sourceCheck.ok) throw new Error(sourceCheck.reason!);
            const prepared = await prepareImageAttachment(file);
            prepared.kind = 'image';
            prepared.label = prepared.name;
            if (!sameComposerSession(sessionId)) return false;
            if (target) {
                // 目标仍在输入区且还没被别的截图占位才认领；已被删/已发送/已被占则丢弃
                const live=attachments.find(item=>item.kind==='element' && item.id===target.id);
                if (!live || live.shot) {
                    flash('元素截图到达时对应元素已不在输入区，已丢弃截图（元素文本不受影响）', true);
                    return false;
                }
                const budget = checkRequestBudget(limits, current.concat([prepared]));
                if (!budget.ok) {
                    flash(budget.reason!, true);
                    return false;
                }
                if(rich?.isInline(live)) {
                    if(!rich.attachShot(live.id,prepared)) {flash('元素截图未能附加，请结束组字后重试',true);return false;}
                } else live.shot=prepared;
                renderAttachments();
                return true;
            }
            return addAttachment(prepared);
        } catch (e: any) {
            flash((elementShot ? '附加元素截图失败：' : '附加截图失败：') + ((e && e.message) || e), true);
            return false;
        }
    }

    async function attachCurrentFile() {
        const context = getWorkspaceContext() || {};
        const path = context.activeFile && context.activeFile.path;
        if (!path) {
            flash('当前没有打开的文件', true);
            return false;
        }
        return attachPath(path, {focus: true});
    }

    function attachSelection() {
        const selection = getSelection ? getSelection() : null;
        if (!selection || !aiTextOf(selection.text).trim()) {
            flash('当前没有选中的内容', true);
            return false;
        }
        return addAttachment({
            kind: 'selection',
            label: selection.name || '选中内容',
            path: selection.path || '',
            content: selection.text,
        });
    }

    function referencePath(path: any, name: any) {
        const target = aiTextOf(path).trim();
        if (!target) {
            flash('当前文件没有可引用的绝对路径', true);
            return false;
        }
        const label = aiTextOf(name).trim() || target.split(/[\\/]/).pop() || target;
        return addAttachment({kind: 'reference', label, path: target});
    }

    function referenceSelection() {
        const selection = getSelection ? getSelection() : null;
        if (!selection || !aiTextOf(selection.path).trim()) {
            flash('当前没有可引用的选区或文件路径', true);
            return false;
        }
        const range = selection.selection;
        if (!range || !range.start || !range.end) {
            flash('当前选区缺少行列信息', true);
            return false;
        }
        return addAttachment({
            kind: 'selection_reference',
            label: selection.name || '选中内容',
            path: selection.path,
            start: range.start,
            end: range.end,
        });
    }

    // 对话引用：把 AI 回复（或用户消息）的整条 / 所选片段放进输入区附件条，
    // 发送时由 submitText 拼成 user content 前缀的 <quote> 标记，不进 <attachments>。
    function addMessageQuote(quote: any) {
        const source = quote && quote.source === 'user' ? 'user' : 'assistant';
        const index = Number(quote && quote.index) || 0;
        const scope = quote && quote.scope === 'selection' ? 'selection' : 'message';
        const content = aiTextOf(quote && quote.content);
        if (!content.trim()) {
            flash('这条消息没有可引用的正文', true);
            return false;
        }
        return addAttachment({
            kind: AI_QUOTE_KIND,
            label: quoteChipLabel({source, index, scope}),
            source,
            index,
            scope,
            content,
        });
    }

    async function attachFilesDialog() {
        const sessionId = composerSessionId();
        if (!pickFiles) {
            flash('当前版本不支持选择附加文件', true);
            return;
        }
        let paths;
        try {
            paths = await pickFiles();
        } catch (e: any) {
            flash('选择文件失败：' + ((e && e.message) || e), true);
            return;
        }
        if (!paths || !paths.length || !sameComposerSession(sessionId)) return;
        await attachPaths(paths);
    }

    function boundedPaths(paths:string[]) {
        const max=(imageLimits()||FALLBACK_IMAGE_LIMITS).maxImagesPerMessage;
        let n=0;
        const accepted=paths.filter(path=>!isReadableImagePath(path) || ++n<=max);
        if(n>max) flash(`一次最多处理 ${max} 张图片，已跳过 ${n-max} 张`,true);
        return accepted;
    }

    // 按路径构造附件（不写进输入区）：编辑区「＋ 添加」与输入区共用同一条链路。
    async function attachmentFromPath(path: any, opts: any) {
        if (!path) return null;
        if(rich?.inline({kind:'directory'})) {
            const dir=/[\\/]$/.test(path) || (!isReadableImagePath(path) && !isReadableVideoPath(path) &&
                backend.GetPathInfo && (await backend.GetPathInfo(path) as {isDir?:boolean}|null)?.isDir);
            if(dir) return detectComposerEntity(String(path).replace(/[\\/]*$/,'/'),kind=>kind==='directory');
        }
        if (isReadableVideoPath(path)) return attachmentVideoFromPath(path);
        if (isReadableImagePath(path)) return attachmentImageFromPath(path, opts);
        return attachmentTextFromPath(path);
    }

    // 外部拖放批量附加（整块 AI 面板都是落点，见 shell/file-drop-router.js）：
    // 按拖入顺序逐个构造附件 → addAttachment；某类触发上限后同批同类静默跳过，
    // 结束只汇总一次提示（20 张图刷 20 条红字比不看提示更糟）。
    async function attachPaths(paths: any, opts?: any) {
        const sessionId = composerSessionId();
        const existing = attachments.filter((item: any) => item && item.path && item.kind!=='image').map((item: any) => item.path);
        const pending = pendingImages.get(sessionId) || new Set<string>();
        existing.push(...pending);
        const batch = dedupeAttachPaths(paths, existing);
        const bounded=boundedPaths(batch.paths);
        batch.skipped+=batch.paths.length-bounded.length;
        batch.paths=bounded;
        opts={...opts,sourceBatch:[]};
        const images = new Set(batch.paths.filter(path=>isReadableImagePath(path)));
        if (images.size) {
            for (const path of images) pending.add(path);
            pendingImages.set(sessionId,pending);
        }
        if (el.input && rich && opts?.dropPoint) el.input.focus();
        const slots=reservePaths(batch.paths,opts?.dropPoint,opts?.pastedSlots);
        try {
            if (images.size) renderAttachments();
            return await processAttachmentBatch(batch,sessionId,opts,path=>{
                if (images.delete(path)) pending.delete(path);
                return slots.get(path);
            });
        } finally {
            for (const slot of slots.values()) rich?.settle(slot);
            for (const path of images) pending.delete(path);
            if (!pending.size && pendingImages.get(sessionId)===pending) pendingImages.delete(sessionId);
            if (images.size && sameComposerSession(sessionId)) renderAttachments();
        }
    }

    async function processAttachmentBatch(batch:ReturnType<typeof dedupeAttachPaths>,sessionId:string,opts:any,ready:(path:string)=>ComposerAtom|undefined) {
        const blocked = new Set(); // 'image' | 'video' | 'other'：已触上限，后续同类不再尝试
        let attached = 0;
        let skipped = batch.skipped;
        let reported=false;
        for (const path of batch.paths) {
            if (!sameComposerSession(sessionId)) break;
            const kind = isReadableVideoPath(path) ? 'video' : (isReadableImagePath(path) ? 'image' : 'other');
            if (blocked.has(kind)) {
                skipped++;
                continue;
            }
            try {
                const item = await attachmentFromPath(path, opts);
                if (!sameComposerSession(sessionId)) break;
                const slot=ready(path);
                if (!item || !addAttachment(slot?{...item,inlineSlot:slot}:item,{keepFocus:false})) {
                    if(!item) flash('未能读取附件：'+path.split(/[\\/]/).pop(),true);
                    reported=true;
                    if (kind === 'image') renderAttachments();
                    // 图片/视频的上限是「每条消息的张数/体积」，一旦触顶后续同类必然也失败，
                    // 记下来静默跳过；文本类是逐条判断（总量上限 / 重复），不封锁整类。
                    if (kind === 'image' || kind === 'video') blocked.add(kind);
                    skipped++;
                    continue;
                }
                attached++;
            } catch (e: any) {
                if (!sameComposerSession(sessionId)) break;
                skipped++;
                if (e?.sourceCheck && (kind === 'image' || kind === 'video')) blocked.add(kind);
                reported=true;
                flash(e && e.sourceCheck ? e.message : '附加失败：' + ((e && e.message) || e), true);
            }
        }
        const summary = attachSummary(attached, skipped);
        if (summary && !reported && sameComposerSession(sessionId)) {
            flash(batch.skipped && !attached?'文件已附加或正在处理，请勿重复添加':summary, !attached);
        }
        if (attached && sameComposerSession(sessionId)) {
            renderAttachments();
            el.input && el.input.focus();
        }
        return {attached, skipped};
    }

    // 弹文件对话框并返回构造好的附件数组，不改输入区状态——消息原地编辑区用它。
    // opts.currentImages：编辑区已有的图片（走同一份张数 / 体积预算）。
    async function pickAttachmentFiles(opts: any) {
        if (!pickFiles) {
            flash('当前版本不支持选择附加文件', true);
            return [];
        }
        let paths;
        try {
            paths = await pickFiles();
        } catch (e: any) {
            flash('选择文件失败：' + ((e && e.message) || e), true);
            return [];
        }
        const out: any[] = [];
        opts={...opts,sourceBatch:[]};
        for (const path of boundedPaths(paths || [])) {
            try {
                const item = await attachmentFromPath(path, opts);
                if (item) out.push(item);
            } catch (e: any) {
                flash(e && e.sourceCheck ? e.message : '附加失败：' + ((e && e.message) || e), true);
            }
        }
        return out;
    }

    async function showSkillPicker() {
        const sessionId = composerSessionId();
        let skills;
        try {
            skills = await listSkills(true);
        } catch (e: any) {
            showNote('读取技能失败：' + ((e && e.message) || e), true);
            return;
        }
        if (!sameComposerSession(sessionId)) return;
        if (!skills.length) {
            showNote('未找到技能。技能目录：工作区 .cadt/skills、.agents/skills，应用数据 ai-skills，用户 ~/.agents/skills，内置 builtin-skills。', true);
            return;
        }
        if (!showContextMenu) {
            return;
        }
        const rect = attachSkillEl ? attachSkillEl.getBoundingClientRect() : {right: 200, bottom: 200};
        showContextMenu(skills.map((skill) => ({
            label: skill.name + ' — ' + skill.description,
            action: () => {
                if (!sameComposerSession(sessionId)) return;
                addAttachment({kind: 'skill', label: skill.name, path: skill.path, content: skill.content});
            },
        })), rect.right + 4, rect.bottom + 4);
    }

    async function attachSkillByName(name: any) {
        const sessionId = composerSessionId();
        let skills;
        try {
            skills = await listSkills(true);
        } catch (e: any) {
            showNote('读取技能失败：' + ((e && e.message) || e), true);
            return;
        }
        const target = skills.find((skill) => skill.name.toLowerCase() === String(name || '').toLowerCase());
        if (!target) {
            showNote('未找到技能：' + name, true);
            return;
        }
        if (!sameComposerSession(sessionId)) return;
        addAttachment({kind: 'skill', label: target.name, path: target.path, content: target.content});
    }

    // 输入框随内容长高，上限 8 行：按当前字号行高与上下内边距动态算上限（字号可自定义），
    // 到顶后 textarea 内部滚动；与 CSS 的 max-height: calc(8 * 1.5em + 12px) 保持同一口径
    function resizeInput() {
        if (!el.input) return;
        el.input.style.height = 'auto';
        const cs = getComputedStyle(el.input);
        const line = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 13) * 1.5;
        const padding = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
        const max = Math.round(line * 8 + padding);
        // 主动换行立即分排。自动折行到第三行再分排，回到单行才收起，避免变宽后反复切换。
        const input = el.input;
        const value = composerControl(input).value;
        const rows = Math.round((input.scrollHeight - padding) / line);
        const multiline = value.includes('\n') || rows >= 3
            || (rows === 2 && input.classList?.contains('is-multiline'));
        input.classList?.toggle('is-multiline', !!value && multiline);
        el.input.style.height = Math.min(max, Math.max(44, el.input.scrollHeight)) + 'px';
        updateExpandButton(line);
        // 正文统一出口：打字 / 草稿回填 / 建议采纳都汇到这里，展开页对账也挂这一处
        if (notifyExpandPage) notifyExpandPage(composerSessionId());
    }

    // 展开编辑入口显隐：视觉行数超过 4 行才出现（长行折行也算行数，按 scrollHeight / 行高估）。
    // 浮窗没有内容区标签页，入口恒隐藏（与支线出口置 null 同口径）。
    function updateExpandButton(lineHeight: number) {
        const btn = (el as any).expandBtn as HTMLElement | null | undefined;
        if (!btn || !el.input) return;
        if (typeof window !== 'undefined' && (window as any).__aiFloatWindow) {
            btn.classList.add('hidden');
            return;
        }
        const text = String(composerControl(el.input).value || '');
        if (!text.trim()) {
            btn.classList.add('hidden');
            return;
        }
        const lines = Math.max(1, Math.round(el.input.scrollHeight / Math.max(1, lineHeight)));
        btn.classList.toggle('hidden', lines <= 4);
    }

    // 打开当前会话的展开编辑标签页（经宿主出口；浮窗/未注入时静默无操作）。
    function openExpandEditor() {
        const sessionId = composerSessionId();
        if (!sessionId || typeof openComposerExpandTab !== 'function') return;
        const session = currentSession();
        openComposerExpandTab({ sessionId, title: session && session.title ? String(session.title) : undefined });
    }

    // 提交防重入锁：一次轻按 Enter 可能派发两次 keydown（键盘重复 / 中文输入法确认候选词的双事件），而 submitText →
    // startSessionTurn 从入口忙检查到 attachStream 注册流之间有一串 await（whenIdle / 回合租约 / 上下文组装），窗口内流还没
    // 注册、这一轮的落盘也还没发生。不锁的话第二次会读到同样的文本再起一轮，两个 startSessionTurn 抢注册流
    // ——落败方在 ai-panel.js 的守卫处把占位 assistant 标成 stopped，用户看到「一次回车发出两条，前一条已停止生成」。
    // 锁必须覆盖异步提交全程，不能只挡同步重入。
    // （输入区正文与附件已在提交瞬间同步清空，锁挡的是「文本被重新填回来 / 输入法重复事件」这类第二次提交。）
    let submitInFlight = false;
    // 锁期间再次按发送，只能补发当时明确确认的那一稿，不能事后读取另一会话或后续输入。
    let submitQueued: {current:()=>boolean; event:{ctrlKey:boolean;metaKey:boolean;shiftKey:boolean}} | undefined;
    function draftGuard() {
        const session=composerSessionId(),input=composerControl(el.input!);
        const revision=input.revision,text=input.value,items=attachments.slice();
        return ()=>session===composerSessionId() && !rich?.composing && !input.readOnly &&
            revision===input.revision && input.value===text && items.length===attachments.length &&
            items.every((item,i)=>item===attachments[i]);
    }

    // ev：点击事件可带 Ctrl/Meta——生成中点发送按钮 = 排队，按住 Ctrl 点 = 插话（与 Ctrl+Enter 同路），
    // Ctrl+Shift 点 = 抢占（停掉当前轮，与 Ctrl+Shift+Enter 同路）。
    function submitFromComposer(ev?: any) {
        if (!el.input || rich?.composing || composerControl(el.input).readOnly || waitingForImages()) return;
        if(ctx.submitInstruction) return ctx.submitInstruction();
        if (submitInFlight) {
            if (String(composerControl(el.input).value || '').trim() || attachments.length) {
                submitQueued = {current:draftGuard(),event:{ctrlKey:!!ev?.ctrlKey,metaKey:!!ev?.metaKey,shiftKey:!!ev?.shiftKey}};
            }
            return;
        }
        const text = composerControl(el.input).value;
        const trimmed = text.trim();
        if (!trimmed && !attachments.length) return;
        const sessionId = composerSessionId();
        submitInFlight = true;
        // 排队 / 插话 / 抢占是同步完成的（enqueueComposerMessage 当场清输入区），锁立刻释放；
        // 直发路径返回 submitText 的 Promise，锁持有到起轮成功清空输入区才放行下一次提交。
        // try/finally 兜住同步抛错：否则一次异常会把锁永久卡在 true，输入区再也发不出消息。
        (async () => {
            try {
                if (composerCommandOf(trimmed)) {
                    if (await handleSlashText(trimmed)) return;
                    if (!sameComposerSession(sessionId) || composerControl(el.input).value !== text) return;
                }
                await sendComposerMessage(text, ev);
            } catch (e: any) {
                // 提交失败已由 submitText 内部 flash 提示；这里只需保证锁被释放
            } finally {
                submitInFlight = false;
                if (submitQueued) {
                    const queued = submitQueued;
                    submitQueued = undefined;
                    if (queued.current()) submitFromComposer(queued.event);
                }
            }
        })();
    }

    // 直发与排队统一出口。正文已完成命令判定，队列按 plain 消费，不再重复分派。
    async function sendComposerMessage(text: any, ev?: any) {
        if (!el.input) return false;
        const sessionId = composerSessionId();
        if (rich?.composing || composerControl(el.input).readOnly || waitingForImages()) return false;
        const current=draftGuard();
        // 发送开始时建议就该消失：空输入框上的预览不能跟着这条消息一起发出去。
        const reportSent = suggestion?.prepareSend?.(text);
        if (suggestion) suggestion.invalidate('send');
        // 超长兜底：正文超过单条消息上限（手打过长）时整段转附件，正文换成一句占位。
        // 放在排队分派之前，排队路径也不会带着超长正文入队。
        const absorbed = await absorbOverflowText(text,current);
        if (!sameComposerSession(sessionId)) return false;
        if (absorbed == null && (!current() || String(text || '').length>PASTE_INLINE_MAX_CHARS || waitingForImages())) return false;
        if (absorbed != null) {
            text = absorbed;
            composerControl(el.input).value = text;
            resizeInput();
            ctx.ui.updateSendState();
        }
        // 只有本会话在生成 / 压缩 / 正文重读时才并入排队；别的会话在跑不影响本会话直接发送。
        // **停止后暂停态不在这里短路**：暂停只表示「队列不自动冲刷」，不代表可以直接发——
        // 生成中直发必然被内核的忙闸拒掉（消息被顶回输入区 + 「该会话正忙」），而这条提示
        // 会让用户连排队 / 插话都做不到。暂停态由队列侧在用户主动提交时解除（= 明确继续）。
        const busySession = currentSession();
        if (isTurnBlocked(String((busySession || {}).id))) {
            const ctrl = !!(ev && (ev.ctrlKey || ev.metaKey));
            if (ctrl && ev.shiftKey) {
                preemptComposerMessage({plain: true, text});
            } else if (ctrl) {
                interjectComposerMessage({plain: true, text});
            } else {
                enqueueComposerMessage({plain: true, text});
            }
            return true;
        }
        // 返回 Promise：submitFromComposer 的防重入锁要等这次异步提交落定（起轮并清空输入区）
        // 才放行下一次提交，否则同一次 Enter 的双事件仍能在 await 窗口里各起一轮。
        // composerSubmit：这是输入区提交，submitText 会在发起起轮**之前**同步清空正文与附件
        // （Enter 即消失），起轮失败再按快照回填。其他来源（计划卡 / 编辑重发 / 排队冲刷）不传。
        const sent = await submitText(text, null, {composerSubmit: true,...messageLayout()});
        // 直发成功起轮 = 用户已用新输入接管会话，解除停止后暂停态（否则该会话排队消息
        // 会一直停着，等不到自动冲刷）。
        if (sent) reportSent?.();
        if (sent) clearPause(String((busySession || {}).id));
        return sent;
    }

    // —— 历史输入召回（ai-composer-history.ts 状态机；只填文本到输入框，不删会话消息）——
    const historyNav = createComposerHistoryNavigator();

    function applyHistoryText(text: string) {
        if (!el.input) return;
        // 先把文字写进输入框，再通知预测覆盖层重画：sync() 的显示判定读的是输入框当前值。
        // 顺序反了（2026-12-25 实测）：↑ 召回后输入框已有字，覆盖层仍判定为空而压在文字上；
        // ↓ 翻回空草稿时判定有字而藏起来，之后没有新事件把它叫回来——表现为「切一下建议就没了」。
        composerControl(el.input).value = text;
        if (suggestion) suggestion.invalidate('history');
        const end = text.length;
        if (typeof composerControl(el.input).setSelectionRange === 'function') composerControl(el.input).setSelectionRange(end, end);
        resizeInput();
        ctx.ui.updateSendState();
        ctx.ui.updateContextCount();
        ctx.ui.updateSlash();
        el.input.focus();
    }

    // composer 局部键位（不经过全局 keymap，固定裸 ↑↓ 只在输入框聚焦时生效）。
    // 不与唤出的弹层抢 ↑↓ 的判定顺序（命中即停，未命中绝不 preventDefault，保留原生光标移动）：
    // 组字态（handleComposerKey 入口已挡）→ defaultPrevented → slash 补全 →
    // ui.hasBlockingOverlay 探针报告的其他打开弹层（注入方排除查找条 bar）→ 固定 ↑↓ →
    // 「输入框为空或浏览中」门槛（非空输入保留原生光标移动）。
    function handleComposerHistoryKey(e: any): boolean {
        if (!e || settings.aiComposerHistory === false || e.defaultPrevented) return false;
        if (slashState.open || (typeof ctx.ui.hasBlockingOverlay === 'function' && ctx.ui.hasBlockingOverlay())) return false;
        const combo = comboFromEvent(e);
        if (!combo) return false;
        const direction = matchComposerHistoryCombo(combo, DEFAULT_HISTORY_PREV_KEY, DEFAULT_HISTORY_NEXT_KEY);
        if (!direction) return false;
        const currentText = String((el.input && composerControl(el.input).value) || '');
        const text = direction === 'prev'
            ? historyNav.prev(currentSession(), currentText, false)
            : historyNav.next(currentText);
        if (text === null) return false;
        e.preventDefault();
        e.stopPropagation();
        applyHistoryText(text);
        return true;
    }

    function adoptSuggestion() {
        if (!el.input || !suggestion || rich?.composing || slashState.open || slashState.filePending || attachments.length || rich?.pending) return false;
        const input=composerControl(el.input);
        if (input.disabled || input.readOnly || String(input.value || '').trim()) return false;
        const text=suggestion.adopt();
        if (!text) return false;
        input.value=text;
        input.setSelectionRange(text.length,text.length);
        resizeInput();
        ctx.ui.updateSendState();
        ctx.ui.updateContextCount();
        ctx.ui.updateSlash();
        el.input.focus();
        return true;
    }

    function handleComposerKey(e: any) {
        // 双击 Esc 判定：每个 keydown 都喂给状态机（中间按任意键 / 输入法组字清零配对），
        // 真正触发在 keyup 结算（handleComposerKeyUp）。放在 isComposing 早退之前，
        // 让组字中的按键也能重置配对。
        escDoubleTap.onKeyDown(e);
        if (e.isComposing || e.keyCode === 229) return;
        if (rich?.composing) return;
        if (e.key === 'Escape' && slashState.filePending) {
            e.preventDefault();
            hideSlash();
            return;
        }
        if (slashState.open) {
            const selected = slashState.items[slashState.index];
            const insertable = !!selected?.type && selected.type !== 'command';
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const delta = e.key === 'ArrowDown' ? 1 : -1;
                // 走 slashMod.moveSlashSelection：只换高亮 + 滚动跟随，不重建列表。
                // 重建（ctx.ui.updateSlash → renderSlash）会把 scrollTop 归零，选中项跑出可视区。
                if (typeof moveSlashSelection === 'function' && moveSlashSelection(delta)) return;
                slashState.index = delta > 0
                    ? Math.min(slashState.items.length - 1, slashState.index + 1)
                    : Math.max(0, slashState.index - 1);
                ctx.ui.updateSlash();
                return;
            }
            if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
                e.preventDefault();
                const command = selected;
                if (insertable) {
                    if (!e.repeat) runSlashCommand(command);
                    return;
                }
                if (command && el.input) {
                    composerControl(el.input).value = command.name;
                    el.input.dispatchEvent(new Event('input', {bubbles:true}));
                    const end = composerControl(el.input).value.length;
                    composerControl(el.input).setSelectionRange(end, end);
                }
                return;
            }
            if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey &&
                (slashState.navigated || insertable)) {
                e.preventDefault();
                if (!e.repeat) runSlashCommand(slashState.items[slashState.index]);
                return;
            }
            if (e.key === 'Escape') {
                e.preventDefault();
                hideSlash();
                return;
            }
        }
        if (e.key === 'Escape' && !e.defaultPrevented && !e.repeat && !e.ctrlKey && !e.metaKey &&
            !e.altKey && !e.shiftKey && suggestion?.dismiss?.()) {
            escDoubleTap.reset();
            e.preventDefault();
            e.stopPropagation();
            return;
        }
        // 预测下一句：无修饰 Tab 采纳。只在输入框为空、无附件、且协调器终检通过时拦截；
        // 采纳失败（已失效 / 过期 / 会话被切走）不 preventDefault，保留正常 Tab 焦点导航。
        if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && adoptSuggestion()) {
            e.preventDefault();
            return;
        }
        // Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z 走 textarea 自己的撤销栈（原生行为，不 preventDefault）。
        // 只挡冒泡：main.js 的全局快捷键会把这三个键抢去做编辑器 undo/redo。
        if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key &&
            (e.key.toLowerCase() === 'z' || e.key.toLowerCase() === 'y')) {
            e.stopPropagation();
            return;
        }
        if (handleComposerHistoryKey(e)) return;
        if (e.key !== 'Enter') return;
        // 按住 Enter 产生的键盘重复（repeat）不是新的发送意图：只认第一次按下。
        // 输入法确认候选词的双事件里也可能夹一个 repeat，一并在这里挡掉。
        if (e.repeat) return;
        const ctrlEnter = settings.aiSendKey === 'ctrl-enter';
        const shouldSend = ctrlEnter ? (e.ctrlKey || e.metaKey) : (!e.shiftKey && !e.altKey);
        if(ctx.submitInstruction){
            if(shouldSend){e.preventDefault();submitFromComposer(e);}
            return;
        }
        if (/^\/side(?:\s|$)/.test(String((el.input && composerControl(el.input).value) || '').trim())) {
            if (shouldSend) { e.preventDefault(); submitFromComposer(); }
            return;
        }
        if (shouldSend && isBridgeSendCommand((el.input && composerControl(el.input).value) || '')) {
            e.preventDefault();
            submitFromComposer();
            return;
        }
        // 生成中三手势（方案 §4.1）：Enter 排队 / Ctrl+Enter 插话（不打断）/
        // Ctrl+Shift+Enter 抢占（停掉重来）；Shift+Enter 与 Alt+Enter 保持换行（现状）。
        // 停止后暂停态**不再**绕过三手势：暂停只关队列的自动冲刷，生成中直发必被内核拒绝。
        const busySession = currentSession();
        if (isTurnBlocked(String((busySession || {}).id))) {
            if (e.altKey) return;
            const ctrl = e.ctrlKey || e.metaKey;
            if (!ctrl && e.shiftKey) return;   // Shift+Enter 换行
            e.preventDefault();
            if (waitingForImages()) return;
            if (composerCommandOf(composerControl(el.input).value)) return submitFromComposer(e);
            if (ctrl && e.shiftKey) {
                preemptComposerMessage();
            } else if (ctrl) {
                interjectComposerMessage();
            } else {
                enqueueComposerMessage();
            }
            return;
        }
        if (!shouldSend) return;
        e.preventDefault();
        submitFromComposer();
    }

    // 双击 Esc 的第二次「抬起」在此结算（keydown 只登记，keyup 才触发——保证两次都是
    // 完整轻按、且中间没有被别的按键打断，防线同 core/shift-double-tap.js）。触发即停当前
    // 会话：与停止按钮同一条路径（byUser=true），会话闲时是安全的 no-op（压缩中则取消一次性压缩）。
    function handleComposerKeyUp(e: any) {
        if (!escDoubleTap.onKeyUp(e)) return;
        stopGeneration(undefined, true);
    }

    function currentQueueItems() {
        const session = currentSession();
        return session ? queue.itemsForSession(session.id) : [];
    }

    function messageLayout() {
        return el.input?composerMessageLayout(composerControl(el.input).value,attachments,rich?.sessionSpans()):{};
    }
    function captureComposerMessage() {
        if (!el.input || rich?.composing || composerControl(el.input).readOnly || waitingForImages()) return null;
        if (suggestion) suggestion.invalidate('capture');
        const {text,attachments:items} = trimComposerPayload(String(composerControl(el.input).value || ''),attachments);
        if (!text && !items.length) return null;
        const session = currentSession();
        if (!session) return null;
        // id / ts / delivery 由队列模型生成（跨端合并按字符串 id 去重）
        const payload = {
            sessionId: session.id,
            text,
            attachments: items,...messageLayout(),
        };
        composerControl(el.input).value = '';
        resizeInput();
        attachments = [];
        renderAttachments();
        hideSlash();
        ctx.ui.updateSendState();
        // 输入内容已被排队/插话/抢占消费：会话草稿同步作废，防止切换会话时复活出已排队的文本
        if (dropComposerDraft) dropComposerDraft(session.id);
        return payload;
    }

    function editQueuedMessage(item: any) {
        if (!item || !el.input || rich?.composing || composerControl(el.input).readOnly || waitingForImages()) return;
        if (suggestion) suggestion.invalidate('edit-queued');
        const index = queue.indexOfItem(item);
        if (index < 0) return;
        const session = currentSession();
        if (!session) return;
        const {text:draftText,attachments:draftAttachments} = trimComposerPayload(String(composerControl(el.input).value || ''),attachments);
        let queuedDraft = false;
        if (draftText || draftAttachments.length) {
            queue.enqueue({
                sessionId: session.id,
                text: draftText,
                attachments: draftAttachments,...messageLayout(),
            });
            composerControl(el.input).value = '';
            attachments = [];
            renderAttachments();
            // 原输入内容已挪进队列：作废草稿，防止切回会话时复活出已排队的文本
            if (dropComposerDraft) dropComposerDraft(session.id);
            queuedDraft = true;
        }
        queue.removeItem(item);
        attachments = (item.attachments || []).map((att: any) => ({...att}));
        if(rich && Array.isArray(item.composerLayout?.slots)) rich.reset(item.text || '',composerEntitySpans(item.text || '',item.composerLayout));
        else composerControl(el.input).value = item.text || '';
        renderAttachments();
        resizeInput();
        ctx.ui.updateSendState();
        ctx.ui.renderMessageQueue();
        el.input.focus();
        flash(queuedDraft ? '已取回待编辑消息；输入区原有内容已放回排队' : '已取回待编辑消息');
    }
    // ---------- 输入框右键编辑菜单（撤销/重做/剪切/复制/粘贴/全选；方案 M2 搬入） ----------
    // editableHasSelection / execEditable 泛化到 shell/edit-menu.js（全局兜底共用同一份）。

    // dataUrlToFile 抽到 core/image-clipboard.js（快捷便签面板共用同一份）。

    // 右键菜单的「粘贴」拿不到 paste 事件（菜单点击不会触发剪贴板事件），
    // 图片只能请后端回读系统剪贴板，再走和 Ctrl+V 一样的附件流程。
    async function pasteImageFromClipboard() {
        const sessionId = composerSessionId();
        if (!backend.GetClipboardImage) return false;
        let dataUrl = '';
        try {
            dataUrl = String((await backend.GetClipboardImage()) || '');
        } catch (e: any) {
            return false;
        }
        if (!dataUrl) return false;
        const file = dataUrlToFile(dataUrl, '粘贴的图片.png');
        if (!file) return false;
        try {
            const prepared = await prepareImageAttachment(file);
            prepared.kind = 'image';
            prepared.label = prepared.name;
            return sameComposerSession(sessionId) && addAttachment(prepared);
        } catch (err: any) {
            flash('图片处理失败：' + ((err && err.message) || err), true);
            return false;
        }
    }

    async function pasteIntoEditable(target: any, isCurrent?: () => boolean) {
        const sessionId = composerSessionId();
        let text = '';
        try {
            if (backend.GetClipboardText) text = String((await backend.GetClipboardText()) || '');
        } catch (e: any) {}
        if (!text && navigator.clipboard && navigator.clipboard.readText) {
            try {
                text = await navigator.clipboard.readText();
            } catch (e: any) {}
        }
        if (!sameComposerSession(sessionId) || (isCurrent && !isCurrent())) return;
        if (!text) {
            if (ctx.textOnly || target !== el.input) return;
            // 剪贴板里是文件（资源管理器复制 / 剪切）→ 先按路径附加，与 Ctrl+V 同一条链路。
            // 只对输入区 textarea 生效：面板里其它输入框（搜索 / 过滤）不该长出附件。
            // 复制「图片文件」时 GetClipboardImage 读不到东西（剪贴板里只有 CF_HDROP，没有位图），
            // 这正是右键「粘贴」对图片文件毫无反应的原因。
            if (target === el.input && await attachClipboardFiles()) return;
            // 剪贴板里没有文字也没有文件：按图片内容粘贴（Ctrl+V 走 paste 事件，菜单粘贴只能这样回读）。
            await pasteImageFromClipboard();
            return;
        }
        target.focus();
        const pending = !ctx.textOnly && (target === el.input || isCurrent) ? routePastedText(text, target, isCurrent) : null;
        if (pending) {
            await pending;
            return;
        }
        const port = composerControl(target);
        if (port.pastePlain) return port.pastePlain(text);
        // execCommand('insertText') 会进 undo 栈（菜单粘贴也能 Ctrl+Z 撤销）；不可用时回退 setRangeText
        let ok = false;
        try {
            ok = document.execCommand('insertText', false, text);
        } catch (e: any) {}
        if (!ok) {
            if (typeof target.selectionStart === 'number') {
                target.setRangeText(text, target.selectionStart, target.selectionEnd, 'end');
            } else {
                target.value += text;
            }
            target.dispatchEvent(new Event('input', {bubbles: true}));
        }
    }

    function showAIEditMenu(event: any, target: any, isCurrent?: () => boolean) {
        // 菜单结构在 shell/edit-menu.js（全局兜底共用）；粘贴走 composer 专属流程
        //（无文字时按图片粘贴进附件），覆盖共享版默认粘贴。
        const port=composerControl(target);
        const session=composerSessionId(),rev=port.revision,point=port.selectionEnd;
        const images=target===el.input || isCurrent ? uniqueComposerImages(attachments,false) : [];
        openEditMenu((items,x,y,options)=>{
            const submenu=images.map((item,i)=>({label:`图 ${i+1} · ${item.name || item.label || '图片'}`,icon:'image',action:()=>{
                if(!sameComposerSession(session) || (isCurrent && !isCurrent()) || rev!==port.revision ||
                    !attachments.includes(item) || port.readOnly || port.disabled) return;
                target.focus();
                if(rich) rich.referenceImage(item,i+1,{anchor:point,focus:point});
                else {
                    port.setRangeText(`图 ${i+1}`,point,point,'end');
                    target.dispatchEvent(new Event('input',{bubbles:true}));
                }
            }}));
            showContextMenu(submenu.length?[...items,{sep:true},{label:'引用已附图片',icon:'image',submenu}]:items,x,y,options);
        }, event, target, {paste: () => pasteIntoEditable(target, isCurrent)});
    }

    return {
        renderAttachments,openEntity,entityActions,navigate,
        addAttachment,
        prepareImageAttachment,
        prepareVideoAttachment,
        attachPath,
        attachImagePath,
        attachImageDataUrl,
        attachElement,
        attachVideoPath,
        attachSelection,
        referencePath,
        referenceSelection,
        addMessageQuote,
        attachFilesDialog,
        attachPaths,
        showSkillPicker,
        attachSkillByName,
        resizeInput,
        submitFromComposer,
        sendComposerMessage,
        adoptSuggestion,
        reviewSuggestion: (anchor:HTMLElement) => showPredictionMenu(anchor,suggestion?.review?.(),flash),
        handleComposerKey,
        handleComposerKeyUp,
        resetHistoryNavigation: () => historyNav.reset(),
        currentQueueItems,
        captureComposerMessage,
        editQueuedMessage,
        handleInputPaste,
        routePastedText,
        attachmentsFromDataTransfer,
        attachmentItemsFromClipboard,
        attachCurrentFile,
        pickAttachmentFiles,
        showAIEditMenu,
        openExpandEditor,
        removeAttachmentById,
        renderAttachmentsInto: (container: HTMLElement, handlers: {
            onRemove: (item: unknown) => void;
            onImageClick: (item: unknown) => void;
            onQuoteClick: (item: unknown) => void;
            onFileClick: (item: unknown) => void;
        }) => {
            renderAttachmentChips(container, tray(), {...handlers,allItems:attachments});
        },
        rich,applyDisplay,messageLayout,
        getAttachments: () => attachments,
        setAttachments: (value: any) => {
            attachments = value;
            // 先赋值再通知：同步判定读的是 attachments 本身，反序会让它看到旧数组。
            if (suggestion) suggestion.invalidate('set-attachments');
        },
    };
}
