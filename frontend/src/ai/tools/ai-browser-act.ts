// @ts-check
// ai-browser-act.js：页面交互审批的文案与站点标识（纯函数，可单测）。
//
// 两条硬约束（docs/unfinished-plans/permission-policy-table.md §2.3b）：
//   ① browser_type 的输入内容**绝不回显**——审批卡会随 toolMessage 落进会话 JSONL，
//      密码/口令一旦回显就永久留档；这里只给字数。
//   ② 站点标识用 origin；file:// 单独归一组（URL.origin 对 file 是字符串 'null'）。

function textOf(value: any) {
    return typeof value === 'string' ? value : (value == null ? '' : String(value));
}

// 审批卡摘要：点击/悬停给选择器或文案，输入只给字数，按键给组合键，视口给尺寸。
export function browserActSummary(toolName: any, input: any) {
    const obj = input && typeof input === 'object' ? input : {};
    const selector = textOf(obj.selector).slice(0, 120);
    if (toolName === 'browser_type') {
        return '输入 ' + textOf(obj.text).length + ' 个字符到 ' + (selector || '输入框');
    }
    if (toolName === 'browser_press_key') {
        return '按键 ' + (textOf(obj.key) || 'Enter') + (obj.modifiers ? '（含修饰键）' : '');
    }
    if (toolName === 'browser_resize') {
        return '视口 ' + Math.round(Number(obj.width) || 0) + '×' + Math.round(Number(obj.height) || 0);
    }
    if (toolName === 'browser_select') {
        const value = textOf(obj.value) || textOf(obj.label);
        return (selector ? '选择器 ' + selector : '下拉框') + (value ? ' → ' + value.slice(0, 40) : '');
    }
    if (obj.text) return '文本「' + textOf(obj.text).slice(0, 40) + '」';
    return selector ? '选择器 ' + selector : '';
}

// 状态里的 url → 记住用的站点键；解析不出返回 ''（调用方据此「每次必问」，不共享授权）
export function browserOriginFromState(state: any) {
    const url = state && typeof state.url === 'string' ? state.url : '';
    if (!url) return '';
    if (/^file:/i.test(url)) return 'file://';
    try {
        const origin = new URL(url).origin;
        return origin && origin !== 'null' ? origin : '';
    } catch (e) {
        return '';
    }
}

// tab 上的 state 可能是创建时的快照（导航后已过期）：优先用调用方现取的状态。
export async function browserOriginOf(tab: any, fetchState: any) {
    let state = tab && tab.state;
    if (typeof fetchState === 'function' && tab && tab.id) {
        try {
            const fresh = await fetchState(tab.id);
            if (fresh) state = fresh;
        } catch (e) {
            // 取不到最新状态就退回快照；两条都空 → ''（每次都问）
        }
    }
    return browserOriginFromState(state);
}
