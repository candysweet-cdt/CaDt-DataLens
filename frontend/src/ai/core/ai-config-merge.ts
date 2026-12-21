// ai-config-merge.ts：兼容转发。三方合并唯一实现已下沉 core/ai-settings/config-merge.ts，
// 主 AI 域与独立设置候选共用同一份纯函数（不重复实现）。
export {mergeAIConfig} from '../../core/ai-settings/config-merge.ts';
