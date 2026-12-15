// A ticket belongs to the worker, not to the message. Do not persist local
// executable paths, approval tokens, icons or raw desktop inputs in history.
export type DesktopReview = {name: string; id: string; token: string; icon?: string; canAdd: boolean};
export type DesktopDecision = {action: string; token?: string; add?: boolean};
type AppCard = {name: string; id: string; icon: string; operation: string; reason: string; canAdd: boolean; joinRequested?: boolean; current: () => boolean};
const cards = new WeakMap<object, AppCard>();

// Audit display only. Historical records must never serve as grants and do
// not contain any worker token, local path, screenshot or transient text.
export function desktopApprovalNote(status: unknown, requested: boolean): string {
    const notAdded = requested ? '本次未加入白名单。' : '';
    switch (status) {
        case 'stopped': return '桌面控制已停止，操作未发送。' + notAdded + '请手动重新发起。';
        case 'paused': return '桌面操作已暂停：检测到新输入或前台窗口变化，操作未发送。' + notAdded + '请核对窗口后手动重新发起。';
        case 'uncertain': return '桌面操作已暂停：部分操作可能已执行，请先核对结果，勿重复执行。' + notAdded;
        case 'saved': return requested ? '操作成功，已加入本机白名单。' : '';
        case 'not-saved': return requested ? '操作成功，但未加入白名单。请检查应用名单。' : '';
        case 'failed': return '操作未成功。' + notAdded;
        case 'unknown': return '操作结果待核实，勿自动重试。' + (requested ? '请在应用名单核对是否保存。' : '');
        default: return requested ? '已申请加入白名单，尚未确认保存。' : '';
    }
}

export function desktopAppCard(approval: object): AppCard | undefined {
    return cards.get(approval);
}

function plain(value: unknown, size: number): string {
    if (typeof value !== 'string') return '';
    return value.replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, size);
}

function appPurpose(input: any, reason: unknown, operation: string) {
    let value = plain(input?.reason, 200) || plain(reason, 200);
    const privateFields = [input, ...(Array.isArray(input?.actions) ? input.actions : [])];
    if (privateFields.some(item => ['text','secret','password','value','token'].some(key => {
        const v = plain(item?.[key], 200);
        return !!(v && value.includes(v));
    })) || /(?:password|token|secret|密码|验证码|cred_\d+|https?:\/\/)/i.test(value)) value = '';
    return value || '为完成本次桌面任务，需要' + operation + '。未提供其他说明。';
}

const actions: Record<string,string> = {
    launch: '启动应用', ensure: '切换或启动应用', navigate: '在浏览器中打开页面', switch: '切换窗口', resize: '调整窗口',
    Click: '点击窗口', Type: '输入文本', Move: '移动指针或拖拽', Scroll: '滚动窗口', Act: '操作界面控件',
    Shortcut: '使用快捷键', Find: '查找并操作控件', MultiEdit: '填写多个控件', MultiSelect: '选择多项',
};

export function buildDesktopApproval(review: DesktopReview, tool: string, input: any, session: any, reason: unknown, current: () => boolean) {
    const raw = tool.replace(/^mcp__windows__/, '');
    const key = raw === 'App' ? plain(input?.mode, 40).toLowerCase() : raw;
    const operation = raw === 'Batch' && Array.isArray(input?.actions)
        ? '执行 ' + input.actions.length + ' 步批量操作'
        : Object.hasOwn(actions, key) ? actions[key] : '操作应用';
    const name = plain(review.name, 128);
    const id = plain(review.id, 1024);
    if (!name || !id || !/^[a-f0-9]{48}$/.test(review.token)) return null;
    const icon = review.icon && review.icon.length < 46000 && /^data:image\/png;base64,[a-z0-9+/]+=*$/i.test(review.icon) ? review.icon : '';
    const approval = {
        state: 'pending', kind: 'action', actionName: 'desktop_application', actionTitle: '允许操作此应用吗？',
        target: name, risk: 'high', sessionId: session.id, remember: '',
        rememberLabel: review.canAdd === true ? '同时加入白名单' : '',
    };
    cards.set(approval, {name, id, icon, operation, reason: appPurpose(input, reason, operation), canAdd: review.canAdd === true, current});
    return approval;
}
