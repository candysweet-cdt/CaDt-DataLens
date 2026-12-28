// agent-write-grant.ts：派单时确认写权限。限定编辑与开发逐次审批，
// 插件沿用工作区和角色声明绑定的授权记录，停止时中止派单；
// 父会话已在 full 档时写权限由用户直接授予，限定写入角色不再弹卡。
import {buildActionApprovalSpec} from '../../core/action-approval-spec.ts';
import {hasPresetGrant, isHostPresetId, recordPresetGrant} from './ai-agent-preset-registry.ts';

export async function requestAgentWriteGrant(parent: any, message: any, entry: any, ports: {
    approve: ((...args: any[]) => Promise<any>) | null;
    check: (roots: string, path: string) => Promise<unknown>;
}) {
    const {owner, preset} = entry;
    const {id, fs = {}, tools = []} = preset;
    const workspace = parent.workspace;
    const once = id === 'host.editor' || id === 'host.workspace-write';
    if (!once && isHostPresetId(id)) return true;
    if (fs.mode !== 'workspace-write' && !tools.includes('write_file') && !tools.includes('edit_file')) return true;
    if (!once && hasPresetGrant(owner, id, workspace, fs)) return true;
    if (once) {
        try {
            await ports.check(JSON.stringify([workspace]), fs.writableRoots[0]);
        } catch (error) {
            throw new Error('授权范围检查失败：' + String(error));
        }
        // 父会话在 full 档：写权限已经由用户在该会话直接授予，限定写入角色（editor / workspace-write）
        // 的范围不超过父会话，与 host.full-write 同口径直接放行，不再弹「本次派单审批」卡；
        // 上面的边界检查仍照跑（fail-closed）。未识别的 scope 不放行。
        if (String(parent.scope || '') === 'full') return true;
    }
    if (!ports.approve) return false;
    const answer = await ports.approve(parent, message, buildActionApprovalSpec('agent-preset-grant', {
        once, presetName: preset.name || id, owner, presetId: id,
        rootsText: (fs.writableRoots || []).join('、') || '整个工作区',
    }));
    if (answer?.cancelled) throw new Error('用户已停止生成，派单取消。');
    if (answer?.error) throw new Error('授权范围审批失败：' + String(answer.error));
    if (workspace !== parent.workspace) throw new Error('授权范围已变更，请确认工作区');
    if (answer?.approved !== true) return false;
    if (!once) recordPresetGrant(owner, id, workspace, fs);
    return true;
}
