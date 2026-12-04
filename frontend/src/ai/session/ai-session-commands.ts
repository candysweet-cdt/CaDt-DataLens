// ai-session-commands.ts：会话的命令面（改名 / 改分组）。
//
// 2026-12-03 架构评估提交 1（原 ai-panel.js:16111-16158，46 行）。
//
// 为什么先拆这两个：它们是**唯一一处「目标会话选择规则」的实体**——
// 「显式 id > 调用者自己的会话 > 面板当前查看」。后面所有会话命令（新建 / 切换 /
// 编排挂接）都要复用这条规则，先把它钉进一个有测试的模块，比继续留在闭包里安全。
//
// 语义（改动按「行为变化」评审）：
//   · 后台会话 A 调 `rename()` 省略 id 时改的是 **A 自己**，不是用户正在看的 B。
//     这正是 ai-panel 里 `currentSession()` 只能当兜底、不能当首选的原因；
//   · 显式传了不存在的 id 必须报错，不许静默回落到当前会话（那会改错对象）；
//   · 改名是**异步**（要先补懒加载会话的正文），分组是**同步**（立即落盘并返回）
//     ——这个异步/同步的差别是对外契约，别「顺手统一」。
import type {AIUiPort} from '../core/ai-ui-port.ts';
import type {AISessionSwitchResult} from './ai-session-navigation.ts';

/** 会话对象（值类型暂标 any：会话模型在 session-list-model.ts 与 store 之间尚未收口）。 */
type SessionLike = any;

/** 切换桥给内部调用方（搜索定位）的判别结果：本次操作是否真的在本窗口打开了目标。 */
export type AISessionBridgeSwitchDetail = {
    outcome: AISessionSwitchResult['outcome'];
    id: string;
    title: string;
    reason?: string;
};

/** 一句话说明改名的标题上限；与面板里的旧实现一致，改这里等于改对外契约。 */
export const AI_SESSION_TITLE_MAX = 60;

export type AISessionCommandsDeps = {
    /** 宿主界面重绘出口（D 类共享端口，见 core/ai-ui-port.ts）：本模块只用 renderSessionList。 */
    ui: AIUiPort;
    /** 全部会话（含未水合的桩）。 */
    sessionList: () => SessionLike[];
    /** 面板当前查看的会话（**兜底**，不是首选）。 */
    currentSession: () => SessionLike | null;
    /** 同一工作区里已有的分组名（排除目标自身；用于同名归一）。 */
    existingGroupsOf: (target: SessionLike) => string[];
    /** 补懒加载会话的正文；成功返回 true。 */
    loadSession: (target: SessionLike) => Promise<boolean>;
    /**
     * 把标题写进会话对象（窄写口，不负责落盘）。
     * 叫 writeTitle 而不是 setTitle：`set*` 会被 deps-shape 的渲染回调棘轮当成 UI 写口，
     * 而它写的是会话数据——名字要能自证语义。
     */
    writeTitle: (target: SessionLike, title: string) => void;
    /** 落盘会话表。 */
    persist: () => void;
    /** 排一次对话日志写入（改名后 md 日志要跟上）。 */
    logSave: (target: SessionLike) => void;
    /** 分组名归一（复用 resolveSessionGroupName 的既有口径）。 */
    resolveGroupName: (value: unknown, existing: string[]) => string;
    /** 应用分组（groupsMod.setSessionGroup(target, value, 'ai')：内含「值相同不改」+ 落盘 + 留痕）。 */
    applyGroup: (target: SessionLike, value: string) => void;
    /**
     * 切到某个会话（真实现是宿主的 `switchSession(id, 'bridge')` → navigation.switchTo）。
     * 可选：缺了就是「会话桥不可用」，与原来的 `typeof switchSession !== 'function'` 同义。
     * 返回判别结果；旧桩只返回 void 时按「已落到当前会话」兼容。
     */
    switchTo?: (id: string) => Promise<AISessionSwitchResult | void>;
};

/**
 * 目标会话解析——**这是「改哪一个会话」的唯一实现**。
 *
 * 优先级：显式 id > 调用者自己的会话 > 面板当前查看的会话。
 * 不传 id 时优先改调用者自己：用户已切到别的会话时，后台会话改自己的东西
 * 不会误改前台（currentSession() 只是最后兜底）。
 */
function pickTarget(
    deps: AISessionCommandsDeps,
    id: unknown,
    callerSessionId: unknown,
    missingWhat: string,
) {
    const wanted = String(id || '').trim();
    const caller = String(callerSessionId || '').trim();
    const target = wanted
        ? deps.sessionList().find((s) => s && s.id === wanted)
        : (caller ? deps.sessionList().find((s) => s && s.id === caller) : null) || deps.currentSession();
    if (!target) {
        // 显式 id 找不到时说「找不到」，省略 id 时说「没有可改的」——两种原因不同，
        // 文案要能让人看出是「传错了」还是「现在没得改」
        throw new Error(wanted ? '找不到会话：' + wanted : '当前没有可' + missingWhat + '的会话');
    }
    return target;
}

export function createAISessionCommands(deps: AISessionCommandsDeps) {
    /**
     * 改会话标题。**异步**：懒加载会话要先补正文——改名后的 logSave 会把 md 日志写盘，
     * 不能把没读完的历史当成空内容写出去（同 switchSession / exportSession 的护栏）。
     *
     * 副作用顺序是契约：写标题 → 落盘 → 刷列表 → 排日志。
     */
    async function rename(id?: unknown, title?: unknown, callerSessionId?: unknown) {
        const target = pickTarget(deps, id, callerSessionId, '重命名');
        if (target._stub && !(await deps.loadSession(target))) {
            throw new Error('会话正文读取失败：' + (target._loadError || '未知原因'));
        }
        const next = String(title || '').trim();
        if (!next) throw new Error('会话名称不能为空');
        const trimmed = next.slice(0, AI_SESSION_TITLE_MAX);
        deps.writeTitle(target, trimmed);
        deps.persist();
        deps.ui.renderSessionList();
        deps.logSave(target);
        return {id: target.id, title: target.title};
    }

    /**
     * 改会话的自定义分组。**同步**返回（分组没有正文依赖，也不需要等落盘回调）。
     * 空 group = 移出分组；同名（大小写 / 空白近似）归一到工作区已有分组。
     */
    function setGroup(id?: unknown, group?: unknown, callerSessionId?: unknown) {
        const target = pickTarget(deps, id, callerSessionId, '改分组');
        const next = deps.resolveGroupName(group, deps.existingGroupsOf(target));
        deps.applyGroup(target, next);
        return {id: target.id, title: target.title, group: target.group || ''};
    }

    /**
     * 切到指定会话的**判别结果**：内部调用方（全局搜索定位）据此判定「本次操作是否真的
     * 在本窗口打开了目标」。补水统一交给 navigation；这里只把结果收敛成 {outcome,id,title}。
     *
     * 与 rename / setGroup 不同，这里**没有**「调用者自己」的兜底：切会话一定要点名，
     * 省略 id 就按空串交给下面的 switchSession（它自己会决定软切换 / 重定向）。
     */
    async function switchToDetailed(id?: unknown): Promise<AISessionBridgeSwitchDetail> {
        if (typeof deps.switchTo !== 'function') throw new Error('会话桥不可用');
        const wanted = String(id || '');
        const raw = await deps.switchTo(wanted) as AISessionSwitchResult | undefined;
        const outcome = raw && typeof raw === 'object' ? raw.outcome : 'local';
        // 实际落点优先取导航提交的对象；外窗 / 未完成时才回读当前视图（本地选择没变）。
        const landed = raw && 'session' in raw ? raw.session : deps.currentSession();
        const reason = raw && 'reason' in raw ? String(raw.reason || '') : '';
        return {outcome, id: landed ? String(landed.id) : '', title: landed ? String(landed.title || '') : '', reason};
    }

    /**
     * 面板对外 `bridgeSwitchSession` 的实现。保持兼容形状 `{id, title} | null`
     * 与「补水失败抛错」的既有异常：调用方（shell/session-restore.ts）靠 `res.id !== 请求的 id`
     * 判 mismatch，跨窗回执必须按**实际落点**校验。
     */
    async function switchTo(id?: unknown) {
        const detail = await switchToDetailed(id);
        if (detail.outcome === 'hydrate') throw new Error('会话正文读取失败：' + (detail.reason || '未知原因'));
        return detail.id ? {id: detail.id, title: detail.title} : null;
    }

    return {rename, setGroup, switchTo, switchToDetailed};
}
