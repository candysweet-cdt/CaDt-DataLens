// settings-owner-inline.ts: open the owner window's real settings pane for the
// fixed inline destinations (injection preview / project rules editor). The
// settings window stays open until the owner confirms the pane is actually
// visible; no paths, prompts, env values or session payloads are transferred.
import {ownerControlPage} from './settings-owner-controls.ts';

export type InlineOwnerPage = 'inject-preview' | 'project-rules-editor';

export type InlineOwnerPort = {
    showLocalSettings: (pane: string) => unknown;
    flash: (message: string, isError?: boolean) => void;
    receipt: (status: 'opened' | 'failed') => void;
};

export function presentSettingsOwnerInlinePage(page: string, port: InlineOwnerPort): void {
    const control = ownerControlPage(page);
    if (!control && !['inject-preview', 'project-rules-editor', 'classifier-manager'].includes(page)) {
        port.receipt('failed'); return;
    }
    const pane = control?.pane || (page === 'inject-preview' ? 'context' : 'permissions');
    const targetId = control?.id || (page === 'inject-preview' ? 'ai-opt-inject-preview'
        : page === 'classifier-manager' ? 'ai-opt-local-test' : 'ai-opt-perm-table');
    const label = control ? '所选设置项' : page === 'inject-preview' ? '注入预览' : page === 'classifier-manager' ? '分类器管理' : '项目规则编辑器';
    try {
        // The normal openSettings command routes back to the requesting WebView.
        void Promise.resolve(port.showLocalSettings(pane)).then(() => {
            const dlg = document.getElementById('dlg-settings');
            const target = document.getElementById(targetId);
            const scope = dlg?.querySelector('.settings-pane[data-pane="' + pane + '"]');
            // Navigate, never click, type into, or reset the real control.
            if (target && scope?.contains(target)) {
                try { target.scrollIntoView({block: 'center'}); } catch { /* geometry below decides */ }
            }
            const visible = !!dlg && !dlg.classList.contains('hidden') && dlg.getBoundingClientRect().width > 0
                && !!target && !!scope?.contains(target) && target.getBoundingClientRect().height > 0
                && (!control || (!target.matches(':disabled') && getComputedStyle(target).visibility !== 'hidden'));
            if (!visible) {
                port.flash('未能在来源编辑窗口打开' + label, true);
                port.receipt('failed');
                return;
            }
            port.receipt('opened');
        }).catch((error: unknown) => {
            console.warn('打开' + label + '失败', error);
            port.flash('打开' + label + '失败：' + String((error as any)?.message || error), true);
            port.receipt('failed');
        });
    } catch (error) {
        console.warn('打开' + label + '失败', error);
        port.flash('打开' + label + '失败：' + String((error as any)?.message || error), true);
        port.receipt('failed');
    }
}
