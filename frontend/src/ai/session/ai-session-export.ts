// ai-session-export.ts：手动导出会话为 Markdown（保存对话框 → 归档全量读回 → 文档构建）。
//
// 从 ai-panel.js:11222-11343 整体迁出（三段声明体 118 行）。
// 与自动对话日志（ai-session-disk.ts 的 buildConversationLogMarkdown）是两套语义，不要合并：
// 自动日志按轮追加、有归档截断与图片落盘规则；手动导出是一次性文档，含变更记录与归档全文。
//
// 三条既有契约（改动按「行为变化」评审）：
//   · **先弹保存对话框、后读侧车归档**——取消路径不能排在几十万行分页读回之后；
//   · 侧车读回失败**退化为内存归档**，导出不因侧车失败整体失败（用 omitted 提示缺了多少行）；
//   · 懒加载会话（`_stub`）先补水再导出，补水失败给用户可见错误，不许导出空文档。
import {archiveMediaReaders} from '../core/ai-archive-media.ts';
import {collectArchiveEvents} from './ai-archive-events.ts';
import {aiImageSrc, aiSafeFileStem} from '../core/ai-constants.ts';
import {splitTurnReminderPrefix} from '../chat/ai-turn-reminder.ts';
import {replaySessionLog} from './ai-session-store.ts';

/** 会话对象（值类型暂标 any：会话模型在 session-list-model.ts 与 store 之间尚未收口）。 */
type SessionLike = any;

/** 导出只用到后端文件面的三个方法；缺前两个按「当前版本不支持导出」处理，缺第三个退化为内存归档。 */
export type AISessionExportBackend = {
    SaveFileDialog?: (suggestedName: string) => Promise<string> | string;
    SaveFile?: (path: string, content: string, eol?: string, bom?: boolean, encoding?: string) => Promise<void> | void;
    AISessionReadArchive?: (id: any, offset: number, limit: number) => Promise<{total?: number; events?: string[]}>;
};

export type AISessionExportDeps = {
    backend: AISessionExportBackend;
    /** 面板当前查看的会话（**兜底**：显式 target 优先）。 */
    currentSession: () => SessionLike | null;
    /** 补懒加载会话的正文；成功返回 true。 */
    ensureSessionLoaded: (session: SessionLike) => Promise<boolean>;
    /** 用户可见提示（失败走第二参）。 */
    flash: (message: string, error?: boolean) => void;
    /**
     * 工具卡里 ask 的结构化渲染，与自动日志共用同一份实现（宿主注入，别在模块里再写一份）。
     * 它依赖 askStateLabel / askResultText 两个宿主文案口，所以只能是注入而非模块内纯函数。
     */
    appendAskMarkdown: (lines: string[], ask: any) => void;
};

export type AISessionExport = {
    exportSession: (target?: SessionLike) => void;
    loadAllArchivedForExport: (session: SessionLike) => Promise<{archived: SessionLike[]; omitted: number}>;
    buildSessionMarkdown: (
        session: SessionLike,
        archivedOverride?: SessionLike[],
        omittedArchived?: number,
    ) => string;
};

export function createAISessionExport(deps: AISessionExportDeps): AISessionExport {
    const {backend, currentSession, ensureSessionLoaded, flash, appendAskMarkdown} = deps;

    function exportSession(target?: SessionLike): void {
        const session = target && target.id ? target : currentSession();
        if (!session) return;
        // 懒加载会话：正文还没读上来，直接导出会是一份空文档
        if (session._stub) {
            ensureSessionLoaded(session).then((ok) => {
                if (!ok) {
                    flash('会话正文读取失败，无法导出：' + (session._loadError || ''), true);
                    return;
                }
                exportSession(session);
            });
            return;
        }
        const saveDialog = backend.SaveFileDialog;
        const saveFile = backend.SaveFile;
        if (!saveDialog || !saveFile) {
            flash('当前版本不支持导出会话', true);
            return;
        }
        // 持有本次导出的正文引用，等待文件选择期间冷会话可能已退回占位。
        const source = {...session};
        // 先弹保存对话框再读侧车：事故级侧车（数十万行）的分页读回可能要几秒，
        // 取消路径不能排在全部读回之后。
        Promise.resolve(saveDialog(aiSafeFileStem(session.title) + '.md')).then((path) => {
            if (!path) {
                flash('已取消导出');
                return;
            }
            // S1 消费点接线：全量读回侧车归档（vacuum 后归档正文只在 sidecar），再构建文档。
            return loadAllArchivedForExport(source).then(async (merged) => {
                for (const message of merged.archived) {
                    for (const image of (message as any).images || []) {
                        const read = archiveMediaReaders.get(image);
                        if (read && !image.data) await read();
                    }
                }
                const markdown = buildSessionMarkdown(source, merged.archived, merged.omitted);
                return Promise.resolve(saveFile(path, markdown, 'lf', false, 'utf-8')).then(() => {
                    flash('已导出会话：' + path);
                });
            });
        }).catch((e: any) => {
            flash('导出会话失败：' + ((e && e.message) || e), true);
        });
    }

    // 导出用全量归档：sidecar 分页读回（500 条/页）+ 内存归档（时间序在前）。
    // 读回失败退化为内存归档——导出不能因为侧车读失败而整体失败。
    // 注：分页读回与 ai-session-disk.ts 的 readArchivedPage 同源，后者在 disk 工厂闭包内、
    // 语义是「单页 + 探测总数」，与本处的「全量 + omitted 记账」不同；要收口成一处时先补行为测试。
    async function loadAllArchivedForExport(session: SessionLike): Promise<{archived: SessionLike[]; omitted: number}> {
        const memory: SessionLike[] = Array.isArray(session.archived) ? session.archived : [];
        const readArchive = backend.AISessionReadArchive;
        if (!readArchive) return {archived: memory, omitted: 0};
        try {
            const head = await readArchive(session.id, 0, 0);
            const total = Math.max(0, Number(head && head.total) || 0);
            if (!total) return {archived: memory, omitted: 0};
            const events = await collectArchiveEvents((offset, count) => readArchive(session.id, offset, count), head, 0, total, 500);
            const replay = events.length ? replaySessionLog(events.join('\n') + '\n') : replaySessionLog('');
            const archived = (replay.archived || []) as SessionLike[];
            return {archived: archived.concat(memory), omitted: Math.max(0, total - archived.length)};
        } catch (e) {
            // 尽力而为：侧车读失败时导出内存归档，不让整次导出失败（omitted=0 表示没有少算已知行）
            return {archived: memory, omitted: 0};
        }
    }

    function buildSessionMarkdown(
        session: SessionLike,
        archivedOverride?: SessionLike[],
        omittedArchived?: number,
    ): string {
        const lines: string[] = ['# ' + (session.title || 'AI 会话'), '', '> 导出时间：' + new Date().toLocaleString(), ''];
        if (session.summary && session.summary.text) {
            lines.push('## 会话摘要', '', session.summary.text, '');
        }
        for (const message of session.messages) {
            // 宿主注入块（轮末清单催促等）不进导出文档：那是模型上下文的内部维护信息
            if (message.silent) continue;
            if (message.role === 'tool') {
                lines.push('## 工具调用：' + (message.name || 'tool'), '');
                if (message.arguments) lines.push('参数：`' + message.arguments + '`', '');
                if (message.ask) appendAskMarkdown(lines, message.ask);
                lines.push('```text', message.content || '（无输出）', '```', '');
            } else if (message.role === 'user') {
                // 导出只保留用户正文：环境块是宿主注入的每轮状态，不进导出文档
                lines.push('## ' + (message.app && message.app.label ? '应用 · ' + message.app.label : '用户'), '',
                    splitTurnReminderPrefix(message.content || '').body, '');
                for (const image of message.images || []) {
                    const src = aiImageSrc(image);
                    if (src) lines.push('![图片](<' + src + '>)', '');
                    else if (image.logFile) lines.push('（图片已归档：`' + image.logFile + '`）', '');
                }
                for (const video of message.videos || []) {
                    if (video.file || video.logFile) lines.push('（视频已归档：`' + (video.file || video.logFile) + '`）', '');
                    else lines.push('（视频附件：' + (video.name || video.mime || 'video') + '）', '');
                }
            } else {
                lines.push('## AI' + (message.model ? '（' + message.model + '）' : ''), '');
                if (message.reasoning) {
                    lines.push('> 思考过程：', '>', '> ' + message.reasoning.replace(/\n/g, '\n> '), '');
                }
                lines.push(message.content || '', '');
                if (message.status === 'error' && message.error) lines.push('> 错误：' + message.error, '');
            }
            lines.push('---', '');
        }
        if (Array.isArray(session.changes) && session.changes.length) {
            lines.push('## 变更记录', '');
            for (const change of session.changes) {
                lines.push('- `' + (change.relPath || change.path) + '` +' + change.added + ' −' + change.removed +
                    ' · ' + new Date(change.time).toLocaleString());
            }
            lines.push('');
        }
        // 归档 = sidecar 全量（vacuum 前的历史）+ 内存归档（vacuum 后新增的压缩）。
        const archived: SessionLike[] = Array.isArray(archivedOverride)
            ? archivedOverride
            : (Array.isArray(session.archived) ? session.archived : []);
        if (archived.length) {
            lines.push('## 已归档消息（压缩前，不发送）', '');
            const omitted = Math.max(0, Number(omittedArchived) || 0);
            if (omitted) lines.push('> 另有 ' + omitted + ' 条归档行读取失败，未包含在本文档中。', '');
            for (const message of archived) {
                if (!message || !message.role) continue;
                const label = message.role === 'user'
                    ? (message.app && message.app.label ? '应用 · ' + message.app.label : '用户')
                    : (message.role === 'tool' ? ('工具：' + (message.name || '')) : 'AI');
                lines.push('### ' + label, '', message.content || '（无内容）', '');
            }
        }
        return lines.join('\n');
    }

    return {exportSession, loadAllArchivedForExport, buildSessionMarkdown};
}
