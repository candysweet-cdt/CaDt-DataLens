// @ts-check
// composer-plugins.ts：输入区插件只声明本命名空间的 token 类型和短标签。
// 匹配全由宿主完成，不保留声明对象、回调或输入内容；不生成可导航目标。
const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const tokens = new Map<string, {label: string}>();

/** cadt.registerComposerToken({id:'issue', label:'工单'}) → plugin:<owner>:issue:ABC-123 */
export function registerComposerPlugin(owner: string, spec: unknown): () => void {
    if (typeof owner !== 'string' || !idPattern.test(owner)) throw new Error('输入标记的插件 ID 无效');
    if (!spec || typeof spec !== 'object' || Array.isArray(spec) ||
        (Object.getPrototypeOf(spec) !== Object.prototype && Object.getPrototypeOf(spec) !== null) ||
        Reflect.ownKeys(spec).some(key => key !== 'id' && key !== 'label')) {
        throw new Error('输入标记只允许声明 id 和 label');
    }
    // 仅快照自有数据属性，不触发 getter、toString 或保留插件引用。
    const id: unknown = Object.getOwnPropertyDescriptor(spec, 'id')?.value;
    const label: unknown = Object.getOwnPropertyDescriptor(spec, 'label')?.value;
    if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('输入标记 id 无效');
    if (typeof label !== 'string' || !/^[\p{L}\p{N} _.-]{1,32}$/u.test(label) || !label.trim()) {
        throw new Error('输入标记 label 需要 1–32 个普通字符');
    }
    const key = `plugin:${owner}:${id}:`;
    if (tokens.has(key)) throw new Error(`输入标记 ${key} 已注册`);
    const entry = {label: label.trim()};
    tokens.set(key, entry);
    return () => {
        // 旧代 disposer 重入不能误删同名的新声明。
        if (tokens.get(key) === entry) tokens.delete(key);
    };
}

export function matchComposerPlugin(raw: string): {label: string; target?: string} | undefined {
    if (!tokens.size || typeof raw !== 'string' || raw.length > 202) return;
    const match = /^(plugin:[a-z0-9-]{1,64}:[a-z0-9-]{1,64}:)([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/.exec(raw);
    if (!match) return;
    const entry = tokens.get(match[1]);
    if (entry) return {label: `${entry.label} · ${match[2]}`};
}
