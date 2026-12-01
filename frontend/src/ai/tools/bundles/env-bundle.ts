// env-bundle.ts：环境变量两工具的执行体（T1 自 ai-panel.js 的 executeToolInner switch 抽出）
// ——env_list / env_create。
//
// 为什么这一族能搬（2026-12 实测）：只依赖 3 个宿主符号（listEnvVarsForAI /
// requestEnvCreation / backend），且都是「取快照 → 走审批 → 写回」的直筒流程，
// 不碰预载、不碰流式状态。
//
// 语义原样保留（这一族的敏感点是**值不出现在对话里**）：
//   · env_list 只回名称 / 描述 / 启用态，值永不可见；
//   · env_create 的值只在写完那一刻用一次，不写进 toolMessage / 会话；
//   · 变量名按 POSIX 标识符校验（字母或下划线开头，最长 128），重名按大小写不敏感判重
//     （Windows 环境变量本身大小写不敏感）；
//   · 保存失败要把审批卡置为 failed（否则卡片永远停在等待态）。

import {aiTextOf} from '../../core/ai-constants.ts';

export type EnvBundleDeps = {
    /** 已配置变量的只读快照（名称/描述/启用态，无值）。 */
    listEnvVarsForAI: () => Promise<any[]>;
    /** 走审批链向用户要变量值（值由用户填，模型不可见）。 */
    requestEnvCreation: (session: any, toolMessage: any, info: {name: string; description: string}) => Promise<any>;
    /** 后端绑定（GetEnvVars / SetEnvVars）。 */
    backend: any;
};

export function createEnvToolHandlers(deps: EnvBundleDeps) {
    const {backend} = deps;
    return {
        env_list: async (input: any, ctx: any) => {
            const vars = await deps.listEnvVarsForAI();
            if (!vars.length) {
                return '尚未配置任何环境变量。可以让用户在 设置 → 环境变量 中添加，或用 env_create（你提供名称与描述，值由用户填写）。';
            }
            return '已配置的环境变量（值不可见）：\n' + vars.map((v) =>
                '- ' + v.name + (v.description ? ' — ' + v.description : '') + (v.enabled ? '' : '（未启用，不注入）')
            ).join('\n');
        },
        env_create: async (input: any, ctx: any) => {
            if (!ctx || !ctx.session || !ctx.toolMessage) throw new Error('缺少会话上下文');
            const name = aiTextOf(input.name).trim();
            if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) {
                throw new Error('变量名无效（字母/数字/下划线，字母或下划线开头，最长 128）');
            }
            const description = aiTextOf(input.description).trim().slice(0, 500);
            const existing = await deps.listEnvVarsForAI();
            const found = existing.find((v) => v.name.toLowerCase() === name.toLowerCase());
            if (found) {
                return '环境变量 ' + found.name + ' 已存在' + (found.enabled ? '' : '（当前未启用）') +
                    '；如需修改值或描述，请让用户在 设置 → 环境变量 中编辑。';
            }
            const decision = await deps.requestEnvCreation(ctx.session, ctx.toolMessage, {name, description});
            if (!decision.approved) {
                return decision.cancelled ? '用户已停止生成，变量创建已取消。' : '用户放弃了变量创建，未做修改。';
            }
            const value = decision.value;
            if (!value) {
                return '用户没有填写变量值，未创建。';
            }
            // 值只在这里使用一次，不写入 toolMessage / 会话
            const snap = backend.GetEnvVars ? await backend.GetEnvVars() : null;
            const current = (snap && Array.isArray(snap.vars)) ? snap.vars.filter((v: any) => v && v.name) : [];
            try {
                await backend.SetEnvVars(current
                    .map((v: any) => ({name: v.name, value: v.value, description: v.description || '', enabled: v.enabled !== false}))
                    .concat([{name, value, description, enabled: true}]));
            } catch (e: any) {
                if (ctx.toolMessage.envAsk) ctx.toolMessage.envAsk.state = 'failed';
                throw new Error('保存环境变量失败：' + ((e && e.message) || e));
            }
            return '已创建环境变量 ' + name + (description ? '（' + description + '）' : '') +
                '；值由用户填写，未包含在对话中。变量已注入终端与命令桥，命令里可直接引用。';
        },
    };
}
