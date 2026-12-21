// file-write-bundle.ts：文件写路径三工具的执行体（T2 自 ai-panel.js 的 executeToolInner switch 抽出）
// ——write_file / edit_file / delete_path。
//
// 为什么这一族是一支：三者共用同一条「解析路径 → 校验前置 → 算 diff → 走 applyWorkspaceWrite /
// applyDelete」的链路，拆成三支会让那条链路的每个环节各出现三次。依赖面 14 个宿主符号，
// 全部是「已存在的函数/绑定」，没有一件是「闭包里临时算出来的」。
//
// 语义原样保留（这几处都是踩过坑的，改动前先看注释）：
//   · write_file 的陈旧缓冲防护：本会话没读过、或读取后文件被外部改过 → 拒绝整体覆盖；
//     但内容与磁盘完全相同时先返回「未变化」，不弹审批。
//   · wipe-guard 写前快照必须在**落盘之前**完成，且是尽力而为（失败不阻断写入）——
//     否则备份下来的是写后的内容。
//   · edit_file 的「已替换 N 处」只在真正落盘后补：被权限闸拦下时 msg 是拒绝说明，
//     拼上去会变成「已拒绝（已替换 3 处）」这种自相矛盾的话。兼容降级匹配（引号/空白
//     归一化、行尾空白）命中时同样只在落盘后追加「匹配方式」说明，提示模型核对。
//   · delete_path 的整单失败语义：任一条解析失败就整单拒绝、不发卡——用户批准的是完整清单，
//     部分有效会造成「批的卡和删的东西不一致」。
//
// 插桩顺序不在这里（计划模式闸 / mcp__ 旁路 / deny 兜底 / 查表 / 预载 留在 executeToolInner）。

import {aiTextOf} from '../../core/ai-constants.ts';
// C 类纯校验：9 处消费者共用同一段正则（依赖倒置 R1）。
import {assertNotCognitionPath} from '../../settings/ai-cognition.ts';

// C 类纯函数：原本经 deps 传入，现直接 import（依赖倒置 R1）。
import {checkWriteFresh} from '../../security/ai-write-guard.ts';
import {computeLineDiff, diffStats, buildDiffPreview} from '../../chat/ai-diff-view.ts';
import {locateEditTarget, collectDeleteTargets} from '../ai-file-tools.ts';
// 附加目录成员的限定名（api::src/x.json）：回执里显示它，真实路径仍由 path 承载。
import {workspaceMemberLabel} from '../../core/ai-workspace-paths.ts';

// 非精确命中时回执里追加的说明（只在真正落盘后拼；exact / crlf 是既有行为不另加说明）。
const EDIT_MATCH_NOTES: Record<string, string> = {
    normalized: '（匹配方式：按引号/空白变体归一化命中，请核对改动）',
    'line-trim': '（匹配方式：忽略行尾空白命中，请核对改动）',
};

export type FileWriteBundleDeps = {
    /** 路径解析与受限读：越界判定、相对化、可写上限、读现有文件、会话作用域根。 */
    fs: {
        /** 解析写入路径（越界判定 + 应用数据目录敏感性）。 */
        resolveWritePath: (...args: any[]) => Promise<any>;
        /** 绝对路径 → 相对路径。 */
        relPath: (...args: any[]) => string;
        /** 可写上限（256KB）。 */
        writeLimit: number;
        /** 读现有文件（不存在返回 exists:false，不抛）。 */
        readOptional: (path: string) => Promise<any>;
        /** 会话作用域根（相对路径与 wipe-guard 快照都用它）。 */
        scopeRoot: (session: any) => string;
    };
    /** wipe-guard 实例（可能为空）。 */
    wipeguard: () => any;
    /** 写盘与删除的编排（审批 / 隔离闸 / 落盘都在里面）。 */
    ops: {
        /** 统一写盘。 */
        applyWrite: (...args: any[]) => Promise<string>;
        /** 统一删除（审批卡 + 回收站 / 永久删除）。 */
        applyDelete: (...args: any[]) => Promise<string>;
        /** 单条删除目标解析（路径校验 / 敏感性 / 是否存在）。 */
        resolveDeleteEntry: (...args: any[]) => Promise<any>;
        /** 删除条数上限。 */
        deletePathsLimit: number;
    };
};

export function createFileWriteToolHandlers(deps: FileWriteBundleDeps) {
    return {
        write_file: async (input: any, ctx: any) => {
            if (!ctx || !ctx.session || !ctx.toolMessage) throw new Error('写操作缺少会话上下文');
            const resolved = await deps.fs.resolveWritePath(input.path, ctx.session);
            const path = resolved.path;
            const outOfWorkspace = resolved.outOfWorkspace;
            const appDataSensitive = resolved.appDataSensitive;
            const relPath = deps.fs.relPath(deps.fs.scopeRoot(ctx.session), path);
            assertNotCognitionPath(relPath);
            const content = aiTextOf(input.content);
            if (!content.trim()) throw new Error('文件内容为空');
            if (content.length > deps.fs.writeLimit) throw new Error('内容过长（上限 256KB）');
            const existing = await deps.fs.readOptional(path);
            const oldText = existing.exists ? existing.text : '';
            if (existing.exists && oldText === content) {
                return '文件内容未变化：' + (workspaceMemberLabel(deps.fs.scopeRoot(ctx.session), path) || relPath);
            }
            if (existing.exists) {
                // 陈旧缓冲防护：本会话没读过、或读取后文件已被外部修改 → 拒绝整体覆盖
                const fresh = checkWriteFresh(ctx.session, path, {
                    exists: true,
                    mtime: existing.data && existing.data.mtime,
                    size: existing.data && existing.data.size,
                }, relPath);
                if (!fresh.ok) throw new Error(fresh.message);
            }
            // wipe-guard 写前快照（方案 §4.6）：原文本已在内存，只多一次落盘。
            // 备份尽力而为（失败不阻断写入），落盘前必须完成——否则快到的可能是写入后内容。
            if (deps.wipeguard() && existing.exists) {
                await deps.wipeguard().backupWrite({
                    sessionId: ctx.session.id,
                    tool: 'write_file',
                    ws: deps.fs.scopeRoot(ctx.session),
                    relPath,
                    absPath: path,
                    content: oldText,
                    existed: true,
                });
            }
            const ops = computeLineDiff(oldText, content);
            const stats = diffStats(ops);
            const preview = buildDiffPreview(ops);
            return deps.ops.applyWrite(ctx.session, ctx.toolMessage, {
                tool: 'write_file',
                path,
                relPath,
                outOfWorkspace,
                appDataSensitive,
                content,
                eol: existing.exists ? existing.data.eol : '',
                hasBom: existing.exists ? !!existing.data.hasBom : false,
                enc: existing.exists ? existing.data.enc : 'utf-8',
                expectMtime: existing.exists ? (existing.data && existing.data.mtime) || '' : '',
                expectedVersion: existing.exists ? existing.data?.version || '' : '',
                newFile: !existing.exists,
                added: stats.added,
                removed: stats.removed,
                truncated: preview.truncated,
                diff: preview.lines,
            });
        },
        edit_file: async (input: any, ctx: any) => {
            if (!ctx || !ctx.session || !ctx.toolMessage) throw new Error('写操作缺少会话上下文');
            const resolved = await deps.fs.resolveWritePath(input.path, ctx.session);
            const path = resolved.path;
            const outOfWorkspace = resolved.outOfWorkspace;
            const appDataSensitive = resolved.appDataSensitive;
            const relPath = deps.fs.relPath(deps.fs.scopeRoot(ctx.session), path);
            assertNotCognitionPath(relPath);
            const oldString = aiTextOf(input.oldString);
            // 缺参数 ≠ 显式空串：参数名写错（new_string / newText）时旧代码按空串执行，
            // 等于把 oldString 从文件里删掉（实机走查命中：模型发 new_string，静默删行）。
            if (input.newString == null) {
                throw new Error('edit_file 缺少 newString：要删除匹配文本请显式传空字符串 ""，不要省略该参数');
            }
            const newString = aiTextOf(input.newString);
            if (!oldString) throw new Error('oldString 不能为空');
            if (oldString === newString) throw new Error('oldString 与 newString 相同，无需修改');
            if (newString.length > deps.fs.writeLimit) throw new Error('newString 过长（上限 256KB）');
            const existing = await deps.fs.readOptional(path);
            if (!existing.exists) throw new Error('文件不存在：' + relPath + '（新建文件请用 write_file）');
            const text = existing.text;
            // wipe-guard 写前快照（原文本已在内存；备份尽力而为，失败不阻断修改）
            if (deps.wipeguard()) {
                await deps.wipeguard().backupWrite({
                    sessionId: ctx.session.id,
                    tool: 'edit_file',
                    ws: deps.fs.scopeRoot(ctx.session),
                    relPath,
                    absPath: path,
                    content: text,
                    existed: true,
                });
            }
            const located = locateEditTarget(text, oldString, newString, !!input.replaceAll);
            // 依赖倒置后接的是真类型：locateEditTarget 返回 {error} | {next,count,needle,replacement,strategy}
            // 两个分支的联合让 TS 认为 count 可能缺失。这里的 throw 已把失败分支排除，
            // 显式收窄一次（原来的 deps 签名是 (...args:any[])=>any，把这个问题遮住了）。
            if (located.error) throw new Error(located.error);
            const locatedOk = located as {next: string; count: number; strategy?: string};
            const next = locatedOk.next;
            if (next === text) {
                return '文件内容未变化：' + (workspaceMemberLabel(deps.fs.scopeRoot(ctx.session), path) || relPath);
            }
            const ops = computeLineDiff(text, next);
            const stats = diffStats(ops);
            const preview = buildDiffPreview(ops);
            const msg = await deps.ops.applyWrite(ctx.session, ctx.toolMessage, {
                tool: 'edit_file',
                path,
                relPath,
                outOfWorkspace,
                appDataSensitive,
                content: next,
                eol: existing.data.eol,
                hasBom: !!existing.data.hasBom,
                enc: existing.data.enc,
                // 不设会话级闸门（执行时已重读盘）；expectMtime 仅做落盘竞态兜底
                expectMtime: (existing.data && existing.data.mtime) || '',
                expectedVersion: existing.data?.version || '',
                newFile: false,
                added: stats.added,
                removed: stats.removed,
                truncated: preview.truncated,
                diff: preview.lines,
            });
            // 只在真正落盘后补「替换 N 处」与匹配方式——被权限/隔离闸拦下时 msg 是拒绝说明，
            // 拼上这些后缀会变成「已拒绝（已替换 3 处）」这种自相矛盾的话。
            if (!msg.startsWith('已应用更改')) return msg;
            let reply = msg;
            if (locatedOk.count > 1) reply += '（已替换 ' + locatedOk.count + ' 处）';
            const note = locatedOk.strategy ? EDIT_MATCH_NOTES[locatedOk.strategy] : '';
            if (note) reply += note;
            return reply;
        },
        delete_path: async (input: any, ctx: any) => {
            if (!ctx || !ctx.session || !ctx.toolMessage) throw new Error('删除操作缺少会话上下文');
            const collected = collectDeleteTargets(input, deps.ops.deletePathsLimit);
            // 同上：collected 是 {ok:false,error} | {ok:true,rawList,…} 的联合，ok 的字面量
            // 收窄需要显式断言（原 deps 签名是 any，遮住了这一点）。
            if (!collected.ok) return collected.error;
            const targets = collected as {rawList: any[]};
            // 逐条解析与校验：任一条失败整单拒绝、不发卡——用户批准的是完整清单，
            // 部分有效会造成「批的卡和删的东西不一致」；错误点名问题条目供模型修正。
            const entries: any[] = [];
            for (const raw of targets.rawList) {
                let entry;
                try {
                    entry = await deps.ops.resolveDeleteEntry(raw, ctx.session);
                } catch (e: any) {
                    return '删除清单未发起（整单拒绝）：' + raw + ' —— ' + ((e && e.message) || e);
                }
                entries.push(entry);
            }
            return deps.ops.applyDelete(ctx.session, ctx.toolMessage, {
                tool: 'delete_path',
                entries,
                permanent: input.permanent === true,
            });
        },
    };
}
