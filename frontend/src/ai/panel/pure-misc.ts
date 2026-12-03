// pure-misc.ts：从 ai-panel.js 迁出的纯工具函数（零宿主闭包依赖、零 import）。
// 选入标准比 pure-format.ts 更严：连 import 符号都不依赖，只靠参数与内置对象工作。

export function appendModelSwitchNote(session: any, note: any) {
    session.messages.push({
        role: 'user',
        kind: 'model-switch',
        systemNote: true,
        content: '模型已从 ' + note.from + ' 更改为 ' + note.to,
        modelNote: {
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

export function patchHashOf(text: any) {
    let h = 2166136261;
    const s = String(text || '');
    for (let i = 0; i < s.length; i += 1) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16) + '-' + s.length;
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
    if (scope === 'full') return '不再询问，可自由访问用户的文件、终端和网络';
    if (scope === 'auto') return '仅在检测到潜在风险时询问（页面点击 / 输入也会问）';
    if (scope === 'edit') return '执行命令、修改工作区文件前，始终询问';
    return '只能查看文件与页面，不执行修改';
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

export function sessionMessageCount(session: any) {
    if (!session) return 0;
    if (session._stub) return Math.max(0, Number(session._msgCount) || 0);
    return (session.messages || []).length;
}

export function pinSessionModel(session: any, profile: any, entry: any) {
    if (!session) return;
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

export function autoGrowInline(input: any) {
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = Math.min(520, Math.max(88, input.scrollHeight || 88)) + 'px';
}

export function patchErrorText(code: any, message: any, detail: any, retryable: any) {
    const lines = ['【patch:error】code=' + code + ' retryable=' + (retryable ? 'yes' : 'no'), message || ''];
    if (detail) lines.push(detail);
    return lines.join('\n');
}

// 消息懒加载窗口的两档预算（B14 从 ai-panel.js 闭包提到此处）：每会话记录当前渲染窗口
// 起点，首屏至少覆盖约 1M tokens 上下文，上滑触顶再往前补一屏。宿主（面板）与
// compose/chat-factory.ts 共用同一份，避免两处各写一个常数。
export const AI_RENDER_INITIAL_TOKENS = 1000000;
export const AI_RENDER_STEP_TOKENS = 250000;
