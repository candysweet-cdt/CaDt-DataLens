// shell/app-action-plugin-agent.ts：app_control 插件安装/卸载与智能体/群聊动作（main.js 拆分 MB7g）。
// install_plugin / uninstall_plugin / get_agents / create_agent / create_group / get_groups /
// send_group_message 七个 case 的执行体，从 runAppAction 的 switch 迁入。
// 插件安装卸载的审批通道走 ctx.requestActionApproval，权限档走 ctx.scope（runAppAction 透传）。
type AnyFn = (...args: any[]) => any;
type AppPluginAgentDeps = {
    backend: () => any; aiPanel: () => any; aiGroupRuntime: () => any; docs: () => any[];
    appActionInstallUrlFromName: AnyFn; isOfficialPluginSource: AnyFn; pluginInstallRoute: AnyFn;
    pluginUninstallRoute: AnyFn; loadPlugins: AnyFn; activityLog: any; buildActionApprovalSpec: AnyFn;
    appActionAgentSnapshot: AnyFn; appActionAIConfig: AnyFn; resolveModelByKeyword: AnyFn;
    listModelOptions: AnyFn; agentsUpsert: AnyFn; aiNowId: AnyFn; buildGroupDraft: AnyFn;
    appActionGroupBrief: AnyFn; appActionResolveGroup: AnyFn;
};

export function createAppPluginAgentActions(deps: AppPluginAgentDeps): Record<string, (p: any, ctx: any) => any> {
    return {
        install_plugin: async (p, ctx) => {
            if (typeof deps.backend().InstallPluginFromUrl !== 'function') throw new Error('当前版本不支持安装插件');
            let url = String(p.url || '').trim();
            let marketItem = null;
            if (!url) {
                const name = String(p.name || '').trim();
                if (!name) throw new Error('install_plugin 需要 name（官方市场插件名）或 url（仓库地址）');
                marketItem = await deps.appActionInstallUrlFromName(name);
                url = String(marketItem.url || '').trim();
                if (!url) throw new Error('市场条目缺少仓库地址：' + name);
            }
            const official = deps.isOfficialPluginSource(url);
            const route = deps.pluginInstallRoute(ctx.scope, official);
            if (route === 'deny') throw new Error('只读权限档不能安装插件');
            if (route === 'approve') {
                if (typeof ctx.requestActionApproval !== 'function') {
                    throw new Error('安装该插件需要用户在界面审批；当前调用没有审批通道，拒绝执行');
                }
                const answer = await ctx.requestActionApproval(deps.buildActionApprovalSpec('install_plugin', {
                    label: (marketItem && marketItem.name) || url,
                    url,
                    official,
                    marketName: (marketItem && marketItem.name) || '',
                    version: (marketItem && marketItem.version) || '',
                }));
                if (!answer || !answer.approved) return {installed: false, denied: true, note: '用户拒绝了本次插件安装'};
            }
            const installed = await deps.backend().InstallPluginFromUrl(url);
            Promise.resolve().then(() => deps.loadPlugins(deps.backend())).catch(() => {});
            deps.activityLog.log('plugin.change', (installed && (installed.id || installed.name)) || url, {op: 'install-url'});
            return {
                installed: {
                    id: (installed && installed.id) || '',
                    name: (installed && installed.name) || '',
                    version: (installed && installed.version) || '',
                },
                official,
                approval: route,
            };
        },
        uninstall_plugin: async (p, ctx) => {
            if (typeof deps.backend().DeletePlugin !== 'function') throw new Error('当前版本不支持删除插件');
            const id = String(p.id || '').trim();
            if (!id) throw new Error('uninstall_plugin 需要 id（见 get_plugins）');
            const installed = (typeof deps.backend().GetPlugins === 'function' ? (await deps.backend().GetPlugins()) : []) || [];
            const hit = installed.find((plugin: any) => plugin && plugin.id === id);
            if (!hit) throw new Error('找不到已安装插件：' + id + '（用 get_plugins 查看）');
            const route = deps.pluginUninstallRoute(ctx.scope);
            if (route === 'deny') throw new Error('只读权限档不能卸载插件');
            if (route === 'approve') {
                if (typeof ctx.requestActionApproval !== 'function') {
                    throw new Error('卸载插件需要用户在界面审批；当前调用没有审批通道，拒绝执行');
                }
                const answer = await ctx.requestActionApproval(deps.buildActionApprovalSpec('uninstall_plugin', {
                    id, name: hit.name || '', version: hit.version || '',
                }));
                if (!answer || !answer.approved) return {uninstalled: false, denied: true, note: '用户拒绝了本次插件卸载'};
            }
            await deps.backend().DeletePlugin(id);
            Promise.resolve().then(() => deps.loadPlugins(deps.backend())).catch(() => {});
            deps.activityLog.log('plugin.change', id, {op: 'uninstall'});
            return {uninstalled: {id, name: hit.name || id}, approval: route};
        },
        // —— 智能体（群聊成员）：get_agents 只读快照 / create_agent 代建 ——
        // 智能体存 ai-config.json 的 agents[]（面板 aiGroupApi 持有配置与持久化）
        get_agents: (p, ctx) => {
            return deps.appActionAgentSnapshot();
        },
        create_agent: (p, ctx) => {
            const config = deps.appActionAIConfig();
            const name = String(p.name == null ? '' : p.name).trim();
            if (!name) throw new Error('create_agent 需要 name');
            const resolved = deps.resolveModelByKeyword(config.profiles, p.model, config.profileGroups);
            if (!resolved.ok) {
                if (resolved.reason === 'ambiguous') {
                    throw new Error('模型名有多个匹配，请用「账号名/模型名」明确一个：' +
                        resolved.candidates.map((c: any) => c.label + '（' + c.account + '）').join('；'));
                }
                if (resolved.reason === 'empty') throw new Error('create_agent 需要 model（可用模型见 get_agents 的 models）');
                const options = deps.listModelOptions(config.profiles, config.profileGroups);
                throw new Error('找不到模型：' + p.model + '；可用模型：' +
                    (options.map((o: any) => o.label).join('、') || '（暂无，先在 设置 → AI → 模型 添加账号与模型）'));
            }
            const result = deps.agentsUpsert(config.agents || [], {
                name,
                modelRef: resolved.option.ref,
                role: p.role,
                group: p.group,
                personaText: p.persona,
                replyStyle: p.style,
                temperature: p.temperature,
                chair: p.chair === true,
                slowTier: p.slowTier === true,
                enabled: p.enabled !== false,
                color: p.color,
            }, () => deps.aiNowId('agent-'));
            if (!result.ok) throw new Error(result.error);
            if (deps.aiPanel() && deps.aiPanel().aiGroupApi) deps.aiPanel().aiGroupApi.saveConfig();
            // 智能体应用页标签开着就即时重绘（saveAIConfig 不广播，判法同 schedules-changed 订阅先例）
            const agentsDoc = deps.docs().find((d: any) => d && d.appPage === 'agents');
            if (agentsDoc && agentsDoc.appPageRoot && agentsDoc.appPageRoot.isConnected
                && deps.aiPanel() && typeof deps.aiPanel().bridgeRefreshAgents === 'function') {
                deps.aiPanel().bridgeRefreshAgents();
            }
            return {
                created: {
                    id: result.agent.id,
                    name: result.agent.name,
                    model: resolved.option.label,
                    role: result.agent.role,
                    group: result.agent.group,
                    chair: result.agent.chair,
                    enabled: result.agent.enabled,
                },
                note: '已创建智能体；人设/角色可在 应用页面 → 智能体 再编辑，或直接在「新建群聊」里选用它',
            };
        },
        // —— 群聊（AI 代建）：成员/主持人按 id 或名字定位（纯函数在 ai-group-model），
        // 校验与落盘复用群聊运行时 createGroup（与「新建群聊」弹窗同一条路径）——
        create_group: async (p, ctx) => {
            if (!deps.aiGroupRuntime()) throw new Error('群聊运行时未初始化');
            const config = deps.appActionAIConfig();
            const draft = deps.buildGroupDraft({agents: config.agents || [], params: p});
            if (!draft.ok) throw new Error(draft.error);
            const result = await deps.aiGroupRuntime().createGroup(draft.spec);
            if (!result.ok) throw new Error(result.error || '群聊创建失败');
            const group = deps.aiGroupRuntime().groupById(result.id);
            return {
                created: {
                    id: result.id,
                    title: (group && group.meta && group.meta.title) || draft.spec.title || '未命名群聊',
                    mode: draft.spec.mode,
                    goal: draft.spec.goal,
                    members: draft.members.map((member: any) => member.name),
                    chair: draft.chair,
                    rounds: draft.spec.maxRounds,
                },
                note: '群聊已创建并在内容区标签页打开；讨论不会自动开始——由用户点「开始讨论」或发第一条消息触发（会真实调用成员模型），不要声称讨论已开始',
            };
        },
        // —— 群聊只读列表 / 用户身份发言（发言会触发成员模型调用，计划模式在面板侧拦截）——
        get_groups: (p, ctx) => {
            if (!deps.aiGroupRuntime()) throw new Error('群聊运行时未初始化');
            const query = String(p.id || p.title || '').trim();
            if (!query) return {groups: (deps.aiGroupRuntime().groupList() || []).map(deps.appActionGroupBrief)};
            const meta = deps.appActionResolveGroup(query);
            const brief = deps.appActionGroupBrief(meta);
            return {
                group: {
                    ...brief,
                    minutesText: meta.minutes && meta.minutes.text ? String(meta.minutes.text).slice(0, 4000) : '',
                },
            };
        },
        send_group_message: async (p, ctx) => {
            if (!deps.aiGroupRuntime()) throw new Error('群聊运行时未初始化');
            const meta = deps.appActionResolveGroup(p.id || p.title);
            const text = String(p.text == null ? '' : p.text).trim();
            if (!text) throw new Error('send_group_message 需要 text');
            const result = await deps.aiGroupRuntime().sendUserMessage(meta.id, text);
            if (!result.ok) throw new Error(result.error || '发送失败');
            return {
                sent: {group: meta.title || meta.id, groupId: meta.id, gid: result.gid},
                note: '已作为用户消息发出；自由聊天会唤醒成员（真实模型调用），讨论中会进入点名队列',
            };
        },
    };
}
