// 截断归一化的 AI 文本；保留空白和换行，调用方按各字段约定决定是否 trim。
export function aiClampText(value: unknown, max: number): string {
    return String(value == null ? '' : value).slice(0, max);
}
