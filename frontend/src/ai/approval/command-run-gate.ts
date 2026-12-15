// command-run-gate.ts：命令审批判定链（run_command / terminal 的执行前闸门）。
//
// 架构评估提交 3（原 ai-panel.js:5883-6084，202 行）。这段是**安全路径**：它决定一条命令是直接执行、
// 还是必须弹审批卡、还是被项目规则直接拒绝。
//
// 三层顺序不可调换（改顺序等于改安全语义）：
//   ① 静态判定（`decidePermission`，纯函数）：项目规则 deny 一票否决 → 只读 / 会话规则 / 命令族 / Git 快捷豁免 → 否则 classify；
//   ② 端侧分类器（离线）：**脚本档只拦不放**——PowerShell 安全样本极少、别名追不全，端侧判「安全」不能作为放行依据
//      （放行只由 AI 分类器做，它读得懂别名）；
//   ③ 远程 AI 分类器 / 转人工（fail-closed：远程未启用就直接转人工）。
//
// 环境变量泄漏（引用 env_list 里存过的变量名）并入 dangerous 通道，端侧与 AI 分类器均无权放行。
//
// 判定全部用 ai/security 的纯函数（可穷举测试），本模块只负责编排与副作用：通知胶囊、审计日志、审批卡、结果落盘。
// 所以本文件的测试用**真**判定链、只桩副作用。
import {
    analyzeDangerousCommand,
    analyzeEnvValueExposure,
    analyzeReadOnlyCommand,
    commandFamilySignature,
    commandText,
    gitFlowSafeCommand,
    shellScriptPolicy,
} from '../security/ai-command-rules.ts';
import {decidePermission} from '../security/ai-permissions.ts';
import {CLASSIFIER_NOTE_TTL, localEngineOf} from '../security/ai-auto-classifier.ts';

type SessionLike = any;
type ToolMessageLike = any;

export type AICommandGateDeps = {
    /** 判定胶囊按会话归属投递（后台会话在跑命令时，别的会话不该冒出它的提示）；ttlMs > 0 时提示自动消失。 */
    note: (sessionId: string, text: string, ttlMs?: number) => void;
    scopeOf: (session: SessionLike) => string;
    scopeRootOf: (session: SessionLike) => string;
    ensureProjectRules: (session?: SessionLike) => Promise<any>;
    managedEnvVarNames: () => Promise<string[]>;
    matchCommandApproval: (session: SessionLike, command: string, cwd: string) => any;
    gitFlowTokenFor: (sessionId: string) => any;
    /** 是否开启远程 AI 分类器（config.autoClassifier，**函数**读：配置对象会被整体替换）。 */
    autoClassifier: () => boolean;
    logPermission: (...args: any[]) => void;
    persistApprovalMutation: (session: SessionLike, toolMessage: ToolMessageLike) => void;
    refreshToolWrap: (session: SessionLike, toolMessage: ToolMessageLike) => void;
    /** 端侧分类器（linear + 插件，保守合并取 max）；未启用返回 null。 */
    classifyLocal: (command: string, ctx: {cwd: string; toolName: string; sessionId: string; workspace: string}) => Promise<any>;
    getSemanticReadiness?: () => {generation?: number};
    /** 本机有效性信息仅用于缓存隔离与撤回过期结论，不随远程请求发送。 */
    classifyRemote: (session: SessionLike, command: string, cwd: string, hint?: any, evidence?: {generation: number; current: () => boolean}) => Promise<{allow: boolean; reason?: string}>;
    markAutoApproved: (
        session: SessionLike, toolMessage: ToolMessageLike, command: string, cwd: string,
        toolName: string, source: string, note: string, shell: string,
    ) => void;
    requestApproval: (session: SessionLike, toolMessage: ToolMessageLike, info: any) => Promise<any>;
};

export type AICommandGate = {
    /** 返回 {approved: true} 或 {approved: false, denied?: true, rule?, cancelled?}。 */
    approve: (
        session: SessionLike, toolMessage: ToolMessageLike, command: string,
        cwd: string, toolName: string, shell: string,
    ) => Promise<any>;
};

// ===== 命令运行闸（createAICommandGate / approve：命令执行前的审批判定） =====
export function createAICommandGate(deps: AICommandGateDeps): AICommandGate {
    async function approve(session: SessionLike, toolMessage: ToolMessageLike, command: string, cwd: string, toolName: string, shell: string): Promise<any> {
        // 判定胶囊一律按会话归属投递：后台会话在跑命令时，别的会话不该冒出它的放行/转人工提示。
        const note = (text: string) => deps.note(session && session.id, text, CLASSIFIER_NOTE_TTL);
        const scope = deps.scopeOf(session);
        const rules = await deps.ensureProjectRules(session);
        // 显式 shell（pwsh / powershell / cmd）：命令是那个 shell 的脚本，argv 级分析看不见内容。与「解释器 + 内联代码」
        // 同口径：只读判定作废、不套会话与命令族授权、不走 Git 快捷豁免，否则等于用一个新参数换来更松的审批。
        // 危险与否先由脚本特征表判（命中即单次确认），没命中才交分类器——且端侧分类器对脚本档只拦不放（见下方 classify 分支）。
        const shellPolicy = shellScriptPolicy(shell, command);
        const readOnly = !shellPolicy.script && analyzeReadOnlyCommand(command).readOnly;
        const dangerBase = shellPolicy.script
            ? (shellPolicy.danger || {dangerous: false, ruleId: '', label: ''})
            : analyzeDangerousCommand(command);
        // 作者拍板：命令引用 env_list 存储的变量名或整表 dump 环境变量时
        // 强制人工审批——并入 dangerous 通道，decidePermission 在会话/项目授权与分类器
        // 之前直接 ask singleUse，端侧与 AI 分类器均无权放行；没存在软件里的变量走正常流程。
        // 脚本档同样适用（规则本身已覆盖 $env:NAME / Env: NAME 写法）：脚本里 echo 密钥一样要拦。
        const envLeak = analyzeEnvValueExposure(command, await deps.managedEnvVarNames());
        const danger = dangerBase.dangerous ? dangerBase : envLeak;
        const sessionRule = shellPolicy.script ? null : deps.matchCommandApproval(session, command, cwd);
        const family = shellPolicy.script ? '' : commandFamilySignature(command);
        // Git 快捷操作一次性窄豁免：令牌有效 + 命令静态安全（危险检测与项目规则已在上方判定）。
        // 显式排除 terminal 通道——它走同一审批链但 cwd 实参是「终端 <id>」而非路径，
        // 不能依赖「cwd 不是路径」这一偶然事实挡住豁免。
        const gitToken = deps.gitFlowTokenFor(session && session.id);
        const gitFlowSafe = !shellPolicy.script && toolName !== 'terminal' && !!(gitToken && gitFlowSafeCommand(command, gitToken.root, cwd));
        const decision = decidePermission({
            scope: scope as any,
            kind: 'command',
            rules,
            subject: command,
            sessionAllow: !!sessionRule,
            familyAuto: !!family,
            readOnly,
            dangerous: danger.dangerous,
            classifierEnabled: deps.autoClassifier() === true,
            gitFlowSafe,
        });
        if (decision.decision !== 'classify') {
            deps.logPermission('command', command, decision.decision, decision.source, decision.rule);
        }
        if (decision.decision === 'deny') {
            toolMessage.approval = {
                state: 'denied',
                kind: 'command',
                tool: toolName || 'run_command',
                command,
                cwd,
                denyRule: decision.rule,
            };
            toolMessage.status = 'done';
            toolMessage.content = '项目权限规则禁止执行该命令';
            deps.persistApprovalMutation(session, toolMessage);
            deps.refreshToolWrap(session, toolMessage);
            return {approved: false, denied: true, rule: decision.rule};
        }
        if (decision.decision === 'classify') {
            // 端侧分类器先行（线性与语义插件同时生效、保守合并取 max）：离线毫秒级，产出危险概率，
            // 按严格度阈值统一判 allow/ask。无可用分类器（未启用/加载失败/全部熔断）→ 回退远程。
            const local = await deps.classifyLocal(command, {
                cwd,
                toolName: toolName || 'run_command',
                sessionId: (session && session.id) || '',
                // 插件分类器的 ctx 也走基座：workspace 与会话同源（同技能 / 认知 / 记忆）
                workspace: deps.scopeRootOf(session) || '',
            });
            // 无可用证据不是低分。必须在读取 score、远程复核或写入学习依据之前回到单次人工。
            // 静态 deny / 既有用户规则已在前面裁定；不给本次缺票伪造层间分歧或永久授权。
            const generation = local?.semanticGeneration;
            const evidence = generation == null ? undefined : {generation, current: () => {
                try { return deps.getSemanticReadiness?.()?.generation === generation; }
                catch { return false; }
            }};
            const manual = (reason: string) => {
                const explanation = String(reason || '端侧分类器无法完整判定').slice(0, 160);
                deps.logPermission('command', command, 'ask', 'local-classifier', explanation);
                note('端侧分类器需人工复核：' + explanation);
                return deps.requestApproval(session, toolMessage, {
                    command, cwd, shell, tool: toolName || 'run_command',
                    source: 'local-classifier', askSource: 'local-classifier',
                    manualRequired: true, singleUse: true, classifyNote: explanation,
                });
            };
            const changed = '语义分类器已重载，本次判定失效';
            if (local?.manualRequired === true) return manual(local.reason);
            if (evidence && !evidence.current()) return manual(changed);
            // 调试探针：端侧分类器各层结果（线性 / 语义插件）输出到调试控制台。
            // 排查「端侧判险但远程放行」时看这里：每层 score、allow、以及聚合后的 final。
            if (local) {
                console.debug('[classifier:local] cmd=' + commandText(command).slice(0, 120) +
                    ' final=' + (local.allow ? 'allow' : 'ask') +
                    ' score=' + local.score.toFixed(3) + ' threshold=' + local.threshold +
                    ' degraded=' + (local.degraded ? 'yes' : 'no') +
                    ' layers=' + JSON.stringify((local.layers || []).map((l: any) => ({
                        id: l.id, score: Number(l.score).toFixed(3), allow: l.allow ? 'allow' : 'ask',
                    }))));
            } else {
                console.debug('[classifier:local] cmd=' + commandText(command).slice(0, 120) + ' final=unavailable');
            }
            // 脚本档（显式 shell）：端侧**只拦不放**。它对目标 shell 的脚本没有可靠训练
            // （PowerShell 安全样本极少、别名 ri/gci/sc 又追不全，见 ai-command-rules 的注释），
            // 判「安全」不能作为放行依据；放行只由 AI 分类器做（它读得懂别名）。
            const scriptShell = shellPolicy.script;
            if (local && local.allow && !scriptShell) {
                const localNote = local.sourceLabel + ' score=' + local.score.toFixed(2) +
                    (local.reason ? '：' + local.reason : '') +
                    (local.classifierCount > 1 ? '（' + local.classifierCount + ' 个分类器合并）' : '');
                deps.logPermission('command', command, 'allow', 'local-classifier', 'score=' + local.score.toFixed(2));
                note('端侧分类器已放行：' + localNote);
                deps.markAutoApproved(session, toolMessage, command, cwd, toolName, 'local-classifier', localNote, shell);
                return {approved: true};
            }
            if (local) {
                // 端侧未放行（脚本档另含「判安全但无权放行」）：远程分类器启用时交大模型判定；
                // 远程未启用 → 直接转人工（fail-closed）。
                const localSummary = local.allow
                    ? local.sourceLabel + ' score=' + local.score.toFixed(2) + '（端侧判安全，脚本档不作放行依据）'
                    : local.sourceLabel + ' score=' + local.score.toFixed(2) + ' ≥ 阈值 ' + local.threshold +
                        (local.reason ? '（' + local.reason + '）' : '');
                if (local.allow && scriptShell) note('端侧判安全，但脚本档不由端侧放行（继续交 AI 分类器 / 人工）');
                if (deps.autoClassifier() === true) {
                    // 脚本档不把端侧结论注入提示词：端侧对脚本不可靠，注入只会把 AI 往「安全」带。
                    const hint = local.allow && scriptShell ? null : {
                        source: local.sourceLabel,
                        score: local.score,
                        threshold: local.threshold,
                        reason: local.reason,
                    };
                    const verdict = await deps.classifyRemote(session, command, cwd, hint, evidence);
                    if (evidence && !evidence.current()) return manual(changed);
                    // 调试探针：远程 AI 分类器复核结果输出到调试控制台。
                    // 端侧判险但这里 allow 时，就是「端侧拦截、远程放行」的现场。
                    console.debug('[classifier:ai] cmd=' + commandText(command).slice(0, 120) +
                        ' verdict=' + (verdict.allow ? 'allow' : 'ask') +
                        ' reason=' + (verdict.reason || '').slice(0, 80) +
                        ' local_score=' + local.score.toFixed(3) + ' local_threshold=' + local.threshold);
                    deps.logPermission('command', command, verdict.allow ? 'allow' : 'ask', 'classifier',
                        localSummary + ' · 复核' + (verdict.allow ? '放行' : '未放行'));
                    if (verdict.allow) {
                        note((local.allow && scriptShell ? '脚本档（' + (shell || '') + '）' : '端侧未放行（' + localSummary + '）') +
                            '，AI 分类器放行：' + (verdict.reason || '未说明原因'));
                        deps.markAutoApproved(session, toolMessage, command, cwd, toolName, 'classifier',
                            (local.allow && scriptShell ? '脚本档，AI 分类器放行：' : '端侧未放行，AI 复核放行：') + (verdict.reason || ''), shell);
                        return {approved: true};
                    }
                    note('端侧（' + localSummary + '）与 AI 分类器复核均未放行：' + (verdict.reason || '转人工'));
                    return await deps.requestApproval(session, toolMessage, {
                        command,
                        cwd,
                        shell,
                        tool: toolName || 'run_command',
                        // source：档位在分类器等待期间被提升到 full 时用于重判（项目 ask 除外）
                        source: 'classifier',
                        classifyNote: '端侧 ' + localSummary + '；AI 分类器复核未放行：' + (verdict.reason || ''),
                        classifyInfo: {
                            engine: localEngineOf(local),
                            score: local.score,
                            threshold: local.threshold,
                            aiReason: verdict.reason || '',
                            aiVerdict: 'ask',
                            verdicts: local.verdicts || {},
                        },
                        askSource: 'local-classifier',
                        classifyScore: local.score, evidenceCurrent: evidence?.current,
                    });
                }
                deps.logPermission('command', command, 'ask', 'local-classifier', 'score=' + local.score.toFixed(2) + ' ≥ ' + local.threshold);
                note(local.allow && scriptShell
                    ? '脚本档（' + (shell || '') + '）未开启 AI 分类器，转人工审批'
                    : '端侧分类器转人工：' + localSummary);
                return await deps.requestApproval(session, toolMessage, {
                    command,
                    cwd,
                    shell,
                    tool: toolName || 'run_command',
                    source: 'local-classifier',
                    classifyNote: localSummary,
                    classifyInfo: {
                        engine: localEngineOf(local),
                        score: local.score,
                        threshold: local.threshold,
                        verdicts: local.verdicts || {},
                    },
                    askSource: 'local-classifier',
                    classifyScore: local.score, evidenceCurrent: evidence?.current,
                });
            }
            toolMessage.content = '等待 AI 分类器判定…';
            deps.refreshToolWrap(session, toolMessage);
            const verdict = await deps.classifyRemote(session, command, cwd);
            deps.logPermission('command', command, verdict.allow ? 'allow' : 'ask', 'classifier', verdict.reason);
            if (verdict.allow) {
                note('AI 分类器已放行：' + (verdict.reason || '未说明原因'));
                deps.markAutoApproved(session, toolMessage, command, cwd, toolName, 'classifier', verdict.reason || '', shell);
                return {approved: true};
            }
            note('AI 分类器未放行：' + (verdict.reason || '转人工审批'));
            return await deps.requestApproval(session, toolMessage, {
                command,
                cwd,
                shell,
                tool: toolName || 'run_command',
                source: 'classifier',
                classifyNote: verdict.reason,
                classifyInfo: {aiReason: verdict.reason || '', aiVerdict: 'ask'},
            });
        }
        if (decision.decision === 'allow') {
            deps.markAutoApproved(session, toolMessage, command, cwd, toolName, decision.source, '', shell);
            return {approved: true};
        }
        return await deps.requestApproval(session, toolMessage, {
            command,
            cwd,
            shell,
            tool: toolName || 'run_command',
            // 项目 ask 规则在 full 档也保留（source='project' 不参与档位重判）
            source: decision.source,
            danger: danger.dangerous ? danger : null,
            singleUse: decision.source === 'dangerous',
        });
    }

    return {approve};
}
