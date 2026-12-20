export const workspaceProfilePalette = [
    ['blue', '蓝色', 'var(--viz-series-1)'], ['teal', '青色', 'var(--viz-series-2)'],
    ['green', '绿色', 'var(--viz-series-7)'], ['amber', '琥珀色', 'var(--viz-series-6)'],
    ['orange', '橙色', 'var(--viz-series-3)'], ['red', '红色', 'var(--viz-series-8)'],
    ['rose', '玫红色', 'var(--viz-series-5)'], ['purple', '紫色', 'var(--viz-series-4)'],
    ['gray', '灰色', 'var(--viz-series-9)'],
] as const;

export function workspaceProfileColorToken(color: string): string | undefined {
    return workspaceProfilePalette.find(([value]) => color === value)?.[2];
}
