// @ts-check
// 预测评价的跨视图契约。只通知同窗统计页重读，不在事件中传递预测正文。
export const SUGGESTION_VERDICTS = [
    {key:'exact', label:'正合我意', group:'good'},
    {key:'close', label:'方向对，需修改', group:'partial'},
    {key:'intent', label:'没猜中意图', group:'bad'},
    {key:'repeat', label:'重复已有内容', group:'bad'},
    {key:'voice', label:'不像我的语气', group:'bad'},
    {key:'verbose', label:'太长或太啰嗦', group:'bad'},
    {key:'unneeded', label:'此时不需要建议', group:'bad'},
] as const;
export const suggestionReviewEvents = new EventTarget();
export type SuggestionReview = {
    id:string; ts:number; shownAt:number; ratedAt:number; adoptedAt:number; outcomeAt:number;
    reason:typeof SUGGESTION_VERDICTS[number]['key']; text:string; surface:'panel'|'side';
    model:string; sourceModel:string; target:'helper'|'source'; protocol:string; policy:string;
    modelMs:number; style:boolean; behavior:boolean; adaptive:boolean; truncated:boolean;
    outcome:'shown'|'adopted'|'dismissed'|'direct'|'edited'|'abandoned'|'other';
    sentChars:number; sharedChars:number;
};
