// 方案约定的 AI 域导入路径；纯实现位于 tier 0 的 core/ai-settings/privacy-redact.ts，
// 使独立设置窗（tier 2）与 page-fields（tier 0）共用同一套本地识别规则且不违反 arch R1。
export * from '../../core/ai-settings/privacy-redact.ts';
