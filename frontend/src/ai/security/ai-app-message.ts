// 应用消息的通用元数据与图标：AI 面板里的「应用消息」卡片由任何功能复用，
// 调用方只需给 {kind, label, icon?, content}，不必自己拼消息结构或图标。
import {ICONS} from '../../core/icons.ts';

// kind -> 默认图标；未登记或未知 kind 一律回落到 info。

export const APP_MESSAGE_ICONS: Record<string, string> = {
    git: 'git',
    schedule: 'clock',
    browser: 'camera',
    app: 'camera',
    // read_image 读取的本地图片：同一张「应用消息」卡片，图标用图片，页脚走消息正文
    'read-image': 'image',
    // read_video 读取的本地视频：同一张卡片形态，图标用播放键
    'read-video': 'play',
    notice: 'info',
    update: 'refresh',
    plugin: 'agents',
    error: 'warn',
    // 子代理结算通知（完成 / 失败）与子代理提问：同一张卡片形态，图标区分「汇报」与「要你拍板」
    subagent: 'agents',
    'subagent-ask': 'bell',
    // 会话间投递（共享信箱）与支线对话带回。
    // session = 其他会话的模型消息（参考信息）；session-user = 用户本人投递/广播（用户指令）——
    // 两者在接收方语义完全相反，卡片页脚文案也跟着分开。
    session: 'bell',
    'session-user': 'bell',
    sidechat: 'bookmark',
    // 后台命令作业退出 / AI 终端会话退出的唤醒通知：与子代理通知同一张卡片形态
    bgjob: 'terminal',
    bgterm: 'terminal',
    // 计划批准：应用代替用户按下「执行计划」，内部指令不该显示成用户胶囊
    plan: 'compass',
    // 工作区防护告警：预警图标（应用在检测到大批文件消失时插队投递给运行中的会话）
    wipeguard: 'warn',
    // 中断回合续跑（进程被强杀后点「继续回合」）：应用代发起的续跑指令，不显示成用户胶囊
    interrupted: 'refresh',
    // 非阻塞提问的回答 / 不回答：应用投递的提问回答卡片，图标与提问卡一致
    'ask-answer': 'question',
    // 完全权限子代理警告：预警图标（显式派 full 档子代理时提醒主代理）
    'scope-warning': 'warn',
    // 无限轮次子代理的里程碑提醒：时钟图标（每 200 轮提醒一次「还在跑」）
    'subagent-round': 'clock',
    // 桌面控制急停 / 执行器停止：应用代发的停止通知（警告图标）
    'desktop-emergency': 'warn',
    'continuous-goal': 'compass',
};

/** 会话 id 的宽松白名单：只允许常见 id 字符，杜绝把整段正文/标题当 id 灌进跳转或提示词。 */
export function normalizeSourceSessionId(raw: unknown): string {
    const id = String(raw == null ? '' : raw).trim();
    if (!id || id.length > 128) return '';
    return /^[A-Za-z0-9_.:-]+$/.test(id) ? id : '';
}

/** 应用消息的投递来源（会话间投递的 sender；只保留身份与来源标记，不存任意对象）。 */
export type AppMessageSender = {id: string; title: string; byUser?: boolean};

export function normalizeAppSender(raw: unknown): AppMessageSender | null {
    if (!raw || typeof raw !== 'object') return null;
    const src = raw as Record<string, unknown>;
    const id = normalizeSourceSessionId(src.id);
    if (!id) return null;
    const title = String(src.title == null ? '' : src.title).replace(/\s+/g, ' ').trim().slice(0, 80);
    const out: AppMessageSender = {id, title};
    if (src.byUser === true) out.byUser = true;
    return out;
}

export type NormalizedAppMessage = {
    kind: string;
    label: string;
    icon: string;
    sender?: AppMessageSender;
    parts?: {kind: string; length: number}[];
};

export function normalizeAppMessage(raw: unknown): NormalizedAppMessage {
    const app =  (raw && typeof raw === 'object' ? raw : {}) as (Record<string, unknown>);
    const kind = String(app.kind == null ? '' : app.kind).trim().slice(0, 32);
    const label = String(app.label == null ? '' : app.label).trim().slice(0, 80);
    const icon = String(app.icon == null ? '' : app.icon).trim().slice(0, 32);
    const out: NormalizedAppMessage = {kind, label: label || '应用消息', icon};
    // 投递来源随卡片落盘（会话消息 / 用户消息），渲染层据此把来源做成可点跳回的入口；
    // 非法 / 缺 id（广播、外部 harness）不保留，旧消息由 appMessageSource 从正文前缀回退解析。
    const sender = normalizeAppSender(app.sender);
    if (sender) out.sender = sender;
    // 合并信箱消息只记录各段类别与长度，不复制正文。旧会话无此字段时整批保留。
    if (Array.isArray(app.parts) && app.parts.length && app.parts.length <= 32 &&
        app.parts.every(p => p && typeof p.kind === 'string' && Number.isSafeInteger(p.length) && p.length > 0)) {
        out.parts = app.parts.map(p => ({kind: p.kind.slice(0, 32), length: p.length}));
    }
    return out;
}

export type AppMessageSource = {id: string; title: string; byUser: boolean};

// 应用消息卡片上的「来源会话」：只认会话投递两类（session / session-user）。
// 优先 app.sender（新消息），旧消息按正文前缀 / 标签回退解析（前缀与 detectAppMessage 同源约定）。
export function appMessageSource(app: unknown, content: unknown): AppMessageSource | null {
    const meta = (app && typeof app === 'object' ? app : {}) as Record<string, unknown>;
    const kind = String(meta.kind == null ? '' : meta.kind).trim();
    if (kind !== 'session' && kind !== 'session-user') return null;
    const sender = normalizeAppSender(meta.sender);
    if (sender) return {id: sender.id, title: sender.title, byUser: !!sender.byUser};
    const text = String(content == null ? '' : content);
    // 旧消息正文头：［会话消息 · 会话 <id>「标题」］ / ［用户消息 · 会话 <id>「标题」］
    const byContent = text.match(/^［(?:会话消息|用户消息) · (?:会话 )?([^「］]+?)(?:「([^」]*)」)?］/);
    if (byContent) {
        const id = normalizeSourceSessionId(byContent[1]);
        if (id) return {id, title: (byContent[2] || '').trim().slice(0, 80), byUser: kind === 'session-user'};
    }
    // 旧消息标签：会话消息 · <id>「标题」
    const label = String(meta.label == null ? '' : meta.label);
    const byLabel = label.match(/^(?:会话消息|用户消息) · ([^\s「]+?)(?:「([^」]*)」)?$/);
    if (byLabel) {
        const id = normalizeSourceSessionId(byLabel[1]);
        if (id) return {id, title: (byLabel[2] || '').trim().slice(0, 80), byUser: kind === 'session-user'};
    }
    return null;
}

export function appMessageIcon(app: { icon?: unknown; kind?: unknown; } | null | undefined): string {
    const custom = String((app && app.icon) || '').trim();
    if (custom && ICONS[custom]) return custom;
    return APP_MESSAGE_ICONS[String((app && app.kind) || '').trim()] || 'info';
}

// 旧会话没有 app 元数据时，按注入指令的固定前缀识别应用消息。
// 子代理通知 / 提问的卡片由「会话消息化」注入（docs/finished-plans/session-messaging.md §4.6），
// 前缀是它们唯一的归属依据：重放旧会话时也要能正确归类，所以 prefix 与 buildSettlementNotice 同源约定。
export function detectAppMessage(content: unknown): { kind: string; label: string; icon: string; } | null {
    const text = String(content || '').trim();
    // 计划批准（「执行计划」按钮）：应用代发的固定指令。旧会话没有 app 元数据，
    // 按定稿文案前缀认回来，否则历史里继续显示成用户胶囊。前缀只取「计划已批准，请立即按」
    // 这段两代文案（「按上面的计划…」/「按你通过 submit_plan 提交的计划…」）共有的头——
    // 排队重发路径（dispatchQueuedItem）不透传 app 元数据，也要靠它认回。
    if (/^计划已批准，请立即按/.test(text)) {
        return {kind: 'plan', label: '计划已批准', icon: ''};
    }
    // 中断回合续跑（进程被强杀后点「继续回合」）：应用代发的续跑指令，旧会话没有 app 元数据，
    // 按定稿文案前缀认回，否则历史里继续显示成用户胶囊。
    if (/^持续目标尚未提交完成。请从已保存的进度继续/.test(text)) {
        return {kind: 'continuous-goal', label: '持续模式 · 继续目标', icon: 'compass'};
    }
    if (/^（上一回合因应用被强制退出而中断/.test(text)) {
        return {kind: 'interrupted', label: '中断续跑', icon: ''};
    }
    // 非阻塞提问的回答 / 不回答：前缀与 chat/ai-ask-steer.ts 的 formatAsyncAnswerText /
    // formatAsyncDeclineText 同源约定（改名或改文案要同步这里，否则旧会话重放归不了类）。
    if (/^（回答你之前发出的提问）/.test(text)) {
        return {kind: 'ask-answer', label: '提问回答', icon: ''};
    }
    if (/^用户对你之前发出的提问选择不回答/.test(text)) {
        return {kind: 'ask-answer', label: '提问回答 · 不回答', icon: ''};
    }
    const git = text.match(/^［Git 快捷操作 · ([^］]+)］/);
    if (git) return {kind: 'git', label: 'Git 快捷操作 · ' + git[1].trim(), icon: ''};
    // 维护文件大纲快捷操作（ai-outline.js 提示词前缀）：排队重发路径靠前缀认回，
    // 否则退化成用户胶囊。kind 用独立 outline，图标由 UI 显式传 book-plus。
    if (/^［快捷操作 · 维护文件大纲］/.test(text)) {
        return {kind: 'outline', label: '快捷操作 · 维护文件大纲', icon: 'book-plus'};
    }
    const scheduled = text.match(/^\[定时任务 · ([^\]]+)\]/);
    if (scheduled) return {kind: 'schedule', label: '定时任务 · ' + scheduled[1].trim(), icon: ''};
    if (/^\[浏览器截图（browser_screenshot 工具自动附加）\]/.test(text)) {
        return {kind: 'browser', label: '浏览器截图', icon: 'camera'};
    }
    // 工作区防护告警（wipe-guard）：前缀与 ai-panel 的 wipeguardNotifyForWorkspace 同源约定
    if (/^［工作区防护］/.test(text)) {
        return {kind: 'wipeguard', label: '工作区防护 · 大面积文件消失', icon: 'warn'};
    }
    // 兼容旧会话中已落盘的子代理权限警告，新派单只在界面提示。
    if (/^［子代理权限警告］/.test(text)) {
        return {kind: 'scope-warning', label: '子代理权限警告', icon: 'warn'};
    }
    // 桌面控制急停 / 执行器停止通知：前缀与 ai-desktop-emergency.ts 同源约定
    const desktopEmergency = text.match(/^［桌面控制 · ([^］]+)］/);
    if (desktopEmergency) return {kind: 'desktop-emergency', label: '桌面控制 · ' + desktopEmergency[1].trim(), icon: 'warn'};
    // 定时任务把会话抬到 full 的提醒：前缀与 ai-schedule.js 的 runScheduledTurn 同源约定
    if (/^［定时任务权限提醒］/.test(text)) {
        return {kind: 'scope-warning', label: '定时任务 · 完全权限提醒', icon: 'warn'};
    }
    // 兼容旧版无限轮次子代理提醒。
    const roundWarn = text.match(/^［子代理轮次提醒 · ([^］]+)］/);
    if (roundWarn) return {kind: 'subagent-round', label: '子代理轮次提醒 · ' + roundWarn[1].trim(), icon: ''};
    const ask = text.match(/^［子代理提问 · ([^］]+)］/);
    if (ask) return {kind: 'subagent-ask', label: '子代理提问 · ' + ask[1].trim(), icon: ''};
    const settled = text.match(/^［子代理通知 · ([^］]+)］/);
    if (settled) return {kind: 'subagent', label: '子代理通知 · ' + settled[1].trim(), icon: ''};
    const side = text.match(/^［支线结论 · ([^］]+)］/);
    if (side) return {kind: 'sidechat', label: '支线结论 · ' + side[1].trim(), icon: ''};
    // 后台命令作业 / AI 终端退出的唤醒通知：prefix 与 buildBgJobExitNotice / buildTerminalExitNotice 同源约定
    const bgJob = text.match(/^［后台命令 · ([^］]+)］/);
    if (bgJob) return {kind: 'bgjob', label: '后台命令 · ' + bgJob[1].trim(), icon: ''};
    const bgTerm = text.match(/^［后台终端 · ([^］]+)］/);
    if (bgTerm) return {kind: 'bgterm', label: '后台终端 · ' + bgTerm[1].trim(), icon: ''};
    // 用户本人投递（面板里自己写的内容）：是用户指令，与模型投递的「参考信息」区分开
    const userSend = text.match(/^［用户消息 · (?:会话 )?([^］]+)］/);
    if (userSend) return {kind: 'session-user', label: '用户消息 · ' + userSend[1].trim(), icon: ''};
    if (/^［用户消息 · 来自用户］/.test(text)) return {kind: 'session-user', label: '用户消息 · 来自用户', icon: ''};
    if (/^［系统通知 · 来自用户］/.test(text)) return {kind: 'session-user', label: '系统通知 · 来自用户', icon: ''};
    // 模型投递（session_send）：身份以会话 id 为准，标题只是补充
    const session = text.match(/^［会话消息 · (?:会话 )?([^］]+)］/);
    if (session) return {kind: 'session', label: '会话消息 · ' + session[1].trim(), icon: ''};
    return null;
}

// 哪些应用消息卡片的正文适合当 Markdown 渲染：结论型（子代理结算 / 提问、支线结论）。
// 指令型（git / 定时任务 / 计划批准 / 会话投递 / 工作区防护等）保持原文——「查看指令」
// 的用途是核对实际发给模型的字节，渲染会吃掉 ### / ** / 反引号这些标记符号。
const MARKDOWN_APP_KINDS = new Set(['subagent', 'subagent-ask', 'sidechat']);
// 子代理结论按设计不截断，超长时退回原文，避免展开一次跑超长 markdown 拖慢面板。
export const APP_MSG_MD_MAX_CHARS = 12000;
export function appMessageMarkdownEligible(kind: string | null | undefined, content: unknown): boolean {
    if (!MARKDOWN_APP_KINDS.has(String(kind || ''))) return false;
    return String(content == null ? '' : content).length <= APP_MSG_MD_MAX_CHARS;
}
