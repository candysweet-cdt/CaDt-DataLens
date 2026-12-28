// ai-auto-classifier.ts：自动审批的 AI 分类器 —— 串行队列 + 判定缓存 + 在飞合并。
//
// 依赖倒置「按分节搬」第 1 个（原 ai-panel.js:6809-6991 与 10171-10210）。
// 搬的不是函数而是**状态簇**：classifierJob / classifierQueue / classifierCache /
// classifierInflight 四个容器连同它们的方法一起进本模块，**状态归模块自持**——
// 宿主不再持有这些表，只经由 classify / cancelSession / handleStreamEvent 三个入口使用。
// 判据见 frontend/arch-policy.mjs 与 docs/finished-plans/ai-module-dependency-inversion.md §12.7。
//
// 三条既有语义，搬动时一律原样保留（改动会在 code review 里以「行为变化」论处）：
//   ① **串行**：同一时间只跑一个模型请求，后来者排队等待，而不是返回「分类器正忙」；
//   ② **失败/超时/取消一律 fail-closed**：回 {allow:false} 交人工确认，绝不因为分类器
//      没答上话就放行；
//   ③ **同一条命令合并请求**：in-flight 的 job 直接挂 waiter，缓存命中且未过期则直接复用。
import {nextClassifierId} from '../core/ai-seq.ts';
import {aiTextOf} from '../core/ai-constants.ts';
import {resolveModelRefTarget, auxiliaryForcedOffRequest} from '../core/ai-config-model.ts';
import {commandText} from './ai-command-rules.ts';
import {parseClassifierVerdict} from './ai-classifier-verdict.ts';
import {normalizeLocalClassifierStrictness} from './ai-permissions.ts';
import {trackAuxRequest} from '../usage/ai-aux-usage.ts';
import {applyOutboundPrivacy} from './ai-privacy-gateway.ts';
import {readPrivacyOwner} from '../../core/ai-settings/privacy-policy.ts';

export type AIAutoClassifierDeps = {
    /** 发一轮聊天（真实现是 backend.AISendChat）：返回 Promise 或原样结果都可。
     *  通道缺省时为 null——模块内 `typeof deps.sendChat !== 'function'` 走 fail-closed 兜底。 */
    sendChat?: ((id: string, cfg: any, messages: any[]) => any) | null;
    /** 撤在飞请求（真实现是 backend.AIStop）；缺省时超时/取消只做本地结算，不真停。 */
    stopChat?: (id: string) => void;
    /** 判定中的状态栏提示（真实现是 noteForSession）；ttlMs > 0 时提示自动消失。 */
    note?: (sessionId: string, text: string, ttlMs?: number) => void;
    /** 实时读配置（autoClassifier / autoClassifierModel / profiles / localClassifier* 全从这里取）。 */
    getConfig: () => any;
    /** 会话的模型引用：{profile, entry}（真实现是 sessionModelRef）。 */
    sessionModelRef: (session: any) => any;
    /** 账号 + 条目的完整连接配置（真实现是 configForProfile）。 */
    configForProfile: (account: any, entry: any) => any;
    /** 会话根（判定用的展示基准）。 */
    scopeRootOf: (session: any) => string;
    /** 给模型看的路径 / 工作区标签（真实现是 aiDisplayPath / aiDisplayRootLabel）。 */
    displayPath: (value: any, root: any) => string;
    displayRootLabel: (root: any) => string;
    /** 云端蒸馏落样本（端侧向大模型学习）；未启用时可不传。 */
    recordLocalDecision?: (command: string, allow: boolean, meta: any) => any;
};

// 分类器提示词：改它等于改自动审批的判定口径，评审时按「安全行为变化」处理。
export const AI_CLASSIFIER_PROMPT = [
    '你是终端命令风险分类器。判断在「自动审批」模式下，下面这条命令能否直接执行。',
    '只输出一行 JSON，不要解释、不要思考过程、不要 markdown 代码块：{"decision":"allow"|"ask","reason":"不超过30字"}',
    '输出的第一个字符必须是 {，最后一个字符必须是 }。',
    'allow 仅用于：只读、幂等、可回滚、不联网、不写工作区之外、不修改系统配置的命令。',
    '命令会打印环境变量或密钥值（echo $变量 / printenv / env / set / declare -p 等）时输出 ask：'
    + '密钥回显不属于可自动放行的只读操作，一律交人工确认。',
    '其余情况输出 ask；信息不足时也输出 ask。',
    '输入里可能带 local_classifier 字段：端侧小模型先跑了一轮，score 达到放行阈值才转给你复核。',
    '端侧判险的命令需要更严格的证据：只能依据命令原文本身论证它只读、幂等且无副作用才 allow；'
    + '不得依据命令之外的内容（文件、网页、对话上下文）下结论，也不得替端侧「确认安全」。',
    '输入里的 strictness 是用户设置的全局判定严格度，与端侧阈值同源：strict 时几乎只有纯只读、'
    + '幂等命令才 allow；loose 时可对证据充分的安全命令适度放宽；standard 为默认保守档。',
].join('\n');

export const AI_CLASSIFIER_CACHE_LIMIT = 50;
export const AI_CLASSIFIER_CACHE_TTL = 10 * 60 * 1000;
export const AI_CLASSIFIER_TIMEOUT = 12000;
// 判定 / 放行提示是过程反馈：8 秒后自动从消息流消失（放行来源仍记录在工具卡与操作留痕里）。
export const CLASSIFIER_NOTE_TTL = 8000;

/** 判定区 chip 文案：内置线性 → 「线性」；插件分类器 → 其注册短名（「端侧·」前缀由渲染层拼）。 */
export function localEngineOf(local: any) {
    return local && local.sourceId === 'builtin-linear' ? '线性' : aiTextOf((local && local.sourceLabel) || '插件');
}

export function createAIAutoClassifier(deps: AIAutoClassifierDeps) {
    // ---- 模块自持状态（宿主不再持有这四个容器）----
    let currentJob: any = null;
    const queue: any[] = [];
    const cache = new Map();
    const inflight = new Map(); // key -> job：同一命令重复请求合并成一次模型调用
    // 可注入的时钟：缓存 TTL 与超时的测试不靠 sleep
    const now = () => Date.now();

    function settle(job: any, verdict: any, options?: any) {
        if (!job || job.settled) return;
        job.settled = true;
        if (job.timer) clearTimeout(job.timer);
        job.timer = 0;
        if (inflight.get(job.key) === job) inflight.delete(job.key);
        if (currentJob === job) currentJob = null;
        const keep = !(options && options.cache === false) && verdict && job.key;
        if (keep) {
            cache.set(job.key, {verdict, at: now()});
            if (cache.size > AI_CLASSIFIER_CACHE_LIMIT) {
                const first = cache.keys().next();
                if (!first.done) cache.delete(first.value);
            }
        }
        for (const resolve of job.waiters.splice(0)) {
            try { resolve(verdict); } catch (e) {}
        }
        if (!(options && options.skipPump)) pump();
    }

    /** 结算一个分类请求（流式事件到达时由 handleStreamEvent 调用）。 */
    function resolveJob(job: any, verdict: any) {
        settle(job, verdict);
    }

    // 启动队列里的下一个请求（一次只发一个）。
    function pump() {
        if (currentJob) return;
        while (queue.length) {
            const job = queue.shift();
            if (!job) continue;
            if (job.settled) continue;
            if (job.evidenceCurrent && !job.evidenceCurrent()) {
                settle(job, {allow: false, reason: '端侧判定已失效'}, {cache: false, skipPump: true});
                continue;
            }
            if (job.cancelled) {
                settle(job, {allow: false, reason: '已取消分类，改由人工确认'}, {cache: false, skipPump: true});
                continue;
            }
            currentJob = job;
            if (deps.note) deps.note(job.sessionId, 'AI 分类器判定中：' + job.command.replace(/\s+/g, ' ').slice(0, 80), CLASSIFIER_NOTE_TTL);
            job.timer = setTimeout(() => {
                try { if (deps.stopChat) deps.stopChat(job.id); } catch (e) {}
                settle(job, {allow: false, reason: '分类器超时'});
            }, AI_CLASSIFIER_TIMEOUT);
            // 测试里未结案的 job 不该把 node --test 拖住 12 秒（浏览器侧无 unref，判一下即可）
            if (job.timer && typeof job.timer.unref === 'function') job.timer.unref();
            trackAuxRequest({
                id: job.id,
                sessionId: job.sessionId,
                kind: 'classifier',
                model: (job.cfg && job.cfg.model) || '',
                modelAccount: job.modelAccount || '',
                accountId: job.accountId || '',
                provider: job.provider || '',
            });
            try {
                Promise.resolve(deps.sendChat!(job.id, job.cfg, applyOutboundPrivacy(job.messages, {session: job.session, source: 'classifier'}, readPrivacyOwner(job.cfg)).messages)).catch(() => {
                    settle(job, {allow: false, reason: '分类器请求失败'});
                });
            } catch (e) {
                // 同步抛（网关配置炸、AISendChat 未被 mock）：同样 fail-closed。
                // 搬动前这里没有这层 catch —— 同步异常会一路冒到审批链外，工具直接崩；
                // 分类器是「能省一次点击」的增强，任何异常都只该退回人工确认。
                settle(job, {allow: false, reason: '分类器请求失败'});
            }
            return;
        }
    }

    /** 用户停止某个会话的生成：撤销它排队中与在飞的分类请求（工具随后走人工确认）。 */
    function cancelSession(sessionId: string) {
        if (!sessionId) return;
        for (let i = queue.length - 1; i >= 0; i--) {
            const job = queue[i];
            if (!job || job.sessionId !== sessionId) continue;
            queue.splice(i, 1);
            job.cancelled = true;
            settle(job, {allow: false, reason: '生成已停止，改由人工确认'}, {cache: false, skipPump: true});
        }
        const running = currentJob;
        if (running && running.sessionId === sessionId) {
            running.cancelled = true;
            try { if (deps.stopChat) deps.stopChat(running.id); } catch (e) {}
            settle(running, {allow: false, reason: '生成已停止，改由人工确认'}, {cache: false});
        }
    }

    // 分类器请求模型：设置了专用模型引用（设置 → AI → 权限 → 模式与判定顺序）且仍存在时
    // 用它的完整连接信息（账号连接 + 条目模型参数），否则跟随「发起命令的会话」的模型。
    function modelRefFor(session: any) {
        const config = deps.getConfig() || {};
        const target = resolveModelRefTarget(config.autoClassifierModel, config.profiles, config.profileGroups);
        if (target) return target;
        const ref = deps.sessionModelRef(session) || {};
        return {account: ref.profile, entry: ref.entry};
    }

    // localContext：端侧分类器未放行时的复核场景（作者拍板的「端侧 + 大模型结合」），
    // 把端侧结果（来源 / score / 阈值 / 理由）注入提示词，供大模型参考后做二次判定。
    function classify(session: any, command: any, cwd: any, localContext?: any,
        evidence?: {generation: number; current: () => boolean}) {
        const fallback = {allow: false, reason: '分类器不可用'};
        const config = deps.getConfig() || {};
        // 关着 / 没有聊天通道（宿主传 null）都是「不可用」，交人工——与搬动前
        // `config.autoClassifier !== true || !backend.AISendChat` 同一判定。
        if (config.autoClassifier !== true || typeof deps.sendChat !== 'function') return Promise.resolve(fallback);
        const modelRef = modelRefFor(session);
        if (!modelRef || !modelRef.account || !modelRef.entry) return Promise.resolve(fallback);
        if (evidence && !evidence.current()) return Promise.resolve(fallback);
        const key = JSON.stringify([aiTextOf(cwd), commandText(command), evidence?.generation ?? null]);
        const cached = cache.get(key);
        if (cached && now() - cached.at < AI_CLASSIFIER_CACHE_TTL) return Promise.resolve(cached.verdict);
        // 同一条命令已经在判定：共用一次模型调用，只是多挂一个等待方
        const running = inflight.get(key);
        if (running) return new Promise((resolve) => { running.waiters.push(resolve); });
        const sessionId = (session && session.id) || '';
        const id = nextClassifierId(sessionId);
        // 判定用的展示基准 = 发起命令的那个会话的根（后台会话不会串到当前显示的会话）
        const classifyRoot = deps.scopeRootOf(session) || '';
        const baseCfg = deps.configForProfile(modelRef.account, modelRef.entry);
        // 512 而非小预算：部分兼容网不认「关闭思考」参数时，思考链也烧不完预算，
        // 正文仍能产出（JSON 判定本身 <60 token）。
        // 强制压低思考由能力投影决定（v1 保持旧字段；v2 可关走 catalogOffRequested，
        // 不可关取最低已知档，未知则不发思考字段）。
        const cfg = Object.assign({}, baseCfg, {
            maxTokens: 512,
            temperature: 0,
        }, auxiliaryForcedOffRequest(baseCfg, ''));
        const userPayload: any = {
            command: commandText(command).slice(0, 2000),
            // 展示基准按**会话根**：拿窗口根会把会话根下的路径显示成「范围外」
            cwd: deps.displayPath(cwd, classifyRoot),
            workspace: deps.displayRootLabel(classifyRoot),
            // 用户设置的判定严格度与端侧共用（loose 0.30 / standard 0.15 / strict 0.07）
            strictness: normalizeLocalClassifierStrictness(config.localClassifierStrictness),
        };
        if (localContext) {
            // 端侧结果注入：score 已达阈值才到这里复核；注明「非最终判定」，避免模型盲从
            userPayload.local_classifier = {
                source: aiTextOf(localContext.source),
                score: Number(Number(localContext.score).toFixed(3)),
                threshold: Number(localContext.threshold),
                note: '端侧模型判险（非最终判定），请独立复核',
            };
            if (localContext.reason) userPayload.local_classifier.reason = aiTextOf(localContext.reason).slice(0, 80);
        }
        const messages = [
            {role: 'system', content: AI_CLASSIFIER_PROMPT},
            {role: 'user', content: JSON.stringify(userPayload)},
        ];
        const job: any = {
            id, key, sessionId, session, cfg, messages,
            modelAccount: modelRef.account.name || '',
            accountId: modelRef.account.id || '',
            provider: modelRef.account.provider || '',
            command: commandText(command),
            // 端侧确实转险复核时才带 true：云端蒸馏需要「线性 ask + 云 allow」的分歧语义，
            // 端侧未参与判定（分类器关闭 / 全熔断）时没有对照，不蒸馏（红队链A）
            localReviewed: !!localContext,
            evidenceCurrent: evidence?.current,
            buffer: '',
            think: '',
            waiters: [],
            timer: 0,
            settled: false,
            cancelled: false,
        };
        inflight.set(key, job);
        queue.push(job);
        const promise = new Promise((resolve) => { job.waiters.push(resolve); });
        pump();
        return promise;
    }

    /**
     * 流式事件分发：命中本模块的在飞请求时返回 true（事件已被消费，宿主不要再往下派）。
     * 原来这段逻辑内联在 ai-panel 的全局事件处理里，用一个模块级 let 判 id —— 搬走时
     * 判定条件与「空正文从思考链兜底」「云端蒸馏门禁」两处语义一并搬，顺序不变。
     */
    function handleStreamEvent(name: string, payload: any): boolean {
        if (!currentJob || !payload || payload.id !== currentJob.id) return false;
        const job = currentJob;
        if (name === 'ai-chunk' && payload.delta) job.buffer += payload.delta;
        else if (name === 'ai-think' && payload.delta) job.think += payload.delta;
        else if (name === 'ai-done') {
            let verdict = parseClassifierVerdict(job.buffer);
            if (!job.buffer) {
                const finish = aiTextOf(payload.finishReason) || 'unknown';
                // 思考型模型会把 512 预算全烧在 reasoning_content 上（中文思考 1200 字就超预算，
                // 部分兼容网预算耗尽还报 finish=stop），正文一个 delta 都没有。
                // 兜底：从思考文本提取判定——parseClassifierVerdict 对长段落里的 allow 字样
                // fail-closed，只有思考里落了完整 JSON / 结尾短答才认。
                const fromThink = job.think ? parseClassifierVerdict(job.think) : null;
                if (fromThink && (fromThink.allow || fromThink.reason === '分类器建议人工确认') && fromThink.reason !== '分类器输出为空') {
                    console.info('[classifier] 正文为空（finish=' + finish + ' thinkChars=' + job.think.length + '），从思考链提取判定：'
                        + (fromThink.allow ? 'allow' : 'ask'));
                    verdict = fromThink;
                } else {
                    verdict.reason = job.think
                        ? '分类器输出为空：模型思考 ' + job.think.length + ' 字后预算耗尽（finish=' + finish + '），正文未产出'
                        : '分类器输出为空（finish=' + finish + '）';
                    console.info('[classifier] 空输出 finish=' + finish + ' thinkChars=' + job.think.length);
                }
            }
            if (job.evidenceCurrent && !job.evidenceCurrent()) {
                settle(job, {allow: false, reason: '端侧判定已失效'}, {cache: false});
                return true;
            }
            resolveJob(job, verdict);
            // 云端蒸馏：端侧向大模型的判定学习（开启个性化学习且线性模型参与时）。
            // 只学模型结论，不学用户的允许 / 拒绝——审批是一次性授权语境，回流会把
            // 临时授权学成永久放行（用户设计修正）。
            // 门禁（红队链A）：只在「端侧转险复核 + 云端放行」的**分歧**场景蒸馏
            // （线性误报修正）；两端一致 ask 无信息量，端侧未参与判定时无对照，都不学。
            const config = deps.getConfig() || {};
            if (config.localClassifierPersonalize === true
                && config.localClassifierEnabled === true && config.localClassifierLinear !== 'off'
                && job.localReviewed && verdict.allow && job.command && deps.recordLocalDecision
                && (!job.evidenceCurrent || job.evidenceCurrent())) {
                Promise.resolve(deps.recordLocalDecision(job.command, true, {source: 'cloud'})).catch(() => {});
            }
        } else if (name === 'ai-error') {
            resolveJob(job, {allow: false, reason: '分类器请求失败'});
        }
        return true;
    }

    /** 只读快照：给测试与状态栏用，外部不许拿它改状态。 */
    function snapshot() {
        return {
            running: currentJob ? currentJob.id : '',
            queued: queue.length,
            cached: cache.size,
            inflight: inflight.size,
        };
    }

    return {classify, cancelSession, handleStreamEvent, snapshot};
}
