// ai-composer.js：AI 面板输入区与附件域（附件条 / 图片准备 / 引用与技能附加 / 输入框交互 / 排队草稿捕获）。
// 从 ai-panel.js 拆出（docs/unfinished-plans/structure-cleanup.md 阶段 3），函数体逐字搬移。
// attachments 为本域私有 let（经 getAttachments/setAttachments 供面板与消息队列访问）；
// 排队 item 的 id 由队列模型生成（ai-message-queue.js）；attachSeq 留在面板（executeTool /clear 会重置），
// 经 nextAttachSeq() 取号。
import {aiTextOf, aiImageSrc, AI_IMAGE_MAX_BASE64, AI_IMAGE_MAX_INPUT_BYTES,
    AI_VIDEO_LIMIT, AI_VIDEO_MAX_INPUT_BYTES, AI_VIDEO_MAX_BASE64, AI_VIDEO_MIMES, aiVideoFromSrc, bufferToBase64, isReadableVideoPath} from '../core/ai-constants.js';
import {prepareImagePayload, isReadableImagePath} from '../tools/ai-image-encode.js';
import {attachmentPathHint} from '../tools/ai-file-tools.js';
import {checkRequestBudget, checkSourceBatch, DEFAULT_IMAGE_LIMITS} from '../tools/ai-image-policy.js';
import {AI_QUOTE_KIND, quoteChipLabel, quoteCardExcerpt, quoteFullDoc} from './ai-quote.js';
import {dedupeAttachPaths, attachSummary} from './ai-attach-batch.js';
import {normalizePasteMode, makePasteMarker, makePasteEntry, scanPasteMarkers,
    markerAtCursor, buildPasteMirrorHtml, expandPasteMarkers, pasteSummary, formatPasteTime,
    decidePasteAction, pasteFileAttachmentText, pasteOverflowPlaceholder, countPasteLines,
    PASTE_ATTACH_MAX_CHARS, PASTE_INLINE_MAX_CHARS} from './ai-paste.js';
import {iconSvg} from '../../core/icons.js';
import {dataUrlToFile} from '../../core/image-clipboard.js';
import {createShiftDoubleTap} from '../../core/shift-double-tap.js';
import {openEditMenu} from '../../shell/edit-menu.js';
import {createSessionBusyProbe} from '../session/ai-session-scope.js';

function attachmentChipPrefix(item) {
    if (item.kind === 'skill') return '技能 · ';
    if (item.kind === 'selection') return '选中 · ';
    if (item.kind === 'selection_reference') return '引用选区 · ';
    if (item.kind === 'reference') return '引用 · ';
    if (item.kind === 'video') return '视频 · ';
    return '文件 · ';
}

// 附件 chip 渲染的唯一实现：输入区附件条与消息原地编辑区共用，避免两套视觉漂移。
// handlers：onRemove(item) 传了才给 × 按钮（历史附件只读时只画 chip）；onImageClick(item) 传了才可点开大图；
// onQuoteClick(item) 传了才让引用卡片可点开全文（未传时只展示摘要，不绑定点击）；
// onFileClick(item) 传了才让文件 chip 可点开只读预览（粘贴文本附件 / 落盘文本附件）。
export function renderAttachmentChips(container, items, handlers) {
    if (!container) return;
    const opts = handlers || {};
    const list = Array.isArray(items) ? items : [];
    container.innerHTML = '';
    container.classList.toggle('hidden', !list.length);
    for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const chip = document.createElement('span');
        if (item.kind === 'image') {
            chip.className = 'ai-chip ai-chip-image';
            const img = document.createElement('img');
            img.className = 'ai-chip-img';
            img.src = aiImageSrc(item);
            img.alt = item.name || item.label || '图片';
            img.draggable = false;
            if (opts.onImageClick) img.addEventListener('click', () => opts.onImageClick(item));
            chip.appendChild(img);
        } else if (item.kind === AI_QUOTE_KIND) {
            // 对话引用做成卡片：来源标签弱化在上，正文摘要独立成行；点击摘要开全文。
            chip.className = 'ai-chip ai-chip-quote';
            const top = document.createElement('span');
            top.className = 'ai-chip-quote-top';
            const icon = document.createElement('span');
            icon.className = 'ai-chip-quote-icon';
            icon.innerHTML = iconSvg('quote', 12);
            const label = document.createElement('span');
            label.className = 'ai-chip-quote-label';
            label.textContent = quoteChipLabel(item);
            top.append(icon, label);
            if (opts.onRemove) {
                const remove = document.createElement('button');
                remove.type = 'button';
                remove.className = 'ai-chip-remove';
                remove.textContent = '×';
                remove.addEventListener('click', (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    opts.onRemove(item);
                });
                top.appendChild(remove);
            }
            chip.appendChild(top);
            const excerpt = document.createElement('span');
            excerpt.className = 'ai-chip-quote-excerpt';
            excerpt.textContent = quoteCardExcerpt(item.content, 48);
            excerpt.dataset.tip = aiTextOf(item.content);
            if (opts.onQuoteClick) {
                excerpt.classList.add('clickable');
                excerpt.addEventListener('click', (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    opts.onQuoteClick(item);
                });
            }
            chip.appendChild(excerpt);
            container.appendChild(chip);
            continue;
        } else {
            chip.className = 'ai-chip';
            const label = document.createElement('span');
            label.className = 'ai-chip-label';
            label.textContent = attachmentChipPrefix(item) + (item.label || '');
            chip.appendChild(label);
            if (opts.onFileClick) {
                // 只让「文本类」附件可点开预览；skill / selection / reference 的 content 是
                // 发给模型的说明片段，不是完整文件，点开会造成误解。
                const previewable = item.kind === 'file' || (item.previewKind === 'text' && item.content);
                if (previewable) {
                    label.classList.add('clickable');
                    label.addEventListener('click', (event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        opts.onFileClick(item);
                    });
                }
            }
        }
        if (opts.onRemove) {
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'ai-chip-remove';
            remove.textContent = '×';
            remove.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                opts.onRemove(item);
            });
            chip.appendChild(remove);
        }
        container.appendChild(chip);
    }
}

export function createAIComposer(ctx) {
    const el = ctx.el;
    const backend = ctx.backend || {};
    const compactOf = ctx.compactOf;
    // 会话「忙」判定：与面板同一套构件（ai-session-scope.js）。composer 只服务当前查看会话，
    // 所以流镜像 syncStreamView() 就是「当前会话的流」——按传入 id 比对，避免误判别的会话。
    const isSessionBusy = createSessionBusyProbe({
        streamOf: (id) => {
            const live = syncStreamView();
            return live && live.sessionId === id ? live : null;
        },
        compactOf,
    });
    const currentSession = ctx.currentSession;
    const flash = ctx.flash;
    const getSelection = ctx.getSelection;
    const getWorkspaceContext = ctx.getWorkspaceContext;
    const listSkills = ctx.listSkills;
    const pickFiles = ctx.pickFiles;
    const readTextFile = ctx.readTextFile;
    const settings = ctx.settings;
    // 工作区根：超长粘贴落盘时用（未注入时落盘路径不可用，退化为截断附件）。
    const getScopeRoot = typeof ctx.getScopeRoot === 'function' ? ctx.getScopeRoot : () => '';
    // 附件只读预览：面板注入，输入区 chip 与已发送卡片共用同一实现（ai-panel.js 的 openAttachmentDoc）。
    const openAttachmentDoc = typeof ctx.openAttachmentDoc === 'function' ? ctx.openAttachmentDoc : null;
    const showContextMenu = ctx.showContextMenu;
    const showImagePreview = ctx.showImagePreview;
    const showNote = ctx.showNote;
    const syncStreamView = ctx.syncStreamView;
    const updateContextCount = ctx.updateContextCount;
    const updateSendState = ctx.updateSendState;
    const updateSlash = ctx.updateSlash;
    const hideSlash = ctx.hideSlash;
    const moveSlashSelection = ctx.moveSlashSelection;
    const runSlashCommand = ctx.runSlashCommand;
    const handleSlashText = ctx.handleSlashText;
    const enqueueComposerMessage = ctx.enqueueComposerMessage;
    const interjectComposerMessage = ctx.interjectComposerMessage;
    const preemptComposerMessage = ctx.preemptComposerMessage;
    const renderMessageQueue = ctx.renderMessageQueue;
    const entryOf = ctx.entryOf;
    const sessionImageBytes = ctx.sessionImageBytes;
    const readVideoFile = ctx.readVideoFile;
    // 图片三层限制：经 ctx 取当前投影（未注入时回落内置快照，dev mock 也能跑）。
    const imageLimits = typeof ctx.imageLimits === 'function' ? ctx.imageLimits : () => DEFAULT_IMAGE_LIMITS;
    // 排队消息的读写经队列模块 API（所有权在 ai-message-queue.js，阶段 A 迁移）
    const queue = ctx.queue;
    const slashState = ctx.slashState;
    const submitText = ctx.submitText;
    const nextAttachSeq = ctx.nextAttachSeq;
    // 引用卡片点击开全文：复用主窗的只读虚拟文档标签（未注入时卡片只展示摘要、不可点）。
    const openVirtualDoc = ctx.openVirtualDoc;
    // 长文本粘贴胶囊点击：由面板注入，打开可编辑虚拟标签页并回写 pasteStore（未注入时胶囊不可点）。
    const openPasteDoc = ctx.openPasteDoc;
    // 双击 Esc 停止生成：判定与全局搜索「双击 Shift」同一状态机（core/shift-double-tap.js，
    // key 换成 Escape）。监听在输入框上（面板侧挂 keydown/keyup）——只有 composer 聚焦时才接收事件。
    const stopGeneration = ctx.stopGeneration;
    // 排队/插话/抢占消费输入内容后作废会话草稿（草稿槽在 ai-panel.js）：不drop的话，切走再
    // 切回会从草稿复活出已排队的文本（2026-11-22 排队消息回流输入框实测）。未注入时跳过。
    const dropComposerDraft = typeof ctx.dropComposerDraft === 'function' ? ctx.dropComposerDraft : null;
    const escDoubleTap = createShiftDoubleTap({key: 'Escape'});

    // —— 随域迁入的输入区状态（原 ai-panel.js 闭包级）——
    let attachments = [];
    // 长文本粘贴胶囊：正文里只放标记文本 ⟦贴N⟧，全文存这里（含用户在虚拟标签页里编辑后的版本）。
    // 与群聊 @ 胶囊同构：文本是唯一真源、镜像层画彩色胶囊；发送时标记原位展开成全文。
    const pasteStore = new Map();
    let pasteSeq = 0;

    function composerSessionId() {
        const session = typeof currentSession === 'function' ? currentSession() : null;
        return session && session.id ? String(session.id) : '';
    }

    function sameComposerSession(sessionId) {
        return !sessionId || composerSessionId() === sessionId;
    }

    // 当前粘贴模式（每次读，设置改了下次粘贴即生效）。未注入 settings 时走默认 collapse。
    function pasteMode() {
        return normalizePasteMode(settings && settings.aiLongPaste);
    }

    // 镜像层 DOM：textarea 文字正常可见（不透明），镜像层只在胶囊位置画不透明底盖住原生文字。
    // 惰性创建，挂在 textarea 的父节点上（父节点需 position:relative，由 CSS 保证）。
    let pasteMirror = null;
    function ensurePasteMirror() {
        if (pasteMirror || !el.input || !el.input.parentNode) return pasteMirror;
        const parent = el.input.parentNode;
        if (getComputedStyle(parent).position === 'static') parent.style.position = 'relative';
        pasteMirror = document.createElement('div');
        pasteMirror.className = 'ai-paste-mirror';
        pasteMirror.setAttribute('aria-hidden', 'true');
        parent.insertBefore(pasteMirror, el.input);
        return pasteMirror;
    }

    // 同步镜像层字体度量 + 重绘胶囊 + 滚动对齐（参考 ai-group-view.js 的 syncMirrorStyles/renderMirror）。
    function refreshPasteMirror() {
        if (!el.input) return;
        const mirror = ensurePasteMirror();
        if (!mirror) return;
        const value = String(el.input.value || '');
        // 没有胶囊时直接隐藏镜像层，省一次重绘。
        if (!scanPasteMarkers(value).some((r) => pasteStore.has(r.id))) {
            mirror.innerHTML = '';
            mirror.style.display = 'none';
            return;
        }
        mirror.style.display = '';
        const cs = getComputedStyle(el.input);
        const box = (prop, extra) => (parseFloat(cs[prop]) || 0) + (extra || 0);
        mirror.style.fontFamily = cs.fontFamily;
        mirror.style.fontSize = cs.fontSize;
        mirror.style.fontWeight = cs.fontWeight;
        mirror.style.fontStyle = cs.fontStyle;
        mirror.style.lineHeight = cs.lineHeight;
        mirror.style.letterSpacing = cs.letterSpacing;
        mirror.style.whiteSpace = 'pre-wrap';
        mirror.style.overflowWrap = 'anywhere';
        mirror.style.wordBreak = cs.wordBreak === 'normal' ? 'normal' : cs.wordBreak;
        mirror.style.padding = [
            box('paddingTop', box('borderTopWidth')),
            box('paddingRight', box('borderRightWidth')),
            box('paddingBottom', box('borderBottomWidth')),
            box('paddingLeft', box('borderLeftWidth')),
        ].map((n) => n + 'px').join(' ');
        mirror.innerHTML = buildPasteMirrorHtml(value, pasteStore);
        mirror.scrollTop = el.input.scrollTop;
        mirror.scrollLeft = el.input.scrollLeft;
    }

    // ---------- 超长粘贴：转附件（超过正文上限 / 超过附件单件上限） ----------

    // 落盘目录（工作区内，随 .cadt 临时目录整体回收）。
    const PASTE_TMP_REL = '.cadt/tmp/paste';
    let pasteFileSeq = 0;

    // 工作区根 + 相对路径拼接（Windows 根用 \ 时沿用，mock:// 前缀保持 /）。
    function scopePath(root, rel) {
        const base = String(root || '').replace(/[\\/]+$/, '');
        if (!base) return '';
        const sep = base.includes('\\') && !base.startsWith('mock://') ? '\\' : '/';
        const tail = String(rel || '').replace(/^[\\/]+/, '').split('/').join(sep);
        return base + sep + tail;
    }

    // 把超长文本写成工作区临时文件，返回路径（无工作区或写盘失败返回空串）。
    // 落盘走原子写：这是 .cadt/tmp 下的应用内务文件，不留半截（进程被杀时正常写会留下
    // 截断的 paste-N.txt，附件路径指向残缺内容比写失败更难发现）。旧宿主没有该绑定则回落 SaveFile。
    async function writePasteTempFile(text) {
        const root = aiTextOf(getScopeRoot());
        const atomic = typeof backend.SaveFileAtomic === 'function';
        if (!root || !backend.AIEnsureDir || (!atomic && typeof backend.SaveFile !== 'function')) return '';
        const now = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        const stamp = '' + now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '-' +
            pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
        const dir = scopePath(root, PASTE_TMP_REL);
        const path = scopePath(dir, 'paste-' + stamp + '-' + (++pasteFileSeq) + '.txt');
        try {
            await backend.AIEnsureDir(dir);
            // 绑定必须带 backend 前缀调用：mock / 服务化绑定是对象方法（SaveFileAtomic 内部转调 this.SaveFile）
            if (atomic) await backend.SaveFileAtomic(path, text, 'lf', false, 'utf-8');
            else await backend.SaveFile(path, text, 'lf', false, 'utf-8');
            return path;
        } catch (e) {
            // 落盘失败不致命：调用方退化为截断附件（内容仍能发出去，只是会明说截断）
            return '';
        }
    }

    // 超长文本转附件：≤ 单件上限走 content（随消息走），超过则落盘 + 路径引用。
    async function attachPastedText(text, opts) {
        const sessionId = composerSessionId();
        const value = String(text == null ? '' : text);
        if (!value) return false;
        const label = (opts && opts.label) || '粘贴文本.txt';
        if (value.length <= PASTE_ATTACH_MAX_CHARS) {
            return sameComposerSession(sessionId) && addAttachment({
                kind: 'file', label, content: value, source: 'paste', previewKind: 'text',
            });
        }
        const path = await writePasteTempFile(value);
        if (!sameComposerSession(sessionId)) return false;
        if (path) {
            const name = path.split(/[\\/]/).pop() || label;
            return addAttachment({
                kind: 'file',
                label: name,
                path,
                content: pasteFileAttachmentText(path, value.length, countPasteLines(value)),
                source: 'paste',
                previewKind: 'text',
                // 真实正文在 path 指向的文件里，content 只是给模型的说明文本；
                // openAttachmentDoc 见 source='paste' 且有 path 时按 path 读全文。
            });
        }
        // 没有工作区 / 写盘失败：只能截断（addAttachment 内部按 64KB 截），但要明说，不静默丢。
        const ok = addAttachment({kind: 'file', label, content: value, source: 'paste', previewKind: 'text'});
        if (ok) flash('粘贴内容过长，已截断到 64KB 附加（未找到可落盘的工作区）', true);
        return ok;
    }

    // 发送前兜底：展开胶囊后正文仍超过单条消息上限（多段长文本叠加 / 手打过长），
    // 整段转附件并把正文换成一句占位——比内核直接「消息过长」拒发更能保住内容。
    // 返回替换后的正文；无需处理时返回 null（调用方零成本）。
    async function absorbOverflowText(rawText) {
        const expanded = expandPasteMarkers(rawText, pasteStore);
        if (expanded.text.length <= PASTE_INLINE_MAX_CHARS) return null;
        const ok = await attachPastedText(expanded.text, {label: '长文本.txt'});
        if (!ok) return null;
        for (const id of expanded.usedIds) pasteStore.delete(id);
        return pasteOverflowPlaceholder(expanded.text.length);
    }

    // 在光标处插入一个胶囊标记（保留光标前后文 → 位置语义），触发 input 让面板重算状态。
    function insertPasteMarker(text) {
        if (!el.input) return false;
        const id = ++pasteSeq;
        const entry = makePasteEntry(text);
        pasteStore.set(id, entry);
        // 占位文本 = 摘要 + 粘贴时刻，镜像层逐字符显示它（与 textarea 严格等宽、恒单行）。
        entry.summary = entry.summary || pasteSummary(text);
        entry.time = entry.time || formatPasteTime();
        const marker = makePasteMarker(id, entry.summary, entry.time);
        const start = typeof el.input.selectionStart === 'number' ? el.input.selectionStart : el.input.value.length;
        const end = typeof el.input.selectionEnd === 'number' ? el.input.selectionEnd : start;
        try {
            el.input.setRangeText(marker, start, end, 'end');
        } catch (e) {
            el.input.value = el.input.value.slice(0, start) + marker + el.input.value.slice(end);
        }
        el.input.dispatchEvent(new Event('input', {bubbles: true}));
        refreshPasteMirror();
        return true;
    }

    function renderAttachments() {
        if (!el.attach) return;
        renderAttachmentChips(el.attach, attachments, {
            onRemove: (item) => {
                attachments = attachments.filter((current) => current.id !== item.id);
                renderAttachments();
                updateContextCount();
            },
            onImageClick: (item) => showImagePreview(item),
            onQuoteClick: (item) => {
                if (!openVirtualDoc) return;
                const doc = quoteFullDoc(item);
                openVirtualDoc(doc.name, doc.content, {readOnlyFixed: true, viewKind: 'document'});
            },
            // 文件 chip 点击开只读预览：粘贴文本直接看 content，落盘附件按 path 读全文。
            onFileClick: (item) => openAttachmentDoc && openAttachmentDoc(item),
        });
        updateContextCount();
        updateSendState();
    }

    function addAttachment(item) {
        if (!item) return false;
        if (item.kind === 'image') {
            // 模型条目未勾选图像输入时拒绝附加（粘贴 / 拖拽 / 文件对话框统一走这里）
            const entry = entryOf(currentSession());
            if (entry && entry.modalities && entry.modalities.image === false) {
                flash('当前模型（' + (entry.model || '未命名') + '）未勾选图像输入，可在模型设置中开启', true);
                return false;
            }
            if (!item.data) return false;
            // 张数 + 请求预算走 ai-image-policy（单一真源经 ctx 投影，未注入时回落内置快照）。
            const limits = imageLimits() || DEFAULT_IMAGE_LIMITS;
            const currentImages = attachments.filter((current) => current.kind === 'image');
            if (currentImages.length >= limits.maxImagesPerMessage) {
                flash('每条消息最多附加 ' + limits.maxImagesPerMessage + ' 张图片', true);
                return false;
            }
            const budget = checkRequestBudget(limits, currentImages.concat([{data: item.data}]));
            if (!budget.ok) {
                flash(budget.reason, true);
                return false;
            }
            item.id = 'att-' + (nextAttachSeq());
            attachments.push(item);
            renderAttachments();
            el.input && el.input.focus();
            return true;
        }
        if (item.kind === 'video') {
            // 模型条目未勾选视频输入时拒绝附加（粘贴 / 文件对话框统一走这里）
            const entry = entryOf(currentSession());
            if (entry && entry.modalities && entry.modalities.video === false) {
                flash('当前模型（' + (entry.model || '未命名') + '）未勾选视频输入，可在模型设置中开启', true);
                return false;
            }
            if (!item.data) return false;
            if (attachments.some((current) => current.kind === 'video')) {
                flash('每条消息最多附加 ' + AI_VIDEO_LIMIT + ' 个视频', true);
                return false;
            }
            item.id = 'att-' + (nextAttachSeq());
            attachments.push(item);
            renderAttachments();
            el.input && el.input.focus();
            return true;
        }
        const isReference = item.kind === 'reference' || item.kind === 'selection_reference';
        if (isReference) {
            if (!item.path) return false;
            const duplicate = attachments.some((current) => {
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
            item.id = 'att-' + (nextAttachSeq());
            attachments.push(item);
            renderAttachments();
            el.input && el.input.focus();
            return true;
        }
        if (!item.content) return false;
        if (item.content.length > 64 << 10) {
            item.content = item.content.slice(0, 64 << 10) + '\n…（已截断到 64KB）';
        }
        const total = attachments.reduce((sum, current) => sum + aiTextOf(current.content).length, 0);
        if (total + item.content.length > 256 << 10) {
            flash('附加内容总量超过 256KB，请减少文件或选区', true);
            return false;
        }
        const duplicate = attachments.some((current) => {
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
        item.id = 'att-' + (nextAttachSeq());
        attachments.push(item);
        renderAttachments();
        el.input && el.input.focus();
        return true;
    }

    // 降采样 / 压缩链在 ai-image-encode.js（与 read_image 工具共用单一实现），这里只补
    // 「输入框口径」：体积上限、尺寸上限、像素门禁与默认名。
    // 归一化长边 / 像素 / 边长走投影值（改 Go 的 aiimagepolicy 即可生效），
    // 编码后体积仍用常量兜底——它与 ai-image-encode.js 的默认预算同源。
    function prepareImageAttachment(file) {
        const limits = imageLimits() || DEFAULT_IMAGE_LIMITS;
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
    async function prepareVideoAttachment(file) {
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
    async function attachmentVideoFromPath(path) {
        if (!path) return null;
        if (!readVideoFile) throw new Error('当前版本不支持读取视频');
        const dataURL = await readVideoFile(path);
        const payload = aiVideoFromSrc(dataURL, String(path).split(/[\\/]/).pop());
        if (!payload) throw new Error('不是支持的 mp4 视频');
        // path 只用于「同一次拖放里别重复附加同一个文件」的去重，不进模型载荷
        return {kind: 'video', label: payload.name, path, ...payload};
    }

    async function attachVideoPath(path) {
        const sessionId = composerSessionId();
        try {
            const item = await attachmentVideoFromPath(path);
            return sameComposerSession(sessionId) && item ? addAttachment(item) : false;
        } catch (e) {
            flash('附加视频失败：' + ((e && e.message) || e), true);
            return false;
        }
    }

    // 从粘贴 / 拖放的 DataTransfer 构造附件数组（不写输入区）：输入区 Ctrl+V 与消息原地编辑区
    // 共用同一份解析（图片降采样 / 视频校验 / 整批源准入）。
    // opts.currentImages：调用方已有的图片（编辑区没有 composer 的 attachments，预算要按它算）。
    async function attachmentsFromDataTransfer(data, opts) {
        if (!data || !data.items) return [];
        const files = [];
        const videoFiles = [];
        for (const item of data.items) {
            if (item && item.kind === 'file') {
                const file = item.getAsFile();
                if (!file) continue;
                const type = String(item.type || '');
                if (type.startsWith('image/')) files.push(file);
                else if (type.startsWith('video/')) videoFiles.push(file);
            }
        }
        const out = [];
        if (files.length) {
            const limits = imageLimits() || DEFAULT_IMAGE_LIMITS;
            const currentImages = (opts && Array.isArray(opts.currentImages))
                ? opts.currentImages
                : attachments.filter((item) => item.kind === 'image');
            // 源准入层（对齐 dsh 语义）：整批不合规就整批拒收，不留到提交时回滚。
            // 注意只跳过图片循环——同一次粘贴里的视频不该被图片的问题连累。
            const sourceCheck = checkSourceBatch(limits, currentImages, files);
            if (!sourceCheck.ok) {
                flash(sourceCheck.reason, true);
            } else {
                for (const file of files) {
                    try {
                        const prepared = await prepareImageAttachment(file);
                        prepared.kind = 'image';
                        prepared.label = prepared.name;
                        out.push(prepared);
                    } catch (err) {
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
            } catch (err) {
                flash('视频处理失败：' + ((err && err.message) || err), true);
            }
        }
        return out;
    }

    async function handleInputPaste(e) {
        const data = e.clipboardData;
        if (!data || !data.items) return;
        const hasFile = Array.from(data.items).some((item) => item && item.kind === 'file');
        if (hasFile) {
            // 文件优先：图片/视频仍走附件通道，不受三档设置影响。
            const fileText = data.getData('text/plain');
            if (!fileText) e.preventDefault();
            const sessionId = composerSessionId();
            const added = await attachmentsFromDataTransfer(data);
            if (!sameComposerSession(sessionId)) return;
            for (const item of added) addAttachment(item);
            return;
        }
        // 纯文本：按三档设置 + 正文上限分派（超过上限的即使 off 档也转附件，否则必然发不出去）。
        const text = data.getData('text/plain');
        if (!text) return;
        const action = decidePasteAction(text, {mode: pasteMode()});
        if (action === 'inline') return; // off 档且未超上限：浏览器默认原样全文插入。
        e.preventDefault();
        if (action === 'marker') {
            // collapse（默认）：光标处插彩色胶囊标记，全文存 pasteStore。
            insertPasteMarker(text);
            return;
        }
        // attachment：整段转文本附件，正文不留标记（位置丢失）；
        // file：超过附件单件上限，落盘到工作区临时文件、附件只带路径。
        const ok = await attachPastedText(text);
        if (ok && action === 'file') flash('内容超过单条消息上限，已作为附件附加', true);
    }

    async function attachmentTextFromPath(path) {
        if (!path) return null;
        const name = String(path).split(/[\\/]/).pop() || String(path);
        try {
            const read = await readTextFile(path, 64 << 10);
            const label = (read.data && read.data.name) || name;
            return {kind: 'file', label, path, content: read.text};
        } catch (e) {
            // 二进制 / 超过文本读取上限：路径本身是有效的，降级为「路径引用」——
            // 不读正文（会炸上下文），也不静默丢弃（用户以为发过去了）。
            // 对齐 ZCode 的 resolvedPathReferenceAttachment；模型拿路径用对应工具自己读。
            const code = e && e.code;
            const reason = code === 'large' || code === 'binary' ? code : '';
            if (!reason) throw e;
            return {kind: 'file', label: name, path, content: attachmentPathHint(path, reason)};
        }
    }

    async function attachPath(path, opts) {
        if (!path) return false;
        const sessionId = composerSessionId();
        try {
            const item = await attachmentTextFromPath(path);
            return sameComposerSession(sessionId) && item ? addAttachment(item) : false;
        } catch (e) {
            flash('附加文件失败：' + ((e && e.message) || e), true);
            return false;
        }
    }

    // 图片文件走图片通道（降采样 + 三层准入），不要当文本读——
    // 文件对话框选 png 曾经会被 readTextFile 当文本处理而失败。
    async function attachmentImageFromPath(path, opts) {
        if (!path) return null;
        if (!backend.ReadImageAsDataURL) throw new Error('当前版本不支持读取图片');
        const name = String(path).split(/[\\/]/).pop() || '图片';
        const dataURL = await backend.ReadImageAsDataURL(path);
        const file = dataUrlToFile(dataURL, name);
        if (!file) throw new Error('读到的图片数据无法解析');
        // 与粘贴同一条源准入：整批拒收 + 点名上限。
        // 编辑区没有 composer 的 attachments，调用方可传 currentImages 走同一份预算。
        const limits = imageLimits() || DEFAULT_IMAGE_LIMITS;
        const current = (opts && Array.isArray(opts.currentImages))
            ? opts.currentImages
            : attachments.filter((item) => item.kind === 'image');
        const sourceCheck = checkSourceBatch(limits, current, [file]);
        if (!sourceCheck.ok) {
            const err = new Error(sourceCheck.reason);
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

    async function attachImagePath(path) {
        const sessionId = composerSessionId();
        try {
            const item = await attachmentImageFromPath(path);
            return sameComposerSession(sessionId) && item ? addAttachment(item) : false;
        } catch (e) {
            flash(e && e.sourceCheck ? e.message : '附加图片失败：' + ((e && e.message) || e), true);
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

    function referencePath(path, name) {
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
    function addMessageQuote(quote) {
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
        } catch (e) {
            flash('选择文件失败：' + ((e && e.message) || e), true);
            return;
        }
        if (!paths || !paths.length || !sameComposerSession(sessionId)) return;
        for (const path of paths) {
            if (!sameComposerSession(sessionId)) break;
            // 按类型分派：视频走 base64 视频通道，图片走降采样图片通道，
            // 其余走文本读取（读不了正文的自动降级为路径引用）。
            if (isReadableVideoPath(path)) await attachVideoPath(path);
            else if (isReadableImagePath(path)) await attachImagePath(path);
            else await attachPath(path);
            if (!sameComposerSession(sessionId)) break;
        }
    }

    // 按路径构造附件（不写进输入区）：编辑区「＋ 添加」与输入区共用同一条链路。
    async function attachmentFromPath(path, opts) {
        if (!path) return null;
        if (isReadableVideoPath(path)) return attachmentVideoFromPath(path);
        if (isReadableImagePath(path)) return attachmentImageFromPath(path, opts);
        return attachmentTextFromPath(path);
    }

    // 外部拖放批量附加（整块 AI 面板都是落点，见 shell/file-drop-router.js）：
    // 按拖入顺序逐个构造附件 → addAttachment；某类触发上限后同批同类静默跳过，
    // 结束只汇总一次提示（20 张图刷 20 条红字比不看提示更糟）。
    async function attachPaths(paths, opts) {
        const sessionId = composerSessionId();
        const existing = attachments.filter((item) => item && item.path).map((item) => item.path);
        const batch = dedupeAttachPaths(paths, existing);
        const blocked = new Set(); // 'image' | 'video' | 'other'：已触上限，后续同类不再尝试
        let attached = 0;
        let skipped = batch.skipped;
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
                if (!item || !addAttachment(item)) {
                    // 图片/视频的上限是「每条消息的张数/体积」，一旦触顶后续同类必然也失败，
                    // 记下来静默跳过；文本类是逐条判断（总量上限 / 重复），不封锁整类。
                    if (kind === 'image' || kind === 'video') blocked.add(kind);
                    skipped++;
                    continue;
                }
                attached++;
            } catch (e) {
                skipped++;
                if (kind === 'image' || kind === 'video') blocked.add(kind);
                flash(e && e.sourceCheck ? e.message : '附加失败：' + ((e && e.message) || e), true);
            }
        }
        const summary = attachSummary(attached, skipped);
        if (summary) flash(summary, !attached);
        if (attached) {
            renderAttachments();
            el.input && el.input.focus();
        }
        return {attached, skipped};
    }

    // 弹文件对话框并返回构造好的附件数组，不改输入区状态——消息原地编辑区用它。
    // opts.currentImages：编辑区已有的图片（走同一份张数 / 体积预算）。
    async function pickAttachmentFiles(opts) {
        if (!pickFiles) {
            flash('当前版本不支持选择附加文件', true);
            return [];
        }
        let paths;
        try {
            paths = await pickFiles();
        } catch (e) {
            flash('选择文件失败：' + ((e && e.message) || e), true);
            return [];
        }
        const out = [];
        for (const path of paths || []) {
            try {
                const item = await attachmentFromPath(path, opts);
                if (item) out.push(item);
            } catch (e) {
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
        } catch (e) {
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
        const rect = el.attachSkill ? el.attachSkill.getBoundingClientRect() : {right: 200, bottom: 200};
        showContextMenu(skills.map((skill) => ({
            label: skill.name + ' — ' + skill.description,
            action: () => {
                if (!sameComposerSession(sessionId)) return;
                if (!addAttachment({kind: 'skill', label: skill.name, path: skill.path, content: skill.content})) return;
                showNote('已附加技能：' + skill.name + '，可直接点发送（只发 skill），或继续输入需求。');
            },
        })), rect.right + 4, rect.bottom + 4);
    }

    async function attachSkillByName(name) {
        const sessionId = composerSessionId();
        let skills;
        try {
            skills = await listSkills(true);
        } catch (e) {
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
        showNote('已附加技能：' + target.name + '，可直接点发送（只发 skill），或继续输入需求。');
    }

    // 输入框随内容长高，上限 8 行：按当前字号行高与上下内边距动态算上限（字号可自定义），
    // 到顶后 textarea 内部滚动；与 CSS 的 max-height: calc(8 * 1.5em + 12px) 保持同一口径
    function resizeInput() {
        if (!el.input) return;
        el.input.style.height = 'auto';
        const cs = getComputedStyle(el.input);
        const line = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 13) * 1.5;
        const max = Math.round(line * 8 + (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0));
        el.input.style.height = Math.min(max, Math.max(44, el.input.scrollHeight)) + 'px';
    }

    // 提交防重入锁：一次轻按 Enter 可能派发两次 keydown（键盘重复 / 中文输入法确认候选词的双事件），
    // 而 submitText → startSessionTurn 从入口忙检查到 attachStream 注册流之间有一串 await
    // （whenIdle / 回合租约 / 上下文组装），窗口内流还没注册、输入框也还没清空（清空在 onStarted）。
    // 不锁的话第二次会读到同样的文本再起一轮，两个 startSessionTurn 抢注册流——落败方在
    // ai-panel.js 的守卫处把占位 assistant 标成 stopped，用户看到「一次回车发出两条，前一条已停止生成」。
    // 锁必须覆盖异步提交全程，不能只挡同步重入。
    let submitInFlight = false;

    // ev：点击事件可带 Ctrl/Meta——生成中点发送按钮 = 排队，按住 Ctrl 点 = 插话（与 Ctrl+Enter 同路），
    // Ctrl+Shift 点 = 抢占（停掉当前轮，与 Ctrl+Shift+Enter 同路）。
    function submitFromComposer(ev) {
        if (!el.input) return;
        if (submitInFlight) return;
        const text = el.input.value;
        const trimmed = text.trim();
        if (!trimmed && !attachments.length) return;
        if (trimmed.startsWith('/')) {
            handleSlashText(trimmed);
            return;
        }
        submitInFlight = true;
        // 排队 / 插话 / 抢占是同步完成的（enqueueComposerMessage 当场清输入区），锁立刻释放；
        // 直发路径返回 submitText 的 Promise，锁持有到起轮成功清空输入区才放行下一次提交。
        // try/finally 兜住同步抛错：否则一次异常会把锁永久卡在 true，输入区再也发不出消息。
        (async () => {
            try {
                await sendComposerMessage(text, ev);
            } catch (e) {
                // 提交失败已由 submitText 内部 flash 提示；这里只需保证锁被释放
            } finally {
                submitInFlight = false;
            }
        })();
    }

    // 直发/排队统一出口：submitFromComposer 与斜杠技能调用（ai-slash.js）共用。
    // ev：来自输入区手势（Enter/发送按钮）时用于生成中的排队/插话/抢占分流；
    // 斜杠技能调用传 null（只排队不抢占）。排队一律 plain: true——技能调用文本以 / 开头
    // 但已是待发消息，不能再转回 handleSlashText（会死循环）。
    async function sendComposerMessage(text, ev) {
        if (!el.input) return false;
        const sessionId = composerSessionId();
        // 超长兜底：胶囊展开后正文仍超过单条消息上限（多段长文本叠加 / 手打过长）时整段转附件，
        // 正文换成一句占位。放在排队分派之前，排队路径也不会带着超长正文入队。
        const absorbed = await absorbOverflowText(text);
        if (!sameComposerSession(sessionId)) return false;
        if (absorbed != null) {
            text = absorbed;
            el.input.value = text;
            resizeInput();
            refreshPasteMirror();
            updateSendState();
        }
        // 只有本会话在生成 / 压缩时才并入排队；别的会话在跑不影响本会话直接发送。
        if (isSessionBusy((currentSession() || {}).id)) {
            // 排队/插话/抢占由 captureComposerMessage 从输入区读原文并展开胶囊。
            // 这里不要预先展开、也不要改写 el.input.value——否则用户会看到胶囊在入队瞬间
            // 「变回一大段原文」（发送后输入区随即清空，展开结果根本不需要显示出来）。
            const ctrl = !!(ev && (ev.ctrlKey || ev.metaKey));
            if (ctrl && ev.shiftKey) {
                preemptComposerMessage({plain: true});
            } else if (ctrl) {
                interjectComposerMessage({plain: true});
            } else {
                enqueueComposerMessage({plain: true});
            }
            return true;
        }
        // 直发：把胶囊标记原位展开成全文（含虚拟标签页编辑后的版本）交给内核。
        // 不把展开后的全文写回输入区：起轮成功时 onStarted 会清空输入区，写回只会让用户
        // 在这一小段 await 窗口里看到胶囊变成一大段原文（问题「发送时变回原文」的根因）。
        const expanded = expandPasteMarkers(text, pasteStore);
        // 返回 Promise：submitFromComposer 的防重入锁要等这次异步提交落定（起轮并清空输入区）
        // 才放行下一次提交，否则同一次 Enter 的双事件仍能在 await 窗口里各起一轮。
        const ok = await submitText(expanded.text);
        // 只在起轮成功（onStarted 已清空输入区）后清理胶囊条目。失败时输入区仍留着
        // ⟦贴N⟧ 标记，保留 store 才能让胶囊继续渲染、用户可重试，不会退化成裸标记文本。
        if (ok) {
            for (const id of expanded.usedIds) pasteStore.delete(id);
            // onStarted 清空了输入区但没派发 input 事件：手动重绘一次，撤掉可能残留的胶囊镜像。
            refreshPasteMirror();
        }
        return ok;
    }

    function handleComposerKey(e) {
        // 双击 Esc 判定：每个 keydown 都喂给状态机（中间按任意键 / 输入法组字清零配对），
        // 真正触发在 keyup 结算（handleComposerKeyUp）。放在 isComposing 早退之前，
        // 让组字中的按键也能重置配对。
        escDoubleTap.onKeyDown(e);
        if (e.isComposing || e.keyCode === 229) return;
        if (slashState.open) {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const delta = e.key === 'ArrowDown' ? 1 : -1;
                // 走 slashMod.moveSlashSelection：只换高亮 + 滚动跟随，不重建列表。
                // 重建（updateSlash → renderSlash）会把 scrollTop 归零，选中项跑出可视区。
                if (typeof moveSlashSelection === 'function' && moveSlashSelection(delta)) return;
                slashState.index = delta > 0
                    ? Math.min(slashState.items.length - 1, slashState.index + 1)
                    : Math.max(0, slashState.index - 1);
                updateSlash();
                return;
            }
            if (e.key === 'Tab') {
                e.preventDefault();
                const command = slashState.items[slashState.index];
                if (command && el.input) {
                    el.input.value = command.name;
                    updateSlash();
                    const end = el.input.value.length;
                    el.input.setSelectionRange(end, end);
                }
                return;
            }
            if (e.key === 'Enter') {
                e.preventDefault();
                runSlashCommand(slashState.items[slashState.index]);
                return;
            }
            if (e.key === 'Escape') {
                e.preventDefault();
                hideSlash();
                return;
            }
        }
        // Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z 走 textarea 自己的撤销栈（原生行为，不 preventDefault）。
        // 只挡冒泡：main.js 的全局快捷键会把这三个键抢去做编辑器 undo/redo。
        if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key &&
            (e.key.toLowerCase() === 'z' || e.key.toLowerCase() === 'y')) {
            e.stopPropagation();
            return;
        }
        if (e.key !== 'Enter') return;
        // 按住 Enter 产生的键盘重复（repeat）不是新的发送意图：只认第一次按下。
        // 输入法确认候选词的双事件里也可能夹一个 repeat，一并在这里挡掉。
        if (e.repeat) return;
        // 生成中三手势（方案 §4.1）：Enter 排队 / Ctrl+Enter 插话（不打断）/
        // Ctrl+Shift+Enter 抢占（停掉重来）；Shift+Enter 与 Alt+Enter 保持换行（现状）。
        if (isSessionBusy((currentSession() || {}).id)) {
            if (e.altKey) return;
            const ctrl = e.ctrlKey || e.metaKey;
            if (!ctrl && e.shiftKey) return;   // Shift+Enter 换行
            e.preventDefault();
            if (ctrl && e.shiftKey) {
                preemptComposerMessage();
            } else if (ctrl) {
                interjectComposerMessage();
            } else {
                enqueueComposerMessage();
            }
            return;
        }
        const ctrlEnter = settings.aiSendKey === 'ctrl-enter';
        const shouldSend = ctrlEnter ? (e.ctrlKey || e.metaKey) : (!e.shiftKey && !e.altKey);
        if (!shouldSend) return;
        e.preventDefault();
        submitFromComposer();
    }

    // 双击 Esc 的第二次「抬起」在此结算（keydown 只登记，keyup 才触发——保证两次都是
    // 完整轻按、且中间没有被别的按键打断，防线同 core/shift-double-tap.js）。触发即停当前
    // 会话：与停止按钮同一条路径（byUser=true），会话闲时是安全的 no-op（压缩中则取消一次性压缩）。
    function handleComposerKeyUp(e) {
        if (!escDoubleTap.onKeyUp(e)) return;
        stopGeneration(undefined, true);
    }

    function currentQueueItems() {
        const session = currentSession();
        return session ? queue.itemsForSession(session.id) : [];
    }

    function captureComposerMessage() {
        if (!el.input) return null;
        const raw = String(el.input.value || '').trim();
        // 排队路径同样展开胶囊标记（覆盖排队/插话/抢占），清理已用条目。
        const expanded = expandPasteMarkers(raw, pasteStore);
        const text = expanded.text;
        for (const id of expanded.usedIds) pasteStore.delete(id);
        const items = attachments.slice();
        if (!text && !items.length) return null;
        const session = currentSession();
        if (!session) return null;
        // id / ts / delivery 由队列模型生成（跨端合并按字符串 id 去重）
        const payload = {
            sessionId: session.id,
            text,
            attachments: items,
        };
        el.input.value = '';
        resizeInput();
        refreshPasteMirror();
        attachments = [];
        renderAttachments();
        hideSlash();
        updateSendState();
        // 输入内容已被排队/插话/抢占消费：会话草稿同步作废，防止切换会话时复活出已排队的文本
        if (dropComposerDraft) dropComposerDraft(session.id);
        return payload;
    }

    function editQueuedMessage(item) {
        if (!item || !el.input) return;
        const index = queue.indexOfItem(item);
        if (index < 0) return;
        const session = currentSession();
        if (!session) return;
        const draftText = String(el.input.value || '').trim();
        const draftAttachments = attachments.slice();
        let queuedDraft = false;
        if (draftText || draftAttachments.length) {
            queue.enqueue({
                sessionId: session.id,
                text: draftText,
                attachments: draftAttachments,
            });
            el.input.value = '';
            attachments = [];
            renderAttachments();
            // 原输入内容已挪进队列：作废草稿，防止切回会话时复活出已排队的文本
            if (dropComposerDraft) dropComposerDraft(session.id);
            queuedDraft = true;
        }
        queue.removeItem(item);
        el.input.value = item.text || '';
        attachments = (item.attachments || []).map((att) => ({...att}));
        renderAttachments();
        resizeInput();
        refreshPasteMirror();
        updateSendState();
        renderMessageQueue();
        el.input.focus();
        flash(queuedDraft ? '已取回待编辑消息；输入区原有内容已放回排队' : '已取回待编辑消息');
    }
    // ---------- 输入框右键编辑菜单（撤销/重做/剪切/复制/粘贴/全选；方案 M2 搬入） ----------
    // editableHasSelection / execEditable 泛化到 shell/edit-menu.js（全局兜底共用同一份）。

    // dataUrlToFile 抽到 core/image-clipboard.js（快捷便签面板共用同一份）。

    // 右键菜单的「粘贴」拿不到 paste 事件（菜单点击不会触发剪贴板事件），
    // 图片只能请后端回读系统剪贴板，再走和 Ctrl+V 一样的附件流程。
    async function pasteImageFromClipboard() {
        if (!backend.GetClipboardImage) return false;
        let dataUrl = '';
        try {
            dataUrl = String((await backend.GetClipboardImage()) || '');
        } catch (e) {
            return false;
        }
        if (!dataUrl) return false;
        const file = dataUrlToFile(dataUrl, '粘贴的图片.png');
        if (!file) return false;
        try {
            const prepared = await prepareImageAttachment(file);
            prepared.kind = 'image';
            prepared.label = prepared.name;
            return addAttachment(prepared);
        } catch (err) {
            flash('图片处理失败：' + ((err && err.message) || err), true);
            return false;
        }
    }

    async function pasteIntoEditable(target) {
        let text = '';
        try {
            if (backend.GetClipboardText) text = String((await backend.GetClipboardText()) || '');
        } catch (e) {}
        if (!text && navigator.clipboard && navigator.clipboard.readText) {
            try {
                text = await navigator.clipboard.readText();
            } catch (e) {}
        }
        if (!text) {
            // 剪贴板里没有文字：按图片粘贴（Ctrl+V 走 paste 事件，菜单粘贴只能这样回读）。
            await pasteImageFromClipboard();
            return;
        }
        // 与 Ctrl+V 同一分派：胶囊 / 文本附件 / 超长落盘；短文本与 off 档原样插入。
        // 右键粘贴只作用于输入区 textarea（菜单粘贴在编辑器里时不走这里）。
        const action = decidePasteAction(text, {mode: pasteMode()});
        if (action === 'marker' || action === 'attach' || action === 'file') {
            target.focus();
            if (action === 'marker') {
                insertPasteMarker(text);
            } else if (await attachPastedText(text)) {
                if (action === 'file') flash('内容超过单条消息上限，已作为附件附加', true);
            }
            return;
        }
        target.focus();
        // execCommand('insertText') 会进 undo 栈（菜单粘贴也能 Ctrl+Z 撤销）；不可用时回退 setRangeText
        let ok = false;
        try {
            ok = document.execCommand('insertText', false, text);
        } catch (e) {}
        if (!ok) {
            if (typeof target.selectionStart === 'number') {
                target.setRangeText(text, target.selectionStart, target.selectionEnd, 'end');
            } else {
                target.value += text;
            }
            target.dispatchEvent(new Event('input', {bubbles: true}));
        }
    }

    // ---------- 长文本粘贴胶囊：点击开可编辑虚拟标签页 / 原子删除 ----------

    // 点击输入框：光标落在胶囊标记内则打开可编辑虚拟标签页。
    function handleComposerClick(e) {
        if (!el.input || !openPasteDoc || pasteMode() !== 'collapse') return;
        const pos = typeof el.input.selectionStart === 'number' ? el.input.selectionStart : -1;
        const hit = markerAtCursor(el.input.value || '', pos);
        if (!hit || !pasteStore.has(hit.id)) return;
        e.preventDefault();
        openPasteDoc(hit.id, pasteStore.get(hit.id));
    }

    // 悬停：光标落在胶囊上时给出手型 + 提示（tooltip 由 data-tip 的全局运行时负责显示）。
    function handleComposerHover(e) {
        if (!el.input || pasteMode() !== 'collapse') return;
        // 用鼠标坐标换算字符位置较复杂；胶囊的 tooltip 已由镜像层 span 的 data-tip 承载，
        // 镜像层 span 设 pointer-events:auto，故这里只需保证 textarea 不抢手型。
        // 具体命中交给镜像层 span 的 CSS :hover。
    }

    // Backspace/Delete 命中胶囊整段删（对齐群聊 gc 的原子删除）。
    function handlePasteCapsuleKey(e) {
        if (!el.input || pasteMode() !== 'collapse') return false;
        if (e.key !== 'Backspace' && e.key !== 'Delete') return false;
        if (e.isComposing) return false;
        const value = String(el.input.value || '');
        const start = typeof el.input.selectionStart === 'number' ? el.input.selectionStart : -1;
        const end = typeof el.input.selectionEnd === 'number' ? el.input.selectionEnd : -1;
        if (start < 0 || end < 0) return false;
        const markers = scanPasteMarkers(value).filter((r) => pasteStore.has(r.id));
        let range = null;
        if (start === end) {
            const pos = start;
            range = e.key === 'Backspace'
                ? markers.find((r) => r.start < pos && pos <= r.end)
                : markers.find((r) => r.start <= pos && pos < r.end);
        } else {
            const lo = Math.min(start, end);
            const hi = Math.max(start, end);
            const touched = markers.filter((r) => r.start < hi && r.end > lo);
            if (touched.length) {
                range = {
                    start: Math.min(lo, touched[0].start),
                    end: Math.max(hi, touched[touched.length - 1].end),
                };
            }
        }
        if (!range) return false;
        e.preventDefault();
        try {
            el.input.setSelectionRange(range.start, range.end);
            if (!document.execCommand('delete')) throw new Error('execCommand 不可用');
        } catch (err) {
            el.input.setRangeText('', range.start, range.end, 'end');
            el.input.dispatchEvent(new Event('input', {bubbles: true}));
        }
        refreshPasteMirror();
        return true;
    }

    // 删除单个胶囊标记（× 按钮 / 键盘共用）：按 id 找到 range，整段从 textarea 抹掉并清 store。
    function removePasteMarker(id) {
        if (!el.input || !pasteStore.has(id)) return false;
        const range = scanPasteMarkers(String(el.input.value || '')).find((r) => r.id === id);
        if (!range) return false;
        try {
            el.input.setRangeText('', range.start, range.end, 'start');
        } catch (err) {
            el.input.value = el.input.value.slice(0, range.start) + el.input.value.slice(range.end);
        }
        pasteStore.delete(id);
        // dispatchEvent(input) 已触发面板的 input 监听器（内含 refreshPasteMirror），不再重复重绘。
        el.input.dispatchEvent(new Event('input', {bubbles: true}));
        el.input.focus();
        return true;
    }

    // 镜像层胶囊点击（事件委托）：× 快捷删除；点胶囊本体打开对应虚拟标签页。
    function handlePasteMirrorClick(e) {
        if (pasteMode() !== 'collapse') return;
        const el0 = e.target;
        // × 优先：命中关闭按钮就整段删，不打开标签页。
        if (el0 && el0.closest) {
            const close = el0.closest('.ai-paste-pill-close');
            if (close) {
                e.preventDefault();
                e.stopPropagation();
                removePasteMarker(Number(close.getAttribute('data-paste-close')));
                return;
            }
        }
        if (!openPasteDoc) return;
        const target = el0 && el0.closest ? el0.closest('.ai-paste-pill') : null;
        if (!target) return;
        const id = Number(target.getAttribute('data-paste-id'));
        if (!pasteStore.has(id)) return;
        e.preventDefault();
        openPasteDoc(id, pasteStore.get(id));
    }

    function showAIEditMenu(event, target) {
        // 菜单结构在 shell/edit-menu.js（全局兜底共用）；粘贴走 composer 专属流程
        //（无文字时按图片粘贴进附件 / 长文本折叠胶囊），覆盖共享版默认粘贴。
        openEditMenu(showContextMenu, event, target, {paste: () => pasteIntoEditable(target)});
    }

    return {
        renderAttachments,
        addAttachment,
        prepareImageAttachment,
        prepareVideoAttachment,
        attachPath,
        attachImagePath,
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
        handleComposerKey,
        handleComposerKeyUp,
        currentQueueItems,
        captureComposerMessage,
        editQueuedMessage,
        handleInputPaste,
        attachmentsFromDataTransfer,
        attachCurrentFile,
        pickAttachmentFiles,
        showAIEditMenu,
        refreshPasteMirror,
        handleComposerClick,
        handleComposerHover,
        handlePasteCapsuleKey,
        handlePasteMirrorClick,
        // 供虚拟标签页 onChange 回写：按 id 取/更新条目，并刷新胶囊 tooltip。
        getPasteEntry: (id) => pasteStore.get(id),
        // 草稿持久化：胶囊全文必须随草稿走，否则重启后只剩标记文本。
        exportPasteEntries: () => Array.from(pasteStore.entries()).map(([id, entry]) => ({
            id,
            text: String(entry && entry.text != null ? entry.text : ''),
            summary: entry && entry.summary,
            time: entry && entry.time,
        })),
        importPasteEntries: (entries) => {
            pasteStore.clear();
            for (const entry of Array.isArray(entries) ? entries : []) {
                if (!entry) continue;
                const id = Number(entry.id);
                if (!Number.isInteger(id) || id <= 0) continue;
                const normalized = makePasteEntry(entry.text);
                normalized.summary = entry.summary || pasteSummary(normalized.text);
                normalized.time = entry.time || formatPasteTime();
                pasteStore.set(id, normalized);
            }
            pasteSeq = Math.max(pasteSeq, ...Array.from(pasteStore.keys(), Number));
            refreshPasteMirror();
        },
        updatePasteEntry: (id, text) => {
            const entry = pasteStore.get(id);
            if (!entry) return;
            const next = makePasteEntry(text);
            entry.text = next.text;
            entry.charCount = next.charCount;
            entry.lineCount = next.lineCount;
            refreshPasteMirror();
        },
        getAttachments: () => attachments,
        setAttachments: (value) => { attachments = value; },
    };
}
