// ai-session-diagnostics.ts：会话数据诊断对话框（会话日志的体检报告）。
//
// 2026-12-03 架构评估提交 10（原 ai-panel.js 的 showSessionDiagnostics，95 行）。
//
// 它自己不做任何记录，只是把「磁盘上那条 JSONL 现在长什么样」翻译成人能读的一页：
// 字节 / 行数 / 事件直方图 / 重放结果（live、archived、issues、撕裂尾）/ 归档侧车条数 /
// 内存态对照 / 加载错误 / 搜索索引状态。排查「这条会话为什么少了几条」「为什么搜索不到」
// 时，这一页就是第一现场——所以每一项都要如实报告，宁可写「不可用（缺绑定）」也不要省略
// （省略会让人以为没问题）。
//
// 交互上有一个刻意的设计：**先弹对话框再填内容**。长会话的读取 / 重放可能要几秒，
// 点完毫无变化会被当成没点上；同理 `pre` 与复制按钮由本函数自己持有，中途关掉对话框
// 或连点两次时更新已脱离 DOM 的节点无害，也不会覆盖别的对话框。
import {replaySessionLog} from './ai-session-store.ts';
import {aiTextOf, aiFormatBytes} from '../core/ai-constants.ts';

type SessionLike = any;

export type AISessionDiagnosticsDeps = {
    currentSession: () => SessionLike | null;
    ensureOpen: () => void;
    storageMode: () => string;
    /** 后端会话接口（AISessionRead / Reindex / IndexStats / ReadArchive 可能缺）。 */
    backend: any;
    showNote: (text: string, isError?: boolean) => void;
    flash: (text: string, isError?: boolean) => void;
    dialogNode: (tag: string, className: string, text?: string) => any;
    dialogButton: (label: string, className: string, onClick: () => void) => any;
    openAIDialog: (title: string, nodes: any[], buttons: any[]) => void;
    closeAIDialog: () => void;
    copyText: (text: string) => Promise<any>;
};

export type AISessionDiagnostics = {
    show: (session?: SessionLike | null) => Promise<void>;
};

export function createAISessionDiagnostics(deps: AISessionDiagnosticsDeps): AISessionDiagnostics {
    async function show(session?: SessionLike | null): Promise<void> {
        const target = session || deps.currentSession();
        if (!target) return;
        deps.ensureOpen();
        const backend = deps.backend;
        if (!backend.AISessionRead) {
            deps.showNote('当前版本不支持会话诊断。', true);
            return;
        }
        // 长会话的读取 / 重放 / 逐行解析可能要几秒，先弹对话框给出「分析中」反馈，
        // 否则点击后界面毫无变化，用户会以为没点上。模式同 showPromptDialog：先开后填。
        const pre = deps.dialogNode('pre', 'ai-diagnostic-pre', '正在分析会话数据…');
        let text = '';
        const copyBtn = deps.dialogButton('复制诊断信息', 'dlg-btn', () => {
            if (!text) { deps.flash('诊断信息还在生成中…'); return; }
            Promise.resolve(deps.copyText(text)).then(() => deps.flash('诊断信息已复制')).catch(() => deps.flash('复制失败', true));
        });
        copyBtn.disabled = true;
        deps.openAIDialog('会话数据诊断', [pre], [
            deps.dialogButton('重建搜索索引', 'dlg-btn', async () => {
                if (!backend.AISessionReindex) return;
                try {
                    const count = await backend.AISessionReindex();
                    deps.flash('搜索索引已重建：' + count + ' 个会话');
                } catch (e: any) {
                    deps.flash('重建索引失败：' + ((e && e.message) || e), true);
                }
            }),
            copyBtn,
            deps.dialogButton('关闭', 'dlg-btn primary', deps.closeAIDialog),
        ]);
        let raw = '';
        let readError = '';
        try {
            raw = await backend.AISessionRead(target.id) || '';
        } catch (e: any) {
            readError = (e && e.message) || String(e);
        }
        const replay = replaySessionLog(raw);
        const bytes = raw ? new TextEncoder().encode(raw).length : 0;
        const lines = raw ? raw.split('\n').filter((line: string) => line.trim()).length : 0;
        const counts = new Map<string, number>();
        for (const line of raw.split('\n')) {
            if (!line.trim()) continue;
            try {
                const event = JSON.parse(line);
                const type = aiTextOf(event && event.t) || '?';
                counts.set(type, (counts.get(type) || 0) + 1);
            } catch (e) { /* 坏行由 replay 的 issues 计数负责报告，这里只统计能解析的 */ }
        }
        const eventText = Array.from(counts.entries()).map(([type, count]) => type + '×' + count).join(' · ') || '—';
        let indexLine = '搜索索引：未建立';
        if (backend.AISessionIndexStats) {
            try {
                const stats = await backend.AISessionIndexStats();
                if (!stats.exists) {
                    indexLine = '搜索索引：未建立（首次搜索时创建）';
                } else {
                    indexLine = '搜索索引：' + Number(stats.sessions || 0) + ' 会话 / ' + Number(stats.messages || 0) + ' 条 / 脏 ' +
                        Number(stats.dirty || 0) + ' / ' + Math.round(Number(stats.bytes || 0) / 1024) + ' KB（' + aiFormatBytes(stats.bytes) + '）' +
                        (stats.trigram ? ' / trigram' : ' / LIKE');
                }
            } catch (e: any) {
                indexLine = '搜索索引：不可用（' + ((e && e.message) || e) + '）';
            }
        }
        text = [
            '会话：' + (target.title || '新会话'),
            'ID：' + target.id,
            '工作区：' + (target.workspace || '（未绑定）'),
            '存储模式：' + deps.storageMode(),
            '正文：' + bytes + ' 字节（' + aiFormatBytes(bytes) + '）/ ' + lines + ' 行',
            '事件：' + eventText,
            '重放：live ' + replay.messages.length + ' / archived ' + replay.archived.length +
                ' / issue ' + replay.issues + ' / 撕裂尾 ' + (replay.torn ? '是' : '否'),
            '归档侧车：' + await (async () => {
                if (!backend.AISessionReadArchive) return '不可用（缺绑定）';
                try {
                    const page = await backend.AISessionReadArchive(target.id, 0, 0);
                    if (!page || !page.total) return '无（未整理过）';
                    return page.total + ' 条（archive.v1.jsonl）';
                } catch (e: any) {
                    return '读取失败（' + ((e && e.message) || e) + '）';
                }
            })(),
            '内存：live ' + (target._stub ? '(未载入)' : (target.messages || []).length) + ' / archived ' +
                (target._stub ? '(未载入)' : (target.archived || []).length) +
                ' / mids ' + ((target._mids || []).length + '/' + (target._archivedMids || []).length),
            '摘要：' + (target.summary && target.summary.text ? target.summary.text.length + ' 字符' : '无'),
            '加载错误：' + (readError || target._loadError || '无'),
            indexLine,
        ].join('\n');
        // 只更新自己持有的节点：若用户中途关掉对话框或连点两次，更新已脱离 DOM 的节点无害，也不会覆盖别的对话框
        pre.textContent = text;
        copyBtn.disabled = false;
    }

    return {show};
}
