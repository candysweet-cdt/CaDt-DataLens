// orchestration-ui.js：编排域的宿主接线与界面（审批卡 / 看板 / 工具适配）。
//
// 依赖全部经 deps 注入（AI 面板、事件、确认框、表单控件都由 main 接线），
// 本模块不 import main.js，也不在模块顶层抓 DOM。真正判定都在 Go Router。
import {el} from '../core/dom.ts';
import {Button, IconButton, createCheckbox, createInput, createTextarea, createModal} from '../core/ui/public.ts';
import {copyTextToClipboard} from '../core/clipboard.ts';
import {iconSvg} from '../core/icons.ts';
import {isMultiWorkspace} from '../core/root-scope.ts';
import {
    acceptsWorkspace, batchDoneRatio, batchStatusLabel, buildPlanRequest, computeAuditIdleMs, failureLabel,
    formatElapsed, isTerminalStatus, ownsFromInput, ownsToInput,
    statusLabel, summarizeView,
} from './orchestration-model.ts';
import {buildExecutionGraph, dependencyWaves, renderExecutionGraph} from './orchestration-graph.ts';

function iconButton(label: any, iconName: any, className: any, onClick: any) {
    const b = el('button', className || 'orch-btn') as HTMLButtonElement;
    b.type = 'button';
    if (iconName) {
        const ic = el('span', 'orch-btn-icon');
        ic.innerHTML = iconSvg(iconName, 14);
        b.appendChild(ic);
    }
    b.appendChild(document.createTextNode(label));
    if (typeof onClick === 'function') b.addEventListener('click', onClick);
    return b;
}

function labelRow(text: any, control: any) {
    const row = el('label', 'orch-field');
    row.appendChild(el('span', 'orch-field-label', text));
    row.appendChild(control);
    return row;
}

function formatWhen(ts: any) {
    const n = Number(ts) || 0;
    if (!n) return '—';
    try { return new Date(n).toLocaleString(); } catch (e) { return '—'; }
}

// 编排宿主的消费契约：只读看板所需的摘要，不暴露其它聊天工具、会话写入口或令牌查询。
// main 用真实 createAIPanel 返回类型校验此处，保持门面和惰性求值；不反向依赖 AI 域。
type BoardApproval = (session: unknown, message: unknown, editor: unknown) => Promise<{approved?: boolean}>;
type BoardMember = {id: string; title?: string; scope?: string; messages?: number};
type BoardAgent = {name?: string; subId?: string; key?: string; state?: string; rounds?: number; tokens?: number; sandboxMode?: string};
type OrchestrationPanelPort = {
    bridgeApplyOrchestrationSnapshot: (id: string, parentId: string, summary: unknown, batches: unknown[]) => boolean;
    bridgeCreateOrchestrationSession: (options: {title: string; callerSessionId: string; workspace: string;
        scope: string; group?: string; modelRef: string}) => Promise<{id: string}>;
    bridgeAttachOrchestrationSession: (id: string, info: unknown, token: string) => boolean;
    bridgeDiscardOrchestrationSession: (id: string) => boolean;
    bridgeStopOrchestrationSessions: (ids: string[]) => unknown[];
    bridgeOrchestrationStartTurn: (id: string, prompt: string) => Promise<{ok: boolean; reason?: string}>;
    bridgeDeliverOrchestrationEvent: (id: string, text: string, eventId: string) => {ok: boolean; reason?: string};
    bridgeRequestOrchestrationControlApproval: BoardApproval;
    bridgeRequestOrchestrationPlanApproval: BoardApproval;
    bridgeAskTimeoutDefaults: () => {timeoutSec: number; timeoutAction: string};
    bridgeSessionModelRef: (id: string) => {ref: string; label: string} | null;
    bridgeSessionUsage: (id: string) => {used: number; window: number};
    bridgeListSessions: (caller: string) => BoardMember[];
    bridgeSwitchSession: (id: string) => Promise<unknown>;
    bridgeOrchestrationAgents: (id: string) => BoardAgent[];
};

type OrchestrationDomainDeps = {
    backend: { [key: string]: (...args: any[]) => Promise<any> };
    confirmAction?: (msg: string, action: () => void, okLabel?: string, title?: string) => void;
    ensureAI: (...args: any[]) => any;
    flash?: (msg: string, error?: boolean) => void;
    getAI: () => OrchestrationPanelPort | null;
    getSettings: () => Record<string, any>;
    getWorkspace: () => string;
    openAppPageTab?: (...args: any[]) => void;
    openOrchestrationTab: (...args: any[]) => void;
};
export function createOrchestrationDomain(deps: OrchestrationDomainDeps) {
    const backend = deps.backend;
    const getAI = deps.getAI;
    const getWorkspace = deps.getWorkspace;
    const flash = deps.flash || (() => {});
    const confirmAction: (...args: any[]) => any = deps.confirmAction || ((msg: any, action: any) => { action(); });
    const openAppPageTab = deps.openAppPageTab;
    const boards = new Set<any>();
    const inflightClaims = new Map<string, {sessionId: string, stopped: boolean, next?: any}>();
    const handoffInFlight = new Set();
    // 会话列表投影的请求序号：多次 OrchestrationGet 并发时只让最新一次落表，避免旧快照
    // 后到把批次状态倒回上一轮（实测会出现看板已 done、会话列表还停在 running）。
    const projectionSeq = new Map<string, number>();
    let projectionRequest = 0;

    function api() {
        if (!backend) throw new Error('后端不可用');
        return backend;
    }

    function call(name: any, ...args: any) {
        const target = api();
        const fn = target[name];
        if (typeof fn !== 'function') throw new Error('当前版本不支持：' + name);
        // 保留 this：浏览器 mock 的编排方法用 this._orch 持有状态；真实 Wails 代理不依赖 this。
        return fn.apply(target, args);
    }

    function aiPanel() {
        const panel = getAI ? getAI() : null;
        return panel || null;
    }

    function ensureAI() {
        if (!aiPanel() && typeof deps.ensureAI === 'function') {
            try { deps.ensureAI(); } catch (e) {}
        }
        return aiPanel();
    }

    // 执行票据只存在当前进程内存里（StartBatch 由宿主放到 session._orchestrationToken）。
    // 不提供“按 sessionId 再取一次”的绑定：否则任何窗口都能拿别人的票据伪造报告/写闸。
    async function tokenForSession(session: any) {
        return session ? String(session._orchestrationToken || '') : '';
    }

    function infoOf(session: any) {
        if (!session || !session.orchestration) return null;
        const info = session.orchestration;
        return {
            id: info.id || '',
            batchId: info.batchId || '',
            attempt: Number(info.attempt) || 0,
            role: info.role || '',
            parentSessionId: info.parentSessionId || '',
            generation: Number(info.generation) || 0,
            owns: Array.isArray(info.owns) ? info.owns.slice() : [],
        };
    }

    function notify(message: any, error: any) {
        flash(String(message || ''), !!error);
    }

    function openBoard(ws: any) {
        if (typeof openAppPageTab === 'function') {
            openAppPageTab('orchestration', ws || getWorkspace());
            return true;
        }
        return false;
    }

    // ---------- 审批卡 ----------

    // 编排控制确认：走 composer 接管卡（不弹居中 dialog）；正文只读，底部确认/取消。
    function controlApprovalRecord(spec: any) {
        return {
            title: '编排控制',
            subtitle: spec.label || '',
            pendingText: '编排控制待确认',
            mode: 'control',
            mount(body: any, foot: any, api: any) {
                body.textContent = '';
                foot.textContent = '';
                const box = el('div', 'orch-control-approval');
                box.append(
                    el('div', 'orch-control-action', 'orchestration_control · ' + (spec.label || '')),
                    el('div', 'orch-control-text', spec.message || ''),
                    el('div', 'orch-muted', '确认后会立即执行；取消则本次动作不生效。'),
                );
                body.appendChild(box);
                const cancel = Button({label: '取消', onClick: () => api.finish(false)});
                const ok = Button({label: '确认执行', icon: 'check', variant: spec.danger ? 'danger' : 'primary',
                    onClick: () => api.finish(true)});
                foot.append(el('span', 'orch-spacer'), cancel, ok);
            },
        };
    }

    async function requestControlApproval(session: any, toolMessage: any, spec: any) {
        const ai = aiPanel();
        const bridge = ai && ai.bridgeRequestOrchestrationControlApproval;
        if (typeof bridge !== 'function' || !toolMessage) {
            return confirm(spec.message, '确认执行', '编排控制', spec.danger ? 'danger' : '');
        }
        const res = await bridge(session, toolMessage, controlApprovalRecord(spec));
        return !!(res && res.approved);
    }

    // 编排工具用的确认框：必须能拿到取消结果（原生 confirmAction 是回调式，没有 cancel 回调）。
    function confirm(message: any, okLabel: any, title: any, variant: any) {
        return new Promise((resolve: any) => {
            let settled = false;
            const finish = (value: any) => {
                if (settled) return;
                settled = true;
                dlg.close();
                resolve(value);
            };
            const dlg = buildDialog(title || '确认', () => {
                if (!settled) {
                    settled = true;
                    resolve(false);
                }
            });
            dlg.body.appendChild(el('div', 'orch-confirm-text', message));
            const cancel = Button({label: '取消', onClick: () => finish(false)});
            const ok = Button({label: okLabel || '确认', icon: 'check', variant: variant === 'danger' ? 'danger' : 'primary',
                onClick: () => finish(true)});
            dlg.foot.append(el('span', 'orch-spacer'), cancel, ok);
            cancel.focus({preventScroll: true});
        });
    }

    // 外壳（遮罩 / 栈注册 / 点遮罩 / Esc / 挂载拆除）交给 core/ui/modal-shell；
    // .orch-* 的视觉留在 orchestration.css（外壳的 .dialog-head / .dialog-body 默认值
    // 由同文件的别名规则压回 orch 规范），关闭按钮仍是 .orch-icon-btn（showClose: false）。
    function buildDialog(titleText: any, onDismiss: any) {
        let closed = false;
        const dismiss = () => {
            if (closed) return;
            closed = true;
            if (typeof onDismiss === 'function') onDismiss();
        };
        const modal = createModal({
            id: 'orchestration-dialog',
            restoreFocus: true,
            mask: 'auto',
            cardClass: ['orch-dialog'],
            onClose: () => { dismiss(); return true; },
        });
        // 遮罩沿用 orch 自己的色值：.orch-mask 在 orchestration.css 里后加载，覆盖 .modal-mask 的背景
        modal.el.root!.classList.add('orch-mask');
        modal.open({title: titleText, showClose: false, body: []});
        const head = modal.el.head!;
        head.classList.add('orch-dialog-head');
        modal.el.title!.classList.add('orch-dialog-title');
        const close = IconButton({icon: 'close', accessibleName: '关闭', className: 'orch-icon-btn', onClick: closeDialog});
        head.appendChild(close);
        const body = modal.el.body;
        body.classList.add('orch-dialog-body');
        const foot = el('div', 'orch-dialog-foot');
        modal.el.card.appendChild(foot);
        function closeDialog() { dismiss(); modal.close(); }
        return {mask: modal.el.root!, dialog: modal.el.card, head, body, foot, close: closeDialog};
    }

    // 计划结构由母会话生成：标题/描述/依赖/范围/验收只读，用户只调参数（超时/模型）。
    function advancedSummary(hint: any) {
        const summary = el('summary', 'orch-advanced-summary');
        summary.appendChild(el('span', 'orch-advanced-name', '高级设置'));
        if (hint) summary.appendChild(el('span', 'orch-advanced-hint', hint));
        const chev = el('span', 'orch-advanced-chevron');
        chev.innerHTML = iconSvg('chevron-right', 12);
        summary.appendChild(chev);
        return summary;
    }

    function readOnlyRow(text: any, value: any, mono: any) {
        const row = el('div', 'orch-field orch-field-read');
        row.appendChild(el('span', 'orch-field-label', text));
        const valueNode = el('div', 'orch-read-value' + (mono ? ' orch-read-mono' : ''),
            value == null || value === '' ? '—' : String(value));
        row.appendChild(valueNode);
        return row;
    }

    function buildBatchEditor(batch: any, index: any) {
        const card = el('div', 'orch-batch-card');
        const head = el('div', 'orch-batch-head');
        head.append(
            el('span', 'orch-badge', batch.id || ('B' + (index + 1))),
            el('div', 'orch-batch-title', batch.title || ('批次 ' + (index + 1))),
        );
        const specText = batch.spec || '（无描述）';
        const spec = el('div', 'orch-batch-spec', specText);
        const bits: any[] = [];
        bits.push(batch.owns && batch.owns.length
            ? '范围 ' + ownsToInput(batch.owns) : '只读');
        if (batch.dependsOn && batch.dependsOn.length) bits.push('依赖 ' + ownsToInput(batch.dependsOn));
        bits.push(batch.verify && batch.verify.length ? '验收 ' + batch.verify.length + ' 条' : '无自动验收');
        const meta = el('div', 'orch-batch-meta', bits.join(' · '));
        card.append(head, spec);
        if (specText.length > 140) {
            const toggle = el('button', 'orch-desc-toggle', '展开描述') as HTMLButtonElement;
            toggle.type = 'button';
            toggle.addEventListener('click', () => {
                const expanded = card.classList.toggle('expanded');
                toggle.textContent = expanded ? '收起描述' : '展开描述';
            });
            card.appendChild(toggle);
        }
        card.appendChild(meta);
        return card;
    }

    // 审批卡编辑器：渲染在 composer 接管区（失败时退回弹窗），DOM 只构建一次，
    // 折叠/展开复用同一份节点，避免收起再展开丢掉用户编辑。
    function createPlanEditor(basePlan: any, opts: any) {
        const session = opts.session;
        const parentModel = opts.model;
        const call = opts.call;
        const notify = opts.notify;
        const openBoard = opts.openBoard;
        const bodyNode = el('div', 'orch-plan-editor');
        const footNodes: any[] = [];
        const continueText = '用户选择继续编排（尚未执行）。请等待用户补充意见；收到后用 orchestration_plan 重新提交完整修订版，不要直接执行或重复创建。';
        let built = false;
        let api: any = null;
        let submitting = false;
        let cancelled = false;
        let continueRequested = false;
        let resultText = '';
        let lastError = '';
        let submitPromise: any = null;
        let list: any = null;
        let errorBox: any = null;
        let graphSvg: any = null;
        let graphError: any = null;
        let graphNote: any = null;
        let graphRetry: any = null;
        let lastPreview: any = null;
        let continueBtn: any = null;
        let submitBtn: any = null;
        let finalReview: any = null;
        let finalCount: any = null;
        let finalCountRow: any = null;
        let autoRun: any = null;
        let snapshot: any = null;
        let allowModels: any = null;
        let modelList: any = null;
        let finalReviewModel: any = null;
        let modelRows: any[] = [];

        const showError = (message: any) => {
            if (!errorBox) return;
            errorBox.textContent = String(message || '');
            if (errorBox.textContent) {
                try { errorBox.scrollIntoView({block: 'nearest'}); } catch (e) {}
            }
        };

        const showGraphError = (message: any) => {
            if (graphError) {
                graphError.textContent = String(message || '执行顺序预览失败');
                graphError.hidden = false;
            }
            if (graphRetry) graphRetry.hidden = false;
            if (graphSvg) graphSvg.style.display = 'none';
            if (graphNote) graphNote.textContent = '';
        };

        const renderGraph = () => {
            if (!graphSvg || !lastPreview) return;
            const layout = buildExecutionGraph(basePlan, lastPreview, {
                finalReview: !!(finalReview && finalReview.checked),
                finalReviewCount: Number(finalCount && finalCount.value) || 1,
                maxParallel: basePlan.policy.maxParallel,
            });
            renderExecutionGraph(graphSvg, layout);
            graphSvg.style.display = '';
            if (graphError) {
                graphError.textContent = '';
                graphError.hidden = true;
            }
            if (graphRetry) graphRetry.hidden = true;
            if (graphNote) {
                const notes = ['同列可并行，实际派发受并发上限（' + layout.maxParallel
                    + '）与 owns 交集约束；跨列按依赖推进。'];
                if ((lastPreview.forcedSerial || []).length) {
                    notes.push('串行约束：' + lastPreview.forcedSerial.join('；'));
                }
                if ((lastPreview.warnings || []).length) {
                    notes.push('提示：' + lastPreview.warnings.join('；'));
                }
                graphNote.textContent = notes.join('\n');
            }
        };

        const preview = async () => {
            if (!list) return null;
            const plan = readPlan();
            try {
                const res = await call('OrchestrationPlanPreview', JSON.stringify(plan));
                if (!res || !res.valid) {
                    showGraphError(res && res.errors ? res.errors.join('；') : '计划校验失败');
                    return null;
                }
                showError('');
                lastPreview = res;
                renderGraph();
                return {plan, preview: res};
            } catch (e) {
                showGraphError(((e as Error)?.message) || String(e));
                return null;
            }
        };

        const setBusy = (busy: any) => {
            submitting = !!busy;
            if (submitBtn) submitBtn.disabled = submitting;
            if (continueBtn) continueBtn.disabled = submitting;
        };

        const submit = () => {
            if (submitting) return Promise.resolve();
            submitPromise = (async () => {
                const got = await preview();
                if (!got || cancelled) return;
                setBusy(true);
                lastError = '';
                try {
                    const created = await call('OrchestrationCreate', JSON.stringify(got.plan));
                    if (cancelled) {
                        // 创建请求已发出后用户停止生成：不能把整条编排留在后台跑。
                        try {
                            await call('OrchestrationUserControl', JSON.stringify({
                                orchestrationId: created.id, action: 'stop',
                            }));
                        } catch (e) {}
                        resultText = '编排已创建，但用户停止了生成，已请求停止：' + created.id;
                        return;
                    }
                    const ai2 = aiPanel();
                    if (ai2 && ai2.bridgeAttachOrchestrationSession && session) {
                        ai2.bridgeAttachOrchestrationSession(session.id, {
                            id: created.id, role: 'arbiter', generation: 1, parentSessionId: session.id,
                        }, '');
                    }
                    if (created.warning) notify(created.warning, false);
                    openBoard(got.plan.workspace);
                    resultText = '编排已创建并启动：' + created.id + '（' + got.plan.title + '）'
                        + (created.warning ? '\n注意：' + created.warning : '');
                    if (api) api.finish(true);
                } catch (e) {
                    lastError = ((e as Error)?.message) || String(e);
                    notify('编排创建失败：' + lastError, true);
                    showError(lastError);
                } finally {
                    setBusy(false);
                }
            })();
            return submitPromise;
        };

        const readPlan = () => {
            const batches = basePlan.batches.map((batch: any) => ({...batch}));
            const allowed = ownsFromInput(modelList ? modelList.value : '');
            const finalReviewOn = !!(finalReview && finalReview.checked);
            const policy = {
                ...basePlan.policy,
                // 逐批审查已取消：不再下传 review / reviewExplicit（后端 ValidatePlan 也强制关）。
                allowWorkerModels: !!(allowModels && allowModels.checked),
                allowedWorkerModels: (allowModels && allowModels.checked) ? allowed.slice(0, 5) : [],
                reviewModel: '',
                finalReview: finalReviewOn,
                finalReviewCount: finalReviewOn
                    ? Math.max(1, Math.min(3, Number(finalCount && finalCount.value) || 1)) : 0,
                finalReviewModel: allowModels && allowModels.checked && finalReviewModel
                    ? finalReviewModel.value.trim() : '',
                autoRun: !!(autoRun && autoRun.checked),
                snapshotBeforeStart: !!(snapshot && snapshot.checked),
            };
            policy.auditIdleMs = computeAuditIdleMs(basePlan.policy.auditIdleMs, policy, batches);
            return {
                ...basePlan, policy,
                batches,
            };
        };

        const syncModelInputs = () => {
            const allowed = !!(allowModels && allowModels.checked);
            const finalOn = !!(finalReview && finalReview.checked);
            if (modelList) modelList.disabled = !allowed;
            if (finalReviewModel) finalReviewModel.disabled = !allowed || !finalOn;
            for (const row of modelRows) {
                if (!row) continue;
                if (row.dataset.role === 'allowed') row.style.display = allowed ? '' : 'none';
                else if (row.dataset.role === 'final') row.style.display = allowed && finalOn ? '' : 'none';
            }
        };

        const updateFinalCountVisibility = () => {
            const on = !!(finalReview && finalReview.checked);
            if (finalCountRow) finalCountRow.style.display = on ? '' : 'none';
            if (finalCount) finalCount.disabled = !on;
            syncModelInputs();
        };

        const build = () => {
            built = true;
            bodyNode.textContent = '';
            const intro = el('div', 'orch-intro');
            intro.append(
                el('div', 'orch-title', basePlan.title),
                el('div', 'orch-goal', basePlan.goal || '（未填写目标）'),
                el('div', 'orch-muted',
                    '预估 ' + basePlan.batches.length + ' 批 · 约 ' + (basePlan.batches.length * 5)
                    + ' 轮；批准后只在计划边界内自动重试。'),
            );
            bodyNode.appendChild(intro);

            // 执行顺序是审批的第一信息：波次列 + dependsOn 边常驻展示，不再藏在按钮后面。
            const graphCard = el('div', 'orch-graph-card');
            const graphHead = el('div', 'orch-graph-head');
            graphHead.appendChild(el('div', 'orch-graph-title', '执行顺序'));
            const graphLegend = el('div', 'orch-graph-legend');
            const legendItem = (cls: any, text: any) => {
                const item = el('span', 'orch-legend-item');
                item.append(el('i', cls), document.createTextNode(text));
                return item;
            };
            graphLegend.append(
                legendItem('orch-legend-line', '依赖'),
                legendItem('orch-legend-dash', '审查门'),
                legendItem('orch-legend-parallel', '∥ 同列并行'),
            );
            graphRetry = iconButton('重试', 'refresh', 'orch-link-btn', () => { preview().catch(() => {}); });
            graphRetry.hidden = true;
            graphHead.append(graphLegend, graphRetry);
            graphSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            graphSvg.setAttribute('class', 'orch-graph-svg');
            const graphScroll = el('div', 'orch-graph-scroll');
            graphScroll.appendChild(graphSvg);
            graphError = el('div', 'orch-graph-error');
            graphError.hidden = true;
            graphNote = el('div', 'orch-graph-note', '正在生成执行顺序…');
            graphCard.append(graphHead, graphScroll, graphError, graphNote);
            bodyNode.appendChild(graphCard);

            // 审批选项与高级设置同一张卡：结构参数只读展示，用户只调审批选项与模型/执行参数。
            const policyCard = el('div', 'orch-policy-card');
            const chips = el('div', 'orch-policy-chips');
            const chip = (label: any, value: any) => {
                const c = el('span', 'orch-chip');
                c.append(el('b', '', label), document.createTextNode(' ' + value));
                return c;
            };
            chips.append(
                chip('权限', String(basePlan.policy.scope || 'read')),
                chip('并发', String(basePlan.policy.maxParallel)),
                chip('单批尝试', String(basePlan.policy.maxAttemptsPerBatch)),
                chip('单批超时', formatElapsed(Number(basePlan.policy.batchTimeoutMs) || 0)),
                chip('token 预算', Number(basePlan.policy.budgetTokens) > 0
                    ? String(basePlan.policy.budgetTokens) : '不限'),
            );
            policyCard.appendChild(chips);

            const toggles = el('div', 'orch-policy-toggles');
            const finalReviewBox = createCheckbox({
                checked: basePlan.policy.finalReview === true,
                label: '全部完成后开子代理终审',
            });
            finalReview = finalReviewBox.control;
            finalCount = createInput({
                type: 'number', min: 1, max: 3,
                value: String(basePlan.policy.finalReviewCount || 1),
            }).control;
            finalCountRow = labelRow('终审数量', finalCount);
            finalCountRow.classList.add('orch-final-count-row');
            toggles.append(finalReviewBox.element, finalCountRow);
            policyCard.appendChild(toggles);

            const advanced = el('details', 'orch-advanced orch-plan-advanced');
            advanced.appendChild(advancedSummary('模型 · 自主执行 · 快照'));
            const advGrid = el('div', 'orch-advanced-grid');
            const allowModelsBox = createCheckbox({checked: false, label: '允许为批次/审查/终审指定模型'});
            allowModels = allowModelsBox.control;
            modelList = createInput({placeholder: '模型 ref（账号id|模型id），逗号分隔，最多 5 条'}).control;
            finalReviewModel = createInput({placeholder: '留空 = 继承母会话'}).control;
            const autoRunBox = createCheckbox({checked: false, label: '全程由 agent 自主执行（禁止 awaiting_user）'});
            autoRun = autoRunBox.control;
            const snapshotBox = createCheckbox({checked: false, label: '编排开始前创建快照（大项目可能几百 MB）'});
            snapshot = snapshotBox.control;
            const allowedRow = labelRow('允许的模型', modelList);
            const finalModelRow = labelRow('终审模型', finalReviewModel);
            allowedRow.dataset.role = 'allowed';
            finalModelRow.dataset.role = 'final';
            modelRows = [allowedRow, finalModelRow];
            advGrid.append(
                allowModelsBox.element,
                allowedRow,
                finalModelRow,
                autoRunBox.element,
                snapshotBox.element,
            );
            advanced.appendChild(advGrid);
            policyCard.appendChild(advanced);
            policyCard.appendChild(el('div', 'orch-plan-note',
                '当前母会话模型：' + (parentModel
                    ? parentModel.label + '（' + parentModel.ref + '）'
                    : '继承发起会话')));
            bodyNode.appendChild(policyCard);

            finalReview.addEventListener('change', () => {
                updateFinalCountVisibility();
                renderGraph();
            });
            finalCount.addEventListener('input', renderGraph);
            allowModels.addEventListener('change', syncModelInputs);
            updateFinalCountVisibility();

            // 快照代价提示：有历史快照时显示上一次体积，让用户对耗时与磁盘有预期。
            try {
                Promise.resolve(call('WipeGuardSnapshotList', getWorkspace())).then((snapList: any) => {
                    const latest = (Array.isArray(snapList) ? snapList : [])
                        .slice().sort((a: any, b: any) => Number(b.at) - Number(a.at))[0];
                    if (!latest || !(Number(latest.bytes) > 0)) return;
                    const hint = el('span', 'orch-muted',
                        '（上次快照 ' + Math.round(Number(latest.bytes) / (1024 * 1024)) + ' MB）');
                    snapshotBox.element.appendChild(hint);
                }).catch(() => {});
            } catch (e) {}

            bodyNode.appendChild(el('div', 'orch-section-title', '批次'));
            list = el('div', 'orch-batch-list');
            for (let i = 0; i < basePlan.batches.length; i++) {
                list.appendChild(buildBatchEditor(basePlan.batches[i], i));
            }
            bodyNode.appendChild(list);

            errorBox = el('div', 'orch-error');
            bodyNode.appendChild(errorBox);

            const footHint = el('span', 'orch-foot-hint',
                '计划结构由母会话生成；需要改结构请继续编排并说明。');
            continueBtn = iconButton('继续编排', '', 'dlg-btn', () => {
                if (submitting) return;
                cancelled = true;
                continueRequested = true;
                notify('已继续编排，请补充意见后再提交修订版', false);
                if (api && typeof api.continue === 'function') api.continue();
                else if (api) api.finish(false);
            });
            submitBtn = iconButton('执行编排', '', 'dlg-btn primary', () => { submit().catch(() => {}); });
            footNodes.push(footHint, el('span', 'orch-spacer'), continueBtn, submitBtn);
            preview().catch(() => {});
        };

        return {
            get title() { return '编排计划审批'; },
            get subtitle() { return basePlan.title; },
            get resultText() { return resultText; },
            get lastError() { return lastError; },
            get continueRequested() { return continueRequested; },
            get continueText() { return continueText; },
            waitForSubmit: () => submitPromise || Promise.resolve(),
            submit: () => submit(),
            cancel: () => {
                cancelled = true;
                if (api && !submitting) api.finish(false);
            },
            // 停止生成时 AI 面板会直接撤掉 pendingApprovals；这里只标记取消，
            // 让仍在飞的创建请求落地后自行停止编排。
            cancelFromHost: () => { cancelled = true; },
            mount(bodyHost: any, footHost: any, nextApi: any) {
                if (!built) build();
                api = nextApi || null;
                bodyHost.appendChild(bodyNode);
                for (const node of footNodes) footHost.appendChild(node);
            },
        };
    }

    function openModalPlanEditor(editor: any) {
        return new Promise((resolve: any) => {
            let settled = false;
            const finish = (approved: any) => {
                if (settled) return;
                settled = true;
                const text = approved
                    ? (editor.resultText || '编排已创建。')
                    : '用户取消了编排计划，未创建。';
                dlg.close();
                resolve(text);
            };
            const dlg = buildDialog('编排计划审批', () => finish(false));
            editor.mount(dlg.body, dlg.foot, {finish});
        });
    }

    function openApproval(input: any, ctx: any) {
        const session = ctx && ctx.session;
        if (!session) return Promise.reject(new Error('编排计划缺少会话上下文'));
        const ai = aiPanel();
        const model = ai && ai.bridgeSessionModelRef ? ai.bridgeSessionModelRef(session.id) : null;
        const windowWs = getWorkspace();
        const sessionWs = String(session.workspace || '').trim();
        const planWs = sessionWs || windowWs;
        if (!planWs) return Promise.reject(new Error('当前会话没有绑定工作区，无法发起编排'));
        const basePlan = buildPlanRequest(input, {
            workspace: planWs,
            sessionId: session.id,
            group: session.group || '',
            scope: session.scope || 'read',
            modelRef: model ? model.ref : '',
        });
        // 设置页的跨编排默认值只在 AI 没显式给该字段时补位；不覆盖本次计划的明确选择。
        const defaults = (deps.getSettings ? deps.getSettings() : null) || {};
        const rawPolicy = input && input.policy && typeof input.policy === 'object' ? input.policy : {};
        if (rawPolicy.maxParallel == null && Number(defaults.orchMaxParallel) > 0) {
            basePlan.policy.maxParallel = Number(defaults.orchMaxParallel);
        }
        if (rawPolicy.maxAttemptsPerBatch == null && Number(defaults.orchMaxAttempts) > 0) {
            basePlan.policy.maxAttemptsPerBatch = Number(defaults.orchMaxAttempts);
        }
        if (rawPolicy.batchTimeoutMs == null && Number(defaults.orchBatchTimeoutSec) > 0) {
            basePlan.policy.batchTimeoutMs = Number(defaults.orchBatchTimeoutSec) * 1000;
        }
        if (rawPolicy.budgetTokens == null && Number(defaults.orchBudgetTokens) > 0) {
            basePlan.policy.budgetTokens = Number(defaults.orchBudgetTokens);
        }
        if (rawPolicy.finalReview == null) {
            basePlan.policy.finalReview = defaults.orchFinalReview === true;
        }
        basePlan.policy.auditIdleMs = computeAuditIdleMs(
            Number(defaults.orchAuditIdleSec) > 0 ? Number(defaults.orchAuditIdleSec) * 1000 : 2 * 60 * 60 * 1000,
            basePlan.policy, basePlan.batches,
        );
        const editor = createPlanEditor(basePlan, {
            session, model, call, notify, openBoard,
        });
        const bridge = ai && ai.bridgeRequestOrchestrationPlanApproval;
        if (typeof bridge !== 'function' || !ctx.toolMessage) {
            return openModalPlanEditor(editor).then(async (text: any) => {
                await editor.waitForSubmit();
                if (editor.continueRequested) return editor.continueText;
                return editor.resultText || text;
            });
        }
        return Promise.resolve(bridge(session, ctx.toolMessage, editor)).then(async (res: any) => {
            // 创建请求可能比“停止/关闭”晚到：等它落地再决定给模型什么结果，
            // 避免实际已创建却回报“未创建”导致模型重复发起。
            await editor.waitForSubmit();
            if (editor.continueRequested) return editor.continueText;
            if (editor.resultText) return editor.resultText;
            if (res && res.approved) return '编排计划已批准。';
            return res && res.cancelled
                ? '用户停止生成，编排计划未创建。'
                : '用户取消了编排计划，未创建。';
        });
    }

    // ---------- 工具适配 ----------

    async function runTool(name: any, input: any, ctx: any) {
        const session = ctx && ctx.session;
        if (name === 'orchestration_plan') {
            return openApproval(input, ctx);
        }
        if (name === 'orchestration_status') {
            const id = String((input && input.orchestrationId) || '').trim();
            if (id) {
                const view = await call('OrchestrationGet', id);
                const ai = aiPanel();
                const sessions = ai && ai.bridgeListSessions
                    ? (ai.bridgeListSessions(session ? session.id : '') || [])
                    : [];
                const byId = new Map(sessions.map((item: any) => [item.id, item]));
                return [summarizeView(view), ...formatBatchTable(view, byId)].join('\n');
            }
            const list = (await call('OrchestrationList')) || [];
            if (!list.length) return '当前工作区没有编排。';
            return '当前工作区编排：\n' + list.map((item: any) =>
                `- ${item.id}「${item.title}」${statusLabel(item.status)} · ${item.doneWork}/${item.totalWork} 批` +
                (item.failedWork ? ` · ${item.failedWork} 批失败` : '') +
                (item.hasAttention ? ' · 需要处理' : '')).join('\n');
        }
        if (name === 'orchestration_report') {
            const token = await tokenForSession(session);
            if (!token) throw new Error('本会话不属于任何编排批次，orchestration_report 不可用');
            const payload = Object.assign({}, input, {
                batchId: input && input.batchId,
                reportId: input && input.reportId,
            });
            // awaiting_user 的超时语义与 ask_user 同源：模型省略时由宿主补默认值。
            if (payload.status === 'awaiting_user' && payload.question && typeof payload.question === 'object') {
                const ai = aiPanel();
                const d = ai && ai.bridgeAskTimeoutDefaults ? ai.bridgeAskTimeoutDefaults() : null;
                if (d) {
                    if (!(Number(payload.question.timeoutSec) > 0) && d.timeoutSec > 0) {
                        payload.question.timeoutSec = d.timeoutSec;
                    }
                    if (!payload.question.timeoutAction) {
                        // ask_user 设置 0 = 不限时；编排侧用 timeoutAction=wait 表达「宁可挂住」，
                        // 不能让它走 Go 的缺省 600s + recommended 自动作答。
                        payload.question.timeoutAction = d.timeoutSec > 0
                            ? (d.timeoutAction || 'recommended') : 'wait';
                    }
                }
            }
            // 只允许票据绑定的 batchId 被验证；模型传别人的值会被 Go 拒绝。
            const res = await call('OrchestrationReport', token, JSON.stringify(payload));
            const base = (res && res.message) || '报告已受理';
            if (payload.status === 'awaiting_user') {
                return base + '\n已登记等待用户回答，请结束本轮，不要再继续执行本批；用户回答后会由编排器重新派发。';
            }
            if (payload.status === 'done') {
                return base + '\n编排器将自行复跑验收；用户开启终审时会在全部批次收尾后派独立只读终审。本轮可以收尾。';
            }
            return base + '\n已交给编排器/仲裁者，本轮可以收尾。';
        }
        if (name === 'orchestration_control') {
            if (!session) throw new Error('缺少会话上下文');
            if (!session.orchestration || session.orchestration.role !== 'arbiter') {
                throw new Error('只有当前仲裁者可以执行编排控制动作');
            }
            const req = Object.assign({}, input, {
                arbiterSessionId: session.id,
                generation: Number(session.orchestration.generation) || 0,
            });
            const label = String(req.action || '');
            const affected = label === 'stop' ? '这会停止全部执行会话与待派批次（已完成改动保留）。' : '这会改变用户已批准的编排边界。';
            // 完全权限下不再为普通控制动作弹卡；stop 会终止其他会话，仍保留一次确认。
            const fullScope = String(session.scope || '') === 'full';
            if (!fullScope || label === 'stop') {
                const ok = await requestControlApproval(session, ctx && ctx.toolMessage, {
                    label,
                    message: `执行 orchestration_control ${label}？
${affected}`,
                    danger: label === 'stop',
                });
                if (!ok) return '用户取消了编排控制动作。';
            }
            const res = await call('OrchestrationControl', JSON.stringify(req));
            return '编排控制已受理：' + (res && res.message ? res.message : statusLabel(res && res.status));
        }
        throw new Error('未知编排工具：' + name);
    }

    // 写闸：owns 边界对「编排会话派生的子代理」同样生效（fail-closed）。
    // 子代理会话不带 session.orchestration 标记，但派出时继承父批次的私有执行票据作为写凭证
    // （_orchestrationWriteToken，进程内存私有、不序列化）；这里认这个凭证并走同一把 Go 侧 owns 闸。
    // 没有凭证（票据失效 / 跨进程续跑 / arbiter 派生）时，编排派生的一律拒绝，普通会话才放行。
    // 这样 owns 边界不再单靠「阶段零强制只读」一层（ai-subagents.js resolveSpawnPreset）。
    async function authorizeWrite(session: any, path: any) {
        const info = session && session.orchestration;
        const derived = !!(session && session._orchestrationDerived);
        if (info && (info.role === 'work' || info.role === 'review')) {
            const token = await tokenForSession(session);
            if (!token) return {allowed: false, message: '编排执行票据已失效（可能已被重派）；请回报 blocked 或等待新会话'};
            const result = await call('OrchestrationAuthorizeWrite', token, String(path || ''));
            return result || {allowed: false, message: '写闸无响应'};
        }
        if (derived) {
            const token = String((session && session._orchestrationWriteToken) || '');
            // 票据只存进程内存，跨进程续跑后必失效——派生子代理一律 fail-closed，不因缺标记放行。
            if (!token) return {allowed: false, message: '编排子代理的执行票据已失效（跨进程续跑或编排已重派）；写入被拒绝，请回报父代理重新派单'};
            const result = await call('OrchestrationAuthorizeWrite', token, String(path || ''));
            return result || {allowed: false, message: '写闸无响应'};
        }
        return {allowed: true};
    }

    async function sendTurnEvent(session: any, kind: any, reason: any) {
        if (!session || !session.orchestration) return;
        const token = await tokenForSession(session);
        if (!token) return;
        try {
            await call('OrchestrationTurnEvent', JSON.stringify({token, kind, reason: reason || ''}));
        } catch (e) {
            // 尽力而为：事件丢失只影响失败分类，deadline 兜底仍会判 stalled。
        }
    }

    function onTurnStarted(session: any) {
        sendTurnEvent(session, 'turn_started', '').catch(() => {});
    }

    function onTurnWaiting(session: any, waiting: any) {
        const info = session && session.orchestration;
        if (!info) return;
        if (waiting) sendTurnEvent(session, 'waiting_approval', '').catch(() => {});
        else sendTurnEvent(session, 'turn_started', '').catch(() => {});
    }

    function onTurnFinished(session: any, fact: any) {
        const info = session && session.orchestration;
        if (!info) return;
        if (fact && fact.stopped) {
            sendTurnEvent(session, 'turn_failed', 'user stopped').catch(() => {});
        } else if (fact && fact.status === 'error') {
            sendTurnEvent(session, 'turn_failed', fact.error || 'turn error').catch(() => {});
        } else {
            sendTurnEvent(session, 'turn_finished', '').catch(() => {});
        }
    }

    // ---------- 派发宿主 ----------

    function effectiveModel(view: any, batch: any) {
        const o = view.orchestration || {};
        const policy = o.policy || {};
        // 空串 = 继承母会话：bridgeCreateOrchestrationSession 会按 parentSessionId
        // 解析发起会话「当前」模型，而不是审批时固定下来的旧 arbiterModelRef。
        if (batch.finalReview) return policy.finalReviewModel || '';
        if (batch.kind === 'review') return policy.reviewModel || '';
        const attempt = Number(batch.attempts || 0) + 1;
        const requested = attempt > 1
            ? ((batch.model && batch.model.retry) || (batch.model && batch.model.first) || '')
            : ((batch.model && batch.model.first) || '');
        if (!policy.allowWorkerModels || !requested) return '';
        return (policy.allowedWorkerModels || []).includes(requested) ? requested : '';
    }

    async function handleDispatch(payload: any) {
        // 多工作区 harness 聚焦别的仓库时也要接派发：各窗口都收到事件，后端 ClaimBatch
        // 的 90 秒互斥保证只有一个窗口认领，不会重复建会话；不再按当前根把事件丢掉。
        if (!payload || (!acceptsWorkspace(payload.root, getWorkspace()) && !isMultiWorkspace())) return;
        const key = payload.orchestrationId + '#' + payload.batchId;
        const current = inflightClaims.get(key);
        if (current) {
            // AbortStart 可在本次调用返回前触发重派；合并同批广播，稍后让后端重新判定认领资格。
            current.next = payload;
            return;
        }
        const dispatch: {sessionId: string, stopped: boolean, next?: any} = {sessionId: '', stopped: false};
        inflightClaims.set(key, dispatch);
        let claim: any = null;
        let ai: any = null;
        let session: any = null;
        let start: any = null;
        try {
            claim = await call('OrchestrationClaimBatch', JSON.stringify({
                orchestrationId: payload.orchestrationId,
                batchId: payload.batchId,
                expectedAttempt: payload.expectedAttempt,
            }));
            if (!claim || !claim.ok) return;
            const view = await call('OrchestrationGet', payload.orchestrationId);
            const o = view && view.orchestration;
            const batch = view && (view.batches || []).find((b: any) => b.id === payload.batchId);
            ai = ensureAI();
            if (!o || !batch || !ai || !ai.bridgeCreateOrchestrationSession) {
                throw new Error('编排详情或派发宿主不可用');
            }
            const role = batch.kind === 'review' ? 'review' : 'work';
            const allBatches = (view.batches || []);
            const batchOrder = batch.kind === 'review'
                ? (batch.finalReview
                    ? 1000 + allBatches.findIndex((b: any) => b.id === batch.id)
                    : Math.max(0, allBatches.findIndex((b: any) => b.kind === 'work' && b.id === batch.reviewOf)) + 0.5)
                : Math.max(0, allBatches.findIndex((b: any) => b.id === batch.id));
            // owns 为空的 work 是只读设计批次：会话档位也建成 read，与后端 StartResponse 对齐。
            const scope = (role === 'review' || !(batch.owns || []).length)
                ? 'read' : ((o.policy && o.policy.scope) || 'edit');
            const title = role === 'review'
                ? ((batch.finalReview ? '终审 · ' : '审查 · ') + o.title)
                : (batch.title || '编排批次');
            session = await ai.bridgeCreateOrchestrationSession({
                title,
                callerSessionId: o.parentSessionId,
                workspace: (o.workspaces && o.workspaces[0]) || '',
                scope,
                group: o.groupSnapshot || '',
                modelRef: effectiveModel(view, batch),
            });
            dispatch.sessionId = session.id;
            start = await call('OrchestrationStartBatch', JSON.stringify({
                orchestrationId: payload.orchestrationId,
                batchId: payload.batchId,
                claimToken: claim.claimToken,
                sessionId: session.id,
            }));
            if (dispatch.stopped) throw new Error('编排已停止');
            await ai.bridgeAttachOrchestrationSession(session.id, {
                id: o.id, batchId: batch.id, attempt: start.attempt, role,
                parentSessionId: o.parentSessionId, owns: batch.owns || [], generation: 0,
                order: batchOrder,
            }, start.executionToken);
            if (dispatch.stopped) throw new Error('编排已停止');
            const turn = await ai.bridgeOrchestrationStartTurn(session.id, start.prompt);
            if (turn && turn.ok === false) {
                throw new Error('起轮被拒：' + (turn.reason || '未知原因'));
            }
        } catch (e) {
            // claim 之后任何一步失败都必须回滚，否则批次停在 dispatched，90 秒后又重发一次；
            // 连续基础设施失败由后端 AbortStart 计数并最终 blocked，交仲裁者处置。
            if (!dispatch.stopped && claim && claim.ok && claim.claimToken) {
                const token = (start && start.executionToken) || claim.claimToken;
                try {
                    await call('OrchestrationAbortStart', JSON.stringify({
                        orchestrationId: payload.orchestrationId, batchId: payload.batchId,
                        token, reason: ((e as Error)?.message) || 'start failed',
                    }));
                } catch (abortErr) {
                    // 已超过基础设施回滚窗口：把这次失败按回合失败结清，避免批次挂在 running。
                    if (start && start.executionToken) {
                        try {
                            await call('OrchestrationTurnEvent', JSON.stringify({
                                token: start.executionToken, kind: 'turn_failed',
                                reason: ((e as Error)?.message) || 'start failed',
                            }));
                        } catch (turnErr) {}
                    }
                }
            }
            if (session && session.id && ai && ai.bridgeDiscardOrchestrationSession) {
                ai.bridgeDiscardOrchestrationSession(session.id);
            }
            if (!dispatch.stopped) notify('编排派发失败：' + (((e as Error)?.message) || e), true);
        } finally {
            inflightClaims.delete(key);
            if (dispatch.next) handleEvent('orchestration-dispatch', dispatch.next);
        }
    }

    async function handleArbiterEvent(payload: any) {
        // harness 聚焦别的根时也要处理：事件按 payload.root 归属，不按当前视图过滤。
        if (!payload || (!isMultiWorkspace() && !acceptsWorkspace(payload.root, getWorkspace()))) return;
        const ai = ensureAI();
        if (payload.sessionId) {
            let delivered: any = null;
            if (ai && ai.bridgeDeliverOrchestrationEvent) {
                delivered = ai.bridgeDeliverOrchestrationEvent(payload.sessionId, payload.text, payload.eventId);
            }
            if (delivered && delivered.ok === false) {
                notify('仲裁事件投递失败（' + (delivered.reason || '会话不可用') + '），编排状态仍已落盘，请打开看板处理。', true);
            }
            if (ai && ai.bridgeSessionUsage) {
                const usage = ai.bridgeSessionUsage(payload.sessionId);
                if (usage && usage.window > 0) {
                    call('OrchestrationReportArbiterUsage', payload.orchestrationId, payload.sessionId,
                        Number(payload.generation) || 0, Number(usage.used) || 0, Number(usage.window) || 0).catch(() => {});
                }
            }
        } else {
            notify('编排需要人工仲裁，但当前没有可用仲裁会话；请打开看板处理。', true);
        }
        refreshBoards(payload.root);
    }

    async function performHandoff(payload: any) {
        if (!payload || (!isMultiWorkspace() && !acceptsWorkspace(payload.root, getWorkspace()))) return;
        if (handoffInFlight.has(payload.orchestrationId)) return;
        handoffInFlight.add(payload.orchestrationId);
        const ai = ensureAI();
        if (!ai || !ai.bridgeCreateOrchestrationSession) { handoffInFlight.delete(payload.orchestrationId); return; }
        try {
            const view = await call('OrchestrationGet', payload.orchestrationId);
            const o = view && view.orchestration;
            if (!o) return;
            const ratio = batchDoneRatio(view);
            const oldTitle = '编排';
            const parentModel = ai.bridgeSessionModelRef ? ai.bridgeSessionModelRef(o.parentSessionId) : null;
            const created = await ai.bridgeCreateOrchestrationSession({
                title: '编排仲裁·接替「' + (o.title || oldTitle) + '」',
                callerSessionId: o.parentSessionId,
                workspace: (o.workspaces && o.workspaces[0]) || '',
                scope: 'read',
                // 仲裁交接也跟随母会话当前模型；不再沿用可能已删除的审批时 ref。
                modelRef: parentModel && parentModel.ref ? parentModel.ref : '',
            });
            await call('OrchestrationSetArbiter', o.id, created.id, payload.reason || '仲裁者交接');
            const fresh = await call('OrchestrationGet', o.id);
            const generation = fresh && fresh.orchestration ? fresh.orchestration.arbiter.generation : 0;
            await ai.bridgeAttachOrchestrationSession(created.id, {
                id: o.id, role: 'arbiter', generation, parentSessionId: o.parentSessionId,
            }, '');
            const brief = [
                '你在担任一个编排的「仲裁者」。',
                '- 总目标：' + (o.goal || ''),
                '- 计划：' + (o.batches || []).filter((b: any) => b.kind !== 'review')
                    .map((b: any) => `${b.id}「${b.title}」${batchStatusLabel(b.status)}`).join('；'),
                '- 已完成：' + ratio.work + ' 批',
                '- 你的职责：只做判断性决策；确定性推进交给 Router。',
                '- 约束：除非用户要求，不要自己动手改文件（你是仲裁者，不是执行者）。',
                '- 交接原因：' + (payload.reason || '仲裁者失效 / 上下文将满'),
            ].join('\n');
            if (ai.bridgeOrchestrationStartTurn) {
                await ai.bridgeOrchestrationStartTurn(created.id, brief);
            }
            if (ai.bridgeDeliverOrchestrationEvent && payload.sessionId) {
                ai.bridgeDeliverOrchestrationEvent(payload.sessionId,
                    '［编排交接］仲裁者已交接给会话 ' + created.id + '，原因：' + (payload.reason || '失效'), '');
            }
            notify('编排仲裁已交接给新会话', false);
        } catch (e) {
            notify('仲裁者交接失败：' + (((e as Error)?.message) || e), true);
        } finally {
            handoffInFlight.delete(payload.orchestrationId);
        }
    }

    function handleStop(payload: any) {
        if (!payload || (!isMultiWorkspace() && !acceptsWorkspace(payload.root, getWorkspace()))) return;
        // Stop 可能先于 StartBatch 回包到达，此时还没有流可停。只取消精确命中的占位会话。
        const ids = Array.isArray(payload.sessionIds) ? payload.sessionIds : [];
        for (const dispatch of inflightClaims.values()) {
            if (dispatch.sessionId && ids.includes(dispatch.sessionId)) dispatch.stopped = true;
        }
        const ai = aiPanel();
        if (ai && ai.bridgeStopOrchestrationSessions) {
            ai.bridgeStopOrchestrationSessions(ids);
        }
        refreshBoards(payload.root);
    }

    function handleEvent(name: any, payload: any) {
        if (name === 'orchestration-dispatch') {
            handleDispatch(payload).catch((e: any) => notify('编排派发失败：' + (((e as Error)?.message) || e), true));
        } else if (name === 'orchestration-changed' || name === 'orchestration-audit') {
            syncSessionSnapshot(payload).catch(() => {});
            refreshBoards(payload && payload.root);
        } else if (name === 'orchestration-arbiter-event') {
            handleArbiterEvent(payload).catch(() => {});
        } else if (name === 'orchestration-arbiter-handoff') {
            performHandoff(payload).catch(() => {});
        } else if (name === 'orchestration-stop') {
            handleStop(payload);
        }
    }

    // 启动、事件和看板轮询使用同一个快照与回包顺序。旧后端没有 summary 时才回落到事件/列表。
    function applyViewProjection(view: any, seq: number, fallback?: any) {
        const ai = aiPanel();
        const o = view && view.orchestration;
        if (!ai || !ai.bridgeApplyOrchestrationSnapshot || !o || !o.id) return;
        if (seq <= (projectionSeq.get(o.id) || 0)) return;
        projectionSeq.set(o.id, seq);
        ai.bridgeApplyOrchestrationSnapshot(o.id, o.parentSessionId || '', view.summary || fallback || null, view.batches || []);
    }

    async function bootstrapSessionProjections() {
        const ai = aiPanel();
        if (!ai || !ai.bridgeApplyOrchestrationSnapshot) return;
        try {
            const list = (await call('OrchestrationList')) || [];
            for (const item of list) {
                try {
                    const seq = ++projectionRequest;
                    const view = await call('OrchestrationGet', item.id);
                    applyViewProjection(view, seq, item);
                } catch (e) {}
            }
        } catch (e) {}
    }

    async function syncSessionSnapshot(payload: any) {
        if (!payload || !payload.orchestrationId) return;
        const ai = aiPanel();
        if (!ai || !ai.bridgeApplyOrchestrationSnapshot) return;
        const seq = ++projectionRequest;
        const view = await call('OrchestrationGet', payload.orchestrationId);
        applyViewProjection(view, seq, payload.summary);
    }

    function refreshBoards(root?: any) {
        for (const board of boards) {
            if (!root || acceptsWorkspace(root, board.workspace)) {
                board.refresh().catch(() => {});
            }
        }
    }

    // ---------- 看板 ----------

    function sessionStateLabel(state: any) {
        if (state === 'streaming') return '运行中';
        if (state === 'compacting') return '压缩中';
        if (state === 'idle') return '空闲';
        return '';
    }

    function batchSessionSuffix(batch: any, sessions: any) {
        if (!batch || !batch.sessionId) return '';
        const s = sessions && sessions.get(batch.sessionId);
        if (!s) return ' · 会话 ' + batch.sessionId;
        const bits: any[] = [];
        const state = sessionStateLabel(s.state);
        if (state) bits.push(state);
        if (s.messages) bits.push(s.messages + ' 条');
        if (s.unread) bits.push('未读');
        return ' · 会话 ' + batch.sessionId + (bits.length ? '（' + bits.join(' · ') + '）' : '');
    }

    function formatBatchTable(view: any, sessions?: any) {
        const lines: any[] = [];
        const batches = (view && view.batches) || [];
        for (const b of batches) {
            if (b.kind === 'review') continue;
            lines.push(`${b.id}「${b.title}」${batchStatusLabel(b.status)}` +
                (b.failureReason ? ' · ' + failureLabel(b.failureReason) : '') +
                (b.attempts ? ' · 尝试 ' + b.attempts : '') +
                (b.owns && b.owns.length ? ' · owns ' + b.owns.join(',') : ' · 只读') +
                batchSessionSuffix(b, sessions));
            for (const r of batches.filter((x: any) => x.kind === 'review' && x.reviewOf === b.id)) {
                lines.push('  ↳ ' + r.id + '「' + r.title + '」' + batchStatusLabel(r.status) +
                    batchSessionSuffix(r, sessions));
            }
        }
        const finals = batches.filter((x: any) => x.finalReview);
        if (finals.length) {
            lines.push('终审：');
            for (const b of finals) {
                lines.push('  - ' + b.id + '「' + b.title + '」' + batchStatusLabel(b.status) +
                    (b.failureReason ? ' · ' + failureLabel(b.failureReason) : '') +
                    batchSessionSuffix(b, sessions));
            }
        }
        return lines;
    }

    async function userControl(id: any, action: any, batchId?: any, extra?: any) {
        const req = Object.assign({orchestrationId: id, action, batchId: batchId || ''}, extra || {});
        const res = await call('OrchestrationUserControl', JSON.stringify(req));
        refreshBoards();
        return res;
    }

    async function promptText(title: any, message: any, initial: any) {
        return new Promise((resolve: any) => {
            let settled = false;
            const finish = (value: any) => {
                if (settled) return;
                settled = true;
                resolve(value);
            };
            const dlg = buildDialog(title, () => finish(''));
            dlg.body.appendChild(el('div', 'orch-muted', message));
            const ta = createTextarea({value: initial || '', rows: 3}).control;
            dlg.body.appendChild(ta);
            const cancel = Button({label: '取消', onClick: () => { finish(''); dlg.close(); }});
            const ok = Button({label: '提交', icon: 'check', variant: 'primary',
                onClick: () => { const v = ta.value.trim(); finish(v); dlg.close(); }});
            dlg.foot.append(el('span', 'orch-spacer'), cancel, ok);
            setTimeout(() => ta.focus(), 0);
        });
    }

    async function onBoardAction(board: any, action: any, batch: any, view: any) {
        const o = view.orchestration;
        const safe = (fn: any) => async () => {
            try { await fn(); } catch (e) { notify('操作失败：' + (((e as Error)?.message) || e), true); }
        };
        try {
            if (action === 'delete') {
                confirmAction('删除这条编排记录？不会删除任何会话，也不会回滚已完成的改动。', safe(async () => {
                    await call('OrchestrationDelete', o.id);
                    board.selected = '';
                    refreshBoards();
                }), '删除记录', '删除编排', 'danger');
                return;
            }
            if (action === 'answer') {
                const answer = await promptText('回答编排问题', batch.question ? batch.question.text : '请输入回答', '');
                if (!answer) return;
                await userControl(o.id, 'answer', batch.id, {answer});
                return;
            }
            if (action === 'edit_batch') {
                const spec = await promptText('修改未派发批次', '只允许修改尚未派发过的批次；改完立即按新 spec 派发。', batch.spec || '');
                if (!spec) return;
                const draft = {
                    id: batch.id, title: batch.title, spec,
                    owns: batch.owns || [], dependsOn: batch.dependsOn || [],
                    verify: batch.verify || [], timeoutMs: batch.timeoutMs || 0, model: batch.model || {},
                };
                await userControl(o.id, 'update_batch', batch.id, {batch: draft});
                return;
            }
            if (action === 'export') {
                const eventLines = (view.recentEvents || []).map((e: any) =>
                    `${formatWhen(e.at)} ${e.kind}${e.batch ? ' [' + e.batch + ']' : ''} ${e.why || ''}`);
                const text = [
                    summarizeView(view),
                    formatBatchTable(view).join('\n'),
                    '事件：',
                    eventLines.join('\n'),
                ].join('\n\n');
                const ok = await copyTextToClipboard(text, {goCopy: (t: any) => call('CopyText', t)});
                notify(ok ? '编排报告已复制到剪贴板' : '复制失败', !ok);
                return;
            }
            if (action === 'stop') {
                const active = (view.batches || []).filter((b: any) => ['running', 'dispatched', 'reviewing'].includes(b.status));
                confirmAction('将停止 ' + active.length + ' 个执行会话；已完成的批次改动会保留，不会回滚。',
                    safe(async () => { await userControl(o.id, 'stop'); }), '停止编排', '停止编排', 'danger');
                return;
            }
            if (action === 'retry') {
                confirmAction('重置该批 attempts 并重新派发？这会越过原 attempts 上限。',
                    safe(async () => { await userControl(o.id, 'retry', batch.id); }), '重派', '重派批次');
                return;
            }
            if (action === 'skip') {
                confirmAction('跳过该批次？下游依赖可能因此无法满足。',
                    safe(async () => { await userControl(o.id, 'skip', batch.id); }), '跳过', '跳过批次', 'danger');
                return;
            }
            if (action === 'resume' && o.status === 'stopped') {
                confirmAction('恢复后将重新派发已取消的批次，保留已完成的结果。', safe(async () => {
                    await userControl(o.id, 'resume');
                }), '恢复', '恢复已停止的编排');
                return;
            }
            if (action === 'pause' || action === 'resume') {
                await userControl(o.id, action);
                return;
            }
            if (action === 'resolve') {
                const ev = (o.arbitrationQueue || []).find((e: any) => !e.resolved);
                if (!ev) return;
                const why = await promptText('裁决说明', '事件：' + ev.reason + '\n' + (ev.detail || ''), '');
                if (!why) return;
                await userControl(o.id, 'resolve_arbitration', ev.batchId, {expectedEventId: ev.eventId, answer: why});
                return;
            }
        } catch (e) {
            notify('操作失败：' + (((e as Error)?.message) || e), true);
        }
    }

    function boardListSignature(list: any) {
        return (Array.isArray(list) ? list : []).map((item: any) => [
            item.id, item.title, item.status, item.doneWork, item.totalWork,
            item.failedWork, item.hasAttention ? 1 : 0,
        ].join(':')).join('|');
    }

    function boardDetailSignature(view: any) {
        const o = (view && view.orchestration) || {};
        const batches = (view && view.batches) || [];
        const events = (view && view.recentEvents) || [];
        const lastEvent = events.length ? events[events.length - 1] : null;
        return [
            o.id, o.status, o.title || '', o.goal || '',
            o.snapshot ? o.snapshot.name || '1' : '',
            o.stats ? [o.stats.done, o.stats.failed, o.stats.rework, o.stats.tokensUsed, o.stats.wallMs].join('/') : '',
            o.arbiter && Array.isArray(o.arbiter.handoffs) ? o.arbiter.handoffs.length : 0,
            ...batches.map((b: any) => [
                b.id, b.status, b.attempts, b.failureReason || '', b.sessionId || '',
                b.title || '', b.deadline ? Math.max(0, Math.ceil((b.deadline - Date.now()) / 60000)) : 0,
                b.remainingMs || 0, b.frozen ? 1 : 0, b.turnWaiting ? 1 : 0,
                b.question ? (b.question.text || '1') : '',
            ].join(':')),
            lastEvent ? [lastEvent.at, lastEvent.kind, lastEvent.batch || ''].join(':') : '',
        ].join('|');
    }

    function markBoardSelected(board: any) {
        if (!board.listCol) return;
        for (const row of board.listCol.children) {
            if (!row.dataset || !row.dataset.orchId) continue;
            row.classList.toggle('active', row.dataset.orchId === board.selected);
        }
    }

    function renderBoardList(board: any, list: any) {
        const host = board.listCol;
        if (!host) return;
        host.textContent = '';
        board.listRendered = true;
        if (!list.length) {
            host.appendChild(el('div', 'orch-empty',
                '当前工作区还没有编排。在 AI 会话里用 orchestration_plan 发起，或查看帮助了解与群聊/子代理的边界。'));
            return;
        }
        for (const item of list) {
            const row = el('button', 'orch-list-row' + (item.id === board.selected ? ' active' : '')) as HTMLButtonElement;
            row.type = 'button';
            row.dataset.orchId = item.id;
            const ratio = item.totalWork ? item.doneWork + '/' + item.totalWork : '0/0';
            row.append(
                el('span', 'orch-row-title', item.title || item.id),
                el('span', 'orch-row-meta',
                    statusLabel(item.status) + ' · ' + ratio + (item.hasAttention ? ' · 需处理' : '')),
            );
            row.classList.toggle('attention', !!item.hasAttention);
            row.addEventListener('click', () => {
                board.selected = item.id;
                board.detailSig = '';
                board.detailSelected = '';
                markBoardSelected(board);
                board.refresh().catch(() => {});
            });
            host.appendChild(row);
        }
    }

    function appendBoardGraph(host: any, view: any) {
        const o = (view && view.orchestration) || {};
        const works = (view && view.batches || []).filter((b: any) => b.kind !== 'review');
        if (!works.length) return;
        const policy = o.policy || {};
        const waves = Array.isArray(view.waves) && view.waves.length ? view.waves : dependencyWaves(works);
        const layout = buildExecutionGraph({batches: works}, {waves}, {
            finalReview: policy.finalReview === true,
            finalReviewCount: Number(policy.finalReviewCount) || 1,
            maxParallel: Number(policy.maxParallel) || 2,
        });
        const card = el('div', 'orch-graph-card orch-board-graph');
        const head = el('div', 'orch-graph-head');
        head.appendChild(el('div', 'orch-graph-title', '执行顺序'));
        const legend = el('div', 'orch-graph-legend');
        const item = (cls: any, text: any) => {
            const node = el('span', 'orch-legend-item');
            node.append(el('i', cls), document.createTextNode(text));
            return node;
        };
        legend.append(
            item('orch-legend-line', '依赖'),
            item('orch-legend-dash', '终审'),
            item('orch-legend-parallel', '∥ 同列并行'),
        );
        head.appendChild(legend);
        const scroll = el('div', 'orch-graph-scroll');
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', 'orch-graph-svg');
        renderExecutionGraph(svg, layout);
        // 看板常与 AI 面板并排，详情列经常只有 500–700px：允许图缩到 560px，
        // 否则用户只能看到第一波；更窄时再横向滚动。
        svg.style.minWidth = Math.min(layout.width, 560) + 'px';
        scroll.appendChild(svg);
        const note = el('div', 'orch-graph-note',
            '同列可并行，实际派发受并发上限（' + layout.maxParallel + '）与 owns 交集约束；跨列按依赖推进。');
        card.append(head, scroll, note);
        host.appendChild(card);
    }

    function renderBoard(board: any) {
        const {root} = board;
        root.textContent = '';
        root.className = 'orch-board';
        const wrap = el('div', 'orch-board-wrap');
        root.appendChild(wrap);
        const head = el('div', 'orch-board-head');
        const dirToggle = document.createElement('button');
        dirToggle.type = 'button';
        dirToggle.className = 'orch-board-dir-toggle';
        const title = el('div', 'orch-board-title', '编排');
        const refreshBtn = iconButton('刷新', 'refresh', 'orch-btn orch-btn-ghost', () => board.refresh());
        head.append(dirToggle, title, el('span', 'orch-spacer'), refreshBtn);
        wrap.appendChild(head);
        const main = el('div', 'orch-board-main');
        const listCol = el('div', 'orch-board-list');
        const detailCol = el('div', 'orch-board-detail');
        main.append(listCol, detailCol);
        wrap.appendChild(main);
        const applyDirCollapsed = () => {
            const collapsed = !!board.dirCollapsed;
            listCol.hidden = collapsed;
            dirToggle.innerHTML = iconSvg(collapsed ? 'panel-expand' : 'panel-collapse', 16);
            dirToggle.dataset.tip = collapsed ? '展开编排目录' : '收起编排目录';
            dirToggle.setAttribute('aria-label', dirToggle.dataset.tip);
            dirToggle.setAttribute('aria-expanded', String(!collapsed));
        };
        dirToggle.addEventListener('click', () => {
            board.dirCollapsed = !board.dirCollapsed;
            applyDirCollapsed();
        });
        applyDirCollapsed();
        board.listCol = listCol;
        board.detailCol = detailCol;
        board.listSig = '';
        board.listRendered = false;
        board.detailSig = '';
        board.detailSelected = '';
        listCol.textContent = '正在读取…';
        detailCol.textContent = '选择一条编排查看详情。';

        let refreshSeq = 0;
        board.refresh = async () => {
            if (!root.isConnected) return;
            // 事件刷新与 5 秒轮询可能重叠；只让最后一次读取回写，避免旧快照把
            // 新建 attempt 的会话当旧会话归档、或把详情回退到上一状态。
            const seq = ++refreshSeq;
            let list;
            try {
                const all = (await call('OrchestrationList')) || [];
                if (seq !== refreshSeq) return;
                list = board.workspace
                    ? all.filter((item: any) => acceptsWorkspace(item.workspace, board.workspace))
                    : all;
            } catch (e) {
                if (seq === refreshSeq && !board.listRendered) listCol.textContent = '读取失败：' + (((e as Error)?.message) || e);
                return;
            }
            const listSig = boardListSignature(list);
            if (listSig !== board.listSig || !board.listRendered) {
                board.listSig = listSig;
                renderBoardList(board, list);
            }
            if (!list.length) {
                board.selected = '';
                board.detailSig = '';
                board.detailSelected = '';
                detailCol.textContent = '当前工作区还没有编排。';
                return;
            }
            if (!board.selected || !list.some((item: any) => item.id === board.selected)) {
                board.selected = list[0].id;
                board.detailSig = '';
                board.detailSelected = '';
                markBoardSelected(board);
            }
            const projection = ++projectionRequest;
            let view;
            try {
                view = await call('OrchestrationGet', board.selected);
            } catch (e) {
                if (seq === refreshSeq && !board.detailSig) detailCol.textContent = '读取失败：' + (((e as Error)?.message) || e);
                return;
            }
            if (seq !== refreshSeq) return;
            if (!root.isConnected || board.selected !== (view.orchestration && view.orchestration.id)) return;
            // 看板轮询本身就是一次最新状态读取：顺手校正会话列表投影，避免漏事件后
            // 列表徽标永远停在旧批次状态。bridgeApply... 内部按字段去重，不会重复重绘。
            applyViewProjection(view, projection);
            if (view.summary && view.summary.id === board.selected) {
                const corrected = list.map((item: any) => item.id === board.selected ? view.summary : item);
                const sig = boardListSignature(corrected);
                if (sig !== board.listSig) {
                    board.listSig = sig;
                    renderBoardList(board, corrected);
                }
            }
            const detailSig = boardDetailSignature(view);
            if (detailSig === board.detailSig && board.detailSelected === board.selected) return;
            board.detailSig = detailSig;
            board.detailSelected = board.selected;
            renderDetail(detailCol, board, view);
        };
        board.refresh().catch(() => {});
    }

    function renderDetail(host: any, board: any, view: any) {
        const o = view.orchestration;
        host.textContent = '';
        const head = el('div', 'orch-detail-head');
        head.appendChild(el('div', 'orch-detail-title', o.title || o.id));
        const st = el('span', 'orch-state orch-state-' + String(o.status || 'unknown'), statusLabel(o.status));
        head.appendChild(st);
        if (o.status === 'paused_no_window') {
            head.appendChild(el('span', 'orch-muted', '窗口关闭时自动冻结，不会烧钱；重开窗口后恢复。'));
        }
        host.appendChild(head);
        if (o.goal) host.appendChild(el('div', 'orch-detail-goal', o.goal));
        const ratio = batchDoneRatio(view);
        host.appendChild(el('div', 'orch-stats',
            ratio.work + ' 批（审查 ' + ratio.review + '） · attempts/rework ' + (o.stats.rework || 0) +
            ' · ' + (o.stats.tokensUsed || 0) + ' tokens' +
            (o.snapshot ? ' · 开始前快照 ' + (o.snapshot.name || '有') : '')));
        const bar = el('div', 'orch-actions');
        if (typeof deps.openOrchestrationTab === 'function') {
            bar.appendChild(iconButton('在新标签页打开', 'new-window', 'orch-btn orch-btn-ghost', () => {
                deps.openOrchestrationTab({id: o.id, title: o.title, workspace: o.workspaces && o.workspaces[0]});
            }));
        }
        const controls = [
            ['pause', '暂停'], ['resume', '恢复'], ['stop', '停止'],
            ['resolve', '裁决待处理事件'], ['export', '复制报告'],
            ['delete', '删除记录'],
        ];
        const terminal = isTerminalStatus(o.status);
        const paused = o.status === 'paused' || o.status === 'paused_no_window';
        for (const [action, label] of controls) {
            if (action === 'delete' && !terminal) continue;
            if (action === 'resolve' && (terminal || !(o.arbitrationQueue || []).some((e: any) => !e.resolved))) continue;
            // 已停止的编排只可显式恢复，不让批次动作绕开恢复确认。
            if (terminal && ['pause', 'stop'].includes(action)) continue;
            if (action === 'pause' && paused) continue;
            if (action === 'resume' && !paused && o.status !== 'stopped') continue;
            bar.appendChild(iconButton(label, action === 'stop' ? 'stop' : (action === 'pause' ? 'pause' : (action === 'export' ? 'copy' : 'play')),
                'orch-btn' + (action === 'stop' ? ' danger' : ''), () => onBoardAction(board, action, null, view)));
        }
        host.appendChild(bar);
        appendBoardGraph(host, view);

        const batches = el('div', 'orch-batches');
        const works = (view.batches || []).filter((b: any) => b.kind !== 'review');
        for (const b of works) {
            batches.appendChild(renderBatchRow(b, view, board));
            for (const r of (view.batches || []).filter((x: any) => x.kind === 'review' && x.reviewOf === b.id)) {
                batches.appendChild(renderBatchRow(r, view, board, true));
            }
        }
        const finals = (view.batches || []).filter((b: any) => b.finalReview);
        if (finals.length) {
            batches.appendChild(el('div', 'orch-section-title', '终审'));
            for (const b of finals) batches.appendChild(renderBatchRow(b, view, board, true));
        }
        host.appendChild(batches);

        // 执行会话：批次 → 会话 id，附模型/用量/子代理数；可一键切到该会话。
        const ai = aiPanel();
        const sessions = ai && ai.bridgeListSessions ? (ai.bridgeListSessions('') || []) : [];
        const sessionById = new Map(sessions.map((s: any) => [s.id, s]));
        const sessionRows = (view.batches || []).filter((b: any) => b.sessionId);
        if (sessionRows.length) {
            const sessionsBox = el('div', 'orch-section');
            sessionsBox.appendChild(el('div', 'orch-section-title', '执行会话'));
            for (const b of sessionRows) {
                const s = sessionById.get(b.sessionId) as Record<string, any> | undefined;
                const usage = ai && ai.bridgeSessionUsage ? ai.bridgeSessionUsage(b.sessionId) : {used: 0, window: 0};
                const agents = ai && ai.bridgeOrchestrationAgents ? (ai.bridgeOrchestrationAgents(b.sessionId) || []) : [];
                const row = el('div', 'orch-session-row');
                const text = [
                    b.id + '「' + b.title + '」',
                    s ? (s.title || b.sessionId) : b.sessionId,
                    s ? '权限 ' + (s.scope || 'read') + ' · ' + (s.messages || 0) + ' 条消息' : '会话不在本窗口列表',
                    usage.window > 0 ? '上下文 ' + Math.round((usage.used / usage.window) * 100) + '%' : '上下文用量未知',
                    agents.length ? '子代理 ' + agents.length : '无子代理',
                ].join(' · ');
                row.appendChild(el('span', 'orch-session-text', text));
                if (s && ai && ai.bridgeSwitchSession) {
                    row.appendChild(iconButton('切到会话', 'sidechat', 'orch-btn orch-btn-ghost', () => {
                        ai.bridgeSwitchSession(b.sessionId).catch((e: any) => notify('切换失败：' + (((e as Error)?.message) || e), true));
                    }));
                }
                sessionsBox.appendChild(row);
            }
            host.appendChild(sessionsBox);
        }

        // 子代理：聚合所有执行会话的 HUD 条目（复用同一份数据，不重写树构建）。
        if (ai && ai.bridgeOrchestrationAgents) {
            const children: any[] = [];
            for (const b of sessionRows) {
                for (const agent of (ai.bridgeOrchestrationAgents(b.sessionId) || [])) {
                    children.push({agent, batch: b});
                }
            }
            if (children.length) {
                const agentsBox = el('div', 'orch-section');
                agentsBox.appendChild(el('div', 'orch-section-title', '子代理'));
                for (const {agent, batch} of children) {
                    agentsBox.appendChild(el('div', 'orch-agent-row',
                        batch.id + ' · ' + (agent.name || agent.subId || agent.key) + ' · ' +
                        (agent.state || 'running') + (agent.rounds ? ' · ' + agent.rounds + ' 轮' : '') +
                        (agent.tokens ? ' · ' + agent.tokens + ' tokens' : '') +
                        (agent.sandboxMode ? ' · 沙箱 ' + agent.sandboxMode : '')));
                }
                host.appendChild(agentsBox);
            }
        }

        // 仲裁者交接历史（可替换角色的审计面）。
        if (o.arbiter && Array.isArray(o.arbiter.handoffs) && o.arbiter.handoffs.length) {
            const handoffBox = el('div', 'orch-section');
            handoffBox.appendChild(el('div', 'orch-section-title', '仲裁者交接'));
            for (const h of o.arbiter.handoffs) {
                handoffBox.appendChild(el('div', 'orch-agent-row',
                    formatWhen(h.at) + ' · ' + (h.from || '—') + ' → ' + (h.to || '—') + ' · ' + (h.reason || '')));
            }
            host.appendChild(handoffBox);
        }
        const events = el('details', 'orch-events');
        events.appendChild(el('summary', '', '最近事件（' + (view.recentEvents || []).length + '）'));
        const list = el('div', 'orch-event-list');
        for (const e of (view.recentEvents || []).slice().reverse()) {
            list.appendChild(el('div', 'orch-event', `${formatWhen(e.at)} ${e.kind}${e.batch ? ' [' + e.batch + ']' : ''} ${e.why || ''}`));
        }
        events.appendChild(list);
        host.appendChild(events);
    }

    function renderBatchRow(b: any, view: any, board: any, review?: any) {
        const row = el('div', 'orch-batch-row' + (review ? ' review' : '') + ' attention-' + String(b.status));
        const top = el('div', 'orch-batch-row-top');
        const badge = el('span', 'orch-badge', b.id);
        const title = el('span', 'orch-batch-title', b.title);
        const state = el('span', 'orch-batch-state', batchStatusLabel(b.status) + (b.attempts ? ' · ' + b.attempts + ' 次' : ''));
        top.append(badge, title, state);
        row.appendChild(top);
        const meta: any[] = [];
        if (b.owns && b.owns.length) meta.push('owns：' + b.owns.join(', '));
        else meta.push('只读');
        if (b.failureReason) meta.push('原因：' + failureLabel(b.failureReason));
        // 旧存档里 done/failed 批次可能残留 deadline；只在仍在跑的批次旁显示剩余时间。
        if (b.deadline && ['running', 'reviewing', 'verifying', 'awaiting_user'].includes(b.status)) {
            meta.push('剩余：' + formatElapsed(b.deadline - Date.now()));
        }
        if (b.turnWaiting) meta.push('等待确认，计时已暂停');
        if (b.sessionId) meta.push('会话：' + b.sessionId);
        row.appendChild(el('div', 'orch-batch-meta', meta.join(' · ')));
        if (isTerminalStatus(view.orchestration.status)) return row;
        const actions = el('div', 'orch-batch-actions');
        if (b.status === 'awaiting_user') {
            actions.appendChild(iconButton('回答', 'question', 'orch-btn orch-btn-ghost', () => onBoardAction(board, 'answer', b, view)));
        }
        if (['failed', 'blocked', 'awaiting_user', 'pending'].includes(b.status) && !review) {
            actions.appendChild(iconButton('重派', 'refresh', 'orch-btn orch-btn-ghost', () => onBoardAction(board, 'retry', b, view)));
        }
        if (b.status === 'pending' && !review && !Number(b.attempts)) {
            actions.appendChild(iconButton('改草稿', 'rename', 'orch-btn orch-btn-ghost', () => onBoardAction(board, 'edit_batch', b, view)));
        }
        if (['pending', 'failed', 'blocked'].includes(b.status) && (!review || b.finalReview)) {
            actions.appendChild(iconButton('跳过', 'close', 'orch-btn orch-btn-ghost', () => onBoardAction(board, 'skip', b, view)));
        }
        if (b.finalReview && ['failed', 'blocked'].includes(b.status)) {
            actions.appendChild(iconButton('重派终审', 'refresh', 'orch-btn orch-btn-ghost', () => onBoardAction(board, 'retry', b, view)));
        }
        if (actions.children.length) row.appendChild(actions);
        return row;
    }

    function mountBoard(root: any, workspace: any, options: any) {
        const wanted = options && options.selected ? String(options.selected) : '';
        const board = {
            root, workspace: workspace || getWorkspace(), selected: wanted,
            refresh: async () => {},
        };
        boards.add(board);
        renderBoard(board);
        const timer = setInterval(() => { board.refresh().catch(() => {}); }, 5000);
        return () => {
            clearInterval(timer);
            boards.delete(board);
        };
    }

    return {
        infoOf,
        runTool,
        authorizeWrite,
        onTurnStarted,
        onTurnFinished,
        onTurnWaiting,
        handleEvent,
        mountBoard,
        openBoard,
        openApproval,
        refreshBoards,
        bootstrapSessionProjections,
    };
}
// createOrchestrationHost：组合根唯一需要的编排入口。把域懒创建、AI 适配器、
// 常驻事件订阅、看板挂载与启动投影都收在本模块，main.js 只保留接线一行。
export function createOrchestrationHost(deps: Parameters<typeof createOrchestrationDomain>[0]) {
    let domain: any = null;
    const ensure = () => {
        if (!domain) domain = createOrchestrationDomain(deps);
        return domain;
    };
    const adapter = {
        // 有编排归属的会话才需要域；infoOf 与写闸都 fail-closed，不能依赖“面板初始化时
        // 恰好创建过 domain”的隐式时序。
        infoOf: (session: any) => (session && session.orchestration ? ensure().infoOf(session) : null),
        runTool: (name: any, input: any, ctx: any) => ensure().runTool(name, input, ctx),
        // 编排会话本身 + 其派生的子代理（_orchestrationDerived）都走真写闸；两者皆非才放行。
        // 子代理不带 session.orchestration，旧判定会 fail-open 直接放行（owns 边界失效）。
        authorizeWrite: (session: any, path: any) => (session && (session.orchestration || session._orchestrationDerived)
            ? ensure().authorizeWrite(session, path)
            : Promise.resolve({allowed: true})),
        onTurnStarted: (session: any) => { if (domain) domain.onTurnStarted(session); },
        onTurnFinished: (session: any, fact: any) => { if (domain) domain.onTurnFinished(session, fact); },
        onTurnWaiting: (session: any, waiting: any) => { if (domain) domain.onTurnWaiting(session, waiting); },
        refreshProjections: () => ensure().bootstrapSessionProjections(),
    };
    function subscribe(appEvents: any, getWorkspace: any) {
        for (const eventName of [
            'orchestration-dispatch', 'orchestration-changed', 'orchestration-stop',
            'orchestration-arbiter-event', 'orchestration-arbiter-handoff', 'orchestration-audit',
        ]) {
            // 六类事件都按 payload.root 归属消费，而不是按「当前聚焦根」过滤：
            // harness 可以停在仓库 B，但仓库 A 的编排仍需要派发、唤醒仲裁、交接与停止。
            // 普通窗口在这里先按工作区档，等价于 onWorkspace；多工作区 harness 全收，
            // 具体处理器再按 payload.root 更新对应看板。
            appEvents.onApp(eventName, (payload: any) => {
                if (!payload) return;
                if (!isMultiWorkspace() && !acceptsWorkspace(payload.root, getWorkspace())) return;
                ensure().handleEvent(eventName, payload);
            });
        }
    }
    return {
        adapter,
        ensure,
        subscribe,
        mountBoard: (root: any, workspace: any, options: any) => ensure().mountBoard(root, workspace, options),
        bootstrapSessionProjections: () => ensure().bootstrapSessionProjections(),
    };
}
