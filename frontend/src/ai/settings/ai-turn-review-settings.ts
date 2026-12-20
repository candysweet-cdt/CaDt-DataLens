import {createButton, createNumber, createSwitch} from '../../core/ui/public.ts';
import {normalizeTurnReviewPolicy, type ReviewPolicy, type TurnReviewBridge} from '../chat/ai-turn-review.ts';

export function bindTurnReviewSettings(deps: {
    backend: TurnReviewBridge;
    config: () => unknown;
    apply: (policy: ReviewPolicy) => void;
    context: () => {id: string; root: string};
    confirm: (text: string, action: () => void) => void;
    status: (text: string) => void;
}) {
    const slot = (id: string) => document.getElementById('turn-review-' + id + '-slot');
    if (!slot('capture')) return {refresh: () => {}};
    const captureCtl = createSwitch({id:'ai-opt-turn-review-capture', attrs:{'aria-label':'保存本轮差异'}});
    const historyCtl = createSwitch({id:'ai-opt-turn-review-history', attrs:{'aria-label':'保留多个变更轮次'}});
    const count = createNumber({id:'ai-opt-turn-review-max', value:100, min:1, max:500, unit:'轮',
        attrs:{'aria-label':'每会话轮数上限'}});
    const days = createNumber({id:'ai-opt-turn-review-days', value:7, min:1, max:365, unit:'天',
        attrs:{'aria-label':'正文保留天数'}});
    const clear = createButton({label:'清理正文'});
    clear.id = 'ai-opt-turn-review-clear';
    const capture = captureCtl.control, history = historyCtl.control;
    slot('capture')?.replaceChildren(captureCtl.element);
    slot('history')?.replaceChildren(historyCtl.element);
    slot('max')?.replaceChildren(count.element);
    slot('days')?.replaceChildren(days.element);
    slot('clear')?.replaceChildren(clear);
    const refresh = () => {
        const prefs = normalizeTurnReviewPolicy(deps.config());
        if (capture) capture.checked = prefs.capture;
        if (history) history.checked = prefs.history;
        count.setValue(prefs.maxTurns); count.element.hidden = !prefs.history;
        days.setValue(prefs.days);
        if (clear) { const ctx = deps.context(); clear.disabled = !deps.backend.AITurnReviewClear || !ctx.id || !ctx.root; }
    };
    const change = () => {
        if (!capture || !history || !count || !days) return;
        const before = normalizeTurnReviewPolicy(deps.config());
        const nextHistory = history.checked;
        const wantedDays = nextHistory !== before.history && before.days === (before.history ? 30 : 7)
            ? (nextHistory ? 30 : 7) : days.value;
        const next = normalizeTurnReviewPolicy({capture: capture.checked, history: nextHistory,
            maxTurns: count.value, days: wantedDays});
        const ctx = deps.context();
        const apply = () => {
            deps.apply(next); refresh();
            deps.status('已保存差异保留设置。');
            if (deps.backend.AITurnReviewPolicy && ctx.id && ctx.root) {
                void deps.backend.AITurnReviewPolicy(ctx.id, ctx.root, next.history, next.maxTurns, next.days)
                    .catch(() => deps.status('保留设置已保存，当前会话未能立即应用。'));
            }
        };
        if ((before.history && !next.history) || next.days < before.days || next.maxTurns < before.maxTurns) {
            refresh();
            deps.confirm('缩短保留范围可能清理当前会话的差异正文，聊天和卡片不会删除。', apply);
        } else apply();
    };
    for (const el of [capture, history, count.control, days.control]) el?.addEventListener('change', change);
    clear?.addEventListener('click', () => {
        const ctx = deps.context();
        if (!ctx.id || !ctx.root || !deps.backend.AITurnReviewClear) return;
        deps.confirm('清理这个会话的差异正文？聊天和记录卡不会删除，清理后无法恢复。', () => {
            void deps.backend.AITurnReviewClear?.(ctx.id, ctx.root).then(() => deps.status('当前会话的差异正文已清理。'))
                .catch(() => deps.status('未能清理当前会话的差异正文。'));
        });
    });
    return {refresh};
}
