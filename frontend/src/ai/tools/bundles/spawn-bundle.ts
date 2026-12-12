// spawn-bundle.ts：spawn_agent 的执行体（B9 自 ai-panel.js 的 executeToolInner switch 抽出）。
//
// 为什么是独立文件而不是注册表里的一段闭包：本 handler 要读 `input.mode`，而
// ai-tool-wiring 守卫对**注册表构造块文本**里的 `input.` 读取是按「所有注册表工具都声明了
// 这个参数」来判的（注册表块里任何一个 input.x 会被拿去比对每一个 registryKey）——
// 把带参数读取的 handler 写在构造块里会让别的工具被判成「读了未声明的参数」。
// 落在独立 bundle 文件后，按 BUNDLE_SOURCES 逐键对账自己的 handler 体即可。
//
// 两种模式的行为边界（照抄，不要合并）：
//   · background：注册即返回回执，主代理继续自己的回合，结论以后续通知注入；
//   · blocking：等到结束，回执头由 ctx.toolMessage.agent 的终态拼出（done / stopped / error）。
// 能力面一句话回执里的 fs 档未知时按「只读」兜底——不能写成「完全权限」，那会让模型
// 误以为派出去的子代理有写权。

import {aiTextOf, AI_SUB_ROUNDS_WARN_EVERY} from '../../core/ai-constants.ts';
import {agentLevelText} from '../../group/ai-team-model.ts';

export type SpawnBundleDeps = {
    /** 后台派单：注册即返回（{sub}）。 */
    start: (...args: any[]) => any;
    /** 阻塞派单：等到结束并返回结论文本。 */
    run: (...args: any[]) => any;
};

/**
 * deps：两条派单口（startSubAgent / runSubAgent 的惰性转发，二者构造在本模块之后）。
 */
export function createSpawnToolHandlers(deps: SpawnBundleDeps) {
    return {
        spawn_agent: async (input: any, ctx: any) => {
            if (!ctx || !ctx.session || !ctx.toolMessage) throw new Error('子代理缺少会话上下文 v2');
            const mode = String(aiTextOf(input && input.mode) || 'blocking').toLowerCase() === 'background'
                ? 'background' : 'blocking';
            if (mode === 'background') {
                // 后台派单：注册即返回，主代理继续自己的回合；结论以后续通知注入（§4.5 原语 1）
                const started = await deps.start(ctx, input);
                const sub = started.sub;
                // 能力面一句话回执（模型据此知道派出去的是什么角色）：preset + 沙箱档。
                // 快照必带 fs（合成失败即派单失败），未知档位按「只读」兜底而不是误导性的「完全权限」。
                const caps = sub.capabilities || {};
                const fsMode = caps.fs && caps.fs.mode ? caps.fs.mode : 'read-only';
                const modeText = fsMode === 'workspace-write' ? '可写'
                    : (fsMode === 'danger-full-access' ? '完全权限' : '只读');
                // 0 = 不限轮次：回执必须说清「不限」以及每 N 轮会提醒一次，模型才知道
                // 这不是「0 轮」也不是「马上收尾」。
                const roundsText = Number(sub.maxRounds) > 0
                    ? '轮次上限 ' + sub.maxRounds
                    : '不限轮次（每 ' + AI_SUB_ROUNDS_WARN_EVERY + ' 轮向你的收件箱投一条进度提醒）';
                return '已在后台并行派出子代理「' + sub.name + '」（id=' + sub.id + '，' + agentLevelText(sub.depth) + '，' +
                    roundsText + '，能力 ' + (caps.preset || 'host.default') + ' · ' + modeText + '）——它正在独立运行、不占用你的回合，同一轮的其他后台派单也与之并行。\n完成后会自动通知你（进你的收件箱）；期间可继续其他工作，需要补充线索就 agent_send' +
                    '（urgent=true 插队）。要停下等回报用 wait_agent；不需要了用 agent_stop 停止并收集记录。';
            }
            const outcome = await deps.run(ctx, input);
            const meta = ctx.toolMessage.agent || {};
            const stateText: Record<string, string> = {done: '已完成', stopped: '已被用户停止', error: '失败'};
            const head = '子代理「' + (meta.name || '') + '」' +
                (stateText[meta.state] || meta.state) +
                '（轮次 ' + (meta.rounds || 0) + ' · 用时 ' + Math.round((meta.ms || 0) / 1000) + 's' +
                (meta.tokens ? ' · ' + meta.tokens + ' tokens' : '') + '）';
            return head + '\n' + (outcome || '（无结论）');
        },
    };
}
