// @ts-check
// ai-sandbox-grant.js：子代理沙箱授权残留的可读描述（纯函数）。
//
// 为什么单独一个文件：`ai-permission-settings.ts` 在模块顶层挂了 window 事件监听，
// Node 测试里 import 会直接炸；这段文案是设置页与单测共用的唯一来源，放这里最干净。
//
// state 是后端 `sandbox.GrantState`：三样痕迹（写权 ACE / ambient-delete deny /
// Low 完整性标签）各自独立，任一存在都算「有残留」。

// 沙箱授权残留状态（Go sandbox.GrantState 的字段子集；后端返回 unknown 时本地收窄）。
type SandboxGrantState = {
    granted?: boolean;
    denyPresent?: boolean;
    labeled?: boolean;
    root?: string;
    workspaceSid?: string;
};

/** @param {SandboxGrantState | null} [state] @returns {boolean} */
export function sandboxHasResidue(state?: SandboxGrantState | null): boolean {
    return !!(state && (state.granted || state.denyPresent || state.labeled));
}

// 沙箱档位的中文短标签（HUD 副标题一行里放得下）。未知值原样回显，不猜。
/** @param {unknown} mode @returns {string} */
export function sandboxModeLabel(mode: unknown): string {
    
    const table: Record<string, string> = {'read-only': '只读', 'workspace-write': '可写', 'danger-full-access': '完全'};
    const key = String(mode || '').trim();
    return table[key] || key;
}

/** @param {SandboxGrantState | null} [state] @returns {string} */
export function describeSandboxGrant(state?: SandboxGrantState | null): string {
    if (!state || !state.root) return '（未打开工作区）';
    if (!sandboxHasResidue(state)) return '本工作区没有沙箱痕迹（未授权，或已清除）';
    
    const parts: string[] = [];
    if (state.granted) parts.push('写权授权');
    if (state.denyPresent) parts.push('删除子项 deny');
    if (state.labeled) parts.push('Low 完整性标签');
    return '本工作区留有沙箱痕迹：' + parts.join('、') + '（' + (state.workspaceSid || '未知 SID') + '）';
}
