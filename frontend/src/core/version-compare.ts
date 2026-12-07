// core/version-compare.ts：版本号比较的唯一实现（点分数字段，可选 v 前缀，只比较前 3 段）。
// 插件市场的「有新版本」判定与最低应用版本校验共用：非数字段按 0，缺省段补 0，
// 第 4 段及以后忽略（本仓版本号只有三段）。语义沿用设置页插件面板的历史实现。

function versionParts(value: unknown): number[] {
    return String(value == null ? '' : value)
        .trim()
        .replace(/^v/i, '')
        .split('.')
        .map((part) => {
            const n = parseInt(part, 10);
            return Number.isFinite(n) ? n : 0;
        });
}

/** 比较两个版本号：a > b 返回 1，相等 0，a < b 返回 -1。 */
export function compareVersion(a: unknown, b: unknown): number {
    const left = versionParts(a);
    const right = versionParts(b);
    for (let i = 0; i < 3; i += 1) {
        const av = left[i] || 0;
        const bv = right[i] || 0;
        if (av !== bv) return av > bv ? 1 : -1;
    }
    return 0;
}

/** current 是否达到 required（等价于 compareVersion(current, required) >= 0）。 */
export function versionAtLeast(current: unknown, required: unknown): boolean {
    return compareVersion(current, required) >= 0;
}
