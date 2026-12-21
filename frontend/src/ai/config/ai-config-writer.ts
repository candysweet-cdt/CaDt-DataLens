// ai-config-writer.ts：兼容转发。配置落盘唯一实现已下沉 core/ai-settings/config-writer.ts，
// 主 AI 生命周期与独立设置候选共用同一份 CAS / sealed / 镜像去密钥 / 写尝试记账逻辑。
export {createAIConfigWriter} from '../../core/ai-settings/config-writer.ts';
export type {ConfigWriterDeps, AIConfigWriter} from '../../core/ai-settings/config-writer.ts';
