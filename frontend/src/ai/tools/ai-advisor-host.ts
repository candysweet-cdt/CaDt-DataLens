// ai-advisor-host.ts：把会话选型交给固定账号组装成一次纯文本请求。
// 不读取主轮提示词或工具，不跟随账号轮换；与主面板只通过查询和回调相接。
import {aiTextOf} from '../core/ai-constants.ts';
import {advisorReasoningScope, resolveAdvisorModel, supportsAdvisorSession} from '../core/ai-advisor-model.ts';
import {catalogHitForRequest, configForModel, type CatalogLookupSource} from '../core/ai-config-model.ts';
import {scopedReasoning} from '../core/ai-session-reasoning.ts';
import type {AIAppConfig, AIAppProfile} from '../core/ai-contract-types.ts';
import {mergePluginAIRequest} from '../../plugin/registries/plugin-ai-providers.ts';
import {createAIAdvisorRuntime} from './ai-advisor-runtime.ts';

type Session = {id?: string; advisorModelRef?: string} & Record<string, unknown>;
type HostDeps = {
    config: () => AIAppConfig;
    mainModel: (session: Session) => {profile?: AIAppProfile | null; entry?: {id?: string} | null} | null | undefined;
    catalog: CatalogLookupSource | null;
    ownsTurn: (stream: unknown) => boolean;
    sendChat: (id: string, cfg: any, messages: any[]) => unknown;
    stopChat: (id: string) => unknown;
    onDispatch?: () => void;
    readArchiveTail?: (id: string, cap: number) => Promise<unknown[]>;
};

export function createAIAdvisorHost(deps: HostDeps) {
    function selected(session: Session) {
        const config = deps.config();
        const main = deps.mainModel(session) || {};
        const resolved = resolveAdvisorModel(session.advisorModelRef, config, main);
        return resolved && aiTextOf(resolved.entry.model) ? {resolved, main, config} : null;
    }
    function targetOf(session: Session, requestId: string): {target: any} {
        const pick = selected(session);
        if (!pick) return {target: null};
        const {resolved, main, config} = pick;
        const hit = catalogHitForRequest(resolved.account, resolved.entry, deps.catalog);
        const entry = scopedReasoning(advisorReasoningScope(session), resolved.account, resolved.entry, hit, true);
        const base = configForModel(resolved.account, entry, config.idleTimeoutSec, hit);
        const body = {...base.extraBody};
        const stateless = (raw: Record<string, unknown>) => Object.fromEntries(Object.entries(raw || {}).filter(([key]) =>
            !['store', 'previous_response_id', 'conversation', 'prompt_cache_key', 'session_id', 'user',
                'model', 'tools', 'tool_choice', 'functions', 'function_call', 'parallel_tool_calls',
                'max_tokens', 'max_output_tokens', 'max_completion_tokens', 'stream',
                'messages', 'input', 'system', 'instructions'].includes(key.toLowerCase())));
        const cfg = mergePluginAIRequest({
            ...base,
            extraBody: stateless(body), systemPromptInject: '', BoundRoute: true,
        }, {accountId: resolved.account.id, sessionId: requestId});
        cfg.extraBody = stateless(cfg.extraBody || {});
        cfg.reasoningBody = stateless(cfg.reasoningBody || {});
        const account = resolved.account;
        return {target: {
            cfg, accountId: aiTextOf(account.id), accountName: aiTextOf(account.name) || aiTextOf(account.id),
            modelName: aiTextOf(resolved.entry.model), contextWindow: Number(resolved.entry.contextWindow) || 8192,
            mainPrivacy: (main as any).profile?.privacy, advisorPrivacy: account.privacy,
        }};
    }
    const runtime = createAIAdvisorRuntime({
        ownsTurn: stream => deps.ownsTurn(stream),
        target: (ctx, requestId) => supportsAdvisorSession(ctx.session) ? targetOf(ctx.session, requestId).target : null,
        send: (id, cfg, messages) => {
            const request = deps.sendChat(id, cfg, messages);
            // 同步发送返回后运行时才会写入本次顾问身份。
            if (deps.onDispatch) queueMicrotask(deps.onDispatch);
            return request;
        },
        stop: id => deps.stopChat(id),
    });
    return {
        available: (session: Session) => supportsAdvisorSession(session) && !!selected(session),
        consult: (input: Parameters<typeof runtime.consult>[0], ctx: Parameters<typeof runtime.consult>[1]) => {
            const read = deps.readArchiveTail;
            const {id, _archiveSidecarTotal} = ctx.session;
            const readArchive = read && Number(_archiveSidecarTotal) > 0 ? () => read(id, 200) : undefined;
            return runtime.consult(input, {...ctx, readArchive});
        },
        cancel: runtime.cancel,
        handleStreamEvent: runtime.handleStreamEvent,
    };
}
