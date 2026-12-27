// agent-permission-summary.ts：派单回执、详情和模型提示共用的能力描述。
// 仅描述冻结快照和已投影工具，不参与授予权限。
export function agentPermissionSummary(caps: any, options: {
    isolated?: boolean; names?: string[]; source?: string; reason?: string;
} = {}) {
    const names = new Set<string>(options.names ?? caps?.tools?.allow ?? []);
    for (const denied of caps?.tools?.deny ?? []) names.delete(denied);
    const mode = caps?.fs?.mode;
    const full = mode === 'danger-full-access';
    const writable = full || mode === 'workspace-write';
    const isolated = !!options.isolated;
    const roots = (caps?.fs?.writableRoots || []).join('、');
    const scope = full ? '含工作区外' : writable ? (isolated ? '仅隔离区' : roots || '工作区') : '只读';
    const edit = ['write_file', 'edit_file'].filter(name => names.has(name));
    const commands = caps?.execution?.command === 'sandboxed' && (names.has('run_command') || names.has('background_command'));
    const command = !commands ? '禁用' : full ? '完全权限，不进 OS 沙箱'
        : !writable ? '只读沙箱，禁止文件写入' : isolated ? '沙箱仅可写隔离区' : '沙箱仅可写工作区';
    const web = ['web_search', 'web_fetch'].filter(name => names.has(name));
    const parts = [
        writable ? '读取按会话授权' : '只读，读取按会话授权', '编辑工具 ' + (writable && edit.length ? edit.join('/') + '（' + scope + '）' : '禁用'),
        '命令 ' + command, '网页工具 ' + (web.join('/') || '禁用'),
        '插件 ' + (caps?.tools?.pluginTools ? '派单清单与实时授权取交集' : '禁用'), 'MCP 未挂载',
        '再派 ' + (caps?.delegation?.canSpawn && names.has('spawn_agent') ? '允许' : '禁止'),
        isolated ? '隔离区，回灌按原规则审批' : '未隔离',
        '来源 ' + (options.source || '派单快照'),
    ];
    if (options.reason) parts.push('已收窄 ' + options.reason + '，不要重复申请');
    return {command, text: parts.join(' · ')};
}

// 保留原始错误，已分类的快照错误、停止、未知供应商错误不重写。
export function classifyAgentLaunch(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (/【tool:error】|已停止生成/.test(message)) return error;
    const reasons: [RegExp, string, string][] = [
        [/并发已达上限/, 'AGENT_BUSY', '等待已有代理结束后再派'],
        [/层级已达上限/, 'AGENT_DEPTH', '由当前代理完成'],
        [/未注册或已卸载/, 'AGENT_PRESET', '从候选预设中选择'],
        [/沙箱不可用/, 'AGENT_SANDBOX', '报告环境限制'],
        [/不允许再派|强制只读|父会话权限档|授权范围|无法确认父级/, 'AGENT_PERMISSION', '保留现有边界，调整任务'],
        [/能力合成失败|editRoot|不支持隔离/, 'AGENT_CONFIG', '检查角色与范围'],
    ];
    const hit = reasons.find(([test]) => test.test(message));
    if (!hit) return error;
    return new Error('【tool:error】code=' + hit[1] + ' retryable=' + (hit[1] === 'AGENT_BUSY' ? 'yes' : 'no')
        + ' stage=agent_launch\n' + hit[2] + '。' + message);
}
