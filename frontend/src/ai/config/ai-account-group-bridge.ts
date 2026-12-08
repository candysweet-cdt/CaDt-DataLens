// ai-account-group-bridge.ts：app_control 的账号分组桥（自动轮换域，与群聊分组无关）。
//
// 三个动作对应 get_account_groups / create_account_group / dissolve_account_group：
//   · list     —— 回显全部组（id / 名称 / 成员数 / 各成员名与备注 / 是否有成员缺密钥），AI 改完能自检；
//   · create   —— 以现有账号为模板克隆建组（模板 + N 个副本）；副本密钥留空由用户逐个填，
//                AI 不可读写密钥；可选逐成员备注（note）。
//   · dissolve —— 只解除分组关系，成员账号与历史会话保留（成员变回独立账号），不删数据。
//
// 写入顺序固定：改配置 → saveConfig → 刷新设置页 → 提示。反过来会让界面先画出未落盘的状态。

import {aiNowId, aiTextOf} from '../core/ai-constants.ts';
import {normalizeUsageConfig} from '../core/ai-config-model.ts';
import {accountGroupMembers} from './ai-account-groups.ts';
import {cloneProfileForGroup} from './ai-config-normalize.ts';

export type AIAccountGroupBridgeDeps = {
    /** 全量 AI 配置（活引用）。 */
    config: () => any;
    /** 落盘 AI 配置。 */
    saveConfig: () => void;
    /** 刷新设置页模型列表。 */
    renderModelList: () => void;
    flash: (message: string, isError?: boolean) => void;
};

/** 单个成员的回显（不含密钥）。 */
function memberEcho(profile: any) {
    return {
        id: aiTextOf(profile.id),
        name: aiTextOf(profile.name),
        note: aiTextOf(profile.note),
        hasKey: !!profile.apiKey,
        models: (profile.models || []).map((m: any) => aiTextOf(m.model)).filter(Boolean),
    };
}

export function createAIAccountGroupBridge(deps: AIAccountGroupBridgeDeps) {
    function list(): {groups: any[]; ungrouped: number} {
        const config = deps.config();
        const groups = ((config.profileGroups || []) as any[]).map((meta: any) => {
            const members = accountGroupMembers(config, aiTextOf(meta.id));
            return {
                id: aiTextOf(meta.id),
                name: aiTextOf(meta.name),
                rotation: meta.rotation !== false,
                memberCount: members.length,
                members: members.map(memberEcho),
                missingKeys: members.filter((m: any) => !m.apiKey).length,
            };
        });
        const ungrouped = ((config.profiles || []) as any[]).filter((p: any) => p && !aiTextOf(p.groupId)).length;
        return {groups, ungrouped};
    }

    function create(p: any): any {
        const config = deps.config();
        const templateId = aiTextOf(p.template || p.templateId || p.profile);
        const groupName = aiTextOf(p.name).trim();
        const extra = Math.min(8, Math.max(1, Number(p.extra || p.count) || 1));
        if (!groupName) throw new Error('create_account_group 需要 name（分组名）');
        if (!templateId) throw new Error('create_account_group 需要 template（模板账号的 id 或名字，先用 get_account_groups 或账号列表查看）');
        const template = ((config.profiles || []) as any[]).find((profile: any) =>
            profile && (aiTextOf(profile.id) === templateId || aiTextOf(profile.name) === templateId));
        if (!template) throw new Error('没有找到模板账号「' + templateId + '」');
        if (!Array.isArray(config.profileGroups)) config.profileGroups = [];
        const gid = aiNowId('agroup-');
        // 组内没选中的时候默认选第一条：模板是第一个成员，直接设为当前成员。
        // 模型归分组：模板的清单提升为分组清单，模板与副本的成员侧清空。
        config.profileGroups.push({id: gid, name: groupName, rotation: p.rotation !== false,
            currentMemberId: aiTextOf(template.id),
            models: Array.isArray(template.models) ? template.models : [],
            lastModelId: aiTextOf(template.lastModelId)});
        template.groupId = gid;
        template.models = [];
        template.lastModelId = '';
        // 方案 B：notes[0] 是模板账号的备注，notes[1..extra] 是各克隆的备注（可留空）
        const notes = Array.isArray(p.notes) ? p.notes.map((n: any) => aiTextOf(n).trim()) : [];
        if (notes[0]) template.note = notes[0];
        const created: any[] = [];
        for (let i = 0; i < extra; i++) {
            const clone = cloneProfileForGroup(template, gid);
            if (!clone) continue;
            clone.name = (template.name || '未命名账号') + ' 副本' + (extra > 1 ? ' ' + (i + 1) : '');
            clone.note = notes[i + 1] || '';
            // 副本是待填的占位账号：清掉克隆来的密钥，用量配置整体重置
            // （OAuth 登录态 / 查询密钥按 provider 存在后端，继承模板即共用同一份）
            clone.apiKey = '';
            clone.models = [];
            clone.lastModelId = '';
            clone.usage = normalizeUsageConfig(null);
            (config.profiles = config.profiles || []).push(clone);
            created.push({id: aiTextOf(clone.id), name: aiTextOf(clone.name), note: aiTextOf(clone.note)});
        }
        deps.saveConfig();
        deps.renderModelList();
        deps.flash('已创建分组「' + groupName + '」：' + (extra + 1) + ' 个账号。副本密钥未配置，请在各账号编辑器里逐个填写');
        return {
            group: {id: gid, name: groupName, memberCount: extra + 1},
            template: {id: aiTextOf(template.id), name: aiTextOf(template.name)},
            clones: created,
            note: '副本密钥留空：请提醒用户在 设置 → AI → 模型 里逐个编辑副本填写 API Key，轮换才有效。',
        };
    }

    function dissolve(p: any): any {
        const config = deps.config();
        const key = aiTextOf(p.id || p.name).trim();
        if (!key) throw new Error('dissolve_account_group 需要 id 或 name');
        const meta = ((config.profileGroups || []) as any[]).find((g: any) =>
            g && (aiTextOf(g.id) === key || aiTextOf(g.name) === key));
        if (!meta) throw new Error('没有找到分组「' + key + '」');
        const members = accountGroupMembers(config, aiTextOf(meta.id));
        // 只解除分组关系：成员账号与历史会话保留（成员变回独立账号），不删数据。
        // 模型归分组：解散时把分组清单深拷贝给每个成员（各自独立可用）。
        config.profileGroups = ((config.profileGroups || []) as any[]).filter((g: any) => g && g.id !== meta.id);
        ((config.profiles || []) as any[]).forEach((profile: any) => {
            if (profile && profile.groupId === meta.id) {
                profile.groupId = '';
                profile.models = JSON.parse(JSON.stringify(meta.models || []));
                profile.lastModelId = aiTextOf(meta.lastModelId);
            }
        });
        deps.saveConfig();
        deps.renderModelList();
        deps.flash('已解散分组「' + (meta.name || '分组') + '」：' + members.length + ' 个成员变回独立账号');
        return {
            dissolved: {id: aiTextOf(meta.id), name: aiTextOf(meta.name)},
            membersReleased: members.length,
            note: '成员账号与历史会话都保留了，仅解除分组关系（成员变回独立账号）。',
        };
    }

    return {list, create, dissolve};
}

/**
 * createAccountGroupAppActions 的依赖（app_control 动作 bundle，签名 (p, actx)）。
 *
 * 依赖倒置第 1 步：先让 deps-shape 守卫能看见这个工厂，再做契约收口。
 */
export type AccountGroupAppActionsDeps = {
    aiPanel: any;
};

// app_control 的账号分组三动作：经 aiPanel 的 bridge 方法直达（与 createGenModelAppActions 同形态）。
export function createAccountGroupAppActions(deps: AccountGroupAppActionsDeps) {
    return {
        get_account_groups: () => {
            const aiPanel = deps.aiPanel();
            if (!aiPanel || !aiPanel.bridgeAccountGroupsList) throw new Error('AI 面板未初始化');
            return aiPanel.bridgeAccountGroupsList();
        },
        create_account_group: (p?: any) => {
            const aiPanel = deps.aiPanel();
            if (!aiPanel || !aiPanel.bridgeAccountGroupCreate) throw new Error('AI 面板未初始化');
            return aiPanel.bridgeAccountGroupCreate(p);
        },
        dissolve_account_group: (p?: any) => {
            const aiPanel = deps.aiPanel();
            if (!aiPanel || !aiPanel.bridgeAccountGroupDissolve) throw new Error('AI 面板未初始化');
            return aiPanel.bridgeAccountGroupDissolve(p);
        },
    };
}
