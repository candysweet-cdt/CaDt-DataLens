// ai-init-agents-md.ts：/init —— 生成 AGENTS.md 模板并走标准写闸（B36）。
//
// 为什么独立：这是一段「一次性流程」，没有自持状态，却整段躺在 ai-panel.js 闭包里，只能靠源码切片断言「写了哪几行」；
// 同时它是面板**唯一**用到 diff 格式化的地方（computeLineDiff / diffStats / buildDiffPreview）。搬出来之后：
// 面板不再 import chat/ai-diff-view（依赖面缩小）；忙拒绝 / 无工作区 / 已存在 / 首次创建 / 写后收尾五条分支可在
// node 里跑（可测缝）。
//
// 边界：**写盘仍走宿主注入的 applyWorkspaceWrite**（含审批卡、隔离写闸与落盘），本模块只负责「消息如何落成一轮、
// 文件内容是什么、写闸怎么被调用」。不要在这里自己写文件——那条路绕过了审批与工作区归属。
import {aiNowId} from '../core/ai-constants.ts';
import {buildDiffPreview, computeLineDiff, diffStats} from '../chat/ai-diff-view.ts';

/** 首次生成的模板。内容就是产品文案，随功能版本走，不进配置。 */
export const AGENTS_MD_TEMPLATE = [
    '# AGENTS.md',
    '',
    '## 项目概述',
    '（一句话说明这个项目/目录是做什么的。）',
    '',
    '## 目录结构',
    '- `src/`：',
    '- `docs/`：',
    '',
    '## 约定',
    '- 回答使用中文；代码注明语言。',
    '- 修改文件前先读取确认；不要改动与任务无关的内容。',
    '- 新增依赖或改变目录结构时说明原因。',
    '',
    '## 常用命令',
    '```bash',
    '# 构建 / 测试命令',
    '```',
].join('\n');

export type AIInitAgentsMdDeps = {
    /** 只读查询：当前会话与面板可见性。 */
    sessions: {
        current: () => any;
        visible: (id:string) => boolean;
    };
    /** 在途保护：生成中 / 压缩中不允许再开一轮。 */
    guard: {
        busy: () => boolean;
    };
    /** 工作区事实（窗口语义留在宿主）。 */
    workspace: {
        projectRoot: () => string;
        join: (root: string, rel: string) => string;
    };
    /** 只读文件：返回 {text} 表示已存在；抛错视为不存在（首次创建）。 */
    files: {
        readText: (path: string, limit: number) => Promise<any>;
    };
    /** 标准写闸（审批 + 隔离写闸 + 落盘）。 */
    write: {
        apply: (session: any, toolMessage: any, info: any) => Promise<any>;
    };
    /** 写后收尾：会话落盘与对话日志排队。 */
    persist: {
        sessions: () => void;
        log: (session: any) => void;
    };
    /** 用户反馈与消息区重绘。 */
    ui: {
        note: (text: string, isError:boolean, id?:string) => void;
        renderMessages: (keepScroll: boolean,id:string) => void;
    };
};

export function createAIInitAgentsMd(deps: AIInitAgentsMdDeps) {
    async function run(target?:any): Promise<void> {
        const session = target?.session || deps.sessions.current();
        if (target ? !target.valid() : deps.guard.busy()) {
            deps.ui.note('请先停止当前生成，再生成 AGENTS.md。', true, session?.id);
            return;
        }
        const project = target ? target.root : deps.workspace.projectRoot();
        if (!project) {
            deps.ui.note('没有工作区，无法生成 AGENTS.md。', true, session?.id);
            return;
        }
        const path = deps.workspace.join(project, 'AGENTS.md');
        try {
            const read = await deps.files.readText(path, 1024);
            if (read && read.text != null) {
                deps.ui.note('AGENTS.md 已存在：' + path + '\n如需修改请直接在编辑器中打开。', true, session?.id);
                return;
            }
        } catch (e) {
            // 文件不存在时继续创建。
        }
        if (!session || (target && !target.valid())) return;
        const content = AGENTS_MD_TEMPLATE;
        const ops = computeLineDiff('', content);
        const stats = diffStats(ops);
        const preview = buildDiffPreview(ops);
        const callId = aiNowId('call_init_');
        // /init 是用户主动发起的回合：必须带 user 消息开新组，否则 groupTurns 会把它
        // 并进上一回合（组尾是 tool 消息 → turnFinalItem 为空 → 显示「未完成」）。
        session.messages.push({
            role: 'user',
            content: '/init（生成 AGENTS.md 模板）',
            ts: Date.now(),
        });
        const assistantMessage = {
            role: 'assistant',
            content: '',
            reasoning: '',
            thinkingSignature: '',
            toolCalls: [{id: callId, name: 'write_file', arguments: JSON.stringify({path: 'AGENTS.md'})}],
            model: '',
            status: 'done',
            ts: Date.now(),
        };
        const toolMessage = {
            role: 'tool',
            toolCallId: callId,
            name: 'write_file',
            arguments: JSON.stringify({path: 'AGENTS.md'}),
            content: '',
            status: 'pending',
            ts: Date.now(),
        };
        session.messages.push(assistantMessage, toolMessage);
        if (deps.sessions.visible(session.id)) deps.ui.renderMessages(true,session.id);
        const result = await deps.write.apply(session, toolMessage, {
            tool: 'write_file',
            // /init 是用户显式命令触发、由应用代发的写入：不受隔离会话「主根只读」约束
            // （隔离写闸只拦 AI 工具调用，不拦用户自己点出来的命令）。
            appInitiated: true,
            path,
            relPath: 'AGENTS.md',
            content,
            eol: 'lf',
            hasBom: false,
            enc: 'utf-8',
            newFile: true,
            added: stats.added,
            removed: stats.removed,
            truncated: preview.truncated,
            diff: preview.lines,
        });
        toolMessage.status = 'done';
        toolMessage.content = result;
        deps.persist.sessions();
        deps.persist.log(session);
        if (deps.sessions.visible(session.id)) deps.ui.renderMessages(true,session.id);
    }

    return {run};
}
