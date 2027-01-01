// ai-helper-error.ts：仅为独立辅助模型的请求错误生成通知，节流和展示交给宿主。
// 只捕获发起时的模型标识，不保留连接配置，也不把服务端原文或会话内容送进消息中心。
import type {AuxTaskKind} from '../../core/ai-settings/helper-models.ts';

export type HelperErrorNotify = (title: string, body: string, options: {
    key: string; sessionId: string; kind: 'error'; toast: true;
}) => void;

const tasks = {title: '生成标题', summary: '会话摘要', suggest: '输入建议'};

function errorLabel(message: string): string {
    const code = /\bHTTP\s+(\d{3})\b/i.exec(message)?.[1];
    if (/entitlement exhausted|insufficient_quota|额度已?耗尽|余额不足/i.test(message)) {
        return code ? `额度不足（HTTP ${code}）` : '额度不足';
    }
    if (code === '429') return '请求受限（HTTP 429）';
    if (code === '401' || code === '403') return `认证或权限错误（HTTP ${code}）`;
    if (code) return `HTTP ${code}`;
    if (/超时|停滞|timed? ?out|deadline exceeded/i.test(message)) return '请求超时';
    if (/网络|连接|connect|network/i.test(message)) return '网络连接失败';
    return '请求失败，请查看调试控制台';
}

/** 跟随会话或失效回退时传 null；只在请求真实报错时调用返回的回调。 */
export function helperErrorReporter(notify: HelperErrorNotify | undefined, task: AuxTaskKind, sessionId: string,
    target: {account?: {id?: string; name?: string}; entry?: {id?: string; model?: string}} | null) {
    if (!notify || !target?.account || !target.entry) return undefined;
    const account = target.account.name || '';
    const model = target.entry.model || '';
    const key = `helper-error:${task}:${target.account.id || account}:${target.entry.id || model}`;
    return (message: string) => {
        // sendPredict 在主动取消时也会发 ai-error，而非 ai-done(stopped)。
        if (message === '预测请求未完成' || /^(?:context cancel[l]?ed|已取消|请求已取消|AbortError)$/i.test(message.trim())) return;
        const body = [account, model, errorLabel(message)].filter(Boolean).join(' · ');
        try {
            notify(`辅助模型 · ${tasks[task]}失败`, body, {key, sessionId, kind: 'error', toast: true});
        } catch (error) {
            // 通知不可用也不能中断标题排队、预测清理或压缩收尾。
            console.warn('[AI 辅助模型] 错误提醒投递失败', error);
        }
    };
}
