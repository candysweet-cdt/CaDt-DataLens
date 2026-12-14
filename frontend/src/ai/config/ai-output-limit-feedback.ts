import {applyOutputWindowLimit} from '../core/ai-config-model.ts';
import type {StreamTurnPort} from '../chat/ai-stream-event-handlers.ts';

type ModelEditorPorts = {
    profiles: () => ReadonlyArray<{models?: unknown[]}>;
    editorOpen: () => boolean;
    saveAndRefresh: () => void;
    flash: (text: string) => void;
    showNote: (text: string) => void;
};

// 只回写流启动时持有、仍在配置内的同一条目。同名模型或正在编辑的新配置不能被旧流覆盖。
export function createOutputLimitFeedback(ports: ModelEditorPorts): StreamTurnPort['handleParamAdjust'] {
    return (current, payload, onScreen) => {
        const message = String(payload?.message || '').trim() || '模型参数超出服务端上限，已自动调整并重试';
        const model = String(payload?.model || '').trim();
        const entry = current?.modelEntry;
        const linked = entry && entry.model === model &&
            ports.profiles().some(p => Array.isArray(p.models) && p.models.includes(entry));
        const saved = !ports.editorOpen() && !!linked && applyOutputWindowLimit(entry, payload?.value);
        if (saved) ports.saveAndRefresh();
        const text = saved
            ? message + '；设置里该模型的「最大输出」已更新。'
            : message + '（设置未改动，可在模型设置里手动调整「最大输出」）';
        ports.flash(text);
        if (onScreen) ports.showNote(text);
    };
}
