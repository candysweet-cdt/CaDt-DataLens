// cognition-bundle.ts：认知索引三工具的执行体（T1 自 ai-panel.js 的 executeToolInner switch 抽出）
// ——cognition_read / cognition_edit / cognition_status。
//
// 为什么这一族能搬（实测）：三个 case 的区间内只引用 6 个宿主符号
// （cognitionToolGate / cognitionWorkspace / cognitionCall / cognitionMod / stringList /
// resolveNeedsReread），且**没有预载依赖**——不需要 read-bundle 那套「先读后写」的缓冲校验，
// 也不碰上下文预载表。属于依赖面最干净的一批。
//
// 语义原样保留：
//   · 归属工作区一律取 cognitionWorkspace(ctx.session)（按会话根取卷，多工作区下各卷独立）；
//   · edit 的 base 由 cognitionMod.baseFor(sessionId) 自动附加，模型不可见（§4.3 CAS 基准）；
//   · 成功后 noteRead / noteEditSuccess 登记指纹，供下一轮 needsReread 判定；
//   · 「未建立索引」返回 res.hint（给模型的下一步建议），不是报错。
//
// 插桩顺序不在这里：计划模式闸 / mcp__ 旁路 / deny 兜底 / 查表 / 预载 全部留在
// executeToolInner 入口，本文件只接管「已经决定要执行这个工具之后」的那一段。

import {aiTextOf} from '../../core/ai-constants.ts';
// C 类纯函数：纯比较，无副作用（依赖倒置 R1）。
import {resolveNeedsReread} from '../../settings/ai-cognition.ts';

export type CognitionBundleDeps = {
    /** 开关 + 后端绑定检查；未启用时抛可读错误（文案含开启路径）。 */
    cognitionToolGate: () => void;
    /** 本会话对应的认知卷工作区。 */
    cognitionWorkspace: (session: any) => any;
    /** 后端调用（CognitionRead / CognitionEdit / CognitionStatus）。 */
    cognitionCall: (...args: any[]) => Promise<any>;
    /** 认知模块实例（noteRead / noteEditSuccess / baseFor）。 */
    /** 认知索引（E 类兄弟域收成窄端口）：本 bundle 只用到 CAS 基准与指纹登记三件事。 */
    cognition: {
        /** 取该会话的 CAS 基准（前端自动附加，模型不可见）。 */
        baseFor: (sessionId: string) => any;
        /** 登记一次读取（指纹）。 */
        noteRead: (sessionId: string, fingerprint: any) => void;
        /** 登记一次成功编辑（指纹）。 */
        noteEditSuccess: (sessionId: string, fingerprint: any) => void;
    };
    /** 把 input 里的字符串数组归一化。 */
    stringList: (value: any) => string[];
};

export function createCognitionToolHandlers(deps: CognitionBundleDeps) {
    return {
        cognition_read: async (input: any, ctx: any) => {
            deps.cognitionToolGate();
            const ws = deps.cognitionWorkspace(ctx?.session);
            const req = {paths: deps.stringList(input.paths), labels: deps.stringList(input.labels), query: aiTextOf(input.query).trim()};
            const res = await deps.cognitionCall('CognitionRead', ws, req);
            deps.cognition.noteRead(ctx && ctx.session ? ctx.session.id : '', res.fingerprint);
            if (!res.exists) return res.hint || '认知索引未建立';
            return res.text;
        },
        cognition_edit: async (input: any, ctx: any) => {
            deps.cognitionToolGate();
            const ws = deps.cognitionWorkspace(ctx?.session);
            const sessionId = ctx && ctx.session ? ctx.session.id : '';
            const entries = (Array.isArray(input.entries) ? input.entries : []).map((e: any) => ({
                path: aiTextOf(e && e.path).trim(),
                labels: deps.stringList(e && e.labels),
                f: aiTextOf(e && e.f).trim(),
                r: aiTextOf(e && e.r).trim(),
                a: aiTextOf(e && e.a).trim(),
                s: aiTextOf(e && e.s).trim(),
            })).filter((e: any) => e.path);
            const req = {
                op: aiTextOf(input.op).trim() || 'add',
                entries,
                meta: typeof input.meta === 'string' ? input.meta : '',
                ignore: typeof input.ignore === 'string' ? input.ignore : '',
                reason: aiTextOf(input.reason).trim(),
                base: deps.cognition.baseFor(sessionId), // CAS 基准：前端自动附加，模型不可见（§4.3）
            };
            const res = await deps.cognitionCall('CognitionEdit', ws, req);
            deps.cognition.noteEditSuccess(sessionId, res.fingerprint);
            const lines = ['已写入：' + res.entries + ' 条 / ' + res.bytes + ' 字节' +
                (res.bookkept ? '，baseline 簿记刷新 ' + res.bookkept + ' 条' : '') + '。',
            '卷指纹已登记为本会话 CAS base（下轮 edit 直接带它即可）。'];
            for (const w of (res.warnings || [])) lines.push('警告：' + w);
            return lines.join('\n');
        },
        cognition_status: async (input: any, ctx: any) => {
            deps.cognitionToolGate();
            const ws = deps.cognitionWorkspace(ctx?.session);
            const sessionId = ctx && ctx.session ? ctx.session.id : '';
            const res = await deps.cognitionCall('CognitionStatus', ws, input.verbose === true);
            const needs = resolveNeedsReread(deps.cognition.baseFor(sessionId), res.fingerprint);
            deps.cognition.noteRead(sessionId, res.fingerprint);
            if (!res.exists) return res.hint || '认知索引未建立';
            const driftLine = (label: string, list: any) => {
                let text = label + '：' + list.total;
                if (Array.isArray(list.samples) && list.samples.length) {
                    text += '（样例：' + list.samples.slice(0, 8).join('、') + (list.samples.length > 8 ? ' 等' : '') + '）';
                }
                return text;
            };
            const lines = [
                '认知索引：' + res.entries + ' 条 / ' + res.bytes + ' 字节（预算 ' + res.budgetEntries + ' / ' + res.budgetBytes + '）' +
                    (res.scene ? '，scene=' + res.scene : '') +
                    (res.badLines ? '，' + res.badLines + ' 条坏行被跳过' : '') +
                    (res.baselineGenerated ? '（本次顺手生成 baseline）' : ''),
                '卷指纹 ' + (res.fingerprint || '').slice(0, 12) + '…；needsReread=' +
                    (needs ? 'true（先 cognition_read 再 edit，否则 CAS 拒绝）' : 'false'),
                driftLine('Missing（工作区有文件、索引没条目）', res.missing),
                driftLine('Orphan（条目对应文件已不存在）', res.orphan),
                driftLine('Stale（文件变了、条目没跟）', res.stale),
                driftLine('Unbaselined（条目没跑校验）', res.unbaselined),
            ];
            if (res.scanTruncated) lines.push('工作区文件数超扫描预算，清单被截断（数据目录不建议建索引）。');
            return lines.join('\n');
        },
    };
}
