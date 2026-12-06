// plugin-task-runtime.ts：插件任务/进度/后台作业/工作区初始化器/工作流的宿主调度运行时。
// 纯逻辑 + 显式依赖注入（定时器与通知经 deps 注入，可单测），不 import 任何 UI 域。
// 注册表只负责「登记 + 校验」，这里负责「执行 + 调度 + 失败隔离 + 生命周期撤销」。
import {cronNextAfter} from '../../core/cron-next.ts';
import {
    getTaskProviders, getProgressReporters, getBackgroundJobs, getWorkspaceInitializers,
} from '../registries/plugin-task-providers.ts';
import {getWorkflows, topoSteps} from '../registries/plugin-workflows.ts';
import {PLUGIN_CTX_ORIGINS, pluginCtxBase} from '../context/plugin-ctx.ts';

type Rec = Record<string, any>;

export type TaskRuntimeDeps = {
    /** 用户可见提示（可选；失败与完成走它） */
    flash?: (msg: string, error?: boolean) => void;
    /** 消息中心留痕（可选） */
    notify?: (msg: {kind: string; title: string; body: string}) => void;
    /** 当前工作区（每次现取） */
    workspace?: () => string;
    /** 定时器注入（测试可替换）：返回 id，clear 用 */
    setInterval?: (fn: () => void, ms: number) => any;
    clearInterval?: (id: any) => void;
    /** 单调时钟（测试可替换） */
    now?: () => number;
    /** 事件订阅注入（测试可替换；缺省用 window.addEventListener） */
    addEventListener?: (target: any, name: string, fn: () => void) => void;
};

type JobTimer = {id: any; cron?: string; lastMinute?: number};

/**
 * 构造一个任务运行时实例。调用方（组合根）持有唯一实例，插件重载时调 dispose() 清定时器。
 */
export function createPluginTaskRuntime(deps: TaskRuntimeDeps = {}) {
    const jobs = new Map<string, JobTimer>();
    const setIntervalFn = typeof deps.setInterval === 'function' ? deps.setInterval : (fn: () => void, ms: number) => setInterval(fn, ms);
    const clearIntervalFn = typeof deps.clearInterval === 'function' ? deps.clearInterval : (id: any) => clearInterval(id);
    const nowFn = typeof deps.now === 'function' ? deps.now : () => Date.now();
    const workspaceOf = () => String((deps.workspace && deps.workspace()) || '');

    function ctxFor(rec: Rec): Rec {
        return pluginCtxBase({
            pluginId: rec.pluginId,
            pluginName: rec.pluginName,
            workspace: workspaceOf(),
            origin: PLUGIN_CTX_ORIGINS.command,
        });
    }

    function fail(label: string, e: any) {
        const msg = label + '：' + String((e && (e as Error).message) || e);
        if (deps.flash) deps.flash(msg, true);
        if (deps.notify) deps.notify({kind: 'error', title: '插件任务失败', body: msg});
    }

    /** 启动一个任务提供者（start(ctx, input) → Promise<结果>）。 */
    async function startTask(providerId: string, input?: any): Promise<any> {
        const rec = getTaskProviders().find((p) => p.key === providerId || p.id === providerId);
        if (!rec || typeof rec.start !== 'function') throw new Error('任务提供者不存在：' + providerId);
        try {
            return await rec.start({...ctxFor(rec), ...(input || {})});
        } catch (e) {
            fail('任务 ' + rec.label, e);
            return null;
        }
    }

    /** 查询任务状态（status(ctx) → 任意进度形状）。 */
    async function taskStatus(providerId: string): Promise<any> {
        const rec = getTaskProviders().find((p) => p.key === providerId || p.id === providerId);
        if (!rec || typeof rec.status !== 'function') return null;
        try { return await rec.status(ctxFor(rec)); } catch (e) { fail('任务状态 ' + rec.label, e); return null; }
    }

    /** 取消任务（cancel(ctx)）。 */
    async function cancelTask(providerId: string): Promise<any> {
        const rec = getTaskProviders().find((p) => p.key === providerId || p.id === providerId);
        if (!rec || typeof rec.cancel !== 'function') return null;
        try { return await rec.cancel(ctxFor(rec)); } catch (e) { fail('取消任务 ' + rec.label, e); return null; }
    }

    /** 求值某一步进度报告器（progress(ctx) → 0..1 或任意展示值）。 */
    async function reportProgress(reporterId: string): Promise<any> {
        const rec = getProgressReporters().find((p) => p.key === reporterId || p.id === reporterId);
        if (!rec || typeof rec.progress !== 'function') return null;
        try { return await rec.progress(ctxFor(rec)); } catch (e) { return null; }
    }

    /** 后台作业调度：cron 按分钟扫，intervalMs 用 setInterval；重复调用同一 id 幂等。 */
    function scheduleJobs(): void {
        for (const rec of getBackgroundJobs()) {
            if (jobs.has(rec.key)) continue;
            const run = () => {
                Promise.resolve()
                    .then(() => rec.run(ctxFor(rec)))
                    .catch((e: any) => fail('后台作业 ' + rec.label, e));
            };
            if (rec.cron) {
                const id = setIntervalFn(() => {
                    const now = new Date(nowFn());
                    const minute = Math.floor(now.getTime() / 60000);
                    const timer = jobs.get(rec.key);
                    if (timer && timer.lastMinute === minute) return;
                    if (timer) timer.lastMinute = minute;
                    // cronNextAfter 用于校验表达式合法性；非法表达式不跑
                    if (!cronNextAfter(String(rec.cron), new Date(now.getTime() - 60000))) return;
                    run();
                }, 30000);
                jobs.set(rec.key, {id, cron: String(rec.cron)});
            } else if (rec.intervalMs > 0) {
                const id = setIntervalFn(run, Math.max(1000, Number(rec.intervalMs)));
                jobs.set(rec.key, {id});
            }
        }
    }

    /** 工作区打开后触发初始化器（when(ctx) 可选判定，initialize(ctx) 执行）。 */
    async function runWorkspaceInitializers(ws: string): Promise<void> {
        for (const rec of getWorkspaceInitializers()) {
            const ctx = pluginCtxBase({
                pluginId: rec.pluginId, pluginName: rec.pluginName,
                workspace: String(ws || ''), origin: PLUGIN_CTX_ORIGINS.workspace,
            });
            try {
                if (rec.when && !(await rec.when(ctx))) continue;
                await rec.initialize(ctx);
            } catch (e) {
                fail('工作区初始化 ' + rec.label, e);
            }
        }
    }

    /**
     * 执行工作流：按 topoSteps 顺序跑每步 run(ctx, outputs)；单步失败中止后续（留痕），
     * 返回 {stepId: result} 映射。进度报告器由调用方按 stepId 查询（reportProgress）。
     */
    async function runWorkflow(workflowId: string, input?: any): Promise<Rec> {
        const rec = getWorkflows().find((w) => w.key === workflowId || w.id === workflowId);
        if (!rec) throw new Error('工作流不存在：' + workflowId);
        const outputs: Rec = {};
        for (const step of topoSteps(rec)) {
            const ctx = {...ctxFor(rec), ...(input || {})};
            try {
                outputs[step.id] = await step.run(ctx, {...outputs});
            } catch (e) {
                fail('工作流 ' + rec.label + ' · ' + step.label, e);
                return outputs;
            }
        }
        return outputs;
    }

    /** 插件重载 / 退出时清掉所有后台作业定时器。 */
    function dispose(): void {
        for (const timer of jobs.values()) {
            // 定时器可能已被浏览器回收（页面卸载），清不掉无需处理
            try { clearIntervalFn(timer.id); } catch (e) {}
        }
        jobs.clear();
    }

    /**
     * 安装插件重载订阅：每次 loadPlugins 完成（含首次）后重排后台作业。
     * 重载会清注册表，旧定时器必须先 dispose 再按新注册表重建（否则残留 + 新作业漏调度）。
     * addEventListener 经 deps 注入以便单测；未注入时静默跳过（调用方仍可手动 scheduleJobs）。
     */
    function install(): void {
        const add = deps.addEventListener || ((target: any, name: any, fn: any) => {
            if (target && typeof target.addEventListener === 'function') target.addEventListener(name, fn);
        });
        add(typeof window !== 'undefined' ? window : null, 'cadt-plugins-loaded', () => {
            dispose();
            scheduleJobs();
        });
        scheduleJobs();
    }

    return {
        startTask, taskStatus, cancelTask, reportProgress,
        scheduleJobs, runWorkspaceInitializers, runWorkflow, dispose, install,
        get scheduledCount() { return jobs.size; },
    };
}
