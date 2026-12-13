// desktop-credential.ts：桌面控制期间安全提供凭据。
//
// 密码只在这个对话框里出现一次：交给宿主保管（MCPDesktopSecret → 宿主内存 → 执行器管道），
// 模型只拿到引用（cred_1）。这里不落盘、不进会话记录；提交或取消时输入框即清空，
// 发给模型的那句话里只有引用与用户填写的用途。
//
// 弹窗复用面板的通用对话框（已登记 overlay-stack，Esc 与关闭由它收口），输入框用 form-controls。

import {createInput} from '../../core/ui/form-controls.ts';

export type DesktopCredentialDialog = {
    node: (tag: any, className?: any, text?: any) => HTMLElement;
    button: (label: any, className?: any, onClick?: any) => HTMLElement;
    open: (title: any, nodes: any, buttons: any, options?: any) => any;
    close: () => void;
};

export type DesktopCredentialDeps = {
    dialog: DesktopCredentialDialog;
    /** 宿主保管：set 保管一条（ref 留空自动编号），clear 撤回。返回可用引用清单（不含值）。 */
    keepSecret: (owner: string, action: string, ref: string, label: string, value: string) => Promise<string[]>;
    /** 保管 / 撤回后告诉模型（会话信箱：忙则排到下一轮边界，闲则唤醒一轮）。默认投给谁由 open 指定。 */
    notify?: (text: string) => void;
    flash: (text: string, isError?: boolean) => void;
};

const labelLimit = 40;
const valueLimit = 1024;

export function credentialLabel(raw: unknown): string {
    return Array.from(String(raw == null ? '' : raw).trim()).slice(0, labelLimit).join('');
}

/** 提交前的校验：返回给用户看的原因，合法时为空串。密码不 trim（首尾空格可能就是密码的一部分），但全是空白按没填处理。 */
export function credentialProblem(value: unknown): string {
    const text = String(value == null ? '' : value);
    if (!text.trim()) return '密码不能为空';
    return new TextEncoder().encode(text).length > valueLimit ? '密码过长（上限 1024 字节）' : '';
}

/** 给模型的那句话：只含引用与用途，绝不带值。 */
export function credentialNoticeText(refs: readonly string[], revoked: boolean): string {
    const list = (refs || []).join('、');
    if (revoked) {
        return '【桌面凭据】用户撤回了之前提供的凭据' + (list ? '，仍可用：' + list : '')
            + '。需要时请用户在「桌面控制」页面重新安全提供，不要向用户索要明文。';
    }
    return '【桌面凭据】用户已安全提供：' + list + '。本轮控制期间可用 Type(secret=引用) 把它写进对应的密码框'
        + '（窗口里有多个密码框时带 protected=序号）。不要向用户索要明文，也不要在回复里猜测或复述密码。';
}

// 弹窗被关掉（Esc、遮罩、别的弹窗顶替）时输入框还在隐藏的节点里：盯着弹窗的显示状态，一隐藏就清空。
function clearWhenHidden(control: HTMLElement) {
    const dialog = control.closest ? control.closest('[role="dialog"]') : null;
    if (!dialog || typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(() => {
        if ((dialog as HTMLElement).classList.contains('hidden')) {
            (control as HTMLInputElement).value = '';
            observer.disconnect();
        }
    });
    observer.observe(dialog, {attributes: true, attributeFilter: ['class']});
}

export function createDesktopCredential(deps: DesktopCredentialDeps) {
    // 每个控制轮次已保管的引用与用途（不含值）。退出控制后由 forget 清掉。
    const stored = new Map<string, string[]>();
    let notify: ((text: string) => void) | undefined = deps.notify;

    function refsOf(owner: string): string[] {
        return (stored.get(owner) || []).slice();
    }

    function forget(owner?: string): void {
        if (owner) stored.delete(owner);
        else stored.clear();
    }

    // 保管或撤回。成功时更新清单并通知模型；失败只告诉用户原因，对话框留在原地。
    async function apply(owner: string, action: 'set' | 'clear', label: string, value: string): Promise<string[] | null> {
        try {
            const refs = await deps.keepSecret(owner, action, '', label, value);
            stored.set(owner, (refs || []).slice());
            if (notify) notify(credentialNoticeText(refs || [], action === 'clear'));
            return refs || [];
        } catch (error) {
            deps.flash('凭据没有交给桌面执行器：' + String((error as {message?: unknown} | null)?.message || error), true);
            return null;
        }
    }

    // notify 指向发起这次操作的那个会话：通知要投回它，而不是「打开对话框时恰好选中的会话」。
    function open(owner: string, deliver?: (text: string) => void): void {
        notify = deliver || deps.notify;
        const label = createInput({
            className: 'dlg-input ai-settings-input', placeholder: '例如：登录密码', spellcheck: false, attrs: {maxlength: String(labelLimit)},
        });
        const secret = createInput({
            type: 'password', className: 'dlg-input ai-settings-input', placeholder: '密码', autocomplete: 'off',
            spellcheck: false, tabFillPlaceholder: false,
        });
        const inputs = [label.control, secret.control] as HTMLInputElement[];
        const wipe = () => { for (const input of inputs) input.value = ''; };
        let busy = false;
        const submit = async () => {
            if (busy) return;
            const problem = credentialProblem(secret.control.value);
            if (problem) {
                deps.flash(problem, true);
                return;
            }
            busy = true;
            try {
                const refs = await apply(owner, 'set', credentialLabel(label.control.value), String(secret.control.value));
                wipe();
                if (!refs) return;
                deps.dialog.close();
                deps.flash('已保管 ' + refs.join('、') + '（退出控制模式后清除）');
            } finally {
                busy = false;
            }
        };
        const revoke = async () => {
            if (busy) return;
            busy = true;
            try {
                wipe();
                if (await apply(owner, 'clear', '', '')) deps.dialog.close();
            } finally {
                busy = false;
            }
        };
        const onKey = (event: any) => {
            if (event.key === 'Enter' && !event.isComposing) {
                event.preventDefault();
                void submit();
            }
        };
        for (const input of inputs) input.addEventListener('keydown', onKey);
        const row = (title: string, control: HTMLElement) => {
            const line = deps.dialog.node('div', 'ai-dialog-field');
            line.append(deps.dialog.node('span', '', title), control);
            return line;
        };
        const current = refsOf(owner);
        const rows = [
            deps.dialog.node('div', 'ai-dialog-hint',
                '密码只交给桌面执行器写进密码框，AI 拿到的是一个引用，看不到明文。退出控制模式或 15 分钟后失效。'),
            row('用途', label.control),
            row('密码', secret.control),
        ];
        if (current.length) rows.push(deps.dialog.node('div', 'ai-dialog-hint', '已保管：' + current.join('、')));
        const buttons = [deps.dialog.button('取消', 'dlg-btn', () => { wipe(); deps.dialog.close(); })];
        if (current.length) buttons.push(deps.dialog.button('撤回全部', 'dlg-btn danger', () => { void revoke(); }));
        buttons.push(deps.dialog.button('保管', 'dlg-btn primary', () => { void submit(); }));
        deps.dialog.open('安全提供凭据', rows, buttons);
        secret.control.focus();
        clearWhenHidden(secret.control);
    }

    return {open, refsOf, forget};
}
