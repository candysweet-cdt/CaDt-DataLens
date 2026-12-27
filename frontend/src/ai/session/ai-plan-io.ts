// 计划文件的定位、落盘与打开（B41）。
//
// 计划是「应用内务文件」：批准时才写到 `.cadt/plan/<会话>.md`，未批准时只在内存里预览。
// 这条链原先散在 ai-panel.js 的三个函数里（openPlan / planFileTarget / writePlanFile），
// 只能靠源码切片断言「路径怎么拼、写失败怎么报」。搬出来后可以用假后端跑：
//   · 会话自己记的工作区优先（用户换过工作区也不该把旧计划写到新目录）；
//   · 文件被删过要按同一份内容补写，但被「计划清理」打过墓碑的不许复活；
//   · SaveFileAtomic 优先，老宿主退回 SaveFile；两者都没有时返回 false 而不是抛。
//
// 纯函数（PLAN_DIR_REL / planFileRelPath / planFileBody）仍在 core/ai-plan-file.ts；
// 这里只做 IO 与分支，不复制任何格式逻辑。

import {PLAN_DIR_REL, planFileBody, planFileRelPath} from '../core/ai-plan-file.ts';
import {aiTextOf} from '../core/ai-constants.ts';
import {visualDisabled} from './ai-session-visual-mode.ts';

export type AIPlanIoDeps = {
    /** 会话查询（打开计划时的兜底目标）。 */
    sessions: {current: () => any};
    /** 路径能力：会话根 / 拼接 / 归一。 */
    paths: {
        projectRoot: (session: any) => string;
        join: (root: string, rel: string) => string;
        normalize: (path: string) => string;
        /** Resolves the host workspace data root (.cadt directory) when available. */
        dataRoot?: (session: any) => Promise<string>;
    };
    /** 计划清理（墓碑）：被清除的计划两个分支都拦。 */
    cleanup: {
        blocksOpen: (clearedAt: any, plan: any) => boolean;
        clearedAt: (sessionId: string) => Promise<any>;
    };
    /** 后端文件能力；未注入的能力用 null 表示（模块据此降级，不抛）。 */
    io: {
        ensureDir: ((dir: string) => Promise<any>) | null;
        save: ((abs: string, body: string) => Promise<any>) | null;
        stat: ((abs: string) => Promise<any>) | null;
    };
    open: {
        file: (abs: string) => void;
        /** 虚拟只读标签页（未批准的计划）：宿主不支持时为 null。 */
        virtualDoc: ((name: string, text: string, opts: any) => void) | null;
    };
    ui: {
        flash: (text: string, isError?: boolean) => void;
        fileChanged: (abs: string) => void;
    };
    persist: {sessions: () => void};
};

export type AIPlanIo = {
    targetOf: (sessionOverride?: any) => any;
    write: (target: any) => Promise<boolean>;
    open: (sessionOverride?: any) => Promise<boolean>;
    /** 批准「执行计划」时落盘并置 approved；返回是否真的成功（false = 仍是 pending，可重试）。 */
    writeForApproval: (session: any) => Promise<boolean>;
};

export function createAIPlanIo(deps: AIPlanIoDeps): AIPlanIo {
    function targetOf(sessionOverride?: any): any {
        const session = sessionOverride || deps.sessions.current();
        const plan = session && session.activePlan;
        if (!plan || !String(plan.markdown || '').trim()) return null;
        // 根优先取会话记下的工作区：用户后来换了工作区也不会把旧计划写到新目录去；会话根为空时才回落会话的项目根。
        const root = aiTextOf(session.workspace) || deps.paths.projectRoot(session);
        if (!root) return null;
        const rel = planFileRelPath(session.id || '');
        return {
            rel,
            abs: deps.paths.normalize(deps.paths.join(root, rel)),
            dir: deps.paths.normalize(deps.paths.join(root, PLAN_DIR_REL)),
            body: planFileBody(plan.markdown, {ts: plan.ts, title: session.title || ''}),
        };
    }

    async function resolvedTargetOf(sessionOverride?: any): Promise<any> {
        const target = targetOf(sessionOverride);
        if (!target || !deps.paths.dataRoot) return target;
        const session = sessionOverride || deps.sessions.current();
        const dataRoot = await deps.paths.dataRoot(session);
        if (!dataRoot) return target;
        const dir = deps.paths.normalize(deps.paths.join(dataRoot, 'plan'));
        const name = target.rel.split('/').pop();
        return {...target, dir, abs: deps.paths.normalize(deps.paths.join(dir, name))};
    }

    // 走 SaveFileAtomic（同目录临时文件 + 原子替换），视图里正在预览计划时也不会读到半截正文；
    // 老宿主没有该绑定就退回 SaveFile。缺绑定返回 false——调用方据此提示「未批准生效」，不许静默吞。
    function write(target: any): Promise<boolean> {
        const {ensureDir, save} = deps.io;
        if (!target || !ensureDir || !save) return Promise.resolve(false);
        return Promise.resolve()
            .then(() => ensureDir(target.dir))
            .then(() => save(target.abs, target.body))
            .then(() => {
                deps.ui.fileChanged(target.abs);
                return true;
            });
    }

    // 已批准 → 打开真文件（文件被删过则按同一份内容补写）；未批准 → 虚拟只读标签页预览。
    async function open(sessionOverride?: any): Promise<boolean> {
        const session = sessionOverride || deps.sessions.current();
        const plan = session && session.activePlan;
        if (!plan || !String(plan.markdown || '').trim()) {
            deps.ui.flash('当前没有可查看的计划', true);
            return false;
        }
        // 计划文件已被「计划文件清理」删过（墓碑时间不早于计划 ts）：两个分支都拦——
        // 不再补写文件，也不拿内存里的旧内容做预览。
        if (deps.cleanup.blocksOpen(await deps.cleanup.clearedAt(session.id), plan)) {
            deps.ui.flash('该计划已被清除（需要继续请重新提交计划）', true);
            return false;
        }
        if (plan.status === 'approved') {
            const target = await resolvedTargetOf(session);
            if (target) {
                try {
                    const stat = deps.io.stat ? await deps.io.stat(target.abs).catch(() => null) : null;
                    if (!stat || !stat.exists) {
                        // 补写正文：与批准时落盘同一份内容（路径被删 / 上次写失败）。
                        // 补写失败时**不许**再打开路径——文件不存在，打开只会得到一次空操作或系统报错，
                        // 而调用方会以为计划打开了（B44 修：原先忽略了这个返回值）。
                        if (!await write(target)) {
                            deps.ui.flash('计划文件不存在且无法补写（请检查工作区目录是否可写）', true);
                            return false;
                        }
                    }
                } catch (e: any) {
                    deps.ui.flash('计划文件写入失败：' + ((e && e.message) || e), true);
                    return false;
                }
                deps.open.file(target.abs);
                return true;
            }
        }
        if (!deps.open.virtualDoc) {
            deps.ui.flash('当前版本不支持计划预览', true);
            return false;
        }
        // 标题通常自带「计划：」前缀，直接用，避免「计划 · 计划：…」的重复观感
        // planVisualOff：来源会话禁用配图时，计划预览不把可视化围栏渲染成卡片（与 AI 回答同口径）
        deps.open.virtualDoc((plan.title || '计划') + '.md', plan.markdown, {
            readOnlyFixed: true, viewKind: 'plan', planVisualOff: visualDisabled(session),
        });
        return true;
    }

    // 批准「执行计划」时才落盘：写会话固定路径并把 activePlan 置为 approved；落盘失败（后端不可用 /
    // 目录创建失败）保持 pending 并明确报错——绝不静默吞掉，否则审批卡消失而执行指令又没发出，
    // 用户看到的就是「点了没反应」。返回布尔：调用方据此决定要不要把计划交给执行入口。
    async function writeForApproval(session: any): Promise<boolean> {
        if (!session || !session.activePlan || session.activePlan.status !== 'pending') {
            // 没有待批准的计划：不拦（可能已被别的路径批准过）
            return true;
        }
        const target = await resolvedTargetOf(session);
        if (!target) {
            deps.ui.flash('计划落盘失败：当前会话没有可用的工作区目录', true);
            return false;
        }
        let ok = false;
        try {
            ok = await write(target) === true;
        } catch (e: any) {
            deps.ui.flash('计划文件写入失败：' + ((e && e.message) || e), true);
        }
        if (!ok) {
            deps.ui.flash('计划文件写入失败（未批准生效），可重试或手动保存到 ' + target.rel, true);
            return false;
        }
        session.activePlan.status = 'approved';
        session.activePlan.fileRel = target.rel;
        deps.persist.sessions();
        return true;
    }

    return {targetOf, write, open, writeForApproval};
}
