// shell/app-action-session-activity.ts：app_control 会话统计（面板专有，宿主侧确定性拒绝）
// 与操作记录 / 补丁审阅动作（main.js 拆分 MB7f）。
// get_session_stats / get_usage_stats / get_permissions / compact_session / get_health 五个
// 只读/状态动作必须由 AI 面板在会话上下文里执行，宿主侧一律 throw；get_activity / get_patch /
// patch_set_root / patch_repreview 四个是宿主可直接执行的读取与预检。
type AnyFn = (...args: any[]) => any;
type AppSessionActivityDeps = {
    backend: () => any;
    appActionResolveDoc: AnyFn; refreshPatchView: AnyFn; patchViewContext: AnyFn;
    patchViewSnapshot: AnyFn; setPatchTargetRoot: AnyFn; repreviewPatchView: AnyFn;
};

export function createAppSessionActivityActions(deps: AppSessionActivityDeps): Record<string, (p: any, ctx: any) => any> {
    return {
        get_session_stats: (p, ctx) => {
            // 会话统计要读面板内存里的会话对象与上下文估算（含跨会话的锚点保存/还原），
            // 只有 AI 面板能算；这里确定性拒绝，避免别的宿主返回「看起来像 0」的假数据。
            throw new Error('get_session_stats 只能由 AI 面板在当前会话内发起');
        },
        get_usage_stats: (p, ctx) => {
            // 与 get_session_stats 同批：只读、由面板统一转发（口径与空态文案在
            // session/ai-session-insight.js），面板外调用确定性拒绝，避免出现两套文案。
            throw new Error('get_usage_stats 只能由 AI 面板在当前会话内发起');
        },
        get_permissions: (p, ctx) => {
            // 权限概览要读会话对象 + 项目规则 + 现场探针（decidePermission / 能力表），
            // 只有面板能算；面板外调用确定性拒绝。
            throw new Error('get_permissions 只能由 AI 面板在当前会话内发起');
        },
        compact_session: (p, ctx) => {
            // 压缩必须由面板登记到会话对象并在轮末执行（要 session + 审批通道 + 全局单例状态），
            // 面板外调用确定性拒绝，避免出现「另一条压缩通道」绕过审批与 oneShot。
            throw new Error('compact_session 只能由 AI 面板在当前会话内发起');
        },
        get_health: (p, ctx) => {
            // 自检要读会话运行时状态（流 / 队列 / 待批准 / 桌面控制会话开关），只有面板有；
            // 面板外确定性拒绝，避免出现「另一份看起来像真的」健康报告。
            throw new Error('get_health 只能由 AI 面板在当前会话内发起');
        },
        get_activity: async (p, ctx) => {
            // 操作留痕只读查询：帮用户回忆「刚才做了什么」与排障。
            if (!deps.backend().ActivityRead) throw new Error('当前版本不支持操作记录');
            const query = {
                limit: Math.min(500, Math.max(1, Math.round(Number(p.limit) || 50))),
                sinceTs: Number(p.sinceTs) || 0,
                beforeTs: Number(p.beforeTs) || 0,
                actions: Array.isArray(p.actions) ? p.actions.filter((a: any) => typeof a === 'string' && a) : [],
                actor: String(p.actor || ''),
                keyword: String(p.keyword || ''),
            };
            let parsed;
            try {
                parsed = JSON.parse(await deps.backend().ActivityRead(JSON.stringify(query)));
            } catch (e: any) {
                throw new Error('操作记录读取失败：' + ((e && e.message) || e));
            }
            const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
            if (!entries.length) {
                return '最近没有匹配的操作记录（功能开关在 设置 → 操作记录；仅记录操作摘要，不记录内容）';
            }
            const lines = entries.map((entry: any) => {
                const time = new Date(entry.ts || 0).toLocaleTimeString();
                const target = entry.target ? ' → ' + entry.target : '';
                const detail = entry.detail && Object.keys(entry.detail).length ? ' ' + JSON.stringify(entry.detail) : '';
                return '[' + time + '] ' + (entry.actor || '?') + '/' + (entry.source || '?') + ' ' +
                    (entry.action || '?') + target + detail;
            });
            return lines.join('\n') + (parsed.truncated ? '\n（结果超出上限被截断；可用 limit / sinceTs / keyword 缩小范围）' : '');
        },
        get_patch: async (p, ctx) => {
            const doc = deps.appActionResolveDoc(p.target);
            if (!doc) throw new Error('找不到文档：' + (p.target == null ? 'active' : p.target));
            if (!(doc.format && doc.format.patch)) throw new Error('目标标签不是 .patch / .diff：' + (doc.path || doc.name));
            if (!doc.patchState || !doc.patchState.plan) {
                await deps.refreshPatchView(doc, deps.patchViewContext());
            }
            const snap = deps.patchViewSnapshot(doc);
            if (snap) return snap;
            const err = doc.patchState && doc.patchState.error;
            if (err) throw new Error(err);
            return {loaded: false, name: doc.name, path: doc.path || ''};
        },
        patch_set_root: (p, ctx) => {
            const doc = deps.appActionResolveDoc(p.target);
            if (!doc) throw new Error('找不到文档：' + (p.target == null ? 'active' : p.target));
            if (!(doc.format && doc.format.patch)) throw new Error('目标标签不是 .patch / .diff：' + (doc.path || doc.name));
            if (doc.patchReview) throw new Error('只读审阅文档不支持设置目标目录');
            return deps.setPatchTargetRoot(doc, deps.patchViewContext(), p.root);
        },
        patch_repreview: (p, ctx) => {
            const doc = deps.appActionResolveDoc(p.target);
            if (!doc) throw new Error('找不到文档：' + (p.target == null ? 'active' : p.target));
            if (!(doc.format && doc.format.patch)) throw new Error('目标标签不是 .patch / .diff：' + (doc.path || doc.name));
            if (doc.patchReview) throw new Error('只读审阅文档不做预检');
            return deps.repreviewPatchView(doc, deps.patchViewContext(), {ignoreWhitespace: p.ignoreWhitespace, allowOffset: p.allowOffset});
        },
    };
}
