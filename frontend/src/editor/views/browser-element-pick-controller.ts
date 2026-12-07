// browser-element-pick-controller.ts：浏览器标签页里的「指向网页元素」入口与会话生命周期。
//
// 分层：browser-element-pick.ts 只管通道与超时，这个文件管「哪个标签页正在拾取、工具栏胶囊、
// 收尾时截图」，结果通过 onPicked 交给组合根（组合根再转给 shell 的 AI 附件桥）。
// 之所以不在这里直接碰 AI 面板：editor 域不能 import shell / ai（arch-check 只减不增）。

import {cropPickShot, startBrowserElementPick, type PickSession} from './browser-element-pick.ts';

export type BrowserPickControllerDeps = {
    backend: any;
    flash: (message: string, isError?: boolean) => void;
    /** 拾取完成：payload 未归一化，shot 是 dataURL（可能为 null）。 */
    onPicked: (doc: any, payload: any, shot: string | null) => void;
};

type ActivePick = {docId: string; session: PickSession; btn: HTMLElement | null};

export function createBrowserElementPickController(deps: BrowserPickControllerDeps) {
    let active: ActivePick | null = null;

    function isPicking(docId: string): boolean {
        return !!active && active.docId === String(docId || '');
    }

    // 拾取态用工具栏拾取按钮自身的选中态表达，不再额外生成右侧胶囊——按钮亮起即「正在拾取」，
    // 再点一下（或 Esc）取消。避免工具栏多出一条提示条。
    function pickBtnOf(doc: any): HTMLElement | null {
        return (doc && doc.browserPickBtn) || null;
    }

    function setBtnSelected(doc: any, on: boolean): void {
        const btn = pickBtnOf(doc);
        if (!btn) return;
        if (on) btn.classList.add('selected');
        else btn.classList.remove('selected');
        // armed 后提示切到「正在网页中点选」，按钮仍是选中态
        btn.dataset.tip = on ? '正在网页中点选元素 · 再点或 Esc 取消' : '指向网页元素提问（Ctrl+Shift+.）';
    }

    function clearBtn(doc?: any): void {
        const btn = (doc && pickBtnOf(doc)) || (active && active.btn);
        if (btn) btn.classList.remove('selected');
        if (doc) setBtnSelected(doc, false);
        if (active) active.btn = null;
    }

    function cancel(): void {
        if (!active) return;
        const session = active.session;
        const doc = active.docId;
        clearBtn();
        active = null;
        try {
            session.stop();
        } catch (e) {
            console.warn('[pick] 取消拾取失败', e);
        }
    }

    function pickBrowserElement(doc: any): void {
        if (!doc || !doc.browser) {
            deps.flash('请先打开一个浏览器标签页', true);
            return;
        }
        if (active && active.docId === String(doc.id)) {
            cancel();
            return;
        }
        cancel();
        setBtnSelected(doc, true);
        active = {
            docId: String(doc.id),
            session: startBrowserElementPick({
                docId: String(doc.id),
                backend: deps.backend,
                onState: (state) => {
                    if (state === 'arming' || state === 'armed') setBtnSelected(doc, true);
                },
                onPicked: async (payload: any) => {
                    let shot: string | null = null;
                    try {
                        const image = await deps.backend.BrowserCaptureScreenshot(doc.id);
                        const picks = payload && Array.isArray(payload.picks) ? payload.picks : [];
                        const viewport = payload && payload.page && payload.page.viewport;
                        shot = picks.length === 1
                            ? await cropPickShot(image, picks[0] && picks[0].rect, viewport)
                            : String(image || '') || null;
                        if (!shot) shot = String(image || '') || null;
                    } catch (e) {
                        // 截图失败不影响附件：文本上下文仍然有用
                        console.warn('[pick] 元素截图失败', e);
                    }
                    try {
                        deps.onPicked(doc, payload, shot);
                    } finally {
                        clearBtn(doc);
                        active = null;
                    }
                },
                onCancelled: (reason) => {
                    clearBtn(doc);
                    active = null;
                    if (reason === 'timeout') deps.flash('拾取超时：请重新点击工具栏的拾取按钮', true);
                    else if (reason === 'lost') deps.flash('页面已刷新或标签页已关闭，请重新拾取', true);
                    else if (reason === 'error') deps.flash('拾取失败：当前标签页可能不支持脚本注入', true);
                },
            }),
            btn: pickBtnOf(doc),
        };
    }

    return {
        pickBrowserElement,
        cancelActive: cancel,
        isPicking,
        /** 实时回传（browser-pick）：只交给当前会话，docId 不匹配直接忽略。 */
        deliverLive(docId: string, payload: any): boolean {
            if (!active || active.docId !== String(docId || '')) return false;
            return active.session.deliverLive(payload);
        },
    };
}
