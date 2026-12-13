// desktop-ops-model.ts：桌面控制操作记录的纯函数层（分段 / 工具名与参数翻译 / 复制文本）。
//
// 数据不另建通道：桌面工具的每次调用本身就是会话里一条 role='tool' 的消息，
// windows_control_mode 的 enter / exit 也是——它们带着时间戳、参数与结果，
// 正好构成一份流水账。本模块只回答「怎么切成段」与「怎么翻成人话」。
//
// 分段规则（与视图顶部时间轴一致）：
//   · enter（status 非 error）开一段；exit 收一段；
//   · 段内的 mcp__windows__* 调用归这一段；
//   · enter 后没有 exit 就进入下一段 / 遍历结束：上一段记「已中断」；
//   · 没有 enter 记录的历史调用归入「未声明进入」段，不丢数据。
//
// 范围只到主会话：子代理不下发桌面工具（subToolsForCapabilities 的静态白名单里没有
// windows_control_mode，也不写 mcp__windows__* 这类动态 MCP 工具；越权调用在执行前就被
// allowed 集合拒绝），所以这里不需要跨转录合并——子代理的转录里根本不会有桌面操作。
//
// 纯函数、无 DOM、无会话状态：视图与测试共用同一份口径。
import {isDesktopToolName} from '../tools/ai-desktop-control.ts';

export type DesktopCallStatus = 'done' | 'error' | 'running';

export type DesktopOpsCall = {
    /** 调用时刻（epoch 毫秒）。 */
    ts: number;
    /** 短工具名（去掉 mcp__windows__ 前缀）。 */
    tool: string;
    /** 中文动作（「点击按钮」「截取屏幕画面」…）。 */
    action: string;
    /** 参数摘要（人话）：窗口名 · 控件 · 坐标 · 文本… */
    detail: string;
    /** 原始参数文本（详情里展示，不翻译）。 */
    rawArgs: string;
    /** 结果文本（详情里展示）。 */
    result: string;
    status: DesktopCallStatus;
};

export type DesktopOpsSegment = {
    /** 1 起的段号（按时间顺序）。 */
    seq: number;
    startedAt: number;
    /** 0 = 尚未结束。 */
    endedAt: number;
    /** 进入控制模式时给的原因（enter 的 reason 参数）。 */
    reason: string;
    /** 此刻仍在控制模式（内存里的 live 表命中）。 */
    live: boolean;
    /** 没有 exit 记录且不在控制模式（应用重启 / 被关掉）：数据不丢，但要标出来。 */
    interrupted: boolean;
    /** 没有 enter 记录，调用自开一段。 */
    implicit: boolean;
    calls: DesktopOpsCall[];
};

export type DesktopOpsModel = {
    /** 倒序：最近一段在最前（视图按这个顺序渲染）。 */
    segments: DesktopOpsSegment[];
    totalSegments: number;
    totalCalls: number;
    totalFailed: number;
};

// 工具名 → 中文动作。两代执行器都覆盖：
//   Go 执行器（Observe / Act / Verify / Find / Batch…）与 Windows-MCP（Snapshot / Click…）。
// 认不出的工具回落成短工具名本身（不会因为缺表而消失）。
const TOOL_ACTION_LABELS: Record<string, string> = {
    Observe: '观察窗口界面',
    Act: '操作控件',
    Verify: '核对控件',
    Find: '查找控件',
    Batch: '批量执行',
    Snapshot: '查看窗口控件树',
    Screenshot: '截取屏幕画面',
    DisplayInventory: '查看显示器',
    Click: '点击',
    Type: '输入文字',
    Scroll: '滚动页面',
    Move: '移动鼠标',
    Shortcut: '按下组合键',
    Wait: '等待',
    WaitFor: '等待条件',
    Clipboard: '使用剪贴板',
    Scrape: '抓取页面正文',
    MultiSelect: '多选控件',
    MultiEdit: '批量编辑',
    App: '管理应用窗口',
    Notification: '发送系统通知',
    Process: '管理进程',
    PowerShell: '执行命令',
    FileSystem: '操作文件',
    Registry: '读写注册表',
    ControlStatus: '查询控制状态',
};

// 参数里的 action 取值 → 动词（Act / Find / Batch 的步都用它）。
const ACT_VERBS: Record<string, string> = {
    invoke: '调用',
    click: '点击',
    list: '列出',
    set_value: '设置值',
    get_value: '读取值',
    focus: '聚焦',
    select: '选择',
    toggle: '切换',
    expand: '展开',
    collapse: '收起',
    scroll: '滚动',
    move: '移动',
    type: '输入',
    press: '按键',
    drag: '拖拽',
    hover: '悬停',
    screenshot: '截图',
    snapshot: '快照',
    wait: '等待',
    verify: '校验',
    find: '查找',
    read: '读取',
    write: '写入',
};

function asText(value: any): string {
    return typeof value === 'string' ? value.trim() : (typeof value === 'number' ? String(value) : '');
}

function clip(text: string, max: number): string {
    const value = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    return value.length > max ? value.slice(0, max - 1) + '…' : value;
}

function safeArgs(raw: any): Record<string, any> {
    if (raw && typeof raw === 'object') return raw as Record<string, any>;
    if (typeof raw !== 'string' || !raw.trim()) return {};
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (e) {
        return {};
    }
}

function prettyArgs(raw: any): string {
    if (typeof raw === 'string' && raw.trim()) {
        try {
            return JSON.stringify(JSON.parse(raw), null, 2);
        } catch (e) {
            return raw;
        }
    }
    if (raw && typeof raw === 'object') {
        try {
            return JSON.stringify(raw, null, 2);
        } catch (e) {
            return '';
        }
    }
    return '';
}

function verbOf(action: any): string {
    const key = String(action || '').trim().toLowerCase();
    return ACT_VERBS[key] || '';
}

function coordinateText(loc: any): string {
    if (!Array.isArray(loc) || loc.length < 2) return '';
    const x = Number(loc[0]);
    const y = Number(loc[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return '';
    return '坐标 (' + Math.round(x) + ', ' + Math.round(y) + ')';
}

/**
 * 参数 → 一句人话（窗口名 · 动作 · 控件 · 坐标 …）。按工具都认得的字段拼，认不出的字段
 * 按 key=value 兜底——模型自定义的键也能看见，而不是整行只剩工具名。
 */
export function desktopCallDetail(args: Record<string, any> | null | undefined): string {
    const a = args || {};
    const parts: string[] = [];
    const window = asText(a.window) || asText(a.window_name) || asText(a.title);
    if (window) parts.push(clip(window, 42));
    const verb = verbOf(a.action);
    if (verb) parts.push(verb);
    const target = asText(a.query) || asText(a.name) || asText(a.label) || asText(a.ref) || asText(a.id);
    if (target) parts.push('「' + clip(target, 36) + '」');
    if (Array.isArray(a.actions)) {
        const steps = a.actions.map((step: any) => verbOf(step && step.action) || '操作');
        parts.push(a.actions.length + ' 步：' + clip(steps.join('、'), 56));
    }
    const text = asText(a.text) || asText(a.value);
    if (text) parts.push('「' + clip(text, 36) + '」');
    const key = asText(a.key) || asText(a.shortcut) || asText(a.keys);
    if (key) parts.push('按键 ' + clip(key, 24));
    const coord = coordinateText(a.loc) || coordinateText(a.point) || coordinateText(a.position);
    if (coord) parts.push(coord);
    const condition = asText(a.condition);
    if (condition) {
        const scope = asText(a.window_name);
        parts.push('条件 ' + clip(condition + (scope ? '（' + scope + '）' : ''), 48));
    }
    if (asText(a.path)) parts.push(clip(asText(a.path), 48));
    if (asText(a.command)) parts.push(clip(asText(a.command), 56));
    if (asText(a.url)) parts.push(clip(asText(a.url), 48));
    if (asText(a.intent)) parts.push('意图 ' + clip(asText(a.intent), 24));
    if (asText(a.display)) parts.push('显示器 ' + clip(asText(a.display), 12));
    if (parts.length) return parts.join(' · ');
    // 兜底：只拼标量，对象 / 数组在详情里看原文
    for (const [field, value] of Object.entries(a)) {
        if (value == null || typeof value === 'object') continue;
        const flat = asText(value);
        if (flat) parts.push(field + '=' + clip(flat, 24));
    }
    return parts.join(' · ');
}

function statusOf(raw: any): DesktopCallStatus {
    if (raw === 'error') return 'error';
    if (raw === 'running') return 'running';
    return 'done';
}

/** 一条桌面工具消息 → 一行操作记录。 */
export function describeDesktopCall(message: any): DesktopOpsCall {
    const rawName = String((message && message.name) || '');
    const tool = rawName.startsWith('mcp__windows__') ? rawName.slice('mcp__windows__'.length) : (rawName || '桌面操作');
    const args = safeArgs(message && message.arguments);
    return {
        ts: Number(message && message.ts) || 0,
        tool,
        action: TOOL_ACTION_LABELS[tool] || tool,
        detail: desktopCallDetail(args),
        rawArgs: prettyArgs(message && message.arguments),
        result: String((message && message.content) || ''),
        status: statusOf(message && message.status),
    };
}

function openSegment(list: DesktopOpsSegment[], ts: number, reason: string, implicit: boolean): DesktopOpsSegment {
    const previous = list.length ? list[list.length - 1] : null;
    // enter 之前上一段还没 exit：那是「没有正常退出」，不是还在控制
    if (previous && !previous.endedAt) previous.interrupted = true;
    const segment: DesktopOpsSegment = {
        seq: list.length + 1,
        startedAt: Number(ts) || 0,
        endedAt: 0,
        reason,
        live: false,
        interrupted: false,
        implicit,
        calls: [],
    };
    list.push(segment);
    return segment;
}

/**
 * 会话消息 → 桌面控制段（倒序）。
 * @param messages 会话消息数组（只读，不修改）
 * @param options.live 该会话此刻是否仍在控制模式（面板内存表）
 */
export function desktopOpsSegments(messages: any[] | null | undefined, options?: {live?: boolean}): DesktopOpsModel {
    const list = Array.isArray(messages) ? messages : [];
    const segments: DesktopOpsSegment[] = [];
    let current: DesktopOpsSegment | null = null;

    for (const message of list) {
        if (!message || message.role !== 'tool') continue;
        const name = String(message.name || '');
        const ts = Number(message.ts) || 0;
        if (name === 'windows_control_mode') {
            const args = safeArgs(message.arguments);
            const action = String(args.action || '').trim().toLowerCase();
            const failed = message.status === 'error';
            if (action === 'enter' && !failed) {
                current = openSegment(segments, ts, asText(args.reason), false);
            } else if (action === 'exit') {
                // 退出动作失败时上游可能仍停在控制模式：只有成功才收段，靠 live 兜底
                if (current && !failed) {
                    if (!current.endedAt) current.endedAt = ts;
                    current = null;
                }
            }
            continue;
        }
        if (!isDesktopToolName(name)) continue;
        if (!current) current = openSegment(segments, ts, '', true);
        current.calls.push(describeDesktopCall(message));
    }

    const last = segments.length ? segments[segments.length - 1] : null;
    if (last && !last.endedAt) {
        if (options && options.live) last.live = true;
        else last.interrupted = true;
    }

    let totalCalls = 0;
    let totalFailed = 0;
    for (const segment of segments) {
        totalCalls += segment.calls.length;
        for (const call of segment.calls) if (call.status === 'error') totalFailed++;
    }
    return {
        segments: segments.slice().reverse(),
        totalSegments: segments.length,
        totalCalls,
        totalFailed,
    };
}

/** epoch → HH:MM:SS（非法值给 —）。 */
export function opsClock(ts: number): string {
    const value = Number(ts) || 0;
    if (!value) return '—';
    const d = new Date(value);
    const pad = (n: number) => String(n).padStart(2, '0');
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

/** 时长 → 「6 分 38 秒」/「1 小时 2 分」/「12 秒」。 */
export function opsDuration(from: number, to: number): string {
    const start = Number(from) || 0;
    const end = Number(to) || 0;
    if (!start || !end || end < start) return '—';
    const total = Math.round((end - start) / 1000);
    if (total < 60) return total + ' 秒';
    const minutes = Math.floor(total / 60);
    if (minutes < 60) return minutes + ' 分 ' + (total % 60) + ' 秒';
    return Math.floor(minutes / 60) + ' 小时 ' + (minutes % 60) + ' 分';
}

/** 段状态 → 徽标文字。 */
export function segmentStatusLabel(segment: DesktopOpsSegment): string {
    if (segment.live) return '控制中';
    if (segment.interrupted) return '已中断';
    if (segment.endedAt) return '已退出';
    return '进行中';
}

/** 段头右侧的统计行。 */
export function segmentSummaryText(segment: DesktopOpsSegment): string {
    const failed = segment.calls.filter((call) => call.status === 'error').length;
    const bits = [segment.calls.length + ' 次操作'];
    if (failed) bits.push('失败 ' + failed);
    if (segment.implicit) bits.push('未声明进入');
    return bits.join(' · ');
}

/**
 * 「复制本段」输出的 Markdown：与视图里的行一一对应，翻译同一套口径。
 * 末尾保留失败行的首行结果——用户复制出去就是要知道哪一步出了什么事。
 */
export function segmentCopyText(segment: DesktopOpsSegment): string {
    const lines: string[] = [];
    const from = opsClock(segment.startedAt);
    const to = segment.live ? '进行中' : (segment.endedAt ? opsClock(segment.endedAt) : '—');
    const duration = opsDuration(segment.startedAt, segment.endedAt || Date.now());
    lines.push('### 桌面控制 · 第 ' + segment.seq + ' 段');
    lines.push(from + ' 进入 → ' + to + '（' + duration + '）');
    if (segment.reason) lines.push('原因：' + segment.reason);
    lines.push(segmentSummaryText(segment));
    lines.push('');
    for (const call of segment.calls) {
        const head = '- ' + opsClock(call.ts) + ' ' + call.action + (call.detail ? ' · ' + call.detail : '');
        if (call.status === 'error') {
            const reason = clip(String(call.result || '').split('\n')[0], 120);
            lines.push(head + ' 失败' + (reason ? '：' + reason : ''));
        } else {
            lines.push(head);
        }
    }
    return lines.join('\n');
}
