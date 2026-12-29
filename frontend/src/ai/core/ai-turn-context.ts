// @ts-check
// 起轮交接的唯读数据。这里只保存现有渲染器的安全文案和小型元信息，
// 不持有编辑器对象、文件读句柄、用户消息或媒体，也不向消息历史登记新字段。
import {wrapTurnReminder} from '../chat/ai-turn-reminder.ts';

export type TurnSection = 'todos' | 'reminders' | 'plan' | 'goal' | 'workspace' | 'light' | 'attachments' |
    'cognition-index' | 'cognition-nudge' | 'time';

export type TurnContextMeta = {
    workspace: {loaded: boolean; files: number; views?: number; otherFiles?: number};
    attachments: {count: number; chars: number};
    taskTodos?: {count: number; doing: number; pending: number};
    reminders?: {count: number};
    planStatus?: {visible: boolean};
    cognition?: {chars: number; injected: boolean};
    cognitionNudge?: {chars: number};
    time?: {ts: number; tz: string; gapMs?: number};
};

export type TurnAuthorityStamp = string | readonly [
    systemText: string, personaBody: string | undefined, customInstructions: string | undefined, scopeInputs: string,
];

/** 完整值比较，不散列、不把长模板或已归一大段个性配置反复 JSON 编码。 */
export function sameTurnAuthorityStamp(a: TurnAuthorityStamp | null, b: TurnAuthorityStamp | null) {
    if (a === null || b === null) return false;
    if (typeof a === 'string' || typeof b === 'string') return a === b;
    return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

export type TurnContextSnapshot = Readonly<{
    text: string;
    meta: Readonly<TurnContextMeta>;
    sections: readonly TurnSection[];
}>;

export function collectTurnSections(freeze: boolean) {
    const sections: TurnSection[] = [];
    const blocks: string[] = [];
    const add = (section: TurnSection, text: string) => {
        sections.push(section);
        blocks.push(text);
    };
    const finish = (meta: TurnContextMeta): TurnContextSnapshot => {
        const result = {text: wrapTurnReminder(blocks.join('\n')), meta, sections};
        if (!freeze) return result;
        // 这些对象由本次采样直接创建，不共享宿主引用；不得冻结 session/DOM/配置。
        for (const value of Object.values(meta)) Object.freeze(value);
        Object.freeze(meta);
        Object.freeze(sections);
        return Object.freeze(result);
    };
    return {add, finish};
}

export function emptyTurnContext(): TurnContextSnapshot {
    return collectTurnSections(true).finish({workspace: {loaded: false, files: 0}, attachments: {count: 0, chars: 0}});
}
