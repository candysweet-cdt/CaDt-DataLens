// 单次预测的自评与后续行为。按请求串行保存，避免刚评价就采纳、改评、撤回时乱序落库。
// 未评价只保留内存中的行为计数，原句仅在点击评价后进入本地统计库。
import {suggestionReviewEvents, type SuggestionReview} from '../../core/ai-settings/suggestion-review.ts';

type Sample = Pick<SuggestionReview,'id'|'ts'|'model'|'sourceModel'|'target'|'protocol'|'policy'|'style'|'behavior'|'adaptive'|'text'|'modelMs'|'truncated'>;
type Reason = SuggestionReview['reason'];
type Rating = Pick<SuggestionReview,'reason'|'surface'|'ratedAt'>;

export function createPredictionReview(sample:Sample, write:((payload:string)=>unknown)|undefined, now:()=>number, warn:(text:string)=>void) {
    let rating:Rating | undefined;
    let pendingEdits = 0;
    let behavior:Pick<SuggestionReview,'shownAt'|'adoptedAt'|'outcomeAt'|'outcome'|'sentChars'|'sharedChars'> = {
        shownAt:0, adoptedAt:0, outcomeAt:0, outcome:'shown', sentChars:0, sharedChars:0,
    };
    let queue = Promise.resolve();
    function enqueue(operation:()=>Promise<void>) {
        const task = queue.then(operation);
        queue = task.catch(() => warn('[AI 预测] 评价写入失败'));
        return task;
    }
    async function save(next?:Rating) {
        if (!write) throw new Error('当前版本不支持保存评价');
        const review = next ? {...sample,...next,...behavior} : {id:sample.id};
        const error = await write(JSON.stringify({suggestionEvent:next ? 'review' : 'unreview', review}));
        if (error) throw new Error(String(error));
        rating = next;
        suggestionReviewEvents.dispatchEvent(new Event('change'));
    }
    function observe(outcome:SuggestionReview['outcome'],sentChars=0,sharedChars=0) {
        const at = Math.max(now(),sample.ts);
        behavior = {...behavior,outcome,outcomeAt:at,sentChars,sharedChars};
        if (outcome === 'shown') behavior.shownAt = at;
        if (outcome === 'adopted') behavior.adoptedAt = at;
        // 排在可能尚未写完的评价之后；撤回后不再写入。
        if (outcome !== 'shown' && (rating || pendingEdits)) void enqueue(async () => { if (rating) await save(rating); });
    }
    function edit(surface:Rating['surface'],current:()=>boolean) {
        return {reason:rating?.reason, set(reason?:Reason) {
            if (!current()) return Promise.reject(new Error('这条预测已失效'));
            const next = reason ? {reason,surface,ratedAt:Math.max(now(),behavior.shownAt)} : undefined;
            pendingEdits++;
            return enqueue(() => save(next)).finally(() => { pendingEdits--; });
        }};
    }
    return {edit,observe,get tracking(){return !!rating || pendingEdits > 0;}};
}

export type PredictionReviewEditor = ReturnType<ReturnType<typeof createPredictionReview>['edit']>;
