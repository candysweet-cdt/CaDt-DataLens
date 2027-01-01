// ai-usage-ui.js：用量 UI 域——本轮用量浮层、统计行弹层（会话 / tokens）与用量合计 /
// 格式化纯函数。方案 V3 从 ai-panel.js 逐字搬移（docs/finished-plans/side-chat-tab.md §7.3）；
// 上下文弹层（ctx.ui.renderCtxPopover）依赖面板闭包过深（系统上下文组装 / 记忆缓存 / 附件），
// 留在面板，经 ctx 注入给 toggleStatsPop。
//
// sessionUsageTotals 是纯数据核：面板统计行、两个弹层、支线标签页统计行共用同一份口径。
// 格式化三件套（K/M tok、千分位、时长）原本是面板本地函数，这里收编为唯一来源。

import {accumulateUsage, emptyUsageAcc, normalizeArchivedUsage} from '../session/ai-session-store.ts';
import {overlayStack} from '../../core/ui/overlay-stack.ts';
import {iconSvg} from '../../core/icons.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';

import {aiFormatCompactTokens} from '../../core/conversation-policy.ts';
export {aiFormatCompactTokens};

// 面板与标签页共用统计行的数值口径，弹层仍读取原始用量。
export function conversationUsageStats(
    totals:{rounds:number;steps:number;speed:number;total:number;prompt:number;cached:number},
    estimate:{percent:number;tokens?:number;windowSize?:number},
){
    const {rounds,steps,speed,total,prompt,cached}=totals;
    return {rounds,steps,speed,total,
        cacheRate:prompt>0 && cached>0 ? Math.round(cached/prompt*100) : 0,
        ctxTokens:estimate.tokens ?? 0,windowSize:estimate.windowSize ?? 0,
        ctxPct:estimate.windowSize===0 ? 0 : Math.max(0,Math.round(estimate.percent*100)),
    };
}

export function aiFormatExactCount(value: any) {
    return Math.max(0, Math.round(Number(value) || 0)).toLocaleString('en-US');
}

export function aiFormatCompactDuration(ms: any) {
    const total = Math.max(0, Math.round(Number(ms) / 1000));
    if (total < 1) return '不到 1 秒';
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    if (hours) return hours + '小时' + (minutes ? minutes + '分' : '');
    if (minutes) return minutes + '分' + (seconds ? seconds + '秒' : '');
    return seconds + '秒';
}

// 本轮用量合计（totalTokens 缺失时用输入 + 输出兜底）
export function turnUsageTotal(message: any) {
    const usage = message && message.usage;
    if (!usage) return 0;
    const prompt = Number(usage.promptTokens) || 0;
    const completion = Number(usage.completionTokens) || 0;
    return Math.max(0, Number(usage.totalTokens) || (prompt + completion));
}

export function sessionUsageTotals(session: any) {
    // 逐条累加与归档累加器共用同一个 accumulateUsage 核（口径不会漂移）。
    const acc = emptyUsageAcc();
    const archivedUsage = normalizeArchivedUsage(session && session.archivedUsage);
    if (archivedUsage) {
        // 已有累加器：归档用量（含耗时 / TPS 采样）从快照恢复，只累加当前 messages，
        // 避免与仍在内存的归档重复计数；归档出栈 / 跨重启后也不回退。
        for (const key of Object.keys(acc)) {
            if (key in archivedUsage) (acc as Record<string, any>)[key] = (archivedUsage as Record<string, any>)[key];
        }
        for (const message of (session && session.messages) || []) accumulateUsage(acc, message);
    } else {
        // 旧会话（无累加器）：维持原口径，归档 + 当前消息全量累加，兼容历史数据。
        for (const message of ((session && session.archived) || []).concat((session && session.messages) || [])) {
            accumulateUsage(acc, message);
        }
    }
    // 有真实生成窗口就优先用它；否则退化为端到端吞吐（含 TTFT），仍远好过混入 turnMs。
    let speed = 0;
    if (acc.genCompletion > 0 && acc.genMs > 0) {
        speed = Math.round(acc.genCompletion / (acc.genMs / 1000));
    } else if (acc.e2eCompletion > 0 && acc.e2eMs > 0) {
        speed = Math.round(acc.e2eCompletion / (acc.e2eMs / 1000));
    }
    return {
        rounds: acc.rounds, steps: acc.steps, prompt: acc.prompt, completion: acc.completion,
        total: acc.total, cached: acc.cached, turnMs: acc.turnMs,
        modelMs: acc.modelMs, toolMs: acc.toolMs, hasTools: acc.hasTools,
        ttftAvg: acc.ttftCount ? acc.ttftMs / acc.ttftCount : 0,
        speed,
        speedKind: acc.genCompletion > 0 && acc.genMs > 0 ? 'gen' : (speed > 0 ? 'e2e' : ''),
    };
}

// 打开弹层时再取当前会话。子代理可以按自己的运行记录补齐统计，视图只消费合计值。
export function currentUsageReader(currentSession: () => any, totals = sessionUsageTotals) {
    return () => {
        const session = currentSession();
        return session ? totals(session) : null;
    };
}

export type AIUsageUIDeps = {
    ui: Pick<AIUiPort, 'renderCtxPopover'>;
    currentTotals: ReturnType<typeof currentUsageReader>;
    /** 面板的元素引用集合（不是单个元素：带 sessionPop / tokenPop / ctxPop / statsSessionBtn …）。
     *  各模块用到的属性不同，且是宿主与模块间的内部约定，保持 any。 */
    el: any;
};

export function createAIUsageUI(ctx: AIUsageUIDeps) {
    const el = ctx.el;

    // ---------- 本轮用量浮层 ----------

    let turnUsagePop: HTMLElement | null = null;
    let turnUsageAnchor: HTMLElement | null = null;
    let turnUsageDismiss: (() => void) | null = null;
    // 页面级浮层的弹层栈条目（body 浮层，popover 档）：Esc 由栈按层序退
    let turnUsageStackHandle: { dispose: Function } | null = null;

    function closeTurnUsagePop() {
        if (turnUsageStackHandle) {
            turnUsageStackHandle.dispose();
            turnUsageStackHandle = null;
        }
        if (turnUsageDismiss) {
            const dispose = turnUsageDismiss;
            turnUsageDismiss = null;
            dispose();
        }
        if (turnUsagePop) {
            turnUsagePop.remove();
            turnUsagePop = null;
        }
        turnUsageAnchor = null;
    }

    function showTurnUsagePop(anchor: any, message: any) {
        closeTurnUsagePop();
        if (!anchor || !message) return;
        const usage = message.usage || {};
        const prompt = Math.max(0, Number(usage.promptTokens) || 0);
        const cached = Math.max(0, Number(usage.cachedTokens) || 0);
        const cacheWrite = Math.max(0, Number(usage.cacheWriteTokens) || 0);
        const completion = Math.max(0, Number(usage.completionTokens) || 0);
        const total = turnUsageTotal(message);
        const uncached = Math.max(0, prompt - cached);
        const hitRate = prompt > 0 && cached > 0 ? Math.min(100, cached / prompt * 100) : -1;

        const pop = document.createElement('div');
        pop.className = 'ai-turn-usage';
        const head = document.createElement('div');
        head.className = 'ai-turn-usage-head';
        const title = document.createElement('span');
        title.className = 'ai-turn-usage-title';
        const glyph = document.createElement('span');
        glyph.className = 'ai-turn-usage-icon';
        glyph.innerHTML = iconSvg('database');
        title.append(glyph, document.createTextNode('本轮用量'));
        const sum = document.createElement('b');
        sum.textContent = aiFormatExactCount(total) + ' tok';
        head.append(title, sum);
        pop.appendChild(head);

        const rows = document.createElement('div');
        rows.className = 'ai-turn-usage-rows';
        const row = (label: any, value: any, mono?: any) => {
            const line = document.createElement('div');
            line.className = 'ai-turn-usage-row';
            const name = document.createElement('span');
            name.textContent = label;
            const val = document.createElement('span');
            val.className = 'ai-turn-usage-value' + (mono ? ' num' : '');
            val.textContent = value;
            line.append(name, val);
            rows.appendChild(line);
        };
        const provider = [message.modelAccount, message.model].filter(Boolean).join(' / ');
        row('提供方 / 模型', provider || '—');
        row('缓存命中', hitRate >= 0 ? hitRate.toFixed(1) + '%' : '—');
        row('未缓存输入', aiFormatExactCount(uncached) + ' tok', true);
        row('缓存读取', aiFormatExactCount(cached) + ' tok', true);
        row('缓存写入', aiFormatExactCount(cacheWrite) + ' tok', true);
        row('输出', aiFormatExactCount(completion) + ' tok', true);
        if (message.desktopToolTokens) {
            row('桌面工具定义（估算）', aiFormatExactCount(message.desktopToolTokens) + ' tok', true);
            row('首 Token 等待', aiFormatCompactDuration(message.firstTokenMs), true);
            row('推理 Token', aiFormatExactCount(usage.reasoningTokens || 0) + ' tok', true);
        }
        pop.appendChild(rows);
        document.body.appendChild(pop);

        const rect = anchor.getBoundingClientRect();
        const width = pop.offsetWidth || 300;
        const height = pop.offsetHeight || 200;
        const left = Math.min(Math.max(8, rect.left - 6), Math.max(8, window.innerWidth - width - 8));
        let top = rect.top - height - 8;
        if (top < 8) top = Math.min(rect.bottom + 8, Math.max(8, window.innerHeight - height - 8));
        pop.style.left = Math.round(left) + 'px';
        pop.style.top = Math.round(top) + 'px';
        turnUsagePop = pop;
        turnUsageAnchor = anchor;

        // 面板滚动 / 换会话 / 点别处 / Esc 都收起；滚轮滚动时浮层会脱锚，直接关。
        // Esc 归全局弹层栈（body 浮层，popover 档），不再自挂 keydown。
        const onScroll = () => closeTurnUsagePop();
        window.addEventListener('scroll', onScroll, true);
        window.addEventListener('resize', onScroll);
        turnUsageDismiss = () => {
            window.removeEventListener('scroll', onScroll, true);
            window.removeEventListener('resize', onScroll);
        };
        if (turnUsageStackHandle) turnUsageStackHandle.dispose();
        turnUsageStackHandle = overlayStack.open({
            id: 'ai-turn-usage', kind: 'popover', el: pop,
            closeOnOutsideClick: true,
            // 选择器而非节点快照：徽标在浮层存活期间可能被重渲染（换会话/刷新），动态判定才不误关
            anchors: ['[data-ai-act="usage"]'],
            onClose: () => { closeTurnUsagePop(); return true; },
        });
    }

    // 面板的用量徽标点击做「同一个徽标再点 = 关」判定用
    function matchesAnchor(node: any) {
        return !!turnUsagePop && turnUsageAnchor === node;
    }

    /** 浮层锚点是否仍在 DOM 里（增量重绘据此决定保留还是关闭，B4）。 */
    function anchorConnected(): boolean {
        return !!turnUsagePop && !!turnUsageAnchor && turnUsageAnchor.isConnected !== false;
    }

    // ---------- 统计行弹层（会话 / tokens；ctx 弹层正文在面板） ----------

    let openStatsPop = '';

    function statsPopEl(kind: any) {
        if (kind === 'session') return el.sessionPop;
        if (kind === 'token') return el.tokenPop;
        return el.ctxPop;
    }

    function statsPopBtn(kind: any) {
        if (kind === 'session') return el.statsSessionBtn;
        if (kind === 'token') return el.statsTokenBtn;
        return el.ctxBtn;
    }

    function hideStatsPops() {
        for (const kind of ['session', 'token', 'ctx']) {
            const pop = statsPopEl(kind);
            if (pop) pop.classList.add('hidden');
        }
        openStatsPop = '';
    }

    function hideCtxPop() {
        hideStatsPops();
    }

    function positionStatsPop(kind: any) {
        const pop = statsPopEl(kind);
        const btn = statsPopBtn(kind);
        if (!pop || !btn || !el.statsWrap) return;
        const wrapRect = el.statsWrap.getBoundingClientRect();
        const btnRect = btn.getBoundingClientRect();
        const width = pop.offsetWidth || 308;
        const left = Math.max(0, Math.min(Math.max(0, wrapRect.width - width), btnRect.left - wrapRect.left));
        pop.style.left = left + 'px';
        pop.style.right = 'auto';
    }

    function renderSessionPopover() {
        if (!el.sessionPop) return;
        const totals = ctx.currentTotals();
        if (!totals) return;
        if (el.sessionPopTurns) el.sessionPopTurns.textContent = totals.rounds + ' 轮 ' + totals.steps + ' 步';
        if (el.sessionModel) el.sessionModel.textContent = totals.modelMs > 0 ? aiFormatCompactDuration(totals.modelMs) : '—';
        if (el.sessionTools) el.sessionTools.textContent = totals.hasTools ? aiFormatCompactDuration(totals.toolMs) : '—';
        if (el.sessionTtft) {
            el.sessionTtft.textContent = totals.ttftAvg > 0
                ? (totals.ttftAvg < 1000 ? (totals.ttftAvg / 1000).toFixed(2) : (totals.ttftAvg / 1000).toFixed(1)) + ' 秒'
                : '—';
        }
        if (el.sessionTps) {
            el.sessionTps.textContent = totals.speed > 0 ? totals.speed + ' tok/s' : '—';
            // gen = 纯生成速度（已扣除首 token 延迟）；e2e = 端到端吞吐（无流式时间戳时的兜底）
            el.sessionTps.dataset.tip = totals.speedKind === 'gen'
                ? '生成速度：输出 tokens ÷（模型往返耗时 − 首 token 延迟）'
                : (totals.speedKind === 'e2e'
                    ? '端到端吞吐：输出 tokens ÷ 模型往返耗时（含首 token 延迟）'
                    : '');
        }
    }

    function renderTokenPopover() {
        if (!el.tokenPop) return;
        const totals = ctx.currentTotals();
        if (!totals) return;
        const total = totals.total || (totals.prompt + totals.completion);
        const uncached = Math.max(0, totals.prompt - totals.cached);
        const hitRate = totals.prompt > 0 && totals.cached > 0 ? Math.round(totals.cached / totals.prompt * 100) : -1;
        if (el.tokenPopTotal) el.tokenPopTotal.textContent = total > 0 ? aiFormatExactCount(total) + ' tok' : '—';
        if (el.tokenHit) el.tokenHit.textContent = hitRate >= 0 ? hitRate + '%' : '—';
        if (el.tokenUncached) el.tokenUncached.textContent = totals.prompt > 0 ? aiFormatExactCount(uncached) + ' tok' : '—';
        if (el.tokenCached) el.tokenCached.textContent = totals.cached > 0 ? aiFormatExactCount(totals.cached) + ' tok' : '—';
        if (el.tokenOutput) el.tokenOutput.textContent = totals.completion > 0 ? aiFormatExactCount(totals.completion) + ' tok' : '—';
    }

    function toggleStatsPop(kind: any) {
        if (openStatsPop === kind) {
            hideStatsPops();
            return;
        }
        hideStatsPops();
        const pop = statsPopEl(kind);
        if (!pop) return;
        pop.classList.remove('hidden');
        openStatsPop = kind;
        positionStatsPop(kind);
        if (kind === 'ctx') void ctx.ui.renderCtxPopover(true);
        else if (kind === 'session') renderSessionPopover();
        else renderTokenPopover();
    }

    function toggleCtxPop() {
        toggleStatsPop('ctx');
    }

    return {
        closeTurnUsagePop,
        showTurnUsagePop,
        matchesAnchor,
        anchorConnected,
        openStatsPopKind: () => openStatsPop,
        statsPopEl,
        hideStatsPops,
        hideCtxPop,
        positionStatsPop,
        renderSessionPopover,
        renderTokenPopover,
        toggleStatsPop,
        toggleCtxPop,
        // 面板按 usageMod.sessionUsageTotals 转发（ai-panel.js 的别名），漏了这行启动即
        // TypeError: usageMod.sessionUsageTotals is not a function。统计口径仍是模块级纯函数。
        sessionUsageTotals,
    };
}
