// ai-image-encode.js：图片载荷编码的单一来源已下沉 core/image/encode.ts，
// 供 AI 组合根与独立便签窗共用；保留本入口避免改动既有调用方。
export * from '../../core/image/encode.ts';
