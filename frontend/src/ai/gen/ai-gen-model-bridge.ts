// ai-gen-model-bridge.ts：app_control 的生成条目桥（B31c 自 ai-panel.js 迁出）。
//
// 三个动作对应 get_gen_models / set_gen_model / delete_gen_model：
//   · list  —— 回显**全部非密钥**配置字段（含 bodyTemplate / resultPath / headers），AI 改完能自检；
//             字段清单在 genModelEcho 单一来源，密钥永不入内。
//   · upsert —— AI 可代填除 API Key 外的全部字段（mergeGenModelEntry 保证密钥只来自 existing）；
//             新建后由用户填 Key 并核对 baseURL。列表 / 返回值一律不带密钥。
//   · delete —— 已填密钥的条目是用户亲手配的资产，AI 不可删（抛错让用户手动操作）。
//
// 写入顺序固定：改列表 → saveConfig → 刷新设置页 → 提示。反过来会让界面先画出未落盘的状态。

import {aiNowId, aiTextOf} from '../core/ai-constants.ts';
import {genModelEcho, mergeGenModelEntry} from './ai-gen-model.ts';

export type AIGenModelBridgeDeps = {
    /** 当前生成条目列表（活引用）。 */
    genModels: () => any[];
    /** 列表为空时由本模块先建数组再写回（配置里原本没有这个键）。
     *  不叫 setGenModels：deps 形状守卫把 set* 当渲染回调，这里其实是配置写口。 */
    replaceGenModels: (list: any[]) => void;
    saveConfig: () => void;
    renderList: () => void;
    flash: (message: string, isError?: boolean) => void;
};

export function createAIGenModelBridge(deps: AIGenModelBridgeDeps) {
    function list(): {models: any[]; defaults: {image: string; video: string}} {
        const models: any[] = (deps.genModels() || []).map((item: any) => ({
            ...genModelEcho(item),
            enabled: item.enabled !== false,
            hasKey: !!item.apiKey,
        }));
        const firstEnabled = (kind: string) => {
            const hit = models.find((item: any) => item.kind === kind && item.enabled);
            return hit ? hit.name : '';
        };
        return {models, defaults: {image: firstEnabled('image'), video: firstEnabled('video')}};
    }

    function upsert(entry: any): any {
        const incoming = entry && typeof entry === 'object' ? entry : {};
        const name = aiTextOf(incoming.name || incoming.id).trim();
        if (!name) throw new Error('生成条目需要 name（建议直接用服务商的模型 id 命名）');
        const list = deps.genModels() || [];
        const lower = name.toLowerCase();
        const existing = list.find((item: any) => item.id.toLowerCase() === lower || item.name.toLowerCase() === lower);
        const merged = mergeGenModelEntry(existing, {...incoming, name}, () => aiNowId('gen-'));
        if (existing) {
            list[list.indexOf(existing)] = merged;
        } else {
            list.push(merged);
        }
        deps.replaceGenModels(list);
        deps.saveConfig();
        deps.renderList();
        deps.flash('AI 已' + (existing ? '更新' : '新建') + '生成条目「' + name + '」，请核对 baseURL' +
            (merged.apiKey ? '' : ' 并在设置里填写 API Key'));
        return {
            saved: {...genModelEcho(merged), enabled: merged.enabled !== false},
            apiKeyFilled: !!merged.apiKey,
            note: merged.apiKey
                ? 'API Key 已保留（AI 不可读写密钥）。'
                : 'API Key 留空：请提醒用户在 设置 → AI → 生图与视频 → 编辑 里填写，并核对 baseURL 是否与官方文档一致。',
        };
    }

    function remove(ref: any): {deleted: boolean; name?: string; note?: string} {
        const key = aiTextOf(ref).trim().toLowerCase();
        if (!key) throw new Error('delete_gen_model 需要 name 或 id');
        const list = deps.genModels() || [];
        const index = list.findIndex((item: any) =>
            item.id.toLowerCase() === key || item.name.toLowerCase() === key);
        if (index < 0) return {deleted: false, note: '没有找到该条目'};
        // 已填密钥的条目是用户亲手配的资产：AI 不可删，让用户手动操作。
        if (list[index].apiKey) {
            throw new Error('「' + list[index].name + '」已填写 API Key，不可由 AI 删除；请让用户在设置里手动删除');
        }
        const removed = list.splice(index, 1)[0];
        deps.replaceGenModels(list);
        deps.saveConfig();
        deps.renderList();
        deps.flash('AI 已删除生成条目「' + removed.name + '」');
        return {deleted: true, name: removed.name};
    }

    return {list, upsert, remove};
}
