// ai-approval-observe.ts：审批的观测面——内存审计环 + 「等用户拍板」提醒。
//
// 状态所有者：本模块的 audit 环。抽取理由（准入闸 1 的「可静态计数」证据）：
//   - 审计环 1 个写入口（log）、1 个读入口（snapshot）、1 条「上限 60 淘汰最旧」不变量；
//   - 60 秒催办有 3 条分支（前台且同会话 / 后台 / 已裁决），原先只能靠源码切片断言。
// 宿主不再持数组、不再持定时器，只留两个 hoisted 薄转发（端口在更早的字面量里按名取用，改成 const 会撞 TDZ）。

export type ApprovalObserveDeps = {
    /** 时间源（审计条目的 at）。测试注入假时钟。 */
    now: () => number;
    /** 操作留痕落盘（只有 allow / deny 才写）。 */
    logActivity: (action: any, target: any, detail: any, extra?: any) => void;
    /** 判定来源 → 留痕 actor（规则 / 分类器 / 完全权限 = ai，隔离守卫与内置默认 = system，用户拍板 = user）。 */
    actorOfSource: (source: any) => any;
    /** 判定后刷新权限设置视图。 */
    renderPermissionSettings: () => void;
    setSessionUnread: (session: any, status: any) => void;
    notifyDesktop: (options: any) => void;
    /** 软件是否真的在前台（异步：窗口焦点需要问运行时）。 */
    appForeground: () => Promise<any>;
    isOpen: () => boolean;
    currentSession: () => any;
    /** 设置里的「审批时通知」开关。 */
    notifyApproveEnabled: () => boolean;
    /** 定时器入口（测试注入假实现，避免真等 60 秒）。 */
    schedule: (fn: () => void, ms: number) => any;
};

/** 审计环容量：超出后淘汰最旧。 */
export const PERMISSION_AUDIT_LIMIT = 60;

export function createApprovalObserve(deps: ApprovalObserveDeps) {
    const audit: any[] = [];

    function log(kind: any, subject: any, decision: any, source: any, rule: any, extra?: any) {
        audit.push({
            at: deps.now(),
            kind,
            subject: String(subject || '').slice(0, 300),
            decision,
            source: source || '',
            rule: rule || '',
        });
        if (audit.length > PERMISSION_AUDIT_LIMIT) {
            audit.splice(0, audit.length - PERMISSION_AUDIT_LIMIT);
        }
        // 操作留痕：allow/deny 才是终局判定，ask 只是弹窗提示。actor 取判定来源——
        // 曾一律写死 user，留痕页把自动放行全显示成「用户批准」。
        if (decision === 'allow' || decision === 'deny') {
            deps.logActivity(decision === 'allow' ? 'ai.approve' : 'ai.deny', subject, {
                kind,
                rule: rule || undefined,
                ...(extra && typeof extra === 'object' ? extra : {}),
            }, {actor: deps.actorOfSource(source), source: source || 'ai'});
        }
        deps.renderPermissionSettings();
    }

    /** 审计环的只读视图（调用方不得修改）。 */
    function snapshot() {
        return audit;
    }

    // 等待用户拍板的统一提醒（读/写审批、命令审批、环境变量待填写共用）。只有「面板开着、
    // 停在这个会话、且软件在前台」才算人就在看；这些等待**都没有超时**，不提醒等于让这一轮
    // 挂在用户看不见的地方永不结束。
    function waiting(session: any, approval: any, title: any, body: any) {
        if (!session) return;
        deps.setSessionUnread(session, 'done');
        if (!deps.notifyApproveEnabled()) return;
        // 消息中心**一律**记一条（可事后查、点击跳转），弹不弹系统卡片由 notifyDesktop 的前台判断决定。
        // 别把「要不要记」也交给前台条件——那样人在前台看着面板时审批会一点痕迹都不留（实测漏过）。
        // 审批 / 待填写是「等用户拍板」不是错误：用 info 图标，别用 error 红叉。
        deps.notifyDesktop({kind: 'info', title, body, sessionId: session.id});
        deps.appForeground().then((active: any) => {
            if (active && deps.isOpen() && deps.currentSession() === session) return;
            deps.schedule(() => {
                if (approval && approval.state && approval.state !== 'pending') return;
                deps.notifyDesktop({
                    kind: 'info',
                    title: title + '（仍在等待）',
                    body: (session.title || '会话') + ' · 已等待超过 1 分钟，后台轮次被卡住',
                    sessionId: session.id,
                });
            }, 60000);
        });
    }

    return {log, snapshot, waiting};
}
