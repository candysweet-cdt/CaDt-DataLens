// pure-misc.ts：从 ai-panel.js 迁出的纯工具函数（零宿主闭包依赖、零 import）。
// 选入标准比 pure-format.ts 更严：连 import 符号都不依赖，只靠参数与内置对象工作。

export function appendModelSwitchNote(session: any, note: any) {
    session.messages.push({
        role: 'user',
        kind: 'model-switch',
        systemNote: true,
        content: note.effortOnly ? '思考强度已从 ' + note.from + ' 调整为 ' + note.to
            : '模型已从 ' + note.from + ' 更改为 ' + note.to,
        modelNote: {
            ...(note.effortOnly ? {effortOnly: true} : {}),
            from: note.from,
            to: note.to,
            account: note.account || '',
            effort: note.effort || '',
        },
        ts: Date.now(),
        turnStartedAt: 0,
    });
}

export function attachmentsFromImages(images: any) {
    return (images || []).filter((image: any) => image && image.data).map((image: any) => ({
        kind: 'image',
        // name 是元素截图认领的对齐键（快照只存 shotName）——编辑组装按名认领回元素项，丢名即断链
        name: image.name,
        label: image.name || '图片',
        mime: image.mime,
        data: image.data,
        width: image.width,
        height: image.height,
    }));
}

export function attachmentsFromVideos(videos: any) {
    return (videos || []).filter((video: any) => video && video.data).map((video: any) => ({
        kind: 'video',
        label: video.name || '视频',
        mime: video.mime,
        data: video.data,
        bytes: video.bytes,
    }));
}

export function appToastPreview(text: any, max: any) {
    const clean = String(text || '')
        .replace(/```[\s\S]*?```/g, ' [代码] ')
        .replace(/[#>*_`~]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return clean.length > max ? clean.slice(0, max) + '…' : clean;
}

export function askTimeoutActionOf(ask: any) {
    const hasRecommended = (ask.questions || []).some((question: any) => question.options.some((option: any) => option.recommended));
    if (ask.timeoutAction === 'recommended' && !hasRecommended) {
        return 'ai_decide';
    }
    return ask.timeoutAction || 'recommended';
}

export function clearAskTimers(entry: any) {
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.ticker) clearInterval(entry.ticker);
    entry.timer = 0;
    entry.ticker = 0;
}

export function scopeLabel(scope: any) {
    if (scope === 'full') return '完全权限';
    if (scope === 'auto') return '自动审批';
    if (scope === 'edit') return '每次询问';
    return '只读访问';
}

export function scopeIcon(scope: any) {
    if (scope === 'full') return 'warn';
    if (scope === 'auto') return 'zap';
    if (scope === 'edit') return 'shield';
    return 'eye';
}

export function scopeDescription(scope: any) {
    if (scope === 'full') return '不再询问，可访问文件、终端和网络';
    if (scope === 'auto') return '遇到风险或在网页上点击、输入时询问';
    if (scope === 'edit') return '执行命令、修改文件前询问';
    return '仅查看文件和页面，不做修改';
}

/**
 * 面板形态归一：只有 `fullscreen` 是独立形态，其余（含历史 `snap` / `float` 残留值）
 * 一律按停靠处理。
 *
 * 原先它是 ai-panel.js 里的函数声明，被两处按提升语义取值（顶层 `let mode` 的初始化
 * 与 `applyMode`）。B15 把 `applyMode` 的实体搬进 compose/panel-factory.ts 后两处都要用它，
 * 所以提到这里：宿主侧不再有第二份实现（提到纯函数模块也比在两个文件里各写一遍好）。
 */
export function normalizeFloatMode(value: any): string {
    return value === 'fullscreen' ? 'fullscreen' : 'dock';
}

// ---------- 停靠分栏「连续挤压收起」的阈值与判定（方案 docs/finished-plans/ai-panel-squeeze-collapse.md） ----------
// 稳定态永远是 [SQUEEZE_MIN_WIDTH, 60% 视口]；280 之下只存在于手势进行中的挤压段，
// 且那段里面板内容锁宽裁剪（.ai-squeezing），不参与重排——min-width 防变形的语义不变。
export const SQUEEZE_MIN_WIDTH = 280;
/** AI 面板侧：宽度低于此值松手即收起（收起的「用力拖穿」点）。 */
export const SQUEEZE_AI_COLLAPSE_PX = 56;
/** AI 面板侧：已进入收起候选后，拉回超过此值才解除（滞回，防边界抖动）。 */
export const SQUEEZE_AI_EXPAND_PX = 96;
/** 编辑区侧：剩余宽度低于此值松手即收起编辑区。 */
export const SQUEEZE_EDITOR_COLLAPSE_PX = 64;
/** 编辑区侧：已进入收起候选后，拉回超过此值才解除。 */
export const SQUEEZE_EDITOR_EXPAND_PX = 104;

/**
 * 挤压段判定（纯函数，副作用与 DOM 全在 compose/panel-factory.ts）。
 *
 * 输入当前手势里上一次的候选（active）与本帧的宽度，带滞回地给出这一刻：
 * - active：哪一侧进入了「松手就收」的候选（'' / 'ai' / 'editor'）；
 * - collapse：本帧是否已越过收起点（松手落账用它）。
 *
 * 两侧互斥由宽度本身保证：AI 侧塌缩发生在 width ≤ 56，编辑区侧塌缩发生在
 * editorWidth ≤ 64（此时 width 已接近容器满宽），不可能同时命中。
 */
export function decideSqueeze(state: {active: string; width: number; editorWidth: number}): {active: '' | 'ai' | 'editor'; collapse: boolean} {
    const width = Math.max(0, Number(state.width) || 0);
    const editorWidth = Math.max(0, Number(state.editorWidth) || 0);
    const prev = state.active === 'ai' || state.active === 'editor' ? state.active : '';
    let active: '' | 'ai' | 'editor' = '';
    if (width <= SQUEEZE_AI_COLLAPSE_PX) active = 'ai';
    else if (editorWidth <= SQUEEZE_EDITOR_COLLAPSE_PX) active = 'editor';
    // 滞回：已经进入候选的一侧，拉回到展开阈值之前保持候选，避免边界上来回抖
    else if (prev === 'ai' && width < SQUEEZE_AI_EXPAND_PX) active = 'ai';
    else if (prev === 'editor' && editorWidth < SQUEEZE_EDITOR_EXPAND_PX) active = 'editor';
    const collapse = active === 'ai'
        ? width <= SQUEEZE_AI_COLLAPSE_PX
        : active === 'editor' ? editorWidth <= SQUEEZE_EDITOR_COLLAPSE_PX : false;
    return {active, collapse};
}

export function sessionMessageCount(session: any) {
    if (!session) return 0;
    if (session._stub) return Math.max(0, Number(session._msgCount) || 0);
    return (session.messages || []).length;
}

export function pinSessionModel(session: any, profile: any, entry: any) {
    if (!session) return;
    if (session.reasoningOverride && (session.modelId !== entry?.id || session.profileId !== profile?.id)) delete session.reasoningOverride;
    session.profileId = profile ? profile.id : '';
    session.modelId = entry ? entry.id : '';
}

export function updateSessionTitleFromText(session: any, text: any) {
    if (session.title && session.title !== '新会话' && session.title !== '会话') return;
    const title = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 24);
    if (title) session.title = title;
}

export function webToolLimit(value: any, min: any, max: any, fallback: any) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.max(min, Math.min(max, n));
}

export function appInForeground() {
    if (document.hidden) return false;
    if (typeof document.hasFocus === 'function') return document.hasFocus();
    return true;
}

/**
 * textarea 编辑区自适应高度（用户消息原地编辑）。
 *
 * 不能每次都先 `height='auto'` 再量：长文本下 auto 会让布局瞬时变成「内容全高」几千 px，
 * 浏览器为了保持光标可见会滚掉外层消息区——表现成一打字编辑框就被撑满、继续输入上下抖动
 * （用户报障）。只有内容完全可见（scrollHeight ≤ clientHeight）时放开高度才安全：
 * 那一瞬只会变小，正好用来量出「删短后应该多高」；内容已溢出时 scrollHeight 本身就是
 * 内容全高，直接按它算，不做多余的放开。
 */
export function autoGrowInline(input: any) {
    if (!input) return;
    // +1 容差：scrollHeight / clientHeight 都是整数像素，边界上会在 1px 内来回
    if (!input.clientHeight || input.scrollHeight <= input.clientHeight + 1) input.style.height = 'auto';
    const next = Math.min(520, Math.max(88, input.scrollHeight || 88)) + 'px';
    // 高度没变就不写（长文本顶到上限后每次按键都写同一个值也会白排一次版）
    if (input.style.height !== next) input.style.height = next;
}

export function patchErrorText(code: any, message: any, detail: any, retryable: any) {
    const lines = ['【patch:error】code=' + code + ' retryable=' + (retryable ? 'yes' : 'no'), message || ''];
    if (detail) lines.push(detail);
    return lines.join('\n');
}
