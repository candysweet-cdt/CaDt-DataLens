// bridge-cli-agent.ts：`datalens agent` 无头运行的前端半边——领任务、定会话落点、起一轮、
// 把终态回报给 Go 宿主。任务契约与退出码在 internal/agentcli 与 agent_cli.go。
//
// 会话落点有两种（P3 起）：默认是「新建一次性会话 → 跑完删除」；给了 --resume / --fork-session
// 就落到既有持久会话上（判定在 ai/session/ai-cli-session-target.ts），此时**跑完必须留着**——
// 用户点名续跑就是要这份记录继续长。
//
// 与 bridge-cli-convert.ts 的区别：转换模式在启动早期直接 return（不需要面板），无头运行
// 必须等 AI 面板就绪，所以它只「登记并异步推进」，不接管启动流程。
import {parseJson} from '../../core/json/json-safe.ts';

type AgentRequest = {
    version?: number;
    run_id?: string;
    prompt?: string;
    cwd?: string;
    permission?: string;
    timeout_secs?: number;
    tool_allowlist?: string[];
    profile?: string;
    model?: string;
    root_bounded?: boolean;
    /** --resume 原值（会话 id 或 'latest'）；空 = 全新一次性会话。 */
    resume?: string;
    /** --fork-session：先分叉再跑，源会话不动。 */
    fork?: boolean;
};

/** 无头续跑的失败类别 → 终态（Go 侧再映射退出码）。 */
type TargetFailure = {reason: string; message: string};

type TurnBaseline = {lastMid: string; lastFinishedAt: number};

type AgentRunBridge = {
    register(spec: unknown): boolean;
    unregister(sessionId: string): boolean;
    turnBaseline?(sessionId: string): TurnBaseline;
    turnState(sessionId: string, baseline?: TurnBaseline): {busy: boolean; status: string; answer: string; settled?: boolean};
};

type BridgeCliAgentDeps = {
    hasWails: boolean;
    backend: import('../../types/backend.d').Backend;
    aiPanel: any;
    initAIPanel(): void;
};

const POLL_MS = 400;
// 前端比宿主期限早收口，留出写终态与关窗的时间；Go 侧到点会自己按 timeout 退出。
const SAFETY_MARGIN_SECS = 3;

/** @param {BridgeCliAgentDeps} deps */
export function createBridgeCliAgent(deps: BridgeCliAgentDeps) {

    // 领任务：非 agent 模式（GetAgentRequest 返回空）时不留任何副作用。
    async function maybeRunAgentJob(): Promise<boolean> {
        if (!deps.hasWails || typeof deps.backend?.GetAgentRequest !== 'function') return false;
        let raw = '';
        try {
            raw = await deps.backend.GetAgentRequest();
        } catch {
            return false;
        }
        if (!raw) return false;
        const req = parseJson(raw, null) as AgentRequest | null;
        if (!req || typeof req !== 'object' || !req.run_id) {
            await report(String(req && req.run_id || ''), 'internal_error', '', '无头任务载荷无效');
            return true;
        }
        // 不 await：正常启动流程要继续跑完（面板装配、模型目录、会话读盘）。
        void runAgentJob(req);
        return true;
    }

    async function runAgentJob(req: AgentRequest): Promise<void> {
        const startedAt = Date.now();
        const runId = String(req.run_id || '');
        let sessionId = '';
        let guard: AgentRunBridge | null = null;
        // --resume / --fork-session 落到的会话是用户的持久记录，跑完不删（P3）。
        let keepSession = false;
        try {
            if (!deps.aiPanel) deps.initAIPanel();
            const panel = deps.aiPanel;
            if (panel?.whenReady) await panel.whenReady();
            guard = panel?.bridgeAgentRun || null;
            if (!guard || typeof panel?.bridgeCreateOrchestrationSession !== 'function') {
                throw Object.assign(new Error('当前构建缺少无头运行入口'), {agentStatus: 'internal_error'});
            }
            const resume = String(req.resume || '').trim();
            if (resume) {
                if (typeof panel.bridgeCliSessionTarget !== 'function') {
                    throw Object.assign(new Error('当前构建缺少无头续跑入口（bridgeCliSessionTarget）'),
                        {agentStatus: 'internal_error'});
                }
                const target = await panel.bridgeCliSessionTarget({
                    resume,
                    fork: req.fork === true,
                    workspace: String(req.cwd || ''),
                    runId,
                    permission: String(req.permission || 'read'),
                });
                if (!target || target.ok !== true) {
                    const failure = (target || {}) as TargetFailure;
                    throw Object.assign(new Error(failure.message || '无法落到要续跑的会话'),
                        {agentStatus: agentStatusFor(failure.reason)});
                }
                // 续跑与分叉的会话都留着（keep），一次性会话才走删除路径。
                keepSession = true;
                sessionId = String(target.sessionId || '');
                if (!sessionId) throw Object.assign(new Error('续跑目标解析异常：没有会话 id'), {agentStatus: 'internal_error'});
            } else {
                const created = await panel.bridgeCreateOrchestrationSession({
                    title: cliSessionTitle(runId),
                    scope: String(req.permission || 'read'),
                    workspace: String(req.cwd || ''),
                    ...modelRefOf(req),
                });
                sessionId = String(created && created.id || '');
                if (!sessionId) throw Object.assign(new Error('无法建立无头会话'), {agentStatus: 'internal_error'});
            }
            guard.register({
                runId,
                sessionId,
                root: String(req.cwd || ''),
                allowlist: Array.isArray(req.tool_allowlist) ? req.tool_allowlist : [],
                rootBounded: req.root_bounded !== false,
            });
            const started = await panel.bridgeOrchestrationStartTurn(sessionId, String(req.prompt || ''));
            // 起轮入口以结果对象表达「没起来」（busy / no_profile / over_budget …）：忽略它就会
            // 静默等到超时——无头形态没有面板可看，必须把原因如实报回去（曾实测过一次 fork 的
            // 回合因 busy 未起、却挂到 150 秒 timeout）。
            const startFailure = startFailureOf(started);
            if (startFailure) throw Object.assign(new Error(startFailure.message), {agentStatus: startFailure.status});
            // 起轮成功后读一次基线：之后「出现新的收口消息」与「忙闲下降沿」任一成立即收口。
            const baseline = typeof guard.turnBaseline === 'function' ? guard.turnBaseline(sessionId) : undefined;
            const answer = await waitForTurn(panel, guard, sessionId, deadlineMs(req), baseline);
            const modelRef = readModelRef(panel, sessionId);
            await report(runId, answer.status, answer.answer, answer.message, Date.now() - startedAt, modelRef);
        } catch (e: any) {
            const status = classify(e);
            await report(runId, status, '', String((e && e.message) || e), Date.now() - startedAt,
                readModelRef(deps.aiPanel, sessionId));
        } finally {
            if (guard && sessionId) guard.unregister(sessionId);
            if (!keepSession) {
                // 一次性会话用后即弃（编排的 discard 通道），不在用户的会话列表里留垃圾。
                try {
                    deps.aiPanel?.bridgeDiscardOrchestrationSession?.(sessionId);
                } catch {
                    // 忽略原因：清理失败不影响已回报的终态。
                }
                // discard 只摘面板注册表，**磁盘副本不会被它删**（实测 ai-sessions/<ws>/<id>/ 残留）。
                // 无头运行是「跑完即走」的形态，每次留一条会话既污染列表恢复路径也白占磁盘。
                try {
                    if (sessionId && typeof deps.backend?.AISessionDelete === 'function') {
                        await deps.backend.AISessionDelete(sessionId);
                    }
                } catch {
                    // 忽略原因：宿主可能已退出，此时删不掉由 Go 侧的过期清扫兜（agent_cli.go）。
                }
            }
        }
    }

    // 等回合收口：先等它真的忙起来（起轮有异步前置），再等它闲下来；到点未收口按 timeout。
    function waitForTurn(panel: any, guard: AgentRunBridge, sessionId: string, budgetMs: number, baseline?: TurnBaseline):
        Promise<{status: string; answer: string; message: string}> {
        return new Promise((resolve) => {
            const began = Date.now();
            let sawBusy = false;
            const tick = () => {
                const state = guard.turnState(sessionId, baseline);
                if (state.busy) sawBusy = true;
                // 收口判定：忙闲下降沿（旧口径）或「会话里出现了新的非流式助手消息」（持久事实）。
                // 后者不受轮询节奏影响——短回合不再被等成超时。
                const settled = !state.busy && (sawBusy || state.settled === true);
                if (settled) {
                    if (state.status === 'error') {
                        resolve({
                            status: 'run_error',
                            answer: '',
                            message: '回合以错误收口' + (state.answer ? '：' + state.answer : ''),
                        });
                        return;
                    }
                    resolve({status: 'ok', answer: state.answer, message: ''});
                    return;
                }
                if (!settled && Date.now() - began >= budgetMs) {
                    resolve({status: 'timeout', answer: '', message: '回合未在期限内收口'});
                    return;
                }
                setTimeout(tick, POLL_MS);
            };
            setTimeout(tick, POLL_MS);
        });
    }

    function deadlineMs(req: AgentRequest): number {
        const secs = Number(req.timeout_secs) || 120;
        return Math.max(5, secs - SAFETY_MARGIN_SECS) * 1000;
    }

    // classify 区分「模型配置不可用」与「回合失败」：两者退出码都是 3 / 1，调用方需要能分开。
    function classify(e: any): string {
        const declared = e && (e as {agentStatus?: string}).agentStatus;
        if (declared) return declared;
        const text = String((e && e.message) || e);
        return /模型|配置|账号|model|profile|api ?key/i.test(text) ? 'config_error' : 'run_error';
    }

    async function report(runId: string, status: string, answer: string, message: string, elapsedMs = 0, modelRef = ''): Promise<void> {
        if (!runId || typeof deps.backend?.FinishAgentRun !== 'function') return;
        try {
            await deps.backend.FinishAgentRun(JSON.stringify({
                run_id: runId,
                status,
                answer: answer || '',
                message: message || '',
                elapsed_ms: elapsedMs,
                model_ref: modelRef || '',
            }));
        } catch {
            // 忽略原因：宿主可能已按期限退出，此时再抛错只会污染调试台。
        }
    }

    return {maybeRunAgentJob};
}

// modelRefOf 把 --profile / --model 折成面板认识的模型引用（"账号|模型"，与 resolveModelRef 同源）。
// 解析不出来的 ref 会由 create() 抛错，终态归到 config_error，不在这里兜底猜测。
function modelRefOf(req: AgentRequest): {modelRef?: string} {
    const model = String(req.model || '').trim();
    const profile = String(req.profile || '').trim();
    if (model.includes('|')) return {modelRef: model};
    if (model && profile) return {modelRef: profile + '|' + model};
    if (model) return {modelRef: model};
    if (profile) return {modelRef: profile};
    return {};
}

// readModelRef 读实际生效的引用。面板的 sessionModelRef 返回的是 {account, entry} 对象，
// 不是字符串——直接塞进 JSON 会变成 "[object Object]"（实测踩到），这里统一折成 "账号|模型"。
function readModelRef(panel: any, sessionId: string): string {
    try {
        const ref = panel?.bridgeSessionModelRef?.(sessionId);
        if (!ref) return '';
        if (typeof ref === 'string') return ref;
        const account = typeof ref.account === 'string' ? ref.account : String(ref.account?.id || '');
        const entry = typeof ref.entry === 'string' ? ref.entry : String(ref.entry?.id || '');
        return entry ? account + '|' + entry : account;
    } catch {
        return '';
    }
}

// startFailureOf 把起轮结果翻成终态：起轮没起来时不能再等（等到的只会是 timeout）。
// busy 归 session_busy（人在场就能解）；缺配置/后端归 config_error；其余是回合层面的失败。
function startFailureOf(result: any): {status: string; message: string} | null {
    if (!result || result.ok !== false) return null;
    const reason = String(result.reason || 'unknown');
    const status = reason === 'busy'
        ? 'session_busy'
        : (reason === 'no_profile' || reason === 'no_backend' ? 'config_error' : 'run_error');
    const detail = String(result.message || '').trim();
    return {status, message: '回合未能开始（' + reason + '）' + (detail ? '：' + detail : '')};
}

// agentStatusFor 把落点失败类别翻成协议终态：
//   busy → session_busy（人在场就能解，脚本要能区分）；
//   load_failed → config_error（磁盘/后端问题）；
//   其余（not_found / wrong_workspace / too_wide）→ invalid_args（是调用方给的东西不可用）。
function agentStatusFor(reason: string): string {
    if (reason === 'busy') return 'session_busy';
    if (reason === 'load_failed') return 'config_error';
    return 'invalid_args';
}

// cliSessionTitle 让一次性会话可被识别与手工清理（run_id 已在 Go 侧日志里）。
function cliSessionTitle(runId: string): string {
    return 'CLI · ' + String(runId || '').slice(0, 12);
}
